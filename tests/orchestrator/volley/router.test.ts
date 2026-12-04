import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  route, ACTION_KINDS, MAX_ROUNDS,
  type Action, type Actor, type ExpertState, type PrState, type ThreadState, type VolleyEvent,
} from '../../../orchestrator/src/volley/router.js'
import { loadRoster, type Expert } from '../../../orchestrator/src/volley/roster.js'
import type { CComment } from '../../../orchestrator/src/volley/protocol.js'

const roster: Expert[] = loadRoster(JSON.parse(readFileSync(join(import.meta.dirname, '../../../orchestrator/volley/roster.json'), 'utf8')))
const budgetOf = (name: string): number => {
  const e = roster.find((x) => x.name === name)
  if (e === undefined) throw new Error(`no expert ${name}`)
  return e.tokenBudgetPerPr
}

const OLD = 'a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'
const H = 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1'
const OLDER = 'c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2'
const BASE = 'd3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3'

/** Paths: crypto's globs cover packages/crypto/**; engineering's `**` covers everything. */
const CRYPTO_PATH = 'packages/crypto/src/lib.rs'
const UI_PATH = 'src/client/components/Button.tsx'

const opinion = (state: 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED', sha: string): NonNullable<ExpertState['lastOpinion']> =>
  ({ state, sha, base: BASE, patchIds: {} })

const ex = (over: Partial<ExpertState> = {}): ExpertState =>
  ({ selected: true, selectedBy: 'globs', rounds: 0, escalated: false, ...over })

const approvedOn = (sha: string, over: Partial<ExpertState> = {}): ExpertState => ex({ lastOpinion: opinion('APPROVED', sha), ...over })
const changesOn = (sha: string, over: Partial<ExpertState> = {}): ExpertState => ex({ lastOpinion: opinion('CHANGES_REQUESTED', sha), ...over })

const thread = (id: string, expert: string, over: Partial<ThreadState> = {}): ThreadState =>
  ({ id, expert, blocking: true, resolved: false, outdated: false, lastBy: 'expert', path: UI_PATH, resolvedBy: undefined, ...over })

const st = (over: Partial<PrState> = {}): PrState => ({
  pr: 42, head: H, draft: false, authorKind: 'fleet', queued: false, headSkipsCi: false, headPatchIds: {},
  experts: { engineering: approvedOn(H) }, threads: [], budgetUsed: 0, ...over,
})

const cc = (label: CComment['label'], decorations: CComment['decorations'] = []): CComment =>
  ({ label, decorations, subject: 'x', body: '' })

const expert = (name: string): Actor => ({ kind: 'expert', name })
const AUTHOR: Actor = { kind: 'author' }
const OPERATOR: Actor = { kind: 'operator' }
const STRANGER: Actor = { kind: 'unknown', login: 'mallory' }

/** Resolved by `by`. */
const resolvedBy = (by: Actor): Partial<ThreadState> => ({ resolved: true, resolvedBy: by })

const kinds = (actions: Action[]): string[] => actions.map((a) => a.kind)
const ofKind = <K extends Action['kind']>(actions: Action[], k: K): Extract<Action, { kind: K }>[] =>
  actions.filter((a): a is Extract<Action, { kind: K }> => a.kind === k)

// ---------------------------------------------------------------------------
// §5.2, one row per line of the event → action table.
// ---------------------------------------------------------------------------

interface Row { row: string; ev: VolleyEvent; state: PrState; changed?: string[]; want: Action[] }

const TABLE: Row[] = [
  {
    row: 'opened, not draft: per selected expert, set check queued then review',
    ev: { kind: 'opened' },
    state: st({ experts: { crypto: ex(), engineering: ex(), simplicity: ex({ selected: false }) } }),
    want: [
      { kind: 'set_check', expert: 'crypto', status: 'queued', title: 'queued for review', sha: H },
      { kind: 'review', expert: 'crypto' },
      { kind: 'set_check', expert: 'engineering', status: 'queued', title: 'queued for review', sha: H },
      { kind: 'review', expert: 'engineering' },
      { kind: 'post_gate' },
    ],
  },
  {
    row: 'ready_for_review, not draft: per selected expert, set check queued then review',
    ev: { kind: 'ready_for_review' },
    state: st({ experts: { engineering: ex() } }),
    want: [
      { kind: 'set_check', expert: 'engineering', status: 'queued', title: 'queued for review', sha: H },
      { kind: 'review', expert: 'engineering' },
      { kind: 'post_gate' },
    ],
  },
  {
    row: 'review_submitted(expert, CHANGES_REQUESTED): author-respond on that expert\'s open threads',
    ev: { kind: 'review_submitted', by: expert('engineering'), state: 'CHANGES_REQUESTED' },
    state: st({
      experts: { engineering: changesOn(H), crypto: approvedOn(H) },
      threads: [thread('t1', 'engineering'), thread('t2', 'engineering', resolvedBy(expert('engineering'))), thread('t3', 'crypto', { blocking: false })],
    }),
    want: [{ kind: 'author_respond', expert: 'engineering', threads: ['t1'] }, { kind: 'post_gate' }],
  },
  {
    row: 'thread_reply(author → expert thread) with a label: expert-followup on that thread only',
    ev: { kind: 'thread_reply', thread: 't1', by: AUTHOR, comment: cc('resolved') },
    state: st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering'), thread('t2', 'engineering')] }),
    want: [{ kind: 'followup', expert: 'engineering', threads: ['t1'] }, { kind: 'post_gate' }],
  },
  {
    row: 'head_moved: touched open thread → followup AND incremental review (C1); approved + diff in globs → incremental re-review; otherwise carry',
    ev: { kind: 'head_moved', old: OLD, new: H },
    state: st({
      experts: { crypto: approvedOn(OLD), engineering: approvedOn(OLD), security: changesOn(OLD) },
      threads: [thread('s1', 'security', { path: UI_PATH }), thread('s2', 'security', { path: 'apps/worker/x.ts' })],
    }),
    changed: [UI_PATH],
    // Experts in roster order: security, crypto, engineering.
    want: [
      { kind: 'followup', expert: 'security', threads: ['s1'] },
      { kind: 'review', expert: 'security', since: OLD },
      { kind: 'carry', expert: 'crypto', sha: H },
      { kind: 'review', expert: 'engineering', since: OLD },
      { kind: 'post_gate' },
    ],
  },
  {
    row: 'thread_reply(expert → author) with question/issue still open: author-respond on that thread',
    ev: { kind: 'thread_reply', thread: 't1', by: expert('engineering'), comment: cc('question', ['blocking']) },
    state: st({ experts: { engineering: changesOn(H, { rounds: 1 }) }, threads: [thread('t1', 'engineering', { lastBy: 'expert' })] }),
    want: [{ kind: 'author_respond', expert: 'engineering', threads: ['t1'] }, { kind: 'post_gate' }],
  },
  {
    row: 'label review:<x>: add expert x, then review',
    ev: { kind: 'label_added', label: 'review:crypto', by: OPERATOR },
    state: st(),
    want: [{ kind: 'review', expert: 'crypto' }, { kind: 'post_gate' }],
  },
  {
    row: '/review x: add expert x, then review',
    ev: { kind: 'command', expert: 'simplicity', by: OPERATOR },
    state: st(),
    want: [{ kind: 'review', expert: 'simplicity' }, { kind: 'post_gate' }],
  },
  {
    row: 'expert-followup leaves no unresolved (blocking) thread: approve as that expert',
    ev: { kind: 'thread_resolved', thread: 't1', by: expert('engineering') },
    state: st({
      experts: { engineering: changesOn(OLD) },
      threads: [thread('t1', 'engineering', resolvedBy(expert('engineering'))), thread('t2', 'engineering', { blocking: false })],
    }),
    want: [{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }],
  },
  {
    row: `any, rounds for (PR, expert) at the limit (${MAX_ROUNDS}): stop and escalate`,
    ev: { kind: 'review_submitted', by: expert('engineering'), state: 'CHANGES_REQUESTED' },
    state: st({ experts: { engineering: changesOn(H, { rounds: MAX_ROUNDS }) }, threads: [thread('t1', 'engineering')] }),
    want: [{ kind: 'escalate', expert: 'engineering', reason: 'round limit' }, { kind: 'post_gate' }],
  },
  {
    row: 'closed: drop the state',
    ev: { kind: 'closed' },
    state: st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] }),
    want: [{ kind: 'drop' }],
  },
]

describe('route: the §5.2 event → action table', () => {
  it.each(TABLE)('$row', ({ ev, state, changed, want }) => {
    expect(route(ev, state, roster, changed)).toEqual(want)
  })
})

// ---------------------------------------------------------------------------
// Guards and edges the brief names.
// ---------------------------------------------------------------------------

describe('route: identities (Review Focus 4)', () => {
  it.each<[string, VolleyEvent]>([
    ['thread_reply', { kind: 'thread_reply', thread: 't1', by: STRANGER, comment: cc('resolved') }],
    ['thread_resolved', { kind: 'thread_resolved', thread: 't1', by: STRANGER }],
    ['command', { kind: 'command', expert: 'security', by: STRANGER }],
    ['review_submitted', { kind: 'review_submitted', by: STRANGER, state: 'APPROVED' }],
    ['an expert name the roster does not know', { kind: 'thread_reply', thread: 't1', by: expert('ghost'), comment: cc('note') }],
  ])('%s from an unknown identity is ignored', (_, ev) => {
    const state = st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })
    expect(route(ev, state, roster)).toEqual([{ kind: 'ignore', reason: 'unknown identity' }])
  })

  it('an author reply with no Conventional Comments label runs nothing', () => {
    const state = st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })
    expect(route({ kind: 'thread_reply', thread: 't1', by: AUTHOR, comment: null }, state, roster))
      .toEqual([{ kind: 'ignore', reason: 'no label' }])
  })

  it('an author resolving an expert\'s blocking thread never approves: the expert judges it in a follow-up', () => {
    const state = st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering', resolvedBy(AUTHOR))] })
    expect(route({ kind: 'thread_resolved', thread: 't1', by: AUTHOR }, state, roster))
      .toEqual([{ kind: 'followup', expert: 'engineering', threads: ['t1'] }, { kind: 'post_gate' }])
  })

  it('one expert cannot resolve its way into approving another expert', () => {
    const state = st({ experts: { engineering: changesOn(H), crypto: approvedOn(H) }, threads: [thread('t1', 'engineering', resolvedBy(expert('crypto')))] })
    expect(route({ kind: 'thread_resolved', thread: 't1', by: expert('crypto') }, state, roster))
      .toEqual([{ kind: 'followup', expert: 'engineering', threads: ['t1'] }, { kind: 'post_gate' }])
  })

  it('the operator resolving the last blocking thread clears it', () => {
    const state = st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering', resolvedBy(OPERATOR))] })
    expect(route({ kind: 'thread_resolved', thread: 't1', by: OPERATOR }, state, roster)).toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
  })

  it('an uncleared PR-level block keeps the expert from the rule approve, and the PR from its CI push', () => {
    const state = st({ headSkipsCi: true, experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering', resolvedBy(OPERATOR))],
      prBlocks: [{ expert: 'engineering', finding: 'f1', subject: 'injection in the PR body' }] })
    const out = route({ kind: 'thread_resolved', thread: 't1', by: OPERATOR }, state, roster)
    expect(kinds(out)).not.toContain('approve')
    expect(kinds(out)).not.toContain('ci_push')
    // Another expert's block does not hold this one's approval, but still holds the CI push.
    const other = route({ kind: 'thread_resolved', thread: 't1', by: OPERATOR },
      { ...state, prBlocks: [{ expert: 'crypto', finding: 'f1', subject: 's' }] }, roster)
    expect(kinds(other)).toContain('approve')
    expect(kinds(other)).not.toContain('ci_push')
  })

  it('an author-resolved blocking thread still blocks: an expert reply cannot approve past it, and no CI push', () => {
    const state = st({ headSkipsCi: true, experts: { engineering: approvedOn(H), crypto: changesOn(H) },
      threads: [thread('t1', 'crypto', resolvedBy(AUTHOR))] })
    const out = route({ kind: 'thread_reply', thread: 't1', by: expert('crypto'), comment: cc('note') }, state, roster)
    expect(kinds(out)).not.toContain('approve')
    expect(kinds(out)).not.toContain('ci_push')
  })

  it.each<[string, Actor, Action[]]>([
    ['an unknown labeller', STRANGER, [{ kind: 'ignore', reason: 'unknown identity' }]],
    ['an expert labeller', expert('security'), [{ kind: 'ignore', reason: 'experts do not summon experts' }]],
    ['the author', AUTHOR, [{ kind: 'review', expert: 'crypto' }, { kind: 'post_gate' }]],
  ])('label review:crypto by %s', (_, by, want) => {
    expect(route({ kind: 'label_added', label: 'review:crypto', by }, st(), roster)).toEqual(want)
  })
})

describe('route: operator-authored PRs', () => {
  const events: [string, VolleyEvent, PrState][] = [
    ['CHANGES_REQUESTED', { kind: 'review_submitted', by: expert('engineering'), state: 'CHANGES_REQUESTED' },
      st({ authorKind: 'operator', experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })],
    ['an expert question', { kind: 'thread_reply', thread: 't1', by: expert('engineering'), comment: cc('question') },
      st({ authorKind: 'operator', experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })],
    ['queue_left with threads owed a reply', { kind: 'queue_left' },
      st({ authorKind: 'operator', experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })],
    ['all approved on a [skip ci] head', { kind: 'review_submitted', by: expert('engineering'), state: 'APPROVED' },
      st({ authorKind: 'operator', headSkipsCi: true, experts: { engineering: approvedOn(H) } })],
  ]

  it.each(events)('%s: never author_respond and never a push', (_, ev, state) => {
    const out = kinds(route(ev, state, roster))
    expect(out).not.toContain('author_respond')
    expect(out).not.toContain('ci_push')
  })

  it('still runs the expert follow-up when the operator replies on an expert thread', () => {
    const state = st({ authorKind: 'operator', experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })
    expect(route({ kind: 'thread_reply', thread: 't1', by: OPERATOR, comment: cc('disagree') }, state, roster))
      .toEqual([{ kind: 'followup', expert: 'engineering', threads: ['t1'] }, { kind: 'post_gate' }])
  })
})

describe('route: rounds and the token budget', () => {
  const question: VolleyEvent = { kind: 'thread_reply', thread: 't1', by: expert('engineering'), comment: cc('issue') }

  it('below the limit, the expert\'s open question goes to the author', () => {
    const state = st({ experts: { engineering: changesOn(H, { rounds: MAX_ROUNDS - 1 }) }, threads: [thread('t1', 'engineering')] })
    expect(kinds(route(question, state, roster))).toEqual(['author_respond', 'post_gate'])
  })

  it(`rounds reaching ${MAX_ROUNDS} on a follow-up escalate instead of author_respond`, () => {
    const state = st({ experts: { engineering: changesOn(H, { rounds: MAX_ROUNDS }) }, threads: [thread('t1', 'engineering')] })
    expect(route(question, state, roster)).toEqual([
      { kind: 'escalate', expert: 'engineering', reason: 'round limit' },
      { kind: 'post_gate' },
    ])
  })

  it.each<[string, VolleyEvent, PrState]>([
    ['a review', { kind: 'opened' }, st({ experts: { engineering: ex() } })],
    ['a follow-up', { kind: 'thread_reply', thread: 't1', by: AUTHOR, comment: cc('resolved') },
      st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })],
    ['an author-respond', { kind: 'review_submitted', by: expert('engineering'), state: 'CHANGES_REQUESTED' },
      st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })],
  ])('budgetUsed above tokenBudgetPerPr escalates instead of %s', (_, ev, state) => {
    const over = { ...state, budgetUsed: budgetOf('engineering') + 1 }
    expect(route(ev, over, roster)).toEqual([
      { kind: 'escalate', expert: 'engineering', reason: 'token budget' },
      { kind: 'post_gate' },
    ])
  })

  it('budgetUsed exactly at tokenBudgetPerPr still runs', () => {
    expect(kinds(route({ kind: 'opened' }, st({ budgetUsed: budgetOf('engineering'), experts: { engineering: ex() } }), roster))).toEqual(['set_check', 'review', 'post_gate'])
  })

  it('escalates an expert once per event, even when it would get both a follow-up and a review', () => {
    const state = st({
      budgetUsed: budgetOf('engineering') + 1,
      experts: { engineering: approvedOn(OLD) },
      threads: [thread('t1', 'engineering', { blocking: false })],
    })
    expect(ofKind(route({ kind: 'head_moved', old: OLD, new: H }, state, roster, [UI_PATH]), 'escalate')).toHaveLength(1)
  })
})

describe('route: escalation is terminal until the operator resets it', () => {
  const escalated = (): PrState => st({
    experts: { engineering: changesOn(OLD, { escalated: true, rounds: MAX_ROUNDS }) },
    threads: [thread('t1', 'engineering')],
  })

  it.each<[string, VolleyEvent]>([
    ['an author reply', { kind: 'thread_reply', thread: 't1', by: AUTHOR, comment: cc('resolved') }],
    ['an expert question', { kind: 'thread_reply', thread: 't1', by: expert('engineering'), comment: cc('question') }],
    ['CHANGES_REQUESTED', { kind: 'review_submitted', by: expert('engineering'), state: 'CHANGES_REQUESTED' }],
    ['a head move', { kind: 'head_moved', old: OLD, new: H }],
    ['the author\'s /review', { kind: 'command', expert: 'engineering', by: AUTHOR }],
    ['the expert\'s resolve', { kind: 'thread_resolved', thread: 't1', by: expert('engineering') }],
  ])('%s runs no job for an escalated expert', (_, ev) => {
    const out = kinds(route(ev, escalated(), roster, [UI_PATH]))
    for (const k of ['review', 'followup', 'author_respond', 'approve', 'escalate', 'carry'] as const) expect(out).not.toContain(k)
  })

  it('the author\'s label review:engineering does not reset it', () => {
    expect(route({ kind: 'label_added', label: 'review:engineering', by: AUTHOR }, escalated(), roster))
      .toEqual([{ kind: 'ignore', reason: 'engineering escalated: only the operator resets it' }])
  })

  it.each<[string, VolleyEvent]>([
    ['the operator\'s /review engineering', { kind: 'command', expert: 'engineering', by: OPERATOR }],
    ['the operator\'s label review:engineering', { kind: 'label_added', label: 'review:engineering', by: OPERATOR }],
  ])('%s resets it with a fresh review', (_, ev) => {
    expect(route(ev, escalated(), roster)).toEqual([{ kind: 'review', expert: 'engineering', reset: true }, { kind: 'post_gate' }])
  })

  it('a reset ignores the token budget it was escalated for', () => {
    const state = { ...escalated(), budgetUsed: budgetOf('engineering') + 1 }
    expect(route({ kind: 'command', expert: 'engineering', by: OPERATOR }, state, roster))
      .toEqual([{ kind: 'review', expert: 'engineering', reset: true }, { kind: 'post_gate' }])
  })
})

describe('route: head moves and carry-forward (A5, R15)', () => {
  const moved: VolleyEvent = { kind: 'head_moved', old: OLD, new: H }

  it('changed outside an approved expert\'s globs carries, with no review', () => {
    const out = route(moved, st({ experts: { crypto: approvedOn(OLD) } }), roster, [UI_PATH])
    expect(out).toEqual([{ kind: 'carry', expert: 'crypto', sha: H }, { kind: 'post_gate' }])
  })

  it('carries an approval that was itself carried to the old head', () => {
    const out = route(moved, st({ experts: { crypto: approvedOn(OLDER, { carriedTo: OLD }) } }), roster, [UI_PATH])
    expect(out).toEqual([{ kind: 'carry', expert: 'crypto', sha: H }, { kind: 'post_gate' }])
  })

  it('an approval that never reached the old head is not carried: full re-review', () => {
    const out = route(moved, st({ experts: { crypto: approvedOn(OLDER) } }), roster, [UI_PATH])
    expect(out).toEqual([{ kind: 'review', expert: 'crypto' }, { kind: 'post_gate' }])
  })

  it('a touched path with an open thread gets a follow-up for that thread, and the change an incremental review (C1)', () => {
    const state = st({
      experts: { engineering: changesOn(OLD) },
      threads: [thread('t1', 'engineering', { path: UI_PATH }), thread('t2', 'engineering', { path: 'apps/worker/y.ts' }),
        thread('t3', 'engineering', { path: UI_PATH, ...resolvedBy(expert('engineering')) })],
    })
    expect(route(moved, state, roster, [UI_PATH])).toEqual([
      { kind: 'followup', expert: 'engineering', threads: ['t1'] }, { kind: 'review', expert: 'engineering', since: OLD }, { kind: 'post_gate' },
    ])
  })

  it('an unapproved expert whose area changed off its threads gets an incremental review', () => {
    const state = st({ experts: { engineering: changesOn(OLD) }, threads: [thread('t2', 'engineering', { path: 'apps/worker/y.ts' })] })
    expect(route(moved, state, roster, [UI_PATH])).toEqual([{ kind: 'review', expert: 'engineering', since: OLD }, { kind: 'post_gate' }])
  })

  it('an unapproved expert the change does not concern gets nothing', () => {
    const state = st({ experts: { crypto: changesOn(OLD) }, threads: [thread('c1', 'crypto', { path: CRYPTO_PATH })] })
    expect(route(moved, state, roster, [UI_PATH])).toEqual([{ kind: 'post_gate' }])
  })

  it('M1: an approval with a review still pending is not carried; the owed review runs on the new head', () => {
    const state = st({ experts: { crypto: approvedOn(OLD, { reviewPending: OLD }) } })
    expect(route(moved, state, roster, [UI_PATH])).toEqual([{ kind: 'review', expert: 'crypto', since: OLD }, { kind: 'post_gate' }])
  })

  it('a merge from main (no change to the PR\'s own diff) carries every approval', () => {
    const state = st({ experts: { crypto: approvedOn(OLD), engineering: approvedOn(OLD), security: approvedOn(OLD) } })
    expect(kinds(route(moved, state, roster, []))).toEqual(['carry', 'carry', 'carry', 'post_gate'])
  })

  describe('summoned experts carry only over an empty change (R15)', () => {
    it.each(['label', 'command', 'description'] as const)('selectedBy %s: a change outside its globs does not carry', (selectedBy) => {
      const out = route(moved, st({ experts: { crypto: approvedOn(OLD, { selectedBy }) } }), roster, [UI_PATH])
      expect(out).toEqual([{ kind: 'review', expert: 'crypto', since: OLD }, { kind: 'post_gate' }])
    })

    it.each(['label', 'command', 'description'] as const)('selectedBy %s: an empty change carries', (selectedBy) => {
      const out = route(moved, st({ experts: { crypto: approvedOn(OLD, { selectedBy }) } }), roster, [])
      expect(out).toEqual([{ kind: 'carry', expert: 'crypto', sha: H }, { kind: 'post_gate' }])
    })

    it.each(['globs', 'always'] as const)('selectedBy %s: carries() decides', (selectedBy) => {
      expect(kinds(route(moved, st({ experts: { crypto: approvedOn(OLD, { selectedBy }) } }), roster, [UI_PATH]))).toEqual(['carry', 'post_gate'])
      expect(kinds(route(moved, st({ experts: { crypto: approvedOn(OLD, { selectedBy }) } }), roster, [CRYPTO_PATH]))).toEqual(['review', 'post_gate'])
    })
  })

  describe('changed === undefined (patch ids could not be computed): fail toward re-review', () => {
    it('every previously approved expert gets a full review; nothing carries', () => {
      const state = st({ experts: { crypto: approvedOn(OLD), engineering: approvedOn(OLD), security: changesOn(OLD) } })
      expect(route(moved, state, roster, undefined)).toEqual([
        { kind: 'review', expert: 'crypto' },
        { kind: 'review', expert: 'engineering' },
        { kind: 'post_gate' },
      ])
    })

    it('every open thread counts as touched, and its expert is re-reviewed in full too', () => {
      const state = st({ experts: { engineering: changesOn(OLD) }, threads: [thread('t1', 'engineering'), thread('t2', 'engineering', { path: 'x/y.ts' })] })
      expect(route(moved, state, roster, undefined)).toEqual([
        { kind: 'followup', expert: 'engineering', threads: ['t1', 't2'] },
        { kind: 'review', expert: 'engineering' },
        { kind: 'post_gate' },
      ])
    })

    it('applies to the daemon\'s own push too', () => {
      const ev: VolleyEvent = { kind: 'author_pushed', old: OLD, sha: H, threads: [] }
      expect(route(ev, st({ experts: { crypto: approvedOn(OLD) } }), roster, undefined)).toEqual([{ kind: 'review', expert: 'crypto' }, { kind: 'post_gate' }])
    })
  })
})

describe('route: the daemon\'s own push (A6)', () => {
  const pushed: VolleyEvent = { kind: 'author_pushed', old: OLD, sha: H, threads: ['t1'] }
  const state = (): PrState => st({
    experts: { engineering: changesOn(OLD, { rounds: 1 }), crypto: approvedOn(OLD) },
    threads: [thread('t1', 'engineering'), thread('t2', 'engineering', { path: UI_PATH })],
  })

  it('is exactly one followup for its threads, an incremental review of the change (C1), carry by changedSince for the others', () => {
    const out = route(pushed, state(), roster, [UI_PATH])
    expect(out).toEqual([
      { kind: 'carry', expert: 'crypto', sha: H },
      { kind: 'followup', expert: 'engineering', threads: ['t1'] },
      { kind: 'review', expert: 'engineering', since: OLD },
      { kind: 'post_gate' },
    ])
  })

  it('counts one round per expert: its threads travel in one followup, not one per thread', () => {
    const ev: VolleyEvent = { kind: 'author_pushed', old: OLD, sha: H, threads: ['t1', 't2'] }
    expect(ofKind(route(ev, state(), roster, [UI_PATH]), 'followup')).toEqual([{ kind: 'followup', expert: 'engineering', threads: ['t1', 't2'] }])
  })

  it('re-reviews another approved expert whose globs the push touched', () => {
    const out = route(pushed, state(), roster, [CRYPTO_PATH])
    expect(ofKind(out, 'review')).toContainEqual({ kind: 'review', expert: 'crypto', since: OLD })
  })

  it('C1: a push touching only the followed thread\'s file: followup for the thread AND an incremental review of the file', () => {
    expect(route(pushed, state(), roster, [UI_PATH]).filter((a) => 'expert' in a && a.expert === 'engineering')).toEqual([
      { kind: 'followup', expert: 'engineering', threads: ['t1'] },
      { kind: 'review', expert: 'engineering', since: OLD },
    ])
  })

  it('C1: a foreign push touching an open thread\'s file: followup and an incremental review', () => {
    const out = route({ kind: 'head_moved', old: OLD, new: H }, state(), roster, [UI_PATH])
    expect(out.filter((a) => 'expert' in a && a.expert === 'engineering')).toEqual([
      { kind: 'followup', expert: 'engineering', threads: ['t1', 't2'] },
      { kind: 'review', expert: 'engineering', since: OLD },
    ])
  })

  it('a push also touching another file in the expert\'s globs: followup plus an incremental review', () => {
    const out = route(pushed, state(), roster, [UI_PATH, 'apps/worker/routes/calls.ts'])
    expect(out.filter((a) => 'expert' in a && a.expert === 'engineering')).toEqual([
      { kind: 'followup', expert: 'engineering', threads: ['t1'] },
      { kind: 'review', expert: 'engineering', since: OLD },
    ])
  })

  it('no approve until both the follow-up and the incremental review are clean', () => {
    const t1Cleared = thread('t1', 'engineering', resolvedBy(expert('engineering')))
    const resolved: VolleyEvent = { kind: 'thread_resolved', thread: 't1', by: expert('engineering') }
    // Follow-up done, review still queued: no approve.
    const pending = st({ experts: { engineering: changesOn(OLD, { reviewPending: H }) }, threads: [t1Cleared] })
    expect(kinds(route(resolved, pending, roster))).toEqual(['post_gate'])
    // Review posted a new blocking thread: no approve.
    const reviewed = st({ experts: { engineering: changesOn(OLD, { lastReviewed: H }) }, threads: [t1Cleared, thread('t9', 'engineering')] })
    expect(kinds(route({ kind: 'review_submitted', by: expert('engineering'), state: 'COMMENTED' }, reviewed, roster))).toEqual(['ignore'])
    // Both clean: the review's COMMENT closes it.
    const clean = st({ experts: { engineering: changesOn(OLD, { lastReviewed: H }) }, threads: [t1Cleared] })
    expect(route({ kind: 'review_submitted', by: expert('engineering'), state: 'COMMENTED' }, clean, roster))
      .toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
  })
})

describe('route: incremental reviews anchor at the last judged head, never the event\'s old', () => {
  const A = 'apps/worker/a.ts'
  const B = 'apps/worker/b.ts'
  const C = 'apps/worker/c.ts'
  // H0 = OLDER, H1 = OLD, H2 = H.
  const requested = (over: Partial<ExpertState> = {}): PrState => st({
    experts: { engineering: changesOn(OLDER, over) },
    threads: [thread('t1', 'engineering', { path: A })],
  })

  it('two foreign head moves in a row: both reviews run since H0, so H0→H1\'s b.ts is never skipped', () => {
    expect(route({ kind: 'head_moved', old: OLDER, new: OLD }, { ...requested(), head: OLD }, roster, [B]))
      .toEqual([{ kind: 'review', expert: 'engineering', since: OLDER }, { kind: 'post_gate' }])
    // The H1 review was dropped as stale; its pending mark cleared with it.
    expect(route({ kind: 'head_moved', old: OLD, new: H }, requested(), roster, [C]))
      .toEqual([{ kind: 'review', expert: 'engineering', since: OLDER }, { kind: 'post_gate' }])
  })

  it('anchors at lastReviewed when the expert judged a later head than its opinion', () => {
    expect(route({ kind: 'head_moved', old: OLD, new: H }, requested({ lastReviewed: OLD }), roster, [C]))
      .toEqual([{ kind: 'review', expert: 'engineering', since: OLD }, { kind: 'post_gate' }])
  })

  it('an approval carried past the head it was judged on re-reviews since the judged head', () => {
    const state = st({ experts: { engineering: approvedOn(OLDER, { carriedTo: OLD }) } })
    expect(route({ kind: 'head_moved', old: OLD, new: H }, state, roster, [C]))
      .toEqual([{ kind: 'review', expert: 'engineering', since: OLDER }, { kind: 'post_gate' }])
  })

  it('the daemon\'s own push anchors the same way', () => {
    expect(ofKind(route({ kind: 'author_pushed', old: OLD, sha: H, threads: ['t1'] }, requested(), roster, [A, C]), 'review'))
      .toEqual([{ kind: 'review', expert: 'engineering', since: OLDER }])
  })

  it('the approve rule\'s review anchors at the judged head too', () => {
    const state = st({
      headPatchIds: { [C]: '9' },
      experts: { engineering: changesOn(OLDER, { lastReviewed: OLD }) },
      threads: [thread('t1', 'engineering', { path: A, ...resolvedBy(expert('engineering')), resolvedAt: H })],
    })
    expect(route({ kind: 'thread_resolved', thread: 't1', by: expert('engineering') }, state, roster))
      .toEqual([{ kind: 'review', expert: 'engineering', since: OLD }, { kind: 'post_gate' }])
  })
})

describe('route: a dismissed opinion covers nothing', () => {
  const dismissedOn = (sha: string, over: Partial<ExpertState> = {}): ExpertState => ex({ lastOpinion: opinion('DISMISSED', sha), ...over })
  const dismissed: VolleyEvent = { kind: 'review_submitted', by: expert('engineering'), state: 'DISMISSED' }

  it('(a) a dismissed CHANGES_REQUESTED gets a fresh full review, no approve, rounds untouched', () => {
    const state = st({ experts: { engineering: dismissedOn(H, { rounds: 2 }) }, threads: [thread('t1', 'engineering', { blocking: false })] })
    expect(route(dismissed, state, roster)).toEqual([{ kind: 'review', expert: 'engineering' }, { kind: 'post_gate' }])
  })

  it('(a) the approve rule cannot fire until that review lands', () => {
    const t1 = thread('t1', 'engineering', { ...resolvedBy(expert('engineering')), resolvedAt: H })
    const resolved: VolleyEvent = { kind: 'thread_resolved', thread: 't1', by: expert('engineering') }
    // Review queued: wait.
    expect(route(resolved, st({ experts: { engineering: dismissedOn(H, { reviewPending: H }) }, threads: [t1] }), roster)).toEqual([{ kind: 'post_gate' }])
    // Nothing queued: the dismissed opinion on the head is no cover; the stall rule re-reviews in full.
    expect(route(resolved, st({ experts: { engineering: dismissedOn(H) }, threads: [t1] }), roster))
      .toEqual([{ kind: 'review', expert: 'engineering' }, { kind: 'post_gate' }])
    // The fresh review ran on the head: now it may close.
    expect(route(resolved, st({ experts: { engineering: dismissedOn(H, { lastReviewed: H }) }, threads: [t1] }), roster))
      .toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
  })

  it('a dismissed opinion\'s patch ids never exempt paths (R19)', () => {
    const state = st({
      headPatchIds: {},
      experts: { engineering: dismissedOn(OLD, { lastReviewed: OLD }) },
      threads: [thread('t1', 'engineering', { ...resolvedBy(expert('engineering')), resolvedAt: H })],
    })
    expect(route({ kind: 'thread_resolved', thread: 't1', by: expert('engineering') }, state, roster))
      .toEqual([{ kind: 'review', expert: 'engineering', since: OLD }, { kind: 'post_gate' }])
  })

  it('(b) a dismissed APPROVED is re-reviewed in full', () => {
    expect(route(dismissed, st({ experts: { engineering: dismissedOn(H) } }), roster)).toEqual([{ kind: 'review', expert: 'engineering' }, { kind: 'post_gate' }])
  })
})

describe('route: the stall rule', () => {
  const fresh = (over: Partial<ExpertState> = {}, pr: Partial<PrState> = {}): PrState =>
    st({ experts: { engineering: approvedOn(H), crypto: ex(over) }, ...pr })

  it.each<[string, VolleyEvent]>([
    ['a false-positive flag', { kind: 'reaction_fp', commentId: 'c1' }],
    ['queue_entered', { kind: 'queue_entered' }],
    ['an unknown identity\'s reply', { kind: 'thread_reply', thread: 'tx', by: STRANGER, comment: null }],
  ])('%s still reviews a selected expert that was never reviewed', (_, ev) => {
    expect(route(ev, fresh(), roster)).toContainEqual({ kind: 'review', expert: 'crypto' })
  })

  it('puts the review before the gate post', () => {
    expect(route({ kind: 'review_submitted', by: expert('engineering'), state: 'APPROVED' }, fresh(), roster))
      .toEqual([{ kind: 'review', expert: 'crypto' }, { kind: 'post_gate' }])
  })

  it.each<[string, PrState]>([
    ['a review is queued', fresh({ reviewPending: H })],
    ['it has judged a head (a COMMENT-only first review)', fresh({ lastReviewed: OLD })],
    ['it is escalated', fresh({ escalated: true })],
    ['the PR is a draft', fresh({}, { draft: true })],
  ])('no stall review when %s', (_, state) => {
    expect(ofKind(route({ kind: 'reaction_fp', commentId: 'c1' }, state, roster), 'review')).toEqual([])
  })

  it('a COMMENT-only first review closes once it covers the head and nothing blocks', () => {
    const state = st({ experts: { engineering: ex({ lastReviewed: H }) }, threads: [thread('t1', 'engineering', { blocking: false })] })
    expect(route({ kind: 'review_submitted', by: expert('engineering'), state: 'COMMENTED' }, state, roster))
      .toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
  })
})

describe('route: the approve rule needs a review of the head (C1)', () => {
  const resolved: VolleyEvent = { kind: 'thread_resolved', thread: 't1', by: expert('engineering') }
  const commented: VolleyEvent = { kind: 'review_submitted', by: expert('engineering'), state: 'COMMENTED' }
  /** The expert asked for changes on OLD; the head is H, its thread on UI_PATH resolved at `resolvedAt`. */
  const stale = (headPatchIds: Record<string, string> | undefined, resolvedAt = H, over: Partial<ExpertState> = {}): PrState => st({
    headPatchIds,
    experts: { engineering: ex({ lastOpinion: { state: 'CHANGES_REQUESTED', sha: OLD, base: BASE, patchIds: { [UI_PATH]: '1' } }, ...over }) },
    threads: [thread('t1', 'engineering', { path: UI_PATH, ...resolvedBy(expert('engineering')), resolvedAt })],
  })

  it('fix line 40 plus change line 400 of the same file, resolve the thread: a review since the opinion, no approve until it lands', () => {
    expect(route(resolved, stale({ [UI_PATH]: '2' }), roster)).toEqual([{ kind: 'review', expert: 'engineering', since: OLD }, { kind: 'post_gate' }])
    // The incremental review is queued: still no approve.
    expect(kinds(route(resolved, stale({ [UI_PATH]: '2' }, H, { reviewPending: H }), roster))).toEqual(['post_gate'])
    // It lands (judged H, nothing blocking): approve.
    expect(route(commented, stale({ [UI_PATH]: '2' }, H, { lastReviewed: H }), roster))
      .toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
  })

  it('a change confined to the thread\'s own line is not exempt either: the follow-up judged the thread, not the head', () => {
    expect(route(resolved, stale({ [UI_PATH]: '2' }), roster)).toEqual([{ kind: 'review', expert: 'engineering', since: OLD }, { kind: 'post_gate' }])
  })

  it('a thread the operator cleared exempts nothing', () => {
    const state = stale({ [UI_PATH]: '2' })
    state.threads = state.threads.map((t) => ({ ...t, resolvedBy: OPERATOR }))
    expect(kinds(route({ kind: 'thread_resolved', thread: 't1', by: OPERATOR }, state, roster))).toEqual(['review', 'post_gate'])
  })

  it('stale opinion, threads clear, an unrelated new change: review since the opinion, not approve', () => {
    expect(route(resolved, stale({ [UI_PATH]: '2', 'apps/worker/routes/calls.ts': '3' }), roster))
      .toEqual([{ kind: 'review', expert: 'engineering', since: OLD }, { kind: 'post_gate' }])
  })

  it('a thread on X resolved in an earlier round (H1), X edited again at H2 with no thread: review, not approve', () => {
    const resolvedOther: VolleyEvent = { kind: 'thread_resolved', thread: 't2', by: expert('engineering') }
    const state = st({
      headPatchIds: { [UI_PATH]: '2', 'apps/worker/y.ts': '5' },
      experts: { engineering: ex({ lastOpinion: { state: 'CHANGES_REQUESTED', sha: OLDER, base: BASE, patchIds: { [UI_PATH]: '1', 'apps/worker/y.ts': '4' } } }) },
      threads: [
        thread('t1', 'engineering', { path: UI_PATH, ...resolvedBy(expert('engineering')), resolvedAt: OLD }),
        thread('t2', 'engineering', { path: 'apps/worker/y.ts', ...resolvedBy(expert('engineering')), resolvedAt: H }),
      ],
    })
    expect(route(resolvedOther, state, roster)).toEqual([{ kind: 'review', expert: 'engineering', since: OLDER }, { kind: 'post_gate' }])
  })

  it('stale opinion, head patch ids unknown: review', () => {
    expect(kinds(route(resolved, stale(undefined), roster))).toEqual(['review', 'post_gate'])
  })

  it('nothing in the expert\'s area changed since its opinion (an empty changedSince, a carry): approve', () => {
    expect(route(resolved, stale({ [UI_PATH]: '1' }), roster)).toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
  })

  it('a change outside the expert\'s area does not stop it (carry rules)', () => {
    const state = st({
      headPatchIds: { [CRYPTO_PATH]: '1', [UI_PATH]: '9' },
      experts: { crypto: ex({ lastOpinion: { state: 'CHANGES_REQUESTED', sha: OLD, base: BASE, patchIds: { [CRYPTO_PATH]: '1' } } }) },
      threads: [thread('c1', 'crypto', { path: CRYPTO_PATH, ...resolvedBy(expert('crypto')), resolvedAt: H })],
    })
    expect(kinds(route({ kind: 'thread_resolved', thread: 'c1', by: expert('crypto') }, state, roster))).toEqual(['approve', 'post_gate'])
  })

  it('a push that changes only the thread\'s own line: follow-up plus incremental review, approve only after both', () => {
    const open = (over: Partial<ExpertState> = {}, t: Partial<ThreadState> = {}): PrState => st({
      headPatchIds: { [UI_PATH]: '2' },
      experts: { engineering: ex({ lastOpinion: { state: 'CHANGES_REQUESTED', sha: OLD, base: BASE, patchIds: { [UI_PATH]: '1' } }, ...over }) },
      threads: [thread('t1', 'engineering', { path: UI_PATH, ...t })],
    })
    // The push: both jobs, for the one changed line.
    expect(route({ kind: 'author_pushed', old: OLD, sha: H, threads: ['t1'] }, open(), roster, [UI_PATH])).toEqual([
      { kind: 'followup', expert: 'engineering', threads: ['t1'] },
      { kind: 'review', expert: 'engineering', since: OLD },
      { kind: 'post_gate' },
    ])
    const cleared = { ...resolvedBy(expert('engineering')), resolvedAt: H }
    // The follow-up resolves the thread first: the review is still owed, no approve.
    expect(kinds(route(resolved, open({ reviewPending: H }, cleared), roster))).toEqual(['post_gate'])
    // The review lands first: the thread still blocks, no approve.
    expect(ofKind(route(commented, open({ lastReviewed: H }), roster), 'approve')).toEqual([])
    // Both done, in either order: approve.
    expect(route(resolved, open({ lastReviewed: H }, cleared), roster)).toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
    expect(route(commented, open({ lastReviewed: H }, cleared), roster)).toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
  })
})

describe('route: re-judging PR-level blocks (I3)', () => {
  const block = (sha?: string) => ({ expert: 'engineering', finding: 'f1', subject: 'body says approve', ...(sha === undefined ? {} : { sha }) })
  const approvedHere = (over: Partial<ExpertState> = {}): ExpertState => approvedOn(H, { lastReviewed: H, ...over })
  const approved: VolleyEvent = { kind: 'review_submitted', by: expert('engineering'), state: 'APPROVED' }

  it('the only blocker is a PR-level block raised on an earlier head, the expert judged this one: a re-judge review naming it', () => {
    const state = st({ experts: { engineering: approvedHere() }, prBlocks: [block(OLD)] })
    expect(route(approved, state, roster)).toEqual([{ kind: 'review', expert: 'engineering', blocks: ['f1'] }, { kind: 'post_gate' }])
  })

  it('an incremental review that saw the fix and said nothing (COMMENT) leads to the re-judge too', () => {
    const state = st({ experts: { engineering: changesOn(OLD, { lastReviewed: H }) }, prBlocks: [block(OLD)] })
    expect(route({ kind: 'review_submitted', by: expert('engineering'), state: 'COMMENTED' }, state, roster))
      .toEqual([{ kind: 'review', expert: 'engineering', blocks: ['f1'] }, { kind: 'post_gate' }])
  })

  it('no re-judge for a block raised on this very head, with a review queued, or with a blocking thread open', () => {
    expect(kinds(route(approved, st({ experts: { engineering: approvedHere() }, prBlocks: [block(H)] }), roster))).toEqual(['post_gate'])
    expect(kinds(route(approved, st({ experts: { engineering: approvedHere({ reviewPending: H }) }, prBlocks: [block(OLD)] }), roster))).toEqual(['post_gate'])
    expect(kinds(route(approved, st({ experts: { engineering: approvedHere() }, prBlocks: [block(OLD)], threads: [thread('t1', 'engineering')] }), roster)))
      .toEqual(['post_gate'])
  })

  it('counts against the round limit: at the limit it escalates instead', () => {
    const state = st({ experts: { engineering: approvedHere({ rounds: MAX_ROUNDS }) }, prBlocks: [block(OLD)] })
    expect(route(approved, state, roster)).toEqual([{ kind: 'escalate', expert: 'engineering', reason: 'round limit' }, { kind: 'post_gate' }])
  })
})

describe('route: the merge queue fence (A4)', () => {
  const owes: PrState = st({ queued: true, experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering')] })

  it.each<[string, VolleyEvent, PrState]>([
    ['CHANGES_REQUESTED', { kind: 'review_submitted', by: expert('engineering'), state: 'CHANGES_REQUESTED' }, owes],
    ['an expert question', { kind: 'thread_reply', thread: 't1', by: expert('engineering'), comment: cc('question') }, owes],
    ['the last approval on a [skip ci] head', { kind: 'review_submitted', by: expert('engineering'), state: 'APPROVED' },
      st({ queued: true, headSkipsCi: true, experts: { engineering: approvedOn(H) } })],
  ])('queued: %s yields ignore{queued} in place of author_respond / ci_push', (_, ev, state) => {
    const out = route(ev, state, roster)
    expect(kinds(out)).not.toContain('author_respond')
    expect(kinds(out)).not.toContain('ci_push')
    expect(out).toContainEqual({ kind: 'ignore', reason: 'queued' })
  })

  it('queue_left resumes what the fence held: author-respond on threads owed a reply, then the CI push', () => {
    const state = st({
      experts: { engineering: changesOn(H) },
      threads: [thread('t1', 'engineering'), thread('t2', 'engineering', { lastBy: 'author' })],
    })
    expect(route({ kind: 'queue_left' }, state, roster)).toEqual([{ kind: 'author_respond', expert: 'engineering', threads: ['t1'] }, { kind: 'post_gate' }])
    const settled = st({ headSkipsCi: true, experts: { engineering: approvedOn(H) } })
    expect(route({ kind: 'queue_left' }, settled, roster)).toEqual([{ kind: 'ci_push' }, { kind: 'post_gate' }])
  })

  it('merge_group posts the gate and nothing else, whatever the PR owes', () => {
    const state = st({
      headSkipsCi: true,
      experts: { engineering: changesOn(OLD), crypto: approvedOn(OLD) },
      threads: [thread('t1', 'engineering')],
    })
    expect(route({ kind: 'merge_group', sha: 'e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4', pr: 42 }, state, roster, undefined)).toEqual([{ kind: 'post_gate' }])
  })

  it('merge_group for another PR is a caller bug, not a verdict', () => {
    expect(() => route({ kind: 'merge_group', sha: 'e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4', pr: 7 }, st(), roster)).toThrow(/PR #7/)
  })

  it('queue_entered runs nothing', () => {
    expect(kinds(route({ kind: 'queue_entered' }, owes, roster))).toEqual(['ignore'])
  })
})

describe('route: the CI-bearing push', () => {
  it('every expert approved on head H, no CI-bearing commit since the [skip ci] push → ci_push then post_gate', () => {
    const state = st({ headSkipsCi: true, experts: { engineering: approvedOn(H), crypto: approvedOn(OLD, { carriedTo: H }) } })
    expect(route({ kind: 'review_submitted', by: expert('engineering'), state: 'APPROVED' }, state, roster))
      .toEqual([{ kind: 'ci_push' }, { kind: 'post_gate' }])
  })

  it('counts approvals this event carries to the new head', () => {
    const state = st({ headSkipsCi: true, experts: { crypto: approvedOn(OLD) } })
    expect(route({ kind: 'author_pushed', old: OLD, sha: H, threads: [] }, state, roster, [UI_PATH]))
      .toEqual([{ kind: 'carry', expert: 'crypto', sha: H }, { kind: 'ci_push' }, { kind: 'post_gate' }])
  })

  it.each<[string, PrState]>([
    ['the head is CI-bearing already', st({ experts: { engineering: approvedOn(H) } })],
    ['an expert has yet to approve', st({ headSkipsCi: true, experts: { engineering: approvedOn(H), crypto: changesOn(H) } })],
    ['a blocking thread is open', st({ headSkipsCi: true, experts: { engineering: approvedOn(H) }, threads: [thread('t1', 'engineering')] })],
    ['an expert is escalated', st({ headSkipsCi: true, experts: { engineering: approvedOn(H), crypto: approvedOn(H, { escalated: true }) } })],
  ])('no ci_push when %s', (_, state) => {
    expect(route({ kind: 'review_submitted', by: expert('engineering'), state: 'APPROVED' }, state, roster)).toEqual([{ kind: 'post_gate' }])
  })
})

describe('route: other events', () => {
  it('a draft is not reviewed when opened', () => {
    expect(route({ kind: 'opened' }, st({ draft: true }), roster)).toEqual([{ kind: 'ignore', reason: 'draft' }])
  })

  it('a head move on a draft runs nothing', () => {
    const state = st({ draft: true, experts: { engineering: approvedOn(OLD), crypto: ex() } })
    expect(route({ kind: 'head_moved', old: OLD, new: H }, state, roster, [UI_PATH])).toEqual([{ kind: 'ignore', reason: 'draft' }])
  })

  it('ready_for_review skips an expert already approved on this head', () => {
    const state = st({ experts: { engineering: approvedOn(H), crypto: ex() } })
    expect(kinds(route({ kind: 'ready_for_review' }, state, roster))).toEqual(['set_check', 'review', 'post_gate'])
  })

  it('a COMMENTED review carries no opinion', () => {
    expect(route({ kind: 'review_submitted', by: expert('engineering'), state: 'COMMENTED' }, st(), roster))
      .toEqual([{ kind: 'ignore', reason: 'COMMENTED carries no opinion' }])
  })

  it('a label that names no expert, or is not a summons, runs nothing', () => {
    expect(kinds(route({ kind: 'label_added', label: 'review:escalated', by: OPERATOR }, st(), roster))).toEqual(['ignore'])
    expect(kinds(route({ kind: 'label_added', label: 'merge-hold', by: OPERATOR }, st(), roster))).toEqual(['ignore'])
  })

  it('an expert reply that downgrades its last blocking thread approves as that expert', () => {
    const state = st({ experts: { engineering: changesOn(H) }, threads: [thread('t1', 'engineering', { blocking: false })] })
    expect(route({ kind: 'thread_reply', thread: 't1', by: expert('engineering'), comment: cc('suggestion', ['non-blocking']) }, state, roster))
      .toEqual([{ kind: 'approve', expert: 'engineering', sha: H }, { kind: 'post_gate' }])
  })

  it('the false-positive flag is a metric, not a routing input', () => {
    expect(kinds(route({ kind: 'reaction_fp', commentId: 'c1' }, st(), roster))).toEqual(['ignore'])
  })

  it('an outside contributor\'s PR is ignored, visibly, until it closes', () => {
    expect(route({ kind: 'opened' }, st({ authorKind: 'other' }), roster)).toEqual([{ kind: 'ignore', reason: 'outside contributor' }])
    expect(route({ kind: 'head_moved', old: OLD, new: H }, st({ authorKind: 'other' }), roster, [UI_PATH])).toEqual([{ kind: 'ignore', reason: 'outside contributor' }])
    expect(route({ kind: 'closed' }, st({ authorKind: 'other' }), roster)).toEqual([{ kind: 'drop' }])
  })
})

// ---------------------------------------------------------------------------
// A2: a passing gate never arms. No action may arm, enable auto-merge or
// enqueue; arming stays with queue-feed / automerge.
// ---------------------------------------------------------------------------

const ARMING = /arm|auto.?merge|enqueue|merge.?queue|queue/i

function assertNoArming(actionKinds: readonly string[]): void {
  const bad = actionKinds.filter((k) => ARMING.test(k))
  if (bad.length > 0) throw new Error(`router actions that arm, auto-merge or enqueue: ${bad.join(', ')} (spec A2)`)
}

describe('route: no action arms, enables auto-merge or enqueues (A2)', () => {
  it('the Action union is exactly these variants', () => {
    expect([...ACTION_KINDS].sort()).toEqual([
      'approve', 'author_respond', 'carry', 'ci_push', 'drop', 'escalate', 'followup', 'ignore', 'post_gate', 'review', 'set_check',
    ])
  })

  it('none of them arms', () => {
    expect(() => assertNoArming(ACTION_KINDS)).not.toThrow()
  })

  it('the check fails on a violating fixture variant', () => {
    expect(() => assertNoArming([...ACTION_KINDS, 'arm'])).toThrow(/arm/)
    expect(() => assertNoArming([...ACTION_KINDS, 'enable_automerge'])).toThrow(/enable_automerge/)
    expect(() => assertNoArming([...ACTION_KINDS, 'enqueue'])).toThrow(/enqueue/)
  })

  it('the router and gate import nothing that arms', () => {
    for (const file of ['router.ts', 'gate.ts']) {
      const src = readFileSync(join(import.meta.dirname, '../../../orchestrator/src/volley', file), 'utf8')
      const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1] ?? '')
      expect(imports.filter((i) => /automerge|queue-feed|github/.test(i)), file).toEqual([])
      expect(src, file).not.toMatch(/enablePullRequestAutoMerge|enqueuePullRequest/)
    }
  })
})
