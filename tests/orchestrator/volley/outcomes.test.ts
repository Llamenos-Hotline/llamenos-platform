import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ThreadComment } from '../../../orchestrator/src/volley/github.js'
import { classifyThread, recordSnapshotOutcomes } from '../../../orchestrator/src/volley/metrics/outcomes.js'
import { fpComments, threadHistory, toThreadState, type Identities, type SnapThread, type Snapshot } from '../../../orchestrator/src/volley/poller.js'
import { openStore } from '../../../orchestrator/src/volley/store.js'

const ids: Identities = { experts: { 'volley-security[bot]': 'security' }, author: 'octo-author', operator: 'operator-user' }
const SEC = 'volley-security[bot]'
const AUTHOR = 'octo-author'
const OP = 'operator-user'
const FIX = 'f1'.repeat(20)
const H0 = '0'.repeat(40)
const BASE = 'b'.repeat(40)

let nextId = 1
const cmt = (by: string, body: string, over: Partial<ThreadComment> = {}): ThreadComment =>
  ({ id: nextId++, by, body, at: '2026-12-03T10:00:00Z', reviewId: null, thumbsDown: [], ...over })
const thr = (id: string, comments: ThreadComment[], over: Partial<SnapThread> = {}): SnapThread =>
  ({ id, path: 'src/a.ts', resolved: false, outdated: false, resolvedByLogin: null, comments, truncated: false, ...over })

/** Classify through the same readers the daemon uses. */
function classify(t: SnapThread, threadMap: Record<string, string> = {}) {
  const state = toThreadState(t, ids)
  if (state === undefined) throw new Error('not a volley thread')
  return classifyThread(state, threadHistory(t, ids), threadMap, fpComments({ threads: [t] } as Snapshot, ids))
}

describe('classifyThread', () => {
  it('fixed: the daemon pushed a fix for the thread and its expert resolved it', () => {
    const t = thr('T1', [cmt(SEC, 'issue: x')], { resolved: true, resolvedByLogin: SEC })
    expect(classify(t, { T1: FIX })).toBe('fixed')
  })

  it('fixed: the author said resolved and the expert cleared the thread', () => {
    const t = thr('T1', [cmt(SEC, 'issue: x'), cmt(AUTHOR, `resolved: fixed in ${FIX}`)], { resolved: true, resolvedByLogin: SEC })
    expect(classify(t)).toBe('fixed')
  })

  it('accepted-dispute: the author disagreed and the expert (or operator) cleared it with no change', () => {
    const disagree = [cmt(SEC, 'issue: x'), cmt(AUTHOR, 'disagree: not reachable')]
    expect(classify(thr('T1', disagree, { resolved: true, resolvedByLogin: SEC }))).toBe('accepted-dispute')
    expect(classify(thr('T2', disagree, { resolved: true, resolvedByLogin: OP }))).toBe('accepted-dispute')
    expect(classify(thr('T3', [cmt(SEC, 'issue: x')], { resolved: true, resolvedByLogin: OP }))).toBe('accepted-dispute')
  })

  it('downgraded: the expert lowered its own blocking comment', () => {
    const t = thr('T1', [cmt(SEC, 'issue: x'), cmt(AUTHOR, 'disagree: minor'), cmt(SEC, 'issue (non-blocking): fair, minor')])
    expect(classify(t)).toBe('downgraded')
  })

  it('a later blocking comment undoes the downgrade', () => {
    const t = thr('T1', [cmt(SEC, 'issue: x'), cmt(SEC, 'issue (non-blocking): ok'), cmt(SEC, 'issue: no, it is real')])
    expect(classify(t)).toBe('open')
  })

  it('deferred: the author deferred it to an issue and it was cleared', () => {
    const t = thr('T1', [cmt(SEC, 'suggestion: x'), cmt(AUTHOR, 'deferred: tracked in #123')], { resolved: true, resolvedByLogin: SEC })
    expect(classify(t)).toBe('deferred')
  })

  it('operator-fp: an operator thumbs-down on the expert comment', () => {
    const t = thr('T1', [cmt(SEC, 'issue: x', { thumbsDown: [OP] })])
    expect(classify(t)).toBe('operator-fp')
  })

  it('operator-fp overrides fixed: a fixed false positive still counts against precision', () => {
    const t = thr('T1', [cmt(SEC, 'issue: x', { thumbsDown: [OP] })], { resolved: true, resolvedByLogin: SEC })
    expect(classify(t, { T1: FIX })).toBe('operator-fp')
  })

  it('a thumbs-down from anyone but the operator is not the flag', () => {
    const t = thr('T1', [cmt(SEC, 'issue: x', { thumbsDown: ['outsider-user'] })])
    expect(classify(t)).toBe('open')
  })

  it('open: a blocker the author resolved itself is not cleared', () => {
    const t = thr('T1', [cmt(SEC, 'issue: x'), cmt(AUTHOR, `resolved: fixed in ${FIX}`)], { resolved: true, resolvedByLogin: AUTHOR })
    expect(classify(t, { T1: FIX })).toBe('open')
  })

  it('open: unresolved with no word from anyone', () => {
    expect(classify(thr('T1', [cmt(SEC, 'issue: x')]))).toBe('open')
  })

  it('a non-blocking comment the author fixed is fixed', () => {
    const t = thr('T1', [cmt(SEC, 'nitpick: x'), cmt(AUTHOR, `resolved: fixed in ${FIX}`)])
    expect(classify(t)).toBe('fixed')
  })
})

describe('recordSnapshotOutcomes', () => {
  const snap = (threads: SnapThread[]): Snapshot => ({
    pr: 7, updatedAt: 't0', closed: false, author: AUTHOR, title: 'T', body: '', headRef: 'fleet/x', head: H0, base: BASE, draft: false,
    labels: [], labelActors: {}, queued: false, reviews: [], threads, comments: [], files: [], commits: [], isRelease: false, releaseBase: BASE,
    threadReviewIds: [], threadReviewsTruncated: false, deferredReviews: [],
  })
  const open = () => openStore(join(mkdtempSync(join(tmpdir(), 'volley-outcomes-')), 'volley.db'))

  it('stores each volley thread with its expert and whether it blocked, and skips foreign threads', () => {
    const s = open()
    const sn = snap([
      thr('T1', [cmt(SEC, 'issue: x'), cmt(SEC, 'issue (non-blocking): ok')]),
      thr('T2', [cmt(SEC, 'nitpick: y')]),
      thr('T3', [cmt('outsider-user', 'issue: z')]),
    ])
    s.putSnapshot(sn)
    recordSnapshotOutcomes(s, sn, ids, 100)
    expect(s.threadOutcomes()).toEqual([
      { thread: 'T1', pr: 7, outcome: 'downgraded', at: 100, expert: 'security', blocking: true },
      { thread: 'T2', pr: 7, outcome: 'open', at: 100, expert: 'security', blocking: false },
    ])
    s.close()
  })

  it('uses the daemon\'s pushes as the fix evidence, and keeps the time an outcome last changed', () => {
    const s = open()
    const t = thr('T1', [cmt(SEC, 'issue: x')])
    s.putSnapshot(snap([t]))
    recordSnapshotOutcomes(s, snap([t]), ids, 100)
    recordSnapshotOutcomes(s, snap([t]), ids, 200)
    expect(s.threadOutcomes()[0]).toMatchObject({ outcome: 'open', at: 100 })
    s.recordPush(7, FIX, { T1: FIX }, 150)
    recordSnapshotOutcomes(s, snap([{ ...t, resolved: true, resolvedByLogin: SEC }]), ids, 300)
    expect(s.threadOutcomes()[0]).toMatchObject({ outcome: 'fixed', at: 300 })
    s.close()
  })

  it('an open blocker of an escalated expert is escalated', () => {
    const s = open()
    const sn = snap([thr('T1', [cmt(SEC, 'issue: x')])])
    s.putSnapshot(sn)
    s.select(7, 'security', 'globs')
    s.setEscalated(7, 'security', true)
    recordSnapshotOutcomes(s, sn, ids, 100)
    expect(s.threadOutcomes()[0]?.outcome).toBe('escalated')
    s.close()
  })
})
