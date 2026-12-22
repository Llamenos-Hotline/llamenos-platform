# Runbook: E2E on a pull request — what a green PR means, and the on-demand rehearsal

## What a green PR does NOT tell you

The end-to-end suites — `e2e` and `desktop-e2e` (desktop Playwright), `android-e2e`, `ios-e2e`, and the full
`ios-build-test` — run only on `merge_group` and `workflow_dispatch`. On a `pull_request` they are **skipped**, and
a skipped required job reads as green. So a PR whose checks are all green **has no E2E verdict at all**. The first
time its E2E result is known is in the merge queue, where a failure ejects the PR after a full queue run.

What a PR *does* prove: the compile gates for the changed paths, plus `android-build-test` (unit, lint, every
compile task), `android-release-logcat` (the release APK scan) and `backend-bdd`, which report on the PR head too (#3788). A skip of any of those with its platform
flag set is wiring drift and fails `platform-suite-coverage` outright — it is never reported as a deferral.

Running the E2E suites only in the queue is deliberate: it bounds runner cost, and that stays. Nothing here moves
a suite onto every PR push.

What the PR now says about it:

- `platform-suite-coverage` annotates and summarises **"E2E NOT RUN on this PR (runs in the merge queue)"**,
  naming each suite the change detection selected and the queue will run.
- `ci-status` repeats it in its own summary and its last log line: *"All checks that ran passed. NOT RUN (they run
  in the merge queue): …"*. It never ends on a bare "passed" while those suites have not run.
- When the change detection selects no platform with a queue-only suite, the summary says **"E2E: not applicable"**.

Read "green" on a PR as *compiled, plus the Android and backend unit/BDD suites*, never *E2E passed*.

## iOS-only change? Use the label route instead

`ios-e2e-on-demand.yml` (#3760, `docs/runbooks/ios-e2e-on-demand.md`) already gives an advisory iOS E2E verdict on
the PR itself: add one of `ios-e2e-full`, `ios-e2e-smoke`, `ios-e2e-shard-0`…`ios-e2e-shard-3` and it runs that
selection on the PR's merge ref, writing an `ios-e2e/on-demand/pr-<N>` commit status. It is bounded to one tier or
one shard, needs no extra branch, and refuses a PR with an active merge-group iOS job.

Prefer it whenever the verdict you want is iOS E2E. The rehearsal below is for the suites that route does not
cover — `e2e`, `desktop-e2e`, `android-e2e` — or for a cross-platform change that needs all of them on one tree.
Do not run both for the same iOS question: that spends the same Mac shards twice.

## Getting the verdict early: the on-demand rehearsal

```bash
scripts/ci/rehearse-pr.sh <pr-number>            # publish the merged tree and dispatch ci.yml on it
scripts/ci/rehearse-pr.sh <pr-number> --dry-run  # build the merge commit, print it, push and dispatch nothing
gh run list --workflow ci.yml --branch rehearsal/pr-<pr-number>
git push origin --delete rehearsal/pr-<pr-number>   # when you are done
```

It builds the tree the queue will test — **the PR head merged with the current base branch** (done in the object
database, so your checkout is untouched) — publishes it as `rehearsal/pr-<N>`, and runs `workflow_dispatch` on
`ci.yml` there. It refuses a PR that is not open, does not merge cleanly, or **comes from a fork**: a rehearsal runs the PR's code on this repo's runners (self-hosted Macs among them) before review, which a fork author has no right to. A re-run replaces the branch with a
lease, so it only ever moves a branch the script itself wrote.

### The same change detection as the queue — do not "simplify" this

The rehearsal runs **only the platforms the change detection selects**, because it is the same `changes` job in
`ci.yml` and the same path map (`.github/scripts/detect-changed-platforms.sh`) the queue uses. On a dispatch
`changes` diffs the dispatched branch against its merge-base with the default branch; the rehearsal branch is
the base merged with the PR head, so that diff is exactly the PR's change. The suites' `if:` gates read the
same outputs (`revalidate` plus the platform flag) on `workflow_dispatch` as on `merge_group`.

Do not replace this with "dispatch everything". A rehearsal that runs every platform is the cost the queue-only
decision exists to avoid, and it spends the scarcest runners on platforms the PR never touched. A PR that selects
no platform dispatches into a run with nothing queue-only to execute, which is correct. A dispatch on the default
branch itself, or one whose fork point cannot be resolved, runs everything by design; that is for an operator
re-running CI, not for a rehearsal of a PR.

### Priority: the merge queue outranks any on-demand run

**Mac runners gate every merge.** A dispatched run competes for the same scarce iOS shards a merge group needs.
An over-eager rehearsal starves the gate it exists to protect: one has sat queued for two hours on iOS shards and
had to be cancelled to let an urgent PR through.

- The merge queue has priority. **A rehearsal is advisory**: it decides nothing and gates nothing.
- The fail-fast watcher (#3869) cancels **merge-group runs only**. A rehearsal is a `workflow_dispatch`, so
  nothing stops it automatically — cancelling it is a human action, and it is the right one.
- If a rehearsal is waiting on iOS (or any) shards while a merge group is waiting too, **cancel the rehearsal**;
  do not wait it out and do not hold the queue for it.
- Rehearse only a PR whose change touches client flows the E2E suites cover. Do not rehearse as a habit, and not
  one PR repeatedly: each run spends the same shards a merge group would.
- A rehearsal never takes a required-check slot: it runs on `rehearsal/pr-<N>`, not on the PR, and does not
  appear in its checks.

### The result belongs to whoever reads it

The script starts the run and exits. It does not wait for it, poll it, or fold its result into the PR, and
nothing should be built that does. Read the run (`gh run view`, the Actions tab); a red rehearsal is information
for the author, and a green one is not a merge approval: the queue still runs the suites on the group's own tree.

## Why this is separate from the guard rail

The required-check set, and the rule that every job `ci-status` depends on can report on `merge_group`
(`tests/orchestrator/guards.test.ts`), are unchanged. This adds visibility and an optional run, and moves no
suite onto every PR push.
