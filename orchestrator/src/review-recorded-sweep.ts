import { createHash } from 'node:crypto'
import { decideReviewSet, REVIEW_RECORDED_JOB, type ReviewSetDecision } from './ci.js'
import { reviewBinding, reviewSetTag } from './review-cache.js'
import { REVIEW_RECORDER_APP_SLUG, appRecordedVerdictFrom, type AppRecordedVerdict } from './review-app-verdict.js'
import { claimDigest } from './review.js'
import type { HeadCheckRun } from './missing-checks.js'
import {
  botOrLowTierSkip, releasePrSkip, type DecidedReviewSet, type NoReviewNeededDeps, type QueueFeedPr,
} from './queue-feed.js'
import type { ReviewerResolution } from './specialist.js'

/**
 * Putting the `llamenos-fleet-review` App's `fleet/review/recorded` run on
 * every commit the merge queue judges (#3351).
 *
 * WHY THIS EXISTS. `fleet/review` — the required context — is an Actions job,
 * so any job a PR adds to its own workflow can be named `fleet/review` and
 * satisfy it. The verdict that cannot be forged is `fleet/review/recorded`: the
 * Checks API refuses a PAT (#1483), and an App slug is globally unique, so only
 * the App can author a run carrying it (`review-app-verdict.ts`). The target
 * state makes THAT run the required one, with the carrier off the list, so the
 * context has exactly one possible producer.
 *
 * WHY IT CANNOT BE REQUIRED YET. A ruleset's required checks apply to the
 * MERGE-GROUP commit as well as the PR head, and `review-and-merge` records
 * only on a PR head, and only for a PR it reviewed. Requiring the App's name
 * today would leave every merge group — and every Dependabot or release PR,
 * which skip review through the carrier — unsatisfiable. This module is the
 * missing producer, in two parts:
 *
 *  - `recordHeadVerdicts`: a PR head that needs no review (the gate's own
 *    three skips: knope's release PR, a bot-only PR, a Tier 0/1 diff) gets a
 *    run the App posts after re-deriving the skip from live reads; and a head
 *    whose recorded verdict has gone STALE (a profile label added, the
 *    description edited — its binding no longer matches) gets a failure that
 *    supersedes it, because once the name is required a stale green would be a
 *    green nobody judged.
 *  - `recordQueueVerdicts`: each merge-group commit carries the verdict its PR
 *    already earned, ONLY when the group's diff for that PR equals the diff
 *    that was reviewed. A group that silently changed a PR's effective diff
 *    (a conflict resolved by hand, a different merge base) gets a FAILURE
 *    saying so rather than inheriting a verdict it never earned.
 *
 * WHAT IS NEVER TRUSTED. The Actions `fleet/review` carrier is not read here:
 * laundering a forgeable green into an unforgeable one is the defect this
 * closes. The only verdict a group inherits is the App's own bound PASS on the
 * PR's head, and a skip is re-derived rather than read. A PR reviewed only
 * through the Actions artifact (never `review-and-merge`) therefore gets no
 * run here — it is reported as `no-verdict-source`, which is exactly the
 * population the pre-cutover measurement has to see.
 *
 * WHY IT RUNS ON THE OPERATOR'S HOST. The App key lives in
 * `~/.llamenos-fleet`; an Actions secret holding it would be readable by a
 * workflow a PR edits (a `merge_group` run executes the merge commit's own
 * workflow files), which is the forgery this removes. So this is a systemd
 * oneshot beside `queue-feed`, posting through the one poster
 * (`postReviewCheckRun`) the CLI injects — this file holds no credential and
 * names no Checks endpoint.
 *
 * FAILS CLOSED. Anything unreadable is `wait`: nothing is posted, the next
 * pass retries, and an unrecorded group simply never satisfies the (future)
 * required name. A run is posted only on a positive finding.
 */

// ---------------------------------------------------------------------------
// Diff signature — "the group's diff for this PR equals the reviewed diff".
// ---------------------------------------------------------------------------

/** One file of a GitHub diff listing (`pulls/N/files` and `compare` share the shape). */
export interface PatchFile {
  filename: string
  status: string
  previousFilename?: string
  /** GitHub omits it for a binary file and for a diff too large to show. */
  patch?: string
  /** The file's blob sha at the head side. */
  sha?: string
  changes: number
}

/** GitHub caps a compare listing at 300 files, with no marker that it did. A
 *  listing this long may have been cut, and a signature over a cut list would
 *  call two different diffs equal. */
export const SIGNATURE_FILE_CAP = 300

/**
 * What a diff CHANGES, independent of where: per file, its added and removed
 * lines in order. Context lines and hunk headers are dropped on purpose — a
 * clean three-way merge onto a moved base shifts both while changing neither
 * side of the diff, and a signature that included them would call every PR
 * that shares a file with an earlier queue entry "changed".
 *
 * `undefined` is "cannot say", never "equal": a truncated listing, or a file
 * that changed with no patch to read, has no signature, so the caller waits.
 * A file with no patch and no change (a pure rename, a mode change) is
 * identified by its blob sha instead.
 */
export function diffSignature(files: readonly PatchFile[]): string | undefined {
  if (files.length >= SIGNATURE_FILE_CAP) return undefined
  const entries: string[] = []
  for (const f of files) {
    let body: string
    if (f.patch !== undefined) {
      // GitHub's `patch` carries no file header, so every `+`/`-` line is content.
      body = f.patch.split('\n').filter((l) => l.startsWith('+') || l.startsWith('-')).join('\n')
    } else if (f.changes === 0 && f.sha !== undefined) {
      body = `blob:${f.sha}`
    } else {
      return undefined
    }
    entries.push(JSON.stringify([f.filename, f.status, f.previousFilename ?? '', body]))
  }
  return createHash('sha256').update(entries.sort().join('\n')).digest('hex')
}

// ---------------------------------------------------------------------------
// What the App already recorded on a commit.
// ---------------------------------------------------------------------------

/** The App's `fleet/review/recorded` runs on a commit, newest first. A run in
 *  flight is not a verdict and is excluded; every other author's run, and
 *  every other name, is not the App's and is excluded. */
export function appRecordedRuns(runs: readonly HeadCheckRun[]): HeadCheckRun[] {
  return runs
    .filter((r) => r.name === REVIEW_RECORDED_JOB && r.appSlug === REVIEW_RECORDER_APP_SLUG && r.status === 'completed')
    .sort((a, b) => (a.startedAt === b.startedAt ? b.id - a.id : a.startedAt < b.startedAt ? 1 : -1))
}

/** The tag a head's STALE-verdict failure carries, so a pass that finds its own
 *  failure already latest posts nothing again. */
const STALE_PREFIX = 'stale:'
const staleTag = (binding: string): string => `${STALE_PREFIX}${binding}`

/** The tag a merge-group commit's run carries: which PR head's verdict it
 *  carries and the diff signature it carried it for. */
export function groupTag(pr: number, prHead: string, signature: string): string {
  return `fleet-review-carry:v1;pr=${pr};head=${prHead};diff=${signature.slice(0, 32)}`
}

// ---------------------------------------------------------------------------
// Decisions — pure, one per kind of commit.
// ---------------------------------------------------------------------------

export type RecordDecision =
  | { act: 'post'; verdict: 'PASS' | 'FAIL'; externalId: string; title: string; text: string }
  /** Already recorded as it should be. */
  | { act: 'present'; detail: string }
  /** Nothing to post YET (or ever, for this source) — the reason is the log line. */
  | { act: 'wait'; reason: string }

export interface HeadDecisionInput {
  head: string
  /** `reviewBinding` of the live review set and description. */
  binding: string
  /** `appRecordedVerdictFrom` over the head's runs and `binding`. */
  verdict: AppRecordedVerdict
  /** The App's runs on the head, newest first. */
  recorded: readonly HeadCheckRun[]
  skip: { covered: true; via: string } | { covered: false; reason: string }
}

/**
 * What the App's run on a PR HEAD should be. The order is the point:
 *
 *  1. a bound PASS already latest → nothing to do;
 *  2. a bound PASS exists but is not latest (a stale failure of ours sits on
 *     top of it, the set and description having since come back) → re-assert;
 *  3. no review needed → record the skip, bound exactly as a real verdict is,
 *     so the gate's own reader would accept it too;
 *  4. a green run for a DIFFERENT binding is latest → supersede it with a
 *     failure (once the name is required, that green would judge a set or
 *     description it never saw);
 *  5. otherwise there is no source for a verdict, which is not ours to invent.
 */
export function decideHeadRecord(i: HeadDecisionInput): RecordDecision {
  if (i.verdict.kind === 'unreadable') return { act: 'wait', reason: i.verdict.reason }
  if (i.verdict.kind === 'pass') return { act: 'present', detail: `a bound PASS is latest (${i.verdict.url})` }

  const latest = i.recorded[0]
  // A newest run that is NOT green and NOT the recorder's own staleness marker
  // is a reviewer's FAIL (or a cancelled/errored record), and it stands: a
  // skip or a re-assert posted over it would turn a rejection into a pass.
  // The gate reads a recorded FAIL first for the same reason (`decideReviewGate`:
  // a FAIL forbids every green).
  if (latest !== undefined && latest.conclusion !== 'success' && !(latest.externalId ?? '').startsWith(STALE_PREFIX)) {
    return { act: 'wait', reason: `the latest ${REVIEW_RECORDED_JOB} on ${i.head} (check run ${latest.id}) concluded ${latest.conclusion ?? '(none)'} and is not the recorder's own — a recorded failure stands until a review replaces it` }
  }
  const earlierBoundPass = i.recorded.find((r) => r.conclusion === 'success' && r.externalId === i.binding)
  if (earlierBoundPass !== undefined && latest !== undefined && latest !== earlierBoundPass) {
    return {
      act: 'post', verdict: 'PASS', externalId: i.binding, title: 'Review verdict re-asserted',
      text: `An earlier ${REVIEW_RECORDED_JOB} (check run ${earlierBoundPass.id}) judged exactly this commit, review set and description, ` +
        `and the run since recorded was a staleness failure for a state that no longer holds. Re-asserted by the verdict recorder.`,
    }
  }
  if (i.skip.covered) {
    return {
      act: 'post', verdict: 'PASS', externalId: i.binding, title: 'No review needed',
      text: `No non-author review is needed for ${i.head}: ${i.skip.via}.\n\n` +
        'Re-derived by the verdict recorder from live reads of the PR (its author, commits, diff and labels) under the gate\'s own rules — ' +
        'not read from the Actions carrier. Bound to this commit\'s review set and description: a change to either withdraws it.',
    }
  }
  if (latest !== undefined && latest.conclusion === 'success' && latest.externalId !== i.binding) {
    const tag = staleTag(i.binding)
    return {
      act: 'post', verdict: 'FAIL', externalId: tag, title: 'Recorded verdict is stale',
      text: `The ${REVIEW_RECORDED_JOB} on ${i.head} (check run ${latest.id}) was bound to [${latest.externalId ?? ''}], but this PR's review set or ` +
        `description is now [${i.binding}] — it judged something else. Run \`review-and-merge\` again to record a verdict for what the PR is now.`,
    }
  }
  if (latest !== undefined && latest.conclusion !== 'success' && latest.externalId === staleTag(i.binding)) {
    return { act: 'present', detail: 'a staleness failure for this binding is already latest' }
  }
  return { act: 'wait', reason: `no-verdict-source: no bound App PASS on ${i.head} and ${i.skip.reason}` }
}

export interface GroupDecisionInput {
  pr: number
  prHead: string
  groupHead: string
  /** The App's verdict on the PR HEAD (bound), or none. */
  headVerdict: AppRecordedVerdict
  reviewedSignature: string | undefined
  groupSignature: string | undefined
  /** The App's runs on the merge-group commit, newest first. */
  recorded: readonly HeadCheckRun[]
}

/**
 * What the App's run on a MERGE-GROUP commit should be. The verdict is the
 * PR head's, carried only when the group's diff for the PR equals the diff
 * that was reviewed.
 */
export function decideGroupRecord(i: GroupDecisionInput): RecordDecision {
  if (i.headVerdict.kind === 'unreadable') return { act: 'wait', reason: i.headVerdict.reason }
  if (i.headVerdict.kind !== 'pass') {
    return { act: 'wait', reason: `PR #${i.pr}'s head ${i.prHead} carries no bound ${REVIEW_RECORDED_JOB} PASS to carry onto ${i.groupHead}: ${i.headVerdict.reason}` }
  }
  if (i.reviewedSignature === undefined || i.groupSignature === undefined) {
    return { act: 'wait', reason: `cannot compare the group's diff for PR #${i.pr} with the reviewed diff (${i.reviewedSignature === undefined ? 'the reviewed diff' : 'the group diff'} could not be read whole)` }
  }
  const latest = i.recorded[0]
  if (i.reviewedSignature !== i.groupSignature) {
    const tag = `${groupTag(i.pr, i.prHead, i.groupSignature)};mismatch`
    if (latest?.conclusion === 'failure' && latest.externalId === tag) return { act: 'present', detail: 'a mismatch failure is already latest' }
    return {
      act: 'post', verdict: 'FAIL', externalId: tag, title: 'Group diff differs from the reviewed diff',
      text: `The merge group ${i.groupHead} changes PR #${i.pr} differently from the diff that was reviewed on ${i.prHead} ` +
        `(reviewed ${i.reviewedSignature.slice(0, 12)}, in the group ${i.groupSignature.slice(0, 12)}). The verdict is not carried: ` +
        'the group\'s effective diff for this PR was never judged. Re-queue the PR on a current base, or request a review of what it now does.',
    }
  }
  const tag = groupTag(i.pr, i.prHead, i.groupSignature)
  if (latest?.conclusion === 'success' && latest.externalId === tag) return { act: 'present', detail: 'the carried verdict is already latest' }
  return {
    act: 'post', verdict: 'PASS', externalId: tag, title: 'Reviewed verdict carried onto the merge group',
    text: `PR #${i.pr}'s head ${i.prHead} carries a ${REVIEW_RECORDED_JOB} PASS (${i.headVerdict.url}) bound to its review set and description, ` +
      `and the merge group ${i.groupHead} changes the PR exactly as that head did (diff ${i.groupSignature.slice(0, 12)}). Carried by the verdict recorder.`,
  }
}

// ---------------------------------------------------------------------------
// Orchestration.
// ---------------------------------------------------------------------------

/** A PR as the sweep reads it — `QueueFeedPr` without the queue-only fields. */
export type SweepPr = Pick<QueueFeedPr, 'number' | 'headRefOid' | 'headRefName' | 'baseRefName' | 'isDraft' | 'labels' | 'claim' | 'description' | 'author'>

/** One merge-queue entry with its group commits (`null` before GitHub builds the group). */
export interface QueueEntry {
  pr: number
  state: string
  baseCommit: string | undefined
  headCommit: string | undefined
}

export interface RecordedSweepDeps extends NoReviewNeededDeps {
  checkHalt(): Promise<{ halted: boolean; reason?: string }>
  /** Whether a verdict can be recorded at all (the App's credentials). */
  recorderReady(): Promise<{ ok: true } | { ok: false; reason: string }>
  /** Open PRs against `branch`. `undefined` on any failure. */
  listOpenPrs(branch: string): Promise<SweepPr[] | undefined>
  readPr(pr: number): Promise<SweepPr | undefined>
  /** A PR's whole diff listing. `undefined` on any failure. */
  readPrPatchFiles(pr: number): Promise<PatchFile[] | undefined>
  /** `compare(base...head)`'s file listing — `head` a commit SHA, `base` a commit SHA or a
   *  branch name. Pinned to the commit, unlike a PR's own listing, which follows whatever
   *  the PR's head is by the time it is read. `undefined` on any failure. */
  readCompareFiles(base: string, head: string): Promise<PatchFile[] | undefined>
  /** The merge queue's entries for `branch`. `undefined` when it cannot be read; `null` for no queue. */
  listQueueEntries(branch: string): Promise<QueueEntry[] | null | undefined>
  /** Every check run on a commit. THROWS on a failed read. */
  readCheckRuns(sha: string): Promise<HeadCheckRun[]>
  resolveReviewer(name: string): Promise<ReviewerResolution>
  /** The one poster. THROWS on failure. */
  post(sha: string, verdict: 'PASS' | 'FAIL', text: string, externalId: string, title: string): Promise<void>
}

export interface SweepOutcome {
  /** `PR #123` or `group <sha> (PR #123)`. */
  target: string
  sha: string
  act: 'posted-pass' | 'posted-fail' | 'present' | 'wait' | 'error'
  detail: string
}

export interface SweepResult {
  halted: boolean
  /** A prerequisite could not be read — the pass could not decide. Exit 2. */
  undecidable: string[]
  outcomes: SweepOutcome[]
}

interface HeadState {
  pr: SweepPr
  patchFiles: PatchFile[]
  binding: string
  verdict: AppRecordedVerdict
  decision: RecordDecision
  recorded: HeadCheckRun[]
  /** The gate's no-review-needed rules over this PR — judged only when the
   *  decision needs them, or when `classify` asks (the coverage read). */
  skip: HeadDecisionInput['skip']
}

async function reviewSetFor(pr: SweepPr, files: readonly string[], deps: RecordedSweepDeps): Promise<ReviewSetDecision> {
  return decideReviewSet({ labels: pr.labels, changedFiles: [...files], description: pr.description, resolve: deps.resolveReviewer })
}

/** Reads what a PR head's decision turns on. A string is the reason it could not be read. */
async function readHeadState(pr: SweepPr, deps: RecordedSweepDeps, classify = false): Promise<HeadState | string> {
  const patchFiles = await deps.readPrPatchFiles(pr.number)
  if (patchFiles === undefined) return `could not read PR #${pr.number}'s files`
  // A rename's OLD path too (#3868): the listing names only the destination
  // in `filename`, so a `git mv` out of a supply-chain path would hide it
  // from `supplyChainFiles` and the tier check, and this pass could record a
  // no-review-needed PASS for a diff the gate requires a security review of.
  const files = patchFiles.flatMap((f) =>
    f.previousFilename !== undefined && f.previousFilename !== '' ? [f.filename, f.previousFilename] : [f.filename])
  const set = await reviewSetFor(pr, files, deps)
  if (!set.ok) return `review set could not be decided: ${set.reason}`
  const binding = reviewBinding(reviewSetTag(set.profiles), claimDigest(pr.claim))
  let runs: HeadCheckRun[]
  try {
    runs = await deps.readCheckRuns(pr.headRefOid)
  } catch (e) {
    return `could not read the check runs on ${pr.headRefOid}: ${e instanceof Error ? e.message : String(e)}`
  }
  const verdict = appRecordedVerdictFrom(runs, pr.headRefOid, binding)
  const recorded = appRecordedRuns(runs)
  let skip: HeadDecisionInput['skip'] = { covered: false, reason: 'the diff is not one the gate concludes green without a review' }
  if (verdict.kind !== 'pass' || classify) {
    const decided: DecidedReviewSet = set
    const qpr: QueueFeedPr = { ...pr, mergeStateStatus: '', autoMergeRequest: null }
    const hit = (await releasePrSkip(qpr, files, decided, deps)) ?? (await botOrLowTierSkip(qpr, files, decided, deps))
    if (hit !== undefined) skip = hit
  }
  const decision = decideHeadRecord({ head: pr.headRefOid, binding, verdict, recorded, skip })
  return { pr, patchFiles, binding, verdict, decision, recorded, skip }
}

async function postDecision(
  target: string, sha: string, d: Extract<RecordDecision, { act: 'post' }>, deps: RecordedSweepDeps,
): Promise<SweepOutcome> {
  try {
    await deps.post(sha, d.verdict, d.text, d.externalId, d.title)
  } catch (e) {
    const detail = `could not record the ${d.verdict} on ${sha}: ${e instanceof Error ? e.message : String(e)}`
    deps.log(`record-verdicts: ${target}: ${detail}`)
    return { target, sha, act: 'error', detail }
  }
  deps.log(`record-verdicts: ${target}: posted ${d.verdict} on ${sha} — ${d.title}`)
  return { target, sha, act: d.verdict === 'PASS' ? 'posted-pass' : 'posted-fail', detail: d.title }
}

/** Whether the PR's head is still the commit this pass judged. A PR's files,
 *  commits and diff are read from whatever its head is at that moment, so a
 *  head that moved mid-pass would have a verdict judged on one commit posted
 *  on another — and a head that moves back brings that record with it. Asked
 *  immediately before every write. */
async function headUnmoved(pr: SweepPr, deps: RecordedSweepDeps): Promise<boolean> {
  const again = await deps.readPr(pr.number)
  return again !== undefined && again.headRefOid === pr.headRefOid
}

const MOVED = (n: number): string => `PR #${n}'s head moved while it was being judged — retrying next pass`

const outcomeOf = (target: string, sha: string, d: Exclude<RecordDecision, { act: 'post' }>): SweepOutcome =>
  d.act === 'present' ? { target, sha, act: 'present', detail: d.detail } : { target, sha, act: 'wait', detail: d.reason }

/** The PR-head half: review-skipped PRs, and heads whose verdict has gone stale. */
export async function recordHeadVerdicts(deps: RecordedSweepDeps, branch: string): Promise<SweepResult> {
  const prs = await deps.listOpenPrs(branch)
  if (prs === undefined) return { halted: false, undecidable: [`the open PRs against ${branch} could not be read`], outcomes: [] }
  const outcomes: SweepOutcome[] = []
  for (const pr of prs) {
    if (pr.isDraft) continue
    const target = `PR #${pr.number}`
    const state = await readHeadState(pr, deps)
    if (typeof state === 'string') {
      outcomes.push({ target, sha: pr.headRefOid, act: 'wait', detail: state })
      continue
    }
    if (state.decision.act !== 'post') { outcomes.push(outcomeOf(target, pr.headRefOid, state.decision)); continue }
    if (!(await headUnmoved(pr, deps))) {
      outcomes.push({ target, sha: pr.headRefOid, act: 'wait', detail: MOVED(pr.number) })
      continue
    }
    outcomes.push(await postDecision(target, pr.headRefOid, state.decision, deps))
  }
  return { halted: false, undecidable: [], outcomes }
}

/** The merge-group half: each group commit carries its PR's verdict, or a failure saying why not. */
export async function recordQueueVerdicts(deps: RecordedSweepDeps, branch: string): Promise<SweepResult> {
  const entries = await deps.listQueueEntries(branch)
  if (entries === undefined) return { halted: false, undecidable: [`the merge queue for ${branch} could not be read`], outcomes: [] }
  const outcomes: SweepOutcome[] = []
  for (const e of entries ?? []) {
    if (e.headCommit === undefined || e.baseCommit === undefined) continue
    const target = `group ${e.headCommit.slice(0, 12)} (PR #${e.pr})`
    const wait = (detail: string): void => { outcomes.push({ target, sha: e.headCommit as string, act: 'wait', detail }) }

    const pr = await deps.readPr(e.pr)
    if (pr === undefined) { wait(`could not read PR #${e.pr}`); continue }
    const state = await readHeadState(pr, deps)
    if (typeof state === 'string') { wait(state); continue }
    // A head that needs a record of its own gets it first, so a group queued
    // the moment a skipped PR was armed is not one pass behind.
    let verdict = state.verdict
    if (state.decision.act === 'post') {
      if (!(await headUnmoved(pr, deps))) { wait(MOVED(e.pr)); continue }
      const posted = await postDecision(`PR #${pr.number}`, pr.headRefOid, state.decision, deps)
      outcomes.push(posted)
      if (posted.act === 'posted-pass') {
        verdict = { kind: 'pass', checkRunId: 0, url: `the ${REVIEW_RECORDED_JOB} just recorded on ${pr.headRefOid}` }
      }
    }
    if (verdict.kind !== 'pass') {
      // Say why the PR head has no verdict (`no-verdict-source`, a stale
      // binding, …) rather than only that the group has none to carry.
      wait(state.decision.act === 'wait' ? state.decision.reason : `PR #${e.pr}'s head has no bound ${REVIEW_RECORDED_JOB} PASS`)
      continue
    }
    // Both sides of the comparison are read through the same pinned listing:
    // the PR's own files follow its head, a commit's do not.
    const reviewedFiles = await deps.readCompareFiles(pr.baseRefName, pr.headRefOid)
    const groupFiles = await deps.readCompareFiles(e.baseCommit, e.headCommit)
    let groupRecorded: HeadCheckRun[]
    try {
      groupRecorded = appRecordedRuns(await deps.readCheckRuns(e.headCommit))
    } catch (err) {
      wait(`could not read the check runs on ${e.headCommit}: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    const decision = decideGroupRecord({
      pr: e.pr, prHead: pr.headRefOid, groupHead: e.headCommit, headVerdict: verdict,
      reviewedSignature: reviewedFiles === undefined ? undefined : diffSignature(reviewedFiles),
      groupSignature: groupFiles === undefined ? undefined : diffSignature(groupFiles),
      recorded: groupRecorded,
    })
    if (decision.act !== 'post') { outcomes.push(outcomeOf(target, e.headCommit, decision)); continue }
    // The head must not have moved under the comparison: a verdict is posted
    // for the head that was judged, and a moved head is a different PR state.
    if (!(await headUnmoved(pr, deps))) { wait(MOVED(e.pr)); continue }
    outcomes.push(await postDecision(target, e.headCommit, decision, deps))
  }
  return { halted: false, undecidable: [], outcomes }
}

export type SweepScope = 'heads' | 'queue' | 'all'

export async function runRecordedSweep(deps: RecordedSweepDeps, branch: string, scope: SweepScope): Promise<SweepResult> {
  const halt = await deps.checkHalt()
  if (halt.halted) {
    deps.log(`record-verdicts: fleet is halted${halt.reason !== undefined ? ` (${halt.reason})` : ''} — recording nothing`)
    return { halted: true, undecidable: [], outcomes: [] }
  }
  const ready = await deps.recorderReady()
  if (!ready.ok) {
    return { halted: false, undecidable: [`no verdict can be recorded: ${ready.reason}`], outcomes: [] }
  }
  const parts: SweepResult[] = []
  // The queue first: a group is the time-critical commit, and it records its
  // own PR's head when that head needs one.
  if (scope !== 'heads') parts.push(await recordQueueVerdicts(deps, branch))
  if (scope !== 'queue') parts.push(await recordHeadVerdicts(deps, branch))
  return {
    halted: false,
    undecidable: parts.flatMap((p) => p.undecidable),
    outcomes: parts.flatMap((p) => p.outcomes),
  }
}

export function renderRecordedSweep(r: SweepResult): string {
  if (r.halted) return 'record-verdicts: fleet halted — nothing recorded'
  const lines = r.outcomes.map((o) => `  ${o.act.padEnd(11)} ${o.target} @ ${o.sha.slice(0, 12)} — ${o.detail}`)
  const posted = r.outcomes.filter((o) => o.act === 'posted-pass' || o.act === 'posted-fail').length
  const head = `record-verdicts: ${r.outcomes.length} target(s), ${posted} posted${r.undecidable.length > 0 ? `, UNDECIDABLE: ${r.undecidable.join('; ')}` : ''}`
  return [head, ...lines].join('\n')
}

// ---------------------------------------------------------------------------
// Coverage — the measurement the issue requires BEFORE the ruleset is edited.
// ---------------------------------------------------------------------------

export interface CoverageInput {
  /** Recent merge-group commits, NEWEST FIRST, each with whether the App has a run on it. */
  groups: readonly { sha: string; hasApp: boolean }[]
  /** Open PR heads the gate skips review for, with whether the App has a run on them. */
  skipped: readonly { pr: number; sha: string; hasApp: boolean }[]
  /** Consecutive merge groups the issue asks to see. */
  needGroups?: number
}

/**
 * "Three consecutive merge groups and one review-skipped PR, each showing the
 * App run present" — the observed runs, not a passing unit test. Consecutive
 * means the NEWEST groups: a gap in the middle of the run is a group that would
 * have been ejected under the new required name.
 */
export function coverageVerdict(i: CoverageInput): { met: boolean; lines: string[] } {
  const need = i.needGroups ?? 3
  const newest = i.groups.slice(0, need)
  const groupsOk = newest.length >= need && newest.every((g) => g.hasApp)
  const skippedOk = i.skipped.some((s) => s.hasApp)
  const lines = [
    `merge groups (newest ${need}): ${newest.length === 0 ? 'none observed' : newest.map((g) => `${g.sha.slice(0, 12)}=${g.hasApp ? 'present' : 'ABSENT'}`).join(' ')}` +
      (newest.length < need ? ` — fewer than ${need} observed` : ''),
    `review-skipped PRs: ${i.skipped.length === 0 ? 'none open' : i.skipped.map((s) => `#${s.pr}=${s.hasApp ? 'present' : 'ABSENT'}`).join(' ')}`,
    groupsOk && skippedOk
      ? 'evidence MET: the App run is present on the newest merge groups and on a review-skipped PR'
      : 'evidence NOT met: do not edit the ruleset',
  ]
  return { met: groupsOk && skippedOk, lines }
}

export interface CoverageDeps extends RecordedSweepDeps {
  /** Recent merge-group commit shas, newest first, for `branch`. `undefined` on failure. */
  listRecentGroupHeads(branch: string): Promise<string[] | undefined>
}

/** Read-only. Reads the runs on recent merge groups and on the open PRs the gate skips. */
export async function readCoverage(deps: CoverageDeps, branch: string): Promise<{ met: boolean; lines: string[]; undecidable: string[] }> {
  const heads = await deps.listRecentGroupHeads(branch)
  const prs = await deps.listOpenPrs(branch)
  if (heads === undefined || prs === undefined) {
    return { met: false, lines: [], undecidable: [heads === undefined ? 'recent merge-group runs could not be read' : 'open PRs could not be read'] }
  }
  const hasApp = async (sha: string): Promise<boolean | undefined> => {
    try {
      return appRecordedRuns(await deps.readCheckRuns(sha)).length > 0
    } catch {
      return undefined
    }
  }
  const groups: { sha: string; hasApp: boolean }[] = []
  for (const sha of heads.slice(0, 10)) {
    const h = await hasApp(sha)
    if (h === undefined) return { met: false, lines: [], undecidable: [`the check runs on ${sha} could not be read`] }
    groups.push({ sha, hasApp: h })
  }
  const skipped: { pr: number; sha: string; hasApp: boolean }[] = []
  for (const pr of prs) {
    if (pr.isDraft) continue
    const state = await readHeadState(pr, deps, true)
    if (typeof state === 'string' || !state.skip.covered) continue
    skipped.push({ pr: pr.number, sha: pr.headRefOid, hasApp: state.verdict.kind === 'pass' })
  }
  const v = coverageVerdict({ groups, skipped })
  return { ...v, undecidable: [] }
}
