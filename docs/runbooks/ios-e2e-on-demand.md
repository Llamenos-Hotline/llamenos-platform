# On-demand iOS E2E for a PR

Use this when a person or agent has classified an iOS E2E failure and wants one bounded run against an exact PR head. The run reuses `.github/workflows/ios-e2e.yml`'s build, shards, artifacts, and cleanup. It is advisory: the merge queue still runs the required merged-result gate.

## Request a run

Resolve the head and dispatch in two steps. The workflow repeats every check, so a push between these commands produces a stale-head refusal rather than testing the wrong commit.

```bash
PR=123
HEAD=$(gh pr view "$PR" --json headRefOid --jq .headRefOid)
gh workflow run ios-e2e.yml --ref main \
  -f pr-number="$PR" \
  -f pr-head-sha="$HEAD" \
  -f shard=all \
  -f tier=full \
  -f include-quarantined=false
```

Set `shard` to `0`, `1`, `2`, or `3` to run one failed shard. `all` selects every shard in the tier: four for `full`, two for `smoke`. An individual shard must exist in the selected tier. Leave `pr-number` and `pr-head-sha` empty with `shard=all` for the existing ordinary manual run.

The preflight refuses a closed PR, a fork or deleted head repository, a stale or malformed head, a partial PR request, an invalid shard, and a PR with an active merge-group iOS E2E job. It does not cancel merge-group work. A newer request for the same PR supersedes that PR's older on-demand run; queue, nightly, and ordinary manual runs are not cancelled.

## Find the result

The run writes the `ios-e2e/on-demand/pr-<number>` commit status to the requested head SHA. Its target is the Actions run, and its description names the requested shards. The run summary records the PR, exact head, selected shards, run link, and status context. Existing per-shard artifacts retain their usual names and retention.

There is no retry-until-green loop. Read the run and artifacts, classify the failure, and make a new explicit request if another bounded run is warranted.

Part of the CI/test-integrity epic #2981; related to the broader pre-queue E2E visibility request #3688.
