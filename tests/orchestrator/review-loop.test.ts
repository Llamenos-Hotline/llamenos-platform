import { describe, it, expect, vi } from 'vitest'
import {
  runReviewLoop, MAX_REVIEW_ROUNDS, VerifierTamperedWorktreeError,
  type ReviewLoopDeps, type ReviewLoopInput, type SecondOpinionResult,
} from '../../orchestrator/src/review.js'
import type { Lane } from '../../orchestrator/src/config.js'
import type { VerifyReport } from '../../orchestrator/src/verify.js'

const lane: Lane = {
  id: 'backend', mode: 'live', cap: 1, engine: 'claude',
  requireLabel: 'agent-dispatchable', vetoLabels: ['needs-human'],
  scope: { owned: ['apps/backend/'], notOwned: [] },
}

const input: ReviewLoopInput = {
  authorEngine: 'claude', pr: '42', worktree: '/tmp/wt', branch: 'fleet/backend/1', lane,
}

const passingReport = (): VerifyReport => ({
  passed: true, reasons: [], changedFiles: [], addedLines: 0,
  impact: 'low', impactReasons: [], testsPassed: true, verifiedCommit: 'deadbeef',
})

const failingReport = (): VerifyReport => ({
  passed: false, reasons: ['scope violation'], changedFiles: [], addedLines: 0,
  impact: 'low', impactReasons: [], testsPassed: true, verifiedCommit: undefined,
})

function deps(over: Partial<ReviewLoopDeps> = {}): ReviewLoopDeps {
  let n = 0
  return {
    verifyMechanical: vi.fn(async () => passingReport()),
    // Each read is a new head, as after a worker's push; a test about a head that
    // does not move overrides this.
    prChange: vi.fn(async () => ({ commit: (n++ === 0 ? 'deadbeef' : `deadbeef${n}`), base: 'main', diff: n === 1 ? 'diff' : `diff${n}`, files: ['src/new.ts', 'src/old.ts'], complete: true })),
    waitForNewHead: vi.fn(async () => true),
    secondOpinion: vi.fn(async (): Promise<SecondOpinionResult> => ({ verdict: 'PASS', text: 'VERDICT: PASS', reviewedCommit: 'tree' })),
    postReview: vi.fn(async () => {}),
    reviseWithWorker: vi.fn(async () => {}),
    haltFleet: vi.fn(),
    log: () => {},
    ...over,
  }
}

describe('runReviewLoop — a runner that reached no verdict (#2889)', () => {
  const crashedReport = (): VerifyReport => ({
    passed: false, reasons: ['orchestrator: node-unavailable — no Node satisfying vitest'], changedFiles: [], addedLines: 0,
    impact: 'high', impactReasons: [], testsRun: ['orchestrator'], testsPassed: false, testsRunnerCrashed: true,
    verifiedCommit: 'a'.repeat(40),
  })

  it('is reported as a crash, never as the diff failing verification, and spends no review', async () => {
    const log = vi.fn()
    const d = deps({ verifyMechanical: vi.fn(async () => crashedReport()), log })
    const result = await runReviewLoop(input, d)

    expect(result).toMatchObject({ runnerCrashed: true, rounds: 1, needsHuman: false })
    expect(result.lastReport).toEqual(crashedReport())
    expect(d.secondOpinion).not.toHaveBeenCalled()
    expect(d.postReview).not.toHaveBeenCalled()
    const lines = log.mock.calls.map((c) => String(c[0])).join('\n')
    expect(lines).toMatch(/test runner reached no verdict on round 1 for PR 42/)
    expect(lines).toMatch(/re-entry pass.*requests the review/)
    expect(lines).not.toMatch(/mechanical verification failed/)
  })

  it('a red result that WAS read still ends the loop as a failed verification', async () => {
    const log = vi.fn()
    const d = deps({ verifyMechanical: vi.fn(async () => failingReport()), log })
    const result = await runReviewLoop(input, d)

    expect(result.finalVerdict).toBe('FAIL')
    expect(result.needsHuman).toBe(true)
    expect(result.runnerCrashed).toBeUndefined()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('mechanical verification failed on round 1'))
  })
})

describe('runReviewLoop', () => {
  it('forwards allLanes to verifyMechanical so a scope refusal can name its remedy', async () => {
    const d = deps()
    const allLanes: Lane[] = [lane, { ...lane, id: 'infra' }]
    await runReviewLoop({ ...input, allLanes }, d)

    expect(d.verifyMechanical).toHaveBeenCalledWith(
      expect.objectContaining({ allLanes }),
    )
  })

  it('a PASS on round one runs no second round', async () => {
    const report = { ...passingReport(), changedFiles: ['src/new.ts'] }
    const d = deps({ verifyMechanical: vi.fn(async () => report) })
    const result = await runReviewLoop(input, d)

    expect(result).toEqual({
      finalVerdict: 'PASS', rounds: 1, needsHuman: false, lastReport: report, lastVerdictText: 'VERDICT: PASS',
    })
    expect(d.verifyMechanical).toHaveBeenCalledTimes(1)
    expect(d.secondOpinion).toHaveBeenCalledTimes(1)
    expect(d.postReview).toHaveBeenCalledTimes(1)
    // ONE review per pass, about the commit whose diff was read, carrying the two
    // other commits it must equal and the files its classes come from: GitHub's
    // list for that commit together with the local one.
    expect(d.postReview).toHaveBeenCalledWith({
      pr: '42', headSha: 'deadbeef', verifiedSha: 'deadbeef', treeSha: 'tree', verdict: 'PASS', text: 'VERDICT: PASS',
      baseRef: 'main', diff: 'diff', diffComplete: true, changedFiles: ['src/new.ts', 'src/old.ts'],
    })
    expect(d.reviseWithWorker).not.toHaveBeenCalled()
  })

  it('a file the gates judged that GitHub\'s change lacks makes the diff incomplete, and still counts for the classes', async () => {
    const d = deps({ verifyMechanical: vi.fn(async () => ({ ...passingReport(), changedFiles: ['apps/worker/lib/auth.ts'] })) })
    await runReviewLoop(input, d)
    expect(d.postReview).toHaveBeenCalledWith(expect.objectContaining({
      diffComplete: false, changedFiles: ['src/new.ts', 'src/old.ts', 'apps/worker/lib/auth.ts'],
    }))
  })

  it('a FAIL then a PASS reports two rounds', async () => {
    const secondOpinion = vi.fn<ReviewLoopDeps['secondOpinion']>()
      .mockResolvedValueOnce({ verdict: 'FAIL', text: 'VERDICT: FAIL — nope' })
      .mockResolvedValueOnce({ verdict: 'PASS', text: 'VERDICT: PASS' })
    const d = deps({ secondOpinion })

    const result = await runReviewLoop(input, d)

    expect(result.finalVerdict).toBe('PASS')
    expect(result.rounds).toBe(2)
    expect(result.needsHuman).toBe(false)
    expect(d.verifyMechanical).toHaveBeenCalledTimes(2) // re-verified on round two
    expect(secondOpinion).toHaveBeenCalledTimes(2)
    expect(d.reviseWithWorker).toHaveBeenCalledTimes(1)
    expect(d.reviseWithWorker).toHaveBeenCalledWith({ verdictText: 'VERDICT: FAIL — nope' })
  })

  // F1 of the #4187 gate review: a round is about a commit, and a rejected commit
  // is not read twice in the hope of a different answer.
  describe('a rejected commit is never reviewed again', () => {
    const failThenPass = () => vi.fn<ReviewLoopDeps['secondOpinion']>()
      .mockResolvedValueOnce({ verdict: 'FAIL', text: 'VERDICT: FAIL — nope' })
      .mockResolvedValue({ verdict: 'PASS', text: 'VERDICT: PASS' })
    const sameHead = vi.fn(async () => ({ commit: 'deadbeef', base: 'main', diff: 'diff', files: [], complete: true }))

    it('ends with the FAIL standing, and no second review, when no new commit is pushed in time', async () => {
      const waitForNewHead = vi.fn(async () => false)
      const log = vi.fn()
      const d = deps({ secondOpinion: failThenPass(), prChange: sameHead, waitForNewHead, log })
      const result = await runReviewLoop(input, d)

      expect(result).toMatchObject({ finalVerdict: 'FAIL', rounds: 1, needsHuman: true, lastVerdictText: 'VERDICT: FAIL — nope' })
      expect(waitForNewHead).toHaveBeenCalledWith('42', 'deadbeef')
      expect(d.secondOpinion).toHaveBeenCalledTimes(1)
      expect(d.postReview).toHaveBeenCalledTimes(1)
      expect(d.postReview).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'FAIL', headSha: 'deadbeef' }))
      expect(log).toHaveBeenCalledWith(expect.stringContaining('no new commit was pushed'))
    })

    it('waits for the new head before anything of round two is read', async () => {
      const order: string[] = []
      const d = deps({
        secondOpinion: failThenPass(),
        waitForNewHead: vi.fn(async () => { order.push('wait'); return true }),
        verifyMechanical: vi.fn(async () => { order.push('verify'); return passingReport() }),
      })
      const result = await runReviewLoop(input, d)
      expect(order).toEqual(['verify', 'wait', 'verify'])
      expect(result).toMatchObject({ finalVerdict: 'PASS', rounds: 2 })
    })

    it('posts no second review when the PR is back on the rejected commit after a push', async () => {
      const d = deps({ secondOpinion: failThenPass(), prChange: sameHead })
      const result = await runReviewLoop(input, d)
      expect(result).toMatchObject({ finalVerdict: 'FAIL', needsHuman: true })
      expect(d.secondOpinion).toHaveBeenCalledTimes(1)
      expect(d.postReview).toHaveBeenCalledTimes(1)
    })

    it('posts no second review when a new commit carries the same rejected change', async () => {
      let n = 0
      const prChange = vi.fn(async () => ({ commit: `deadbeef${n++}`, base: 'main', diff: 'diff', files: [], complete: true }))
      const d = deps({ secondOpinion: failThenPass(), prChange })
      const result = await runReviewLoop(input, d)
      expect(result).toMatchObject({ finalVerdict: 'FAIL', needsHuman: true })
      expect(d.postReview).toHaveBeenCalledTimes(1)
    })

    it('an UNREADABLE round rejected nothing, so the same commit may be read again without a push', async () => {
      const secondOpinion = vi.fn<ReviewLoopDeps['secondOpinion']>()
        .mockResolvedValueOnce({ verdict: 'UNREADABLE', text: 'no engine' })
        .mockResolvedValue({ verdict: 'PASS', text: 'VERDICT: PASS' })
      const d = deps({ secondOpinion, prChange: sameHead, waitForNewHead: vi.fn(async () => false) })
      const result = await runReviewLoop(input, d)
      expect(result).toMatchObject({ finalVerdict: 'PASS', rounds: 2 })
      expect(d.waitForNewHead).not.toHaveBeenCalled()
    })
  })

  it('two FAILs stop the loop and hand the item to a human', async () => {
    const secondOpinion = vi.fn<ReviewLoopDeps['secondOpinion']>()
      .mockResolvedValue({ verdict: 'FAIL', text: 'VERDICT: FAIL — still nope' })
    const d = deps({ secondOpinion })

    const result = await runReviewLoop(input, d)

    expect(result.finalVerdict).toBe('FAIL')
    expect(result.rounds).toBe(2)
    expect(result.needsHuman).toBe(true)
    // Revision is only useful ahead of a round that will actually happen —
    // there is no round 3, so revising after round 2's FAIL would be pure
    // waste. Exactly one revision, between rounds 1 and 2.
    expect(d.reviseWithWorker).toHaveBeenCalledTimes(1)
  })

  // The load-bearing mutation-guard test: a reviewer stubbed to ALWAYS FAIL
  // must never push the loop past MAX_REVIEW_ROUNDS. An off-by-one (`<=`
  // instead of `<` on the revise guard, or a loop bound one too high) would
  // still pass the "two FAILs" test above by coincidence if it happened to
  // stop at exactly two anyway; asserting the exact call counts here is
  // what catches a loop that would keep going a third, fourth, fifth round
  // against a reviewer that never changes its mind — burning a worker's
  // budget and the fleet's rate limit at the same time.
  it('the round counter cannot exceed two even with a reviewer stubbed to always FAIL', async () => {
    const secondOpinion = vi.fn<ReviewLoopDeps['secondOpinion']>()
      .mockResolvedValue({ verdict: 'FAIL', text: 'VERDICT: FAIL — always' })
    const d = deps({ secondOpinion })

    const result = await runReviewLoop(input, d)

    expect(result.rounds).toBe(MAX_REVIEW_ROUNDS)
    expect(result.rounds).toBeLessThanOrEqual(2)
    expect(secondOpinion).toHaveBeenCalledTimes(MAX_REVIEW_ROUNDS)
    expect(d.verifyMechanical).toHaveBeenCalledTimes(MAX_REVIEW_ROUNDS)
    expect(d.reviseWithWorker).toHaveBeenCalledTimes(MAX_REVIEW_ROUNDS - 1)
  })

  it('a mechanical failure ends the loop immediately, without ever requesting a review', async () => {
    const d = deps({ verifyMechanical: vi.fn(async () => failingReport()) })

    const result = await runReviewLoop(input, d)

    expect(result.finalVerdict).toBe('FAIL')
    expect(result.rounds).toBe(1)
    expect(result.needsHuman).toBe(true)
    expect(d.secondOpinion).not.toHaveBeenCalled()
    expect(d.reviseWithWorker).not.toHaveBeenCalled()
  })

  // Trust failure, not a review outcome: a verifier that tampers with the
  // author's own worktree must never be retried, and must trip the kill
  // switch fleet-wide rather than being treated as one more FAIL round.
  it('a verifier that tampers with the worktree trips the kill switch and is never retried', async () => {
    const secondOpinion = vi.fn(async () => {
      throw new VerifierTamperedWorktreeError('HEAD moved during review')
    })
    const haltFleet = vi.fn()
    const d = deps({ secondOpinion, haltFleet })

    const result = await runReviewLoop(input, d)

    expect(result.needsHuman).toBe(true)
    expect(result.rounds).toBe(1)
    expect(haltFleet).toHaveBeenCalledTimes(1)
    expect(haltFleet.mock.calls[0]?.[0]).toContain('42')
    // Not retried: exactly one attempt, no revision, no second mechanical
    // verify, and no PASS or FAIL review posted for a verdict that cannot be
    // trusted — only the comment-only UNREADABLE review saying so.
    expect(secondOpinion).toHaveBeenCalledTimes(1)
    expect(d.reviseWithWorker).not.toHaveBeenCalled()
    expect(d.verifyMechanical).toHaveBeenCalledTimes(1)
    expect(d.postReview).toHaveBeenCalledTimes(1)
    expect(d.postReview).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'UNREADABLE' }))
  })

  it('propagates an ordinary (non-tamper) error from secondOpinion rather than swallowing it', async () => {
    const secondOpinion = vi.fn(async () => { throw new Error('network down') })
    const d = deps({ secondOpinion })

    await expect(runReviewLoop(input, d)).rejects.toThrow('network down')
    expect(d.haltFleet).not.toHaveBeenCalled()
  })

  // The fix for issue #660/PR #662's silent gap — a human reading an
  // UNREADABLE-reviewed PR must be told explicitly that they are the only
  // review it has had. That notice is the body of the one submitted review
  // (#4171), never a separate comment.
  describe('an UNREADABLE pass is still one submitted review', () => {
    it('submits the UNREADABLE verdict once, with the reviewer\'s reason as its text', async () => {
      const secondOpinion = vi.fn<ReviewLoopDeps['secondOpinion']>()
        .mockResolvedValue({ verdict: 'UNREADABLE', text: '(reviewer engine was unreachable)' })
      const d = deps({ secondOpinion })

      const result = await runReviewLoop(input, d)

      expect(result.finalVerdict).toBe('UNREADABLE')
      expect(result.lastVerdictText).toBe('(reviewer engine was unreachable)')
      expect(d.postReview).toHaveBeenCalledWith(expect.objectContaining({
        pr: '42', verdict: 'UNREADABLE', text: '(reviewer engine was unreachable)', headSha: 'deadbeef',
      }))
    })

    it('submits an UNREADABLE review on a tamper-halted loop even though no reviewer verdict exists', async () => {
      const secondOpinion = vi.fn(async () => { throw new VerifierTamperedWorktreeError('HEAD moved during review') })
      const d = deps({ secondOpinion })

      const result = await runReviewLoop(input, d)

      expect(result.finalVerdict).toBe('UNREADABLE')
      expect(d.postReview).toHaveBeenCalledTimes(1)
      expect(d.postReview).toHaveBeenCalledWith(expect.objectContaining({
        pr: '42', verdict: 'UNREADABLE', text: expect.stringContaining('tampered'), headSha: 'deadbeef',
      }))
    })

    it('a submission failure is logged and swallowed — it must not overwrite the already-decided verdict', async () => {
      const secondOpinion = vi.fn<ReviewLoopDeps['secondOpinion']>()
        .mockResolvedValue({ verdict: 'UNREADABLE', text: 'garbled output' })
      const postReview = vi.fn(async () => { throw new Error('gh: rate limited') })
      const log = vi.fn()
      const d = deps({ secondOpinion, postReview, log })

      const result = await runReviewLoop(input, d)

      expect(result.finalVerdict).toBe('UNREADABLE')
      expect(log).toHaveBeenCalledWith(expect.stringContaining('failed to submit the review on PR 42: gh: rate limited'))
    })
  })

  // Real fixture, issue #870, live incident `fleet-infra-722` (2026-09-19):
  // round one's review service itself errored ("Unexpected server error" —
  // an infra failure, not a real reviewer reading the diff and objecting),
  // so `secondOpinion` correctly returned UNREADABLE — but by the time the
  // loop tried to send that verdict back for a revision, the worker's own
  // tmux session (dispatch-one.sh) had ALREADY exited, having already
  // finished with its own real terminal SUCCESS and a real PR (#861). The
  // exact `tmux send-keys` error text this loop saw in production:
  const FLEET_INFRA_722_TMUX_ERROR =
    'Command failed: tmux send-keys -t fleet-infra-722 The non-author reviewer requested changes on this PR:\n\n' +
    '{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details.",' +
    '"ref":"err_20e4d34c"}}\n\nPlease revise. Enter\ncan\'t find pane: fleet-infra-722\n'

  describe('issue #870: reviseWithWorker unreachable (fleet-infra-722)', () => {
    it('ends the loop gracefully with the current verdict instead of throwing the tmux failure', async () => {
      const secondOpinion = vi.fn<ReviewLoopDeps['secondOpinion']>()
        .mockResolvedValue({ verdict: 'UNREADABLE', text: 'Unexpected server error. Check server logs for details.' })
      const reviseWithWorker = vi.fn(async () => { throw new Error(FLEET_INFRA_722_TMUX_ERROR) })
      const log = vi.fn()
      const d = deps({ secondOpinion, reviseWithWorker, log })

      // Before the fix, this exception propagated straight out of
      // runReviewLoop, through runLiveDispatch's try block, into tick.ts's
      // generic catch-all — which recorded a hard FAILED over a worker that
      // had, per its own status file, already finished correctly.
      const result = await runReviewLoop(input, d)
      expect(result.finalVerdict).toBe('UNREADABLE')
      expect(result.needsHuman).toBe(true)
      // Ended on round 1 — the worker was already gone, so there is no
      // round 2 to have run at all.
      expect(result.rounds).toBe(1)
      expect(reviseWithWorker).toHaveBeenCalled()
      expect(log).toHaveBeenCalledWith(expect.stringContaining('could not reach the worker to revise'))
    })

    it('never re-runs verifyMechanical or secondOpinion for a round that could not be reached', async () => {
      const secondOpinion = vi.fn<ReviewLoopDeps['secondOpinion']>()
        .mockResolvedValue({ verdict: 'UNREADABLE', text: 'Unexpected server error.' })
      const reviseWithWorker = vi.fn(async () => { throw new Error(FLEET_INFRA_722_TMUX_ERROR) })
      const verifyMechanical = vi.fn(async () => passingReport())
      const d = deps({ secondOpinion, reviseWithWorker, verifyMechanical })

      await runReviewLoop(input, d)

      expect(verifyMechanical).toHaveBeenCalledTimes(1)
      expect(secondOpinion).toHaveBeenCalledTimes(1)
    })
  })
})
