#!/usr/bin/env bash
# Per-runner Rust toolchain for the self-hosted Mac iOS runners (#3115).
#
#   mac-rust-toolchain.sh setup
#   mac-rust-toolchain.sh verify <target>[,<target>...]
#
# WHY. The Mac's PATH (every runner's `.path`) starts with the asdf shims, and
# asdf's rust plugin exports RUSTUP_HOME and CARGO_HOME as the plugin's one
# install directory (~/.asdf/installs/rust/<version>) every time a shim runs.
# So `dtolnay/rust-toolchain` with `targets: aarch64-apple-ios,...` did not
# install into a job-private place: each iOS job ran `rustup target add` against
# the SAME toolchain directory. Two jobs overlapping lose a rename race there
# ("could not rename 'component' file ... rolling back changes"), and the loser
# fails at "Install Rust stable" with nothing wrong in its PR. That ejected a
# fully green PR from the merge queue (#3107, run 46058840510).
#
# FIX. `setup` gives each RUNNER its own rustup home and cargo home, outside the
# asdf tree, and puts that cargo/bin AHEAD of the shims. A runner runs one job at
# a time, so nothing else writes there; two runners write to two directories.
# The first job on a runner bootstraps rustup into it; every later job finds it
# warm and the toolchain step downloads nothing. Env vars alone would not do:
# the asdf shim overwrites RUSTUP_HOME/CARGO_HOME on every call, so the isolated
# `rustup` has to be found on PATH before the shim is.
#
# `verify` runs after the toolchain step and FAILS LOUDLY when the isolation did
# not hold (rustup home is not this runner's, rustc is a shim) or a requested
# target is missing, instead of letting a later step discover it as a linker
# error. It is the check the issue asks for beside any pre-installed targets.
#
# WHAT DELETES rustup (#3314). `swatinem/rust-cache` runs `cleanBin` when it
# SAVES a cache: it removes every regular file that was in $CARGO_HOME/bin when
# the action started, to keep the cached bin directory to what the job installed.
# On a throwaway runner that is harmless. Here $CARGO_HOME is persistent, `rustup`
# is a regular file in it, and the 13 proxies are symlinks (which it does not
# touch) - so a job that saved a cache left every proxy dangling and the NEXT job
# on that runner could not find rustup. It only bit on a rust-cache MISS, which is
# why the gate stayed green for days and then went red. The workflows now pass
# `cache-bin: false` to rust-cache on every Mac job, so it never touches this
# directory; `setup` below still re-bootstraps a runner that lost rustup for any
# other reason, so the repair is the job itself and not a command someone must
# remember.
#
# There is deliberately no retry around the toolchain install: a retry that only
# succeeds because it ran alone would hide the race this exists to remove. The
# rustup-init is pinned (#3316): its version and per-triple sha256 are committed in
# mac-rustup-init.pins, and the binary is fetched from that version's archive path.
# The rustup-init DOWNLOAD does retry (curl's own, on transport errors): a TLS reset
# from the CDN is not a race, and without it one dropped connection fails a gate.
set -euo pipefail

root="${MAC_RUST_ROOT:-$HOME/.ci-rust}"

fail() {
  echo "::error title=mac-rust-toolchain::$*" >&2
  exit 1
}

runner_dir() {
  [ -n "${RUNNER_NAME:-}" ] || fail "RUNNER_NAME is empty: cannot name this runner's own toolchain directory"
  # The runner name is operator-chosen; keep it to one safe path component.
  local safe="${RUNNER_NAME//[^A-Za-z0-9._-]/_}"
  case "$safe" in '' | . | ..) fail "RUNNER_NAME '$RUNNER_NAME' does not make a usable directory name" ;; esac
  printf '%s/%s' "$root" "$safe"
}

# Everything the operator needs to see when the bootstrap did not produce
# rustup: what was looked for and where, what PATH the job had, which rustup (if
# any) answers by name, what is in the directory, and how rustup-init ended. It
# states observations only; it does not say why.
observe() {
  local cargo_home="$1" init_rc="$2"
  {
    echo "::group::mac-rust-toolchain observations"
    echo "looked for:      $cargo_home/bin/rustup"
    echo "rustup-init rc:  ${init_rc:-not run}"
    echo "RUSTUP_HOME:     ${RUSTUP_HOME:-<unset>}"
    echo "CARGO_HOME:      ${CARGO_HOME:-<unset>}"
    echo "PATH:            ${PATH:-<unset>}"
    echo "rustup on PATH:  $(command -v -a rustup 2>/dev/null | tr '\n' ' ')"
    echo "directory listing of $cargo_home/bin:"
    ls -la "$cargo_home/bin" 2>&1 || true
    echo "::endgroup::"
  } >&2
}

# rustup's own host triple, without running rustup (it is what is missing). A
# Rosetta shell reports x86_64 from uname while the machine is arm64, which is
# the one the runner needs.
host_triple() {
  case "$(uname -s)" in
    Darwin)
      if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
        echo aarch64-apple-darwin
      else
        echo x86_64-apple-darwin
      fi
      ;;
    *) fail "unsupported OS '$(uname -s)': this script bootstraps rustup for the Mac runners only" ;;
  esac
}

# The committed pin for one host triple: prints "<version> <sha256>". The pins
# file lives beside this script and is the only source of either value.
pinned() {
  local triple="$1" pins version digest
  pins="$(dirname "${BASH_SOURCE[0]}")/mac-rustup-init.pins"
  if [ -n "${MAC_RUST_PINS_FILE:-}" ]; then
    # Tests only, like the file:// base below: against a real https download the
    # committed pins are the only authority, so an override there is refused
    # rather than silently honoured.
    case "${MAC_RUST_DIST_BASE:-}" in
      file://*) pins="$MAC_RUST_PINS_FILE" ;;
      *) fail "MAC_RUST_PINS_FILE is only honoured together with a file:// MAC_RUST_DIST_BASE" ;;
    esac
  fi
  [ -r "$pins" ] || fail "pins file '$pins' is missing or unreadable"
  version="$(awk '$1 == "version" { print $2; exit }' "$pins")"
  digest="$(awk -v t="$triple" '$1 == t { print $2; exit }' "$pins")"
  [ -n "$version" ] || fail "$pins names no rustup version"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "$pins: version '$version' is not x.y.z"
  [ -n "$digest" ] || fail "$pins pins no sha256 for '$triple'"
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || fail "$pins: the sha256 for '$triple' is not 64 lowercase hex digits"
  printf '%s %s' "$version" "$digest"
}

# Download rustup-init to a file, check it against the COMMITTED digest, run it.
# Not `curl | sh`: with a pipe the shell on the right reads an empty script and
# exits 0 when curl fails, so a TLS reset looked like a bootstrap that "finished"
# and wrote nothing (#3314, 13:07Z: curl exit 35, reported as "finished but ... not
# there"). Every failure here names the command and its exit status.
#
# The binary comes from the versioned archive path and is compared with a digest
# committed in this repository (#3316). A digest fetched from the same origin as
# the binary would only prove the download was not truncated: whoever can serve
# one can serve the other. There is no fallback to the moving `dist` path, and the
# pinned download failing is a failure.
bootstrap_rustup() {
  local cargo_home="$1" base proto triple scratch init_rc="" pin version want got
  base="${MAC_RUST_DIST_BASE:-https://static.rust-lang.org/rustup/archive}"
  case "$base" in
    https://*) proto='=https' ;;
    file://*) proto='=file' ;; # tests only: a local directory standing in for the CDN
    *) fail "MAC_RUST_DIST_BASE '$base' is neither https:// nor file://" ;;
  esac
  triple="${MAC_RUST_HOST_TRIPLE:-$(host_triple)}" # the override is for tests, which run on Linux
  pin="$(pinned "$triple")"
  version="${pin% *}"
  want="${pin#* }"
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/rustup-init.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '$scratch'" RETURN

  local url="$base/$version/$triple/rustup-init" curl_rc=0
  curl --proto "$proto" --tlsv1.2 --fail --silent --show-error --location \
    --retry "${MAC_RUST_CURL_RETRIES:-5}" --retry-delay 3 --retry-all-errors \
    --output "$scratch/rustup-init" "$url" || curl_rc=$?
  if [ "$curl_rc" -ne 0 ]; then
    observe "$cargo_home" ""
    fail "curl exited $curl_rc fetching $url (after its own retries); rustup-init was not run"
  fi

  got="$(shasum -a 256 "$scratch/rustup-init" | awk '{print $1}')"
  if [ "$want" != "$got" ]; then
    observe "$cargo_home" ""
    fail "rustup-init $version for $triple has sha256 '$got', the committed pin is '$want'; rustup-init was not run"
  fi

  chmod +x "$scratch/rustup-init"
  # No toolchain yet: the next step installs the one it asks for. The path check
  # is skipped because the shims put a `rustc` on PATH on purpose.
  RUSTUP_INIT_SKIP_PATH_CHECK=yes "$scratch/rustup-init" -y --no-modify-path --profile minimal --default-toolchain none || init_rc=$?
  if [ "${init_rc:-0}" -ne 0 ] || [ ! -x "$cargo_home/bin/rustup" ]; then
    observe "$cargo_home" "${init_rc:-0}"
    fail "after rustup-init (exit ${init_rc:-0}) $cargo_home/bin/rustup is $([ -e "$cargo_home/bin/rustup" ] && echo 'present but not executable' || echo absent)"
  fi
}

cmd_setup() {
  local dir rustup_home cargo_home
  dir="$(runner_dir)"
  rustup_home="$dir/rustup"
  cargo_home="$dir/cargo"
  mkdir -p "$rustup_home" "$cargo_home/bin"

  export RUSTUP_HOME="$rustup_home" CARGO_HOME="$cargo_home"
  # Absolute path: never the asdf shim, which would redirect both homes.
  if [ ! -x "$cargo_home/bin/rustup" ]; then
    echo "rustup is absent from $cargo_home/bin on runner '$RUNNER_NAME' (cargo/bin entries: $(find "$cargo_home/bin" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' '), of which $(find "$cargo_home/bin" -mindepth 1 -maxdepth 1 -type l | wc -l | tr -d ' ') symlinks): bootstrapping it into $dir"
    bootstrap_rustup "$cargo_home"
  fi
  echo "rustup: $("$cargo_home/bin/rustup" --version 2>&1 | head -1) ($cargo_home/bin/rustup)"

  if [ -n "${GITHUB_ENV:-}" ]; then
    {
      echo "RUSTUP_HOME=$rustup_home"
      echo "CARGO_HOME=$cargo_home"
    } >>"$GITHUB_ENV"
  fi
  # GITHUB_PATH PREPENDS for later steps, which is what puts this ahead of the
  # asdf shims.
  if [ -n "${GITHUB_PATH:-}" ]; then
    echo "$cargo_home/bin" >>"$GITHUB_PATH"
  fi
  echo "rustup home:  $rustup_home"
  echo "cargo home:   $cargo_home"
}

cmd_verify() {
  local want="${1:-}" dir rustup_home cargo_home actual rustc_path cargo_path cargo_version installed target
  [ -n "$want" ] || fail "verify needs a comma-separated list of targets"
  dir="$(runner_dir)"
  rustup_home="$dir/rustup"
  cargo_home="$dir/cargo"

  actual="$(rustup show home 2>/dev/null || true)"
  [ "$actual" = "$rustup_home" ] ||
    fail "rustup home is '${actual:-unknown}', not this runner's '$rustup_home': the job is still sharing a toolchain with other runners (#3115)"

  rustc_path="$(command -v rustc || true)"
  case "$rustc_path" in
    "$cargo_home"/bin/*) ;;
    *) fail "rustc resolves to '${rustc_path:-nothing}', not under '$cargo_home/bin': a shim or a shared install is ahead of this runner's toolchain" ;;
  esac

  # cargo is a proxy symlink to rustup: it only works if rustup is really there.
  cargo_path="$(command -v cargo || true)"
  case "$cargo_path" in
    "$cargo_home"/bin/*) ;;
    *) fail "cargo resolves to '${cargo_path:-nothing}', not under '$cargo_home/bin'" ;;
  esac
  cargo_version="$(cargo --version 2>&1)" ||
    fail "'$cargo_path --version' exited non-zero: $cargo_version"

  installed="$(rustup target list --installed)"
  IFS=',' read -r -a targets <<<"$want"
  for target in "${targets[@]}"; do
    grep -qx "$target" <<<"$installed" ||
      fail "target '$target' is not installed in $rustup_home (installed: $(tr '\n' ' ' <<<"$installed"))"
  done
  echo "toolchain ok: $(rustup --version 2>&1 | head -1) | $(rustc --version) | $cargo_version via $cargo_path | targets: $want | home: $rustup_home"
}

case "${1:-}" in
  setup) cmd_setup ;;
  verify) shift && cmd_verify "$@" ;;
  *) echo "usage: $0 setup | verify <target>[,<target>...]" >&2; exit 2 ;;
esac
