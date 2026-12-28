#!/usr/bin/env bash
# verify-image.sh — verify that a release container image is the one this
# project's release workflow built and signed, wherever it is served from.
#
#   scripts/release/verify-image.sh [--repo <owner>/<repo>] <registry>/<path>@sha256:<hex>
#
# Example, for a mirror you run yourself:
#   scripts/release/verify-image.sh <your-registry>/<path>/llamenos-platform@sha256:<hex>
#
# Two independent checks, both against the registry you name and neither
# reaching ghcr.io:
#   1. `cosign verify` — the keyless signature (and the signed provenance
#      bundle stored beside it) was made by this repository's release.yml, as
#      recorded in the Sigstore transparency log.
#   2. `gh attestation verify --bundle-from-oci` — the SLSA build-provenance
#      attestation stored in the same registry names this repository and its
#      release workflow as the builder.
#
# The reference MUST carry a digest. A tag is a mutable pointer; verifying
# `…:1.2.3` would prove nothing about the bytes a later pull returns. The
# registry serving an image therefore only decides whether you can fetch it,
# never whether you can trust it: pin deployments by `@sha256` and verify here.
#
# Needs `cosign` (v2.4+; v3 for the new bundle format) and `gh` (2.49+) on PATH.
# `gh attestation verify` requires a `gh auth login` session even though it
# reads the attestation from the registry.
#
# A registry on localhost / 127.0.0.1 is spoken to over plain HTTP, as Docker
# itself does; everything else is HTTPS.
#
# Environment:
#   LLAMENOS_REPO         <owner>/<repo> that built the image (default: the
#                         upstream project; set it, or pass --repo, for a fork)
#   LLAMENOS_RELEASE_REF  git ref release.yml ran on (default: refs/heads/main)
#
# Exit status: 0 = every check passed, 1 = a check failed, 2 = usage/environment.

set -euo pipefail

REPO="${LLAMENOS_REPO:-Llamenos-Hotline/llamenos-platform}"
RELEASE_REF="${LLAMENOS_RELEASE_REF:-refs/heads/main}"
OIDC_ISSUER="https://token.actions.githubusercontent.com"

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

die() {
  echo "verify-image: $1" >&2
  exit 2
}

REF=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo)
      [ $# -ge 2 ] || die "--repo needs <owner>/<repo>"
      REPO="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) die "unknown option $1" ;;
    *)
      [ -z "$REF" ] || die "one image reference only"
      REF="$1"
      shift
      ;;
  esac
done

[ -n "$REF" ] || {
  usage >&2
  exit 2
}
case "$REF" in
  *@sha256:????????????????????????????????????????????????????????????????) ;;
  *) die "'$REF' is not <registry>/<path>@sha256:<64 hex>; resolve the tag to a digest first and verify that" ;;
esac
case "$REPO" in
  */*) ;;
  *) die "--repo must be <owner>/<repo>, got '$REPO'" ;;
esac
command -v cosign > /dev/null 2>&1 || die "cosign is required (https://docs.sigstore.dev/cosign/system_config/installation/)"
command -v gh > /dev/null 2>&1 || die "gh is required (https://cli.github.com)"

HOST="${REF%%/*}"
INSECURE=()
case "$HOST" in
  localhost | localhost:* | 127.0.0.1 | 127.0.0.1:*) INSECURE=(--allow-insecure-registry) ;;
esac

WORKFLOW="${REPO}/.github/workflows/release.yml"
IDENTITY="https://github.com/${WORKFLOW}@${RELEASE_REF}"

echo "verify-image: cosign verify ${REF}"
echo "verify-image:   identity ${IDENTITY}"
if ! cosign verify ${INSECURE[@]+"${INSECURE[@]}"} \
  --certificate-identity "$IDENTITY" \
  --certificate-oidc-issuer "$OIDC_ISSUER" \
  "$REF" > /dev/null; then
  echo "verify-image: FAILED — the signature on ${REF} was not made by ${IDENTITY}" >&2
  exit 1
fi
echo "verify-image: OK — signature"

echo "verify-image: gh attestation verify oci://${REF}"
if ! gh attestation verify "oci://${REF}" \
  --repo "$REPO" \
  --signer-workflow "$WORKFLOW" \
  --bundle-from-oci > /dev/null; then
  echo "verify-image: FAILED — no valid build-provenance attestation from ${WORKFLOW} is stored with ${REF}" >&2
  exit 1
fi
echo "verify-image: OK — build provenance"
