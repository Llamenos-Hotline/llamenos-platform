#!/usr/bin/env bash
# On-demand pre-queue E2E rehearsal for ONE pull request (#3688).
#
#   scripts/ci/rehearse-pr.sh <pr-number> [--dry-run]
#
# The E2E suites run only on `merge_group` and `workflow_dispatch`. This script
# is the cheap way to get their verdict BEFORE queueing a PR that changes client
# flows: it builds the tree the queue would test (the PR head merged with the
# current base branch), publishes it as `rehearsal/pr-<N>`, and dispatches
# ci.yml on it. ci.yml's own `changes` job then selects the platforms from the
# diff exactly as it does in the queue; this script selects nothing.
#
# It starts the run and EXITS. It never waits for it, never reads its result and
# gates nothing: the verdict belongs to whoever reads the run
# (docs/runbooks/ci-e2e-rehearsal.md). A rehearsal is advisory and the merge
# queue outranks it for runner capacity, iOS shards above all.
#
# Refuses (exit 1) when the PR is not open, comes from a fork (unreviewed code
# must not reach this repo's runners), or does not merge cleanly with its
# base: the queue would not accept it either, and a conflicted tree has no
# verdict to give. `--dry-run` builds the merge commit and prints it, pushing
# and dispatching nothing.
#
# Test seam: REHEARSE_BASE_REF / REHEARSE_HEAD_REF name LOCAL refs and replace
# the `gh` lookup and the fetch (scripts/ci/rehearse-pr.test.ts). They are only
# honoured together with --dry-run, so a real run can never be pointed at a
# tree that was not fetched from the remote.
set -euo pipefail

usage() { echo "usage: ${0##*/} <pr-number> [--dry-run]" >&2; exit 2; }

PR="${1:-}"
[[ "$PR" =~ ^[0-9]+$ ]] || usage
DRY_RUN=false
case "${2:-}" in
  "") ;;
  --dry-run) DRY_RUN=true ;;
  *) usage ;;
esac
[[ $# -le 2 ]] || usage

if { [[ -n "${REHEARSE_BASE_REF:-}" ]] || [[ -n "${REHEARSE_HEAD_REF:-}" ]]; } && [[ "$DRY_RUN" != true ]]; then
  echo "REHEARSE_BASE_REF / REHEARSE_HEAD_REF are a test seam and require --dry-run." >&2
  exit 2
fi

BRANCH="rehearsal/pr-${PR}"

if [[ -n "${REHEARSE_BASE_REF:-}" && -n "${REHEARSE_HEAD_REF:-}" ]]; then
  BASE_REF="$REHEARSE_BASE_REF"
  HEAD_REF="$REHEARSE_HEAD_REF"
else
  read -r STATE BASE_NAME CROSS < <(gh pr view "$PR" --json state,baseRefName,isCrossRepository \
    --jq '"\(.state) \(.baseRefName) \(.isCrossRepository)"')
  if [[ "$STATE" != "OPEN" ]]; then
    echo "PR #$PR is $STATE; only an open PR can be rehearsed." >&2
    exit 1
  fi
  # A rehearsal runs the PR's code on this repo's runners (self-hosted Macs
  # among them) before anyone has reviewed it. A same-repo author already has
  # write access and could dispatch their own branch; a fork author has none,
  # and must not be handed a run by whoever happens to rehearse their PR.
  if [[ "$CROSS" != "false" ]]; then
    echo "PR #$PR comes from a fork; its code is unreviewed and would run on this repo's runners. Refusing." >&2
    exit 1
  fi
  git fetch --no-tags --quiet origin \
    "+refs/heads/${BASE_NAME}:refs/rehearsal/base" \
    "+refs/pull/${PR}/head:refs/rehearsal/head"
  BASE_REF=refs/rehearsal/base
  HEAD_REF=refs/rehearsal/head
fi

# The merge the queue would test: head into current base. `merge-tree
# --write-tree` merges in the object database only, so nothing here touches the
# working tree or index of whatever checkout this runs from.
if ! TREE="$(git merge-tree --write-tree --no-messages "$BASE_REF" "$HEAD_REF")"; then
  echo "PR #$PR does not merge cleanly with its base; resolve the conflict first." >&2
  exit 1
fi
MSG="rehearsal: PR #${PR} head $(git rev-parse --short "$HEAD_REF") merged with base $(git rev-parse --short "$BASE_REF")"
MERGE="$(git commit-tree "$TREE" -p "$BASE_REF" -p "$HEAD_REF" -m "$MSG")"

if [[ "$DRY_RUN" == true ]]; then
  echo "$MERGE"
  exit 0
fi

# Lease on whatever the branch is now (empty = must not exist): a re-run moves
# only a branch this script wrote, and never another actor's work.
CURRENT="$(git ls-remote origin "refs/heads/${BRANCH}" | cut -f1)"
git push --quiet --force-with-lease="refs/heads/${BRANCH}:${CURRENT}" origin "${MERGE}:refs/heads/${BRANCH}"

# Best effort and informational: the queue outranks this run. Never a gate.
QUEUED="$(gh run list --workflow ci.yml --event merge_group --status in_progress --json databaseId --jq length 2>/dev/null || echo '?')"
if [[ "$QUEUED" != "0" ]]; then
  echo "note: ${QUEUED} merge-queue CI run(s) are in progress. They outrank this rehearsal for runner capacity;" >&2
  echo "      if it sits queued on iOS shards, cancel the rehearsal rather than waiting on it." >&2
fi

gh workflow run ci.yml --ref "$BRANCH"

echo "Dispatched ci.yml on ${BRANCH} (${MERGE})."
echo "Advisory only; this script does not wait. Follow it with:"
echo "  gh run list --workflow ci.yml --branch ${BRANCH}"
echo "Delete the branch when you are done with it:  git push origin --delete ${BRANCH}"
