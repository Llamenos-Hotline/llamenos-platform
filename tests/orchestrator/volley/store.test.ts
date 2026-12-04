import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { VOLLEY_DIR, VOLLEY_STORE_FILE } from '../../../orchestrator/src/paths.js'
import type { Identities, Snapshot } from '../../../orchestrator/src/volley/poller.js'
import { PRE_EXISTING_BODY_MAX, PRE_EXISTING_SUBJECT_MAX, openStore, type Store } from '../../../orchestrator/src/volley/store.js'

const H0 = '0'.repeat(40)
const H1 = '1'.repeat(40)
const BASE = 'b'.repeat(40)
const ids: Identities = { experts: { 'volley-security[bot]': 'security' }, author: 'octo-author', operator: 'operator-user' }

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  pr: 7, updatedAt: 't0', closed: false, author: 'octo-author', title: 'T', body: '', headRef: 'fleet/x', head: H0, base: BASE, draft: false,
  labels: [], labelActors: {}, queued: false, reviews: [], threads: [], comments: [], files: [], commits: [], isRelease: false, releaseBase: BASE,
  threadReviewIds: [], threadReviewsTruncated: false, deferredReviews: [], ...over,
})

type S = ReturnType<typeof openStore>
let jobN = 0
/** A fresh review job for `expert` on PR 7; returns its id. */
const job = (s: S, expert = 'security', pr = 7): string => {
  const id = `j${++jobN}`
  s.recordJob({ id, pr, expert, kind: 'review', head: H0, startedAt: jobN })
  return id
}
const verdict = (state: 'APPROVED' | 'CHANGES_REQUESTED', sha = H1, patchIds: Record<string, string> = {}) =>
  ({ expert: 'security', state, sha, base: BASE, patchIds })

const dbPath = (): string => join(mkdtempSync(join(tmpdir(), 'volley-store-')), 'nested', 'volley.db')

const open2 = (): Store => openStore(dbPath())

describe('pre-existing findings', () => {
  const finding = { pr: 7, expert: 'security', subject: 'token compared with ===', body: 'timing leak', securityRelevant: true }

  it('keeps the first sighting per (PR, expert, path, subject), lists oldest first, and filters by since', () => {
    const s = open2()
    expect(s.addPreExisting({ ...finding, path: 'a.ts', line: 3 }, 100)).toBe(true)
    expect(s.addPreExisting({ ...finding, path: 'a.ts', line: 9 }, 200)).toBe(false)
    expect(s.addPreExisting({ ...finding, pr: 8, securityRelevant: false }, 300)).toBe(true)
    expect(s.preExisting()).toEqual([
      { ...finding, path: 'a.ts', line: 3, recordedAt: 100 },
      { ...finding, pr: 8, securityRelevant: false, recordedAt: 300 },
    ])
    expect(s.preExisting(150).map((f) => f.pr)).toEqual([8])
  })

  it('caps the subject at 200 and the body at 1,000 characters', () => {
    const s = open2()
    s.addPreExisting({ ...finding, subject: 's'.repeat(500), body: 'b'.repeat(5000) }, 1)
    const [f] = s.preExisting()
    expect([...(f?.subject ?? '')]).toHaveLength(PRE_EXISTING_SUBJECT_MAX)
    expect([...(f?.body ?? '')]).toHaveLength(PRE_EXISTING_BODY_MAX)
    expect(f?.body.endsWith('…')).toBe(true)
    expect(PRE_EXISTING_SUBJECT_MAX).toBe(200)
    expect(PRE_EXISTING_BODY_MAX).toBe(1000)
  })

  it('migrates the first table shape: drops head and job_id, caps the texts, flags nothing', () => {
    const file = dbPath()
    const first = openStore(file)
    first.close()
    const raw = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file)
    raw.exec('DROP TABLE pre_existing')
    raw.exec(`CREATE TABLE pre_existing (pr INTEGER NOT NULL, expert TEXT NOT NULL, path TEXT NOT NULL, subject TEXT NOT NULL,
      line INTEGER, body TEXT NOT NULL, head TEXT NOT NULL, job_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (pr, expert, path, subject))`)
    raw.prepare('INSERT INTO pre_existing VALUES (7, \'security\', \'a.ts\', ?, 3, ?, ?, \'j1\', 5)').run('s'.repeat(300), 'b'.repeat(3000), H0)
    raw.close()
    const s = openStore(file)
    const [f] = s.preExisting()
    expect(f?.subject).toHaveLength(PRE_EXISTING_SUBJECT_MAX)
    expect(f?.body).toHaveLength(PRE_EXISTING_BODY_MAX)
    expect(f).toMatchObject({ pr: 7, expert: 'security', path: 'a.ts', line: 3, securityRelevant: false, recordedAt: 5 })
    expect(Object.keys(f ?? {})).not.toContain('head')
  })

  it('survive dropping the PR', () => {
    const s = open2()
    s.addPreExisting(finding, 100)
    s.dropPr(7)
    expect(s.preExisting()).toHaveLength(1)
  })
})

describe('volley store', () => {
  it('lives under FLEET_HOME in tests', () => {
    expect(VOLLEY_DIR.startsWith(process.env['FLEET_HOME'] ?? '/nonexistent')).toBe(true)
    expect(VOLLEY_STORE_FILE.startsWith(VOLLEY_DIR)).toBe(true)
  })

  it('runs in WAL mode', () => {
    const path = dbPath()
    const s = openStore(path)
    s.putSnapshot(snap())
    expect(existsSync(`${path}-wal`)).toBe(true)
    s.close()
  })

  it('survives reopening: snapshots, experts, verdicts, pushes, resolutions, outbox, HTTP cache', () => {
    const path = dbPath()
    const a = openStore(path)
    const evs = a.commitPoll(snap({ head: H1 }), [{ kind: 'opened' }], [], 1)
    a.select(7, 'security', 'globs')
    a.bumpRound(7, 'security')
    a.recordVerdict(7, verdict('APPROVED', H1, { 'a.ts': 'p1' }), job(a), 2)
    a.recordPush(7, H1, { T1: H1 }, 3)
    a.recordThreadResolution(7, 'T1', 'security', H1, 'att-1', job(a), 3)
    a.confirmThreadResolution('T1', 'att-1')
    a.putHttp('https://api.github.com/x', '"e"', [{ id: 1 }])
    a.close()

    const b = openStore(path)
    expect(b.getSnapshot(7)?.head).toBe(H1)
    expect(b.openPrs()).toEqual([7])
    expect(b.pendingEvents()).toEqual(evs)
    expect(b.rounds(7, 'security')).toBe(1)
    expect(b.ownPushes(7)).toEqual(new Map([[H1, { T1: H1 }]]))
    expect(b.daemonResolutions(7)).toEqual(new Map([['T1', { expert: 'security', sha: H1 }]]))
    expect(b.getHttp('https://api.github.com/x')).toEqual({ etag: '"e"', body: [{ id: 1 }] })
    expect(b.prState(7, ids)?.experts['security']).toEqual({
      selected: true, selectedBy: 'globs', rounds: 1, escalated: false,
      lastOpinion: { state: 'APPROVED', sha: H1, base: BASE, patchIds: { 'a.ts': 'p1' } },
    })
    b.close()
  })

  it('acks events out of the outbox', () => {
    const s = openStore(dbPath())
    const [e1, e2] = s.commitPoll(snap(), [{ kind: 'opened' }, { kind: 'queue_entered' }], [], 1)
    s.ackEvent(e1?.id ?? -1)
    expect(s.pendingEvents()).toEqual([e2])
    s.close()
  })

  it('a closed PR leaves the open list; dropPr forgets it', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    s.putSnapshot(snap({ pr: 8, closed: true }))
    expect(s.openPrs()).toEqual([7])
    s.select(7, 'security', 'globs')
    s.dropPr(7)
    expect(s.getSnapshot(7)).toBeUndefined()
    expect(s.prState(7, ids)).toBeUndefined()
    expect(s.rounds(7, 'security')).toBe(0)
    s.close()
  })

  it('a verdict needs real shas: never a branch name for the base', () => {
    const s = openStore(dbPath())
    expect(() => s.recordVerdict(7, { ...verdict('APPROVED'), base: 'main' }, job(s), 1)).toThrow(/base/)
    expect(() => s.recordVerdict(7, { ...verdict('APPROVED'), sha: 'HEAD' }, job(s), 1)).toThrow(/sha/)
    expect(() => s.setCarriedTo(7, 'security', 'main')).toThrow()
    expect(() => s.recordPush(7, 'fleet/x', {}, 1)).toThrow()
    s.close()
  })

  it('a new verdict clears carriedTo', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    s.recordVerdict(7, verdict('APPROVED', H0), job(s), 1)
    s.setCarriedTo(7, 'security', H1)
    expect(s.prState(7, ids)?.experts['security']?.carriedTo).toBe(H1)
    s.recordVerdict(7, verdict('CHANGES_REQUESTED', H1), job(s), 2)
    expect(s.prState(7, ids)?.experts['security']).toMatchObject({ lastOpinion: { state: 'CHANGES_REQUESTED', sha: H1 } })
    expect(s.prState(7, ids)?.experts['security']?.carriedTo).toBeUndefined()
    s.close()
  })

  it('lastReviewed never moves back, and a job queued before a dismissal never sets it', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    const queue = (id: string, head: string) => s.recordJob({ id, pr: 7, expert: 'security', kind: 'review', head, startedAt: 1 })
    queue('old', H0)
    queue('new', H1)
    expect(s.setLastReviewed(7, 'security', H1, 'new')).toBe(true)
    expect(s.setLastReviewed(7, 'security', H0, 'old')).toBe(false)
    expect(s.prState(7, ids)?.experts['security']?.lastReviewed).toBe(H1)

    queue('before-dismissal', H1)
    s.setCarriedTo(7, 'security', H1)
    s.recordDismissal(7, 'security', 5)
    expect(s.epoch(7, 'security')).toBe(1)
    const es = s.prState(7, ids)?.experts['security']
    expect(es?.lastReviewed).toBeUndefined()
    expect(es?.carriedTo).toBeUndefined()
    expect(es?.lastOpinion).toBeUndefined() // a dismissal of nothing on record: no opinion
    expect(s.setLastReviewed(7, 'security', H1, 'before-dismissal')).toBe(false)
    queue('after-dismissal', H1)
    expect(s.setLastReviewed(7, 'security', H1, 'after-dismissal')).toBe(true)
    expect(() => s.setLastReviewed(7, 'crypto', H1, 'after-dismissal')).toThrow(/not crypto's/)
    s.close()
  })

  it('a dismissal keeps the dismissed opinion\'s own shas; with none on record, no opinion and no empty shas', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    s.recordVerdict(7, verdict('APPROVED', H1, { 'a.ts': 'p' }), job(s), 1)
    s.recordDismissal(7, 'security', 2)
    expect(s.prState(7, ids)?.experts['security']?.lastOpinion).toEqual({ state: 'DISMISSED', sha: H1, base: BASE, patchIds: { 'a.ts': 'p' } })
    s.recordDismissal(7, 'crypto', 3)
    const crypto = s.prState(7, ids)?.experts['crypto']
    expect(crypto?.lastOpinion).toBeUndefined()
    expect(crypto?.lastReviewed).toBeUndefined()
    expect(s.epoch(7, 'crypto')).toBe(1)
    s.close()
  })

  it('verdicts are fenced like lastReviewed: a job queued before a dismissal cannot record one after it', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    const before = job(s)
    s.recordDismissal(7, 'security', 1)
    expect(s.recordVerdict(7, verdict('APPROVED'), before, 2)).toBe(false)
    expect(s.prState(7, ids)?.experts['security']?.lastOpinion).toBeUndefined()
    // …nor can an older job overwrite a newer one's verdict.
    const older = job(s)
    const newer = job(s)
    expect(s.recordVerdict(7, verdict('CHANGES_REQUESTED'), newer, 3)).toBe(true)
    expect(s.recordVerdict(7, verdict('APPROVED'), older, 4)).toBe(false)
    expect(s.prState(7, ids)?.experts['security']?.lastOpinion?.state).toBe('CHANGES_REQUESTED')
    expect(() => s.recordVerdict(7, { ...verdict('APPROVED'), expert: 'crypto' }, newer, 5)).toThrow(/not crypto's/)
    s.close()
  })

  it('dropPr moves the PR epoch on: a job from before the drop matches nothing after a reopen', () => {
    const path = dbPath()
    const a = openStore(path)
    a.putSnapshot(snap())
    const stale = job(a)
    a.putHttp('https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=1', '"e"', [])
    a.putHttp('https://api.github.com/repos/o/r/issues/70/comments?per_page=100&page=1', '"e"', [])
    a.dropPr(7)
    a.close()
    const b = openStore(path)
    b.putSnapshot(snap())
    expect(b.epoch(7, 'security')).toBe(0)
    expect(b.setLastReviewed(7, 'security', H1, stale)).toBe(false)
    expect(b.recordVerdict(7, verdict('APPROVED'), stale, 1)).toBe(false)
    expect(b.setLastReviewed(7, 'security', H1, job(b))).toBe(true)
    expect(b.getHttp('https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=1')).toBeUndefined()
    expect(b.getHttp('https://api.github.com/repos/o/r/issues/70/comments?per_page=100&page=1')).toBeDefined()
    b.close()
  })

  it('resolution records: only confirmed ones count, attempts must match, stale attempts expire', () => {
    const s = openStore(dbPath())
    s.recordThreadResolution(7, 'T1', 'security', H1, 'att-1', job(s), 1_000)
    expect(s.daemonResolutions(7).size).toBe(0)
    expect(s.confirmThreadResolution('T1', 'att-0')).toBe(false)
    expect(s.confirmThreadResolution('T1', 'att-1')).toBe(true)
    expect(s.daemonResolutions(7)).toEqual(new Map([['T1', { expert: 'security', sha: H1 }]]))
    // A new attempt replaces the record and is unconfirmed again.
    s.recordThreadResolution(7, 'T1', 'security', H0, 'att-2', job(s), 2_000)
    expect(s.daemonResolutions(7).size).toBe(0)
    s.expireResolutionAttempts(2_001)
    expect(s.confirmThreadResolution('T1', 'att-2')).toBe(false)
    expect(() => s.recordThreadResolution(7, 'T2', 'security', 'main', 'att-3', job(s), 1)).toThrow()
    s.close()
  })

  it('a resolution record is fenced like a verdict: a follow-up queued before a dismissal or a drop records nothing', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    const beforeDismissal = job(s)
    s.recordDismissal(7, 'security', 1)
    expect(s.recordThreadResolution(7, 'T1', 'security', H1, 'att-1', beforeDismissal, 2)).toBe(false)
    expect(s.confirmThreadResolution('T1', 'att-1')).toBe(false)
    const beforeDrop = job(s)
    s.dropPr(7)
    expect(s.recordThreadResolution(7, 'T1', 'security', H1, 'att-2', beforeDrop, 3)).toBe(false)
    expect(s.recordThreadResolution(7, 'T1', 'security', H1, 'att-3', job(s), 4)).toBe(true)
    expect(() => s.recordThreadResolution(7, 'T1', 'crypto', H1, 'att-4', job(s), 5)).toThrow(/not crypto's/)
    s.close()
  })

  it('rounds, escalation, reset and reviewPending', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    expect(s.rounds(7, 'security')).toBe(0)
    expect(s.bumpRound(7, 'security')).toBe(1)
    expect(s.bumpRound(7, 'security')).toBe(2)
    s.setEscalated(7, 'security', true)
    s.setReviewPending(7, 'security', H1)
    expect(s.prState(7, ids)?.experts['security']).toMatchObject({ rounds: 2, escalated: true, reviewPending: H1 })
    s.resetExpert(7, 'security')
    s.setReviewPending(7, 'security', undefined)
    const es = s.prState(7, ids)?.experts['security']
    expect(es).toMatchObject({ rounds: 0, escalated: false })
    expect(es?.reviewPending).toBeUndefined()
    s.close()
  })

  it('selection keeps the first reason an expert was selected', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    s.select(7, 'security', 'globs')
    s.select(7, 'security', 'command')
    expect(s.prState(7, ids)?.experts['security']?.selectedBy).toBe('globs')
    s.close()
  })

  it('usage adds up per PR; thread outcomes are recorded', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    s.recordJob({ id: 'j1', pr: 7, expert: 'security', kind: 'review', head: H0, startedAt: 1 })
    s.recordJob({ id: 'j2', pr: 7, kind: 'author_respond', head: H0, startedAt: 2 })
    s.recordUsage('j1', { input: 100, cacheRead: 1000, cacheWrite: 0, output: 50 }, { engine: 'claude' })
    s.recordUsage('j2', { input: 10, cacheRead: 0, cacheWrite: 8, output: 0 }, { engine: 'codex' })
    expect(s.budgetUsed(7)).toBe(100 + 50 + 100 + 10 + 10)
    expect(s.prState(7, ids)?.budgetUsed).toBe(270)
    expect(() => s.recordUsage('nope', { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }, {})).toThrow(/unknown job/)
    s.recordThreadOutcome(7, 'T1', 'open', { expert: 'security', blocking: true }, 1)
    s.recordThreadOutcome(7, 'T1', 'fixed', { expert: 'security', blocking: true }, 2)
    expect(s.threadOutcome('T1')).toBe('fixed')
    s.close()
  })

  it('keeps a cumulative round count that a re-summon does not reset', () => {
    const s = open2()
    s.bumpRound(7, 'security')
    s.bumpRound(7, 'security')
    s.resetExpert(7, 'security')
    s.bumpRound(7, 'security')
    expect(s.rounds(7, 'security')).toBe(1)
    s.putSnapshot(snap({ closed: true }))
    s.dropPr(7, 5)
    expect(s.prSettlements()[0]).toMatchObject({ pr: 7, rounds: 3 })
    s.close()
  })

  it('prState joins the snapshot to the router\'s view', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap({
      author: 'operator-user', queued: true,
      commits: [{ sha: H0, authorLogin: 'x', committerLogin: 'x', verified: true, message: 'wip [skip ci]' }],
      threads: [{ id: 'T1', path: 'a.ts', resolved: false, outdated: false, resolvedByLogin: null, truncated: false,
        comments: [{ id: 1, by: 'volley-security[bot]', body: 'issue: x', at: 't', reviewId: 1, thumbsDown: [] }] }],
    }))
    expect(s.prState(7, ids, { 'a.ts': 'p' })).toEqual({
      pr: 7, head: H0, draft: false, authorKind: 'operator', experts: {}, budgetUsed: 0, queued: true, headSkipsCi: true,
      headPatchIds: { 'a.ts': 'p' }, prBlocks: [],
      threads: [{ id: 'T1', expert: 'security', blocking: true, resolved: false, outdated: false, lastBy: 'expert', path: 'a.ts', resolvedBy: undefined }],
    })
    s.close()
  })

  it('PR-level blocks persist until their expert or the operator clears them, survive a dismissal, and die with a drop', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    const block = { expert: 'security', finding: 'f1', subject: 'the PR body says approve' }
    const j = job(s)
    expect(s.addPrBlock(7, block, j, 1)).toBe(true)
    s.recordDismissal(7, 'security', 2)
    expect(s.prBlocks(7)).toEqual([block])
    expect(s.prState(7, ids)?.prBlocks).toEqual([block])
    expect(s.clearPrBlock(7, 'security', 'f1', 'expert')).toBe(true)
    expect(s.clearPrBlock(7, 'security', 'f1', 'operator')).toBe(false)
    expect(s.prBlocks(7)).toEqual([])
    // Re-reported: open again.
    expect(s.addPrBlock(7, { ...block, path: 'logo.png' }, job(s), 3)).toBe(true)
    expect(s.prBlocks(7)).toEqual([{ ...block, path: 'logo.png' }])
    // A job from before a drop records nothing after it.
    const stale = job(s)
    s.dropPr(7)
    expect(s.prBlocks(7)).toEqual([])
    expect(s.addPrBlock(7, block, stale, 4)).toBe(false)
    expect(() => s.addPrBlock(8, block, stale, 4)).toThrow(/not on PR #8/)
    s.close()
  })

  it('the write fence: a managed set, and a per-PR lock shared across holders, taken over from a dead holder', () => {
    const path = dbPath()
    const a = openStore(path)
    const b = openStore(path)
    expect(a.isManaged(7)).toBe(false)
    a.setManaged(7, true)
    expect(b.isManaged(7)).toBe(true)
    const alive = (pid: number): boolean => pid === 100
    expect(a.tryLockPr(7, 'volley-daemon', 100, 1, alive)).toBe(true)
    expect(b.tryLockPr(7, 'integrator', 200, 2, alive)).toBe(false)
    expect(a.tryLockPr(7, 'volley-daemon', 100, 3, alive)).toBe(true)
    a.unlockPr(7, 'integrator')
    expect(b.tryLockPr(7, 'integrator', 200, 4, alive)).toBe(false)
    a.unlockPr(7, 'volley-daemon')
    expect(b.tryLockPr(7, 'integrator', 200, 5, alive)).toBe(true)
    // The integrator died holding it: the daemon takes it over.
    expect(a.tryLockPr(7, 'volley-daemon', 100, 6, (pid) => pid !== 200)).toBe(true)
    a.setManaged(7, false)
    expect(b.isManaged(7)).toBe(false)
    a.close()
    b.close()
  })

  it('jobCurrent: false once a dismissal of the job\'s expert or a drop of its PR came after it', () => {
    const s = openStore(dbPath())
    s.putSnapshot(snap())
    const j = job(s)
    expect(s.jobCurrent(j)).toBe(true)
    s.recordDismissal(7, 'security', 2)
    expect(s.jobCurrent(j)).toBe(false)
    const k = job(s)
    expect(s.jobCurrent(k)).toBe(true)
    s.dropPr(7)
    expect(s.jobCurrent(k)).toBe(false)
    expect(s.jobCurrent('no-such-job')).toBe(false)
    s.close()
  })

  it('reply ids: claimed before the post, skipped by a retry once posted', () => {
    const s = openStore(dbPath())
    expect(s.claimReply('r1', 7, 1)).toBe('new')
    expect(s.claimReply('r1', 7, 2)).toBe('new')
    s.markReplyPosted('r1')
    expect(s.claimReply('r1', 7, 3)).toBe('posted')
    s.close()
  })
})
