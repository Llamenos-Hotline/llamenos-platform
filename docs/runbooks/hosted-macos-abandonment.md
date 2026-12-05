# GitHub-hosted macOS: why jobs are abandoned at ~15 minutes

**Short answer:** GitHub's arm64 macOS pool sometimes cannot place a job. After
about 15 minutes GitHub stops trying and ends the job as `cancelled`, with no
runner and zero steps. Our 5-job macOS cap, our `timeout-minutes` and our
concurrency groups have nothing to do with it, and nothing we configure moves
it. Investigated in #3495; it is the reason for #2748 and #2756 (#2544).

## How to recognise one

Read the job (`gh api repos/{R}/actions/jobs/{id}`) and its annotations
(`gh api repos/{R}/check-runs/{id}/annotations` — a job id is its check-run id).
An abandoned hosted job has all of these:

- `runner_id: 0`, `runner_name: ""`, `runner_group_name: ""` (no machine was ever allocated)
- `steps: []`
- `started_at == created_at`, and `completed_at` 15–16 minutes later
- `conclusion: cancelled`
- one `failure` annotation: **"The job was not acquired by Runner of type hosted even after multiple attempts"**
- `notice` annotations: **"Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times."**

The annotation is the discriminator. A job cancelled by `cancel-in-progress`
has no runner and no steps either, but it carries no such annotation and usually
ends in seconds (job 130324463603: 0 minutes, no annotation).

## Evidence

### The jobs cited in #3495

The two job ids cited in #3495 belong to **run 42267754102** (a `pull_request`
CI run for #2531), not to run 43208716793. Both are `ios-compile-check` jobs, and
`timeout-minutes` at that head (`3258d24`) was **30**. Neither 65 nor 81 applies
to them. Run 43208716793 (a `merge_group` run) has its own two abandoned jobs,
`ui (1)` and `ui (2)`. Those ran with `timeout-minutes: 65`; 81 was the `build`
job's. All four agree:

| job | run / attempt | name | `timeout-minutes` | created → completed | runner | steps | failure annotation |
|---|---|---|---|---|---|---|---|
| 128064129912 | 42267754102 / 1 | ios-compile-check | 30 | 18:07:16 → 18:22:19 (15m03s) | none (`runner_id` 0) | 0 | not acquired |
| 128076284956 | 42267754102 / 2 | ios-compile-check | 30 | 18:30:23 → 18:45:39 (15m16s) | none | 0 | not acquired |
| 131153414819 | 43208716793 / 1 | ios-e2e / ui (1) | 65 | 11:29:21 → 11:44:23 (15m02s) | none | 0 | not acquired |
| 131153414856 | 43208716793 / 1 | ios-e2e / ui (2) | 65 | 11:29:21 → 11:44:23 (15m02s) | none | 0 | not acquired |

Every job stopped at 15 minutes, well short of its own timeout, so the job
timeout did not end any of them. #2544's title blames a "15-minute timeout",
but no job here had one. Our workflows did not cancel them either: in
43208716793, the self-hosted `ui (0)` and `ui (3)` kept running to 12:27, so the
run itself was never cancelled.

### Our cap was not spent

The org's macOS cap is 5 concurrent jobs, and `llamenos-platform` is its only
consumer: `llamenos-internal` and `llamenos-releases` have never run a workflow.
Every hosted macOS job in every workflow from 2026-11-10 to 2026-11-17 is counted
below. Each row gives how many hosted macOS jobs were *running* while the
abandoned job waited:

| abandoned job | created | running at creation | running during its 15 min |
|---|---|---|---|
| ios-e2e / ui (1), ui (2) | 11-10 16:36 | 0 | 0 |
| ios-compile-check | 11-11 16:12 | 2 | 2 |
| ios-e2e / build (hosted) | 11-11 17:19 | 0 | 0 |
| ios-e2e / ui (1), ui (2) | 11-12 11:29 | 2 | 2 |
| ios-e2e / ui (2) | 11-12 15:59 | 0 | 0–2 |
| ios-e2e / build (hosted) | 11-12 16:43 | 0 | 0 |
| ios-e2e / ui (1) | 11-12 17:40 | 0 | 0–1 |
| ios-compile-check (#2749, job 131373494457) | 11-12 17:45 | 0 | 0–1 |
| ios-compile-check | 11-17 18:06 | 0 | 0 |
| ios-compile-check | 11-17 20:16 | 0 | 0 |

In 9 of the 12, the org had nothing running on hosted macOS when the job was
created, and in 6 of them nothing ran for the whole window. Two jobs running was
the most for any of them. In 11-12 15:59, GitHub placed other jobs while this one waited and then
abandoned it. The comments that say a hosted job "is abandoned when the
repo-wide macOS cap is spent" have the cause wrong. Hitting the cap makes a job
wait in line. Abandonment comes from GitHub's pool.

### Rate, and it is still happening

From 2026-11-10 to 2026-11-17, ci.yml started 253 hosted macOS jobs. GitHub
abandoned **12 (4.7%)**, in bursts (six on 11-12 alone):

| job | acquired | abandoned |
|---|---|---|
| ios-compile-check (`pull_request`) | 118 | 4 (+1 cancel-in-progress, not counted) |
| ios-e2e / build (hosted) (`merge_group`) | 44 | 2 |
| ios-e2e / ui (`merge_group`) | 78 | 6 |

When GitHub did place a job, it did so quickly: queue p50 0.1–0.3 min, p90
2–5 min, max 11.3 min. Abandonment is a separate outcome from a long wait.

The failure still happens after #2756. The weekly CodeQL Swift job
(`codeql.yml:analyze-swift`, `macos-latest`, schedule) was abandoned on
2026-11-30: job 141973325324, 15:47:42 → 16:02:44, no runner, 0 steps, same
annotation.

A run that needs N hosted jobs loses one of them with probability about
1 − 0.953^N. That is ~13% for the old `build (hosted)` + two `ui` shards.

## What GitHub documents

GitHub documents **no queue-time limit for GitHub-hosted runners**, and nothing
about abandonment. [Actions limits](https://docs.github.com/en/actions/reference/limits)
(read 2026-12-05) lists only a self-hosted one:

> Self-hosted | Job queue time | 24 hours | A job can be in the queue for 24 hours before it is automatically cancelled.

For hosted macOS it says only:

> The maximum concurrent macOS jobs is shared across standard GitHub-hosted runners and GitHub-hosted larger runners.
>
> During periods of high demand, jobs that run on macOS runners may take longer to start. GitHub monitors macOS usage and plans capacity to meet demand over time.

with the Free, Pro and Team plans all at 5 concurrent macOS jobs.

The ~15-minute limit and the `cancelled` conclusion are **observed, not
documented**. The documented part is GitHub's own run-time annotation on each
job. So nothing guarantees the 15 minutes stays at 15, or that GitHub won't
change the conclusion.

## Speed when a machine is allocated

Paired by run, so both arms built the same commit in the same merge group
(2026-11-10 to 11-17):

| job | runs | hosted p50 | self-hosted Mac p50 | hosted / Mac (p50; range) |
|---|---|---|---|---|
| ios-e2e build | 42 | 6.8 min | 4.0 min | 1.54× (1.02–2.13) |
| ios-e2e ui shard (mean per run) | 36 | 39.2 min | 30.1 min | 1.30× (0.94–1.64) |
| ios-compile-check (unpaired) | 107 hosted / 56 Mac | 10.7 min (11-10..17) | 6.7 min (12-03..05) | ~1.6× |

The ui shards are not identical workloads: the slowest classes were pinned to
the Mac shards. Hosted was under the 2× bar #3495 set, so speed was never the
problem. Reliability is.

For comparison, the Macs today (2026-12-03 to 12-05): PR-time
`ios-compile-check` waits p50 6.2 min / p90 43.5 min / max 77.5 min for a Mac,
behind merge-queue work. Its 56 runs used ~375 Mac-minutes in 3 days, about one
tier-FULL merge-queue entry's worth of Mac time a day.

## Toolchain

The Macs run Xcode 27; `macos-15` / `macos-latest` default to Xcode 26.x, which
is why ios-e2e once had to build twice. GitHub now names images by major Xcode
version: `xcode-27` and `xcode-27-xlarge`, GA 2026-10-15, arm64 only
([changelog](https://github.blog/changelog/2026-07-16-xcode-27-runner-image-now-in-public-preview)).
Any hosted iOS job that has to agree with the Mac gate should request
`xcode-27`, not `macos-*`. It is the same arm64 pool, so it is abandoned the
same way. `tests/orchestrator/workflow-runners.ts` classifies `xcode-*` as
hosted macOS for that reason.

## What it would take to use the hosted pool

A hosted macOS job cannot be the only path to a verdict anything waits on.
About one job in twenty is abandoned, for reasons we cannot see or influence.
The #2544 rails stay as they are. The hosted pool can still take work off the
Macs in the cases that succeed, if every hosted attempt has a **fallback that
waits**:

1. A `*-hosted` attempt on `xcode-27`, plus the same job on
   `[self-hosted, macOS, ARM64, ios-e2e]` with
   `if: always() && needs.<hosted>.result != 'success'`, so the Mac copy runs
   only when the hosted one produced no green verdict. The aggregate (`ci-status`)
   reads the pair as one verdict: green if either is green, red only on a real
   red. It never reads a lone abandoned hosted job.
2. Accept the cost: +15 minutes before the fallback starts, on ~5% of runs.
   In return, ~95% of those runs take no Mac slot.
3. Teach the #2544 rail the pair, so a hosted job is allowed only when a waiting
   Mac fallback depends on it. Do not just widen the allowlist.
4. Candidates, cheapest first: PR-time `ios-compile-check` (one job, ~125
   Mac-minutes/day), then the nightly `ios-e2e` schedule. The nightly shares its
   jobs with the merge gate, so it needs event-conditioned `runs-on`, which the
   rail does not yet resolve. `ios-nightly-report.yml` must also not file a
   `[nightly-ios-e2e]` issue for an abandonment.

Both candidates touch a merge-reachable job's runner selection. Do not change
it while a release PR is in the merge queue.
