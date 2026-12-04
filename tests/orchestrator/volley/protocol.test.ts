import { describe, it, expect } from 'vitest'
import {
  parseComment, formatComment, isBlocking, reviewState, canDefer,
  ReviewResult, FollowupResult, AuthorResult,
  type CComment,
} from '../../../orchestrator/src/volley/protocol.js'

const parsed = (s: string): CComment => {
  const c = parseComment(s)
  if (c === null) throw new Error(`expected ${JSON.stringify(s)} to parse`)
  return c
}

describe('parseComment', () => {
  it('parses label, decorations, subject and body', () => {
    expect(parseComment('issue (blocking, security): token logged\n\nbody')).toEqual({
      label: 'issue', decorations: ['blocking', 'security'], subject: 'token logged', body: 'body',
    })
  })
  it('parses a bare label with no body', () => {
    expect(parseComment('praise: clean split')).toEqual({ label: 'praise', decorations: [], subject: 'clean split', body: '' })
  })
  it('keeps a multi-paragraph body intact', () => {
    expect(parsed('note: a\n\nline one\n\nline two').body).toBe('line one\n\nline two')
  })
  it('normalises CRLF line endings', () => {
    expect(parsed('todo: x\r\n\r\nbody').body).toBe('body')
  })
  it('extracts the sha from resolved:', () => {
    const c = parsed('resolved: fixed in abc1234')
    expect(c.label).toBe('resolved')
    expect(c.ref).toBe('abc1234')
  })
  it.each([
    ['digits only', 'resolved: fixed in 1234567'],
    ['letters only', 'resolved: fixed in deadbeef'],
    ['too short', 'resolved: fixed in abc123'],
    ['too long', `resolved: fixed in ${'a1'.repeat(21)}`],
    ['not word-delimited', 'resolved: fixed in xabc1234'],
  ])('finds no sha in resolved: when %s', (_, s) => {
    expect(parsed(s).ref).toBeUndefined()
  })
  it('takes the sha, not a hex-spelled word, from resolved:', () => {
    expect(parsed('resolved: fixed in 0a1b2c3d4e, defaced').ref).toBe('0a1b2c3d4e')
  })
  it('extracts the issue number from deferred:', () => {
    const c = parsed('deferred: #3120')
    expect(c.label).toBe('deferred')
    expect(c.ref).toBe('#3120')
  })
  it('parses question as the shared label', () => {
    expect(parsed('question: why here?').label).toBe('question')
  })
  it.each([
    ['free text', 'This looks wrong to me.'],
    ['unknown label', 'bug: crashes'],
    ['upper-case label', 'Issue: crashes'],
    ['unknown decoration', 'issue (urgent): crashes'],
    ['empty decoration list', 'issue (): crashes'],
    ['empty decoration entry', 'issue (blocking,): crashes'],
    ['duplicate decoration', 'issue (security, security): crashes'],
    ['blocking and non-blocking together', 'issue (blocking, non-blocking): crashes'],
    ['empty subject', 'issue: '],
    ['missing colon', 'issue crashes'],
    ['empty string', ''],
  ])('returns null for %s', (_, s) => {
    expect(parseComment(s)).toBeNull()
  })
})

describe('formatComment', () => {
  const canonical = [
    'issue (blocking, security): token logged\n\nbody',
    'issue: off-by-one in the pager',
    'suggestion (non-blocking): extract a helper\n\nThe two loops share a body.',
    'todo (blocking, spec): missing audit event\n\nSee the spec, section 4.',
    'question: why is this async?',
    'nitpick (if-minor): trailing comma',
    'thought (simplicity): could this be a plain map?',
    'praise: clear naming throughout',
    'chore (crypto): bump the vector file\n\nline one\n\nline two',
    'note: this mirrors the server rule',
    'resolved: fixed in abc1234',
    'disagree: the caller already validates\n\nSee the guard at the top of handle().',
    'deferred: #3120',
  ]
  it.each(canonical)('round-trips %j', s => {
    expect(formatComment(parsed(s))).toBe(s)
  })
  it('rejects a multi-line subject', () => {
    expect(() => formatComment({ label: 'note', decorations: [], subject: 'a\nb', body: '' })).toThrow(/one line/)
  })
  it('rejects a ref that the subject does not carry', () => {
    expect(() => formatComment({ label: 'resolved', decorations: [], subject: 'fixed', body: '', ref: 'abc1234' })).toThrow(/ref/)
  })
})

describe('isBlocking', () => {
  it.each([
    'todo (pre-existing): the pager drops the last page',
    'issue (pre-existing, security): token compared with ===',
    'issue (blocking, pre-existing): forced blocking still does not block',
    'question (blocking, pre-existing, crypto): why is this key reused?',
    'suggestion (pre-existing, blocking): order does not matter',
  ])('a pre-existing comment never blocks: %s', (s) => {
    expect(isBlocking(parsed(s))).toBe(false)
    expect(reviewState([parsed(s)], 0)).toBe('APPROVE')
  })

  it.each([
    ['issue: x', true],
    ['issue (security): x', true],
    ['issue (non-blocking): x', false],
    ['suggestion: x', false],
    ['suggestion (blocking): x', true],
    ['todo (blocking): x', true],
    ['question (blocking): x', true],
    ['chore: x', false],
    ['note (blocking): x', true],
    ['nitpick (blocking): x', false],
    ['praise (blocking): x', false],
    ['thought (blocking): x', false],
    ['resolved: fixed in abc1234', false],
    ['disagree: no', false],
    ['deferred: #1', false],
  ])('%j → %s', (s, want) => {
    expect(isBlocking(parsed(s))).toBe(want)
    expect(isBlocking(parsed(s), 'expert')).toBe(want)
  })
  it.each([
    'question (blocking): why?',
    'question: why?',
    'disagree (blocking): no',
    'resolved: fixed in abc1234',
  ])('never blocks when the author writes %j', s => {
    expect(isBlocking(parsed(s), 'author')).toBe(false)
  })
})

describe('reviewState', () => {
  it('is REQUEST_CHANGES when any comment blocks', () => {
    expect(reviewState([parsed('nitpick: a'), parsed('issue: b')], 0)).toBe('REQUEST_CHANGES')
  })
  it('is APPROVE when nothing blocks and nothing is open', () => {
    expect(reviewState([parsed('nitpick: a'), parsed('praise: b')], 0)).toBe('APPROVE')
    expect(reviewState([], 0)).toBe('APPROVE')
  })
  it('is COMMENT when nothing blocks but threads are still open', () => {
    expect(reviewState([parsed('suggestion: a')], 2)).toBe('COMMENT')
  })
})

describe('canDefer', () => {
  it.each([
    ['non-blocking', 'suggestion: x', false, false, true],
    ['non-blocking security', 'issue (non-blocking, security): x', false, false, true],
    ['blocking, nobody agrees', 'issue: x', false, false, false],
    ['blocking, expert agrees', 'issue: x', true, false, true],
    ['blocking, operator approves', 'issue: x', false, true, true],
    ['blocking security, expert true, operator false', 'issue (blocking, security): x', true, false, false],
    ['blocking security, expert false, operator true', 'issue (security): x', false, true, true],
    ['blocking security, expert true, operator true', 'issue (security): x', true, true, true],
    ['blocking security, nobody agrees', 'issue (security): x', false, false, false],
  ])('%s → %s', (_, s, expert, operator, want) => {
    expect(canDefer(parsed(s), expert, operator)).toBe(want)
  })
})

describe('ReviewResult', () => {
  const comment = { path: 'src/a.ts', side: 'RIGHT', label: 'issue', decorations: ['blocking'], subject: 's', body: 'b' }
  const review = (c: Record<string, unknown>) => ({ verdict: 'REQUEST_CHANGES', summary: 'sum', comments: [{ ...comment, ...c }] })

  it('an approval with no comments is valid: a missing comments field is an empty one', () => {
    expect(ReviewResult.parse({ verdict: 'APPROVE', summary: 'Nothing to say.' })).toEqual({ verdict: 'APPROVE', summary: 'Nothing to say.', comments: [] })
  })
  it('the other job results keep their required fields', () => {
    expect(AuthorResult.safeParse({ commitMessage: 'm' }).success).toBe(false)
    expect(FollowupResult.safeParse(undefined).success).toBe(false)
  })
  it('accepts a single-line comment', () => {
    expect(ReviewResult.safeParse(review({ line: 3 })).success).toBe(true)
  })
  it('accepts a line range', () => {
    expect(ReviewResult.safeParse(review({ startLine: 3, endLine: 5 })).success).toBe(true)
  })
  it('rejects line together with startLine and no endLine', () => {
    expect(ReviewResult.safeParse(review({ line: 3, startLine: 2 })).success).toBe(false)
  })
  it('rejects a side with no line', () => {
    expect(ReviewResult.safeParse(review({})).success).toBe(false)
  })
  it('accepts an unanchored comment: file-level with a path, PR-level without', () => {
    const { side: _side, ...unanchored } = comment
    const { path: _path, ...prLevel } = unanchored
    expect(ReviewResult.safeParse({ verdict: 'REQUEST_CHANGES', summary: '', comments: [unanchored] }).success).toBe(true)
    expect(ReviewResult.safeParse({ verdict: 'REQUEST_CHANGES', summary: '', comments: [prLevel] }).success).toBe(true)
  })
  it('rejects a line with no path or no side', () => {
    const { path: _path, ...noPath } = comment
    const { side: _side, ...noSide } = comment
    expect(ReviewResult.safeParse({ verdict: 'COMMENT', summary: '', comments: [{ ...noPath, line: 3 }] }).success).toBe(false)
    expect(ReviewResult.safeParse({ verdict: 'COMMENT', summary: '', comments: [{ ...noSide, line: 3 }] }).success).toBe(false)
  })
  it('rejects an inverted or one-line range', () => {
    expect(ReviewResult.safeParse(review({ startLine: 5, endLine: 3 })).success).toBe(false)
    expect(ReviewResult.safeParse(review({ startLine: 3, endLine: 3 })).success).toBe(false)
  })
  it('rejects a multi-line subject', () => {
    expect(ReviewResult.safeParse(review({ line: 3, subject: 'one\ntwo' })).success).toBe(false)
    expect(ReviewResult.safeParse(review({ line: 3, subject: 'one\rtwo' })).success).toBe(false)
  })
  it('rejects an author label in a review comment', () => {
    expect(ReviewResult.safeParse(review({ line: 3, label: 'resolved' })).success).toBe(false)
  })
  it('rejects contradictory decorations', () => {
    expect(ReviewResult.safeParse(review({ line: 3, decorations: ['blocking', 'non-blocking'] })).success).toBe(false)
  })
})

describe('FollowupResult', () => {
  it('accepts reply, resolve and downgrade actions', () => {
    const r = FollowupResult.safeParse([
      { thread: 'T1', action: 'reply', label: 'question', body: 'why?' },
      { thread: 'T2', action: 'resolve', label: 'praise', body: 'thanks' },
      { thread: 'T3', action: 'downgrade', label: 'suggestion', body: 'fine for now' },
    ])
    expect(r.success).toBe(true)
  })
  it('rejects an unknown action', () => {
    expect(FollowupResult.safeParse([{ thread: 'T1', action: 'close', label: 'note', body: '' }]).success).toBe(false)
  })
})

describe('AuthorResult', () => {
  const result = (reply: Record<string, unknown>) => ({ replies: [{ thread: 'T1', body: 'b', ...reply }], commitMessage: 'fix: x' })

  it('accepts resolved with no ref (the daemon adds the fix sha) and deferred with an issue', () => {
    expect(AuthorResult.safeParse(result({ label: 'resolved' })).success).toBe(true)
    expect(AuthorResult.safeParse(result({ label: 'deferred', ref: '#3120' })).success).toBe(true)
    expect(AuthorResult.safeParse(result({ label: 'disagree' })).success).toBe(true)
  })
  it('rejects a model-supplied sha on resolved and deferred without an issue', () => {
    expect(AuthorResult.safeParse(result({ label: 'resolved', ref: 'abc1234' })).success).toBe(false)
    expect(AuthorResult.safeParse(result({ label: 'deferred' })).success).toBe(false)
    expect(AuthorResult.safeParse(result({ label: 'deferred', ref: 'abc1234' })).success).toBe(false)
  })
  it('rejects a ref on disagree or question', () => {
    expect(AuthorResult.safeParse(result({ label: 'question', ref: '#1' })).success).toBe(false)
  })
  it('rejects a reviewer label', () => {
    expect(AuthorResult.safeParse(result({ label: 'issue' })).success).toBe(false)
  })
})
