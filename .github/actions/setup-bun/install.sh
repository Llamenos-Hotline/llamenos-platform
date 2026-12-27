#!/usr/bin/env bash
# Install the pinned Bun from its GitHub release asset, checksum-verified (#4111).
#
#   install.sh <prefix>      installs <prefix>/bin/bun (and bunx beside it)
#
# THE ONE place CI's Bun comes from: the composite action beside this file runs it
# for every workflow job, and deploy/docker/Dockerfile.ci-base runs it for the CI
# base image. scripts/ci/bun-pinned-install.test.ts refuses any other install
# method in a workflow, an action or a tracked Dockerfile.
#
# WHY: `oven-sh/setup-bun` downloads from bun.sh. When bun.sh answered 502 and then
# timed out (2026-12-27, from ~18:20Z), every job without a warm tool cache failed
# at setup, so no PR could go green — including the one that would have fixed it.
# The release assets on github.com do not depend on bun.sh at all.
#
# TRUST: the SHA-256 below is the trust root, not the transport. Each digest was
# copied from the release's SHASUMS256.txt after checking that file's OpenPGP
# signature against Bun's release key (Robobun <robobun@oven.sh>, fingerprint
# F3DC C08A 8572 C074 9B3E 1888 8EAB 4D40 A7B2 2B59 — the key oven-sh/bun's own
# Dockerfiles verify against). scripts/ci/bun-release-digests.sh <version> repeats
# that check and prints the lines to paste below. A downloaded archive is hashed
# before it is unpacked; a mismatch stops here and names both digests.
#
# BUMPING BUN: change BUN_VERSION and PINNED_SHA256 together, in the same PR that
# moves .mise.toml (scripts/ci/bun-version-pins.test.ts holds every pin to it).
#
# It installs under the prefix it is given and nowhere else: never $HOME, so two
# self-hosted runners sharing one macOS user never rewrite each other's binary.
set -euo pipefail

BUN_VERSION=1.5.0

# Platforms the workflows run on: hosted Linux x64, hosted and self-hosted macOS
# arm64, hosted Windows x64; linux-aarch64 and darwin-x64 cover self-hosted boxes
# whose architecture the labels do not name. Format is SHASUMS256.txt's own.
PINNED_SHA256='
24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159  bun-linux-aarch64.zip
a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e  bun-linux-x64.zip
f194c2c97c18cf3b1e55b5be86bcc6f31d8fb614e196da266986df44027e6e67  bun-darwin-aarch64.zip
02fc11bf84ae4fc0ff8b63e744f4e25599a277109e144f65b0e2f491bc9e29d5  bun-darwin-x64.zip
a0d14cdac6a3b97cb232fa0786fd371f2634241067e3e6b7f0ed73dcb3054511  bun-windows-x64.zip
'

RELEASE_URL="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"

fail() {
  echo "::error title=setup-bun::$*" >&2
  exit 1
}

# asset_for <uname -s> <uname -m> -> the release archive name for that platform.
asset_for() {
  local os arch
  case "$1" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    MINGW* | MSYS* | CYGWIN*) os=windows ;;
    *) fail "no pinned Bun for OS '$1'" ;;
  esac
  case "$2" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=aarch64 ;;
    *) fail "no pinned Bun for architecture '$2'" ;;
  esac
  echo "bun-${os}-${arch}.zip"
}

# pinned_digest <asset> -> its pinned SHA-256, or a failure naming the asset.
pinned_digest() {
  local digest
  digest="$(awk -v a="$1" '$2 == a { print $1 }' <<<"$PINNED_SHA256")"
  [ -n "$digest" ] || fail "no pinned SHA-256 for $1 (Bun ${BUN_VERSION}); add it from the release's signed SHASUMS256.txt"
  echo "$digest"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    fail "neither sha256sum nor shasum is available to verify the Bun archive"
  fi
}

# verify_archive <file> <asset> -> succeeds only if <file> hashes to <asset>'s pin.
verify_archive() {
  local expected actual
  expected="$(pinned_digest "$2")"
  actual="$(sha256_of "$1")"
  if [ "$actual" != "$expected" ]; then
    fail "SHA-256 mismatch for $2 (Bun ${BUN_VERSION}): expected ${expected}, got ${actual}. The archive was not unpacked."
  fi
  echo "verified $2: sha256 ${actual}"
}

unpack() {
  local zip="$1" dest="$2"
  case "$(uname -s)" in
    MINGW* | MSYS* | CYGWIN*)
      pwsh -NoProfile -NonInteractive -Command \
        "\$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath '$(cygpath -w "$zip")' -DestinationPath '$(cygpath -w "$dest")'"
      ;;
    *)
      command -v unzip >/dev/null 2>&1 || fail "unzip is required to unpack the Bun archive"
      unzip -q "$zip" -d "$dest"
      ;;
  esac
}

main() {
  if [ "$#" -ne 1 ] || [ -z "$1" ]; then fail "usage: install.sh <prefix>"; fi
  local prefix="$1" asset expected exe=""
  asset="$(asset_for "$(uname -s)" "$(uname -m)")"
  expected="$(pinned_digest "$asset")"
  case "$asset" in bun-windows-*) exe=.exe ;; esac

  mkdir -p "$prefix"
  work="$(mktemp -d "${prefix%/}/.bun-download.XXXXXX")"
  trap 'rm -rf "${work:-}"' EXIT

  echo "downloading ${RELEASE_URL}/${asset} (pinned sha256 ${expected})"
  curl --fail --silent --show-error --location \
    --proto '=https' --proto-redir '=https' --tlsv1.2 \
    --connect-timeout 20 --max-time 120 \
    --retry 3 --retry-delay 5 --retry-all-errors \
    --output "$work/$asset" "${RELEASE_URL}/${asset}" ||
    fail "could not download ${RELEASE_URL}/${asset}"

  verify_archive "$work/$asset" "$asset"
  unpack "$work/$asset" "$work/unpacked"

  local bin="$work/unpacked/${asset%.zip}/bun${exe}"
  [ -f "$bin" ] || fail "$asset does not contain ${asset%.zip}/bun${exe}"
  mkdir -p "$prefix/bin"
  mv -f "$bin" "$prefix/bin/bun${exe}"
  chmod +x "$prefix/bin/bun${exe}"
  if [ -n "$exe" ]; then
    cp -f "$prefix/bin/bun.exe" "$prefix/bin/bunx.exe"
  else
    ln -sf bun "$prefix/bin/bunx"
  fi

  local got
  got="$("$prefix/bin/bun${exe}" --version)" || fail "the installed Bun does not run"
  [ "$got" = "$BUN_VERSION" ] || fail "installed Bun reports ${got}, expected ${BUN_VERSION}"
  echo "installed Bun ${got} at $prefix/bin"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
