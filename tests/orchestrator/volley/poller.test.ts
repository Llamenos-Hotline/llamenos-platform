import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CORE_FLOOR, READ_PERMISSIONS, RateGate, RateLimitedError, clearExpertTokens, etagGet, expertToken, fetchMergeQueue, fetchThreads, graphql,
  READ_QUERIES, graphqlReader, parseThreads, readToken,
  expertApp, restLogin, type GraphqlReader, type RawThread, type ThreadComment, type ThreadRead, type VolleyHttp, type VolleyHttpRequest,
} from '../../../orchestrator/src/volley/github.js'
import {
  actorOf, assembleSnapshot, authorKindOf, checkIdentities, diffFromFiles, fpComments, headSkipsCi, needsThreads, parseCommand, parseCommit,
  parseIssueComment, parseLabelActors, parsePrListItem, parseReview, pollOnce, prFacts, restFetchers, snapshotDiff, threadHistory,
  toThreadState, type FetchedFile, type FetchedPr, type Identities, type OwnPushes, type PollFetchers, type PrListItem, type SnapThread, type Snapshot,
} from '../../../orchestrator/src/volley/poller.js'
import type { VolleyEvent } from '../../../orchestrator/src/volley/router.js'
import { openStore, type Store } from '../../../orchestrator/src/volley/store.js'

const fx = (name: string): unknown => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'poller', name), 'utf8'))
const list = (name: string): unknown[] => fx(name) as unknown[]

const ids: Identities = {
  experts: { 'volley-security[bot]': 'security', 'volley-engineering[bot]': 'engineering' },
  author: 'octo-author',
  operator: 'operator-user',
}
const SEC = 'volley-security[bot]'
const ENG = 'volley-engineering[bot]'

const H0 = '0'.repeat(40)
const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)
const FIX = 'f1'.repeat(20)
const BASE = 'b'.repeat(40)
const NO_PUSHES: OwnPushes = new Map()

let nextId = 1
const cmt = (by: string, body: string, over: Partial<ThreadComment> = {}): ThreadComment =>
  ({ id: nextId++, by, body, at: '2026-12-03T10:00:00Z', reviewId: null, thumbsDown: [], ...over })

const thr = (id: string, comments: ThreadComment[], over: Partial<SnapThread> = {}): SnapThread =>
  ({ id, path: 'src/a.ts', resolved: false, outdated: false, resolvedByLogin: null, comments, truncated: false, ...over })

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  pr: 7, updatedAt: 't0', closed: false, author: 'octo-author', title: 'T', body: '', headRef: 'fleet/x', head: H0, base: BASE, draft: false,
  labels: [], labelActors: {}, queued: false, reviews: [], threads: [], comments: [], files: [], commits: [], isRelease: false, releaseBase: BASE,
  threadReviewIds: [], threadReviewsTruncated: false, deferredReviews: [], ...over,
})

describe('GitHub payload parsing (synthetic fixtures)', () => {
  it('reads the open-PR list', () => {
    const prs = list('pulls-open.json').map(parsePrListItem)
    expect(prs[0]).toEqual({
      pr: 101, updatedAt: '2026-12-03T10:00:00Z', author: 'octo-author', title: 'feat: add a widget', body: 'Closes #100.',
      headRef: 'fleet/widget', head: H1, base: H0, crossRepo: false, draft: false, labels: ['fleet'],
    })
    expect(prs.map((p) => p.crossRepo)).toEqual([false, false, true])
    // No repository on record is a fork, never a same-repository head.
    const bare = structuredClone(list('pulls-open.json')[0]) as { head: { repo?: unknown } }
    delete bare.head.repo
    expect(parsePrListItem(bare).crossRepo).toBe(true)
    expect(prs[1]?.draft).toBe(true)
  })

  it('reads reviews, issue comments, commits and the latest labeller per label', () => {
    expect(list('reviews.json').map(parseReview).map((r) => [r.id, r.by, r.state])).toEqual([
      [9001, SEC, 'CHANGES_REQUESTED'], [9002, SEC, 'COMMENTED'], [9003, 'octo-author', 'PENDING'],
    ])
    expect(list('issue-comments.json').map(parseIssueComment)[1]).toEqual({ id: 7002, by: 'outsider-user', body: '/review security' })
    expect(parseLabelActors(list('issue-events.json'))).toEqual({ fleet: 'octo-author', 'review:crypto': 'operator-user' })
    const commits = list('commits.json').map(parseCommit)
    expect(commits[1]).toEqual({ sha: H1, authorLogin: 'octo-author', committerLogin: 'octo-author', verified: false, message: 'fix: review threads [skip ci]' })
  })

  it('refuses a review with a state it does not know', () => {
    expect(() => parseReview({ id: 1, user: { login: SEC }, state: 'APPROVE', commit_id: H1, body: '' })).toThrow(/unknown state/)
  })

  it('gives a Bot its [bot] suffix and never gives one to a User', () => {
    expect(restLogin({ __typename: 'Bot', login: 'volley-security' })).toBe(SEC)
    expect(restLogin({ __typename: 'User', login: 'volley-security' })).toBe('volley-security')
    expect(restLogin({ login: 'volley-security' })).toBe('volley-security')
    expect(restLogin(null)).toBe('')
    const threads = parseThreads((fx('threads-graphql.json') as { data: { repository: { pullRequest: { reviewThreads: { nodes: never[] } } } } })
      .data.repository.pullRequest.reviewThreads.nodes)
    expect(threads.map((t) => t.comments[0]?.by)).toEqual([SEC, SEC, 'volley-security'])
    expect(threads[0]?.comments[0]).toMatchObject({ id: 5001, reviewId: 9001, thumbsDown: ['operator-user'] })
    expect(threads[1]).toMatchObject({ resolved: true, outdated: true, resolvedByLogin: 'operator-user' })
    // An App resolver is named in its REST form; a User with the slug's name is not.
    const resolvedBy = (r: object) => parseThreads([{ id: 'T', isResolved: true, resolvedBy: r, comments: { nodes: [] } }])[0]?.resolvedByLogin
    expect(resolvedBy({ __typename: 'Bot', login: 'volley-security' })).toBe(SEC)
    expect(resolvedBy({ __typename: 'User', login: 'volley-security' })).toBe('volley-security')
    expect(resolvedBy({ login: '' })).toBeNull()
    // The anchor line (Task 13 passes it to the context bundle); none when GitHub gives none.
    expect(parseThreads([{ id: 'T', isResolved: false, line: 42, comments: { nodes: [] } }])[0]?.line).toBe(42)
    expect(parseThreads([{ id: 'T', isResolved: false, line: null, comments: { nodes: [] } }])[0]).not.toHaveProperty('line')
    // A User named like the App's slug never becomes the expert: no volley thread.
    expect(toThreadState(threads[2] as SnapThread, ids)).toBeUndefined()
  })

  it('pages review threads and reads the merge queue', async () => {
    const page = fx('threads-graphql.json') as { data: { repository: { pullRequest: { reviews: { nodes: unknown[] }; reviewThreads: { pageInfo: object; nodes: unknown[] } } } } }
    const first = structuredClone(page.data)
    first.repository.pullRequest.reviewThreads.pageInfo = { hasNextPage: true, endCursor: 'c1' }
    const later = structuredClone(page.data)
    later.repository.pullRequest.reviews.nodes.push({ databaseId: 9999 })
    const calls: Record<string, unknown>[] = []
    const gql: GraphqlReader = { query: async (_q, v) => { calls.push(v); return calls.length === 1 ? first : later } }
    const read = await fetchThreads(101, gql)
    expect(read.threads).toHaveLength(6)
    // The review ids come from the FIRST page: the earliest, most conservative view.
    expect(read.reviewIds).toEqual([9001, 9002, 9100])
    expect(read.reviewsTruncated).toBe(false)
    expect(calls.map((c) => c['after'])).toEqual([null, 'c1'])
    const q: GraphqlReader = { query: async () => (fx('merge-queue-graphql.json') as { data: unknown }).data }
    expect(await fetchMergeQueue(q)).toEqual([{ sha: '9'.repeat(40), pr: 101 }])
  })
})

describe('identities', () => {
  it('maps logins case-insensitively; everyone else is unknown', () => {
    expect(actorOf('Volley-Security[bot]', ids)).toEqual({ kind: 'expert', name: 'security' })
    expect(actorOf('octo-author', ids)).toEqual({ kind: 'author' })
    expect(actorOf('OPERATOR-USER', ids)).toEqual({ kind: 'operator' })
    expect(actorOf('volley-security', ids)).toEqual({ kind: 'unknown', login: 'volley-security' })
    expect(actorOf('', ids)).toEqual({ kind: 'unknown', login: '' })
    expect(authorKindOf('dependabot[bot]', ids)).toBe('bot')
    expect(authorKindOf('outsider-user', ids)).toBe('other')
  })

  it.each<[string, Identities]>([
    ['author is the operator', { ...ids, author: 'operator-user' }],
    ['an expert login is not a [bot] login', { ...ids, experts: { 'volley-security': 'security' } }],
    ['an empty login', { ...ids, operator: ' ' }],
    ['an expert login doubles as the author', { ...ids, author: SEC }],
  ])('refuses identities where %s', (_why, bad) => {
    expect(() => checkIdentities(bad)).toThrow()
  })
})

describe('toThreadState', () => {
  it('takes blocking from the root and moves it only on the own expert\'s word', () => {
    const t = (cs: ThreadComment[]) => toThreadState(thr('T', cs), ids)
    expect(t([cmt(SEC, 'issue: x')])?.blocking).toBe(true)
    expect(t([cmt(SEC, 'nitpick: x')])?.blocking).toBe(false)
    expect(t([cmt(SEC, 'not a conventional comment')])?.blocking).toBe(true)
    expect(t([cmt(SEC, 'issue: x'), cmt(SEC, 'issue (non-blocking): fine as a follow-up')])?.blocking).toBe(false)
    expect(t([cmt(SEC, 'nitpick: x'), cmt(SEC, 'suggestion (blocking): actually needed')])?.blocking).toBe(true)
    // Nobody else moves it: not the author, not another expert, not a stranger.
    expect(t([cmt(SEC, 'issue: x'), cmt('octo-author', 'issue (non-blocking): no')])?.blocking).toBe(true)
    expect(t([cmt(SEC, 'issue: x'), cmt(ENG, 'issue (non-blocking): no')])?.blocking).toBe(true)
    expect(t([cmt(SEC, 'issue: x'), cmt('outsider-user', 'issue (non-blocking): no')])?.blocking).toBe(true)
  })

  it('a thread with unread comments blocks', () => {
    expect(toThreadState(thr('T', [cmt(SEC, 'nitpick: x')], { truncated: true }), ids)?.blocking).toBe(true)
  })

  it('sets lastBy from known identities only', () => {
    const t = (cs: ThreadComment[]) => toThreadState(thr('T', cs), ids)?.lastBy
    expect(t([cmt(SEC, 'issue: x'), cmt('octo-author', 'resolved: fixed in abc1234')])).toBe('author')
    expect(t([cmt(SEC, 'issue: x'), cmt('operator-user', 'disagree: no')])).toBe('operator')
    expect(t([cmt(SEC, 'issue: x'), cmt('octo-author', 'resolved: abc1234'), cmt('outsider-user', 'question: ?')])).toBe('author')
    expect(t([cmt(SEC, 'issue: x'), cmt('octo-author', 'disagree: no'), cmt(SEC, 'issue: still')])).toBe('expert')
  })

  it('names the resolver: GitHub\'s login, else the daemon\'s record, else nobody', () => {
    const base = [cmt(SEC, 'issue: x')]
    expect(toThreadState(thr('T', base, { resolved: true, resolvedByLogin: 'octo-author' }), ids)?.resolvedBy).toEqual({ kind: 'author' })
    expect(toThreadState(thr('T', base, { resolved: true, daemonResolver: 'security' }), ids)?.resolvedBy).toEqual({ kind: 'expert', name: 'security' })
    expect(toThreadState(thr('T', base, { resolved: true }), ids)?.resolvedBy).toBeUndefined()
    expect(toThreadState(thr('T', base, { resolved: false, resolvedByLogin: 'octo-author' }), ids)?.resolvedBy).toBeUndefined()
  })

  it('history keeps the known identities\' comments, with the sha a resolved: names', () => {
    const t = thr('T', [cmt(SEC, 'issue: x'), cmt('outsider-user', 'resolved: abc1234'), cmt('octo-author', 'resolved: fixed in abc1234'), cmt(ENG, 'note: me too')])
    expect(threadHistory(t, ids).map((e) => [e.by, e.comment?.label, e.sha])).toEqual([
      ['expert', 'issue', undefined], ['author', 'resolved', 'abc1234'],
    ])
  })
})

describe('assembleSnapshot: resolvedAt', () => {
  const item: PrListItem = { pr: 7, updatedAt: 't1', author: 'octo-author', title: 'T', body: '', headRef: 'fleet/x', head: H2, base: BASE, crossRepo: false, draft: false, labels: [] }
  const fetched = (threads: RawThread[]): FetchedPr => ({
    reviews: [], comments: [], labelActors: {}, files: [], commits: [], isRelease: false, releaseBase: BASE, threads: { threads, reviewIds: [], reviewsTruncated: false },
  })
  const raw = (over: Partial<RawThread>): RawThread => ({ id: 'T', path: 'a.ts', resolved: true, outdated: false, resolvedByLogin: null, comments: [cmt(SEC, 'issue: x')], truncated: false, ...over })

  it('uses the daemon\'s recorded sha when its expert resolved it, and never overwrites it', () => {
    const rec = new Map([['T', { expert: 'security', sha: H1 }]])
    const s1 = assembleSnapshot(item, fetched([raw({})]), false, undefined, rec, ids)
    expect(s1.threads[0]).toMatchObject({ resolvedAt: H1, daemonResolver: 'security' })
    const prev = snap({ threads: [{ ...raw({}), resolvedAt: H0 }] })
    expect(assembleSnapshot(item, fetched([raw({})]), false, prev, rec, ids).threads[0]?.resolvedAt).toBe(H1)
    // GitHub naming the expert App agrees with the record: still the record's sha.
    expect(assembleSnapshot(item, fetched([raw({ resolvedByLogin: SEC })]), false, prev, rec, ids).threads[0]?.resolvedAt).toBe(H1)
  })

  it('ignores the daemon record when someone else resolved it', () => {
    const rec = new Map([['T', { expert: 'security', sha: H1 }]])
    const t = assembleSnapshot(item, fetched([raw({ resolvedByLogin: 'octo-author' })]), false, undefined, rec, ids).threads[0]
    expect(t?.resolvedAt).toBe(H2)
    expect(t?.daemonResolver).toBeUndefined()
  })

  it('takes the head when first seen resolved, keeps it while resolved, drops it when unresolved', () => {
    const first = assembleSnapshot(item, fetched([raw({ resolvedByLogin: 'operator-user' })]), false, undefined, new Map(), ids)
    expect(first.threads[0]?.resolvedAt).toBe(H2)
    const moved = assembleSnapshot({ ...item, head: H1 }, fetched([raw({ resolvedByLogin: 'operator-user' })]), false, first, new Map(), ids)
    expect(moved.threads[0]?.resolvedAt).toBe(H2)
    const reopened = assembleSnapshot(item, fetched([raw({ resolved: false })]), false, moved, new Map(), ids)
    expect(reopened.threads[0]?.resolvedAt).toBeUndefined()
  })
})

describe('snapshotDiff', () => {
  const root = (id: string, body = 'issue: x', over: Partial<ThreadComment> = {}) => cmt(SEC, body, { id: Number(id.replace(/\D/g, '')) * 1000, ...over })

  it.each<[string, Snapshot | undefined, Snapshot, VolleyEvent[]]>([
    ['first sight: opened, nothing replayed', undefined, snap({ comments: [{ id: 1, by: 'operator-user', body: '/review crypto' }], labels: ['review:crypto'] }), [{ kind: 'opened' }]],
    ['closed', snap(), snap({ closed: true }), [{ kind: 'closed' }]],
    ['closed again: nothing', snap({ closed: true }), snap({ closed: true }), []],
    ['reopened', snap({ closed: true }), snap(), [{ kind: 'opened' }]],
    ['nothing changed', snap(), snap(), []],
    ['a foreign head move', snap(), snap({ head: H1 }), [{ kind: 'head_moved', old: H0, new: H1 }]],
    ['ready for review', snap({ draft: true }), snap(), [{ kind: 'ready_for_review' }]],
    ['back to draft: nothing', snap(), snap({ draft: true }), []],
    ['queue entered', snap(), snap({ queued: true }), [{ kind: 'queue_entered' }]],
    ['queue left', snap({ queued: true }), snap(), [{ kind: 'queue_left' }]],
    ['a label, with its labeller', snap(), snap({ labels: ['review:crypto'], labelActors: { 'review:crypto': 'operator-user' } }),
      [{ kind: 'label_added', label: 'review:crypto', by: { kind: 'operator' } }]],
    ['a label with no labeller on record: unknown', snap(), snap({ labels: ['review:crypto'] }),
      [{ kind: 'label_added', label: 'review:crypto', by: { kind: 'unknown', login: '' } }]],
    ['a label removed: nothing', snap({ labels: ['x'] }), snap(), []],
  ])('%s', (_why, prev, next, want) => {
    expect(snapshotDiff(prev, next, ids, NO_PUSHES)).toEqual(want)
  })

  it('a head move to a daemon push is author_pushed with its threads, never head_moved', () => {
    const pushes: OwnPushes = new Map([[H1, { T1: FIX, T2: H1 }]])
    expect(snapshotDiff(snap(), snap({ head: H1 }), ids, pushes)).toEqual([{ kind: 'author_pushed', old: H0, sha: H1, threads: ['T1', 'T2'] }])
    expect(snapshotDiff(snap(), snap({ head: H2 }), ids, pushes)).toEqual([{ kind: 'head_moved', old: H0, new: H2 }])
  })

  it('reviews: new opinions and COMMENTED with content; a dismissal; never PENDING', () => {
    const r = (id: number, state: Snapshot['reviews'][number]['state'], by = SEC, body = 'summary') => ({ id, by, state, sha: H0, body })
    expect(snapshotDiff(snap(), snap({ reviews: [r(1, 'APPROVED'), r(2, 'CHANGES_REQUESTED', ENG), r(3, 'COMMENTED'), r(4, 'PENDING'), r(5, 'APPROVED', 'outsider-user')] }), ids, NO_PUSHES)).toEqual([
      { kind: 'review_submitted', by: { kind: 'expert', name: 'security' }, state: 'APPROVED' },
      { kind: 'review_submitted', by: { kind: 'expert', name: 'engineering' }, state: 'CHANGES_REQUESTED' },
      { kind: 'review_submitted', by: { kind: 'expert', name: 'security' }, state: 'COMMENTED' },
      { kind: 'review_submitted', by: { kind: 'unknown', login: 'outsider-user' }, state: 'APPROVED' },
    ])
    expect(snapshotDiff(snap({ reviews: [r(1, 'APPROVED')] }), snap({ reviews: [r(1, 'DISMISSED')] }), ids, NO_PUSHES))
      .toEqual([{ kind: 'review_submitted', by: { kind: 'expert', name: 'security' }, state: 'DISMISSED' }])
    expect(snapshotDiff(snap({ reviews: [r(1, 'DISMISSED')] }), snap({ reviews: [r(1, 'DISMISSED')] }), ids, NO_PUSHES)).toEqual([])
  })

  it('one expert reply is one thread_reply: its COMMENTED shell review is suppressed', () => {
    const t1 = thr('T1', [root('T1', 'issue: x', { reviewId: 1 })])
    const prev = snap({ threads: [t1], reviews: [{ id: 1, by: SEC, state: 'CHANGES_REQUESTED', sha: H0, body: 'two findings' }] })
    const reply = cmt(SEC, 'question: bounded upstream?', { reviewId: 2 })
    const next = snap({ threads: [{ ...t1, comments: [...t1.comments, reply] }], reviews: [...prev.reviews, { id: 2, by: SEC, state: 'COMMENTED', sha: H0, body: '' }] })
    expect(snapshotDiff(prev, next, ids, NO_PUSHES)).toEqual([
      { kind: 'thread_reply', thread: 'T1', by: { kind: 'expert', name: 'security' }, comment: { label: 'question', decorations: [], subject: 'bounded upstream?', body: '' } },
    ])
  })

  it('a COMMENTED review that starts threads is a review, and its root comments are not replies', () => {
    const next = snap({ threads: [thr('T9', [root('T9', 'issue: x', { reviewId: 3 })])], reviews: [{ id: 3, by: SEC, state: 'COMMENTED', sha: H0, body: '' }] })
    expect(snapshotDiff(snap(), next, ids, NO_PUSHES)).toEqual([{ kind: 'review_submitted', by: { kind: 'expert', name: 'security' }, state: 'COMMENTED' }])
  })

  it('thread replies carry their actor; a stranger\'s is unknown; only volley threads count', () => {
    const t1 = thr('T1', [root('T1')])
    const foreign = thr('T5', [cmt('outsider-user', 'issue: mine')])
    const prev = snap({ threads: [t1, foreign] })
    const next = snap({ threads: [
      { ...t1, comments: [...t1.comments, cmt('octo-author', 'disagree: it is bounded'), cmt('outsider-user', 'resolved: abc1234'), cmt('operator-user', 'free text')] },
      { ...foreign, comments: [...foreign.comments, cmt('octo-author', 'resolved: abc1234')] },
    ] })
    expect(snapshotDiff(prev, next, ids, NO_PUSHES)).toEqual([
      { kind: 'thread_reply', thread: 'T1', by: { kind: 'author' }, comment: { label: 'disagree', decorations: [], subject: 'it is bounded', body: '' } },
      { kind: 'thread_reply', thread: 'T1', by: { kind: 'unknown', login: 'outsider-user' }, comment: { label: 'resolved', decorations: [], subject: 'abc1234', body: '', ref: 'abc1234' } },
      { kind: 'thread_reply', thread: 'T1', by: { kind: 'operator' }, comment: null },
    ])
  })

  it('drops an author resolved: an own push already counts, and nothing else', () => {
    const t1 = thr('T1', [root('T1')])
    const t2 = thr('T2', [root('T2')])
    const pushes: OwnPushes = new Map([[H1, { T1: FIX }]])
    const prev = snap({ threads: [t1, t2] })
    const next = snap({ head: H1, threads: [
      { ...t1, comments: [...t1.comments, cmt('octo-author', `resolved: fixed in ${FIX.slice(0, 12)}`)] },
      { ...t2, comments: [...t2.comments, cmt('octo-author', `resolved: fixed in ${FIX.slice(0, 12)}`), cmt('octo-author', 'disagree: no')] },
    ] })
    const evs = snapshotDiff(prev, next, ids, pushes)
    expect(evs[0]).toEqual({ kind: 'author_pushed', old: H0, sha: H1, threads: ['T1'] })
    // T1's resolved: is the push's round; T2 was not in the push's map, so both its replies route.
    expect(evs.slice(1).map((e) => e.kind === 'thread_reply' ? [e.thread, e.comment?.label] : e.kind)).toEqual([['T2', 'resolved'], ['T2', 'disagree']])
    // A stranger's resolved: naming the push is not dropped as the author's; it routes as unknown.
    const stranger = snap({ head: H1, threads: [{ ...t1, comments: [...t1.comments, cmt('outsider-user', `resolved: ${FIX.slice(0, 12)}`)] }, t2] })
    expect(snapshotDiff(prev, stranger, ids, pushes)[1]).toMatchObject({ kind: 'thread_reply', by: { kind: 'unknown' } })
  })

  it('thread_resolved names the resolver; nobody on record is unknown', () => {
    const t = (id: string, over: Partial<SnapThread>) => thr(id, [root(id)], over)
    const prev = snap({ threads: [t('T1', {}), t('T2', {}), t('T3', {}), t('T4', { resolved: true, resolvedByLogin: 'operator-user' })] })
    const next = snap({ threads: [
      t('T1', { resolved: true, resolvedByLogin: 'operator-user' }),
      t('T2', { resolved: true, daemonResolver: 'security' }),
      t('T3', { resolved: true }),
      t('T4', { resolved: true, resolvedByLogin: 'operator-user' }),
    ] })
    expect(snapshotDiff(prev, next, ids, NO_PUSHES)).toEqual([
      { kind: 'thread_resolved', thread: 'T1', by: { kind: 'operator' } },
      { kind: 'thread_resolved', thread: 'T2', by: { kind: 'expert', name: 'security' } },
      { kind: 'thread_resolved', thread: 'T3', by: { kind: 'unknown', login: '' } },
    ])
  })

  it('commands come only from known identities (Review Focus 4)', () => {
    const c = (id: number, by: string, body: string) => ({ id, by, body })
    const next = snap({ comments: [
      c(1, 'operator-user', '/review crypto\nplease look at the key schedule'),
      c(2, 'outsider-user', '/review security'),
      c(3, 'octo-author', '/Review Engineering'),
      c(4, SEC, '/review crypto'),
      c(5, 'operator-user', 'please /review security'),
      c(6, 'volley-security', '/review crypto'),
    ] })
    expect(snapshotDiff(snap(), next, ids, NO_PUSHES)).toEqual([
      { kind: 'command', expert: 'crypto', by: { kind: 'operator' } },
      { kind: 'command', expert: 'engineering', by: { kind: 'author' } },
      { kind: 'command', expert: 'crypto', by: { kind: 'expert', name: 'security' } },
    ])
    // An old comment is never re-read as a command.
    expect(snapshotDiff(next, next, ids, NO_PUSHES)).toEqual([])
  })

  it('a 👎 from the operator on an expert comment is reaction_fp; anyone else\'s is not', () => {
    const t1 = thr('T1', [root('T1', 'issue: x', { id: 501 }), cmt('octo-author', 'disagree: no', { id: 502 })])
    const prev = snap({ threads: [t1] })
    const flag = (who: string[], whoAuthor: string[]) => snap({ threads: [{ ...t1, comments: [
      { ...t1.comments[0] as ThreadComment, thumbsDown: who }, { ...t1.comments[1] as ThreadComment, thumbsDown: whoAuthor },
    ] }] })
    expect(snapshotDiff(prev, flag(['operator-user'], []), ids, NO_PUSHES)).toEqual([{ kind: 'reaction_fp', commentId: '501' }])
    expect(snapshotDiff(prev, flag(['octo-author', 'outsider-user'], ['operator-user']), ids, NO_PUSHES)).toEqual([])
    expect(fpComments(flag(['Operator-User'], []), ids)).toEqual(new Set(['501']))
  })

  it('orders events head, readiness, queue, reviews, replies, resolutions, labels, commands', () => {
    const t1 = thr('T1', [root('T1')])
    const prev = snap({ draft: true, threads: [t1] })
    const next = snap({
      head: H1, queued: true, labels: ['review:crypto'], labelActors: { 'review:crypto': 'operator-user' },
      reviews: [{ id: 1, by: ENG, state: 'APPROVED', sha: H1, body: '' }],
      threads: [{ ...t1, resolved: true, resolvedByLogin: 'operator-user', comments: [...t1.comments, cmt('octo-author', 'disagree: no')] }],
      comments: [{ id: 1, by: 'operator-user', body: '/review crypto' }],
    })
    expect(snapshotDiff(prev, next, ids, NO_PUSHES).map((e) => e.kind)).toEqual([
      'head_moved', 'ready_for_review', 'queue_entered', 'review_submitted', 'thread_reply', 'thread_resolved', 'label_added', 'command',
    ])
  })
})

describe('snapshot helpers', () => {
  it('headSkipsCi reads the head commit\'s message', () => {
    const commits = list('commits.json').map(parseCommit)
    expect(headSkipsCi({ head: H1, commits })).toBe(true)
    expect(headSkipsCi({ head: 'aaaa111111111111111111111111111111111111', commits })).toBe(false)
    expect(headSkipsCi({ head: H2, commits })).toBe(false)
    expect(headSkipsCi({ head: H1, commits: undefined })).toBe(false)
  })

  it('prFacts: selection inputs, from the snapshot', () => {
    const s = snap({ headRef: 'release', files: [{ path: 'package.json', changes: 2 }], commits: list('commits.json').map(parseCommit), labels: ['x'] })
    const f = prFacts(s, ids)
    expect(f).toMatchObject({ author: 'octo-author', labels: ['x'], files: [{ path: 'package.json', changes: 2 }], isRelease: false, headSha: H0 })
    expect(f.commits?.[0]).toEqual({ sha: 'aaaa111111111111111111111111111111111111', authorLogin: 'octo-author', committerLogin: 'web-flow', verified: true })
    expect(prFacts({ ...s, isRelease: true }, ids).isRelease).toBe(true)
  })

  it('M2: prFacts counts a summons label only when the author or the operator added it', () => {
    const s = snap({
      labels: ['x', 'review:crypto', 'review:security', 'review:simplicity'],
      labelActors: { 'review:crypto': ids.operator, 'review:security': 'some-triager', 'review:simplicity': SEC },
    })
    expect(prFacts(s, ids).labels).toEqual(['x', 'review:crypto'])
  })

  it('diffFromFiles: hunks for plain edits, a refused header for anything else', () => {
    const files: FetchedFile[] = [
      { path: 'a.json', changes: 2, status: 'modified', patch: '@@ -1 +1 @@\n-1\n+2' },
      { path: 'b.bin', changes: 0, status: 'modified' },
      { path: 'c.ts', changes: 1, status: 'added', patch: '@@ -0,0 +1 @@\n+x' },
    ]
    expect(diffFromFiles(files)).toBe(
      'diff --git a/a.json b/a.json\n--- a/a.json\n+++ b/a.json\n@@ -1 +1 @@\n-1\n+2\n' +
      'diff --git a/b.bin b/b.bin\nunsupported change: modified, no patch\n' +
      'diff --git a/c.ts b/c.ts\nunsupported change: added\n')
  })

  it('parseCommand reads only a first-line /review <expert>', () => {
    expect(parseCommand('/review crypto')).toBe('crypto')
    expect(parseCommand('  /review  Security  \nwhy')).toBe('security')
    expect(parseCommand('/review')).toBeUndefined()
    expect(parseCommand('/review crypto security')).toBeUndefined()
    expect(parseCommand('text\n/review crypto')).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// pollOnce, with injected fetchers
// ---------------------------------------------------------------------------

interface World {
  prs: PrListItem[]
  reviews: Record<number, Snapshot['reviews']>
  comments: Record<number, Snapshot['comments']>
  labels: Record<number, Record<string, string>>
  threads: Record<number, RawThread[]>
  queue: { sha: string; pr: number }[]
  fail?: Record<number, Error>
  files?: Record<number, FetchedFile[]>
  knopeToml?: string
  /** PRs GitHub reports merged once they are no longer open. */
  merged?: number[]
  /** Lets a test model what GitHub held when the threads were read. */
  onThreads?: (pr: number, read: ThreadRead) => void
}

function fakeFetchers(w: World): PollFetchers & { calls: string[] } {
  const calls: string[] = []
  const at = <T>(what: string, pr: number, v: T): T => {
    calls.push(`${what}:${pr}`)
    const err = w.fail?.[pr]
    if (err !== undefined) throw err
    return structuredClone(v)
  }
  return {
    calls,
    openPrs: async () => structuredClone(w.prs),
    reviews: async (pr) => at('reviews', pr, w.reviews[pr] ?? []),
    issueComments: async (pr) => at('comments', pr, w.comments[pr] ?? []),
    labelActors: async (pr) => at('labels', pr, w.labels[pr] ?? {}),
    files: async (pr) => at('files', pr, w.files?.[pr] ?? [{ path: 'src/a.ts', changes: 3, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }]),
    commits: async (pr) => at('commits', pr, []),
    threads: async (pr): Promise<ThreadRead> => {
      calls.push(`threads:${pr}`)
      const err = w.fail?.[pr]
      if (err !== undefined) throw err
      const read = { threads: structuredClone(w.threads[pr] ?? []), reviewIds: (w.reviews[pr] ?? []).map((r) => r.id), reviewsTruncated: false }
      w.onThreads?.(pr, read)
      return read
    },
    mergeQueue: async () => structuredClone(w.queue),
    merged: async (pr) => { calls.push(`merged:${pr}`); const err = w.fail?.[pr]; if (err !== undefined) throw err; return w.merged?.includes(pr) ?? false },
    knopeToml: async (base) => { calls.push(`knope:${base}`); return w.knopeToml ?? '' },
  }
}

const item = (pr: number, over: Partial<PrListItem> = {}): PrListItem =>
  ({ pr, updatedAt: 't0', author: 'octo-author', title: 'T', body: '', headRef: 'fleet/x', head: H0, base: BASE, crossRepo: false, draft: false, labels: [], ...over })

const world = (): World => ({ prs: [item(7)], reviews: {}, comments: {}, labels: {}, threads: {}, queue: [] })

const tmpStore = (): { path: string; store: Store } => {
  const path = join(mkdtempSync(join(tmpdir(), 'volley-poll-')), 'volley.db')
  return { path, store: openStore(path) }
}

const kinds = (evs: { event: VolleyEvent }[]): string[] => evs.map((e) => e.event.kind)

describe('pollOnce', () => {
  it('first poll opens; later polls diff against the stored snapshot; outsiders are never read', async () => {
    const { store } = tmpStore()
    const w = world()
    w.prs.push(item(8, { author: 'outsider-user' }))
    const f = fakeFetchers(w)
    expect(kinds((await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })).events)).toEqual(['opened'])
    expect(f.calls.some((c) => c.endsWith(':8'))).toBe(false)
    w.prs = [item(7, { updatedAt: 't1', head: H1 })]
    w.comments[7] = [{ id: 1, by: 'operator-user', body: '/review crypto' }, { id: 2, by: 'outsider-user', body: '/review security' }]
    const r = await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    expect(r.events.map((e) => e.event)).toEqual([
      { kind: 'head_moved', old: H0, new: H1 }, { kind: 'command', expert: 'crypto', by: { kind: 'operator' } },
    ])
    expect(r.events.every((e) => e.pr === 7)).toBe(true)
  })

  it('fetches threads only for a PR whose updated_at changed or that has an unresolved thread', async () => {
    const { store } = tmpStore()
    const w = world()
    const f = fakeFetchers(w)
    await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000, fullThreadRefreshEvery: 1000 })
    f.calls.length = 0
    await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000, fullThreadRefreshEvery: 1000 })
    expect(f.calls).toEqual([])
    w.threads[7] = [{ id: 'T1', path: 'a.ts', resolved: false, outdated: false, resolvedByLogin: null, comments: [cmt(SEC, 'issue: x')], truncated: false }]
    w.prs = [item(7, { updatedAt: 't1' })]
    await pollOnce(store, 3, { fetchers: f, identities: ids, pollIntervalMs: 60_000, fullThreadRefreshEvery: 1000 })
    expect(f.calls).toContain('threads:7')
    expect(f.calls).not.toContain('files:7') // the head did not move
    f.calls.length = 0
    // updated_at unchanged, but an unresolved thread: its resolution may not bump updated_at.
    w.threads[7] = [{ ...(w.threads[7]?.[0] as RawThread), resolved: true, resolvedByLogin: 'operator-user' }]
    const r = await pollOnce(store, 4, { fetchers: f, identities: ids, pollIntervalMs: 60_000, fullThreadRefreshEvery: 1000 })
    expect(f.calls).toEqual(['threads:7'])
    expect(r.events.map((e) => e.event)).toEqual([{ kind: 'thread_resolved', thread: 'T1', by: { kind: 'operator' } }])
    f.calls.length = 0
    await pollOnce(store, 5, { fetchers: f, identities: ids, pollIntervalMs: 60_000, fullThreadRefreshEvery: 1000 })
    expect(f.calls).toEqual([])
    expect(needsThreads(undefined, item(7))).toBe(true)
    expect(needsThreads(store.getSnapshot(7), item(7), true)).toBe(true)
  })

  it('a restart (prev loaded from the store) yields the same events as an uninterrupted run', async () => {
    const steps: ((w: World) => void)[] = [
      () => {},
      (w) => { w.prs = [item(7, { updatedAt: 't1', head: H1 })]; w.reviews[7] = [{ id: 1, by: SEC, state: 'CHANGES_REQUESTED', sha: H1, body: 'x' }]; w.threads[7] = [{ id: 'T1', path: 'a.ts', resolved: false, outdated: false, resolvedByLogin: null, comments: [cmt(SEC, 'issue: x', { id: 11, reviewId: 1 })], truncated: false }] },
      (w) => { w.prs = [item(7, { updatedAt: 't2', head: H1 })]; w.threads[7] = [{ ...(w.threads[7]?.[0] as RawThread), comments: [...(w.threads[7]?.[0]?.comments ?? []), cmt('octo-author', 'disagree: bounded', { id: 12 })] }] },
      (w) => { w.prs = [item(7, { updatedAt: 't3', head: H1, labels: ['review:crypto'] })]; w.labels[7] = { 'review:crypto': 'operator-user' }; w.queue = [{ sha: '9'.repeat(40), pr: 7 }] },
      (w) => { w.prs = []; w.queue = [] },
    ]
    const uninterrupted = tmpStore()
    const wa = world()
    const fa = fakeFetchers(wa)
    const a: VolleyEvent[][] = []
    for (const [i, step] of steps.entries()) {
      step(wa)
      a.push((await pollOnce(uninterrupted.store, i, { fetchers: fa, identities: ids, pollIntervalMs: 60_000 })).events.map((e) => e.event))
    }
    const restarted = tmpStore()
    const wb = world()
    const fb = fakeFetchers(wb)
    const b: VolleyEvent[][] = []
    let store = restarted.store
    for (const [i, step] of steps.entries()) {
      step(wb)
      b.push((await pollOnce(store, i, { fetchers: fb, identities: ids, pollIntervalMs: 60_000 })).events.map((e) => e.event))
      store.close()
      store = openStore(restarted.path)
    }
    expect(b).toEqual(a)
    expect(a.flat().map((e) => e.kind)).toEqual([
      'opened', 'head_moved', 'review_submitted', 'thread_reply', 'queue_entered', 'label_added', 'merge_group', 'closed',
    ])
    // Every event is in the outbox until the daemon acks it.
    expect(store.pendingEvents().map((e) => e.event)).toEqual(b.flat())
  })

  it('a PR that leaves the open list is stored closed, merged only when GitHub says it merged', async () => {
    for (const merged of [true, false]) {
      const { store } = tmpStore()
      const w = world()
      const f = fakeFetchers(w)
      await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
      expect(store.getSnapshot(7)?.merged).toBeUndefined()
      w.prs = []
      if (merged) w.merged = [7]
      const res = await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
      expect(res.events.map((e) => e.event.kind)).toEqual(['closed'])
      expect(store.getSnapshot(7)).toMatchObject({ closed: true, merged })
    }
  })

  it('a failed merged read leaves the PR stored open, so the next poll retries the close', async () => {
    const { store } = tmpStore()
    const w = world()
    const f = fakeFetchers(w)
    await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    w.prs = []
    w.fail = { 7: new Error('boom') }
    const failed = await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    expect(failed.errors.map((e) => e.pr)).toEqual([7])
    expect(store.getSnapshot(7)?.closed).toBe(false)
    delete w.fail
    w.merged = [7]
    expect((await pollOnce(store, 3, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })).events.map((e) => e.event.kind)).toEqual(['closed'])
    expect(store.getSnapshot(7)?.merged).toBe(true)
  })

  it('reports each merge group once, for its own PR', async () => {
    const { store } = tmpStore()
    const w = world()
    w.queue = [{ sha: '9'.repeat(40), pr: 7 }, { sha: '8'.repeat(40), pr: 12 }]
    const f = fakeFetchers(w)
    const first = await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    expect(first.events.map((e) => [e.pr, e.event])).toEqual([
      [7, { kind: 'opened' }],
      [7, { kind: 'merge_group', sha: '9'.repeat(40), pr: 7 }],
      [12, { kind: 'merge_group', sha: '8'.repeat(40), pr: 12 }],
    ])
    expect((await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })).events).toEqual([])
  })

  it('a dismissal of an expert review clears what it judged and bumps the epoch', async () => {
    const { store } = tmpStore()
    const w = world()
    w.reviews[7] = [{ id: 1, by: SEC, state: 'APPROVED', sha: H0, body: '' }]
    const f = fakeFetchers(w)
    await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    store.recordJob({ id: 'j1', pr: 7, expert: 'security', kind: 'review', head: H0, startedAt: 1 })
    expect(store.recordVerdict(7, { expert: 'security', state: 'APPROVED', sha: H0, base: H2, patchIds: { 'a.ts': 'p' } }, 'j1', 1)).toBe(true)
    store.setLastReviewed(7, 'security', H0, 'j1')
    w.prs = [item(7, { updatedAt: 't1' })]
    w.reviews[7] = [{ id: 1, by: SEC, state: 'DISMISSED', sha: H0, body: '' }]
    const r = await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    expect(r.events.map((e) => e.event)).toEqual([{ kind: 'review_submitted', by: { kind: 'expert', name: 'security' }, state: 'DISMISSED' }])
    expect(store.epoch(7, 'security')).toBe(1)
    const es = store.prState(7, ids)?.experts['security']
    expect(es?.lastOpinion?.state).toBe('DISMISSED')
    expect(es?.lastReviewed).toBeUndefined()
  })

  it('a failed read skips that PR until the next poll; a rate limit ends the poll', async () => {
    const { store } = tmpStore()
    const w = world()
    w.prs.push(item(9))
    w.fail = { 7: new Error('HTTP 502 — bad gateway') }
    const f = fakeFetchers(w)
    const r = await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    expect(r.errors).toEqual([{ pr: 7, message: 'HTTP 502 — bad gateway' }])
    expect(r.events.map((e) => e.pr)).toEqual([9])
    expect(store.getSnapshot(7)).toBeUndefined()
    w.fail = { 9: new RateLimitedError('core', 10_000) }
    w.prs = [item(7), item(9, { updatedAt: 't9' })]
    delete w.fail[7]
    await expect(pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })).rejects.toBeInstanceOf(RateLimitedError)
    // PR 7 committed before the limit hit; nothing is lost.
    expect(store.getSnapshot(7)).toBeDefined()
  })

  it('reads reviews before threads, and holds a review back until the thread read reflects it', async () => {
    const { store } = tmpStore()
    const w = world()
    const f = fakeFetchers(w)
    await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    f.calls.length = 0
    // Review 2 lands; the thread read GitHub served does not reflect it yet.
    w.prs = [item(7, { updatedAt: 't1' })]
    w.reviews[7] = [{ id: 2, by: SEC, state: 'CHANGES_REQUESTED', sha: H0, body: 'one finding' }]
    w.onThreads = (_pr, read) => { read.reviewIds = []; read.threads = [] }
    const raced = await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    expect(f.calls.indexOf('reviews:7')).toBeLessThan(f.calls.indexOf('threads:7'))
    expect(raced.events).toEqual([])
    expect(store.getSnapshot(7)?.deferredReviews).toEqual([2])
    // Next poll, same updated_at: re-read, and now the threads are there.
    w.onThreads = undefined
    w.threads[7] = [{ id: 'T1', path: 'a.ts', resolved: false, outdated: false, resolvedByLogin: null, comments: [cmt(SEC, 'issue: x', { reviewId: 2 })], truncated: false }]
    const caught = await pollOnce(store, 3, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
    expect(caught.events.map((e) => e.event)).toEqual([{ kind: 'review_submitted', by: { kind: 'expert', name: 'security' }, state: 'CHANGES_REQUESTED' }])
    expect(store.prState(7, ids)?.threads.map((t) => t.id)).toEqual(['T1'])
    expect(store.getSnapshot(7)?.deferredReviews).toEqual([])
  })

  describe('daemon resolution records', () => {
    const thread = (over: Partial<RawThread> = {}): RawThread =>
      ({ id: 'T1', path: 'a.ts', resolved: false, outdated: false, resolvedByLogin: null, comments: [cmt(SEC, 'issue: x', { id: 900 })], truncated: false, ...over })
    const opts = { identities: ids, pollIntervalMs: 60_000 }
    const setup = async () => {
      const { store } = tmpStore()
      const w = world()
      w.threads[7] = [thread()]
      const f = fakeFetchers(w)
      await pollOnce(store, 0, { fetchers: f, ...opts })
      return { store, w, f }
    }
    const t1 = (store: Store) => store.prState(7, ids)?.threads[0]
    let jobs = 0
    const followup = (store: Store): string => {
      const id = `fu-${++jobs}`
      store.recordJob({ id, pr: 7, expert: 'security', kind: 'followup', head: H0, startedAt: jobs })
      return id
    }

    it('a record left by a failed resolve never credits the expert', async () => {
      const { store, w, f } = await setup()
      store.recordThreadResolution(7, 'T1', 'security', H0, 'attempt-1', followup(store), 1_000)
      // The resolve call failed; someone (GitHub names no one) resolves it anyway.
      w.threads[7] = [thread({ resolved: true })]
      const r = await pollOnce(store, 2_000, { fetchers: f, ...opts })
      expect(r.events.map((e) => e.event)).toEqual([{ kind: 'thread_resolved', thread: 'T1', by: { kind: 'unknown', login: '' } }])
      expect(t1(store)?.resolvedBy).toBeUndefined()
      // One poll cycle later the unconfirmed record is gone: a late confirm credits nothing.
      await pollOnce(store, 200_000, { fetchers: f, ...opts })
      expect(store.confirmThreadResolution('T1', 'attempt-1')).toBe(false)
      await pollOnce(store, 200_001, { fetchers: f, ...opts })
      expect(t1(store)?.resolvedBy).toBeUndefined()
    })

    it('a confirmed record credits the expert, and the credit is routed even after the poll that first saw it', async () => {
      const { store, w, f } = await setup()
      store.recordThreadResolution(7, 'T1', 'security', H0, 'attempt-1', followup(store), 1_000)
      w.threads[7] = [thread({ resolved: true })]
      await pollOnce(store, 2_000, { fetchers: f, ...opts })
      expect(store.confirmThreadResolution('T1', 'attempt-2')).toBe(false)
      expect(store.confirmThreadResolution('T1', 'attempt-1')).toBe(true)
      const r = await pollOnce(store, 3_000, { fetchers: f, ...opts })
      expect(r.events.map((e) => e.event)).toEqual([{ kind: 'thread_resolved', thread: 'T1', by: { kind: 'expert', name: 'security' } }])
      expect(t1(store)).toMatchObject({ resolvedBy: { kind: 'expert', name: 'security' }, resolvedAt: H0 })
    })

    it('unresolved, then re-resolved with no resolver on record: still blocks', async () => {
      const { store, w, f } = await setup()
      store.recordThreadResolution(7, 'T1', 'security', H0, 'attempt-1', followup(store), 1_000)
      store.confirmThreadResolution('T1', 'attempt-1')
      w.threads[7] = [thread({ resolved: true })]
      await pollOnce(store, 2_000, { fetchers: f, ...opts })
      expect(t1(store)?.resolvedBy).toEqual({ kind: 'expert', name: 'security' })
      // Single-use: the record is consumed by the poll that credited it.
      expect(store.daemonResolutions(7).size).toBe(0)
      // Unresolving bumps updated_at (an all-resolved PR is otherwise not re-read).
      w.prs = [item(7, { updatedAt: 't1' })]
      w.threads[7] = [thread()]
      await pollOnce(store, 3_000, { fetchers: f, ...opts })
      expect(store.daemonResolutions(7).size).toBe(0)
      w.threads[7] = [thread({ resolved: true })]
      const r = await pollOnce(store, 4_000, { fetchers: f, ...opts })
      expect(r.events.map((e) => e.event)).toEqual([{ kind: 'thread_resolved', thread: 'T1', by: { kind: 'unknown', login: '' } }])
      expect(t1(store)?.resolvedBy).toBeUndefined()
      expect(t1(store)?.blocking).toBe(true)
    })

    it('a credit is used once: it holds while seen resolved, and never passes to a later resolver', async () => {
      const { store, w, f } = await setup()
      store.recordThreadResolution(7, 'T1', 'security', H0, 'attempt-1', followup(store), 1_000)
      store.confirmThreadResolution('T1', 'attempt-1')
      w.threads[7] = [thread({ resolved: true })]
      const first = await pollOnce(store, 2_000, { fetchers: f, ...opts })
      expect(first.events.map((e) => e.event)).toEqual([{ kind: 'thread_resolved', thread: 'T1', by: { kind: 'expert', name: 'security' } }])
      expect(store.daemonResolutions(7).size).toBe(0)
      // Seen resolved again, unbroken: the credit holds and nothing is re-emitted.
      w.prs = [item(7, { updatedAt: 't1' })]
      expect((await pollOnce(store, 3_000, { fetchers: f, ...opts })).events).toEqual([])
      expect(t1(store)).toMatchObject({ resolvedBy: { kind: 'expert', name: 'security' }, resolvedAt: H0 })
      // Unresolved and re-resolved by a stranger between two polls (never seen
      // unresolved): the stranger is named, and the old credit does not pass to them.
      w.prs = [item(7, { updatedAt: 't2' })]
      w.threads[7] = [thread({ resolved: true, resolvedByLogin: 'outsider-user' })]
      const r = await pollOnce(store, 4_000, { fetchers: f, ...opts })
      expect(r.events).toEqual([])
      expect(t1(store)?.resolvedBy).toEqual({ kind: 'unknown', login: 'outsider-user' })
      expect(t1(store)?.blocking).toBe(true)
      // Nor does it come back if the resolver is then unnamed.
      w.prs = [item(7, { updatedAt: 't3' })]
      w.threads[7] = [thread({ resolved: true })]
      await pollOnce(store, 5_000, { fetchers: f, ...opts })
      expect(t1(store)?.resolvedBy).toBeUndefined()
    })
  })

  describe('isRelease (carry 10)', () => {
    const KNOPE = '[package]\nversioned_files = [\n  "package.json",\n]\nchangelog = "CHANGELOG.md"\n'
    const bump: FetchedFile = { path: 'package.json', changes: 2, status: 'modified', patch: '@@ -1,3 +1,3 @@\n {\n-  "version": "1.2.3",\n+  "version": "1.2.4",\n }' }

    it('a release-shaped PR on knope\'s branch is a release; the base\'s knope.toml is read', async () => {
      const { store } = tmpStore()
      const w = world()
      w.prs = [item(7, { headRef: 'release' })]
      w.files = { 7: [bump] }
      w.knopeToml = KNOPE
      const f = fakeFetchers(w)
      await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
      expect(store.getSnapshot(7)?.isRelease).toBe(true)
      expect(f.calls).toContain(`knope:${BASE}`)
      // Unchanged head: not re-judged, not re-read.
      f.calls.length = 0
      w.prs = [item(7, { headRef: 'release', updatedAt: 't1' })]
      await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
      expect(f.calls.filter((c) => c.startsWith('knope') || c.startsWith('files'))).toEqual([])
      expect(store.getSnapshot(7)?.isRelease).toBe(true)
    })

    it('a base change re-judges it against the new base\'s knope.toml, head unmoved', async () => {
      const { store } = tmpStore()
      const w = world()
      w.prs = [item(7, { headRef: 'release' })]
      w.files = { 7: [bump] }
      w.knopeToml = KNOPE
      const f = fakeFetchers(w)
      await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
      expect(store.getSnapshot(7)).toMatchObject({ isRelease: true, releaseBase: BASE })
      // The base moves (same updated_at, same head); its knope.toml no longer versions package.json.
      const NEW_BASE = 'c'.repeat(40)
      w.prs = [item(7, { headRef: 'release', base: NEW_BASE })]
      w.knopeToml = '[package]\nversioned_files = [\n  "Cargo.toml",\n]\n'
      f.calls.length = 0
      await pollOnce(store, 2, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
      expect(f.calls).toContain(`knope:${NEW_BASE}`)
      expect(f.calls).toContain('files:7')
      expect(store.getSnapshot(7)).toMatchObject({ isRelease: false, releaseBase: NEW_BASE })
    })

    it('a cross-repository head is never a release, and its base is never read', async () => {
      const { store } = tmpStore()
      const w = world()
      w.prs = [item(7, { headRef: 'release', crossRepo: true })]
      w.files = { 7: [bump] }
      w.knopeToml = KNOPE
      const f = fakeFetchers(w)
      await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
      expect(store.getSnapshot(7)?.isRelease).toBe(false)
      expect(f.calls.some((c) => c.startsWith('knope'))).toBe(false)
    })

    it.each<[string, Partial<PrListItem>, FetchedFile[]]>([
      ['another branch', { headRef: 'fleet/x' }, [bump]],
      ['a release branch that touches code', { headRef: 'release' }, [bump, { path: 'src/a.ts', changes: 1, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }]],
      ['a release branch with a binary change', { headRef: 'release' }, [{ ...bump, patch: undefined } as FetchedFile]],
    ])('not a release: %s', async (_why, over, files) => {
      const { store } = tmpStore()
      const w = world()
      w.prs = [item(7, over)]
      w.files = { 7: files.map((x) => (x.patch === undefined ? { path: x.path, changes: x.changes, status: x.status } : x)) }
      w.knopeToml = KNOPE
      const f = fakeFetchers(w)
      await pollOnce(store, 1, { fetchers: f, identities: ids, pollIntervalMs: 60_000 })
      expect(store.getSnapshot(7)?.isRelease).toBe(false)
      if (over.headRef !== 'release') expect(f.calls.some((c) => c.startsWith('knope'))).toBe(false)
    })
  })

  it('a full thread refresh every Nth poll sees an unresolve on an all-resolved PR', async () => {
    const { store } = tmpStore()
    const w = world()
    const resolved: RawThread = { id: 'T1', path: 'a.ts', resolved: true, outdated: false, resolvedByLogin: 'operator-user', comments: [cmt(SEC, 'issue: x')], truncated: false }
    w.threads[7] = [resolved]
    const f = fakeFetchers(w)
    const deps = { fetchers: f, identities: ids, pollIntervalMs: 60_000, fullThreadRefreshEvery: 3 }
    await pollOnce(store, 1, deps) // cycle 1: first sight reads threads
    // Unresolved behind the poller's back: updated_at does not move.
    w.threads[7] = [{ ...resolved, resolved: false, resolvedByLogin: null }]
    f.calls.length = 0
    await pollOnce(store, 2, deps) // cycle 2: nothing changed, nothing unresolved on record
    expect(f.calls).toEqual([])
    expect(store.prState(7, ids)?.threads[0]?.resolved).toBe(true)
    await pollOnce(store, 3, deps) // cycle 3: the full refresh
    expect(f.calls).toEqual(['threads:7'])
    const st = store.prState(7, ids)?.threads[0]
    expect(st).toMatchObject({ resolved: false, blocking: true })
    expect(store.nextPollCycle()).toBe(4)
    await expect(pollOnce(store, 4, { ...deps, fullThreadRefreshEvery: 0 })).rejects.toThrow(/positive integer/)
  })

  it('refuses to poll with overlapping identities', async () => {
    const { store } = tmpStore()
    await expect(pollOnce(store, 1, { fetchers: fakeFetchers(world()), identities: { ...ids, author: 'operator-user' }, pollIntervalMs: 60_000 })).rejects.toThrow(/twice/)
  })
})

// ---------------------------------------------------------------------------
// The HTTP layer
// ---------------------------------------------------------------------------

function fakeHttp(responses: ((req: VolleyHttpRequest) => { status: number; headers?: Record<string, string>; body?: unknown })[]): VolleyHttp & { reqs: VolleyHttpRequest[] } {
  const reqs: VolleyHttpRequest[] = []
  const fn = async (req: VolleyHttpRequest) => {
    reqs.push(req)
    const next = responses.shift()
    if (next === undefined) throw new Error(`unexpected request ${req.url}`)
    const r = next(req)
    return { status: r.status, headers: r.headers ?? {}, body: r.body === undefined ? '' : JSON.stringify(r.body) }
  }
  return Object.assign(fn, { reqs })
}

const TOKEN = 'ghs_' + 'A'.repeat(36)

describe('etagGet and the rate gate', () => {
  it('sends If-None-Match, and a 304 carries no body', async () => {
    const http = fakeHttp([() => ({ status: 304, headers: { etag: '"e1"' } })])
    const r = await etagGet('https://api.github.com/x', TOKEN, { etag: '"e1"', http, rate: new RateGate() })
    expect(r).toEqual({ status: 304, etag: '"e1"' })
    expect(http.reqs[0]?.headers['if-none-match']).toBe('"e1"')
    expect(http.reqs[0]?.headers['authorization']).toBe(`token ${TOKEN}`)
  })

  it('honours retry-after on 429 and refuses further reads without sending them', async () => {
    const rate = new RateGate()
    const http = fakeHttp([() => ({ status: 429, headers: { 'retry-after': '30' }, body: { message: 'secondary rate limit' } })])
    await expect(etagGet('https://api.github.com/x', TOKEN, { http, rate, now: () => 1_000 })).rejects.toMatchObject({ until: 31_000 })
    await expect(etagGet('https://api.github.com/x', TOKEN, { http, rate, now: () => 30_000 })).rejects.toBeInstanceOf(RateLimitedError)
    expect(http.reqs).toHaveLength(1)
    expect(rate.blockedUntil('core', 31_001)).toBeUndefined()
  })

  it('honours x-ratelimit-reset on a 403 with no quota left', async () => {
    const rate = new RateGate()
    const http = fakeHttp([() => ({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '500' }, body: { message: 'API rate limit exceeded' } })])
    await expect(etagGet('https://api.github.com/x', TOKEN, { http, rate, now: () => 1_000 })).rejects.toMatchObject({ until: 500_000 })
  })

  it('stops under the shared core floor, but still returns the page it got', async () => {
    const rate = new RateGate()
    const http = fakeHttp([() => ({ status: 200, headers: { 'x-ratelimit-remaining': String(CORE_FLOOR - 1), 'x-ratelimit-reset': '900', etag: '"e"' }, body: [] })])
    expect(await etagGet('https://api.github.com/x', TOKEN, { http, rate, now: () => 1_000 })).toEqual({ status: 200, body: [], etag: '"e"' })
    expect(rate.blockedUntil('core', 1_000)).toBe(900_000)
    expect(rate.blockedUntil('graphql', 1_000)).toBeUndefined()
  })

  it('a plain 403 is an error, never a back-off, and never carries the token', async () => {
    const rate = new RateGate()
    const http = fakeHttp([() => ({ status: 403, headers: { 'x-ratelimit-remaining': '4000' }, body: { message: `Resource not accessible by integration ${TOKEN}` } })])
    const err = await etagGet('https://api.github.com/x', TOKEN, { http, rate, now: () => 1 }).catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(RateLimitedError)
    expect(String(err)).toMatch(/HTTP 403 — Resource not accessible/)
    expect(String(err)).not.toContain(TOKEN)
  })
})

describe('graphql', () => {
  it('backs off on a RATE_LIMITED error in a 200 body; other errors throw their message, never the token', async () => {
    const rate = new RateGate()
    const limited = fakeHttp([() => ({ status: 200, body: { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] } })])
    await expect(graphql('q', {}, TOKEN, { http: limited, rate, now: () => 0 })).rejects.toBeInstanceOf(RateLimitedError)
    expect(rate.blockedUntil('graphql', 0)).toBeGreaterThan(0)
    expect(rate.blockedUntil('core', 0)).toBeUndefined()
    const bad = fakeHttp([() => ({ status: 200, body: { errors: [{ message: `Could not resolve ${TOKEN}` }] } })])
    const err = await graphql('q', {}, TOKEN, { http: bad, rate: new RateGate(), now: () => 0 }).catch((e: unknown) => String(e))
    expect(err).toMatch(/Could not resolve/)
    expect(err).not.toContain(TOKEN)
  })
})

describe('restFetchers', () => {
  const memCache = () => {
    const m = new Map<string, { etag: string; body: unknown }>()
    return { getHttp: (u: string) => m.get(u), putHttp: (u: string, etag: string, body: unknown) => { m.set(u, { etag, body }) }, m }
  }
  const noGql: GraphqlReader = { query: async () => { throw new Error('no graphql here') } }

  it('a PR whose merged read is 404 or 410 closed unmerged; any other failure is retried', async () => {
    const f = (status: number) => restFetchers({
      token: async () => TOKEN, cache: memCache(), gql: noGql,
      get: { http: fakeHttp([() => ({ status, body: { message: 'x' } })]), rate: new RateGate(), now: () => 1 },
    })
    expect(await f(404).merged(7)).toBe(false)
    expect(await f(410).merged(7)).toBe(false)
    await expect(f(500).merged(7)).rejects.toThrow(/HTTP 500/)
    const ok = restFetchers({
      token: async () => TOKEN, cache: memCache(), gql: noGql,
      get: { http: fakeHttp([() => ({ status: 200, body: { merged: true } })]), rate: new RateGate(), now: () => 1 },
    })
    expect(await ok.merged(7)).toBe(true)
  })

  it('reuses the cached page on 304 and pages until a short page', async () => {
    const cache = memCache()
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { login: 'octo-author' }, body: 'x' }))
    const http = fakeHttp([
      () => ({ status: 200, headers: { etag: '"p1"' }, body: full }),
      () => ({ status: 200, headers: { etag: '"p2"' }, body: [{ id: 101, user: { login: 'operator-user' }, body: '/review crypto' }] }),
      (req) => ({ status: req.headers['if-none-match'] === '"p1"' ? 304 : 500 }),
      (req) => ({ status: req.headers['if-none-match'] === '"p2"' ? 304 : 500 }),
    ])
    const f = restFetchers({ token: async () => TOKEN, cache, gql: noGql, get: { http, rate: new RateGate(), now: () => 1 } })
    expect(await f.issueComments(7)).toHaveLength(101)
    expect(await f.issueComments(7)).toHaveLength(101)
    expect(http.reqs.map((r) => r.url.replace(/^.*\/repos\/[^/]+\/[^/]+\//, ''))).toEqual([
      'issues/7/comments?per_page=100&page=1', 'issues/7/comments?per_page=100&page=2',
      'issues/7/comments?per_page=100&page=1', 'issues/7/comments?per_page=100&page=2',
    ])
  })

  it('a list longer than the page cap is an error, not a silent truncation', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.ts`, changes: 1, status: 'modified' }))
    const http = fakeHttp(Array.from({ length: 30 }, () => () => ({ status: 200, body: full })))
    const f = restFetchers({ token: async () => TOKEN, cache: memCache(), gql: noGql, get: { http, rate: new RateGate(), now: () => 1 } })
    await expect(f.files(7)).rejects.toThrow(/more than 3000 items/)
  })

  it('reads knope.toml at the base commit', async () => {
    const http = fakeHttp([() => ({ status: 200, headers: { etag: '"k"' }, body: { encoding: 'base64', content: Buffer.from('[package]\n').toString('base64') } })])
    const f = restFetchers({ token: async () => TOKEN, cache: memCache(), gql: noGql, get: { http, rate: new RateGate(), now: () => 1 } })
    expect(await f.knopeToml(BASE)).toBe('[package]\n')
    expect(http.reqs[0]?.url).toContain(`/contents/knope.toml?ref=${BASE}`)
    await expect(f.knopeToml('main')).rejects.toThrow(/not a commit sha/)
  })

  it('reads the open PRs from the fixture through the REST shape', async () => {
    const http = fakeHttp([() => ({ status: 200, headers: { etag: '"l"' }, body: fx('pulls-open.json') })])
    const f = restFetchers({ token: async () => TOKEN, cache: memCache(), gql: noGql, get: { http, rate: new RateGate(), now: () => 1 } })
    expect((await f.openPrs()).map((p) => p.pr)).toEqual([101, 102, 103])
    expect(http.reqs[0]?.url).toContain('pulls?state=open&per_page=100&page=1')
  })
})

describe('expertToken', () => {
  const expert = { name: 'security', appIdEnv: 'VOLLEY_SECURITY_APP_ID', keyFile: '~/.llamenos-fleet/volley/security.pem' }

  it('mints with the expert\'s own App id and key, never the gate App\'s installation, and caches until 5 minutes before expiry', async () => {
    clearExpertTokens()
    let clock = 0
    const seen: Record<string, string | undefined>[] = []
    const mint = async (o: { env?: Record<string, string | undefined> }) => { seen.push(o.env ?? {}); return `tok-${seen.length}` }
    const env = { VOLLEY_SECURITY_APP_ID: '123', FLEET_REVIEW_APP_ID: '999', FLEET_REVIEW_APP_INSTALLATION_ID: '555' }
    const now = () => clock
    expect(await expertToken(expert, { env, now, mint })).toBe('tok-1')
    expect(seen[0]?.['FLEET_REVIEW_APP_ID']).toBe('123')
    expect(seen[0]?.['FLEET_REVIEW_APP_KEY_PATH']).toMatch(/\/\.llamenos-fleet\/volley\/security\.pem$/)
    expect(seen[0]?.['FLEET_REVIEW_APP_KEY_PATH']?.startsWith('~')).toBe(false)
    expect(seen[0]?.['FLEET_REVIEW_APP_INSTALLATION_ID']).toBeUndefined()
    clock = 54 * 60_000
    expect(await expertToken(expert, { env, now, mint })).toBe('tok-1')
    clock = 55 * 60_000
    expect(await expertToken(expert, { env, now, mint })).toBe('tok-2')
    clearExpertTokens()
  })

  it('refuses the gate App: by variable, by resolved id, by key file', () => {
    clearExpertTokens()
    const env = { VOLLEY_SECURITY_APP_ID: '123', FLEET_REVIEW_APP_ID: '999' }
    expect(() => expertApp({ ...expert, appIdEnv: 'FLEET_REVIEW_APP_ID' }, env)).toThrow(/gate App's id variable/)
    expect(() => expertApp(expert, { ...env, VOLLEY_SECURITY_APP_ID: '999' })).toThrow(/names the gate App/)
    expect(() => expertApp({ ...expert, keyFile: '~/.llamenos-fleet/review-app.pem' }, env)).toThrow(/gate App's key/)
    expect(() => expertApp({ ...expert, keyFile: '/tmp/k.pem' }, { ...env, FLEET_REVIEW_APP_KEY_PATH: '/tmp/k.pem' })).toThrow(/gate App's key/)
    expect(() => expertApp(expert, { FLEET_REVIEW_APP_ID: '999' })).toThrow(/not set/)
    expect(expertApp(expert, env).appId).toBe('123')
  })

  it('claims an App before minting: two concurrent mints with one App id, one wins', async () => {
    clearExpertTokens()
    const env = { VOLLEY_SECURITY_APP_ID: '123', VOLLEY_CRYPTO_APP_ID: '123' }
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const mint = async () => { await gate; return 'tok' }
    const a = expertToken(expert, { env, mint })
    const b = expertToken({ name: 'crypto', appIdEnv: 'VOLLEY_CRYPTO_APP_ID', keyFile: '~/.llamenos-fleet/volley/crypto.pem' }, { env, mint })
    release()
    const results = await Promise.allSettled([a, b])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    clearExpertTokens()
  })

  it('refuses two experts sharing an App or a key', async () => {
    clearExpertTokens()
    const mint = async () => 'tok'
    const env = { VOLLEY_SECURITY_APP_ID: '123', VOLLEY_CRYPTO_APP_ID: '123', VOLLEY_SPEC_APP_ID: '456' }
    await expertToken(expert, { env, mint })
    await expect(expertToken({ name: 'crypto', appIdEnv: 'VOLLEY_CRYPTO_APP_ID', keyFile: '~/.llamenos-fleet/volley/crypto.pem' }, { env, mint }))
      .rejects.toThrow(/shares its App with security/)
    await expect(expertToken({ name: 'spec', appIdEnv: 'VOLLEY_SPEC_APP_ID', keyFile: expert.keyFile }, { env, mint }))
      .rejects.toThrow(/shares its key file with security/)
    clearExpertTokens()
  })
})

describe('the daemon\'s read path (fix round 2)', () => {
  it('mints the read token from an expert App, down-scoped to contents, pull_requests and metadata read', async () => {
    clearExpertTokens()
    const seen: unknown[] = []
    const token = await readToken({ name: 'security', appIdEnv: 'VOLLEY_SECURITY_APP_ID', keyFile: '~/.llamenos-fleet/volley/security.pem' }, {
      env: { VOLLEY_SECURITY_APP_ID: '101' },
      mint: async (o) => { seen.push(o.permissions); return 'ghs_read_only' },
    })
    expect(token).toBe('ghs_read_only')
    expect(seen).toEqual([{ contents: 'read', pull_requests: 'read', metadata: 'read' }])
    expect(READ_PERMISSIONS).toEqual({ contents: 'read', pull_requests: 'read', metadata: 'read' })
    clearExpertTokens()
  })

  it('the GraphQL reader sends only its known read queries, by exact text (R44)', async () => {
    let sent = 0
    const reader = graphqlReader(async () => 't', { http: async () => { sent++; return { status: 200, headers: {}, body: '{"data":{}}' } } })
    expect(READ_QUERIES.size).toBe(2)
    for (const q of READ_QUERIES) await reader.query(q, {})
    expect(sent).toBe(2)
    const [known = ''] = [...READ_QUERIES]
    for (const bad of [
      'query A($x: String = "{") { a } mutation B { b }',
      known.replace('query(', 'query (').replace(/\n/, '\n '),
      `${known} `,
      '{ repository(owner: "o", name: "n") { id } }',
      'mutation { resolveReviewThread(input: {threadId: "x"}) { thread { id } } }',
    ]) await expect(reader.query(bad, {}), bad).rejects.toThrow(/known read queries/)
    expect(sent).toBe(2)
  })

})
