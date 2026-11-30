#!/usr/bin/env bash
# sign-artifacts.sh — Sign release artifacts with minisign.
#
# Usage: ./scripts/release/sign-artifacts.sh <work-dir> <minisign-key-path>
# Example: ./scripts/release/sign-artifacts.sh /tmp/llamenos-release-v0.19.0 /media/usb/llamenos-release.key
#
# Signs all release artifacts (not CI .sig files) and verifies each signature.
# Exits non-zero if any signature fails verification.

set -euo pipefail

RELEASE_WORK="${1:?Usage: sign-artifacts.sh <work-dir> <minisign-key-path>}"
MINISIGN_KEY="${2:?Usage: sign-artifacts.sh <work-dir> <minisign-key-path>}"
# Both may be given relative to the caller's directory; this script cd's into the work dir before signing,
# so resolve them now or every later use of either names the wrong place.
[[ "${RELEASE_WORK}" = /* ]] || RELEASE_WORK="${PWD}/${RELEASE_WORK}"
[[ "${MINISIGN_KEY}" = /* ]] || MINISIGN_KEY="${PWD}/${MINISIGN_KEY}"

if ! command -v minisign &>/dev/null; then
  echo "FATAL: minisign not installed."
  echo "  Install: apt install minisign / brew install minisign"
  exit 2
fi

if [ ! -f "${MINISIGN_KEY}" ]; then
  echo "FATAL: Minisign key not found at: ${MINISIGN_KEY}"
  exit 1
fi

# Extract version from directory name
VERSION=$(basename "${RELEASE_WORK}" | sed 's/llamenos-release-v//')

# The release trust check (#3069, #3189). CI never publishes, so THIS is the release boundary. It judges the
# release TAG, not the working tree, so what is checked is what was built — and it is judged by the LAST
# release's tool (trust-check.sh runs the baseline's own tree), never by the candidate's: a candidate that
# weakened the check would otherwise run its own weakened check. In `record` mode (the ledger's default, until
# M3) it records what changed and passes; in `enforce` mode it refuses a changed TLS trust snapshot or a
# changed release-control file that no sign-off names. The record it writes is signed with the artifacts and
# attached to the release. Fetch tags first: git fetch --tags
SCRIPT_DIR_TRUST="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TRUST_RECORD="${RELEASE_WORK}/trust-release-record.json"
bash "${SCRIPT_DIR_TRUST}/trust-check.sh" --candidate "v${VERSION}" --record "${TRUST_RECORD}" || {
  echo "FATAL: refusing to sign — the release trust check refused: the TLS trust snapshot or a release-control file changed since the last release and no sign-off names it."
  exit 3
}
# The record is the one artefact that shows, in record mode, what changed since the last release — it is
# signed with the artifacts below. A check that passed without writing it is a broken check, not a release.
if [ ! -f "${TRUST_RECORD}" ]; then
  echo "FATAL: refusing to sign — the release trust check passed but wrote no release record at ${TRUST_RECORD}."
  exit 3
fi

echo "=== Signing artifacts for v${VERSION} ==="
echo "  Key: ${MINISIGN_KEY}"
echo "  Dir: ${RELEASE_WORK}"
echo ""

cd "${RELEASE_WORK}"

SIGNED=0
for artifact in *.app.tar.gz *.AppImage *.nsis.zip *.deb *.flatpak *.dmg CHECKSUMS.txt trust-release-record.json; do
  [ -f "$artifact" ] || continue
  # Skip CI-generated Tauri updater .sig files (they're base64 Ed25519, not minisign)
  echo "Signing: ${artifact}"
  minisign -S -s "${MINISIGN_KEY}" -m "${artifact}" \
    -t "llamenos v${VERSION} — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  SIGNED=$((SIGNED + 1))
done

echo ""
echo "Signed ${SIGNED} artifacts."
echo ""

# Verify all signatures
echo "=== Verifying signatures ==="

# Extract public key from tauri.conf.json
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
PUBKEY_B64=$(jq -r '.plugins.updater.pubkey' "${REPO_ROOT}/apps/desktop/tauri.conf.json")
echo "${PUBKEY_B64}" | base64 -d > "${RELEASE_WORK}/llamenos-release.pub"

VERIFY_FAILED=0
for sig in *.minisig; do
  artifact="${sig%.minisig}"
  if [ ! -f "${artifact}" ]; then
    echo "  SKIP: ${artifact} (artifact not found for signature)"
    continue
  fi
  if minisign -V -p "${RELEASE_WORK}/llamenos-release.pub" -m "${artifact}" 2>/dev/null; then
    echo "  VERIFIED: ${artifact}"
  else
    echo "  FAILED: ${artifact}"
    VERIFY_FAILED=1
  fi
done

if [ "${VERIFY_FAILED}" -ne 0 ]; then
  echo ""
  echo "FATAL: One or more signatures failed verification."
  echo "  Check that the minisign key matches the pubkey in tauri.conf.json."
  exit 1
fi

echo ""
echo "All ${SIGNED} signatures verified successfully."
