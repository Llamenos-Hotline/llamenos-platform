# On-demand iOS E2E for a PR

Use this when a person or agent wants one bounded iOS E2E run against an open, same-repository PR. `.github/workflows/ios-e2e-on-demand.yml` takes the label and calls `.github/workflows/ios-e2e.yml`, so the run reuses its build, shards, artifacts, and cleanup. It is advisory: the merge queue still runs the required merged-result gate.

A label event executes the PR's event-provided merge ref under `pull_request` cache scope. It does not execute an arbitrary ref supplied to a default-branch dispatch. The Mac jobs have read-only tokens; the status-writing preflight and result jobs never check out or execute PR code.

The status-writing jobs stay in the label workflow. A called workflow may not ask for a permission its caller does not grant, even in a job it skips, and `ci.yml` calls `ios-e2e.yml` with read scopes only: adding a write scope there stops every CI run at startup.

## Request a run

Add exactly one request label:

```bash
PR=123
gh pr edit "$PR" --add-label ios-e2e-full
```

| Label | Selection |
| --- | --- |
| `ios-e2e-full` | All four full-tier shards |
| `ios-e2e-smoke` | Both smoke-tier shards |
| `ios-e2e-shard-0` | Full-tier shard 0 only |
| `ios-e2e-shard-1` | Full-tier shard 1 only |
| `ios-e2e-shard-2` | Full-tier shard 2 only |
| `ios-e2e-shard-3` | Full-tier shard 3 only |

A shard label runs that one shard of the four-shard partition, the same tests the merge queue's `ui (N)` job runs. It has no sibling shards, so the cross-shard flake retry never applies to it.

Use a shard label only after identifying the failed full-tier shard. Label runs exclude quarantined and non-gating screenshot classes. Existing shard balancing, Mac capacity controls, result artifacts, and cleanup are unchanged.

The optional local helper performs the same `gh pr edit --add-label` operation after checking the PR, existing request labels, and active merge-group iOS E2E jobs:

```bash
GH_TOKEN=$(gh auth token) \
GITHUB_REPOSITORY=$(gh repo view --json nameWithOwner --jq .nameWithOwner) \
  bun scripts/ci/ios-e2e-request.ts request "$PR" ios-e2e-full
```

The workflow's hosted preflight re-fetches the PR before any Mac job starts. It refuses a closed PR, a fork or deleted head repository, a head that changed after the label event, a removed or ambiguous request label, an Actions re-run attempt, and a PR with an active merge-group iOS E2E job. It does not cancel merge-group work. An unrelated PR label does not start the suite, cancel a running request, or write a status.

Adding one of the six request labels supersedes that PR's running optional run, before preflight judges the new request. Merge-group, nightly, reusable, and ordinary manual runs have isolated, non-cancelling concurrency groups.

## Rerun after classification

The label remains on the PR as the request record. There is no retry-until-green loop and no workflow token that removes labels. Read the run and artifacts, classify the failure, then explicitly remove and re-add the selected label:

```bash
gh pr edit "$PR" --remove-label ios-e2e-shard-2
gh pr edit "$PR" --add-label ios-e2e-shard-2
```

The Actions **Re-run all jobs** button is refused by preflight, and **Re-run failed jobs** runs neither the suite nor the report. A new label event is required so every run is a deliberate, one-shot request. Remove any existing request label before selecting a different one.

## Find the result

The run writes the `ios-e2e/on-demand/pr-<number>` commit status directly to `github.event.pull_request.head.sha`, with pending and final states linked to the Actions run. Its description names the selected tier or shard. The run summary records the PR, exact head, selection, run link, and status context. Existing per-shard artifacts retain their usual names and retention.

The existing ordinary manual run remains available against `main` only; it has no PR-number, PR-head, or shard-selector inputs:

```bash
gh workflow run ios-e2e.yml --ref main -f tier=full -f include-quarantined=true
```

Part of the CI/test-integrity epic #2981; related to the broader pre-queue E2E visibility request #3688.
