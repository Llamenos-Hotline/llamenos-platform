#!/usr/bin/env bash
# scripts/ci/check-bun-image-digests.sh
#
# Reports a stale oven/bun image digest for the pinned Bun tag (#3885).
#
# Dependabot ignores oven/bun (.github/dependabot.yml): a docker bump only
# touches Dockerfiles and would fail scripts/ci/bun-version-pins.test.ts, so
# a Bun bump is ONE manual PR moving every pin together. That ignore also
# drops SAME-TAG digest refreshes — when the registry rebuilds the pinned tag
# (a security rebuild of the base image), nothing proposes the new digest.
# This check is the scheduled signal for that case: it compares every
# digest-pinned oven/bun reference in the repo against the registry's current
# digest for the tag, and fails naming each stale site.
#
# Run by .github/workflows/bun-image-digest-check.yml on a schedule; the
# workflow opens (or comments on) ONE issue while a digest is stale and
# closes it when the pins are current again. To refresh: run
# scripts/update-image-digests.sh and paste the new digests into every site
# it names — one PR.
#
# Exit codes (#3904): 0 = every pin current; 1 = a STALE verdict (the only
# case that files an issue); 2 = NO verdict — the registry was unreachable
# (pull/inspect failed), inspect returned malformed output, the repo is
# misconfigured, or an unexpected error fired the ERR trap. A registry
# failure is reported as a registry failure, never as staleness; its docker
# error goes to stdout so it lands in the workflow's tee'd report.
#
# The image name is assembled from parts so this file carries no literal
# `oven/bun:` pin shape: it is a checker, not a pin site, and the pin guard
# (scripts/ci/bun-version-pins.test.ts) judges pin sites only.
set -Eeuo pipefail

# An unexpected failure is NO verdict, never staleness: without this trap a
# failing command such as mktemp exits the script with its own code, and a 1
# would be filed as a "stale digest" issue (#3904). Stale is the only exit-1
# path, reached solely by the explicit verdict below.
trap 'echo "::error::unexpected failure at line $LINENO — no staleness verdict (#3904)"; exit 2' ERR

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

REPO="oven/bun"

version="$(sed -n 's/^bun[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' .mise.toml)"
if ! printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "::error::.mise.toml must pin an exact Bun version (x.y.z); found '${version}'"
  exit 2
fi

# Every digest-pinned reference in tracked files. docs/ holds historical
# prose, and so does the root CHANGELOG.md (knope writes each entry from a merged
# commit subject, #4216); comment lines are prose, not pins — the pin guard's own rules.
pin_re="${REPO}:[^@[:space:]]+@sha256:[0-9a-f]{64}"
hits="$(git grep -I -n -E "$pin_re" -- . ':(exclude)docs' ':(exclude)CHANGELOG.md' || true)"

stale=()
checked=0
for tag in "$version" "${version}-slim"; do
  sites=()
  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    rest="${hit#*:}"
    text="${rest#*:}"
    trimmed="${text#"${text%%[![:space:]]*}"}"
    case "$trimmed" in '#'*) continue ;; esac
    loc="${hit%%:*}:${rest%%:*}"
    digest="$(printf '%s\n' "$hit" | grep -Eo 'sha256:[0-9a-f]{64}' | head -n1)"
    sites+=("$loc $digest")
  done < <(printf '%s\n' "$hits" | grep -F "$REPO:$tag@" || true)

  if [ "${#sites[@]}" -eq 0 ]; then
    echo "::error::no digest-pinned $REPO:$tag reference found — the check would pass vacuously"
    exit 2
  fi

  # The same lookup scripts/update-image-digests.sh uses: pull the tag, read
  # the digest the registry served (RepoDigests, not the local image id).
  # A failed pull/inspect is a REGISTRY failure, not staleness: exit 2 so the
  # workflow fails the run without filing a "stale digest" issue (#3904). The
  # docker error is echoed to stdout so it lands in the tee'd report.
  if ! pull_err="$(docker pull --quiet "$REPO:$tag" 2>&1 >/dev/null)"; then
    echo "::error::registry unreachable: docker pull $REPO:$tag failed — no staleness verdict (#3904)"
    printf '%s\n' "$pull_err"
    exit 2
  fi
  inspect_err="$(mktemp)"
  if ! current="$(docker inspect --format='{{index .RepoDigests 0}}' "$REPO:$tag" 2>"$inspect_err")"; then
    echo "::error::registry unreachable: docker inspect $REPO:$tag failed — no staleness verdict (#3904)"
    cat "$inspect_err"
    rm -f "$inspect_err"
    exit 2
  fi
  rm -f "$inspect_err"
  current="${current#*@}"
  # Malformed inspect output with exit 0 (empty, `<no value>`, a non-hex
  # digest, a digest followed by junk) is NO verdict, never staleness: it
  # would compare unequal to every pin and file a false "registry now <junk>"
  # issue (#3904). Bash =~ anchors the whole string, so trailing junk on a
  # second line cannot slip past the way a per-line grep would let it.
  if [[ ! "$current" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "::error::malformed docker inspect output for $REPO:$tag — no staleness verdict (#3904)"
    printf 'inspect returned: %s\n' "$current"
    exit 2
  fi

  for site in "${sites[@]}"; do
    checked=$((checked + 1))
    if [ "${site#* }" != "$current" ]; then
      stale+=("$REPO:$tag ${site% *} pinned ${site#* }, registry now $current")
    fi
  done
done

if [ "${#stale[@]}" -gt 0 ]; then
  echo "::error::stale oven/bun image digest(s) for the pinned Bun $version — a same-tag rebuild Dependabot's oven/bun ignore never proposes (#3885)"
  printf '%s\n' "${stale[@]}"
  echo
  echo "Refresh: run scripts/update-image-digests.sh and paste the new digests into every site it names — ONE PR."
  exit 1
fi
echo "oven/bun digests current for Bun $version ($checked pinned reference(s) checked)"
