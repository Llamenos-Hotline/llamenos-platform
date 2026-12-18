#!/usr/bin/env bash
# Builds the backend's locally built Docker images ONCE per CI run and hands the
# same bytes to every job that starts the stack (#3797, #2628).
#
# Before this, ten jobs per merge-queue run each ran `docker compose up --build`
# and rebuilt the app image (bun install, the Rust crypto library, the server
# bundle) and three sidecars from scratch, ~33 runner-minutes in total.
#
#   backend-images.sh build   build the four images, label them with the commit
#   backend-images.sh load    docker-load the run artifact (artifact mode)
#   backend-images.sh pull    pull the digests the image job published (registry mode)
#   backend-images.sh verify  prove every image is present and built from THIS commit
#   backend-images.sh names   print the service names, one per line
#
# TWO ways to carry the images, chosen once by the image job and never by a
# consumer (`mode` in the manifest the job outputs):
#
#   registry  merge-group and default-branch runs. Each image is pushed to its OWN package in the
#             internal CI namespace and consumers pull `name@sha256:<digest>`.
#             Never a tag: a tag is mutable, a digest is the content, so no other
#             run (another PR's, with write access included) can substitute an
#             image. The tag `sha-<commit>` is written for humans only.
#   artifact  every pull request (fork, Dependabot, same-repo) and every other branch: a
#             pull request runs its own copy of this script, so it is given no registry login.
#             The job builds locally with no registry credential and ships
#             `docker save` as a run artifact.
#
# A consumer NEVER builds and NEVER falls back from one mode to the other: a
# missing artifact, a tag-only reference, a reference outside the CI namespace, a
# missing image or a source-SHA label that is not this run's commit all fail the
# job with exit status 2 (an infrastructure outcome, not a verdict on the code).
#
# Nothing here may name the release package (`<repo>`, the one release.yml
# publishes to): every reference is `<owner>/llamenos-ci-*`.
#
# Environment:
#   CI_SOURCE_SHA     the commit under test (40 hex), required by every command
#   CI_IMAGE_OWNER    registry owner, lowercase (build and pull in registry mode)
#   CI_SOURCE_REPO    owner/repo, for the OCI `source` label (build only)
set -euo pipefail

LABEL=io.llamenos.ci.source-sha
LOCAL_PREFIX=llamenos-ci
ARCHIVE_NAME=backend-images.tar.zst

# service | build context | Dockerfile (relative to context) | target | CI package suffix
# tests/orchestrator/backend-image-reuse.test.ts compares this table with the
# `build:` of the same service in deploy/docker/docker-compose.yml.
TABLE=(
  "app|.|deploy/docker/Dockerfile|app|backend"
  "sip-bridge|sip-bridge|Dockerfile||sip-bridge"
  "signal-notifier|signal-notifier|Dockerfile||signal-notifier"
  "asterisk|deploy/docker|Dockerfile.asterisk||asterisk"
)

die() { echo "::error title=Backend images::$*" >&2; exit 2; }

field() { local row="$1" n="$2"; IFS='|' read -r -a f <<<"$row"; printf '%s' "${f[$n]:-}"; }
services() { local r; for r in "${TABLE[@]}"; do field "$r" 0; echo; done; }
row_for() { local r; for r in "${TABLE[@]}"; do [ "$(field "$r" 0)" = "$1" ] && { printf '%s' "$r"; return; }; done; die "unknown service $1"; }

need_sha() {
  [[ "${CI_SOURCE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || die "CI_SOURCE_SHA must be the 40-hex commit under test, got '${CI_SOURCE_SHA:-}'"
}
need_owner() {
  [[ "${CI_IMAGE_OWNER:-}" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || die "CI_IMAGE_OWNER must be a lowercase registry owner, got '${CI_IMAGE_OWNER:-}'"
}

local_ref() { printf '%s/%s:%s' "$LOCAL_PREFIX" "$1" "$CI_SOURCE_SHA"; }
package_for() { printf 'ghcr.io/%s/llamenos-ci-%s' "$CI_IMAGE_OWNER" "$(field "$(row_for "$1")" 4)"; }
cache_ref() { printf 'ghcr.io/%s/llamenos-ci-cache:%s' "$CI_IMAGE_OWNER" "$1"; }

# ── build ──────────────────────────────────────────────────────────────────────
cmd_build() {
  local mode="" cache_write=false out=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --mode) mode="$2"; shift 2 ;;
      --cache-write) cache_write=true; shift ;;
      --out) out="$2"; shift 2 ;;
      *) die "build: unknown argument $1" ;;
    esac
  done
  need_sha
  [ -n "$out" ] || die "build: --out DIR is required"
  case "$mode" in registry|artifact) ;; *) die "build: --mode must be registry or artifact" ;; esac
  [ "$mode" = registry ] && need_owner
  [ "$cache_write" = false ] || [ "$mode" = registry ] || die "build: --cache-write needs --mode registry"
  mkdir -p "$out"

  local svc row ctx file target meta images_json='{}'
  while read -r svc; do
    [ -n "$svc" ] || continue
    row="$(row_for "$svc")"
    ctx="$(field "$row" 1)"; file="$(field "$row" 2)"; target="$(field "$row" 3)"
    local args=(buildx build
      --file "$ctx/$file"
      --provenance=false --sbom=false
      --label "$LABEL=$CI_SOURCE_SHA"
      --label "org.opencontainers.image.revision=$CI_SOURCE_SHA"
      --label "org.opencontainers.image.source=https://github.com/${CI_SOURCE_REPO:-unknown}")
    [ -z "$target" ] || args+=(--target "$target")
    if [ "$mode" = registry ]; then
      meta="$out/$svc.metadata.json"
      args+=(--tag "$(package_for "$svc"):sha-$CI_SOURCE_SHA" --push --metadata-file "$meta"
        --cache-from "type=registry,ref=$(cache_ref "$svc")")
      [ "$cache_write" = false ] || args+=(--cache-to "type=registry,ref=$(cache_ref "$svc"),mode=max")
    else
      args+=(--tag "$(local_ref "$svc")" --load)
    fi
    echo "::group::build $svc ($mode)"
    docker "${args[@]}" "$ctx"
    echo "::endgroup::"
    if [ "$mode" = registry ]; then
      local digest
      digest="$(jq -r '.["containerimage.digest"] // empty' "$meta")"
      [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "build: the push of $svc reported no image digest"
      images_json="$(jq -c --arg s "$svc" --arg r "$(package_for "$svc")@$digest" '. + {($s): $r}' <<<"$images_json")"
    fi
  done < <(services)

  if [ "$mode" = artifact ]; then
    verify_labels
    local refs=() s
    while read -r s; do [ -n "$s" ] && refs+=("$(local_ref "$s")"); done < <(services)
    docker save "${refs[@]}" | zstd -T0 -3 -q -o "$out/$ARCHIVE_NAME"
    [ -s "$out/$ARCHIVE_NAME" ] || die "build: docker save produced an empty archive"
  fi
  jq -cn --arg mode "$mode" --arg sha "$CI_SOURCE_SHA" --argjson images "$images_json" \
    '{mode: $mode, sha: $sha, images: $images}' > "$out/manifest.json"
  cat "$out/manifest.json"
}

# ── verify ─────────────────────────────────────────────────────────────────────
verify_labels() {
  local svc ref got
  while read -r svc; do
    [ -n "$svc" ] || continue
    ref="$(local_ref "$svc")"
    docker image inspect "$ref" >/dev/null 2>&1 || die "image $ref is not present: the run's image job did not provide it, and a consumer never rebuilds"
    got="$(docker image inspect --format "{{ index .Config.Labels \"$LABEL\" }}" "$ref")"
    [ "$got" = "$CI_SOURCE_SHA" ] || die "image $ref was built from '${got:-<no label>}', not from this run's commit $CI_SOURCE_SHA"
  done < <(services)
}

cmd_verify() {
  need_sha
  verify_labels
  # The tree the job tests must be the tree the image was built from. Fail closed
  # when it differs; a checkout that is not a git work tree has nothing to compare.
  local head
  if head="$(git rev-parse HEAD 2>/dev/null)" && [ "$head" != "$CI_SOURCE_SHA" ]; then
    die "this job's checkout is $head but the images were built from $CI_SOURCE_SHA"
  fi
  echo "backend images verified: all $(services | grep -c .) carry $LABEL=$CI_SOURCE_SHA"
}

# ── load (artifact mode) ───────────────────────────────────────────────────────
cmd_load() {
  local archive="${1:-}"
  need_sha
  [ -n "$archive" ] || die "load: archive path required"
  [ -s "$archive" ] || die "the run's image artifact is missing ($archive): the image job did not publish it, and a consumer never rebuilds"
  zstd -dc "$archive" | docker load >/dev/null
  cmd_verify
}

# ── pull (registry mode) ───────────────────────────────────────────────────────
# $1 is the manifest JSON the image job output.
cmd_pull() {
  local manifest="${1:-}" svc ref prefix
  need_sha; need_owner
  [ -n "$manifest" ] || die "pull: manifest required"
  [ "$(jq -r '.mode // empty' <<<"$manifest")" = registry ] || die "pull: the manifest is not registry mode"
  while read -r svc; do
    [ -n "$svc" ] || continue
    ref="$(jq -r --arg s "$svc" '.images[$s] // empty' <<<"$manifest")"
    [ -n "$ref" ] || die "pull: the manifest has no image for $svc"
    prefix="$(package_for "$svc")@"
    case "$ref" in
      *@sha256:*) ;;
      *) die "refusing $ref: a registry image is pulled by digest (name@sha256:...), never by tag" ;;
    esac
    [[ "$ref" == "$prefix"* ]] || die "refusing $ref: it is not in this repository's CI package ($(package_for "$svc"))"
    [[ "${ref#"$prefix"}" =~ ^sha256:[0-9a-f]{64}$ ]] || die "refusing $ref: malformed digest"
    echo "::group::pull $svc"
    docker pull --quiet "$ref" >/dev/null || die "could not pull $ref"
    docker tag "$ref" "$(local_ref "$svc")"
    echo "::endgroup::"
  done < <(services)
  cmd_verify
}

case "${1:-}" in
  build) shift; cmd_build "$@" ;;
  load) shift; cmd_load "$@" ;;
  pull) shift; cmd_pull "$@" ;;
  verify) shift; cmd_verify ;;
  names) services | grep . ;;
  *) echo "usage: $0 build|load|pull|verify|names" >&2; exit 64 ;;
esac
