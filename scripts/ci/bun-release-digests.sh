#!/usr/bin/env bash
# Print the PINNED_SHA256 lines for .github/actions/setup-bun/install.sh, for a Bun
# release, from that release's SIGNED SHASUMS256.txt (#4111).
#
#   scripts/ci/bun-release-digests.sh <version>      e.g. 1.5.0
#
# Run it when bumping Bun: paste its output into install.sh's PINNED_SHA256 and set
# BUN_VERSION there, in the same PR that moves .mise.toml.
#
# The digests come from Bun's published checksums, never from hashing a download:
# the clearsigned SHASUMS256.txt.asc is fetched from the GitHub release and must carry
# a valid signature by Bun's release key, Robobun <robobun@oven.sh>, fingerprint
# F3DC C08A 8572 C074 9B3E 1888 8EAB 4D40 A7B2 2B59 — the key oven-sh/bun's own
# dockerhub/*/Dockerfile verify releases against. A copy of that public key is
# committed beside this script (bun-release-signing-key.asc), so the check needs no
# keyserver; the fingerprint is checked again here, so a swapped key file fails.
#
# It prints the archives install.sh already pins (one per runner platform); a new
# platform is added to install.sh by hand first. Needs curl and gpg. Operator/dev
# tool: CI never runs it, CI only checks the pinned digests.
set -euo pipefail

FINGERPRINT=F3DCC08A8572C0749B3E18888EAB4D40A7B22B59
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
installer="$here/../../.github/actions/setup-bun/install.sh"

version="${1:-}"
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: $0 <version>   (an exact x.y.z, as .mise.toml pins it)" >&2
  exit 2
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export GNUPGHOME="$work/gnupg"
mkdir -m 700 "$GNUPGHOME"

gpg --batch --quiet --import "$here/bun-release-signing-key.asc"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --output "$work/SHASUMS256.txt.asc" \
  "https://github.com/oven-sh/bun/releases/download/bun-v${version}/SHASUMS256.txt.asc"

if ! gpg --batch --status-fd 3 --output "$work/SHASUMS256.txt" --decrypt "$work/SHASUMS256.txt.asc" 3>"$work/status" 2>"$work/gpg.err"; then
  cat "$work/gpg.err" >&2
  echo "SHASUMS256.txt.asc for Bun ${version} does not verify against bun-release-signing-key.asc" >&2
  exit 1
fi
# VALIDSIG <signing-key fpr> ... <primary-key fpr>: the signing key must be the pinned one.
if ! grep -Eq "^\[GNUPG:\] VALIDSIG ${FINGERPRINT} " "$work/status"; then
  echo "SHASUMS256.txt for Bun ${version} is not signed by ${FINGERPRINT}:" >&2
  cat "$work/status" >&2
  exit 1
fi

# The archives install.sh pins today, in its order.
assets="$(bash -c 'source "$1"; awk "NF == 2 { print \$2 }" <<<"$PINNED_SHA256"' bash "$installer")"
status=0
for asset in $assets; do
  line="$(tr -d '\r' <"$work/SHASUMS256.txt" | awk -v a="$asset" '$2 == a')"
  if [ -z "$line" ]; then
    echo "Bun ${version}'s SHASUMS256.txt has no ${asset}" >&2
    status=1
    continue
  fi
  echo "$line"
done
exit "$status"
