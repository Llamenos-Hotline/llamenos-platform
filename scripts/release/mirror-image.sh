#!/usr/bin/env bash
# mirror-image.sh — copy a release's app image to another OCI registry,
# byte-for-byte, with its signature and build-provenance attached, and check
# the copy.
#
#   scripts/release/mirror-image.sh [--repo <owner>/<repo>] [--source <image>] \
#       [--digest sha256:<hex>] <version> <destination-repository>
#
# Example:
#   scripts/release/mirror-image.sh 1.2.3 <your-registry>/<path>/llamenos-platform
#
# The copy is the same digest, never a rebuild: the signature and attestation
# made in CI name that digest, so a different digest would be an unsigned image.
# The release's signing source stays ghcr.io; a mirror only changes which
# registry serves the bytes. Pin deployments by `@sha256` (the script prints the
# line to use) and the registry you pull from affects availability, not
# integrity.
#
# What it does, and stops at the first failure:
#   1. resolves <version> on the source to a digest;
#   2. verifies the SOURCE at that digest (scripts/release/verify-image.sh), so
#      a tag that was tampered with is never copied anywhere;
#   3. `oras cp --recursive` the digest, with every OCI referrer attached to it,
#      to <destination-repository>:<version>. Referrers are what carry the
#      cosign bundle and the build-provenance attestation. A plain image copy
#      (`docker pull && docker push`, `skopeo copy`, `crane copy`) moves only
#      the image and drops them;
#   4. reads the destination tag back and fails unless it is the same digest;
#   5. verifies the COPY at that digest, from the destination registry alone.
#
# Needs on PATH: oras (1.2+), cosign, gh (see verify-image.sh), and write access
# to the destination (`oras login <your-registry>`, or an existing docker login).
# A destination or source on localhost / 127.0.0.1 is spoken to over plain HTTP,
# as Docker does; everything else is HTTPS.
#
# <version> is the release without its leading `v` (0.23.2), as the image tags
# are. --source defaults to ghcr.io/<owner>/<repo>, lowercased.
#
# What the verification does NOT bind: that the digest is the one released as
# <version>. The signature proves this repository's release workflow built the
# image; it does not say which release, so a tag moved to an older image the
# workflow also signed would verify. If you hold the expected digest from another
# channel, pass --digest and the copy stops unless the tag resolves to it.
#
# Exit status: 0 = mirrored and verified, 1 = a step failed, 2 = usage/environment.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${LLAMENOS_REPO:-Llamenos-Hotline/llamenos-platform}"
SOURCE=""
EXPECTED_DIGEST=""

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

die() {
  echo "mirror-image: $1" >&2
  exit 2
}

fail() {
  echo "mirror-image: FAILED — $1" >&2
  exit 1
}

POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repo)
      [ $# -ge 2 ] || die "--repo needs <owner>/<repo>"
      REPO="$2"
      shift 2
      ;;
    --source)
      [ $# -ge 2 ] || die "--source needs an image repository"
      SOURCE="$2"
      shift 2
      ;;
    --digest)
      [ $# -ge 2 ] || die "--digest needs sha256:<64 hex>"
      case "$2" in
        sha256:????????????????????????????????????????????????????????????????) ;;
        *) die "--digest needs sha256:<64 hex>, got '$2'" ;;
      esac
      case "${2#sha256:}" in
        *[!0-9a-f]*) die "--digest needs sha256:<64 lowercase hex>, got '$2'" ;;
      esac
      EXPECTED_DIGEST="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) die "unknown option $1" ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

[ "${#POSITIONAL[@]}" -eq 2 ] || {
  usage >&2
  exit 2
}
VERSION="${POSITIONAL[0]}"
DEST="${POSITIONAL[1]}"

case "$VERSION" in
  v*) die "give the version without the leading v ('${VERSION#v}'): image tags have none" ;;
  '' | *[!0-9A-Za-z._-]*) die "'$VERSION' is not a version tag" ;;
esac
case "$DEST" in
  */*) ;;
  *) die "destination must be <registry>/<repository>, got '$DEST'" ;;
esac
case "$DEST" in
  *:* | *@*)
    # a registry port (host:5000/path) is fine; a tag or digest on the repository is not
    case "${DEST#*/}" in
      *:* | *@*) die "destination is a repository, not a tag or digest ('$DEST'): the tag is the version" ;;
    esac
    ;;
esac
[ -n "$SOURCE" ] || SOURCE="ghcr.io/$(printf '%s' "$REPO" | tr '[:upper:]' '[:lower:]')"

command -v oras > /dev/null 2>&1 || die "oras is required (https://oras.land/docs/installation)"

is_local() {
  case "${1%%/*}" in
    localhost | localhost:* | 127.0.0.1 | 127.0.0.1:*) return 0 ;;
  esac
  return 1
}
SRC_RESOLVE=()
DST_RESOLVE=()
CP_FLAGS=(--recursive)
if is_local "$SOURCE"; then
  SRC_RESOLVE=(--plain-http)
  CP_FLAGS+=(--from-plain-http)
fi
if is_local "$DEST"; then
  DST_RESOLVE=(--plain-http)
  CP_FLAGS+=(--to-plain-http)
fi

echo "mirror-image: resolving ${SOURCE}:${VERSION}"
DIGEST="$(oras resolve ${SRC_RESOLVE[@]+"${SRC_RESOLVE[@]}"} "${SOURCE}:${VERSION}")" ||
  fail "${SOURCE}:${VERSION} did not resolve (is the version published, and the package public?)"
case "$DIGEST" in
  sha256:????????????????????????????????????????????????????????????????) ;;
  *) fail "${SOURCE}:${VERSION} resolved to '${DIGEST}', not a sha256 digest" ;;
esac
echo "mirror-image: ${SOURCE}:${VERSION} is ${DIGEST}"
if [ -n "$EXPECTED_DIGEST" ] && [ "$DIGEST" != "$EXPECTED_DIGEST" ]; then
  fail "${SOURCE}:${VERSION} is ${DIGEST}, not the expected ${EXPECTED_DIGEST}; nothing was copied"
fi

"$HERE/verify-image.sh" --repo "$REPO" "${SOURCE}@${DIGEST}" ||
  fail "the source image does not verify; nothing was copied"

echo "mirror-image: copying ${SOURCE}@${DIGEST} and its referrers to ${DEST}:${VERSION}"
oras cp "${CP_FLAGS[@]}" "${SOURCE}@${DIGEST}" "${DEST}:${VERSION}" ||
  fail "copy to ${DEST} failed"

COPIED="$(oras resolve ${DST_RESOLVE[@]+"${DST_RESOLVE[@]}"} "${DEST}:${VERSION}")" ||
  fail "${DEST}:${VERSION} does not resolve after the copy"
[ "$COPIED" = "$DIGEST" ] || fail "${DEST}:${VERSION} is ${COPIED}, but the release image is ${DIGEST}"
echo "mirror-image: ${DEST}:${VERSION} is the same digest"

"$HERE/verify-image.sh" --repo "$REPO" "${DEST}@${DIGEST}" ||
  fail "the copy at ${DEST} does not verify (were the referrers copied?)"

echo
echo "mirror-image: done. Pin deployments to:"
echo "  ${DEST}@${DIGEST}"
