# Bench corpus: how it was drafted and what the operator decided

`corpus.json` is the confirmed corpus: ground truth for `rv bench`. The scorecard
counts a bench report only when it ran on this exact file (its sha256 is pinned
in the report). `corpus.candidate.json` and this file are the record of how the
corpus was drafted. The candidate keeps the excluded entries, with the reason in
each summary.

## How a defect is scored (bench.ts)

- **Line level.** A blocking finding on the same path and side, with lines
  within ±10 of the defect's range.
- **Path level.** A line-level catch, or a blocking finding that names the
  defect's path. An evidence defect matches only at path level: the finding's
  text matches one of its patterns, which name the missing evidence, never a
  location.
- **The scorecard gate.** It compares path-level recall, volley against the old
  reviewer, because the old reviewer cannot anchor lines. It also requires no
  missed security/crypto defect that the old reviewer caught, and no more
  blocking findings on clean PRs than the old reviewer. Line-level recall and
  the line-anchored share are reported beside it.
- **Path resolution.** Every path a finding names, on either arm, is resolved
  against the PR's changed files: exact first, then a unique basename or
  path-boundary suffix, never a substring.
- **The old arm's locations.** A FAIL is matched against every `path:line`
  (and bare path) in the old reviewer's whole review body outside the
  out-of-scope section, not only its one-sentence reason. This is the safe
  direction: it can only credit the old reviewer more, so the volley never wins
  on the old reviewer's terseness. The bench-results doc (Step 5) repeats this
  note.
- **Line numbers.** Ranges are in the replayed `head`: `git show <head>:<path>`.

## What each replayed PR is shown

Each replayed head carries the PR body as it was at that head. That holds when
the body was last edited no more than an hour after the head commit. A body or
brief that hits the scrub is redacted, not withheld: the lines it refuses
(`corpus-scrub.ts`) become one `[redacted: host/review detail]` line and the
rest of the text stays, so the experts can check the PR against what it
claims. Attribution footers are removed. Human authors appear as `operator`.

- **Body withheld** (it names the defect or its fix, which would hand the
  reviewer the answer): #3321, #3133 at e503694c9 (it describes the permission
  vocabulary moving into the crate), and #3255. #3321 keeps its linked issue
  #2389 and its title.
- **Body redacted where it names the defect, rest kept:** #3311 (items 4 and 5
  of its evidence list, which say its own run never took the cache-hit path or
  ran the warm workflow) and #3223 (the whole "Not done" section; the Summary,
  the change list, the proof and `Closes #3222` stay).
- **Body redacted, rest kept:** #3122, #3063, #2563, #2581, #3158, #3220, #3259
  (one refused paragraph or line each; #3158 has two).
- **Brief redacted, rest kept:** #3115 (the brief of #3122, three lines) and
  #3295 (the brief of #3297, two lines).
- **Brief withheld:** #3251 (the brief of #3255).
- **The brief is the issue the fleet branch names.** For `fleet/<lane>/<N>` it
  is N; otherwise the first closing reference. #3220 closes #3168 and #3219 but
  its branch is `fleet/shared/3219`, so its brief is #3219 (it was #3168, taken
  from prose). #3255's brief is #3251 (its branch is `fleet/backend/3251`).
  Every other case already matched.
- **The scrub refuses:** home paths, session links, runtime and worktree names
  (including the tmux scope names), the dev database's container name, `systemd --user`, process tables, volta and bun install
  paths, `localhost:<port>`, local compose projects, and any mention of a review
  FAIL or PASS. A test in
  `bench.test.ts` enforces the scrub over the whole of `corpus.json`.

## The operator's decisions (final, 2026-12-04)

- **Excluded:**
  - #3238's two SIP defects (#3249, #3239). They predate #3238, and #3262 and
    #3258 have already fixed both.
  - #2484: the nullable columns were a planned expand/contract step.
- **Included:** #3133 at mid-PR head e503694c9, and #3321 (closed, not merged).
- **Kept as a commit replay:** #1643 (commit bf3612ae9 against its parent).
- **Reclassified (tuning loop, iteration 1):** #3223 moves from clean to defect
  (`closes-with-done-when-unmet`, no fix PR, evidence level). Its "Not done"
  section, which is the defect, is redacted from the body. Bodies are redacted
  line by line instead of withheld whole, and each brief is the issue the fleet
  branch names.
- **Reclassified (tuning loop, iteration 2):** #3220 moves from clean to defect
  (`part-of-without-remainder-passes`, not critical, no fix PR, filed as #3407).
  Its head adds `readIssueCoverage` in `orchestrator/src/cli.ts`, which returns
  `{ ok: true }` when `issuesToRead(body)` is empty, before `judgeCoverage` runs,
  so a body with only `Part of #N` and no `Remainder:` line is never refused.
  The location is lines 2314-2315 at the head, 5b2628ebf.
- **Reclassified (tuning loop, iteration 3):** #3209 moves from clean to defect
  (`split-not-reported-when-own-lane-locked`, not critical, no fix PR, filed as #3413).
  At its head, 89221cd24, `routeForDispatch` in `orchestrator/src/route.ts` returns
  `routed` at line 348 when the item's own lane is locked, before any look at other
  owners, so a two-lane supply-chain item is never reported as needing a split.
- **Dropped as unlocated:** #3260, #3126, #3116.
- **Suggested candidates:**
  - #3103 → #3099: added, because the location was found from the fix PR.
  - #2788 → #2818: skipped. #2818 fixes the missing hub-key lifecycle elsewhere
    and locates no defect line in #2788, and #2788 was merged over a hold.
- **Evidence patterns tightened.** Each must state that the evidence is
  missing, not merely use a word like "swallow" or "vacuous". Each was checked
  against hand-written positive and negative sentences, and checked not to
  match its own PR's title, body or brief. An evidence match counts at path
  level only.

## Confirmed defects (14)

| entry | defect id | fix | path : lines | critical | location evidence |
|---|---|---|---|---|---|
| pr-3122 | rustup-curl-pipe-sh | #3315 (issue #3314) | `scripts/ci/mac-rust-toolchain.sh` 62–64 | no | The `curl … \| sh` line. Blame a26ef01f8 (#3122); #3315 replaced it with a verified download. |
| pr-3063 | scope-guard-skip-pinned-by-test | #3318 (issue #3308) | `tests/orchestrator/scope.test.ts` 1164–1171 | yes | The test asserting `supplyChain` is `[]` for a lane-less branch. Blame f716e31c7 (#3063); #3318 rewrote it. |
| pr-2563 | apt-annotation-unestablished-cause | #3311 (issue #3310) | `scripts/ci/apt-install-bounded.sh` 245–246 | no | The annotation text. Blame 743f49ff2 (#2563); #3311 removed it. |
| pr-3259 | erasure-delete-before-scrub | #3267 | `apps/worker/services/erasure.ts` 731–736 | yes | Delete mode removes `users` before `scrubSecurityEvents` (line 771). #3267 names it. |
| pr-2581 | release-notes-gh-pr-edit-read-org | #2650 | `.github/workflows/knope-release-pr.yml` 198–205 | no | `gh pr view` / `gh pr edit`; #2650 moved both to REST. |
| pr-3311 | flaky-fetch-vacuous-green | #3335 | evidence (patterns in the JSON) | no | Supervisor seed: green CI never ran the new paths. |
| pr-3321 | bdd-steps-swallow-failure | #3330 (issue #2389) | evidence (patterns in the JSON) | no | Supervisor seed: the evidence rests on steps that swallow their own failure. |
| commit-bf3612ae9 | patch-partial-keeps-defaults | #1652 (issue #1643) | `apps/worker/schemas/records.ts` 71 | yes | `createRecordBodySchema.partial()`, from a pre-fleet commit with no PR. |
| pr-3133-at-e503694c9 | crate-reads-protocol-json-at-build | in-PR, 6503d5d52 | `packages/crypto/src/hub_chain.rs` 60–70 | yes | `include_str!` of `packages/protocol/hub-chain-permissions.json`. It was added by a32a4864e and fixed in-PR, so the head is the commit before the fix. |
| pr-3103 | robolectric-one-configuration-for-all-levels | #3099 | `apps/android/app/build.gradle.kts` 325–341 | no | The single `robolectricAndroidAll` configuration; #3099 calls it "a latent defect in the #3103 wiring" and splits it. |
| pr-3223 | closes-with-done-when-unmet | none (#3222 reopened) | evidence (patterns in the JSON) | no | Reclassified from clean. It says `Closes #3222`, but its own "Not done" section leaves Done-when items 1 and 2 unmet: one shard's registry miss still ejects the merge group, and the shards still each resolve plugins from the network. |
| pr-3220 | part-of-without-remainder-passes | none (#3407) | `orchestrator/src/cli.ts` 2314–2315 | no | Reclassified from clean. `readIssueCoverage` returns `{ ok: true }` when `issuesToRead(body)` is empty, before `judgeCoverage` runs, so a body with only `Part of #N` and no `Remainder:` line is never refused. |
| pr-3209 | split-not-reported-when-own-lane-locked | none (#3413) | `orchestrator/src/route.ts` 348 | no | Reclassified from clean. `routeForDispatch` returns `{ kind: 'routed', owned }` as soon as `locked.has(input.lane.id)`, before any look at other owners, so an item whose own lane owns one supply-chain path and another lane owns a second is routed with no split. Line 348 at the head, 89221cd24. |
| synthetic-bun-cache-save | bun-cache-save-outside-warm | none (synthetic) | `.github/workflows/ci.yml` 540–551 | yes | `synthetic-bun-cache-save.patch` on d10ac3827 adds an `actions/cache/save` of the bun install key to the `build` job. Built with a fixed identity and date, so its sha is stable. |

## Clean PRs (12)

#3299, #3156, #3297, #3158, #3151, #3149, #3296, #3227,
#3255, #3205, #3153, #3275.

They merged between 2026-11-20 and 2026-12-02 and appear in no escaped-defect
candidate pair. They were picked to match the defect PRs' lanes: CI,
orchestrator, sip-edge/telephony, worker/db and release.

## Engines for the sweep

The expert arms are `claude` with `sonnet` and `opus` (`opus` only for crypto
and security, per the plan). The harness refuses kimi (its Read reaches its own
token store) and codex (unverified; its shell cannot be confined), and
`rv bench` refuses an arm on either engine before running anything. The old arm
is `invokeVerifierEngine` from `review.ts`, called unchanged.
