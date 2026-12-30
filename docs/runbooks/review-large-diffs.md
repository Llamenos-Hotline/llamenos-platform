# The fleet's non-author review on a very large diff

The fleet's non-author review (`runReviewLoop`, `orchestrator/src/review.ts`, run by `tick` on a
PR a worker opened) reads a PR's diff as numbered **part files** (`orchestrator/src/review-diff.ts`,
at most 600 lines each) and measures, from the engine's own transcript, that every line of every
part reached the model. A session that did not read all of it is discarded however confident its
verdict sounds. That is the right rule and it stays — but a single session has a wall clock
(`HIGH_IMPACT_TIMEOUT_MS`, 20 minutes), and a diff past what one session can read in that time
used to be unreviewable (#3226).

## What the review does now

| Situation | Before | Now |
|---|---|---|
| Diff of more than `REVIEW_CHUNK_MAX_PARTS` (30) parts | one session reads all of it, or stops at ~50% | split into balanced **chunks** (4 for 99 parts); one session per chunk, run side by side (`REVIEW_CHUNK_CONCURRENCY`), each reading only its own parts against both whole trees, verdicts combined |
| A session stops before reading its parts | `UNREADABLE`, advice "re-request" | an incomplete-review hold (`diff-unread`) that names no defect, says how much each chunk read, and which did not finish |
| A session reads everything and writes no `VERDICT:` line | `UNREADABLE`, the whole review discarded | one re-ask of the **same session** for the line (no file access, answers only from the review's own words, `UNDECIDED` allowed); recovered verdict is published with a visible note, otherwise a `verdict-missing` hold, which says the reading is complete and carries the review text |
| A salvaged partial review says `FAIL` with no reason | `REJECTED:partial` naming no defect | held as `budget-exhausted`: a FAIL must name what it found |

Combination rule (`combineChunkRuns`, `review.ts`): any chunk that reached a FAIL fails the review
and names that chunk's finding; otherwise any chunk that did not reach a PASS makes the whole a hold
(never FAIL, never PASS); PASS needs every chunk to PASS. `UNREADABLE` is never equivalent to
`PASS`, and nothing here makes an aspect non-blocking.

## Where it degrades — measured (#3133, 2026-11-30)

Same aspect (`crypto-security-reviewer`), same PR, within hours:

| head | parts | part lines | engine | read in full | outcome |
|---|---|---|---|---|---|
| `29f3b71dbbc9` | 96 | 50,901 | kimi | 48 (48%) | stopped; `diff-unread` |
| `29f3b71dbbc9` | 96 | 50,901 | claude (fallback) | 50 (51%), `num_turns=60` of a 136-turn budget | stopped; `diff-unread` — wall clock, not turns |
| `55cf86130ef8` | 99 | 52,462 | kimi | 99 (100%) | read it all; text ended mid-sentence, no verdict line |

So one session's reliable reach on the day sat between ~48 and 99 parts (≈25k–52k part lines) and
moves with the engine's pace. `REVIEW_CHUNK_MAX_PARTS = 30` is held to two thirds of the lowest
stop (`tests/orchestrator/review-chunked.test.ts` pins `MAX × 1.5 ≤ 48`). Below it a review is one
session, exactly as before.

**Recording the next data point.** The fleet log of a chunked review carries, per chunk, the
engine, the verdict and the measured coverage (`read N of M diff parts in full (… %)`). When a
chunked review holds as incomplete, add its row here and lower `REVIEW_CHUNK_MAX_PARTS` if the
chunk that stopped read fewer than two thirds of its parts.

## Reading the outcome

A hold is not a verdict: the loop records the run as `UNVERIFIED` and says why.

- An incomplete review (`diff-unread`) — nothing was found. Read the log for which chunk stopped
  and how far it got. Do not dispatch a worker to "fix a defect".
- A missing verdict (`verdict-missing`) — the reading is done; the log holds the review that was
  written. If it names a defect, fix it.
- A `FAIL` — a session wrote a blocking finding. Fix it and push.

The merge itself is gated by a code owner's approval on the last push (CODEOWNERS plus the
ruleset), not by this review (#4145). The CI review workflow that once ran these chunks
(`fleet-review/review`) was removed in #4145; the measurements above came from it.
