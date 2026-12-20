import { describe, it, expect, vi } from 'vitest'
import {
  hasSuccessfulReview, checkRunConclusion, evaluateMergeReadiness, describeOutcome,
  runReviewAndMerge, postReviewCheckRun, REVIEW_AND_MERGE_FALLBACK_MODEL, reviewAndMergeEngine,
  uncoveredProfiles, authorNeedsHumanApproval,
  type CheckRunInfo, type RequiredCheck, type ReviewAndMergeDeps, type PrSnapshotFacts,
} from '../../orchestrator/src/review-and-merge.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REVIEW_JOB, REVIEW_RECORDED_JOB } from '../../orchestrator/src/ci.js'
import { RULESET_REQUIRED_CONTEXTS } from './required-context-creation'
import {
  MAX_ATTEMPTS_PER_SHA, acquireInFlight, nestedInVerification, recordAttempt, IN_VERIFICATION_ENV,
} from '../../orchestrator/src/review-and-merge-guards.js'
import { REPO } from '../../orchestrator/src/gh.js'
import {
  GITHUB_API, VerdictRecorderError,
  type AppHttp, type AppHttpRequest,
} from '../../orchestrator/src/github-app.js'
import { fakeInstallationToken, fakeJwt, fakeOperatorPat } from './fake-credentials.js'
import { claimDigest, type SecondOpinionResult } from '../../orchestrator/src/review.js'
import { reviewBinding, reviewSetTag } from '../../orchestrator/src/review-cache.js'
import type { VerdictProvenance } from '../../orchestrator/src/review-provenance.js'

const facts = (over: Partial<PrSnapshotFacts> = {}): PrSnapshotFacts => ({
  headSha: 'head111',
  baseSha: 'base000',
  changedFiles: ['orchestrator/src/foo.ts'],
  addedLines: 10,
  authorLogin: 'rhonda-rodododo',
  authorIsBot: false,
  headBranch: 'fleet/infra/9',
  claim: { title: 'fix(infra): a thing', body: 'because of a reason' },
  ...over,
})

/** The review App's recorded PASS, bound to the review set and description
 *  `facts()` is judged under — the only check run a head's review is reused on (#3868 F1). */
const recordedPassBinding = () => reviewBinding(reviewSetTag([]), claimDigest(facts().claim))
const recordedPass = (over: Partial<CheckRunInfo> = {}): CheckRunInfo => ({
  id: 1, name: REVIEW_RECORDED_JOB, status: 'completed', conclusion: 'success',
  app: { slug: 'llamenos-fleet-review' }, external_id: recordedPassBinding(), ...over,
})

const requiredChecks = (over: Partial<RequiredCheck>[] = []): RequiredCheck[] => [
  { name: 'ci-status', state: 'SUCCESS', bucket: 'pass' },
  { name: REVIEW_JOB, state: 'SUCCESS', bucket: 'pass' },
  ...over.map((o) => ({ name: 'x', state: 'SUCCESS', bucket: 'pass' as const, ...o })),
]

/** No `-reviewer` label and no `fleet/review/*` check on `headSha` — the
 *  state of every PR that never asked for a specialist (#1092). */

describe('hasSuccessfulReview', () => {
  it('is true only when the App-recorded, bound check-run explicitly concluded success', () => {
    expect(hasSuccessfulReview([recordedPass()], recordedPassBinding())).toBe(true)
  })
  it('is false for a failure, a neutral, or an in-progress run — never reused as fresh', () => {
    const b = recordedPassBinding()
    expect(hasSuccessfulReview([recordedPass({ conclusion: 'failure' })], b)).toBe(false)
    expect(hasSuccessfulReview([recordedPass({ conclusion: 'neutral' })], b)).toBe(false)
    expect(hasSuccessfulReview([recordedPass({ status: 'in_progress', conclusion: null })], b)).toBe(false)
  })
  it('is false for no check-runs at all, and for an unreadable (undefined) lookup', () => {
    expect(hasSuccessfulReview([], 'b')).toBe(false)
    expect(hasSuccessfulReview(undefined, 'b')).toBe(false)
  })
  it('is true if ANY recorded run for the sha succeeded, even alongside an earlier failure', () => {
    const runs: CheckRunInfo[] = [recordedPass({ id: 1, conclusion: 'failure' }), recordedPass({ id: 2 })]
    expect(hasSuccessfulReview(runs, recordedPassBinding())).toBe(true)
  })
})

describe('checkRunConclusion', () => {
  it('maps PASS to success and everything else to failure', () => {
    expect(checkRunConclusion('PASS')).toBe('success')
    expect(checkRunConclusion('FAIL')).toBe('failure')
    expect(checkRunConclusion('UNREADABLE')).toBe('failure')
  })
})

describe('evaluateMergeReadiness', () => {
  it('is ready when the head is unmoved and every required check (including fleet/review) is green', () => {
    expect(evaluateMergeReadiness({
      currentHeadSha: 'head111', reviewedHeadSha: 'head111', requiredChecks: requiredChecks(),
    })).toEqual({ ready: true })
  })

  it('refuses when the head moved since the review', () => {
    const r = evaluateMergeReadiness({ currentHeadSha: 'head222', reviewedHeadSha: 'head111', requiredChecks: requiredChecks() })
    expect(r.ready).toBe(false)
    expect(!r.ready && r.reason).toMatch(/head moved/)
  })

  it('refuses when required checks could not be read at all', () => {
    const r = evaluateMergeReadiness({ currentHeadSha: 'h', reviewedHeadSha: 'h', requiredChecks: undefined })
    expect(r.ready).toBe(false)
    expect(!r.ready && r.reason).toMatch(/could not read/)
  })

  it('is ready when fleet/review is absent from the required list — it is no longer a required check (#3868)', () => {
    const r = evaluateMergeReadiness({
      currentHeadSha: 'h', reviewedHeadSha: 'h',
      requiredChecks: [{ name: 'ci-status', state: 'SUCCESS', bucket: 'pass' }],
    })
    expect(r.ready).toBe(true)
  })

  it('refuses when fleet/review itself is not passing', () => {
    const r = evaluateMergeReadiness({
      currentHeadSha: 'h', reviewedHeadSha: 'h',
      requiredChecks: [{ name: REVIEW_JOB, state: 'FAILURE', bucket: 'fail' }],
    })
    expect(r.ready).toBe(false)
    expect(!r.ready && r.reason).toMatch(new RegExp(REVIEW_JOB))
  })

  // The scenario the spec calls out by name: some OTHER required check is red.
  it('refuses when another required check is red, even though fleet/review passed', () => {
    const r = evaluateMergeReadiness({
      currentHeadSha: 'h', reviewedHeadSha: 'h',
      requiredChecks: [
        { name: REVIEW_JOB, state: 'SUCCESS', bucket: 'pass' },
        { name: 'fleet/verify', state: 'FAILURE', bucket: 'fail' },
      ],
    })
    expect(r.ready).toBe(false)
    expect(!r.ready && r.reason).toContain('fleet/verify=fail')
  })

  it('refuses on a pending required check rather than merging early', () => {
    const r = evaluateMergeReadiness({
      currentHeadSha: 'h', reviewedHeadSha: 'h',
      requiredChecks: [
        { name: REVIEW_JOB, state: 'SUCCESS', bucket: 'pass' },
        { name: 'CodeQL', state: 'PENDING', bucket: 'pending' },
      ],
    })
    expect(r.ready).toBe(false)
    expect(!r.ready && r.reason).toContain('CodeQL=pending')
  })
})

describe('describeOutcome', () => {
  it('renders one line per outcome kind, naming the PR', () => {
    expect(describeOutcome({ kind: 'already-merged', pr: '9' })).toContain('9')
    expect(describeOutcome({ kind: 'merged', pr: '9', headSha: 'abc' })).toContain('abc')
    expect(describeOutcome({ kind: 'not-mergeable', pr: '9', reason: 'because' })).toContain('because')
  })
})

// ---------------------------------------------------------------------------
// runReviewAndMerge — the orchestration, entirely over mocked deps.
// ---------------------------------------------------------------------------

type PrState = 'OPEN' | 'MERGED' | 'CLOSED'
const prStateMock = (s: PrState) => vi.fn(async (): Promise<PrState> => s)

function baseDeps(over: Partial<ReviewAndMergeDeps> = {}): ReviewAndMergeDeps {
  const snapshot = { dir: '/tmp/export', cleanup: vi.fn(async () => {}) }
  return {
    prState: prStateMock('OPEN'),
    readPr: vi.fn(async () => facts()),
    prDiff: vi.fn(async () => 'diff --git a/x b/x'),
    fetchReviewCheckRuns: vi.fn(async () => undefined),
    exportHead: vi.fn(async () => snapshot),
    invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'PASS', text: 'VERDICT: PASS' })),
    recorderReady: vi.fn(async () => ({ ok: true as const })),
    postCheckRun: vi.fn(async () => {}),
    refreshCarrier: vi.fn(async () => 'no carrier re-run needed: test'),
    currentHeadSha: vi.fn(async () => 'head111'),
    requiredChecks: vi.fn(async () => requiredChecks()),
    readPrReviews: vi.fn(async () => []),
    approveAsGate: vi.fn(async () => {}),
    requestChangesAsGate: vi.fn(async () => {}),
    reviewCoverage: vi.fn(async () => ({ covered: true as const, via: 'test PASS' })),
    reviewSet: vi.fn(async () => ({ ok: true as const, profiles: [], fromLabels: [], askedFor: [], reasons: [] })),
    resolveProfile: vi.fn(async (name: string) => ({
      ok: true as const, profile: { agent: name, instructions: `you are ${name}` },
    })),
    invokeProfileReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'PASS', text: 'VERDICT: PASS' })),
    merge: vi.fn(async () => {}),
    clearForQueue: vi.fn(async () => {}),
    unclearForQueue: vi.fn(async () => {}),
    nestedIn: vi.fn(() => undefined),
    acquireInFlight: vi.fn(() => ({ ok: true as const, release: vi.fn() })),
    recordAttempt: vi.fn(() => ({ ok: true as const, attempt: 1, ceiling: 5 })),
    log: vi.fn(),
    ...over,
  }
}

describe('runReviewAndMerge builds the diff from the fetched objects (#3481)', () => {
  it('asks for the diff only after exportHead, by SHA — never by PR number', async () => {
    const order: string[] = []
    const cleanup = vi.fn(async () => { order.push('cleanup') })
    const deps = baseDeps({
      exportHead: vi.fn(async () => { order.push('export'); return { dir: '/tmp/x', cleanup } }),
      prDiff: vi.fn(async () => { order.push('diff'); return 'diff --git a/x b/x' }),
    })
    await runReviewAndMerge('9', deps)
    expect(order.slice(0, 2)).toEqual(['export', 'diff'])
    expect(deps.prDiff).toHaveBeenCalledWith('head111', 'base000')
  })

  it('still cleans the export up, and posts nothing, when building the diff fails', async () => {
    const cleanup = vi.fn(async () => {})
    const deps = baseDeps({
      exportHead: vi.fn(async () => ({ dir: '/tmp/x', cleanup })),
      prDiff: vi.fn(async () => { throw new Error('no merge base') }),
    })
    await expect(runReviewAndMerge('9', deps)).rejects.toThrow('no merge base')
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(deps.postCheckRun).not.toHaveBeenCalled()
  })
})

describe('runReviewAndMerge', () => {
  it('already-merged: an already-MERGED PR is left alone, with no review and no merge attempt', async () => {
    const deps = baseDeps({ prState: prStateMock('MERGED') })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome).toEqual({ kind: 'already-merged', pr: '9' })
    expect(deps.readPr).not.toHaveBeenCalled()
    expect(deps.invokeReviewer).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('refuses a closed (never merged) PR without touching anything else', async () => {
    const deps = baseDeps({ prState: prStateMock('CLOSED') })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('refuses when the PR itself cannot be read', async () => {
    const deps = baseDeps({ readPr: vi.fn(async () => undefined) })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.invokeReviewer).not.toHaveBeenCalled()
  })

  it('freshness hit: a prior successful check-run for this exact head skips the engine entirely', async () => {
    const deps = baseDeps({
      fetchReviewCheckRuns: vi.fn(async () => [recordedPass()]),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome).toEqual({ kind: 'merged', pr: '9', headSha: 'head111' })
    expect(deps.invokeReviewer).not.toHaveBeenCalled()
    expect(deps.postCheckRun).not.toHaveBeenCalled()
    expect(deps.exportHead).not.toHaveBeenCalled()
    expect(deps.merge).toHaveBeenCalledWith('9')
  })

  it('freshness miss: no cached success invokes the engine and posts the check-run', async () => {
    const deps = baseDeps({ fetchReviewCheckRuns: vi.fn(async () => undefined) })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
    // #1637 — the posted summary is `composeReviewSet`'s (ci.ts), the same
    // shape the CI gate writes for the same check name: the roll-call/
    // headline line, then the reviewer's own text in full.
    expect(deps.postCheckRun).toHaveBeenCalledWith('head111', 'PASS', 'VERDICT: PASS\n\nVERDICT: PASS', expect.stringContaining('fleet-review:v1;set='), {
      producer: 'review', reviewers: [{ reviewer: 'general', verdict: 'PASS', sessions: [] }],
    })
    expect(outcome).toEqual({ kind: 'merged', pr: '9', headSha: 'head111' })
  })

  // #3868: the gate is the code-owner approval predicate. The bot's
  // changes-requested review is informational and blocks nothing on GitHub,
  // so it does not block this merge; a human objection does.
  it('the bot\'s informational changes-requested review does NOT block the merge (#3868)', async () => {
    const deps = baseDeps({
      readPrReviews: vi.fn(async () => [{ login: 'github-actions[bot]', state: 'CHANGES_REQUESTED' }]),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome).toEqual({ kind: 'merged', pr: '9', headSha: 'head111' })
  })

  it('an outstanding HUMAN changes-requested review blocks the approval (#3868)', async () => {
    const deps = baseDeps({
      readPrReviews: vi.fn(async () => [{ login: 'a-person', state: 'CHANGES_REQUESTED' }]),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('an unreadable review list blocks the merge — never "none outstanding" (#3868)', async () => {
    const deps = baseDeps({ readPrReviews: vi.fn(async () => undefined) })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('a dismissed fleet review no longer blocks — a PASS on the new head dismissed it (#3861)', async () => {
    const deps = baseDeps({
      readPrReviews: vi.fn(async () => [{ login: 'github-actions[bot]', state: 'DISMISSED' }]),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome).toEqual({ kind: 'merged', pr: '9', headSha: 'head111' })
  })

  it('with a code-owner credential wired, a PASS approves as rhonda before merging (#3868)', async () => {
    const approveAsGate = vi.fn(async (_pr: string, _headSha: string, _body: string) => {})
    const deps = baseDeps({ approveAsGate, readPr: vi.fn(async () => facts({ authorLogin: 'llamenos-auto' })) })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome).toEqual({ kind: 'merged', pr: '9', headSha: 'head111' })
    expect(approveAsGate).toHaveBeenCalledTimes(1)
    expect(approveAsGate.mock.calls[0]?.[1]).toBe('head111')
  })

  it('a FAIL does not stack a second request-changes when the gate\'s own already stands on this head (#3868 F8)', async () => {
    const requestChangesAsGate = vi.fn(async (_pr: string, _headSha: string, _body: string) => {})
    const deps = baseDeps({
      requestChangesAsGate,
      readPrReviews: vi.fn(async () => [{
        login: 'rhonda-rodododo', state: 'CHANGES_REQUESTED', commitId: 'head111', body: 'fleet/review gate: the review of this head found blocking defects',
      }]),
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'F1 issue (blocking): x' })),
    })
    await runReviewAndMerge('9', deps, { merge: true })
    expect(requestChangesAsGate).not.toHaveBeenCalled()
  })

  it('a FAIL never layers the gate\'s request-changes over the operator\'s standing manual objection (#3868 F1)', async () => {
    const requestChangesAsGate = vi.fn(async (_pr: string, _headSha: string, _body: string) => {})
    const deps = baseDeps({
      requestChangesAsGate,
      readPrReviews: vi.fn(async () => [{
        login: 'rhonda-rodododo', state: 'CHANGES_REQUESTED', commitId: 'head111', body: 'I object to this design',
      }]),
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'F1 issue (blocking): x' })),
    })
    await runReviewAndMerge('9', deps, { merge: true })
    expect(requestChangesAsGate).not.toHaveBeenCalled()
  })

  it('a FAIL still posts when the review list cannot be read — a CR only adds a block (#3868 F1)', async () => {
    const requestChangesAsGate = vi.fn(async (_pr: string, _headSha: string, _body: string) => {})
    const deps = baseDeps({
      requestChangesAsGate,
      readPrReviews: vi.fn(async () => undefined),
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'F1 issue (blocking): x' })),
    })
    await runReviewAndMerge('9', deps, { merge: true })
    expect(requestChangesAsGate).toHaveBeenCalledTimes(1)
  })

  it('operator CR, then the gate\'s FAIL CR, then a PASS on a new head: the gate does not approve over the operator (#3868 F1)', async () => {
    const approveAsGate = vi.fn(async (_pr: string, _headSha: string, _body: string) => {})
    const deps = baseDeps({
      approveAsGate,
      readPr: vi.fn(async () => facts({ authorLogin: 'llamenos-auto' })),
      readPrReviews: vi.fn(async () => [
        { login: 'rhonda-rodododo', state: 'CHANGES_REQUESTED', commitId: 'old', body: 'I object to this design', submittedAt: '2026-12-20T10:00:00Z' },
        { login: 'rhonda-rodododo', state: 'CHANGES_REQUESTED', commitId: 'old', body: 'fleet/review gate: the review of this head found blocking defects', submittedAt: '2026-12-20T11:00:00Z' },
      ]),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(approveAsGate).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('approves only on the coverage reviewCoverageFor reads back — a recorded FAIL for the tree forbids it (#3868 F3)', async () => {
    const approveAsGate = vi.fn(async (_pr: string, _headSha: string, _body: string) => {})
    const reviewCoverage = vi.fn(async () => ({ covered: false as const, reason: 'a FAIL is recorded for this exact tree and claim' }))
    const deps = baseDeps({ approveAsGate, reviewCoverage, readPr: vi.fn(async () => facts({ authorLogin: 'llamenos-auto' })) })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(outcome.kind === 'not-mergeable' && outcome.reason).toMatch(/a FAIL is recorded/)
    expect(reviewCoverage).toHaveBeenCalledWith('9', expect.objectContaining({ headSha: 'head111' }))
    expect(approveAsGate).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('a FAIL requests changes as the code owner carrying the findings (#3868)', async () => {
    const requestChangesAsGate = vi.fn(async (_pr: string, _headSha: string, _body: string) => {})
    const deps = baseDeps({
      requestChangesAsGate,
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'VERDICT: FAIL — F1 issue (blocking): x' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(requestChangesAsGate).toHaveBeenCalledTimes(1)
    expect(String(requestChangesAsGate.mock.calls[0]?.[2])).toContain('F1 issue (blocking)')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  // --fresh (#2726/#2725): the head's existing green is exactly what is in
  // doubt, so it is never reused. Merging stays the separate #2742 opt-in, so
  // a fresh run without `merge` records and stops.
  it('--fresh --merge reviews afresh past an existing green and then merges on the fresh verdict', async () => {
    const deps = baseDeps({
      fetchReviewCheckRuns: vi.fn(async () => [recordedPass()]),
    })
    const outcome = await runReviewAndMerge('9', deps, { fresh: true, merge: true })
    expect(deps.fetchReviewCheckRuns).not.toHaveBeenCalled()
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({ kind: 'merged', pr: '9', headSha: 'head111' })
  })

  it('--fresh reviews afresh past an existing green, posts, and (view-only by default) never merges', async () => {
    const deps = baseDeps({
      fetchReviewCheckRuns: vi.fn(async () => [recordedPass()]),
    })
    const outcome = await runReviewAndMerge('9', deps, { fresh: true })
    expect(deps.fetchReviewCheckRuns).not.toHaveBeenCalled()
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
    expect(deps.postCheckRun).toHaveBeenCalledWith('head111', 'PASS', 'VERDICT: PASS\n\nVERDICT: PASS', expect.stringContaining('fleet-review:v1;set='), expect.objectContaining({ producer: 'review' }))
    expect(outcome).toEqual({ kind: 'view-only', pr: '9', headSha: 'head111', reused: false })
    expect(deps.requiredChecks).not.toHaveBeenCalled()
    expect(deps.clearForQueue).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('--fresh records a FAIL as a failing check and merges nothing', async () => {
    const deps = baseDeps({
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'VERDICT: FAIL — x' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { fresh: true })
    expect(outcome).toMatchObject({ kind: 'not-mergeable', pr: '9' })
    expect(deps.postCheckRun).toHaveBeenCalledWith('head111', 'FAIL', expect.any(String), expect.stringContaining('fleet-review:v1;set='), expect.objectContaining({ producer: 'review' }))
    expect(deps.merge).not.toHaveBeenCalled()
  })

  // #2884 — a PASS recorded as the App's check run is invisible to the head's
  // Actions carrier until that carrier runs again, and the required context is
  // the worst of the two. So a recorded PASS re-runs the carrier — freshly
  // posted or already there — and nothing else does.
  it('#2884: a freshly posted PASS re-runs the head\'s carrier, after posting', async () => {
    const order: string[] = []
    const deps = baseDeps({
      postCheckRun: vi.fn(async () => { order.push('post') }),
      refreshCarrier: vi.fn(async () => { order.push('refresh'); return 're-ran the carrier' }),
    })
    await runReviewAndMerge('9', deps, {})
    expect(deps.refreshCarrier).toHaveBeenCalledExactlyOnceWith('head111')
    expect(order).toEqual(['post', 'refresh'])
  })

  it('#2884: a PASS already on the head (reused) still heals a red carrier', async () => {
    const deps = baseDeps({
      fetchReviewCheckRuns: vi.fn(async () => [recordedPass()]),
    })
    await runReviewAndMerge('9', deps, {})
    expect(deps.postCheckRun).not.toHaveBeenCalled()
    expect(deps.refreshCarrier).toHaveBeenCalledExactlyOnceWith('head111')
  })

  it('#2884: the App\'s own PASS is reused only when bound to this review set and description', async () => {
    const app = (external_id: string | null) => ({ id: 1, name: REVIEW_RECORDED_JOB, status: 'completed', conclusion: 'success', app: { slug: 'llamenos-fleet-review' }, external_id })
    const bound = reviewBinding(reviewSetTag([]), claimDigest(facts().claim))
    // Bound: reused, no new review, no new post.
    const reused = baseDeps({ fetchReviewCheckRuns: vi.fn(async () => [app(bound)]) })
    await runReviewAndMerge('9', reused, {})
    expect(reused.invokeReviewer).not.toHaveBeenCalled()
    // Unbound (posted before bindings existed) or bound to something else: the gate
    // would refuse it, so reusing it would leave the carrier red — review again and post a bound one.
    for (const external_id of [null, '', 'fleet-review:v1;set=general;claim=00']) {
      const deps = baseDeps({ fetchReviewCheckRuns: vi.fn(async () => [app(external_id)]) })
      await runReviewAndMerge('9', deps, {})
      expect(deps.invokeReviewer, String(external_id)).toHaveBeenCalledTimes(1)
      expect(deps.postCheckRun).toHaveBeenCalledWith('head111', 'PASS', expect.any(String), bound, expect.objectContaining({ producer: 'review' }))
    }
  })

  it('#2816: a PASS the App posted under the REQUIRED name is not a recorded verdict — it was a second carrier, and the gate never reads it', async () => {
    const bound = reviewBinding(reviewSetTag([]), claimDigest(facts().claim))
    const legacy = { id: 1, name: REVIEW_JOB, status: 'completed', conclusion: 'success', app: { slug: 'llamenos-fleet-review' }, external_id: bound }
    const deps = baseDeps({ fetchReviewCheckRuns: vi.fn(async () => [legacy]) })
    await runReviewAndMerge('9', deps, {})
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
  })

  it('#2884: a FAIL or an unreadable review never re-runs the carrier', async () => {
    for (const verdict of ['FAIL', 'UNREADABLE'] as const) {
      const deps = baseDeps({
        invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict, text: 'x' })),
      })
      await runReviewAndMerge('9', deps, {})
      expect(deps.refreshCarrier, verdict).not.toHaveBeenCalled()
    }
  })

  it('#2884: a verdict that could not be recorded re-runs nothing', async () => {
    const deps = baseDeps({ postCheckRun: vi.fn(async () => { throw new Error('app down') }) })
    const outcome = await runReviewAndMerge('9', deps, {})
    expect(outcome.kind).toBe('review-unrecorded')
    expect(deps.refreshCarrier).not.toHaveBeenCalled()
  })

  it('a prior FAIL for this head is never reused as fresh — it is reviewed again', async () => {
    const deps = baseDeps({
      fetchReviewCheckRuns: vi.fn(async () => [{ id: 1, status: 'completed', conclusion: 'failure' }]),
    })
    await runReviewAndMerge('9', deps, { merge: true })
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
  })

  it('UNREADABLE: posts a failing check-run and refuses to merge', async () => {
    const deps = baseDeps({
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'UNREADABLE', text: '(no output)' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(deps.postCheckRun).toHaveBeenCalledWith('head111', 'UNREADABLE', 'review unavailable: (no output)\n\n(no output)', expect.stringContaining('fleet-review:v1;set='), expect.objectContaining({ producer: 'review' }))
    expect(outcome.kind).toBe('not-mergeable')
    expect(outcome.kind === 'not-mergeable' && outcome.reason).toContain('UNREADABLE')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('FAIL: posts a failing check-run and refuses to merge', async () => {
    const deps = baseDeps({
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'VERDICT: FAIL — leaks a key' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  // #1637 — a thrown reviewer is now that reviewer's OWN UNREADABLE
  // (`Promise.allSettled` + `composeReviewSet`), exactly as in the CI gate,
  // rather than an exception escaping the command with nothing posted. The
  // export is still cleaned up either way, and nothing merges.
  it('always cleans up the export snapshot, even when the reviewer throws', async () => {
    const cleanup = vi.fn(async () => {})
    const deps = baseDeps({
      exportHead: vi.fn(async () => ({ dir: '/tmp/export', cleanup })),
      invokeReviewer: vi.fn(async () => { throw new Error('engine exploded') }),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(vi.mocked(deps.postCheckRun).mock.calls[0]?.[1]).toBe('UNREADABLE')
    expect(vi.mocked(deps.postCheckRun).mock.calls[0]?.[2]).toContain('engine exploded')
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('a reviewer that throws AND a cleanup that throws still never merges', async () => {
    const deps = baseDeps({
      exportHead: vi.fn(async () => ({ dir: '/tmp/export', cleanup: async () => { throw new Error('rm failed') } })),
      invokeReviewer: vi.fn(async () => { throw new Error('engine exploded') }),
    })
    await expect(runReviewAndMerge('9', deps, { merge: true })).rejects.toThrow('rm failed')
    expect(deps.postCheckRun).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('head-moved: refuses to merge when the head advanced after the review', async () => {
    const deps = baseDeps({ currentHeadSha: vi.fn(async () => 'head999') })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(outcome.kind === 'not-mergeable' && outcome.reason).toMatch(/head moved/)
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('other-required-check-red: refuses to merge even though fleet/review itself passed', async () => {
    const deps = baseDeps({
      requiredChecks: vi.fn(async (): Promise<RequiredCheck[]> => [
        { name: REVIEW_JOB, state: 'SUCCESS', bucket: 'pass' },
        { name: 'fleet/verify', state: 'FAILURE', bucket: 'fail' },
      ]),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(outcome.kind === 'not-mergeable' && outcome.reason).toContain('fleet/verify')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  // #1637's live run against #1546 broke this stop: `llamenos-auto` is a
  // real GitHub USER account (`is_bot: false`), so the `is_bot`-only guard
  // never fired for ANY PR the fleet opens — and the fleet opens no
  // App-authored PRs at all, so the guard covered nothing it was written
  // for. `merge` was reached on a bot-authored PR.
  it('a PR the fleet opened as llamenos-auto is approved as the code owner through the predicate before it merges, even though is_bot is false', async () => {
    const deps = baseDeps({
      readPr: vi.fn(async () => facts({ authorLogin: 'llamenos-auto', authorIsBot: false })),
    })
    const outcome = await runReviewAndMerge('1546', deps, { merge: true })
    expect(outcome.kind).toBe('merged')
    expect(deps.approveAsGate).toHaveBeenCalledTimes(1)
  })

  it('a fleet PR whose approval cannot be posted is never merged', async () => {
    const deps = baseDeps({
      readPr: vi.fn(async () => facts({ authorLogin: 'llamenos-auto', authorIsBot: false })),
      approveAsGate: vi.fn(async () => { throw new Error('no stored credential') }),
    })
    const outcome = await runReviewAndMerge('1546', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('and a human-authored PR still merges — with no gate approval (CODEOWNERS forbids self-approval)', async () => {
    const deps = baseDeps({ readPr: vi.fn(async () => facts({ authorLogin: 'rhonda-rodododo', authorIsBot: false })) })
    expect((await runReviewAndMerge('9', deps, { merge: true })).kind).toBe('merged')
    expect(deps.merge).toHaveBeenCalledTimes(1)
    expect(deps.approveAsGate).not.toHaveBeenCalled()
  })

  it('bot-authored PR: approved as the code owner only through the predicate — an outstanding human objection refuses it', async () => {
    const deps = baseDeps({
      readPr: vi.fn(async () => facts({ authorIsBot: true, authorLogin: 'llamenos-bot' })),
      readPrReviews: vi.fn(async () => [{ login: 'a-person', state: 'CHANGES_REQUESTED' }]),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.approveAsGate).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('idempotent: a second run against an unchanged, already-merged head performs no second review or merge', async () => {
    const deps = baseDeps()
    const first = await runReviewAndMerge('9', deps, { merge: true })
    expect(first.kind).toBe('merged')
    expect(deps.merge).toHaveBeenCalledTimes(1)

    // The second invocation observes the PR as MERGED (as `gh` would report
    // after the first call's real merge) — never a second review, never a
    // second merge attempt.
    const deps2 = baseDeps({ prState: prStateMock('MERGED') })
    const second = await runReviewAndMerge('9', deps2, { merge: true })
    expect(second).toEqual({ kind: 'already-merged', pr: '9' })
    expect(deps2.invokeReviewer).not.toHaveBeenCalled()
    expect(deps2.merge).not.toHaveBeenCalled()
  })

  // #1637 — the engine is kimi, and the claude arm's tier survives the swap.
  it('reviews on kimi by default — never claude-with-an-opus-override as its engine', () => {
    const saved = process.env['FLEET_REVIEW_PRIMARY']
    delete process.env['FLEET_REVIEW_PRIMARY']
    try {
      expect(reviewAndMergeEngine()).toBe('kimi')
    } finally {
      if (saved === undefined) delete process.env['FLEET_REVIEW_PRIMARY']
      else process.env['FLEET_REVIEW_PRIMARY'] = saved
    }
  })

  it('keeps FLEET_REVIEW_PRIMARY as the dial — the mitigation for a kimi-authored lane', () => {
    // The ONLY case where the reviewer and the author can share a vendor is
    // a lane configured `engine: opencode` with a kimi model. Hard-pinning
    // kimi here would remove the one operational mitigation for it, so the
    // engine stays a resolved value and not a constant.
    const saved = process.env['FLEET_REVIEW_PRIMARY']
    process.env['FLEET_REVIEW_PRIMARY'] = 'claude'
    try {
      expect(reviewAndMergeEngine()).toBe('claude')
    } finally {
      if (saved === undefined) delete process.env['FLEET_REVIEW_PRIMARY']
      else process.env['FLEET_REVIEW_PRIMARY'] = saved
    }
  })

  it('the claude arm still reviews at a tier different from the authoring lanes\' default', () => {
    // cli.ts's DEFAULT_MODEL for a dispatched worker is 'sonnet'. Whichever
    // arm runs claude here — the fallback after a kimi cannot-run failure,
    // or FLEET_REVIEW_PRIMARY=claude — must never silently converge on
    // reviewing with the same tier that wrote the diff.
    expect(REVIEW_AND_MERGE_FALLBACK_MODEL).not.toBe('sonnet')
  })
})

// ---------------------------------------------------------------------------
// Mutation checks named directly in the spec: a naive implementation would
// pass every test above yet still let either of these through.
// ---------------------------------------------------------------------------

describe('mutation: reusing a FAIL as fresh must fail', () => {
  it('hasSuccessfulReview must not treat a FAIL conclusion as fresh', () => {
    // If this ever regressed to `.some((c) => c.conclusion != null)` or
    // similar, this assertion — not just the orchestration test above —
    // catches it directly against the pure predicate.
    expect(hasSuccessfulReview([recordedPass({ conclusion: 'failure' })], recordedPassBinding())).toBe(false)
  })
})

describe('mutation: the review gate is the approval predicate, not the check presence (#3868)', () => {
  it('evaluateMergeReadiness is ready when fleet/review is absent — the gate moved to the code-owner approval', () => {
    const r = evaluateMergeReadiness({
      currentHeadSha: 'h', reviewedHeadSha: 'h',
      requiredChecks: [{ name: 'ci-status', state: 'SUCCESS', bucket: 'pass' }],
    })
    expect(r.ready).toBe(true)
  })
  it('a PRESENT fleet/review that is not green is still refused (an anomalous carrier)', () => {
    const r = evaluateMergeReadiness({
      currentHeadSha: 'h', reviewedHeadSha: 'h',
      requiredChecks: [{ name: REVIEW_JOB, state: 'FAILURE', bucket: 'fail' }],
    })
    expect(r.ready).toBe(false)
  })
})

// #1158 — there is no separate specialist check left for this command to
// bind: every reviewer a PR needs runs inside the one `fleet/review` job, so
// a profile's FAIL is already the required check's FAIL, and GitHub itself
// refuses the merge. This command reads no labels and no `fleet/review/*`
// context any more.
describe('evaluateMergeReadiness: no second specialist tree (#1158)', () => {
  it('a leftover fleet/review/<agent> context from the retired design is not consulted', () => {
    // It is not in the required list, and nothing else reads it — the only
    // thing that decides is `fleet/review` itself.
    expect(evaluateMergeReadiness({
      currentHeadSha: 'h', reviewedHeadSha: 'h', requiredChecks: requiredChecks(),
    })).toEqual({ ready: true })
  })
})

// #1637 — this command is an INDEPENDENT producer of the required
// `fleet/review` check, and it now runs the WHOLE review set: the general
// non-author review plus every profile `decideReviewSet` names. The refusal
// it used to answer every profile-bearing PR with is not gone — it moved to
// the one honest trigger for it, a reviewer that cannot be RUN — because a
// `fleet/review` narrower than it claims is still the worst thing this file
// could produce.
describe('runReviewAndMerge runs the FULL review set (#1637)', () => {
  const cryptoSet = () => vi.fn(async () => ({
    ok: true as const, profiles: ['crypto-security-reviewer'], fromLabels: [], askedFor: ['crypto-security-reviewer'], reasons: [],
  }))

  it('runs the general review AND the profile, then posts one verdict for the set', async () => {
    const deps = baseDeps({ reviewSet: cryptoSet() })
    const outcome = await runReviewAndMerge('1546', deps, { merge: true })

    expect(deps.invokeReviewer, 'the general non-author review is mandatory in every set').toHaveBeenCalledTimes(1)
    expect(deps.invokeProfileReviewer).toHaveBeenCalledTimes(1)
    expect(vi.mocked(deps.invokeProfileReviewer).mock.calls[0]?.[0].agent).toBe('crypto-security-reviewer')
    // Posted, not refused — this is the escape hatch #1637 exists to open.
    expect(deps.postCheckRun).toHaveBeenCalledTimes(1)
    expect(vi.mocked(deps.postCheckRun).mock.calls[0]?.[1]).toBe('PASS')
    expect(outcome.kind).toBe('merged')
  })

  it('both reviewers read the SAME export, and it is cleaned up once', async () => {
    const cleanup = vi.fn(async () => {})
    const deps = baseDeps({
      reviewSet: cryptoSet(),
      exportHead: vi.fn(async () => ({ dir: '/tmp/export-1546', cleanup })),
    })
    await runReviewAndMerge('1546', deps, { merge: true })
    expect(vi.mocked(deps.invokeReviewer).mock.calls[0]?.[3]).toBe('/tmp/export-1546')
    expect(vi.mocked(deps.invokeProfileReviewer).mock.calls[0]?.[4]).toBe('/tmp/export-1546')
    expect(deps.exportHead).toHaveBeenCalledTimes(1)
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  // ANY FAIL FAILS — the composition rule, which is `composeReviewSet` in
  // ci.ts and not a second copy here.
  it('a profile FAIL fails the whole check even when the general reviewer passed', async () => {
    const deps = baseDeps({
      reviewSet: cryptoSet(),
      invokeProfileReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({
        verdict: 'FAIL', text: 'the hub key is derived from an identity key\nVERDICT: FAIL' })),
    })
    const outcome = await runReviewAndMerge('1546', deps, { merge: true })
    expect(vi.mocked(deps.postCheckRun).mock.calls[0]?.[1]).toBe('FAIL')
    expect(vi.mocked(deps.postCheckRun).mock.calls[0]?.[2], 'the summary must name which reviewer said what')
      .toContain('crypto-security-reviewer: FAIL')
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('a profile that THROWS is its own UNREADABLE, never a discarded verdict or an opaque crash', async () => {
    const deps = baseDeps({
      reviewSet: cryptoSet(),
      invokeProfileReviewer: vi.fn(async (): Promise<SecondOpinionResult> => { throw new Error('kimi exited 1') }),
    })
    const outcome = await runReviewAndMerge('1546', deps, { merge: true })
    // UNREADABLE, not FAIL: "the reviewer could not be run" is a different
    // fact from "the reviewer found a problem", and both fail the check.
    expect(vi.mocked(deps.postCheckRun).mock.calls[0]?.[1]).toBe('UNREADABLE')
    expect(vi.mocked(deps.postCheckRun).mock.calls[0]?.[2]).toContain('crypto-security-reviewer: UNREADABLE')
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('a general-reviewer FAIL still fails even when the profile passed', async () => {
    const deps = baseDeps({
      reviewSet: cryptoSet(),
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'VERDICT: FAIL x' })),
    })
    const outcome = await runReviewAndMerge('1546', deps, { merge: true })
    expect(vi.mocked(deps.postCheckRun).mock.calls[0]?.[1]).toBe('FAIL')
    expect(outcome.kind).toBe('not-mergeable')
  })

  it('still reviews and merges a PR whose set is the general reviewer alone', async () => {
    const deps = baseDeps()
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('merged')
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
    expect(deps.invokeProfileReviewer).not.toHaveBeenCalled()
    expect(deps.resolveProfile, 'nothing to resolve when the set is the general reviewer alone')
      .not.toHaveBeenCalled()
  })
})

// The refusal, preserved as a MECHANISM rather than as the old blanket
// answer. It is what made #1637 findable, and the one property not to lose:
// a required reviewer that cannot RUN must stop the command dead, with
// nothing posted — never a narrower verdict wearing the `fleet/review` name.
describe('runReviewAndMerge still refuses a review set it cannot fully earn (#1637)', () => {
  it('refuses, posts nothing and merges nothing when a required profile cannot be resolved', async () => {
    const deps = baseDeps({
      reviewSet: vi.fn(async () => ({
        ok: true as const, profiles: ['crypto-security-reviewer'], fromLabels: [], askedFor: ['crypto-security-reviewer'], reasons: [],
      })),
      resolveProfile: vi.fn(async () => ({
        ok: false as const,
        reason: 'no agent definition "crypto-security-reviewer.md" in the base checkout\'s .claude/agents',
      })),
    })
    const outcome = await runReviewAndMerge('1546', deps, { merge: true })
    expect(outcome.kind).toBe('review-set-unrunnable')
    expect(outcome.kind === 'review-set-unrunnable' && outcome.reason).toContain('crypto-security-reviewer')
    expect(deps.invokeReviewer, 'nothing is spent on a set that cannot be completed').not.toHaveBeenCalled()
    expect(deps.invokeProfileReviewer).not.toHaveBeenCalled()
    expect(deps.postCheckRun, 'it must not post a fleet/review it did not earn').not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
    expect(describeOutcome(outcome)).toContain('narrower review set')
  })

  it('refuses when a resolution answers with a DIFFERENT agent than the one required', async () => {
    // A length check would pass this; `uncoveredProfiles` compares by name.
    const deps = baseDeps({
      reviewSet: vi.fn(async () => ({
        ok: true as const, profiles: ['crypto-security-reviewer'], fromLabels: [], askedFor: ['crypto-security-reviewer'], reasons: [],
      })),
      resolveProfile: vi.fn(async () => ({
        ok: true as const, profile: { agent: 'docs-reviewer', instructions: 'you are docs-reviewer' },
      })),
    })
    const outcome = await runReviewAndMerge('1546', deps, { merge: true })
    expect(outcome.kind).toBe('review-set-unrunnable')
    expect(deps.postCheckRun).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })

  // #1232's defect, in this command's own advice: GitHub refuses to request
  // a PR's author, so naming `llamenos-auto` on a `llamenos-auto` PR names
  // somebody who cannot be asked.
  it('on a PR llamenos-auto wrote, the fallback advice names the operator', async () => {
    const deps = baseDeps({
      readPr: vi.fn(async () => facts({ authorLogin: 'llamenos-auto', headBranch: 'fleet/desktop/1130' })),
      reviewSet: vi.fn(async () => ({
        ok: true as const, profiles: ['crypto-security-reviewer'], fromLabels: [], askedFor: ['crypto-security-reviewer'], reasons: [],
      })),
      resolveProfile: vi.fn(async () => ({
        ok: true as const, profile: { agent: 'not-the-one-asked-for', instructions: 'x' },
      })),
    })
    const outcome = await runReviewAndMerge('1184', deps, { merge: true })
    expect(outcome.kind === 'review-set-unrunnable' && outcome.reason).toContain('rhonda-rodododo')
    expect(outcome.kind === 'review-set-unrunnable' && outcome.reason).not.toContain('Ask llamenos-auto')
  })

  it('refuses when the review set cannot be worked out at all', async () => {
    const deps = baseDeps({
      reviewSet: vi.fn(async () => ({ ok: false as const, reason: 'the PR\'s labels could not be read' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.postCheckRun).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })
})

describe('authorNeedsHumanApproval', () => {
  it('is true for the fleet\'s own write identity, whose is_bot GitHub reports as false', () => {
    expect(authorNeedsHumanApproval({ authorLogin: 'llamenos-auto', authorIsBot: false })).toBe(true)
  })
  it('is case-insensitive, as GitHub logins are', () => {
    expect(authorNeedsHumanApproval({ authorLogin: 'Llamenos-Auto', authorIsBot: false })).toBe(true)
    expect(authorNeedsHumanApproval({ authorLogin: ' llamenos-auto ', authorIsBot: false })).toBe(true)
  })
  it('still catches a genuine App author — the login list does not replace is_bot', () => {
    expect(authorNeedsHumanApproval({ authorLogin: 'dependabot[bot]', authorIsBot: true })).toBe(true)
  })
  it('is false for a human', () => {
    expect(authorNeedsHumanApproval({ authorLogin: 'rhonda-rodododo', authorIsBot: false })).toBe(false)
  })
  // MUTATION: `is_bot` alone was the whole guard, and it covered nothing the
  // fleet actually opens. Reverting to it must fail here.
  it('MUTATION: an is_bot-only guard is not enough', () => {
    const fleetPr = { authorLogin: 'llamenos-auto', authorIsBot: false }
    expect(fleetPr.authorIsBot, 'the premise of the defect: GitHub says this is not a bot').toBe(false)
    expect(authorNeedsHumanApproval(fleetPr)).toBe(true)
  })
})

describe('uncoveredProfiles', () => {
  it('is empty when every required profile is about to run', () => {
    expect(uncoveredProfiles(['a-reviewer', 'b-reviewer'], [
      { agent: 'a-reviewer', instructions: 'a' }, { agent: 'b-reviewer', instructions: 'b' },
    ])).toEqual([])
  })
  it('names a required profile that no resolved reviewer covers', () => {
    expect(uncoveredProfiles(['a-reviewer', 'b-reviewer'], [{ agent: 'a-reviewer', instructions: 'a' }]))
      .toEqual(['b-reviewer'])
  })
  it('counts are never enough — an extra reviewer does not cover a missing one', () => {
    expect(uncoveredProfiles(['a-reviewer'], [{ agent: 'z-reviewer', instructions: 'z' }])).toEqual(['a-reviewer'])
  })
})

// ---------------------------------------------------------------------------
// #1483 — the verdict is recorded with a GitHub App installation token, or
// it is not recorded at all. The Checks API refuses a PAT outright, so these
// assertions are about WHICH credential reaches WHICH endpoint, and about
// every way this command must refuse rather than lose a verdict.
// ---------------------------------------------------------------------------

const INSTALL_TOKEN = fakeInstallationToken()
const APP_JWT = fakeJwt()
const OPERATOR_PAT = fakeOperatorPat()

interface RecordedPost { requests: AppHttpRequest[]; http: AppHttp }

function recordingCheckHttp(status = 201, body = '{"id":42}'): RecordedPost {
  const requests: AppHttpRequest[] = []
  return {
    requests,
    http: async (req) => {
      requests.push(req)
      return { status, body }
    },
  }
}

const BINDING = 'fleet-review:v1;set=general;claim=0123456789abcdef0123456789abcdef'
const PROVENANCE: VerdictProvenance = { producer: 'review', reviewers: [] }

describe('postReviewCheckRun authenticates as the GitHub App (#1483)', () => {
  it('POSTs the verdict to this repo\'s check-runs endpoint with the INSTALLATION token', async () => {
    const { requests, http } = recordingCheckHttp()
    await postReviewCheckRun('abc123', 'PASS', 'VERDICT: PASS', BINDING, PROVENANCE, {
      mintToken: async () => INSTALL_TOKEN,
      http,
    })

    expect(requests).toHaveLength(1)
    const req = requests[0]
    expect(req?.method).toBe('POST')
    expect(req?.url).toBe(`${GITHUB_API}/repos/${REPO}/check-runs`)

    // The whole point: the installation token, not the App JWT, and not the
    // operator's PAT. `Bearer <jwt>` goes to the token-exchange endpoints
    // (asserted in github-app.test.ts); this call carries `token <ghs_…>`.
    expect(req?.authorization).toBe(`token ${INSTALL_TOKEN}`)
    expect(req?.authorization).not.toContain(APP_JWT)
    expect(req?.authorization).not.toContain(OPERATOR_PAT)
    expect(req?.authorization).not.toMatch(/^Bearer /)
  })

  it('sends the real check-run payload — name, head SHA, conclusion and the reviewer\'s own text', async () => {
    const { requests, http } = recordingCheckHttp()
    await postReviewCheckRun('abc123', 'FAIL', 'VERDICT: FAIL — leaks a key', BINDING, PROVENANCE, {
      mintToken: async () => INSTALL_TOKEN,
      http,
    })
    const body = JSON.parse(requests[0]?.body ?? '{}') as Record<string, unknown>
    // #2816: NOT the required name. The App is a second app, and the ruleset accepts
    // any app, so a `fleet/review` posted here is a second carrier of the required
    // context on the head — the gate's own carrier reads this run and concludes.
    expect(body['name']).toBe(REVIEW_RECORDED_JOB)
    expect(body['name']).not.toBe(REVIEW_JOB)
    expect(RULESET_REQUIRED_CONTEXTS as readonly string[]).not.toContain(body['name'])
    expect(body['head_sha']).toBe('abc123')
    expect(body['status']).toBe('completed')
    expect(body['conclusion']).toBe('failure')
    // #2884 — what the verdict judged besides the commit, for the gate to compare.
    expect(body['external_id']).toBe(BINDING)
    expect((body['output'] as { summary?: string }).summary).toContain('leaks a key')
  })

  it('truncates an over-long summary rather than letting GitHub reject the whole post', async () => {
    const { requests, http } = recordingCheckHttp()
    await postReviewCheckRun('abc123', 'PASS', 'x'.repeat(70_000), BINDING, PROVENANCE, { mintToken: async () => INSTALL_TOKEN, http })
    const summary = (JSON.parse(requests[0]?.body ?? '{}') as { output: { summary: string } }).output.summary
    expect(summary.length).toBeLessThan(70_000)
    expect(summary).toContain('(truncated)')
  })

  it('throws when GitHub refuses the post — never returns as if it had been recorded', async () => {
    const { http } = recordingCheckHttp(403, JSON.stringify({ message: 'You must authenticate via a GitHub App.' }))
    await expect(postReviewCheckRun('abc123', 'PASS', 'VERDICT: PASS', BINDING, PROVENANCE, { mintToken: async () => INSTALL_TOKEN, http }))
      .rejects.toThrow(/HTTP 403/)
  })

  it('throws when no token can be minted, and never reaches the endpoint', async () => {
    const { requests, http } = recordingCheckHttp()
    await expect(postReviewCheckRun('abc123', 'PASS', 'VERDICT: PASS', BINDING, PROVENANCE, {
      mintToken: async () => { throw new VerdictRecorderError('FLEET_REVIEW_APP_ID is not set') },
      http,
    })).rejects.toThrow(/FLEET_REVIEW_APP_ID/)
    expect(requests, 'it must not post a verdict it could not authenticate').toEqual([])
  })

  it('keeps the installation token out of its own error message, even when GitHub echoes it', async () => {
    const { http } = recordingCheckHttp(401, JSON.stringify({ message: `bad credential ${INSTALL_TOKEN}`, token: INSTALL_TOKEN }))
    const e = await postReviewCheckRun('abc123', 'PASS', 'VERDICT: PASS', BINDING, PROVENANCE, { mintToken: async () => INSTALL_TOKEN, http })
      .catch((err: unknown) => err)
    expect(e).toBeInstanceOf(VerdictRecorderError)
    expect((e as Error).message).not.toContain(INSTALL_TOKEN)
    expect((e as Error).message).toContain('HTTP 401')
  })
})

describe('runReviewAndMerge fails CLOSED when a verdict cannot be recorded (#1483)', () => {
  it('refuses BEFORE the reviewer runs when the App credentials are absent', async () => {
    const deps = baseDeps({
      recorderReady: vi.fn(async () => ({ ok: false as const, reason: 'FLEET_REVIEW_APP_ID is not set (see issue #1483)' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })

    expect(outcome.kind).toBe('cannot-record')
    expect(outcome.kind === 'cannot-record' && outcome.reason).toContain('FLEET_REVIEW_APP_ID')
    // Nothing spent, nothing posted, nothing merged.
    expect(deps.invokeReviewer, 'an opus review must not be spent on a verdict that cannot be recorded').not.toHaveBeenCalled()
    expect(deps.exportHead).not.toHaveBeenCalled()
    expect(deps.postCheckRun).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('says plainly that nothing was posted, and names the issue, in the operator-facing line', () => {
    const line = describeOutcome({ kind: 'cannot-record', pr: '9', reason: 'the key is missing at /x/review-app.pem' })
    expect(line).toContain('NOT reviewed')
    expect(line).toContain('Nothing was posted')
    expect(line).toContain('#1483')
    expect(line, 'a refusal must never read as a success').not.toMatch(/\bposted fleet\/review\b/)
  })

  it('reports a LOST verdict when the review ran but the post failed, and never merges', async () => {
    const deps = baseDeps({
      postCheckRun: vi.fn(async () => { throw new VerdictRecorderError('HTTP 401 — A JSON web token could not be decoded') }),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })

    expect(outcome.kind).toBe('review-unrecorded')
    expect(outcome.kind === 'review-unrecorded' && outcome.verdict).toBe('PASS')
    expect(outcome.kind === 'review-unrecorded' && outcome.headSha).toBe('head111')
    expect(outcome.kind === 'review-unrecorded' && outcome.reason).toContain('HTTP 401')
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
    expect(deps.merge, 'a verdict that was never recorded cannot gate a merge').not.toHaveBeenCalled()
  })

  // The precise shape the brief forbids: a "posted the verdict" line when
  // nothing was posted.
  it('never logs "posted" when the post failed', async () => {
    const deps = baseDeps({
      postCheckRun: vi.fn(async () => { throw new VerdictRecorderError('HTTP 403') }),
    })
    await runReviewAndMerge('9', deps, { merge: true })
    const logged = (deps.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).join('\n')
    expect(logged).not.toContain('posted')
  })

  it('renders the lost verdict as a loss, not a pass', () => {
    const line = describeOutcome({
      kind: 'review-unrecorded', pr: '9', headSha: 'head111', verdict: 'PASS', reason: 'HTTP 403',
    })
    expect(line).toContain('LOST')
    expect(line).toContain('nothing was posted')
    expect(line).toContain('#1483')
  })

  it('the freshness-hit path needs no App credentials at all — it posts nothing', async () => {
    const deps = baseDeps({
      fetchReviewCheckRuns: vi.fn(async () => [recordedPass()]),
      recorderReady: vi.fn(async () => ({ ok: false as const, reason: 'FLEET_REVIEW_APP_ID is not set' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome).toEqual({ kind: 'merged', pr: '9', headSha: 'head111' })
    expect(deps.recorderReady).not.toHaveBeenCalled()
    expect(deps.postCheckRun).not.toHaveBeenCalled()
  })

  // #1637 — a specialist-needing PR now REACHES the recorder, because the
  // command runs that specialist. What must still never reach it is a set
  // the command cannot complete.
  it('a specialist-needing PR consults the recorder and posts, because it runs the specialist', async () => {
    const deps = baseDeps({
      reviewSet: vi.fn(async () => ({
        ok: true as const, profiles: ['crypto-security-reviewer'], fromLabels: [], askedFor: ['crypto-security-reviewer'], reasons: [],
      })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('merged')
    expect(deps.recorderReady).toHaveBeenCalledTimes(1)
    expect(deps.postCheckRun).toHaveBeenCalledTimes(1)
  })

  it('refuses an UNRUNNABLE review set without even consulting the recorder', async () => {
    const deps = baseDeps({
      reviewSet: vi.fn(async () => ({
        ok: true as const, profiles: ['crypto-security-reviewer'], fromLabels: [], askedFor: ['crypto-security-reviewer'], reasons: [],
      })),
      resolveProfile: vi.fn(async () => ({ ok: false as const, reason: 'no agent definition' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('review-set-unrunnable')
    expect(deps.recorderReady).not.toHaveBeenCalled()
    expect(deps.postCheckRun).not.toHaveBeenCalled()
  })
})

// #1894 — the merge-queue guard in fleet-verify.yml ejects a fleet-dispatched
// PR's queue entry unless the supervisor signalled the landing. This command
// merges WITHOUT arming auto-merge, so the `queue-cleared` label it applies
// first is what keeps its own merge from reading to the guard as a worker's
// forbidden enqueue.
describe('runReviewAndMerge — queue clearance (#1894)', () => {
  it('applies the clearance label before merging a fleet-branch PR, and never removes it on success', async () => {
    const deps = baseDeps()
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('merged')
    expect(deps.clearForQueue).toHaveBeenCalledWith('9')
    expect(deps.unclearForQueue).not.toHaveBeenCalled()
    // Order matters: the label must exist BEFORE the merge enqueues, or the
    // guard can judge the entry first.
    const clearOrder = (deps.clearForQueue as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    const mergeOrder = (deps.merge as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    expect(clearOrder).toBeLessThan(mergeOrder)
  })

  it('does not label a PR whose branch is not fleet-dispatched — the guard does not gate it', async () => {
    const deps = baseDeps({ readPr: vi.fn(async () => facts({ headBranch: 'some-human-branch' })) })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('merged')
    expect(deps.clearForQueue).not.toHaveBeenCalled()
    expect(deps.merge).toHaveBeenCalledWith('9')
  })

  it('refuses to merge a fleet PR it cannot label — the guard would eject the entry as unsignalled', async () => {
    const deps = baseDeps({
      clearForQueue: vi.fn(async () => { throw new Error('label does not exist') }),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome.kind).toBe('not-mergeable')
    expect(outcome.kind === 'not-mergeable' && outcome.reason).toContain('queue-cleared')
    expect(outcome.kind === 'not-mergeable' && outcome.reason).toContain('label does not exist')
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('hands the clearance back when the merge itself fails — the label never outlives the act it cleared', async () => {
    const mergeError = new Error('queue declined the entry')
    const deps = baseDeps({
      merge: vi.fn(async () => { throw mergeError }),
    })
    await expect(runReviewAndMerge('9', deps, { merge: true })).rejects.toBe(mergeError)
    expect(deps.clearForQueue).toHaveBeenCalledWith('9')
    expect(deps.unclearForQueue).toHaveBeenCalledWith('9')
  })

  it('a failed clearance removal on a failed merge is logged, never thrown over the real error', async () => {
    const mergeError = new Error('queue declined the entry')
    const deps = baseDeps({
      merge: vi.fn(async () => { throw mergeError }),
      unclearForQueue: vi.fn(async () => { throw new Error('api hiccup') }),
    })
    await expect(runReviewAndMerge('9', deps, { merge: true })).rejects.toBe(mergeError)
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('queue-cleared'))
  })
})

// ---------------------------------------------------------------------------
// #2742 — view-only by default, and the three runaway guards.
// ---------------------------------------------------------------------------

/** Every dep that does something to GitHub, a model or the merge queue. A
 *  refusal by a guard must leave ALL of them untouched. */
const SIDE_EFFECTS = [
  'prState', 'readPr', 'prDiff', 'fetchReviewCheckRuns', 'exportHead', 'invokeReviewer',
  'invokeProfileReviewer', 'postCheckRun', 'currentHeadSha', 'requiredChecks', 'clearForQueue', 'merge',
] as const

function expectNothingTouched(deps: ReviewAndMergeDeps): void {
  for (const k of SIDE_EFFECTS) {
    expect(deps[k] as ReturnType<typeof vi.fn>, `${k} was called by a refused run`).not.toHaveBeenCalled()
  }
}

describe('runReviewAndMerge is VIEW-ONLY by default (#2742)', () => {
  // Everything a merge needs is green and mergeable here: the ONLY thing
  // between this PR and a merge is the opt-in.
  it.each([
    ['no options', undefined],
    ['an empty options object', {}],
    ['merge: false', { merge: false }],
    ['merge: undefined', { merge: undefined }],
  ])('%s: reviews and records the verdict, then stops without merging', async (_label, opts) => {
    const deps = baseDeps({ readPr: vi.fn(async () => facts({ authorLogin: 'a-human', headBranch: 'feat/x' })) })
    const outcome = await runReviewAndMerge('9', deps, opts)
    expect(outcome).toEqual({ kind: 'view-only', pr: '9', headSha: 'head111', reused: false })
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
    expect(deps.postCheckRun).toHaveBeenCalledWith('head111', 'PASS', expect.any(String), expect.stringContaining('fleet-review:v1;set='), expect.objectContaining({ producer: 'review' }))
    // Not merely "merge was not called": nothing on the road to a merge ran.
    expect(deps.merge).not.toHaveBeenCalled()
    expect(deps.clearForQueue).not.toHaveBeenCalled()
    expect(deps.requiredChecks).not.toHaveBeenCalled()
  })

  it('says plainly that it did not merge, and how to ask for one — never silence', async () => {
    const text = describeOutcome(await runReviewAndMerge('9', baseDeps()))
    expect(text).toContain('NOT merged')
    expect(text).toContain('view-only')
    expect(text).toContain('--merge')
  })

  it('a reused passing review is also view-only, and says it was reused', async () => {
    const deps = baseDeps({ fetchReviewCheckRuns: vi.fn(async () => [recordedPass()]) })
    const outcome = await runReviewAndMerge('9', deps)
    expect(outcome).toMatchObject({ kind: 'view-only', reused: true })
    expect(deps.invokeReviewer).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
    expect(describeOutcome(outcome)).toContain('reused')
  })

  it('a FAIL verdict is still recorded and still not a merge', async () => {
    const deps = baseDeps({ invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'VERDICT: FAIL' })) })
    const outcome = await runReviewAndMerge('9', deps)
    expect(outcome.kind).toBe('not-mergeable')
    expect(deps.postCheckRun).toHaveBeenCalledWith('head111', 'FAIL', expect.any(String), expect.stringContaining('fleet-review:v1;set='), expect.objectContaining({ producer: 'review' }))
    expect(deps.merge).not.toHaveBeenCalled()
  })

  it('merge: true is the one thing that changes the result on the identical PR', async () => {
    const mk = () => baseDeps({ readPr: vi.fn(async () => facts({ authorLogin: 'a-human', headBranch: 'feat/x' })) })
    const viewOnly = mk()
    const merging = mk()
    expect((await runReviewAndMerge('9', viewOnly)).kind).toBe('view-only')
    expect((await runReviewAndMerge('9', merging, { merge: true })).kind).toBe('merged')
    expect(viewOnly.merge).not.toHaveBeenCalled()
    expect(merging.merge).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a truthy string', { merge: 'yes' as unknown as boolean }],
    ['1', { merge: 1 as unknown as boolean }],
  ])('only a real boolean true merges — %s does not', async (_label, opts) => {
    const deps = baseDeps({ readPr: vi.fn(async () => facts({ authorLogin: 'a-human', headBranch: 'feat/x' })) })
    expect((await runReviewAndMerge('9', deps, opts)).kind).toBe('view-only')
    expect(deps.merge).not.toHaveBeenCalled()
  })
})

describe('runReviewAndMerge refuses to run from inside a verification (#2742)', () => {
  const nested = () => baseDeps({ nestedIn: vi.fn(() => 'inside a verification') })

  it.each([['view-only', undefined], ['merging', { merge: true }]])(
    'refuses (%s) before reading, locking, counting, reviewing, posting or merging anything',
    async (_label, opts) => {
      const deps = nested()
      const outcome = await runReviewAndMerge('9', deps, opts)
      expect(outcome).toEqual({ kind: 'guard-refused', pr: '9', guard: 'nested', reason: 'inside a verification' })
      expectNothingTouched(deps)
      expect(deps.acquireInFlight).not.toHaveBeenCalled()
      expect(deps.recordAttempt).not.toHaveBeenCalled()
    },
  )

  it('says so out loud, naming the guard and the issue', async () => {
    const text = describeOutcome(await runReviewAndMerge('9', nested()))
    expect(text).toContain('nested guard')
    expect(text).toContain('2742')
    expect(text).toContain('NOT merged')
  })

  it('the real detector refuses on the marker the verification sets', () => {
    expect(nestedInVerification({ [IN_VERIFICATION_ENV]: '1' })).toBeDefined()
    expect(nestedInVerification({})).toBeUndefined()
  })
})

describe('runReviewAndMerge enforces a per-SHA attempt ceiling (#2742)', () => {
  it('refuses once the ceiling is reached — no review, no post, no merge — and releases its lock', async () => {
    const release = vi.fn()
    const deps = baseDeps({
      acquireInFlight: vi.fn(() => ({ ok: true as const, release })),
      recordAttempt: vi.fn(() => ({ ok: false as const, reason: 'processed 5 times (ceiling 5)' })),
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome).toEqual({ kind: 'guard-refused', pr: '9', guard: 'attempt-ceiling', reason: 'processed 5 times (ceiling 5)' })
    for (const k of ['prDiff', 'fetchReviewCheckRuns', 'exportHead', 'invokeReviewer', 'postCheckRun', 'currentHeadSha', 'requiredChecks', 'clearForQueue', 'merge'] as const) {
      expect(deps[k] as ReturnType<typeof vi.fn>, `${k} ran after the ceiling tripped`).not.toHaveBeenCalled()
    }
    expect(release).toHaveBeenCalledTimes(1)
    expect(describeOutcome(outcome)).toContain('attempt-ceiling guard')
  })

  it('counts the HEAD the PR is on, not the PR number', async () => {
    const deps = baseDeps({ readPr: vi.fn(async () => facts({ headSha: 'cafe123' })) })
    await runReviewAndMerge('9', deps)
    expect(deps.recordAttempt).toHaveBeenCalledWith('cafe123')
  })

  it('does not spend an attempt on a PR that is already merged or closed', async () => {
    const merged = baseDeps({ prState: prStateMock('MERGED') })
    await runReviewAndMerge('9', merged)
    expect(merged.recordAttempt).not.toHaveBeenCalled()
  })

  it('with the real ledger: the same head is processed ceiling times, the next run is refused, a new head is not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'llamenos-ram-ceiling-'))
    try {
      const run = (headSha: string) => {
        const deps = baseDeps({
          readPr: vi.fn(async () => facts({ headSha })),
          recordAttempt: (sha) => recordAttempt(sha, { dir }),
          // Head is unmoved for the merge-readiness read.
          currentHeadSha: vi.fn(async () => headSha),
        })
        return runReviewAndMerge('9', deps).then((outcome) => ({ outcome, deps }))
      }
      for (let i = 0; i < MAX_ATTEMPTS_PER_SHA; i++) {
        expect((await run('sha-loop')).outcome.kind, `attempt ${i + 1}`).toBe('view-only')
      }
      const refused = await run('sha-loop')
      expect(refused.outcome).toMatchObject({ kind: 'guard-refused', guard: 'attempt-ceiling' })
      expect(refused.deps.invokeReviewer).not.toHaveBeenCalled()
      expect((await run('sha-next-commit')).outcome.kind).toBe('view-only')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('runReviewAndMerge refuses a second concurrent run on one PR (#2742)', () => {
  it('refuses before reading anything when the PR is already being processed', async () => {
    const deps = baseDeps({ acquireInFlight: vi.fn(() => ({ ok: false as const, reason: 'pid 4242 holds it' })) })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(outcome).toEqual({ kind: 'guard-refused', pr: '9', guard: 'in-flight', reason: 'pid 4242 holds it' })
    expectNothingTouched(deps)
    expect(deps.recordAttempt).not.toHaveBeenCalled()
    expect(describeOutcome(outcome)).toContain('in-flight guard')
  })

  it('with the real lock: a run started while another is mid-review is refused, and the first still completes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'llamenos-ram-inflight-'))
    try {
      let releaseReviewer: () => void = () => {}
      const reviewerGate = new Promise<void>((r) => { releaseReviewer = r })
      let enteredReviewer: () => void = () => {}
      const entered = new Promise<void>((r) => { enteredReviewer = r })
      const mk = (over: Partial<ReviewAndMergeDeps> = {}) => baseDeps({
        acquireInFlight: (pr) => acquireInFlight(pr, { dir }),
        ...over,
      })
      const first = mk({
        invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => {
          enteredReviewer()
          await reviewerGate
          return { verdict: 'PASS', text: 'VERDICT: PASS' }
        }),
      })
      const firstRun = runReviewAndMerge('9', first)
      await entered // the first run holds the PR and is inside its review

      const second = mk()
      const secondOutcome = await runReviewAndMerge('9', second)
      expect(secondOutcome).toMatchObject({ kind: 'guard-refused', guard: 'in-flight' })
      expectNothingTouched(second)

      releaseReviewer()
      expect((await firstRun).kind).toBe('view-only')

      // The lock is released on completion: a later run is not refused.
      expect((await runReviewAndMerge('9', mk())).kind).toBe('view-only')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('releases the lock when the run throws, so one crash does not wedge the PR', async () => {
    const release = vi.fn()
    const deps = baseDeps({
      acquireInFlight: vi.fn(() => ({ ok: true as const, release })),
      merge: vi.fn(async () => { throw new Error('queue declined') }),
      readPr: vi.fn(async () => facts({ authorLogin: 'a-human', headBranch: 'feat/x' })),
    })
    await expect(runReviewAndMerge('9', deps, { merge: true })).rejects.toThrow('queue declined')
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('releases the lock on a normal refusal too', async () => {
    const release = vi.fn()
    const deps = baseDeps({
      acquireInFlight: vi.fn(() => ({ ok: true as const, release })),
      prState: prStateMock('CLOSED'),
    })
    expect((await runReviewAndMerge('9', deps)).kind).toBe('not-mergeable')
    expect(release).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// #3868 round 3, F1: a carrier's colour is never evidence of a PASS.
// ---------------------------------------------------------------------------

describe('#3868 F1: review-and-merge never reuses the Actions carrier\'s colour', () => {
  const botCr = { login: 'github-actions[bot]', state: 'CHANGES_REQUESTED', commitId: 'head111', submittedAt: '2026-12-20T10:00:00Z' }
  // Since #3861 the Actions carrier concludes `success` on EVERY outcome —
  // REJECTED and NO-VERDICT included — so its colour says nothing.
  const carrier = { id: 1, name: REVIEW_JOB, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, external_id: null }

  it('hasSuccessfulReview: an Actions carrier is not a PASS, whatever its colour', () => {
    expect(hasSuccessfulReview([carrier], 'fleet-review:v1;set=general;claim=00')).toBe(false)
  })

  it('hasSuccessfulReview: reuse needs a bound App-recorded PASS — the binding is mandatory', () => {
    const recorded = { id: 2, name: REVIEW_RECORDED_JOB, status: 'completed', conclusion: 'success', app: { slug: 'llamenos-fleet-review' }, external_id: 'b' }
    expect(hasSuccessfulReview([recorded], 'b')).toBe(true)
    expect(hasSuccessfulReview([recorded], undefined)).toBe(false)
    expect(hasSuccessfulReview([recorded], 'other')).toBe(false)
  })

  it('a green carrier + the bot\'s CR on the head: the review RUNS, and a FAIL is never approved as the code owner', async () => {
    const approveAsGate = vi.fn(async () => {})
    const deps = baseDeps({
      readPr: vi.fn(async () => facts({ authorLogin: 'llamenos-auto' })), // a fleet PR: the code owner's approval is the gate
      fetchReviewCheckRuns: vi.fn(async () => [carrier]),
      readPrReviews: vi.fn(async () => [botCr]),
      invokeReviewer: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'FAIL', text: 'F1 issue (blocking): x' })),
      approveAsGate,
    })
    const outcome = await runReviewAndMerge('9', deps, { merge: true })
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
    expect(approveAsGate).not.toHaveBeenCalled()
    expect(deps.merge).not.toHaveBeenCalled()
    expect(outcome.kind).toBe('not-mergeable')
  })

  it('a green carrier with no review at all is not merged on its colour', async () => {
    const deps = baseDeps({ fetchReviewCheckRuns: vi.fn(async () => [carrier]) })
    await runReviewAndMerge('9', deps, { merge: true })
    expect(deps.invokeReviewer).toHaveBeenCalledTimes(1)
  })
})
