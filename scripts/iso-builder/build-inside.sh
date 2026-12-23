#!/usr/bin/env bash
# build-inside.sh — runs inside the pinned Debian 13 builder container.
# Invoked by scripts/build-iso.sh on the host.
#
# Reads operator config from environment variables (set by the host wrapper):
#   HOSTNAME USERNAME LOCALE TIMEZONE DISK
#   UNLOCK_MODE STATIC_IP GATEWAY DNS
#   SSH_PUBKEY (full key contents)
#   DEBIAN_VERSION
#   NO_CACHE OFFLINE
#
# Bind mounts (set up by host wrapper):
#   /out      — output directory (writable)
#   /cache    — upstream ISO cache (read-write)
#
# Outputs (placed in /out):
#   debian${DEBIAN_MAJOR}-fde-${UNLOCK_MODE}.iso   (DEBIAN_MAJOR = major of DEBIAN_VERSION)
#   debian${DEBIAN_MAJOR}-fde-${UNLOCK_MODE}.iso.sha256
set -euo pipefail
umask 022

require_env() {
  local var="$1"
  if [ -z "${!var:-}" ]; then
    echo "build-inside.sh: required env var $var is unset" >&2
    exit 2
  fi
}

require_env HOSTNAME
require_env USERNAME
require_env LOCALE
require_env TIMEZONE
require_env DISK
require_env UNLOCK_MODE
require_env STATIC_IP
require_env DNS
require_env SSH_PUBKEY
require_env DEBIAN_VERSION
require_env SOURCE_DATE_EPOCH

GATEWAY="${GATEWAY:-}"
NO_CACHE="${NO_CACHE:-0}"
OFFLINE="${OFFLINE:-0}"

CACHE_DIR="${CACHE_DIR:-/cache}"
OUT_DIR="${OUT_DIR:-/out}"
WORK_DIR="${WORK_DIR:-/work}"

mkdir -p "$CACHE_DIR" "$OUT_DIR" "$WORK_DIR"
cd "$WORK_DIR"

ISO_NAME="debian-${DEBIAN_VERSION}-amd64-netinst.iso"
# Current releases: cdimage.debian.org/debian-cd/<version>/
# Point releases superseded by a newer version are moved to the archive CDN.
_CDN_BASE="https://cdimage.debian.org/debian-cd/${DEBIAN_VERSION}/amd64/iso-cd"
_ARCHIVE_BASE="https://cdimage.debian.org/cdimage/archive/${DEBIAN_VERSION}/amd64/iso-cd"
ISO_URL="${_CDN_BASE}/${ISO_NAME}"
SUMS_URL="${_CDN_BASE}/SHA512SUMS"
SIGN_URL="${_CDN_BASE}/SHA512SUMS.sign"
ISO_URL_ARCHIVE="${_ARCHIVE_BASE}/${ISO_NAME}"
SUMS_URL_ARCHIVE="${_ARCHIVE_BASE}/SHA512SUMS"
SIGN_URL_ARCHIVE="${_ARCHIVE_BASE}/SHA512SUMS.sign"

CACHED_ISO="${CACHE_DIR}/${ISO_NAME}"
# SHA512SUMS and .sign are cached alongside the ISO so offline builds work.
# For offline builds, operators must pre-populate $CACHE_DIR with the ISO +
# SHA512SUMS-${DEBIAN_VERSION} + SHA512SUMS-${DEBIAN_VERSION}.sign.
CACHED_SUMS="${CACHE_DIR}/SHA512SUMS-${DEBIAN_VERSION}"
CACHED_SIGN="${CACHE_DIR}/SHA512SUMS-${DEBIAN_VERSION}.sign"

# --- 1. Fetch upstream ISO + verify ---
fetch_with_offline_check() {
  local url="$1"
  local archive_url="$2"
  local dest="$3"
  if [ "$OFFLINE" = "1" ]; then
    if [ ! -f "$dest" ]; then
      echo "build-inside.sh: --offline set but $dest is missing" >&2
      exit 2
    fi
    return 0
  fi
  # Try main CDN first; fall back to archive CDN if the point release was superseded.
  if ! wget -nv -O "$dest" "$url"; then
    rm -f "$dest"
    echo "==> Main CDN returned error, trying archive CDN..."
    wget -nv -O "$dest" "$archive_url"
  fi
}

if [ "$NO_CACHE" = "1" ] || [ ! -f "$CACHED_ISO" ]; then
  echo "==> Downloading upstream ISO"
  fetch_with_offline_check "$ISO_URL" "$ISO_URL_ARCHIVE" "$CACHED_ISO"
fi

echo "==> Downloading SHA512SUMS + signature"
fetch_with_offline_check "$SUMS_URL" "$SUMS_URL_ARCHIVE" "$CACHED_SUMS"
fetch_with_offline_check "$SIGN_URL" "$SIGN_URL_ARCHIVE" "$CACHED_SIGN"

echo "==> Verifying GPG signature against debian-keyring"
# The container user has no home directory: keep gpg's state in a temp dir.
gpg --homedir "$(mktemp -d)" --no-default-keyring \
    --keyring /usr/share/keyrings/debian-role-keys.gpg \
    --verify "$CACHED_SIGN" "$CACHED_SUMS"

echo "==> Verifying SHA512 of cached ISO"
(
  cd "$CACHE_DIR"
  SUMS_LINE=$(grep -F "  ${ISO_NAME}" "$CACHED_SUMS" || true)
  if [ -z "$SUMS_LINE" ]; then
    echo "build-inside.sh: no SHA512 entry for ${ISO_NAME} in SHA512SUMS" >&2
    exit 2
  fi
  printf '%s\n' "$SUMS_LINE" | sha512sum -c -
)

# --- 2. Extract ISO ---
echo "==> Extracting upstream ISO"
rm -rf "${WORK_DIR}/iso-root"
mkdir -p "${WORK_DIR}/iso-root"
xorriso -osirrox on -indev "$CACHED_ISO" -extract / "${WORK_DIR}/iso-root" >/dev/null
chmod -R u+w "${WORK_DIR}/iso-root"

# --- 3. Stage helper scripts on ISO root ---
echo "==> Staging helper scripts on ISO root"
mkdir -p "${WORK_DIR}/iso-root/fde"
cp /usr/local/share/llamenos-iso/late-command.sh \
   /usr/local/share/llamenos-iso/dropbear-setup.sh \
   "${WORK_DIR}/iso-root/fde/"
chmod +x "${WORK_DIR}/iso-root/fde/late-command.sh" \
         "${WORK_DIR}/iso-root/fde/dropbear-setup.sh"

# --- 4. Render preseed ---
echo "==> Rendering preseed"
SSH_PUBKEY_B64="$(printf '%s' "$SSH_PUBKEY" | base64 -w 0)"
export HOSTNAME USERNAME LOCALE TIMEZONE DISK UNLOCK_MODE
export SSH_PUBKEY_B64 STATIC_IP GATEWAY DNS

# Static mode also renders the installer's own netcfg answers (see
# render-preseed.sh); validation failures abort the build here.
/usr/local/share/llamenos-iso/render-preseed.sh \
  > "${WORK_DIR}/preseed.cfg"

# --- 5. Inject preseed into initrd ---
echo "==> Injecting preseed into initrd"
INITRD_PATH=""
for candidate in install.amd/initrd.gz install.amd/gtk/initrd.gz install/initrd.gz; do
  if [ -f "${WORK_DIR}/iso-root/${candidate}" ]; then
    INITRD_PATH="${WORK_DIR}/iso-root/${candidate}"
    break
  fi
done
if [ -z "$INITRD_PATH" ]; then
  echo "build-inside.sh: could not find initrd in extracted ISO" >&2
  exit 2
fi
echo "    using initrd: $INITRD_PATH"

INITRD_WORK="${WORK_DIR}/initrd-extract"
rm -rf "$INITRD_WORK"
mkdir -p "$INITRD_WORK"
(
  cd "$INITRD_WORK"
  gunzip < "$INITRD_PATH" | cpio -id --quiet
  cp "${WORK_DIR}/preseed.cfg" ./preseed.cfg
  # Reproducibility for the initrd repack requires three fixes:
  #   1. Sorted `find` input so cpio sees a deterministic order.
  #   2. `touch -h -d @SOURCE_DATE_EPOCH` on every node so every mtime is
  #      the same — `cpio --reproducible` zeros some metadata but NOT the
  #      mtime of the top-level `.` directory entry, which otherwise
  #      reflects the mkdir time (non-deterministic between runs).
  #   3. `cpio --reproducible --null` + `gzip -9 -n` for stream
  #      determinism.
  find . -print0 | xargs -0 touch -h -d "@${SOURCE_DATE_EPOCH}"
  find . -print0 \
    | LC_ALL=C sort -z \
    | cpio -H newc -o --quiet --reproducible --null \
    | gzip -9 -n > "$INITRD_PATH"
)

# --- 6. Patch boot menus to auto-load preseed ---
echo "==> Patching boot menus"
# isolinux (BIOS)
# Replace txt.cfg with our single preseeded entry and remove all alternative
# boot config files (gtk.cfg, spkgtk.cfg, adgtk.cfg, adtxt.cfg, etc.) so that
# the only menu entry is ours. Without this cleanup, the speech-synthesis entry
# in spkgtk.cfg can win the `menu default` race and auto-boot into the wrong
# mode. Discovered during T14 on a KVM VPS.
if [ -f "${WORK_DIR}/iso-root/isolinux/txt.cfg" ]; then
  cat > "${WORK_DIR}/iso-root/isolinux/txt.cfg" <<'EOF'
default install
label install
  menu default
  menu label ^Install Debian 13 (LUKS full-disk encryption)
  kernel /install.amd/vmlinuz
  append vga=788 initrd=/install.amd/initrd.gz auto=true priority=critical preseed/file=/preseed.cfg --- quiet
EOF
  # Remove alternative boot entries that compete with ours
  for alt in gtk.cfg spkgtk.cfg adgtk.cfg adtxt.cfg spk.cfg; do
    rm -f "${WORK_DIR}/iso-root/isolinux/${alt}"
  done
fi

# GRUB (UEFI)
if [ -f "${WORK_DIR}/iso-root/boot/grub/grub.cfg" ]; then
  python3 - "${WORK_DIR}/iso-root/boot/grub/grub.cfg" <<'PY'
import sys, re
path = sys.argv[1]
with open(path) as f:
    txt = f.read()
# Inject preseed/file into the linux line of the first menuentry
new, n = re.subn(
    r'(menuentry .* \{[^}]*linux\s+/install\.amd/vmlinuz)([^\n]*)',
    r'\1 auto=true priority=critical preseed/file=/preseed.cfg\2',
    txt,
    count=1,
)
if n != 1:
    sys.exit(f'grub.cfg: expected 1 preseed injection, got {n}')
with open(path, 'w') as f:
    f.write(new)
PY
fi

# --- 7. Update md5sum.txt for d-i integrity check ---
# NOTE: The Debian netinst ISO ships a self-referencing `./debian -> .`
# symlink that makes `find -follow` loop forever. We drop `-follow` so
# symlinks are emitted as symlinks (skipped by `-type f`) instead of being
# traversed. d-i's integrity check only needs regular-file checksums.
echo "==> Refreshing md5sum.txt"
(
  cd "${WORK_DIR}/iso-root"
  rm -f md5sum.txt
  find . -type f ! -name md5sum.txt -print0 \
    | LC_ALL=C sort -z \
    | xargs -0 md5sum > md5sum.txt
)

# --- 7b. Pin every file in iso-root to SOURCE_DATE_EPOCH ---
# xorriso records the mtime of each file into the ISO9660 directory entry.
# Files extracted from the upstream ISO keep their original mtimes (fine
# and deterministic), but the iso-root dir itself and any files we wrote
# (late-command.sh, md5sum.txt, patched initrd.gz, patched txt.cfg) get
# the current wall-clock time. That leaks non-determinism into the root
# directory record and every file we touched. Pinning every node to
# SOURCE_DATE_EPOCH solves both.
echo "==> Pinning iso-root mtimes for reproducibility"
find "${WORK_DIR}/iso-root" -print0 \
  | xargs -0 touch -h -d "@${SOURCE_DATE_EPOCH}"

# --- 8. Extract isohybrid MBR template + repack ---
echo "==> Extracting isohybrid MBR template"
dd if="$CACHED_ISO" bs=1 count=432 of="${WORK_DIR}/isohdpfx.bin" status=none

DEBIAN_MAJOR="${DEBIAN_VERSION%%.*}"
OUT_ISO="${OUT_DIR}/debian${DEBIAN_MAJOR}-fde-${UNLOCK_MODE}.iso"
echo "==> Repacking ISO -> ${OUT_ISO}"
xorriso -as mkisofs \
  -r -V 'debian13-fde' \
  -o "$OUT_ISO" \
  -J -joliet-long -cache-inodes \
  -isohybrid-mbr "${WORK_DIR}/isohdpfx.bin" \
  -b isolinux/isolinux.bin \
  -c isolinux/boot.cat \
  -boot-load-size 4 -boot-info-table -no-emul-boot \
  -eltorito-alt-boot \
  -e boot/grub/efi.img \
  -no-emul-boot -isohybrid-gpt-basdat -isohybrid-apm-hfsplus \
  "${WORK_DIR}/iso-root"

# --- 9. SHA-256 sidecar ---
echo "==> Emitting SHA-256"
(
  cd "$OUT_DIR"
  sha256sum "$(basename "$OUT_ISO")" > "$(basename "$OUT_ISO").sha256"
)

echo
echo "==> Build complete:"
ls -lh "$OUT_ISO" "${OUT_ISO}.sha256"
