#!/usr/bin/env bash
# Surface 6 of verify-release-live.yml: the release's app image, in EVERY
# registry the project advertises.
#
#   .github/scripts/verify-image-registries.sh <version> <registry/path>...
#
# The first registry is the signing source (GHCR) and the reference; every
# other one is a digest-identical mirror (scripts/release/mirror-image.sh). For
# each registry, all of these must hold:
#   1. ANONYMOUS pull: the tag resolves with no credential at all. A package a
#      registry holds private looks healthy to the job that pushed it (its token
#      can always read it) and unreachable to everyone else.
#   2. The tag exists there.
#   3. It resolves to the SAME digest as the first registry. A mirror serving
#      another digest serves an image the release never signed.
#   4. scripts/release/verify-image.sh passes on <registry>/<path>@<digest>
#      (cosign signature + build provenance), from that registry alone.
#
# Every registry is checked even after one fails, so a run names all of what is
# wrong. Exit 0 only if every registry passes; 1 otherwise; 2 on bad usage.
#
# The registry is spoken to over HTTPS, except localhost / 127.0.0.1 (plain
# HTTP, as Docker does — this is how the workflow's own test drives it). The
# bearer-token handshake is the standard registry one (WWW-Authenticate on
# /v2/), not anything GHCR-specific, so a Quay or Harbor mirror needs no change.
# The token endpoint that handshake names is the registry's to choose, so it is
# held to the same rule: HTTPS, or plain HTTP on this host for a registry that is
# itself on this host.

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Fixed, never taken from the environment: whatever could replace it would decide
# what counts as a valid signature.
VERIFY_IMAGE="$HERE/../../scripts/release/verify-image.sh"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"
ACCEPT='application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'

if [ $# -lt 2 ]; then
  echo "usage: $0 <version> <registry/path>..." >&2
  exit 2
fi
VERSION="$1"
shift
REGISTRIES=("$@")

FAILED=0
REFERENCE_DIGEST=""
REFERENCE_REGISTRY=""

broken() {
  echo "::error::SURFACE BROKEN: container image — $1"
  echo "❌ $1" >> "$SUMMARY"
  FAILED=1
}

# header <file> <name> — a response header's value, case-insensitively, CR-free.
header() {
  awk -v want="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')" '
    { sub(/\r$/, "") }
    { i = index($0, ":"); if (i == 0) next
      k = tolower(substr($0, 1, i - 1))
      if (k == want) { v = substr($0, i + 1); sub(/^[ \t]+/, "", v); print v; exit } }' "$1"
}

status_of() {
  awk 'toupper($1) ~ /^HTTP/ { code = $2 } END { print code }' "$1"
}

# is_local <authority> — the authority is exactly this host, with or without a port.
is_local() {
  [[ "$1" =~ ^(localhost|127\.0\.0\.1)(:[0-9]+)?$ ]]
}

# token_url_allowed <realm> <registry scheme> — HTTPS anywhere; plain HTTP only on
# this host, and only for a registry that is itself local. The whole authority is
# compared, so `http://localhost:80@elsewhere/` is not mistaken for localhost.
token_url_allowed() {
  local authority
  case "$1" in
    https://*) return 0 ;;
    http://*)
      authority="${1#http://}"
      authority="${authority%%[/?#]*}"
      [ "$2" = http ] && is_local "$authority"
      ;;
    *) return 1 ;;
  esac
}

# resolve_digest <registry/path> — prints the digest on success; on failure
# prints the reason on stdout and returns 1.
resolve_digest() {
  local addr="$1" host path scheme base code auth realm service token_resp token errcode tmp
  host="${addr%%/*}"
  path="${addr#*/}"
  scheme=https
  if is_local "$host"; then scheme=http; fi
  base="${scheme}://${host}/v2"
  tmp="$(mktemp)"

  if ! curl -sS -m 30 -D "$tmp" -o /dev/null "${base}/" 2> /dev/null; then
    rm -f "$tmp"
    echo "could not reach ${host}"
    return 1
  fi
  code="$(status_of "$tmp")"
  auth=""
  case "$code" in
    200) ;;
    401)
      local challenge
      challenge="$(header "$tmp" www-authenticate)"
      realm="$(sed -n 's/.*[Rr]ealm="\([^"]*\)".*/\1/p' <<< "$challenge")"
      service="$(sed -n 's/.*[Ss]ervice="\([^"]*\)".*/\1/p' <<< "$challenge")"
      if [ -z "$realm" ]; then
        rm -f "$tmp"
        echo "${host} requires authentication for /v2/ and offered no token endpoint, so it cannot be pulled anonymously"
        return 1
      fi
      if ! token_url_allowed "$realm" "$scheme"; then
        rm -f "$tmp"
        echo "${host} names a token endpoint that is not HTTPS (${realm}); it was not contacted"
        return 1
      fi
      token_resp="$(curl -sS -m 30 -G "$realm" \
        --data-urlencode "service=${service}" \
        --data-urlencode "scope=repository:${path}:pull" 2> /dev/null)" || {
        rm -f "$tmp"
        echo "could not reach the token endpoint ${realm} for ${addr}"
        return 1
      }
      token="$(jq -r '.token // .access_token // empty' <<< "$token_resp" 2> /dev/null || true)"
      if [ -z "$token" ]; then
        errcode="$(jq -r '.errors[0].code // empty' <<< "$token_resp" 2> /dev/null || true)"
        rm -f "$tmp"
        case "$errcode" in
          UNAUTHORIZED)
            echo "the package ${addr} exists but is PRIVATE, so self-hosters cannot pull ${VERSION}. Operator action: make it public (on GHCR: package settings → Change visibility → Public; GHCR creates every new package private)"
            ;;
          DENIED)
            echo "no package ${addr} is visible anonymously (never published there, or private); nothing can be pulled"
            ;;
          *)
            echo "${host} refused an anonymous pull token for ${path} with an unrecognised answer (code '${errcode:-none}')"
            ;;
        esac
        return 1
      fi
      auth="Authorization: Bearer ${token}"
      ;;
    *)
      rm -f "$tmp"
      echo "${host} answered HTTP ${code:-none} to /v2/"
      return 1
      ;;
  esac

  if ! curl -sS -m 30 -I -D "$tmp" -o /dev/null \
    ${auth:+-H "$auth"} -H "Accept: ${ACCEPT}" \
    "${base}/${path}/manifests/${VERSION}" 2> /dev/null; then
    rm -f "$tmp"
    echo "could not request the manifest for ${addr}:${VERSION}"
    return 1
  fi
  code="$(status_of "$tmp")"
  case "$code" in
    200)
      local digest
      digest="$(header "$tmp" docker-content-digest)"
      rm -f "$tmp"
      case "$digest" in
        sha256:????????????????????????????????????????????????????????????????)
          printf '%s' "$digest"
          return 0
          ;;
        *)
          echo "${addr}:${VERSION} resolved but ${host} reported no usable digest ('${digest}')"
          return 1
          ;;
      esac
      ;;
    404)
      rm -f "$tmp"
      echo "${addr} is public but has no tag ${VERSION}: the release was not published there, so anyone pulling stays on an older version"
      return 1
      ;;
    401 | 403)
      rm -f "$tmp"
      echo "${addr}:${VERSION} is PRIVATE: ${host} answered HTTP ${code} to an anonymous manifest request"
      return 1
      ;;
    *)
      rm -f "$tmp"
      echo "${addr}:${VERSION} answered HTTP ${code:-none} to an anonymous manifest request"
      return 1
      ;;
  esac
}

{
  echo "### Surface 6 — Container image ${VERSION} in ${#REGISTRIES[@]} registr$([ "${#REGISTRIES[@]}" -eq 1 ] && echo y || echo ies) (anonymous pull, one digest, signed)"
  echo
} >> "$SUMMARY"

for addr in "${REGISTRIES[@]}"; do
  echo "::group::${addr}:${VERSION}"
  if ! digest="$(resolve_digest "$addr")"; then
    broken "${digest}"
    echo "::endgroup::"
    continue
  fi
  echo "OK: ${addr}:${VERSION} resolves anonymously to ${digest}"

  if [ -z "$REFERENCE_DIGEST" ]; then
    REFERENCE_DIGEST="$digest"
    REFERENCE_REGISTRY="$addr"
  elif [ "$digest" != "$REFERENCE_DIGEST" ]; then
    broken "${addr}:${VERSION} is ${digest}, but ${REFERENCE_REGISTRY}:${VERSION} is ${REFERENCE_DIGEST}. A mirror must serve the image the release signed, not another one"
    echo "::endgroup::"
    continue
  fi

  if "$VERIFY_IMAGE" "${addr}@${digest}"; then
    echo "✅ \`${addr}:${VERSION}\` — anonymous, \`${digest}\`, signature and provenance verified" >> "$SUMMARY"
  else
    broken "${addr}@${digest} fails signature or provenance verification (scripts/release/verify-image.sh)"
  fi
  echo "::endgroup::"
done

exit "$FAILED"
