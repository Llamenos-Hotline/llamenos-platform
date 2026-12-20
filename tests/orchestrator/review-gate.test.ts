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
    const reviews: PrReviewSummary[] = [{ login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD, body: gateChangesBody('F1 issue (blocking): x', HEAD) }]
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

// ---------------------------------------------------------------------------
// #3868 round 3
// ---------------------------------------------------------------------------

describe('F2: only the gate\'s OWN reviews are exempt — the operator\'s manual objection blocks', () => {
  const covered = { covered: true as const, via: 'PASS' }

  it('a manual CHANGES_REQUESTED by the code owner (no gate prefix) refuses the approval', () => {
    const reviews: PrReviewSummary[] = [
      { login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD, body: 'I do not like this design' },
    ]
    const action = decideReviewGateAction({ coverage: covered, reviews, headSha: HEAD })
    expect(action.kind).toBe('refuse')
  })

  it('the gate\'s own REQUEST_CHANGES (body prefix `fleet/review gate:`) does not refuse the approval that clears it', () => {
    const reviews: PrReviewSummary[] = [
      { login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD, body: gateChangesBody('F1 issue (blocking): x', HEAD) },
    ]
    expect(decideReviewGateAction({ coverage: covered, reviews, headSha: HEAD }).kind).toBe('approve')
  })

  it('a manual objection AFTER the gate\'s own request-changes still blocks (the latest review decides)', () => {
    const reviews: PrReviewSummary[] = [
      { login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', body: gateChangesBody('x', HEAD), submittedAt: '2026-12-20T10:00:00Z' },
      { login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', body: 'my own concern', submittedAt: '2026-12-20T11:00:00Z' },
    ]
    expect(decideReviewGateAction({ coverage: covered, reviews, headSha: HEAD }).kind).toBe('refuse')
  })
})

describe('F6: a COMMENTED or PENDING review never replaces a reviewer\'s changes-requested', () => {
  it('CR then COMMENTED: the CR still stands', () => {
    const reviews: PrReviewSummary[] = [
      { login: 'alice', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-20T10:00:00Z' },
      { login: 'alice', state: 'COMMENTED', submittedAt: '2026-12-20T11:00:00Z' },
    ]
    expect(latestReviewPerLogin(reviews).get('alice')?.state).toBe('CHANGES_REQUESTED')
    expect(outstandingBlockingReviews(reviews).map((r) => r.login)).toEqual(['alice'])
    expect(decideReviewGateAction({ coverage: { covered: true, via: 'PASS' }, reviews, headSha: HEAD }).kind).toBe('refuse')
  })

  it('CR then PENDING: the CR still stands; CR then APPROVED/DISMISSED clears it', () => {
    const crThen = (state: string): PrReviewSummary[] => [
      { login: 'alice', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-20T10:00:00Z' },
      { login: 'alice', state: 'PENDING', submittedAt: '2026-12-20T11:00:00Z' },
      ...(state === 'PENDING' ? [] : [{ login: 'alice', state, submittedAt: '2026-12-20T12:00:00Z' }]),
    ]
    expect(outstandingBlockingReviews(crThen('PENDING'))).toHaveLength(1)
    expect(outstandingBlockingReviews(crThen('APPROVED'))).toHaveLength(0)
    expect(outstandingBlockingReviews(crThen('DISMISSED'))).toHaveLength(0)
  })
})

describe('F8: request-changes is not re-posted on every run', () => {
  const notCovered = { covered: false as const, reason: 'no PASS' }
  const botCr: PrReviewSummary = { login: FLEET_REVIEW_BOT_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD, body: 'F1 issue (blocking): x', submittedAt: '2026-12-20T10:00:00Z' }

  it('posts it the first time', () => {
    expect(decideReviewGateAction({ coverage: notCovered, reviews: [botCr], headSha: HEAD }).kind).toBe('request-changes')
  })

  it('refuses (nothing to post) once the gate\'s own request-changes already stands on THIS head', () => {
    const own: PrReviewSummary = {
      login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD,
      body: gateChangesBody('F1 issue (blocking): x', HEAD), submittedAt: '2026-12-20T11:00:00Z',
    }
    const action = decideReviewGateAction({ coverage: notCovered, reviews: [botCr, own], headSha: HEAD })
    expect(action.kind).toBe('refuse')
    expect(action.kind === 'refuse' && action.reason).toMatch(/already requested changes on this head/)
  })

  it('an earlier head\'s request-changes does not count — the new head gets its own', () => {
    const own: PrReviewSummary = {
      login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: 'b'.repeat(40),
      body: gateChangesBody('x', 'b'.repeat(40)), submittedAt: '2026-12-20T11:00:00Z',
    }
    expect(decideReviewGateAction({ coverage: notCovered, reviews: [botCr, own], headSha: HEAD }).kind).toBe('request-changes')
  })
})
