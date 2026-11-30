#!/usr/bin/env bash
# trust-check.sh — the release trust check, run from the LAST RELEASE'S tree (#3189).
#
# Usage: scripts/release/trust-check.sh [--candidate <git-ref>] [--against <release-tag>] [--record <file>]
#   --candidate  the tree the artifact is built from (default HEAD; the release scripts pass the release tag,
#                CI passes the merge commit)
#   --against    the last release (default: the newest whole vX.Y.Z tag reachable from the candidate whose
#                version is strictly lower than the candidate's and whose commit is not the candidate)
#   --record     write the release record (JSON: what changed, both digests, the verdict) to this file
#
# Why this is a script and not `bun trust-snapshot-cli.ts release-check`: that command run from the
# candidate's own tree is the candidate judging itself. A release that weakens trust-snapshot.ts or
# releaseVerdict would run its own weakened check. So the baseline's tree is exported (git archive: no .git,
# data only), its OWN dependencies are installed there from ITS lockfile, and ITS copy of the CLI reads the
# candidate's objects out of this repository by git (`--root`). Nothing from the candidate runs, and nothing
# of the candidate is installed, before the baseline has decided.
#
# bun is run with the export as its working directory, never the candidate's: bun loads bunfig.toml (and its
# `preload`) from the working directory.
#
# Two cases have no baseline that can judge, and say so instead of passing quietly:
#   - there is no previous release (the first one), or
#   - the previous release predates this check (its CLI does not answer `release-check --probe`).
# Both run the candidate's own CLI with --bootstrap. In `record` mode that only records; the CLI refuses to
# ENFORCE under it, because enforcement the candidate performs on itself is no enforcement.
#
# The file you are reading is itself a release-control file: a candidate that edits it shows up in the
# release-control digest the baseline's check demands a sign-off for (in enforce mode). It is also the one
# link nothing can check from the baseline's side, so the operator running a release reads it.
#
# Environment (for tests and offline runs only):
#   TRUST_CHECK_NODE_MODULES  absolute path of an installed node_modules to link into the export instead of
#                             running `bun install` there.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLI_REL="packages/protocol/tools/trust-snapshot-cli.ts"

candidate="HEAD"
against=""
record=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --candidate) candidate="${2:?--candidate needs a git ref}"; shift 2 ;;
    --against) against="${2:?--against needs a release tag}"; shift 2 ;;
    --record) record="${2:?--record needs a file path}"; shift 2 ;;
    *) echo "usage: trust-check.sh [--candidate <git-ref>] [--against <release-tag>] [--record <file>]" >&2; exit 2 ;;
  esac
done

# A relative --record names a file relative to the CALLER's working directory. Resolve it now: everything
# below runs the CLI from another directory (the baseline export, or the repo root when bootstrapping), and
# the export is deleted on exit — a relative path left as-is would write the record there and lose it.
if [ -n "$record" ] && [[ "$record" != /* ]]; then
  record="$PWD/$record"
fi

cand_commit="$(git -C "$REPO" rev-parse --verify "${candidate}^{commit}")"

SEMVER='^[0-9]+\.[0-9]+\.[0-9]+$'

if [ -z "$against" ]; then
  # The candidate's version: its own tag name, or the package.json version of its tree.
  own=""
  if [[ "$candidate" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    own="${candidate#v}"
  else
    own="$(git -C "$REPO" show "${cand_commit}:package.json" 2>/dev/null | sed -n 's/^  "version": *"\([^"]*\)".*/\1/p' | head -1)"
    [[ "$own" =~ $SEMVER ]] || own=""
  fi
  # Whole releases only: v0.21.25, never the per-platform v0.21.25-android tags cut beside it.
  tags=()
  while IFS= read -r t; do
    [[ "$t" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] && tags+=("$t")
  done < <(git -C "$REPO" tag --merged "$cand_commit" --list 'v[0-9]*' --sort=-v:refname)
  if [ "${#tags[@]}" -eq 0 ] && [ "$(git -C "$REPO" rev-parse --is-shallow-repository)" = "true" ]; then
    echo "could not read the trust configuration: this is a shallow clone with no release tags, so the previous release cannot be found — fetch with full history and tags (git fetch --unshallow --tags) and re-run" >&2
    exit 1
  fi
  # Tags are mutable, so the baseline is never "the newest tag": only a version STRICTLY LOWER than the
  # candidate's counts, and never the candidate's own commit.
  for t in "${tags[@]}"; do
    v="${t#v}"
    if [ -n "$own" ]; then
      [ "$v" != "$own" ] || continue
      [ "$(printf '%s\n%s\n' "$v" "$own" | sort -V | head -1)" = "$v" ] || continue
    fi
    [ "$(git -C "$REPO" rev-parse "${t}^{commit}")" != "$cand_commit" ] || continue
    against="$t"
    break
  done
fi

args=(release-check --root "$REPO" --candidate "$candidate")
[ -n "$record" ] && args+=(--record "$record")

bootstrap() {
  echo "trust-check: $1 — running the candidate's own CLI in bootstrap mode (it records; it will not enforce)" >&2
  cd "$REPO"
  # Only here, where no baseline can judge, is the candidate's own tree installed.
  [ -d "$REPO/node_modules" ] || bun install --frozen-lockfile --ignore-scripts >&2
  # Not exec: the EXIT trap must still remove the export when a baseline was exported but cannot judge.
  local rc=0
  bun "$REPO/$CLI_REL" "${args[@]}" ${against:+--against "$against"} --bootstrap || rc=$?
  exit "$rc"
}

[ -n "$against" ] || bootstrap "there is no previous release to take a baseline from"

export_dir="$(mktemp -d "${TMPDIR:-/tmp}/trust-baseline-XXXXXX")"
trap 'rm -rf "$export_dir"' EXIT
git -C "$REPO" archive "$against" | tar -x -C "$export_dir"

[ -f "$export_dir/$CLI_REL" ] || bootstrap "the baseline ${against} has no trust CLI"

if [ -n "${TRUST_CHECK_NODE_MODULES:-}" ]; then
  [[ "$TRUST_CHECK_NODE_MODULES" = /* ]] || { echo "trust-check: TRUST_CHECK_NODE_MODULES must be an absolute path" >&2; exit 2; }
  ln -s "$TRUST_CHECK_NODE_MODULES" "$export_dir/node_modules"
else
  # The BASELINE's dependencies, from the BASELINE's lockfile, with no lifecycle scripts.
  (cd "$export_dir" && bun install --frozen-lockfile --ignore-scripts >&2)
fi

probe="$( (cd "$export_dir" && bun "$export_dir/$CLI_REL" release-check --probe 2>/dev/null) || true)"
[ "$probe" = "trust-baseline-check/1" ] || bootstrap "the baseline ${against} predates the baseline-run check"

echo "trust-check: judging ${candidate} (${cand_commit:0:12}) with the check from ${against}'s tree" >&2
cd "$export_dir"
# Not exec: the EXIT trap removes the export once the baseline has answered.
rc=0
bun "$export_dir/$CLI_REL" "${args[@]}" --against "$against" || rc=$?
exit "$rc"
