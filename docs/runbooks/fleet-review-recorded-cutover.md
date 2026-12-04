# Making `fleet/review/recorded` the required review context (#3351)

## Why

The required context `fleet/review` is an Actions carrier job. Any job a PR adds
to its own workflow can be named `fleet/review` and satisfy it; the ruleset's pin
to `integration_id 15368` narrows that to "some Actions job" but not to "the
reviewer", because the reviewer is not an Actions job.

The verdict that cannot be forged is `fleet/review/recorded`, posted by the
`llamenos-fleet-review` App (id 5275592). The Checks API refuses a personal
access token (#1483) and an App slug is globally unique, so nothing else can
produce it. The target state makes that run the required one and takes the
carrier off the required list: one possible producer.

## Why it is not simply required today

A ruleset's required checks apply to the **merge-group commit** as well as the PR
head. `review-and-merge` records `fleet/review/recorded` only on a PR head it
reviewed, so requiring the name now would leave every merge group — and every
Dependabot or release PR, which skip review through the carrier — unsatisfiable.

## What ships here (the precondition)

`llamenos-fleet record-verdicts` runs from two user timers on the operator's host:

| Unit | Cadence | Does |
|---|---|---|
| `llamenos-fleet-record-queue.timer` | every minute | each merge-queue entry whose group commit exists gets the PR's bound App PASS carried onto it, **only when the group's diff for that PR equals the reviewed diff**; a group that changed the PR's effective diff gets a failure run saying so |
| `llamenos-fleet-record-heads.timer` | every 5 minutes | a PR head the gate skips review for (knope's release PR, a bot-only PR such as Dependabot, a Tier 0/1 diff) gets a run recorded; a head whose recorded green is bound to a review set or description it no longer has gets a superseding failure |

It runs on the operator's host, not in Actions, because the App key must not be
an Actions secret: a `merge_group` run executes the merge commit's own workflow
files, so a secret there is a secret a PR can read.

It never posts over a reviewer's recorded FAIL (a skip or a re-assert yields to it), re-reads the PR's head immediately before every write and refuses to post if it moved, and compares both sides of a group's diff through commit-pinned `compare` listings. It never reads the Actions `fleet/review` carrier. A skip is re-derived from live
reads under the gate's own rules (`releasePrSkip`, `botOrLowTierSkip` in
`queue-feed.ts`), and a group inherits only the App's own bound PASS. A PR
reviewed **only** through the Actions artifact (never `review-and-merge`) gets no
run and is reported `no-verdict-source`: after the cutover it merges only once
`review-and-merge` has recorded it. That is the population the measurement below
must surface before anyone edits the ruleset.

## Enabling it

`doctor` lists the four units as dormant until installed. On the operator's host:

```sh
cp orchestrator/systemd/llamenos-fleet-record-*.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now llamenos-fleet-record-queue.timer llamenos-fleet-record-heads.timer
llamenos-fleet record-verdicts --queue    # one pass by hand
```

`FLEET_REVIEW_APP_ID` and `~/.llamenos-fleet/review-app.pem` (mode 0600) are the
same credentials `review-and-merge` uses; with them absent the command exits 2
before reading anything.

## The evidence the issue requires — observed runs, not a unit test

```sh
llamenos-fleet record-verdicts --coverage
```

Read-only. It exits 0 only when **the newest three completed merge groups and a
review-skipped open PR each carry the App's `fleet/review/recorded` run**, and
prints which did not. Anything else prints `evidence NOT met: do not edit the
ruleset`.

## The ruleset edit (a human act, not part of the PR that ships the recorder)

Only after `--coverage` exits 0 on three consecutive groups:

1. Add `fleet/review/recorded` as a required status check pinned to
   `integration_id 5275592`.
2. Remove the `fleet/review` carrier (`integration_id 15368`) from the required list.
3. Keep `fleet/review` running: the carrier still republishes verdicts and
   explains a missing one on the PR; it simply stops being what the queue waits on.

If a merge group is ejected for want of the new name, add the carrier back first,
then read the `record-verdicts --queue` output for that group's `wait` reason.
