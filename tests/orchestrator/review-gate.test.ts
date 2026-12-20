import { describe, it, expect, vi } from 'vitest'
import {
  submitGateReviewAs, decideReviewGateAction, outstandingBlockingReviews, latestReviewPerReviewer, planGateRequestChanges,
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
    approve: vi.fn(async () => {}),
    requestChanges: vi.fn(async () => {}),
    ...over,
  }
}

describe('submitGateReviewAs — identity-checked, two acts only', () => {
  it('approves as the code owner with the head and body, and does not request changes', async () => {
    const approve = vi.fn(async () => {})
    const requestChanges = vi.fn(async () => {})
    await submitGateReviewAs(io({ approve, requestChanges }), 12, GATE_APPROVER_LOGIN, HEAD, 'approve', 'the body')
    expect(approve).toHaveBeenCalledWith('tok', 12, HEAD, 'the body')
    expect(requestChanges).not.toHaveBeenCalled()
  })

  it('requests changes as the code owner, and does not approve', async () => {
    const approve = vi.fn(async () => {})
    const requestChanges = vi.fn(async () => {})
    await submitGateReviewAs(io({ approve, requestChanges }), 12, GATE_APPROVER_LOGIN, HEAD, 'request-changes', 'findings')
    expect(requestChanges).toHaveBeenCalledWith('tok', 12, HEAD, 'findings')
    expect(approve).not.toHaveBeenCalled()
  })

  it.each(['approve', 'request-changes'] as const)('refuses a credential that resolves to a different identity (%s)', async (kind) => {
    const approve = vi.fn(async () => {})
    const requestChanges = vi.fn(async () => {})
    await expect(submitGateReviewAs(
      io({ approve, requestChanges, resolve: async () => ({ kind: 'login', login: 'someone-else' }) }),
      12, GATE_APPROVER_LOGIN, HEAD, kind, 'x',
    )).rejects.toThrow(/wrong identity/)
    expect(approve).not.toHaveBeenCalled()
    expect(requestChanges).not.toHaveBeenCalled()
  })

  it('refuses an unresolvable credential', async () => {
    const approve = vi.fn(async () => {})
    await expect(submitGateReviewAs(
      io({ approve, resolve: async () => ({ kind: 'unresolved', reason: 'expired' }) }),
      12, GATE_APPROVER_LOGIN, HEAD, 'approve', 'x',
    )).rejects.toThrow(/could not be resolved/)
    expect(approve).not.toHaveBeenCalled()
  })

  it('refuses when no credential is stored — never posts as anyone else', async () => {
    const approve = vi.fn(async () => {})
    await expect(submitGateReviewAs(
      io({ approve, tokenFor: async () => undefined }),
      12, GATE_APPROVER_LOGIN, HEAD, 'approve', 'x',
    )).rejects.toThrow(/no stored credential/)
    expect(approve).not.toHaveBeenCalled()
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

  it('latestReviewPerReviewer keeps the newest by submittedAt', () => {
    const reviews: PrReviewSummary[] = [
      { login: 'x', state: 'CHANGES_REQUESTED', submittedAt: '2026-01-01T00:00:00Z' },
      { login: 'x', state: 'APPROVED', submittedAt: '2026-01-03T00:00:00Z' },
      { login: 'x', state: 'COMMENTED', submittedAt: '2026-01-02T00:00:00Z' },
    ]
    expect(latestReviewPerReviewer(reviews).get('x')?.state).toBe('APPROVED')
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
    expect(latestReviewPerReviewer(reviews).get('alice')?.state).toBe('CHANGES_REQUESTED')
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

// ---------------------------------------------------------------------------
// #3868 round 4 — F1: the operator and the gate share one login. A manual
// objection must block whatever order the gate's own reviews land in.
// ---------------------------------------------------------------------------

describe('F1 (round 3 review): a manual code-owner objection blocks in EITHER order', () => {
  const covered = { covered: true as const, via: 'PASS' }
  const manualCr = (at: string): PrReviewSummary => ({
    login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD, body: 'I object to this design', submittedAt: at,
  })
  const gateCr = (at: string): PrReviewSummary => ({
    login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD, body: gateChangesBody('F1 issue (blocking): x', HEAD), submittedAt: at,
  })
  const gateApprove = (at: string): PrReviewSummary => ({
    login: GATE_APPROVER_LOGIN, state: 'APPROVED', commitId: HEAD, body: gateApproveBody('PASS', HEAD), submittedAt: at,
  })
  const manualApprove = (at: string): PrReviewSummary => ({
    login: GATE_APPROVER_LOGIN, state: 'APPROVED', commitId: HEAD, body: 'looks right now', submittedAt: at,
  })
  const manualDismissed = (at: string): PrReviewSummary => ({ ...manualCr(at), state: 'DISMISSED' })
  const decide = (reviews: PrReviewSummary[]) => decideReviewGateAction({ coverage: covered, reviews, headSha: HEAD }).kind

  it('manual CR, THEN the gate\'s own CR: the manual one still blocks (the round-3 reproduction)', () => {
    const reviews = [manualCr('2026-12-20T10:00:00Z'), gateCr('2026-12-20T11:00:00Z')]
    expect(outstandingBlockingReviews(reviews)).toEqual([reviews[0]])
    expect(decide(reviews)).toBe('refuse')
  })

  it('the gate\'s own CR, THEN a manual CR: still blocks', () => {
    expect(decide([gateCr('2026-12-20T10:00:00Z'), manualCr('2026-12-20T11:00:00Z')])).toBe('refuse')
  })

  it('the gate\'s own APPROVE never clears a manual CR — however late it lands', () => {
    expect(decide([manualCr('2026-12-20T10:00:00Z'), gateCr('2026-12-20T11:00:00Z'), gateApprove('2026-12-20T12:00:00Z')])).toBe('refuse')
    expect(decide([manualCr('2026-12-20T10:00:00Z'), gateApprove('2026-12-20T11:00:00Z')])).toBe('refuse')
  })

  it('a manual APPROVE or a dismissal of the manual CR clears it, and the gate then approves', () => {
    expect(decide([manualCr('2026-12-20T10:00:00Z'), gateCr('2026-12-20T11:00:00Z'), manualApprove('2026-12-20T12:00:00Z')])).toBe('approve')
    expect(decide([manualDismissed('2026-12-20T10:00:00Z'), gateCr('2026-12-20T11:00:00Z')])).toBe('approve')
  })

  it('a manual COMMENTED after the manual CR clears nothing', () => {
    const comment: PrReviewSummary = { login: GATE_APPROVER_LOGIN, state: 'COMMENTED', body: 'thinking', submittedAt: '2026-12-20T12:00:00Z' }
    expect(decide([manualCr('2026-12-20T10:00:00Z'), comment])).toBe('refuse')
  })

  it('the gate\'s own CR alone still never blocks the approval that clears it (no stuck state)', () => {
    expect(decide([gateCr('2026-12-20T10:00:00Z')])).toBe('approve')
  })

  it('tracks the gate and the operator as separate reviewers under one login', () => {
    const latest = latestReviewPerReviewer([manualCr('2026-12-20T10:00:00Z'), gateCr('2026-12-20T11:00:00Z')])
    expect(latest.size).toBe(2)
  })
})

describe('F1: the FAIL path checks for a standing objection before it posts', () => {
  const manualCr: PrReviewSummary = { login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD, body: 'mine', submittedAt: '2026-12-20T10:00:00Z' }

  it('posts on a clean review list', () => {
    expect(planGateRequestChanges([], HEAD).kind).toBe('post')
  })
  it('skips over a manual objection or a human\'s — a block already stands', () => {
    expect(planGateRequestChanges([manualCr], HEAD).kind).toBe('skip')
    expect(planGateRequestChanges([{ login: 'alice', state: 'CHANGES_REQUESTED' }], HEAD).kind).toBe('skip')
  })
  it('posts when the list cannot be read — a CR only adds a block, so that is the fail-closed direction', () => {
    expect(planGateRequestChanges(undefined, HEAD).kind).toBe('post')
  })
  it('skips when the gate\'s own already stands on this head, posts on a new head', () => {
    const own: PrReviewSummary = { login: GATE_APPROVER_LOGIN, state: 'CHANGES_REQUESTED', commitId: HEAD, body: gateChangesBody('x', HEAD) }
    expect(planGateRequestChanges([own], HEAD).kind).toBe('skip')
    expect(planGateRequestChanges([own], 'b'.repeat(40)).kind).toBe('post')
  })
})
