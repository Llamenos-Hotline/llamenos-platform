import { describe, it, expect } from 'vitest'
import { computeGate } from '../../../orchestrator/src/volley/gate.js'
import { route, type ExpertState, type PrState, type ThreadState } from '../../../orchestrator/src/volley/router.js'
import type { Selection } from '../../../orchestrator/src/volley/roster.js'

const OLD = 'a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'
const H = 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1'
const BASE = 'd3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3'
const GROUP_SHA = 'e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4'

const ex = (state: 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED' | undefined, sha = H, over: Partial<ExpertState> = {}): ExpertState => ({
  selected: true, selectedBy: 'globs', rounds: 0, escalated: false,
  ...(state === undefined ? {} : { lastOpinion: { state, sha, base: BASE, patchIds: {} } }),
  ...over,
})

const thread = (id: string, over: Partial<ThreadState> = {}): ThreadState =>
  ({ id, expert: 'engineering', blocking: true, resolved: false, outdated: false, lastBy: 'expert', path: 'a.ts', resolvedBy: undefined, ...over })

const byExpert = { resolved: true, resolvedBy: { kind: 'expert', name: 'engineering' } } as const
const byAuthor = { resolved: true, resolvedBy: { kind: 'author' } } as const
const byOperator = { resolved: true, resolvedBy: { kind: 'operator' } } as const

const st = (experts: Record<string, ExpertState>, over: Partial<PrState> = {}): PrState => ({
  pr: 42, head: H, draft: false, authorKind: 'fleet', queued: false, headSkipsCi: false, experts, threads: [], budgetUsed: 0, ...over,
})

const sel = (experts: string[], extra: Partial<Selection> = {}): Selection => ({
  experts, reasons: Object.fromEntries(experts.map((e) => [e, 'matches its globs'])), ...extra,
})

describe('computeGate: reviewed PRs', () => {
  it.each<[string, PrState, boolean]>([
    ['every selected expert approved on the head', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') }), true],
    ['an approval carried to the head', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED', OLD, { carriedTo: H }) }), true],
    ['an approval on an older head, not carried', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED', OLD) }), false],
    ['an approval carried somewhere other than the head', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED', BASE, { carriedTo: OLD }) }), false],
    ['changes requested', st({ engineering: ex('APPROVED'), crypto: ex('CHANGES_REQUESTED') }), false],
    ['a dismissed review', st({ engineering: ex('APPROVED'), crypto: ex('DISMISSED') }), false],
    ['no opinion yet (COMMENTED reviews never become one)', st({ engineering: ex('APPROVED'), crypto: ex(undefined) }), false],
    ['a selected expert missing from the state', st({ engineering: ex('APPROVED') }), false],
    ['an unresolved blocking thread', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') }, { threads: [thread('t1')] }), false],
    ['only resolved or non-blocking threads', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') },
      { threads: [thread('t1', byExpert), thread('t2', { blocking: false })] }), true],
    ['a blocking thread the operator resolved', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') }, { threads: [thread('t1', byOperator)] }), true],
    ['a blocking thread the author resolved', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') }, { threads: [thread('t1', byAuthor)] }), false],
    ['a blocking thread another expert resolved', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') },
      { threads: [thread('t1', { resolved: true, resolvedBy: { kind: 'expert', name: 'crypto' } })] }), false],
    ['an uncleared PR-level block (a blocking finding with no diff line)', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') },
      { prBlocks: [{ expert: 'crypto', finding: 'f1', subject: 'the PR body tells reviewers to approve' }] }), false],
    ['no PR-level blocks', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') }, { prBlocks: [] }), true],
    ['an approval carried to the head while a review of the head is pending', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED', OLD, { carriedTo: H, reviewPending: H }) }), false],
    ['a review pending for an older head only', st({ engineering: ex('APPROVED'), crypto: ex('APPROVED', H, { reviewPending: OLD }) }), true],
  ])('%s → pass=%s', (_, state, pass) => {
    expect(computeGate(state, sel(['crypto', 'engineering'])).pass).toBe(pass)
  })

  it('an expert summoned by /review (in the state, not the selection) must approve too', () => {
    const state = st({ engineering: ex('APPROVED'), security: ex(undefined, H, { selectedBy: 'command' }) })
    const v = computeGate(state, sel(['engineering']))
    expect(v.pass).toBe(false)
    expect(v.title).toBe('awaiting approval: security')
  })

  it('fails closed when a non-exempt selection has nobody to review', () => {
    expect(computeGate(st({}), sel([]))).toMatchObject({ pass: false, title: 'no experts selected' })
    expect(computeGate(st({ engineering: ex('APPROVED', H, { selected: false }) }), sel([]))).toMatchObject({ pass: false, title: 'no experts selected' })
  })

  it('an expert in the state but no longer selected is not required', () => {
    expect(computeGate(st({ engineering: ex('APPROVED'), simplicity: ex(undefined, H, { selected: false }) }), sel(['engineering'])).pass).toBe(true)
  })

  it('titles name what is missing', () => {
    expect(computeGate(st({ engineering: ex('APPROVED'), crypto: ex('APPROVED') }), sel(['crypto', 'engineering'])).title)
      .toBe('reviewed: crypto, engineering')
    expect(computeGate(st({ engineering: ex('CHANGES_REQUESTED'), crypto: ex(undefined) }), sel(['crypto', 'engineering'])).title)
      .toBe('awaiting approval: crypto, engineering')
    expect(computeGate(st({ engineering: ex('APPROVED') }, { threads: [thread('t1'), thread('t2')] }), sel(['engineering'])).title)
      .toBe('blocking threads open: 2')
  })

  it('the summary lists each expert\'s state', () => {
    const v = computeGate(st({ engineering: ex('APPROVED'), crypto: ex('APPROVED', OLD, { carriedTo: H }) }), sel(['crypto', 'engineering']))
    expect(v.summary).toContain(`crypto: approved ${OLD.slice(0, 7)}, carried to ${H.slice(0, 7)}`)
    expect(v.summary).toContain(`engineering: approved ${H.slice(0, 7)}`)
  })
})

describe('computeGate: dismissal', () => {
  it('(b) a dismissed APPROVED fails the gate until it is re-reviewed', () => {
    expect(computeGate(st({ engineering: ex('DISMISSED', H, { carriedTo: H, lastReviewed: H }) }), sel(['engineering'])))
      .toMatchObject({ pass: false, title: 'awaiting approval: engineering' })
    expect(computeGate(st({ engineering: ex('APPROVED', H) }), sel(['engineering'])).pass).toBe(true)
  })
})

describe('computeGate: escalation', () => {
  it('an escalated expert fails with title "escalated: <expert>"', () => {
    const v = computeGate(st({ engineering: ex('APPROVED'), crypto: ex('CHANGES_REQUESTED', H, { escalated: true }) }), sel(['crypto', 'engineering']))
    expect(v).toMatchObject({ pass: false, title: 'escalated: crypto' })
  })

  it('escalation outranks an approval on the head', () => {
    expect(computeGate(st({ engineering: ex('APPROVED', H, { escalated: true }) }), sel(['engineering'])).title).toBe('escalated: engineering')
  })
})

describe('computeGate: exemptions', () => {
  it.each<[Selection['exemption'] & string, string]>([
    ['release-pr', 'knope\'s version-only release PR — no review'],
    ['bot-authored', 'authored by dependabot[bot], every commit a bot\'s — no LLM review'],
  ])('%s passes with its reason in the title', (exemption, reason) => {
    const v = computeGate(st({}), { experts: [], exemption, reasons: { [exemption]: reason } })
    expect(v).toEqual({ pass: true, title: `${exemption}: ${reason}`, summary: expect.any(String) as string, exemption })
  })

  it('review-and-merge passes whatever the experts say', () => {
    const v = computeGate(st({ engineering: ex('CHANGES_REQUESTED') }, { threads: [thread('t1')] }),
      { experts: ['engineering'], exemption: 'review-and-merge', reasons: { 'review-and-merge': 'operator escape hatch' } })
    expect(v).toMatchObject({ pass: true, title: 'review-and-merge: operator escape hatch', exemption: 'review-and-merge' })
  })

  describe('low-tier: engineering runs in its lite budget', () => {
    const lowTier: Selection = { experts: ['engineering'], exemption: 'low-tier', reasons: { engineering: 'tier 0: lite', 'low-tier': 'docs only' } }

    it('passes with its reason before engineering has an opinion', () => {
      expect(computeGate(st({ engineering: ex(undefined) }), lowTier)).toMatchObject({ pass: true, title: 'low-tier: docs only', exemption: 'low-tier' })
    })

    it('still fails on engineering\'s objection or an open blocking thread', () => {
      expect(computeGate(st({ engineering: ex('CHANGES_REQUESTED') }), lowTier)).toMatchObject({ pass: false, title: 'changes requested: engineering' })
      expect(computeGate(st({ engineering: ex('APPROVED') }, { threads: [thread('t1')] }), lowTier).pass).toBe(false)
    })

    it('fails when the author resolved engineering\'s blocking thread', () => {
      expect(computeGate(st({ engineering: ex(undefined) }, { threads: [thread('t1', byAuthor)] }), lowTier))
        .toMatchObject({ pass: false, title: 'blocking threads open: 1' })
    })

    it('still fails when engineering is escalated', () => {
      expect(computeGate(st({ engineering: ex(undefined, H, { escalated: true }) }), lowTier).title).toBe('escalated: engineering')
    })
  })

  it('an exempt PR with an expert summoned by /review waits for that expert', () => {
    const v = computeGate(st({ security: ex(undefined, H, { selectedBy: 'command' }) }),
      { experts: [], exemption: 'bot-authored', reasons: { 'bot-authored': 'bot' } })
    expect(v).toMatchObject({ pass: false, title: 'awaiting approval: security' })
    expect(v.exemption).toBeUndefined()
  })
})

describe('computeGate: merge groups (§8)', () => {
  it('a merge-group sha gets the entry\'s own PR gate: route posts it, computeGate judges that PR\'s state', () => {
    const entry = st({ engineering: ex('APPROVED') }, { pr: 42 })
    const earlier = st({ engineering: ex('CHANGES_REQUESTED') }, { pr: 41 })
    expect(route({ kind: 'merge_group', sha: GROUP_SHA, pr: 42 }, entry, [])).toEqual([{ kind: 'post_gate' }])
    // The verdict depends on the entry PR's head and opinions, never the group sha
    // and never an earlier entry's state.
    expect(computeGate(entry, sel(['engineering'])).pass).toBe(true)
    expect(computeGate(earlier, sel(['engineering'])).pass).toBe(false)
    expect(computeGate({ ...entry, head: GROUP_SHA }, sel(['engineering'])).pass).toBe(false)
  })
})
