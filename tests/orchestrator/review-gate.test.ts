import { describe, it, expect, vi } from 'vitest'
import {
  submitGateReviewAs, decideReviewGateAction, outstandingBlockingReviews, latestReviewPerLogin,
  gateApproveBody, gateChangesBody, GATE_APPROVER_LOGIN, FLEET_REVIEW_BOT_LOGIN,
  type GateReviewIo, type PrReviewSummary,
} from '../../orchestrator/src/review-gate.js'

/**
 * #3868 round 2: the gate is the code-owner approval, made mechanical. These
 * rails pin the shared predicate and the identity-checked submission that
 * acts as the code owner — the two acts (APPROVE / REQUEST_CHANGES) are the
 * only events it can send, and a credential that resolves to anyone but the
 * code owner is refused.
 */

const HEAD = 'a'.repeat(40)

function io(over: Partial<GateReviewIo> = {}): GateReviewIo {
  return {
    tokenFor: async () => 'tok',
    resolve: async () => ({ kind: 'login', login: GATE_APPROVER_LOGIN }),
    postReview: vi.fn(async () => {}),
    ...over,
  }
}

describe('submitGateReviewAs — identity-checked, two events only', () => {
  it('posts APPROVE as the code owner with the head and body', async () => {
    const postReview = vi.fn(async () => {})
    await submitGateReviewAs(io({ postReview }), 12, GATE_APPROVER_LOGIN, HEAD, 'APPROVE', 'the body')
    expect(postReview).toHaveBeenCalledWith('tok', 12, HEAD, 'APPROVE', 'the body')
  })

  it('posts REQUEST_CHANGES as the code owner', async () => {
    const postReview = vi.fn(async () => {})
    await submitGateReviewAs(io({ postReview }), 12, GATE_APPROVER_LOGIN, HEAD, 'REQUEST_CHANGES', 'findings')
    expect(postReview).toHaveBeenCalledWith('tok', 12, HEAD, 'REQUEST_CHANGES', 'findings')
  })

  it('refuses a credential that resolves to a different identity', async () => {
    const postReview = vi.fn(async () => {})
    await expect(submitGateReviewAs(
      io({ postReview, resolve: async () => ({ kind: 'login', login: 'someone-else' }) }),
      12, GATE_APPROVER_LOGIN, HEAD, 'APPROVE', 'x',
    )).rejects.toThrow(/wrong identity/)
    expect(postReview).not.toHaveBeenCalled()
  })

  it('refuses an unresolvable credential', async () => {
    const postReview = vi.fn(async () => {})
    await expect(submitGateReviewAs(
      io({ postReview, resolve: async () => ({ kind: 'unresolved', reason: 'expired' }) }),
      12, GATE_APPROVER_LOGIN, HEAD, 'APPROVE', 'x',
    )).rejects.toThrow(/could not be resolved/)
    expect(postReview).not.toHaveBeenCalled()
  })

  it('refuses when no credential is stored — never posts as anyone else', async () => {
    const postReview = vi.fn(async () => {})
    await expect(submitGateReviewAs(
      io({ postReview, tokenFor: async () => undefined }),
      12, GATE_APPROVER_LOGIN, HEAD, 'APPROVE', 'x',
    )).rejects.toThrow(/no stored credential/)
    expect(postReview).not.toHaveBeenCalled()
  })
})

describe('the predicate — no stuck state, no fail-open', () => {
  const covered = { covered: true as const, via: 'PASS' }
  const notCovered = { covered: false as const, reason: 'no PASS' }

  it('the approver\'s own outstanding CR does not refuse the approval that clears it (F6)', () => {
    const reviews: PrReviewSummary[] = [{ login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD }]
    expect(decideReviewGateAction({ coverage: covered, reviews, headSha: HEAD }).kind).toBe('approve')
  })

  it('a FAIL with no PASS never approves, even with no reviews at all (F3)', () => {
    expect(decideReviewGateAction({ coverage: notCovered, reviews: [], headSha: HEAD }).kind).not.toBe('approve')
  })

  it('latestReviewPerLogin keeps the newest by submittedAt', () => {
    const reviews: PrReviewSummary[] = [
      { login: 'x', state: 'CHANGES_REQUESTED', submittedAt: '2026-01-01T00:00:00Z' },
      { login: 'x', state: 'APPROVED', submittedAt: '2026-01-03T00:00:00Z' },
      { login: 'x', state: 'COMMENTED', submittedAt: '2026-01-02T00:00:00Z' },
    ]
    expect(latestReviewPerLogin(reviews).get('x')?.state).toBe('APPROVED')
    expect(outstandingBlockingReviews(reviews)).toEqual([])
  })

  it('the bodies name the head and the evidence', () => {
    expect(gateApproveBody('review cache PASS', HEAD)).toContain(HEAD)
    expect(gateApproveBody('review cache PASS', HEAD)).toContain('review cache PASS')
    expect(gateChangesBody('F1 issue (blocking): x', HEAD)).toContain('F1 issue (blocking)')
    expect(gateChangesBody('F1 issue (blocking): x', HEAD)).toContain(HEAD)
  })

  it('the bot login and the approver login are distinct identities', () => {
    expect(FLEET_REVIEW_BOT_LOGIN).not.toBe(GATE_APPROVER_LOGIN)
  })
})
