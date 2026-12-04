# Llámenos Fleet — unattended agent dispatch

## What this is

A scheduled dispatch loop that reads open GitHub issues labelled
`agent-dispatchable` from `Llamenos-Hotline/llamenos-platform`, routes each one
to a lane (`backend`, `shared`, `desktop`, `ios`, `android`, `infra`) based on
its `lane:<id>` label, and — once live dispatch ships in the follow-on plan —
hands it to an agent scoped to that lane's owned paths.

Every 30 minutes, `llamenos-fleet tick` runs one pass: it checks the kill
switches and circuit breakers, lists candidate work per lane, judges each
candidate against that lane's rules, claims exclusively (an item labelled for
two lanes goes to the higher-priority one, never both), and then — per lane
mode — either records what it *would* dispatch (`shadow`) or dispatches for
real (`live`).

## What this is not

- **Not live yet.** Live dispatch, PR verification, the review loop, the
  digest, and notifications are the follow-on plan
  (`.superpowers/sdd/2026-09-11-fleet-live-dispatch.md`). Right now every
  lane's `dispatch()` is a placeholder that throws, and the CLI additionally
  refuses to even attempt a pass while any lane is set to `live` — see
  "Kill switches" below.
- **Not a CI system.** It does not run tests, merge PRs, or gate anything.
  Verification and merge are the follow-on plan's job.
- **Not autonomous end-to-end.** It only *selects and would dispatch* work.
  A human still reviews and merges every change through normal PR review —
  the fleet was designed so it can never merge its own changes (see rail 2
  below).

## Safety properties asserted in this branch

**This is not the spec's "eight rails."** The design spec
(`docs/superpowers/specs/`) defines eight rails: (1) non-author verification,
(2) one scheduler, (3) a phone-reachable stop, (4) circuit breakers, (5) a
rehearsed revert, (6) the worker runs in its own worktree, (7) lane modes,
(8) live-lane write scope. **This branch does not implement spec rails 1
(non-author verification), 5 (rehearsed revert), or 6 (worker-in-its-own-
worktree)** — there is no live dispatch yet, so there is no worker output to
verify, no worktree to isolate, and nothing to revert. Those three ship in
the follow-on live-dispatch plan.

What follows is the list of safety properties this branch *does* assert and
unit-test today, in `tests/orchestrator/guards.test.ts` — a reviewer can read
that one file to see every one of them in one place. Rows 1, 7, and 8 below
are spec rails 8 and 7; row 5 is the GitHub-fails-open half of spec rail 3
(phone-reachable stop). Rows 2, 3, 4, and 6 are properties specific to this
branch's shadow-pass scaffolding, not one of the spec's numbered eight.

| # | Property | Owning file |
|---|------|-------------|
| 1 | A `live` lane must have a non-empty write scope, enforced at load time (not merely tested) — a live lane with an empty `owned` list gives the scope breaker nothing to compare a diff against. (Spec rail 8, live-lane write scope.) | `orchestrator/src/config.ts` (`assertLiveLanesHaveScope`), scope parsed by `orchestrator/src/fragments.ts` |
| 2 | The fleet cannot merge its own changes — `orchestrator/` and `tests/orchestrator/` are always high-impact, so a change there can never auto-merge and always reaches a human. **Implemented and unit-tested; wired into the merge/verify path in the follow-on plan** — `classifyImpact` has no runtime caller on this branch today, only test callers. | `orchestrator/src/impact.ts` (`HIGH_IMPACT_PATHS`, `classifyImpact`) |
| 3 | Crypto, protocol schemas, crypto labels, and DB migrations always reach a human, regardless of which lane touched them. Same caveat as above: asserted by `classifyImpact`, which is not yet called anywhere at runtime. | `orchestrator/src/impact.ts` |
| 4 | The never-write list classifies secrets, keystores, and PEM/SSH key files as forbidden for even a lane with no declared scope at all. **Implemented and unit-tested; wired into the merge/verify path in the follow-on plan.** `NEVER_WRITE_PATHS` and `checkScope` are a post-hoc diff classifier, not a write barrier, and have no runtime caller on this branch — so the previous claim that these paths are "unwritable by any lane, unconditionally" was wrong; nothing on this branch stops a write to them from happening in the first place. | `orchestrator/src/config.ts` (`NEVER_WRITE_PATHS`), `orchestrator/src/scope.ts` (`checkScope`) |
| 5 | The GitHub kill switch fails **open**: if the halt-label issue list cannot be read, that is treated as "not halted," not as a halt — an API outage must never look like a silent full stop. | `orchestrator/src/killswitch.ts` (`haltedOnGitHubFrom`) |
| 6 | Exactly one git remote (`origin` → `llamenos-platform`) — a second remote makes it possible to dispatch work at the wrong repository. | `orchestrator/src/gh.ts` (pinned `REPO`), asserted by `llamenos-fleet doctor` and by `tests/orchestrator/guards.test.ts` |
| 7 | Every lane ships `off` by default — no lane is live or shadow out of the box. (Spec rail 7, lane modes.) | `orchestrator/src/config.ts` (`LANES`) |
| 8 | Lane modes are runtime state, never source: turning a dial does not require a human-gated PR to `orchestrator/`, and "every lane starts off" cannot go stale because a mode got hardcoded. (Spec rail 7, lane modes.) | `orchestrator/src/config.ts` (`LANE_MODES_FILE`, `readLaneModes`) — see "Changing a lane's mode" below |

Two more mechanisms sit underneath the list above and are exercised
throughout `tests/orchestrator/`: the single-scheduler pidfile lock
(`orchestrator/src/lock.ts` — spec rail 2, "one scheduler") and the circuit
breakers for dispatch rate and consecutive failures
(`orchestrator/src/circuit.ts` — spec rail 4, "circuit breakers"). Unlike
rails 2 and 4 in the table above, these two run for real on every `tick()`
call today — they are not deferred to the follow-on plan.

## The two kill switches — opposite failure modes, on purpose

| Switch | File | Fails... | Why |
|--------|------|----------|-----|
| **Local halt file** | `~/.llamenos-fleet-disabled` (plus reason in `~/.llamenos-fleet/halt-reason.txt`) | **CLOSED** | A file that exists stops the fleet, and needs no network. This is the switch for "I am at the machine and something is wrong right now." |
| **GitHub halt label** | An open issue labelled `halt` in `llamenos-platform` | **OPEN** | If the issue list cannot be read (API outage, auth failure), that is treated as *not halted*. This is the switch you can pull from a phone, and a network blip must never turn into an invisible, un-alarmed full stop of the fleet. |

Both are checked before every pass (`checkHalt()` in `tick()`), and the
GitHub check is re-checked **between every individual dispatch**, not just
once per pass — a stop takes effect within one worker, not within one
30-minute tick.

There is deliberately no third "soft halt": `halt()` and `resume()` are the
one recovery path for both switches' visible state (the reason file and the
resumed-at marker), so an operator never has to remember two different ways
to clear two different halts.

## Commands

All commands go through the wrapper installed at `~/.local/bin/llamenos-fleet`
(a symlink to `orchestrator/bin/llamenos-fleet`, which resolves the repo root
through the symlink and execs `bun orchestrator/src/cli.ts`). Equivalently,
from the repo root: `bun run fleet <command>`.

| Command | What it does |
|---------|--------------|
| `llamenos-fleet doctor` | Runs every health check (`gh` auth, repo readable, exactly one git remote, every lane has a non-empty parsed scope, not halted, command on `PATH`, last tick pass did not error), **fails when the fleet runtime checkout itself is not current with `origin/main`** — behind, dirty, detached, or unverifiable (see "Runtime provenance" below) — **fails when the dispatch dependency repo has uncommitted changes**, prints current lane modes, and reports the salvage-branch inventory (count of local `salvage/*` branches, naming the ones holding real work — see "Salvage wedges" below). A **quota-shaped halt** (`engine quota exhausted … — retry after <ISO>`, issue #817) is the one halt that is **not** a failed check: it is self-healing — `tick()` resumes the fleet itself on the first pass after the embedded instant — so doctor reports it as a WARN naming that instant, matching `status`'s `degraded` banner; every other halt still FAILs with the `resume` remedy. Exits non-zero if any check fails. |
| `llamenos-fleet status` | Prints halted state, dispatch outcome counts from the last 24h of the ledger, the configured limits, and whether the last recorded tick pass errored. Exits non-zero if the last tick pass ended in `aborted: 'error'`. |
| `llamenos-fleet tick` | Runs one dispatch pass. First fast-forwards the runtime checkout to `origin/main` when that is safe (on `main`, clean, verifiably behind) and **refuses the pass outright when it is not** — see "Runtime provenance" below. Then it checks the kill switches and circuit breakers, lists candidate work per lane, judges each candidate against that lane's rules, claims exclusively (an item labelled for two lanes goes to the higher-priority one, never both), and — per lane mode — either records what it *would* dispatch (`shadow`) or dispatches for real (`live`). Logs the JSON result to `~/.llamenos-fleet/fleet.log` and prints a human-readable summary: `ran`, `attempted`, `failed`, `shadowed`, and the rejection count. Exits non-zero if the pass itself errored (`aborted: 'error'`) or was refused on staleness. |
| `llamenos-fleet halt "<reason>"` | Writes the local halt file and reason, and logs `HALTED`. |
| `llamenos-fleet resume` | Clears the local halt file and reason, records a resume timestamp (which resets the consecutive-failure breaker's window), and logs `RESUMED`. |
| `llamenos-fleet missing-checks [--pr N] [--porcelain]` | Diffs the base branch's LIVE ruleset against what is actually on each open PR's head, and reports any required context that is **absent** rather than red (#1662). Read-only. Exits `1` when a head is blocked forever, `2` when a required set could not be read, `0` on a clean sweep. See below. |
| `llamenos-fleet pr-why <pr> [--porcelain]` | Why is this PR not merging (#2469)? Reads ONE PR's live state and prints a **ranked list of named verdicts**, each with the evidence it was derived from and the remedy — `codeowner-approval-missing` (never reported for a path whose only owner is the PR's author — GitHub treats that as satisfied, so it is the `codeowner-approval-vacuous` note instead, #2897), `automerge-stale`, `not-queued`, `queued-ok`, `required-context-absent` (via `missing-checks`), `review-verdict-stale-by-tree`, `fleet-queue-guard-unsatisfied`, `check-carrier-ambiguous`, `stale-failing-carrier` / `rollup-disagrees` (a required context on which GitHub's `statusCheckRollup` and the derived carrier rule split, #3076), `head-moved`, and the rest of `VERDICT_NAMES` in `orchestrator/src/pr-why.ts`. Read-only: it prints remedies and runs none. Exits `0` when nothing is owed (queued, merged), `1` when blocked, `2` when any verdict could not be observed. See below. |
| `llamenos-fleet queue-sweep [--porcelain]` | Cancels **orphaned `merge_group` runs** (#1868): runs on `gh-readonly-queue/<base>/pr-<n>-<basesha>` branches whose PR is no longer in the merge queue, or is queued with a different base commit than the branch was built from (a dequeued, ejected, or rebuilt entry's old run keeps executing otherwise and holds a Mac mini hostage). Only a run that still has a **non-completed job** is cancelled — liveness is judged by job `status`, never by the run's own status or any `conclusion` (both are unreliable in observed ways; see the module comment in `orchestrator/src/queue-sweep.ts`). An unreadable run list, queue, or jobs list cancels NOTHING (fail closed). Also runs automatically at the start of every `tick` pass, so an orphan lives at most one tick interval; this command is the on-demand form. Exits `2` when the sweep could not decide or a cancel was refused, `0` otherwise — a cancelled orphan is the sweep working, not a defect. |
| `llamenos-fleet queue-feed` | The merge queue's durable owner (#2036). Re-arms auto-merge on PRs that are CLEAN, unarmed, and not in the queue — every ejected PR lands in exactly that state, and nothing else ever looked. Bounds only the ADDITION of never-admitted PRs by queue depth — an ejected or dequeued PR (last merge-queue timeline event a removal) is re-armed at any depth (#2619), and a fleet-dispatched one is given the `queue-cleared` label first, because the queue guard reads it inside the group. Arms only when all four conditions hold (fresh per-PR CLEAN, a cached `fleet/review` PASS for the head's tree and claim, changes that git merges cleanly onto the queue and the same pass's picks, iOS-gate-risk PRs alone), never re-queues a PR whose last queue attempt failed on its own diff, and re-queues a cancellation-only ejection only when it was provably an infrastructure timeout — once per head, recorded on the PR (#2458). Exits `2` when a prerequisite read (the queue, the ruleset) was undecidable. See below. |
| `llamenos-fleet record-verdicts [--queue\|--heads\|--coverage]` | The producer of the unforgeable `fleet/review/recorded` run on every commit the merge queue judges (#3351). `--queue` (every minute) carries a PR's bound App PASS onto its merge-group commit — only when the group's diff for that PR equals the reviewed diff, otherwise a failure saying so; `--heads` (every 5 minutes) records the gate's own no-review-needed skips (knope's release PR, a bot-only PR, a Tier 0/1 diff) on the PR head, re-derived from live reads rather than read from the Actions carrier, and supersedes a recorded green whose review set or description has since changed. `--coverage` is read-only and prints the measurement the ruleset edit waits on. Never reads the Actions `fleet/review` carrier. Runs on the operator's host because the App key must never be an Actions secret. Exits `2` when a prerequisite was undecidable, `1` when a verdict could not be written. See `docs/runbooks/fleet-review-recorded-cutover.md`. |
| `llamenos-fleet review-unstick` | The review's durable owner (#3113). A fleet PR whose opening review request was consumed without a verdict has no event left that could start `fleet/review` again (a push never starts one; a CODEOWNER's request is re-added the instant it is removed; a POST on a pending request emits nothing, #1471), so it used to wait for a human to run a three-step sequence by hand. This pass reads the board's own REQUEST_REVIEW rows for fleet-dispatched, non-draft PRs and drives `rerunReview` — the one implementation of "request again and CONFIRM A RUN STARTED" (#3058) — with the recovery switched on: when the plain request emits no event it submits a **COMMENT** review (never an approval; the event is a literal in the module and a rail pins that) as the reviewer from the operator's own `gh` keyring, identity-checked first, then re-adds the request. Runs at the start of every `tick` pass; because that recovery borrows the codeowner's identity, the tick takes it only when `FLEET_UNSTICK_COMMENT_REVIEW=1` is set in the fleet's environment (off, it still re-requests wherever that works and logs `STALLED`/`FAILED` naming the command to run), while the operator-invoked command and script always may. Acts only on PRs authored by the fleet bot. Never acts on a head that is under 10 minutes old, on a head with a `REVIEW_RERUN_WORKFLOW` run still queued or running (the model review takes minutes and the carrier reads `NO-VERDICT:unreviewed` throughout), or on a head that already spent 3 evaluations (it reports `STALLED` instead — no request storm), and never on a PR that holds a verdict. Every action and refusal is logged with the PR number. A machine without the reviewer's stored credential reports the PR stalled and names `gh auth login --user <reviewer>`. Exits `1` when any PR could not be re-fired or is out of evaluations. `scripts/fleet-rereview.ts <pr>` is the same recovery for one PR. |

### `queue-feed`: the queue had no owner (#2036)

Entering the merge queue consumes a PR's auto-merge request. A PR ejected
from the queue — because a sibling's shard failed the ALLGREEN group, or a
flake did — comes out CLEAN with no auto-merge armed, and nothing ever
re-armed it: the tick arms only PRs the fleet itself just opened, and GitHub
never re-arms on its own. Measured 2026-10-20: the queue sat empty for 5h17m
with 13 open PRs CLEAN, ten carrying a `fleet/review` PASS for their head's
tree. Non-fleet PRs (a human's, a manually dispatched worker's) sat in the
same state from birth.

The feed runs on its own timer (every 15 minutes, offset from the tick) and
tops the queue up to the live ruleset's `min_entries_to_merge`, never past
`max_entries_to_merge`. That depth bound applies to **adding** a PR the queue
never admitted; it does not apply to **re-arming** one the queue admitted and
dropped (#2619). An ejected or dequeued PR is recognised by the *last* event of
its merge-queue timeline being a removal (`autoMergeRequest` is null for a
queued PR and an ejected one alike, and the queue listing only says who is
queued now), and it is restored at any queue depth — the old single
"`satisfied`" early return skipped the whole scan exactly when ejections are
most likely, and left seven green PRs unarmed for ~75 minutes at depth 18.
A history that cannot be read is never taken as an ejection. A fleet-dispatched
PR (`fleet/<lane>/<item>`) is given the `queue-cleared` label before it is
armed — the queue guard (`fleet-verify.yml`) reads the PR inside the merge
group, after the auto-merge request is consumed, so without the label the entry
is rejected again in seconds — and a PR whose last attempt failed *only*
because the guard refused that unsignalled entry is eligible again (the failure
is the entry's, not the diff's). The label is applied at the single arming
point (`armAutoMergeWithQueueClearance`, `automerge.ts`, behind cli.ts's
`enableAutoMerge`), not per caller, so the tick's
post-review arm is labelled too, not only queue-feed's (#2689); a rail in
`tests/orchestrator/automerge.test.ts` fails if any other arm path appears.
A PR is queued only if **all** of:

1. A **per-PR** `gh pr view` says `CLEAN` — the list form's
   `mergeStateStatus` is stale, so the list enumerates numbers and never
   judges readiness.
2. The review verdict cache holds a **PASS for this exact head tree and
   title/body claim** under the current review set, and no FAIL — the honest
   record, not the check colour. The gate's three no-review-needed greens
   (knope release PR, all-bot-authored, Tier 0/1) are re-derived with the
   gate's own rules, and a profile in the review set disables the last two
   exactly as in the gate.
3. Its changes **merge** into the group it would join — under ALLGREEN one
   conflict fails the whole group. Every file it shares with a queued PR or
   an earlier selection of the pass is rebuilt as the group would hold it
   (base tip, then each earlier member's change, in queue order) and the
   candidate's change is three-way-merged on top by git itself
   (`git merge-tree --merge-base`, in a scratch object store —
   `src/merge-sim.ts`, #2570). Whole-file disjointness refused every pair
   touching `package.json`, a locale or `PROTOCOL.md`, ~95% of which merge
   cleanly; ordinary source overlaps mostly do conflict and are still
   refused. A file that cannot be replayed (unreadable, added/deleted/renamed
   on a side, binary, more than 25 shared files) counts as a conflict.
4. An **iOS-gate-risk** PR is queued only **alone**: into an empty queue, as
   the pass's only selection. That is two questions (#2548,
   `src/ios-isolation.ts`): the diff *schedules* the iOS gate (the shared
   platform map says `ios=true`) **and** it changes something the queue-only
   iOS jobs execute that no `pull_request` check exercised — iOS sources and
   tests, the crypto/protocol/i18n inputs compiled into the app, an existing
   English string, the gate's own scripts and `ci.yml` jobs, the toolchain.
   A version-only `Info.plist` bump, keys added to `en.json`, non-English
   locales, a `package.json` change to `version` or a non-gate script, and a
   `ci.yml` edit outside the iOS jobs schedule the gate but cannot change its
   verdict, and are batched like any other PR. A read that cannot be made
   isolates.
5. It is **not held** (#2814, `src/merge-hold.ts`). A PR carrying the
   `merge-hold` label is never armed. Neither is one whose last merge-queue
   event is a removal by anyone **other than the merge queue itself**
   (`github-merge-queue`, whose removals are ejections and merges): a person
   dequeuing a PR is a decision, not a transient — #2788 was dequeued for a
   recorded regression and re-queued by this feed 3m19s later. The feed writes
   that hold onto the PR as one comment naming who held it and when, and THEN
   the `merge-hold` label (#2876): a hold whose record did not land is not
   labelled — the dequeue still holds it and the next pass retries. A labelled
   PR with no such comment (applied by hand) is reported **UNEXPLAINED** in the
   skip list and the log and gets one note saying so; it is never auto-released.
   Hold on purpose with `llamenos-fleet merge-hold <pr> --reason "…"` (comment,
   then label). **To release a hold,
   remove the `merge-hold` label**; a dequeue hold is released only by a label
   removal *after* the dequeue (a new push does not release it). An unreadable
   queue history is not armed. The check lives at the single arming point
   (`armAutoMergeWithQueueClearance`), so the tick's arm refuses a held PR too;
   queue-feed asks first only so its summary reports the skip as a hold.

The **not-a-retry guard**: a PR whose latest queue attempt (a `merge_group`
run whose branch names it) failed on a shard its own diff schedules is a
defect to fix, not a retry — skipped, with the shard named. Shard failures
are attributed by the same platform flags that scheduled them
(`QUEUE_ONLY_JOB_FLAGS`, bound to ci.yml's `revalidate`-gated jobs by a
test); a failed shard the diff could never schedule is the ejection this
feed exists to recover from; a shard the map does not know attributes to
every candidate — the closed direction.

### How the merge queue's throughput is actually set (#2656)

The ruleset's numbers read as if the queue batched: `max_entries_to_merge: 5`,
`min_entries_to_merge: 5`, `min_entries_to_merge_wait_minutes: 5`. It does not,
and the reason is not a missing setting. Measured 2026-11-10, queue 20 deep:
one `AWAITING_CHECKS`, nineteen `QUEUED`; every `merge_group` run's branch
(`gh-readonly-queue/main/pr-<N>-<base sha>`) names one PR and its head commit
is a single squash on the previous group's head. `merge_group` CI: median 30
min, 22 runs, 2-93 min.

What GitHub does (docs: "managing a merge queue"; rules API):

- **A CI run is never shared between PRs.** Each entry gets its own
  `merge_group` branch, stacked on the previous entry's group head, and its own
  run. The docs say it outright: "Merge limits do not combine `merge_group`
  builds." So "several PRs in one group, one CI run" does not exist to be
  enabled — "one PR per group is inherent", and the name `max_entries_to_merge`
  describes landing, not building.
- **`max_entries_to_build` is BUILD CONCURRENCY** (the docs' "Build
  concurrency": the maximum number of `merge_group` webhooks to dispatch; the
  rules API: "queued pull requests requesting checks and workflow runs at the
  same time"). It is not a group size and it is not "groups at once" as
  distinct from entries — an entry is a group.
- **`min/max_entries_to_merge` only decide how many already-green stacked
  entries land together**, and "only affect merges … once one or more
  `merge_group` has satisfied build checks". A green entry can wait for company
  only if later entries are building or built, so `min_entries_to_merge: 5` is
  reachable only with `max_entries_to_build >= 5`. At `max_entries_to_build: 1`
  it is dead configuration: every merge is released by the wait timer and the
  maximum of 5 is never approached.

So batching and concurrency cannot be separated: the only way to get more than
one entry landing per cycle is more than one entry building. And concurrency
is not free of CI cost, which is why the Mac runners gate it: `ci.yml` diffs a
`merge_group` against the TARGET branch, not the previous entry (#1594), so an
entry stacked behind an iOS-gate PR runs the iOS leg too until that PR has
merged. At build concurrency 1 each entry is built on a `main` that already
holds its predecessor, so a backend-only PR never pays for the iOS PR ahead of
it; at 2+, it can. The prerequisites for raising it are Mac disk headroom
(#2533, #2401, #2644) and the queue's order, below.

Order: the queue is strictly FIFO by enqueue time, and nothing in the API
reorders it. The only lever the fleet owns is *admission* — which PR is armed
when. That is why `queue-feed` queues an iOS-gate-risk PR only alone (rule d
above): a 2-minute backend PR enqueued behind a 90-minute iOS PR costs 90
minutes of wall clock for both.

`queue-feed` now reads `max_entries_to_build` and
`min_entries_to_merge_wait_minutes` with the rest of the rule and prints, on
every pass, a `DEAD CONFIG:` note when `min_entries_to_merge` exceeds the build
concurrency, and a note stating the serial drain rate when it is 1
(`mergeQueueConfigFindings`). The ruleset itself is the operator's: this
command reports it, it never edits it.

### Infrastructure ejections: re-queued once, never a failure (#2458)

A job killed by its own `timeout-minutes` cannot retry itself, and an
external rerun is refused (`403: The workflow run containing this job is
already running`) until `ci-status` has concluded and the group ref is gone —
so no job-level retry can save a merge group. The recovery has to happen
after the ejection, by re-queueing the PR. `classifyAttempt`
(`orchestrator/src/queue-attempt.ts`) decides whether an ejection was
infrastructure, and the predicate is:

1. **No job in the attempt is in the failure class** (`failure`, `timed_out`,
   an unset or unknown conclusion — anything but `success`/`skipped`/`neutral`/
   `cancelled`), the rollup aside. A transient stall can surface as a genuine
   `failure` (#2479), indistinguishable from a real assertion failure, so a
   failure is **never** re-queued as infrastructure — the failure verdict is
   decided before any cancellation is read.
2. The ejection's **causes** are the cancelled jobs that ended no later than
   the rollup's own failure (a job cancelled afterwards is the sweep cleaning
   up, not a cause), and there is at least one.
3. Each cause was **killed at its configured limit**: the end of its first
   `cancelled` step, measured from the job's start, within
   [limit − 10 s, limit + 60 s]. The limit is the job's literal
   `timeout-minutes` in the workflow file **at the run's own commit**
   (reusable workflows followed). GitHub reports a timeout as `cancelled`,
   so conclusion alone cannot separate it from a human cancel. The job's own
   end is not the measure: a stalled runner's post-steps ran 300 s past the
   kill on 2026-11-05.
4. Each cause was **blocked, not slow**: at least 3 recent successful runs of
   the same job in the same workflow, and the slowest took at most a third
   of the limit.

Every unreadable input is "not proven", never "proven". **The cap** is one
automatic re-queue per PR per head SHA, recorded as a marker comment on the
PR *before* arming (rule V: visible; and the record survives the host). A
second infrastructure ejection on the same head is skipped with the evidence
logged and left for a human. The fleet log line reads
`queue-feed: pr N: INFRA RE-QUEUE (1 of 1 for head <sha12>) — merge-group
run(s) R ejected by timeout only: "<job>" (run R) killed S s after it
started, against its configured timeout-minutes: M (…s); normally a–b s
(median m s over n successful runs) — k× its slowest normal run`. An
infrastructure re-queue still passes every other feed condition, and re-enters
at the back of the queue.

The feed arms through the tick's one existing arming call (`gh pr merge
--auto --squash`, no bypass flags), so the guards rail — exactly one arming
site — holds by construction. It respects the halt switches like everything
else the fleet does, and a prerequisite read that fails (the queue, the
ruleset, a queued PR's file list) is `CANNOT DECIDE` and exit 2, never a
quiet pass: a detector that cannot tell ejected from queued must say so.


### `missing-checks`: the blockage no other command can see (#1662)

A required status check has three states on a head, not two: pass, fail, and
**never created**. The third is invisible to everything that enumerates what
is on the commit. `gh pr checks --required` lists the contexts it *finds*, so
a context nothing ever posted produces no row and no complaint — while the
ruleset still refuses the merge. The PR reads `mergeStateStatus: BLOCKED`
with every visible check green and nothing to click.

This is not hypothetical. Measured 2026-10-07: `ci.yml`'s `ci-status` rollup
job (`needs:` all twenty other jobs, `if: always()`) and `codeql.yml`'s
`CodeQL` rollup were both observed **never created at all** — the run
concluded `failure` with not one failing job, and the required context was
absent instead of red. Five runs that day; two PRs silently dropped out of
the merge train.

`if: always()` cannot defend against this, because it is evaluated when a job
is *created* and says nothing about a job that is never created. Nor can a
`needs:` entry: one affected run lost `e2e`, a member of `ci-status`'s own
`needs:` list, the same way.

**The cause is GitHub-side, and the evidence is in the scheduling times, not
in our YAML.** Every dropped job's schedulable moment — the completion of the
last dependency it was waiting on — fell inside one of two GitHub Actions
availability incidents published on githubstatus.com for that day (15:06–15:16
UTC and 16:52–17:01 UTC). The control case: one run whose last dependency
finished at 15:06:15Z had its `ci-status` start at 15:06:18Z, three seconds
ahead of the window — it was created and it reported. And the disproof of any
`needs:`/`if:` explanation: in two runs, `docker-canary` — a job whose ONLY
`needs:` is `ci-status` — was created (as `skipped`) while `ci-status` itself
never existed. No evaluation of our workflow files can produce that ordering.

So there is nothing to fix in the YAML, and the deliverable is detection plus
a known recovery (re-run the run). What the command adds over `board`:

- **`ABSENT_PENDING` vs `ABSENT_SETTLED`.** An absent context is only a defect
  once nothing can still post it. While any workflow run on the head is queued
  or in progress, an absent context is simply early. Once *every* run on the
  head has completed, an absent required context will never arrive. `board`
  collapses both into one `WAITING` row, which is why this was undiagnosable.
- **The dropped-job fingerprint.** A run that concluded `failure` with no
  failing job did not fail — it lost a job. The command names the run and the
  `gh run rerun` that recreates it.
- **Worst ACROSS apps, latest WITHIN an app.** `CodeQL` is satisfied by a
  `github-actions` rollup *and* by GHAS's `github-advanced-security` alert
  gate, and both count — so carriers are collected across the Checks API and
  the legacy commit statuses and the verdict is the WORST across apps. Within
  one app it is the opposite: a re-run leaves the superseded conclusion on the
  commit, and GitHub counts only the later one. Measured on #1671, where
  `fleet/verify` carried `cancelled` (19:32:57Z) and `success` (19:33:43Z),
  both `github-actions`, and GitHub read the PR `CLEAN`. Note what is *not* a
  usable signal: GraphQL reports `isRequired: true` on **both**. It answers
  "does this name gate the merge", not "is this the run that counts".
  Superseded carriers are still printed — dropping a red signal without a
  trace is the failure class this command exists to correct — they just do not
  decide the verdict. Every carrier on both sides of the line carries its
  `startedAt`, and the parenthetical describes what its contents ARE ("not
  counted — an earlier run of the same app") rather than what superseded them.
  Both of those are scars: the first wording named the discarded carrier in
  the slot where it had just promised the superseder, so on #1718 it asserted
  that the *failure* was the later run when the counted `success` was, and a
  reader nearly took it as evidence the PR's review of record was a rejection.
  An inverted explanation is worse than none — it defeats the only reason to
  print the discarded carrier. The timestamps are load-bearing too: when both
  carriers share a conclusion (live on #1653, two `github-actions` failures
  2m46s apart) they are the only thing that distinguishes them. Getting this backwards is worse than
  the bug the command detects: re-runs are routine, so a tool taking the worst
  within an app cries wolf on nearly every PR, gets ignored, and is then
  ignored on the day it is right.
- **`neutral` is reported as what it is.** GitHub accepts `neutral` and
  `skipped` as satisfying a required check, so the command scores them PASS —
  it has to agree with GitHub about whether a merge is blocked. But `neutral`
  is also exactly how GHAS reports "I could not judge" (a refused SARIF
  upload, "configurations not found"), so a context whose only carriers are
  neutral/skipped is flagged `neutral-only`. Passing and having-been-judged
  are different facts.

```
$ llamenos-fleet missing-checks --pr 1642
#1642 (fix/1633-ios-wire-keys) head 92d2f27e base main — mergeStateStatus=BLOCKED
  9 workflow run(s) on the head, 0 still in flight
  ABSENT_SETTLED ci-status      no carrier on this head  <-- ABSENT AND SETTLED: nothing can post it any more
  PASS           gitleaks       github-actions=success@2026-10-07T16:50:29Z
  ABSENT_SETTLED CodeQL         no carrier on this head  <-- ABSENT AND SETTLED: nothing can post it any more
  PASS           fleet/verify   github-actions=success@2026-10-07T18:38:02Z  (not counted — an earlier run of the same app: github-actions=success@2026-10-07T16:50:30Z)
  PASS           fleet/review   github-actions=success@2026-10-07T18:37:38Z  (not counted — an earlier run of the same app: github-actions=failure@2026-10-07T16:50:29Z)
  run 37655183555 (CI, pull_request, attempt 1) concluded failure with 20 jobs and none of them failing
    -> a job was never created. Re-run the run to recreate it: gh run rerun 37655183555
  BLOCKED FOREVER on: ci-status, CodeQL — a re-run of the owning workflow is the only recovery
```

Naming one PR with `--pr N` always prints its full table, including a context
that is merely red; the sweep across every open PR stays quiet unless a head is
actually notable, so forty healthy heads cannot bury the one that matters.

An unreadable ruleset is reported `CANNOT DECIDE` and exits `2`, never as a
clean head: a tool that reports nothing wrong when it could not read the
requirements is the same class of defect as the one it exists to catch.

`tests/orchestrator/missing-checks.test.ts` drives every case from payloads
captured verbatim off the live API (`fixtures/missing-checks/`), including the
head that was really blocked — a detector verified from its own configuration
is not verified.

### `pr-why`: a diagnosis that needs no recall (#2469)

"Why is this PR not merging?" used to be answered by somebody remembering a
list of GitHub API traps. Two were got wrong on #2450 in one night and cost
~23 hours on a release PR that was mergeable the whole time:

- **`reviewDecision` is permanently `""` here.** `main` requires code-owner
  review with an approving count of 0, and with a zero threshold GitHub never
  computes a decision. `pr-why` never reads the field: the code-owner answer
  comes from CODEOWNERS, the changed paths and each writer's latest review.
- **A stale auto-merge is never re-evaluated.** Armed while BLOCKED, the PR
  went CLEAN and nothing happened. CLEAN + `autoMergeRequest` populated + not
  in the queue is `automerge-stale`, and the remedy is disable → confirm
  `null` → re-arm.

```
$ llamenos-fleet pr-why 2470
pr-why #2470  fix/2463-named-scope → main  head fa58ef9
  mergeStateStatus=BLOCKED · merge queue: absent · auto-merge: not armed

  1. draft  [BLOCKER]
     evidence: isDraft=true
     remedy:   gh pr ready 2470
  2. review-never-requested  [BLOCKER]
     evidence: no fleet/review carrier on the head and every run on it has finished
     evidence: requested_reviewers is empty — a push never starts a review
     remedy:   request a review from llamenos-auto on #2470
  3. codeowner-approval-missing  [BLOCKER]
     evidence: main requires code-owner review; 2 owned path(s) have no APPROVED review from an owner: …
     …
result: BLOCKED — 3 blocker(s) (exit 1)
```

Two properties are bound by tests, not by this paragraph:

- **Read-only.** Every call goes through `ghRead`, which refuses any argv that
  could write (a method flag, a field on a REST path, a GraphQL mutation, any
  `gh` subcommand but `api` and `pr view`) — including the `missing-checks`
  reads it composes with. `tests/orchestrator/pr-why-readonly.test.ts` captures
  every process the default path spawns under `execFile`; the `pr-why` rail in
  `guards.test.ts` pins the file's imports and its single `gh` call.
- **Absent is never fine.** Every observation is a value or the reason it
  could not be read. A failed read is an `unknown` verdict naming it, and the
  exit is `2` — a 502 means "could not ask", not "did not happen". A BLOCKED
  PR with nothing found is `blocked-unexplained`, never a clean bill.

Queue membership is read off the PR itself (`mergeQueueEntry`, cross-checked
against `isInMergeQueue`), never inferred from `autoMergeRequest`, which is
consumed on entry. `fleet/review`'s outcome token is the message of its
`fleet/review outcome` annotation — the job has no `checks: write`, so the
check run's `output.title` is always empty.

**Required checks are judged against GitHub's own rollup (#3076).** The
per-app latest-by-`started_at` carrier rule (`missing-checks`, #1662) is a
DERIVED verdict; the merge box gates on the head's `statusCheckRollup`, which
counts the latest run of each check suite attached to the PR. The two can
split: on #3032 a `workflow_dispatch` of `fleet-review.yml` published a newer
PASS in its own suite, the derived rule read PASS, and GitHub kept counting the
older failing `pull_request` carrier — rollup FAILURE, PR BLOCKED, and
`pr-why` said `blocked-unexplained` with "every required context passes".
Every required context is now compared with the rollup, and a split is a named
verdict, never silence:

- `stale-failing-carrier` (blocker) — GitHub counts a failing carrier the
  derived rule does not pick. It names the carrier GitHub counts (suite,
  workflow run, event), the one latest-by-`started_at` picks, and the
  carriers outside the rollup; the remedy is to refresh the counted carrier
  IN PLACE (`gh run rerun <its run>`, or for `fleet/review` a genuine review
  request), never another suite. Do not arm a PR carrying it.
- `rollup-disagrees` (unknown, exit 2) — any other split (derived FAIL /
  GitHub PASS, a carrier one side lists and the other does not).

An unreadable rollup is `unknown`. An ABSENT context agreeing on both sides
stays `missing-checks`'s `required-context-absent`.

### `attempted` vs `failed` vs `shadowed`

- `shadowed` — items a lane in `shadow` mode *would* have dispatched; nothing
  was attempted.
- `attempted` — every real `dispatch()` call made (lanes in `live` mode
  only), whether it succeeded or threw. **This is not a success count.**
- `failed` — the subset of `attempted` that threw and was recorded as a
  `FAILED` ledger row.

`attempted` was named `dispatched` in an earlier draft of this code; it was
renamed because "N dispatched" reads as "N succeeded," which is false the
moment any of them throw — a thrown dispatch is caught, recorded `FAILED`,
and the pass continues rather than aborting.

### Live dispatch is not implemented yet

Live dispatch (an agent actually picking up an issue and opening a PR)
ships in the follow-on plan. Until then:

- `llamenos-fleet tick` checks every lane's mode **before** doing anything
  else. If any lane is `live`, it prints which lane(s) and exits 1 without
  running a pass at all — it does not even read GitHub or take the lock.
- If that guard were ever bypassed, the `dispatch()` implementation wired
  into `tick()` is a placeholder that always throws
  (`live dispatch not implemented — keep lanes in shadow mode`). That
  placeholder is a second line of defence only; the CLI-level refusal above
  is what an operator will actually see.
- **`shadow` is the only mode with real content today.** `off` does nothing;
  `live` is refused.

## Review (#1158)

**Assigning a reviewer, or re-requesting review, is what triggers a review.**
Request one from `llamenos-auto` (or from `rhonda-rodododo` on the `release`
PR) and `fleet/review` runs. Nothing else fires it — no label, and never a
push.

**The orchestrator makes that request itself when a worker's PR appears
(#1760).** `realDispatch` calls `requestReviewAtOpen`
(`orchestrator/src/review-request.ts`) in the same step it links the issue
(it deliberately does not arm
auto-merge, #2732), so a fleet PR is never born with an empty
`requested_reviewers` list — before this, every one was, and `fleet/review`
could only ever republish `NO-VERDICT:unreviewed` on it: permanently
BLOCKED, since a push never starts a review. The request is confirmed by
the `review_requested` EVENT COUNT advancing, never by the POST response
(a POST naming an already-pending reviewer succeeds and emits no event);
when the count does not advance the reviewer is DELETEd and re-POSTed. An
already-pending trigger reviewer at PR open (the CODEOWNERS auto-request)
is success, not a retry — re-firing a CODEOWNER's request is the
non-terminating loop #1471 measured. Whom to ask is `reviewTriggerLogins`
over the PR's live author, so the author is never asked (GitHub's 422).
A PR that still ends up with `fleet/review` ABSENT or
`NO-VERDICT:unreviewed` **and** an empty `requested_reviewers` list is
named `REQUEST_REVIEW` on `llamenos-fleet board` — uncapped, so every dead
PR shows, not just the oldest.

**The agent decides which reviews to run from the labels and from the PR
itself.** The general non-author review always runs. On top of it:

- a label ending `-reviewer` names an agent in `.claude/agents/` — e.g.
  `crypto-security-reviewer`;
- the PR's own content adds what nobody asked for — a crypto diff (by changed
  path or by the PR's own description) gets the crypto review either way.

They all run **concurrently, in one job**, and report **one check**:
`fleet/review`. Any FAIL fails it; so does a reviewer that could not run.

**A FAIL must be the diff's fault (#1664).** Every reviewer reads the same
`DIFF_SCOPE_CONTRACT`: FAIL for a defect *this diff is responsible for* —
including one whose broken line is unchanged, like a rename that leaves a call
site stale or a guard the diff removed. A defect that is equally present at
the base commit is **reported, not rejected**: the author cannot fix it inside
this PR's scope, so a red check there has no in-scope remedy and is pure
churn. The reviewer puts it under `## Out-of-scope findings` instead, and that
section is hoisted to the top of the check's own summary — so a *green*
`fleet/review` can still be carrying something for a human to file as its own
issue. Nothing turns a FAIL green: the section is additive reporting, never a
softened verdict.

**The findings land on the PR.** Each reviewer's full text is posted as a PR
comment — on a FAIL too, since that is the case whose reasoning you actually
need. A comment, never a GitHub *review*: an approving review from the fleet
would be one GitHub counts. Re-requesting a review on an unchanged diff
re-posts nothing.

**Labels are the worklist.** Once the whole set passes, the job removes the
`-reviewer` labels it acted on, so what is left on a PR is what is still
owed. A FAIL clears nothing — that is what makes the next review request
re-run it.

**Verdicts are cached per judged tree and description.** A PASS *and* a
substantive FAIL are both recorded against the head commit's **tree** (#2014)
and a digest of the PR's **title and body** as the reviewer was shown them
(`claimDigest`, #2336), so a no-op rebase or a plain re-request never
re-spends a review to reach the same conclusion. Change either half and the
next review request judges afresh: push a fix to the code, or — when the
verdict faulted the description, which the reviewer is told to test against
the diff — correct the description and request the review again. Labels are
not in the key beyond the review set they select (no label text reaches a
reviewer). An infrastructure failure (timeout, quota, unparseable response)
is **never** cached, so it is always retried. Adding or removing a
`-reviewer` label cannot orphan either verdict.

**`llamenos-fleet review-and-merge` runs the WHOLE set too (#1637).** It
calls the same `decideReviewSet` from the same base code, resolves each
profile against the same `.claude/agents/` registry, runs the general
reviewer and every profile concurrently against one read-only export, and
composes them with the same `composeReviewSet` — ANY FAIL FAILS. It refuses,
posting nothing, only when a required reviewer cannot be RUN at all
(`review-set-unrunnable`): a `fleet/review` narrower than its own name is
the one thing it must never produce. That is also what makes it the escape
hatch for a PR owned by its required reviewer, which `review_requested`
cannot reach (#1471) and `synchronize` is forbidden from reviewing.

**`llamenos-fleet review-and-merge` is view-only unless `--merge` is passed (#2742).**
It reviews, records the verdict and stops, saying it did not merge. It also refuses to
run inside a verification (`FLEET_IN_VERIFICATION`, set for test runs and the
`verify-ci` / `review-ci` / `review-gate` commands), to process one head SHA more than 5
times, or to start while another run holds the same PR — state in
`~/.llamenos-fleet/review-and-merge/`. See `review-and-merge-guards.ts`.

**`llamenos-fleet review-and-merge` is non-functional until the GitHub App
exists (#1483).** The Checks API refuses a personal access token
(`You must authenticate via a GitHub App. (HTTP 403)`), so without the two
credentials in the next section the command refuses *before* spending a
review and exits non-zero. Use the CI gate (request a review on the PR)
until then. There is deliberately no fallback: `POST …/statuses` on a commit
does accept a PAT, but a PAT-written green status under the `fleet/review`
context name could override a red check run, which is fail-open — see
`orchestrator/src/github-app.ts`.

### Recording a verdict: the `llamenos-fleet-review` GitHub App (#1483)

Two values, both read by `orchestrator/src/github-app.ts` and used for
exactly one API call — the `fleet/review` check-run POST. Everything else
`review-and-merge` does (reading the PR, exporting its head, merging) keeps
using the operator's own `gh` credentials.

| Value | Where it goes | Secret? |
|-------|---------------|---------|
| `FLEET_REVIEW_APP_ID` | A line in `~/.llamenos-fleet/env`. The App's numeric ID, shown on its settings page. | No |
| The App's private key (`.pem`) | `~/.llamenos-fleet/review-app.pem`, **mode 600**. Override the path with `FLEET_REVIEW_APP_KEY_PATH` (tests use this; production should not). | **Yes** |
| `FLEET_REVIEW_APP_INSTALLATION_ID` | Optional, in `~/.llamenos-fleet/env`. Skips the installation lookup. Without it the installation is matched by account login, and an ambiguous result is a refusal, not a guess. | No |

The App needs **`checks: write` and nothing else** (`metadata: read` is added
by GitHub automatically). That is the point: if the key leaked, the worst an
attacker could do is post a check-run conclusion — it cannot read this
repository's code, merge, push, or touch issues or pull requests. See issue
#1483 for the creation steps.

**The App's slug is a trust anchor (#2884).** The head's Actions `fleet/review`
carrier believes a recorded PASS only from a check run whose `app.slug` is
exactly `llamenos-fleet-review` (`REVIEW_RECORDER_APP_SLUG`,
`review-app-verdict.ts`) — a check run's name is not a capability, the App that
created it is. Renaming the App therefore silently turns this route off (the
carrier concludes `unreviewed` again). After posting a PASS, `review-and-merge`
re-runs the head's failed carrier (`review-carrier-refresh.ts`) with the
operator's own `gh` credentials — it needs `actions: write`, which the App
deliberately does not have — and logs whether it did.
The PASS is also **bound** to what it judged: `review-and-merge` writes the
review-set tag and the PR description's digest into the check run's
`external_id` (`reviewBinding`, `review-cache.ts`), and the carrier believes a
run only when that tag equals the binding it computes from the live PR. A
profile label added, or a description edited, after the review makes the PASS
stale for the gate (and for `review-and-merge`'s own reuse, which then reviews
again); a PASS posted before bindings existed is treated the same way.

Each invocation mints a fresh installation token (RS256 App JWT → installation
token → one POST) and keeps no copy of it. A missing, mis-permissioned or
unparseable key is a hard refusal with the remedy named — never a silent
skip, and never a "posted the verdict" line when nothing was posted.

**Fail closed.** Unreadable labels, an unknown or malformed `-reviewer`
label, an unreadable agent registry: each fails the check with the rule it
broke. None of them is ever "no review needed".

**Adding a reviewer profile:** write an agent definition whose frontmatter
`name:` equals the profile name and ends `-reviewer`, merge it to `main`
first (the registry is read from the PR's base), then create a label of the
same name if you want to request it by hand. The workflow needs no change.

Workflow `.github/workflows/fleet-review.yml`; CLI `review-gate` then
`review-ci`; code `src/ci.ts` (`decideReviewSet`, `reviewIsRequested`,
`decideReviewGate`, `runReviewCi`) and `src/specialist.ts` (the agent
registry).

## The lane model (#2979): lanes route review, not PR boundaries

Lanes decide **who authors** an issue and **who reviews** each file a PR
touches. They do not fence what one PR may contain. One format change that
spans the crate, the protocol, the server and the clients is one PR; slicing
it per lane produced PRs that drifted apart, and refusing to write outside a
lane parked work that was already diagnosed.

1. **The contract owner is `shared`** (`CONTRACT_LANE_ID`, config.ts). It owns
   `packages/crypto/`, `packages/protocol/`, `packages/shared/`, the
   cross-platform test vectors and the generated bindings committed into the
   client trees (its fragment lists them), and it authors a contract change
   together with every consumer it breaks. The consumer lanes
   (`CONTRACT_CONSUMER_LANE_IDS`: backend, desktop, ios, android) review it.
   The router sends an issue to `shared` when it cites the contract and two or
   more consumer lanes; a schema field one route reads stays a backend PR that `shared`
   reviews.
2. **Every path has an owner that can hold a branch.**
   `tests/orchestrator/lane-coverage.test.ts` fails for any tracked file owned
   by no lane, or owned only by a fragment that is not a lane. The Mac host
   files (`.github/workflows/ios-e2e.yml`, the two Mac scripts, the Mac runbook,
   `tests/runner-boundary.spec.ts`) are authored by **infra** and reviewed by
   `mac-supervisor` (#2723) — before, they were carved out to `mac`, which can
   never hold a `fleet/<lane>/<item>` branch, so no fleet PR could change them.
3. **Ownership is checked before dispatch, not after** (`route.ts`). Each pass
   reads the tracked tree once (`git ls-tree HEAD` of the runtime checkout,
   which is origin/main). For every item about to be dispatched, the paths its
   title and body cite are matched against the lane table:
   - the lane owns **any** cited path → dispatched (it reaches the rest through
     grants at PR open);
   - it owns **none** → `MISROUTED`: no worker is launched, no attempt is spent,
     no lane slot is taken, and the issue's `lane:` label is moved to the lane
     that owns the paths. The ledger row and the issue comment name the lane,
     the paths and the target, once per distinct verdict. When no lane owns the
     paths, that is reported as its own finding (a hole in the lane table) and
     nothing is moved;
   - a worker that reports `BLOCKED` naming paths only another lane's own PR
     may write (grant-excluded, owned elsewhere) is re-routed the same way,
     instead of being parked behind `needs-human`;
   - an `agent-dispatchable` issue with **no** `lane:` label is reported every
     pass (`unrouted:` in the tick output — six `other-lane` rejections used to
     add up to silence, #2623) and labelled when one lane clearly owns its
     paths. A tie, or no routable path, is left for a human, named.

   The attempt budget is counted **per lane**: attempts a lane made before the
   item was routed away say nothing about the lane that owns its files, so an
   item parked in the wrong lane arrives at the right one with its budget
   intact. `MISROUTED` is not a failed attempt and does not feed any breaker.
   An unreadable tree skips routing for the pass and dispatches as labelled —
   the behaviour before the check existed, never a guess.
4. **The dispatch unit is an epic stage or a whole child issue**, never
   "issue × lane". `scripts/fleet-triage.ts` uses the same router and no longer
   emits `needs-split`: three implicated lanes is one cross-lane change
   authored by one lane (the dominant one, or the contract owner), not a reason
   to split. The grant comment at PR open names each lane as the reviewer of
   its own files.
5. **Labels say what is true.** `lane:` is corrected by routing. `needs-human`
   means **a human must act**, and an agent proposal is `agent-proposed` — see below.

### What the hold labels mean (#1815)

`needs-human` used to carry two unrelated states — "an agent proposed this, say
yes or no" and "a person must do something no agent can" — and nothing told
them apart. Measured 2026-10-11, 11 of 20 `needs-human` issues were ordinary M1
work (invite redemption, clock-in routing) that nobody could see a question on.
Each state now has its own label. `orchestrator/src/hold-labels.ts` is the
single source; every label below is a **veto** in every lane.

| Label | State | What it asks | Who clears it |
|---|---|---|---|
| `agent-proposed` | an agent (the planner) proposed this issue | yes or no | a human: **accept** = remove it and add `agent-dispatchable`; **reject** = close the issue |
| `needs-human` | a person must DO something no agent can | the act, posted on the issue under **Why `needs-human`:** | a human, once the act is done |
| `blocked` | sequenced behind other work | nothing — it waits | whoever lands the blocker |
| `needs-decision` / `needs-info` | a decision / missing information | stated on the issue | a human |

The gate survives unchanged in strength: an agent must not propose work to
itself and then do it. The planner (`llamenos-fleet plan`) attaches
`agent-proposed` unconditionally (`buildIssueCreateArgs`, with no parameter
that could suppress it), the issue body states the question and both answers,
and the label's GitHub description says it too, so a reader can answer it
without opening this source. No fleet code ever removes `agent-proposed` or
adds `agent-dispatchable` — `tests/orchestrator/hold-labels.test.ts` scans the
source for any label write that would.

`needs-human` is correct only when a person has to act: provide a credential or
a vendor / app-store account, provision infrastructure, sign off on a trust
anchor, or look at a PR the fleet could not verify. The fleet writes it only
through `settle()`, whose input is the **act** (`humanAct`), never a boolean:
the reason is posted on the issue first, then the label is added (the label is
still added if the comment fails — the veto is the safety property). It does so
for exactly four outcomes: a worker `BLOCKED` that is not a routing slip (the
act names both exits — swap to `blocked` if it is only sequenced), a claimed
success it could not verify, a branch mismatch, and an `UNVERIFIED` review. A
salvage that fails on the dispatch host also hands off, naming the worktree.

It does **not** hand off for a misrouted item (that routes itself), a wedged
worktree (re-derived every pass), or a verified PR whose auto-merge could not
be armed. That last one is what put a bare `needs-human` on #3029 on
2026-11-25. The PR was verified and reviewed, the open PR already holds the
item (`findOpenPr`), and queue-feed re-arms an unarmed green PR on its own
pass, so nobody had anything to do. The PR now gets a comment saying why it is
unarmed, and the reason stays in the ledger note.

**No label edit implies a hold.** Nothing in the fleet reacts to a label being
removed. `needs-human` is written only as the result of a dispatch outcome,
never as a function of which labels an issue carries. Dropping
`agent-dispatchable` leaves an issue unclaimable, not human-gated. If an issue
carries `agent-dispatchable` *and* a hold (the #1716 / #2925 shape), the hold
wins, and the digest's human queue flags the contradiction on that line. The
queue lists proposals and acts as separate groups, oldest first, with each
issue's age, because what got eleven M1 issues buried was six weeks of
silence.

### Ownership carve-outs, recorded so they stop being re-litigated (#1967)

| Path | Owner | Why |
|---|---|---|
| `.claude/agents/fragments/` | **no lane**, grant-excluded | The fragments declare every lane's scope; a lane that could edit them could widen its own authority inside a branch. Written only on a non-fleet branch. The one deliberate `WITHHELD_BY_DESIGN` entry. |
| `docs/security/`, `docs/protocol/`, `docs/architecture/E2EE_ARCHITECTURE.md` | shared, exclusively | Authority over the wire format and the crypto architecture is not bundled with operator tooling. |
| the rest of `.claude/` (settings, hooks, skills, rendered agents) | infra, grant-excluded | Settings and hooks execute code and skills are instructions a worker executes. #1967 proposed leaving skills unowned; the #2935 ruling gave them an owner instead, and grant exclusion plus the CODEOWNERS catch-all keep any change to them on infra's own PR with a human reviewing it. |
| `docs/deployment/`, `docs/runbooks/`, `docs/operations/` | infra (platform lanes own their surface's docs too) | #1967 recorded this grant as declined, because some of these documents are what an operator verifies a release against. The #2935 ruling granted it; the control that remains is the CODEOWNERS catch-all, which puts a human on every merge. |
| `.github/ci/audit-allowlist.txt` | infra, grant-excluded | A grant cannot reach it, so no other lane can add a line to silence its own finding. "Removal-only" is not expressible as a path grant; #1967's suggested mechanism (a check that a new line carries a tracking issue and an expiry) is separate work. |
| Mac host files | infra authors, mac reviews | See point 2. |

## Cross-lane PRs: lane scope is routing, not a gate (#3056)

A lane's scope is the set of paths it owns, parsed from
`.claude/agents/fragments/<lane>-supervisor.md`. Most work fits one lane.
Some genuinely does not: a permission-boundary fix spans the shared module,
the server that enforces it, the client that consumes it and the tests that
prove it. That is one atomic change, authored as one PR (#2979).

**`fleet/verify` no longer fails a PR for touching another lane's paths.** The
gate used to treat every path outside the authoring lane as a failure and let
a `scope:<lane>` label excuse it (#1115, #2643). That was built to stop
concurrent per-platform workers overwriting each other's slice of one change.
With one worker authoring the whole change there is no second writer to
overwrite, and the label only recorded that a deliberately full-stack PR was
full-stack: PR #3051 (79 files, five platforms) needed five hand-applied
labels that changed nothing it was allowed to do. So the two halves were split:

| Class | What `fleet/verify` does | Why |
|---|---|---|
| **Never-write** (`NEVER_WRITE_PATHS` — secrets, and a private key in any file) | **Refuses.** Absolute; binds even an unrestricted lane. | A security control, unchanged. |
| **Supply chain** (`GRANT_EXCLUDED_PATHS`) outside the PR's own lane | **Refuses.** | CI, deploy and the scanner config are the one outside-the-lane class no label ever excused. Only the owning lane's own PR writes them. |
| **Trust anchor** | Holds for a human sign-off on the exact head. | Unchanged (#2556). |
| **Any other path outside the authoring lane** | **Passes.** Reports `reviewLanes`: the lanes that own those files. | Routing metadata — who should review — not evidence of a defect. |

`checkScopeRouting` (`src/scope.ts`) makes the split; `reviewLanesFor`
(`src/route.ts`) attributes each outside file to the one lane whose owned
pattern matches it longest. A path several lanes own equally specifically (a
shared-write grant such as `package.json` or the locale files) names nobody,
and a path no lane owns names nobody — `lane-coverage.test.ts` is what keeps
the second set empty. The job summary of a passing or failing gate carries a
`review lanes: <lane> (<files>)` line; it is deliberately not in the one-line
gate trace, which is machine-parsed.

There is no label to apply. `scope:<lane>` labels, the `scope-grant` command
and the at-open grant step (`scope-grant.ts`) were removed: with the gate no
longer reading them they were inert, and an inert label that looks meaningful
is worse than none. Lane labels themselves stay — they are the dispatch key
(`lane:<id>` plus `agent-dispatchable`) and the review router.

**Not built:** the lanes `reviewLanes` names are *reported*, not auto-requested.
`fleet/review` is one run by `llamenos-auto` and there is no `<lane>-reviewer`
profile to request; the only reviewer profiles are the ones `.claude/agents/`
holds. Requesting a lane as a reviewer needs a reviewer identity per lane,
which is a separate decision.

**The branch no longer decides review routing.** `reviewLanesFor` takes the
lanes' own scopes, not the PR's lane, so a PR whose branch is not
`fleet/<lane>/<item>` (every manually dispatched unit) gets the same routing
as one that is. For such a PR the own lane is `UNSCOPED_LANE`, which owns
nothing, so every non-secret path is "outside" it *for routing* — and, because
it owns no supply-chain path either, every one of those is refused (#3308; see
"The supply-chain refusal does not depend on the branch name" below).

Details worth keeping:

- **Never-write is `SECRET_PATH_PATTERNS` only.** `deploy/` and
  `.github/workflows/` are deliberately *not* in it, because lanes
  legitimately own some of them; that is what `GRANT_EXCLUDED_PATHS` is for.
  Committed TEMPLATES of a secret (`.env.example`, `keystore.properties.example`)
  are not secrets: the never-write comparison is `matchesSecretPath`, which
  subtracts `SECRET_TEMPLATE_SUFFIXES` from the match (#1253), only for
  `TEMPLATED_SECRET_PATTERNS` (`.env`, `keystore.properties`). A new secret
  pattern inherits no carve-out unless a tracked template proves it needs one,
  so `.npmrc.example` and `id_rsa.example` remain forbidden. A template is
  exempt from the WRITE gate only: `classifyImpact` still rates it high-impact
  and `gitleaks` still reads its contents.
- **The supply-chain list is narrow on purpose.** `scripts/` is infra-owned
  but *not* on it, because a cross-lane fix such as #1060 genuinely needs
  `scripts/bootstrap-admin.ts`. `.github/ci/` is likewise absent: lint
  baselines, already shared-write, not supply chain. The name
  `GRANT_EXCLUDED_PATHS` is historical.
- **A fragment can own paths without being a lane.** `mac-supervisor` owns a
  machine, so nothing is dispatched to it and a `fleet/mac/<item>` branch stays
  "unknown lane". `SCOPE_ONLY_LANE_IDS` in `config.ts` names the fragments that
  are nonetheless a *reviewer* (`reviewLanesFor` reads `loadGrantableLanes`;
  `loadLanes`, which dispatch/doctor/digest use, never contains one), narrowed
  to `SCOPE_ONLY_GRANT_PATHS` — the runbook — so the disk guard and
  `mac-run.sh`, which execute on the shared self-hosted runner, route to infra.
  The list is explicit, not "every fragment outside `LANE_IDS`", so making a
  fragment a reviewer is a decision in this human-gated file.
- **A lane that owns nothing owns nothing.** An `off` lane, or one whose
  fragment is missing or unparseable, has `owned: []`; `reviewLanesFor` skips
  it, so "no ownership check" never reads as "owns this file".

### The supply-chain refusal does not depend on the branch name (#3308)

The lane is read out of the branch NAME (`fleet/<lane>/<item>`), and the name is
the one string the author picks. Until #3308 a name that parsed to no lane
resolved to `UNSCOPED_LANE` and `checkScopeRouting` skipped the supply-chain
comparison for a lane that owns nothing: the same five CI/deploy files were
`scope=pass` on `unit9-1770` and `scope=fail` on `fleet/desktop/3181`. That was a
missing default, not a grant model — nothing resolved a non-lane branch to a lane
that legitimately owned those paths; the comparison was simply not made.

Now a lane that owns nothing owns no supply-chain path, so **every** branch is
refused a path in `GRANT_EXCLUDED_PATHS` unless its resolved lane owns it. A name
that only resembles a lane (`fleet-infra-1`, `fleet/infra`, `fleet/infra/1/x`,
`Fleet/infra/1`) parses to no lane and is refused like any other.

Two kinds of PR are automation and have no author to give a lane: knope's release
PR and Dependabot's bumps. `automatedProvenance` (ci.ts) admits them on evidence
the sender cannot pick — `releasePrShape` (the branch AND a diff that is only a
version swap in knope-listed files), or the PR author AND every commit a
GitHub-verified bot's (`commitsAllBotAuthored`) — never on the name. It lifts the
supply-chain refusal only; never-write still binds, an unreadable lookup is the
strict case, and the waiver is printed in the check's output
(`supply-chain refusal lifted: …`).

Known residual, unchanged: a `fleet/<lane>/<item>` name still *claims* that lane,
so an author can name a branch `fleet/infra/x` to be judged as infra. CODEOWNERS
and the required non-author review bind such a PR either way. Closing it needs a
lane that comes from something other than the name; that is a separate decision.
`NEVER_WRITE_PATHS` and CODEOWNERS bind universally.

## The merge-queue guard: only the supervisor queues a fleet PR (#1894)

A worker's brief has always forbidden enqueueing its own PR, and on
2026-10-16 a worker did it anyway (#1182) — a prohibition line is advisory,
and the fleet's own measured property is that advisory lines get ignored
while checks hold. So the ban is now a check: on every `merge_group` event,
a step in the `fleet/verify` job (`Reject a queue entry no supervisor
signalled`) admits a queue entry for a fleet-dispatched PR — branch grammar
`fleet/<lane>/<item>` — only when the supervisor signalled the landing, in
one of two ways:

1. **Auto-merge is armed on the PR** (`enableAutoMerge` in cli.ts —
   requested by the tick after the fleet's own verify+review
   pass, or by `queue-feed` once queue depth allows — never at PR open, #2732). GitHub then enqueues it itself once every required check is
   green; the PR's `auto_merge` is non-null.
2. **The PR carries the `queue-cleared` label**, applied by
   `review-and-merge` immediately before its explicit merge (and removed
   again, best-effort, if that merge fails — a clearance never outlives the
   act it cleared).

A fleet PR in the queue with neither is a worker that ran `gh pr merge`
itself. The guard fails the required `fleet/verify` context on the queue
ref in seconds — before any checkout or install — so the entry is ejected
immediately instead of after a full macOS `ios-e2e` cycle, whose ejection
record used to read as the PR's fault when it was not. Human branches
(`release`, dependabot, a person's own feature branch) are not gated at
all. A PR that cannot be read fails closed: an entry whose provenance
cannot be established is not admitted on a guess.

The guard is a bash step in the workflow, not a CLI subcommand, on purpose:
fleet-verify runs its gates from the PR's BASE checkout, so a subcommand
introduced by a PR would not exist on any base that predates it — and a
queue guard cannot take the verify-ci bootstrap escape (its own introducing
PR enters the very queue it guards). The step's script comes from the merge
head's own workflow, so the guard is live on its own PR. The behavioural
rail is `tests/orchestrator/queue-guard-merge-group.test.ts`, which
extracts the step's literal `run:` block and executes it against a stubbed
`gh` — the same pattern as the fleet/review merge-queue arm (#1187).

**Known residual, stated so it is never mistaken for covered:** workers and
the supervisor share one GitHub identity, so a worker that deliberately
arms auto-merge *itself* (`gh pr merge --auto`) satisfies signal 1. That is
a two-step deliberate defeat, auditable on the PR timeline — not the
absentminded single command this guard exists to reject. Splitting the
write identity, or a ruleset condition on the queue actor, is an operator
decision outside the repo.

The worker brief (`brief.ts`) now carries the same rule as a verifiable
instruction rather than a bare prohibition: the worker self-checks with
`gh pr view <N> --json mergeStateStatus,autoMergeRequest` before writing
its status file, and reports a violation explicitly.

## Changing a lane's mode

Lane modes are **runtime state, never source** (rail 8). Never edit
`orchestrator/src/config.ts` to turn a dial — `orchestrator/` is high-impact
(rail 2), so any change there needs a reviewed PR, and baking a mode into
source would also make the "every lane starts off" guard test false the
moment anyone turned one on.

Instead, write (or edit) the JSON file at:

```
~/.llamenos-fleet/lanes.json
```

For example, to put `backend` and `shared` into shadow mode and leave the
rest off:

```bash
mkdir -p ~/.llamenos-fleet
echo '{"backend":"shadow","shared":"shadow"}' > ~/.llamenos-fleet/lanes.json
```

Valid values per lane are `"off"`, `"shadow"`, `"live"` (though `tick`
currently refuses to run at all if any lane is `"live"` — see above). Keys
that are not one of the six lane ids — including `__proto__`, `constructor`,
and `prototype` — are ignored and reported to the fleet log as unknown lane
ids; an absent or unreadable file falls back to `off`, never to some other
default. Lookups never consult the map's prototype chain, so a poisoned key
can never turn an unlisted lane on.

A lane entry may also be an object that overrides the dispatch engine and
model for that lane, e.g. to run a lane on opencode/Kimi while the Anthropic
account's quota is exhausted:

```json
{"backend": {"mode": "live", "engine": "opencode", "model": "kimi-code-plan-global/k3-256k"}}
```

Allowed keys are exactly `mode`, `engine`, `model`, `milestone`; `engine` is `"claude"`
(the default) or `"opencode"`. A raw opencode provider/model id is mapped to
the dispatcher's token form (`kimi-code-plan-global/k3-256k` → `kimi`, as is
the retired `kimi-for-coding/k3-256k` id a lane file on disk may still carry,
anything else → `opencode:<id>`); dispatcher tokens pass through untouched.
`--effort`
is omitted for opencode lanes (the dispatcher only supports it for Claude).
Any malformed entry — unknown key, invalid mode or engine — fails CLOSED:
that lane stays `off` and the rejection reason is written to the fleet log.
`llamenos-fleet doctor` prints each lane's mode/engine/model and fails if a
`live` opencode lane has no `opencode` binary on PATH **or its configured
model id does not resolve** — doctor enumerates `opencode models` and
compares, because a provider id that was renamed or removed fails at dispatch
time with a generic server error that reads like an outage, not a config
error (#1738).

A lane entry may also carry `milestone` (#1813), which scopes that lane's
work source to one GitHub milestone IN ADDITION to its require label — the
two are ANDed by `gh issue list`:

```json
{"backend": {"mode": "live", "milestone": "M1 — single-device pilot"}}
```

This is a runtime dial for the same reason `mode` is: advancing the fleet
from M1 to M2 must not require a human-gated PR to `orchestrator/`. It
defaults to unset — no lane is milestone-scoped out of the box, so enabling
it is always an explicit operator act. `llamenos-fleet doctor` prints the
configured milestone next to each lane's mode/engine/model.

Whatever a lane's scope, its dispatch queue is EXPLICITLY ordered — phase
first (`m1-phase:1-data-loss` before `m1-phase:4-real-signals`; unphased
items last), then age (oldest first) — never `gh`'s newest-first default.
Before #1813 the queue took that default, so a freshly filed issue always
outranked a six-week-old M1 blocker. The ordering lives in
`orchestrator/src/source.ts` (`compareQueueOrder`), and the fetch itself
also asks for `sort:created-asc` so the oldest items are the ones inside
the 200-item page.

## Where state lives

Everything the fleet reads or writes at runtime lives under
`~/.llamenos-fleet/` (`FLEET_DIR` in `orchestrator/src/paths.ts`), with one
deliberate exception:

| Path | What |
|------|------|
| `~/.llamenos-fleet-disabled` | The local halt file (existence-only; see "Kill switches"). Deliberately **outside** `~/.llamenos-fleet/`, in `$HOME` directly, so a human who doesn't know where the fleet keeps its state can still stop it with a bare `touch`. |
| `~/.llamenos-fleet/halt-reason.txt` | Free-text reason for the current local halt. |
| `~/.llamenos-fleet/resumed-at` | Timestamp of the last `resume`. The consecutive-failure breaker only counts ledger rows after this point, so a resume actually clears the streak instead of the very next failure re-tripping it. |
| `~/.llamenos-fleet/lanes.json` | Runtime lane mode overrides — see "Changing a lane's mode." |
| `~/.llamenos-fleet/scheduler.lock` | Pidfile lock; ensures only one `tick()` runs at a time. Stale locks (holder process no longer alive) are reaped automatically. |
| `~/.llamenos-fleet/runs.jsonl` | The ledger — one JSON line per dispatch/shadow/rejection-relevant outcome. Read by `status`, the circuit breakers, and the per-item attempt limit. |
| `~/.llamenos-fleet/fleet.log` | Plain `<timestamp> <message>` log, one line per event plus one JSON-encoded `TickResult` line per pass. `doctor` and `status` tail this file to report whether the *last* pass errored. |
| `~/.llamenos-fleet/review-app.pem` | The `llamenos-fleet-review` GitHub App's private key, mode **600** (#1483). The only credential the fleet reads that is not the operator's own `gh` auth — used solely to mint a short-lived installation token for the `fleet/review` check-run POST, which the Checks API refuses to accept from a PAT. Absent, loose-permissioned or unparseable, `review-and-merge` refuses before spending a review. Path overridable with `FLEET_REVIEW_APP_KEY_PATH`. |
| `~/.llamenos-fleet/env` | Optional. Sourced by the `bin/llamenos-fleet` wrapper (`set -a; . env; set +a`) before exec — secrets live here, never in git. Also referenced by the systemd unit's `EnvironmentFile=-%h/.llamenos-fleet/env` (the leading `-` makes it optional). Carries `GH_TOKEN` — which MUST resolve to `FLEET_BOT_LOGIN` (`config.ts`), never the codeowner (#2966) — and `FLEET_REVIEW_APP_ID` (see "Recording a verdict" above — the App ID is not a secret; its key is, and lives in the file below). |

## Runtime provenance (#1801)

The fleet executes from a checkout (`llamenos-fleet-runtime`), not from the
GitHub `main` its PRs merge into — so "the fix is merged" and "the fleet is
running the fix" are different facts, and on 2026-10-10 they diverged for
hours: the runtime sat 35 commits behind `main` on a detached HEAD while
`doctor` reported every lane ok. Three mechanisms close that hole, all built
on `orchestrator/src/provenance.ts`:

- **`doctor` FAILS on drift — it does not warn.** The check fetches
  `origin/main` (best-effort, bounded) and compares the runtime's HEAD: any
  behind count, a dirty tree, a detached HEAD, or an unverifiable
  measurement (fetch failed, refs unreadable) is a hard failure naming the
  commit count and the drifted `orchestrator/` files, because "35 behind"
  does not tell an operator *which* merged fixes are not running. Severity
  is the point: doctor's standing warnings train a reader to skim, and this
  condition silently disables reviewed code. The dispatch dependency's
  uncommitted-changes state — the identical provenance hole in a second
  repo — moved from WARN to FAIL at the same time; both are one class.
- **Every dispatch records the runtime's revision.** `runs.jsonl` notes now
  carry `rt:<sha>` alongside the existing `dep:<sha>`, so a worker's
  behaviour can be attributed to the exact orchestrator code that dispatched
  it after the fact.
- **Currency is the default — and it is the wrapper's job (#2515).**
  `bin/llamenos-fleet` runs `orchestrator/src/runtime-sync.ts` *before* it
  `exec`s the orchestrator, so the run that starts is the run that loads the
  new code: a change merged to `origin/main` takes effect on the next
  scheduled run of any unit (tick, queue-feed, digest, watchdog) with no
  human step. The step is deliberately standalone — it imports nothing but
  `paths` and `provenance`, so a revision whose `cli.ts` cannot load can
  still adopt the commit that fixes it. Its rules:
  - **Only `git merge --ff-only origin/main`** — the gated tip, never another
    ref, never a reset. A diverged checkout is reported, not "fixed".
  - **Never under a run in progress.** Every wrapper invocation registers its
    pid (`exec` keeps `$$`, so it is the orchestrator's pid) in
    `~/.llamenos-fleet/runs/`, validated against the process start time so a
    recycled pid is not a live run. Under one short lock the step reads that
    registry, fast-forwards only if it is empty, then registers itself — a
    concurrent starter either registered first (the update defers) or runs
    the finished tree. A deferred update is adopted by the next run that
    starts idle; `doctor` WARNs, naming the in-flight pids, in the meantime.
    A wedged update lock (live holder past 120 s) makes the wrapper exit 3
    rather than race a swap.
  - **A dirty checkout is never touched** — someone may be mid-debug in it.
    The run proceeds on what is on disk, the block is logged to
    `fleet.log` and stderr, and `doctor` FAILs naming the dirty paths.
    Detached HEAD, a branch other than `main`, a failed fetch and an
    unreadable repo are blocked the same way.
  - Every outcome lands in `~/.llamenos-fleet/runtime-sync.json` (read by
    `doctor`) and, unless nothing happened, in `fleet.log`.

  `tick` keeps a **read-only** currency gate (`assessRuntimeCurrency`): it
  logs the revision and its distance from `origin/main` on every pass, and
  **refuses** when no automatic move can fix the checkout (dirty, detached,
  diverged, unverifiable). Merely-behind-and-fast-forwardable runs, loudly —
  the wrapper deferred behind an in-flight run and that window closes on its
  own. It no longer fast-forwards from inside a pass: that swapped files
  under its peers, and the pass that did it ran the old code anyway.

### Dormancy in `doctor` (#2512, #2515)

`doctor` reports the two other ways the fleet is inert while every other
check is green:

- **A unit the orchestrator expects is not scheduled.** The expected set is
  *read from `orchestrator/systemd/`* in the runtime checkout (so a unit added
  there is checked with no other edit) and compared with
  `systemctl --user show`. WARN lines name: not installed, installed but not
  `enabled`, enabled but not `active`, active with **no next trigger**
  (`is-enabled`/`is-active` both say yes while systemd schedules nothing), a
  service whose last run failed, and a host copy that differs from the repo
  copy (a merged unit change nobody re-installed). If systemd cannot be
  queried at all that is one explicit finding, never a silent pass. They are
  WARNs because a developer machine or CI runner legitimately has none of
  these units; the watchdog's FAIL gate stays on the checkout.
- **The checkout is behind `origin/main`** — a FAIL naming the commit count and
  the drifted `orchestrator/` files, except when it is waiting only on an
  in-flight run (WARN, self-healing). A host on which the wrapper has never
  run the sync step WARNs that there is no `runtime-sync` record.

To answer "is anything else dormant the same way?", run
`llamenos-fleet doctor`.

The runtime checkout must be on `main` tracking `origin/main` for the
auto-update half to apply. If doctor FAILs this check, the remedy is:

```bash
git -C /path/to/llamenos-fleet-runtime checkout main
git -C /path/to/llamenos-fleet-runtime pull --ff-only   # commit/discard/clean local changes first
```

## Salvage wedges (#1755)

`settle()` salvages uncommitted work onto a pushed `salvage/<branch>-<epoch>`
branch before destroying a worktree. The failure mode this section exists
for: a gitignored test artifact (`.test-encrypted-seed.sqlite`, copied into
every worktree by dispatch-one.sh's seed cache) ended up **staged** in a
worktree — `.gitignore` does not apply to a path already in the index, so
the tree read dirty forever, salvage kept firing on a worthless file, and
every later dispatch for that item refused on the branch mismatch. Three
refusals tripped the consecutive-failure breaker and halted the fleet.

The rules now:

- **Ignored artifacts are never work.** `salvageUncommittedWork` classifies
  a worktree's changes by the repo's own ignore rules (`git check-ignore
  --no-index`, which matches even staged paths): a tree whose only changes
  are ignored artifacts is CLEAN — the artifacts are unstaged in place, no
  salvage branch is created, and the worktree stays on its original branch.
  One genuinely modified source file still triggers a full commit+push
  salvage; when real work and artifacts coexist, the salvage commit carries
  only the work.
- **A wedged lane is resolved BEFORE a worker is spent.** `realDispatch`
  checks for a leftover worktree on this item's `salvage/<branch>-*`
  (slash or dash form). An artifact-only wedge is removed on the spot (the
  salvage BRANCH is always kept — deleting one is an operator decision) and
  the lane dispatches fresh. A wedge holding real work — committed on the
  salvage branch or uncommitted in the worktree — refuses WITHOUT launching
  a worker and is recorded as the distinct `WEDGED` ledger outcome, naming
  the worktree and salvage branch. (Since #2737 no `needs-human` label is
  written for a wedge — the skip is re-derived every pass and ends with the
  worktree; only a salvage that *failed* still labels.)
- **`WEDGED` never feeds the consecutive-failure breaker.** Three identical
  refusals are one stuck condition, not three failures. It does count toward
  the per-item attempt limit (the wedge is the item's own lane state), and
  the failure breaker's halt reason now names the latest failing
  lane/item/note — `halt-reason.txt` carries the cause, not just a count.
- **`doctor` reports the inventory**: how many `salvage/*` branches exist,
  which hold real work (a diff against `origin/main` with artifact paths
  filtered out), and which have a worktree attached. Branches that cannot be
  diffed are named as unreadable, never silently counted as empty.
- **The backlog is reported where the fleet's state is already read (#2699).**
  Every tick pass prints one `salvage: N branch(es) — …` line (and logs it),
  `doctor` lists each branch holding work, and the digest carries a
  `## Salvage branches` section — count, per-branch issue and file count, and
  which ones exist on the dispatch host's disk **only** (no copy on `origin`,
  one disk failure from lost; back one up with `git push origin <branch>`).
  Push state is read from `origin` and is reported as unknown, never as
  "pushed", when origin cannot be asked. Inventory reads `refs/heads/salvage/`
  — the trailing slash matters: the ref glob `refs/heads/salvage/*` misses
  every nested `salvage/fleet/<lane>/<n>` branch.
- **A branch that provably holds nothing retires itself (#2699).** Each tick
  pass deletes a salvage branch when every path it changes beyond its
  merge-base already has, on `origin/main`, the content the branch has (no
  commits of its own, or its change landed by a squash merge) and no worktree
  is attached. The delete is compare-and-swap on the sha that was read and is
  logged with that sha, so the commits stay recoverable from the reflog. A
  branch that cannot be compared is never retired. Branches with real work, and
  artifact-only branches, are still never touched — those remain an operator
  decision. The fleet does not push salvage branches for you: bulk-publishing
  old unreviewed work is the operator's call, which is why the unpushed ones
  are surfaced instead.

## Review volley (shadow)

The review volley (`orchestrator/src/volley/`, spec `2026-12-02-fleet-review-volley-design.md` in llamenos-internal) is a local daemon: it polls open PRs, routes each event through a pure router, runs one sandboxed expert harness job per review or follow-up, and posts as each expert's own GitHub App. In shadow it posts real expert reviews and `review/<expert>` checks, and its gate as `fleet/review-next`, which is not required. The old `fleet/review` path stays authoritative.

**Run it.** `llamenos-fleet-volley.service` is a user unit (`Restart=on-failure`). Install the launcher and the unit, then enable it:

```bash
ln -s "$PWD/orchestrator/bin/llamenos-fleet-volley" ~/.local/bin/llamenos-fleet-volley
ln -s "$PWD/orchestrator/systemd/llamenos-fleet-volley.service" ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now llamenos-fleet-volley.service
```

The launcher is not the `llamenos-fleet` wrapper: the wrapper registers its pid with runtime-sync, and a daemon that never exits would hold every fleet update back. So the daemon runs the code that was on disk when it started; restart the unit after the checkout moves.

**Configure it.** `~/.llamenos-fleet/volley/env` holds paths and logins only, never a key:

- `VOLLEY_EXPERT_LOGINS=security=<app>[bot],crypto=...,engineering=...,simplicity=...`, every roster expert's App bot login (the daemon refuses to start without one per expert);
- each expert's App id (`VOLLEY_<EXPERT>_APP_ID`, as `orchestrator/volley/roster.json` names it); the keys sit at the roster's `keyFile` paths (`~/.llamenos-fleet/volley/<expert>.pem`, 0600);
- the gate App's `FLEET_REVIEW_APP_*` variables, as `review-and-merge` uses them;
- optionally `VOLLEY_<ENGINE>_BIN` for an engine binary in a non-default place.

The author identity's token is read at use from `~/.llamenos-fleet/env` (`GH_TOKEN`), the same source fleet workers push with. It is spent only on the author side's push and the author's thread replies. Every poll, fetch and clone uses a read-only token instead: one expert App's installation token, down-scoped to `contents`, `pull_requests` and `metadata` read in the access-token request (`VOLLEY_READ_EXPERT` picks the App, default the roster's first). Its GraphQL reader sends only the two known read queries, matched by exact text. The gate App's token is minted per gate post and never kept. The author token never enters the unit's environment, and no harness can read it (layer 1 never mounts `~/.llamenos-fleet`).

**What shadow does and does not do.**

- Experts review fleet, operator and bot PRs; outside contributors are never read.
- No author jobs and no pushes: the author side runs only for PRs the operator opts in by number (`--author-opt-in 1234,1240`, Task 19). The opt-in set is empty in the unit, and shadow refuses `--author-opt-in all` (live mode only).
- The write fence: the daemon's managed set (PRs only it pushes to) holds only opted-in PRs, so in shadow `integrate` updates every branch as before. On a managed PR it takes the same per-PR lock and skips while the daemon holds it.
- The halt file or the GitHub `halt` label stops every post and every job; polling continues, and the held events run after the halt lifts.
- A head shared by two open PRs gets no job and no check, only the `review:shared-head` label, until the heads differ (spec A9). While the open PRs' heads cannot be read (a failed list, the first cycle after a restart), nothing runs on any PR and no label changes.
- The gate fails while a review is queued for the current head, so an approval carried to a head is never green before that head's own review posts. A review job that fails `--max-review-failures` times in a row (default 3) escalates instead.
- A review is posted with a `volley-run: <id>` footer line, recorded before the post. If the daemon dies between the post and its records, the retry finds that line on GitHub and records the review without posting it again. On startup, any expert whose last verdict never got its `review/<expert>` check gets it.
- Nothing in the volley arms auto-merge or enqueues (spec A2).

**Look at a PR.** Every step is a subcommand with JSON out (`llamenos-fleet rv` lists them). Writes go to a dry-run directory unless `--live` is given.

| Command | What it prints |
|---|---|
| `rv status <pr>` | each expert's check, opinion, rounds and budget; open threads; PR-level blocks; the gate verdict |
| `rv gate <pr>` | the gate verdict the daemon would post (`--post` to post it) |
| `rv context <pr> --expert X` | the context bundle that expert's next job would read |
| `rv run <pr> --expert X` | one review (or `--kind followup --threads T1`) run end to end into a dry-run sink |
| `rv clear-block <pr> --expert X --finding ID` | clears a PR-level block (a blocking finding with no diff line) as the operator |
| `rv apps manifest <expert>` | the GitHub App manifest for an expert App, and where to create it |
| `rv pre-existing [--since D]` | problems experts found that their PR did not introduce (untrusted model text) |
| `rv metrics report [--since D] [--until D]` | the markdown scorecard; `rv metrics escaped` (then `--confirm PR:FIXPR`) feeds its old-side escape rate, `rv metrics baseline` the old reviewer's side |
| `rv bench --arms old,<expert>@<engine>,...` | offline replay of the frozen corpus with posting disabled; a complete scored run becomes `bench/latest.json` |
| `rv login <engine>` | one-time interactive login into the volley's own login dir |

**The author side (opt-in only).** On an opted-in fleet PR, an expert's open threads get an author-respond job: the author harness edits a writable worktree, and the daemon commits for it on the host. Host git runs with no hooks, no fsmonitor and no global or system config, after the git-shape gate, and never recurses into submodules; a staged gitlink refuses the commit. Each round is one commit, marked `[skip ci]` (the daemon strips any skip marker the model wrote). The merge queue is re-read before every push, and a live entry aborts the push until the PR leaves the queue. The push sha and its thread map are recorded before the push, so the poller sees the daemon's own push as `author_pushed`. `resolved:` replies name the full fix sha. Once every expert approves, one empty commit with no skip marker runs CI. Operator- and bot-authored PRs never get author commits. `rv apply-fixes <pr> <result.json> --worktree DIR` runs the same commit-and-push by hand, and does push.

A PR-level block is a blocking finding with no diff line, such as a prompt injection in the PR body. It has no thread to keep it open, so the store holds it until the expert clears it in a follow-up that names it, or you clear it with `rv clear-block`. Until then it fails the gate.

## systemd timer

Unit files are at `orchestrator/systemd/llamenos-fleet-tick.{service,timer}`
and `orchestrator/systemd/llamenos-fleet-queue-feed.{service,timer}` (plus
the digest pair).
**They are installed by a human, once** — and `llamenos-fleet doctor` WARNs
if any unit in this directory is missing, disabled, inactive, unscheduled or
stale on the host (#2512). The units are systemd *user* units: `%h` is the owner's home directory,
and they run `%h/.local/bin/llamenos-fleet` — a symlink into this checkout
(`llamenos-fleet doctor` prints the exact `ln -sf` command if it is missing).
The wrapper `cd`s into the checkout itself, so no path to the checkout is
written into the units and it can live anywhere. To install (when ready):

```bash
mkdir -p ~/.local/bin ~/.config/systemd/user
ln -sf "$PWD/orchestrator/bin/llamenos-fleet" ~/.local/bin/llamenos-fleet
cp orchestrator/systemd/*.service orchestrator/systemd/*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now llamenos-fleet-tick.timer llamenos-fleet-queue-feed.timer
systemctl --user list-timers 'llamenos-fleet-*'
```

Expect a real `NEXT` time in the last command's output — never `infinity` or
a blank column. The timers use absolute `OnCalendar` schedules
(`*-*-* *:00,30:00`), deliberately not `OnBootSec`/`OnUnitActiveSec`: the
latter anchors off the last activation or boot, and a machine that has been
up for days with no recent activation would have nothing to anchor to —
systemd would then schedule nothing at all while `is-enabled`/`is-active`
still both say yes. An `OnCalendar` expression always has a next occurrence
computed from the clock alone, so it cannot enter that state.

**The Node the test runner uses (#2889).** The units' `PATH` carries `bun` but
no version manager, so a bare `node` there is the distro's (18.x on this host)
while an operator's shell resolves a current one. vitest 4 does not start on
Node 18, and before #2889 every orchestrator PR the gate verified died at module
load and was recorded `tests=orchestrator:crash`. `verifyMechanical` now reads
the trusted vitest's own `engines.node`, picks a `node` that satisfies it
(`PATH`, then volta, mise and nvm under the fleet user's real home), and puts it
first on the runner's `PATH`; when none exists it does not start the runner and
records `<suite>: node-unavailable — …` naming the range and what it found. A
run that reached no verdict (`tests=<suite>:crash`) is an infrastructure
outcome, never a finding about the diff: it is recorded `UNVERIFIED` (outside
the item's attempt budget and the breakers), `runReviewLoop` logs it as "reached
no verdict" rather than "mechanical verification failed", and the re-entry pass
re-runs that head once and requests the review on a verdict.

The tick service unit sets `SuccessExitStatus=0` and does not treat a pass that
declined to run (lock held, halted, breaker tripped) as a failure — those
are `tick()` working as designed, not a fault for systemd to back off on. The
queue-feed service does the same for a halted fleet, an empty queue, or a
pass with nothing eligible; only an undecidable prerequisite read (exit 2)
fails that unit.

## The watchdog — liveness AND outcomes (#1834)

`orchestrator/bin/llamenos-fleet-watchdog` runs hourly from
`llamenos-fleet-watchdog.timer` and is the only thing watching when nobody is
looking. On failure it writes a repair brief and dispatches one kimi repair
agent (2h cooldown, at most one live). No LLM runs while every check passes.

The check set is two halves. The first half is liveness — "is a process
alive / did a thing run": tick timer active, `llamenos-fleet status` clean,
`llamenos-fleet doctor` clean, tick service `Result=success`, tick age within
its timeout, `Runner.Listener` present. The second half is outcome — "is the
fleet producing anything", each derived at read time from GitHub or the Mac,
never from a cached label:

1. **Merge drought** — main's head commit older than
   `WATCHDOG_MERGE_DROUGHT_HOURS` (default 6) while at least one open PR is
   `CLEAN`/`MERGEABLE`. The qualifier is load-bearing: a quiet repo with
   nothing mergeable is healthy; a quiet repo with mergeable work is stalled.
2. **Mergeable but unqueued** — more than `WATCHDOG_UNQUEUED_MAX` (default 2)
   open, non-draft, base-`main` PRs that are `CLEAN`/`MERGEABLE` with no
   `autoMergeRequest`, while the merge queue is empty. This is the #1826
   symptom. Drafts and non-`main` bases are never counted.
3. **iOS runner headroom** — free space on the Mac's `/System/Volumes/Data`
   below `WATCHDOG_MAC_WARN_FREE_GIB` (default 16 GiB, the disk guard's warn
   band; its refusal band 4 GiB lower is what ejects PRs, #1833), read over
   ssh (`MAC_SSH_HOST`, default `mac`). An unreachable host is a FAIL, not a
   pass — the Mac runners gate every merge, so silence from them is a red
   condition, not an unknown one.

Every failure message names the measurement and the threshold. An outcome
measurement that cannot be read (GitHub error, unparseable value) is itself
a failure: an unmeasured fleet is not a healthy one. Outcome failures usually
mean the environment, not the code — the repair brief template
(`orchestrator/systemd/llamenos-fleet-watchdog-brief.md`, host-overridable at
`~/.llamenos-fleet/watchdog/brief.md`) tells the repair agent so.

The units live at
`orchestrator/systemd/llamenos-fleet-watchdog.{service,timer}` and, like the
tick units, are installed by a human:

```bash
ln -sf "$PWD/orchestrator/bin/llamenos-fleet-watchdog" ~/.local/bin/llamenos-fleet-watchdog
cp orchestrator/systemd/llamenos-fleet-watchdog.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now llamenos-fleet-watchdog.timer
```

The service folds in `KillMode=process` (formerly the `killmode.conf`
drop-in): with the default control-group kill, systemd reaped the tmux repair
session the instant the watchdog exited — six 0-byte repair logs measured
2026-10-11. `tests/orchestrator/watchdog.test.ts` audits every gate by
breaking it: each check is fired against a stubbed measurement, and each
negative control (quiet repo, draining queue, healthy disk) must stay `ok`.

## The docs sweep — weekly, local-only

`orchestrator/systemd/llamenos-docs-sweep.{service,timer}` run
`orchestrator/bin/llamenos-docs-sweep` on Saturday nights: it cuts a fresh
worktree from `origin/main` (branch `docs/sweep-<date>` under
`~/.llamenos-fleet/docs-sweep/worktrees/`) and runs one headless Claude Code
session following `.claude/skills/docs-sweep/SKILL.md`, which starts from the
deterministic `scripts/docs-sweep/inventory.ts`. The session reads repo
content that could carry injected instructions, so its grants are its whole
boundary: one shell command (`scripts/docs-sweep/sweep-tool.sh`, fixed
subcommands with validated arguments, git with hooks and credential helpers
off), writes to the documentation roots only (`scripts/docs-sweep/write-bound.ts`
is an allowlist; `CLAUDE.md`, `AGENTS.md`, agent definitions, skills and
`.claude/**` are Markdown that agents obey, so they are denied by rule, mounted
read-only in the sandbox and refused by `sweep-tool.sh commit`), `Agent` and
`Skill` pinned to `general-purpose` and `docs-sweep` (a project agent may set
its own permission mode, which would escape `dontAsk`; researchers run under
the same write bound), no forge tokens or fleet env, and inside `bwrap` a HOME
holding only the Claude login. The launcher refuses to run when `bwrap` is
missing or unusable (`DOCS_SWEEP_NO_BWRAP=1` is the explicit, loud opt-out).
The sandbox's writable binds are the worktree, the shared git dir (its
`hooks` and `config` are overlaid read-only), the output directory, and
`~/.claude` / `~/.claude.json`, which the CLI writes on every run (the
operator's global `CLAUDE.md`, settings, agents, skills, commands, rules,
output styles and plugins under `~/.claude` are overlaid read-only). That is
no wider than a sweep and its commit need, with one known residue:
`~/.claude.json` (user-scope MCP servers) and the unlisted state under
`~/.claude` are writable, and only the permission rules (which allow no write
outside the worktree and the output directory) stand in front of them. Closing
it means pointing `CLAUDE_CONFIG_DIR` at a per-run directory, which changes how
the session logs in and refreshes its token, so it wants its own change.
`scripts/docs-sweep/launcher.test.ts` pins those grants and tries to cross each layer. Fix commits and the
report (`~/.llamenos-fleet/docs-sweep/runs/<date>/report.md`) wait for the
operator; publishing is a separate, operator-approved step.
Like the other units, a human installs them:

```bash
ln -sf "$PWD/orchestrator/bin/llamenos-docs-sweep" ~/.local/bin/llamenos-docs-sweep
cp orchestrator/systemd/llamenos-docs-sweep.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now llamenos-docs-sweep.timer
```

Until then `llamenos-fleet doctor` WARNs that the pair is not installed (it
checks every unit in `orchestrator/systemd/`).

## Who owns the tmux server (#2655)

There is one tmux server per user, started by whichever `tmux` call finds none
running, and it lives in that caller's cgroup. Every worker — from any
dispatcher — is a client of it, so its lifetime was the lifetime of whoever
dispatched first. The tick is a oneshot that exits on purpose: a pass that ended
cleanly (`status=0/SUCCESS`) took six workers with it, four of them not the
fleet's. A terminal's scope is just as fragile, so `KillMode=process` on the tick
alone was rejected — it fixes one owner and leaves the property.

- **The fix is at dispatch time.** `engines.ts` (`launchWorker`) and the watchdog
  run `dispatch-one.sh` through `orchestrator/bin/llamenos-isolate`, i.e.
  `systemd-run --user --scope --unit=llamenos-tmux-<epoch>-<pid>`. A server it
  starts is born in that scope, which outlives the dispatcher. Environment, session
  names (`tmux attach -t <name>`) and the `~/tier-overnight-status/` protocol are
  unchanged.
- **The check.** `doctor` WARNs when the live server is not in a
  `llamenos-tmux-*.scope`, naming the owner and what ends it. `dispatch()` REFUSES
  only when the server shares the dispatcher's own cgroup (certain death); a
  foreign fragile owner is recorded in the ledger note and launched anyway,
  because refusing would halt the fleet over a hazard only a human can clear.
  Test it with a scratch socket and **`env -u TMUX`** — inside a pane `$TMUX`
  outranks `-L`/`TMUX_TMPDIR` and points at the live server.
- **Not covered:** a supervisor that runs `dispatch-one.sh` directly (it lives in
  the claude-skills repo) still starts an un-isolated server if none is running.
  Prefix its `tmux new-session` call with `llamenos-isolate`; until then `doctor`
  reports the result.
- A server that is already running cannot be repaired (moving it between cgroups
  needs delegation and risks the sessions attached). Drain it; the next dispatch
  starts one in its own scope.

## What a killed worker leaves running (#3256)

A worker starts things the fleet never sees — `bun run dev:server &`, a test
runner, a watcher, a compose stack with its own PostgreSQL and RustFS. When the
worker is killed on wall clock (`timeout`, rc=124) or OOMs, those are reparented to
the user's systemd and keep their port, memory, file watcher and database pool.
`settle()` used to look for them with `pkill -f <worktree path>`, which matches
**argv**: `bun --watch src/server/index.ts` names no path, so the one process it
existed to catch survived it. (`bun` on PATH is a volta shim, so there are two
processes per server; both inherit the cwd, which is why the cwd is the key.)

`orchestrator/src/leftovers.ts` replaces that, in two places:

- **Teardown (`settle`, `killWorktreeProcesses`)** — the worker is finished, so
  every process whose working directory (or argv) is inside its worktree, and every
  descendant, gets SIGTERM, a 5 s grace for sockets and database pools to close,
  then SIGKILL; every compose stack whose containers were all started from that
  worktree is `down --volumes`-ed.
- **Sweep (`llamenos-fleet sweep-leftovers [--dry-run]`, and the start of every
  `tick`)** — the net for a worker killed before any pass settled it. It proves
  abandonment from provenance, the way `scripts/worktree-db.ts` proves a database
  is, and keeps anything it cannot prove:
  - a process is an **orphan** only if its cwd is in a *fleet* worktree (branch
    `fleet/...` or directory `llamenos-fleet-...`), NO worker is running in that
    worktree, AND its session has no leader. A session leader alone does not prove
    a worker live: the agent runtime starts each tool call's shell with `setsid`,
    so `bun run dev:server &` from a RUNNING worker is leaderless as soon as that
    call returns. "A worker is running in it" is `liveWorkerPids` — a process
    carrying the launcher's `--name`/`--title` with its cwd in the worktree — the
    same predicate `settle()` and the wedge path refuse a teardown on (#3250), so
    the sweep and the teardown cannot disagree about whether a worktree is live. A
    zombie leader, or a leader pid reused by a younger process, counts as no
    leader.
  - an unreadable process table sweeps **nothing** that pass (neither processes
    nor stacks): without it no worktree can be shown to be empty.
  - a compose project is **abandoned** only if every container recorded the same
    `com.docker.compose.project.working_dir`, that is inside a fleet worktree, and
    the worktree is provably deleted (parent present, not registered in git) — or
    present with no live process in it and the project older than 20 min.
  - never touched: the tmux server (its cwd is whoever started it, and ending it
    ends every worker), `systemd`, the caller and its ancestry, anything outside a
    fleet worktree, and the shared dev stack `llamenos-dev` (its compose files are
    usually reached through some worktree, and it holds every worktree's database).

`tests/orchestrator/leftovers.test.ts` starts real process trees: a session leader
that is killed, the watcher it leaves behind, and a second worker in another
worktree that must survive.

## First shadow pass — result

Run by hand on 2026-09-12, all six lanes in `shadow` mode
(`~/.llamenos-fleet/lanes.json`: every lane `"shadow"`).

**`attempted: 0` on every run, for every lane, throughout.** No lane was in
`live` mode, so no real `dispatch()` call was ever going to happen — that
part was true from the start and stays true.

The label taxonomy (`agent-dispatchable`, `lane:<id>`, `needs-human`, etc.)
was created, and three smoke issues were then filed against real GitHub to
actually exercise `selectForLane`'s selection and rejection paths, not just
assert them against synthetic fixtures:

- **#634** — a normal, correctly-labelled candidate. Produced a `SHADOW` row
  on the `infra` lane (`shadowed: 1`) — the first real evidence that a real
  GitHub issue flows all the way through selection, claim, and the shadow
  record path.
- **#635** — a candidate with a too-short body. Rejected `body-too-short`.
- **#636** — a candidate carrying a veto label. Rejected `vetoed`, in every
  lane it was visible to.

All three issues are now closed. Full detail (candidate counts and rejection
histograms per lane) is in
`.superpowers/sdd/2026-09-11-fleet-core/task-14-15-report.md`.

**What remains unexercised:** multi-item claim contention (two lanes both
able to claim the same issue — `claimAcrossLanes`'s priority-order behavior
is unit-tested but has not been observed against real concurrent GitHub
data) and cap enforcement against real data (no smoke issue count has yet
exceeded a lane's `cap`). Both are exercised only by synthetic tests today,
not by this pass.

**Scope check (rail 1) per lane**, compared against
`.claude/agents/fragments/<lane>-supervisor.md`:

- `backend`: `apps/worker/`, `apps/sip-bridge/`, `apps/signal-notifier/`,
  `tests/features/`, `tests/steps/`. **`apps/sip-bridge/` and
  `apps/signal-notifier/` do not exist** — the real directories are
  `sip-bridge/` and `signal-notifier/` at the repo root. A fix is in PR #633,
  unmerged as of this pass. Until that lands, backend's live scope would be
  narrower than intended (missing the SIP bridge and Signal notifier
  entirely) rather than wrong in a dangerous direction — the paths it thinks
  it owns simply don't exist, so it could never accidentally write there.
- `shared`, `desktop`, `ios`, `android`, `infra`: parsed scopes matched their
  fragments' "Owned paths" sections exactly (see
  `task-14-15-report.md` for the full parsed output of every lane).

## The resume command, in full

```
llamenos-fleet resume
```

This clears **both** halt mechanisms' local state in one step: it removes
`~/.llamenos-fleet-disabled` and `~/.llamenos-fleet/halt-reason.txt`, then
writes the current timestamp to `~/.llamenos-fleet/resumed-at`. That
timestamp resets the consecutive-failure breaker's window — failures from
before the resume no longer count toward tripping it again. It does **not**
remove the GitHub `halt`-labelled issue if that is what's stopping the fleet;
close or unlabel that issue on GitHub directly. Run `llamenos-fleet doctor`
afterward to confirm `not halted` reports `ok`.

## Fleet identity (#2966)

The bot (`FLEET_BOT_LOGIN`, `config.ts`) authors pull requests and the codeowner reviews them; GitHub forbids an author from reviewing their own pull request, and the codeowner is a bypass actor, so a PR authored as the codeowner merges with no review recorded and nothing reads as a failure. Three checks, each on the path the action takes:

| Where | What it asserts | On a wrong or unknown identity |
|---|---|---|
| `llamenos-fleet doctor` (`fleet-env.ts`) | The `GH_TOKEN` in `~/.llamenos-fleet/env` resolves to the bot. `ok` is printed only for a *verified* login; a file with a `GH_TOKEN=` line is not `ok` on that basis. | Wrong account: **FAIL** naming the resolved login. Could not resolve: **WARN** "identity NOT verified" — never `ok`, never reported as the wrong account. |
| `dispatch()` (`engines.ts` → `identity.ts`) | Immediately before every launch: the dispatcher holds an explicit `GH_TOKEN`, it resolves to the bot, and so does the token in the **running tmux server's** global environment. | Refuses the launch (`FAILED`, ledger note names the login). Unverifiable refuses too. |
| `llamenos-fleet assert-identity` | Run by the worker from its worktree before `gh pr create` (the brief says to). Judges the credential in the worker's own environment and working directory. | Exit 1 (wrong account) or 2 (cannot establish); the worker writes `BLOCKED`. |

**Which credential wins.** The `gh` on this host is a wrapper (`~/.local/bin/gh`): a non-empty `GH_TOKEN` in the process environment is passed straight through and wins; without one it picks an account from a per-owner map keyed on the working tree's git remote; without a match, `gh`'s active account. So the only deterministic identity is an explicit `GH_TOKEN`, and that is what the dispatch gate requires. A worker's session is built from the **tmux server's** environment, not the dispatcher's — a server started before the token was wired up hands workers no `GH_TOKEN`, and they fall through to the remote-keyed map. When the gate reports that, from a shell that sourced the fleet env run `tmux set-environment -g GH_TOKEN "$GH_TOKEN"` (the value is never printed), or end the server once idle.

No test needs a real credential: resolution goes through an injected `LoginResolver`. Messages carry the resolved login only, never any part of a credential.
