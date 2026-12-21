import { describe, it, expect, vi, afterAll } from 'vitest'
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  assessOpenPr, claimReentry, latestMechanicalRejection, linkTrustedModules, MAX_CRASH_RETRIES_PER_HEAD,
  MAX_REENTRIES_PER_SHA,
} from '../../orchestrator/src/reverify.js'
import { tick, type TickDeps } from '../../orchestrator/src/tick.js'
import { failedAttemptsIn } from '../../orchestrator/src/ledger.js'
import { buildGateTrace } from '../../orchestrator/src/trace.js'
import { judgeTargetRun } from '../../orchestrator/src/verify.js'
import type { VerifyReport } from '../../orchestrator/src/verify.js'
import type { Lane } from '../../orchestrator/src/config.js'
import type { RunRecord } from '../../orchestrator/src/ledger.js'
import type { WorkItem } from '../../orchestrator/src/source.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)

const row = (over: Partial<RunRecord>): RunRecord => ({
  ts: 1, runId: 'r', lane: 'infra', itemId: '7', itemName: 't', engine: 'claude', outcome: 'REJECTED', ...over,
})
const rejected = (sha: string, tests = 'fail', ts = 1): RunRecord =>
  row({
    ts, note: `rounds=1 scope=pass impact=low tests=orchestrator:${tests} review=not-run sha=${sha}`,
    verification: { failedSha: sha, runnerCrashed: tests === 'crash' },
  })

describe('assessOpenPr (#2738)', () => {
  it('a failed verification on an older commit is owed a re-verification once the head moves', () => {
    expect(assessOpenPr([rejected(OLD)], '7', NEW)).toEqual({ kind: 'head-moved', failedSha: OLD, headSha: NEW })
  })

  it('a real red result on the SAME head is never re-run to get green', () => {
    expect(assessOpenPr([rejected(OLD)], '7', OLD)).toEqual({ kind: 'abandoned', failedSha: OLD, headSha: OLD })
  })

  it('a runner crash on the same head earns exactly the bounded retry', () => {
    expect(MAX_CRASH_RETRIES_PER_HEAD).toBe(1)
    expect(assessOpenPr([rejected(OLD, 'crash')], '7', OLD)).toEqual({ kind: 'runner-crash', failedSha: OLD })
    const twice = [rejected(OLD, 'crash', 1), rejected(OLD, 'crash', 2)]
    expect(assessOpenPr(twice, '7', OLD).kind).toBe('abandoned')
  })

  it('an unreadable head is neither "unchanged" nor "moved"', () => {
    expect(assessOpenPr([rejected(OLD)], '7', undefined)).toEqual({ kind: 'abandoned', failedSha: OLD, headSha: undefined })
  })

  it('nothing is owed when the newest terminal row is not a mechanical rejection', () => {
    const later = row({ ts: 5, outcome: 'UNVERIFIED', note: `review=not-run sha=${OLD}` })
    const noField = row({ ts: 9, note: `tests=orchestrator:fail review=not-run sha=${OLD}` })
    expect(assessOpenPr([rejected(OLD), noField], '7', NEW).kind).toBe('none')
    expect(assessOpenPr([rejected(OLD), later], '7', NEW).kind).toBe('none')
    const reviewerFail = row({ note: `tests=orchestrator:pass review=FAIL sha=${OLD}` })
    const forged = row({ note: 'sha=zzz', verification: { failedSha: 'not-a-sha', runnerCrashed: false } })
    expect(latestMechanicalRejection([forged], '7')).toBeUndefined()
    expect(latestMechanicalRejection([reviewerFail], '7')).toBeUndefined()
    expect(assessOpenPr([rejected(OLD)], 'other-item', NEW).kind).toBe('none')
  })
})

describe('the tests= field tells a crashed runner from a failing suite (#2738)', () => {
  const report = (extra: Partial<VerifyReport>): VerifyReport => ({
    passed: false, reasons: ['x'], changedFiles: [], addedLines: 0, impact: 'low', impactReasons: [],
    testsRun: ['orchestrator'], testsPassed: false, verifiedCommit: OLD, ...extra,
  })

  it('renders crash only when the runner reached no verdict', () => {
    expect(buildGateTrace({ report: report({}) })).toContain('tests=orchestrator:fail')
    expect(buildGateTrace({ report: report({ testsRunnerCrashed: true }) })).toContain('tests=orchestrator:crash')
  })

  it('judgeTargetRun marks a runner that wrote no result as no-verdict, and a read red result as a verdict', () => {
    const noFile = judgeTargetRun('orchestrator', { exitCode: 1, signal: undefined, output: 'boom' }, undefined)
    expect(noFile).toMatchObject({ passed: false, noVerdict: true })
    const red = JSON.stringify({
      numTotalTests: 2, numPassedTests: 1, numFailedTests: 1, numPendingTests: 0, numTodoTests: 0,
      numFailedTestSuites: 1, numTotalTestSuites: 1, success: false, testResults: [],
    })
    const verdict = judgeTargetRun('orchestrator', { exitCode: 1, signal: undefined, output: '' }, red)
    expect(verdict.passed).toBe(false)
    expect((verdict as { noVerdict?: true }).noVerdict).toBeUndefined()
  })
})

const lane: Lane = {
  id: 'infra', mode: 'live', cap: 1, engine: 'claude', requireLabel: 'agent-dispatchable', vetoLabels: ['needs-human'],
  scope: { owned: ['deploy/'], notOwned: [] },
}
const item: WorkItem = { id: '7', title: 't7', body: 'x'.repeat(300), url: 'u', labels: [] }
const passing: VerifyReport = {
  passed: true, reasons: [], changedFiles: ['deploy/a'], addedLines: 1, impact: 'low', impactReasons: [],
  testsRun: ['orchestrator'], testsPassed: true, verifiedCommit: NEW,
}

function deps(over: Partial<TickDeps> = {}): TickDeps {
  return {
    lanes: [lane], now: () => 1000,
    acquireLock: () => ({ held: true, release: () => {} }),
    checkHalt: async () => ({ halted: false }), resumeFleet: vi.fn(),
    readLedger: () => [rejected(OLD)], resumedAt: () => 0,
    listItems: async () => ({ ok: true as const, items: [item] }),
    readLabels: async () => ['agent-dispatchable', 'lane:infra'],
    findOpenPr: async () => '55', findWedge: async () => undefined,
    readTree: async () => undefined, relabelLane: vi.fn(async () => {}),
    prHead: vi.fn(async () => ({ sha: NEW, branch: 'fleet/infra/7' })),
    verifyOpenPrHead: vi.fn(async () => passing),
    requestReviewOnNewHead: vi.fn(async () => 'Review re-requested from llamenos-auto.'),
    claimReentry: vi.fn(() => ({ ok: true as const, release: () => {} })),
    dispatch: vi.fn(async () => ({ outcome: 'SUCCESS' as const })),
    verifyMechanical: vi.fn(), prDiff: vi.fn(), secondOpinion: vi.fn(), postReview: vi.fn(), reviseWithWorker: vi.fn(),
    haltFleet: vi.fn(), enableAutoMerge: vi.fn(async () => {}), disableAutoMerge: vi.fn(async () => {}),
    commentOnIssue: vi.fn(async () => {}), commentOnPr: vi.fn(async () => {}),
    settle: vi.fn(async () => {}), record: vi.fn(), log: () => {},
    ...over,
  } as TickDeps
}

describe('tick re-enters a PR whose verification failed when its head moves (#2738)', () => {
  it('re-verifies the NEW head, requests the skipped review, comments, and records a non-failure row', async () => {
    const d = deps()
    await tick(d)
    expect(d.verifyOpenPrHead).toHaveBeenCalledWith(expect.objectContaining({ pr: '55', headSha: NEW, branch: 'fleet/infra/7' }))
    expect(d.requestReviewOnNewHead).toHaveBeenCalledWith('55', 'fleet/infra/7')
    expect(d.commentOnPr).toHaveBeenCalledWith('55', expect.stringContaining('mechanical verification now passes'))
    expect(d.record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'UNVERIFIED', pr: '55', note: expect.stringContaining(`sha=${NEW}`) }))
    expect(d.dispatch).not.toHaveBeenCalled()
  })

  it('a head that still fails is recorded against the NEW sha and says so on the PR, without a review request', async () => {
    const failing: VerifyReport = { ...passing, passed: false, testsPassed: false, reasons: ['orchestrator: tests failed — 1 failed'] }
    const d = deps({ verifyOpenPrHead: vi.fn(async () => failing) })
    await tick(d)
    expect(d.requestReviewOnNewHead).not.toHaveBeenCalled()
    expect(d.record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'REJECTED', note: expect.stringContaining(`sha=${NEW}`), verification: { failedSha: NEW, runnerCrashed: false },
    }))
    expect(d.commentOnPr).toHaveBeenCalledWith('55', expect.stringContaining('no review was requested'))
  })

  it('refuses a PR that is not this item\'s own: wrong branch, or not the PR the failure was recorded against', async () => {
    const wrongBranch = deps({ prHead: vi.fn(async () => ({ sha: NEW, branch: 'someone/else' })) })
    await tick(wrongBranch)
    expect(wrongBranch.verifyOpenPrHead).not.toHaveBeenCalled()

    const otherPr = deps({ readLedger: () => [{ ...rejected(OLD), pr: '12' }] })
    await tick(otherPr)
    expect(otherPr.verifyOpenPrHead).not.toHaveBeenCalled()

    const samePr = deps({ readLedger: () => [{ ...rejected(OLD), pr: 'https://github.com/o/r/pull/55' }] })
    await tick(samePr)
    expect(samePr.verifyOpenPrHead).toHaveBeenCalledTimes(1)
  })

  it('does nothing while the head has not moved past a real red result', async () => {
    const d = deps({ prHead: vi.fn(async () => ({ sha: OLD, branch: 'fleet/infra/7' })) })
    await tick(d)
    expect(d.verifyOpenPrHead).not.toHaveBeenCalled()
    expect(d.record).not.toHaveBeenCalled()
  })

  it('is not frozen by an exhausted attempt budget — it spends no worker attempt', async () => {
    const rows = [rejected(OLD, 'fail', 1), rejected('c'.repeat(40), 'fail', 2), rejected('d'.repeat(40), 'fail', 3)]
    const d = deps({ readLedger: () => rows })
    await tick(d)
    expect(d.verifyOpenPrHead).toHaveBeenCalledTimes(1)
  })

  it('a re-verification that throws is logged, records nothing, and leaves the pass intact', async () => {
    const log = vi.fn()
    const d = deps({ verifyOpenPrHead: vi.fn(async () => { throw new Error('gh down') }), log })
    const r = await tick(d)
    expect(r.ran).toBe(true)
    expect(d.record).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be re-verified this pass: gh down'))
  })
})

describe('the original failure is visible on the PR itself (#2738)', () => {
  it('comments the failed verification on the PR, not only the issue', async () => {
    const failing: VerifyReport = { ...passing, passed: false, testsPassed: false, testsRunnerCrashed: true, reasons: ['orchestrator: runner-exit — died'] }
    const d = deps({
      readLedger: () => [],
      findOpenPr: async () => undefined,
      dispatch: vi.fn(async () => ({ outcome: 'SUCCESS' as const, branch: 'fleet/infra/7', pr: '55', worktree: '/wt' })),
      verifyMechanical: vi.fn(async () => failing),
    })
    await tick(d)
    expect(d.commentOnIssue).toHaveBeenCalled()
    // #2889: a runner that reached no verdict is not the diff failing — it is
    // recorded UNVERIFIED, outside the attempt budget and the breakers.
    expect(d.record).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'UNVERIFIED', verification: { failedSha: NEW, runnerCrashed: true },
    }))
    expect(d.record).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: 'REJECTED' }))
    expect(d.commentOnPr).toHaveBeenCalledWith('55', expect.stringMatching(/no review was requested[\s\S]*runner-exit/))
    expect(d.commentOnPr).toHaveBeenCalledWith('55', expect.stringContaining('crashed before producing a result'))
  })
})

describe('a crashed suite is not an adverse verdict, and does not end the review loop (#2889)', () => {
  const crashedReport: VerifyReport = {
    passed: false, reasons: ['orchestrator: runner-exit — the test runner exited 1 and wrote no result file'],
    changedFiles: ['orchestrator/src/x.ts'], addedLines: 1, impact: 'high', impactReasons: ['orchestrator/'],
    testsRun: ['orchestrator'], testsPassed: false, testsRunnerCrashed: true, verifiedCommit: NEW,
  }
  const unverifiedCrash = (sha: string, ts = 1): RunRecord =>
    row({
      ts, outcome: 'UNVERIFIED', note: `rounds=1 scope=pass impact=high tests=orchestrator:crash review=not-run sha=${sha}`,
      verification: { failedSha: sha, runnerCrashed: true },
    })

  it('the re-entry pass reads an UNVERIFIED crash row, and still bounds the retries per head', () => {
    expect(latestMechanicalRejection([unverifiedCrash(OLD)], '7')).toMatchObject({ sha: OLD, runnerCrashed: true })
    expect(assessOpenPr([unverifiedCrash(OLD)], '7', OLD)).toEqual({ kind: 'runner-crash', failedSha: OLD })
    expect(assessOpenPr([unverifiedCrash(OLD, 1), unverifiedCrash(OLD, 2)], '7', OLD).kind).toBe('abandoned')
    // The crash was on an older commit: the move is what it was waiting for.
    expect(assessOpenPr([unverifiedCrash(OLD)], '7', NEW)).toEqual({ kind: 'head-moved', failedSha: OLD, headSha: NEW })
  })

  it('a crash costs the item no attempt — three of them leave its budget untouched', () => {
    const crashes = [unverifiedCrash(OLD, 1), unverifiedCrash(OLD, 2), unverifiedCrash(OLD, 3)]
    expect(failedAttemptsIn(crashes, '7')).toBe(0)
    // The same three as red results DO exhaust it: the distinction is the point.
    expect(failedAttemptsIn([rejected(OLD, 'fail', 1), rejected(OLD, 'fail', 2), rejected(OLD, 'fail', 3)], '7')).toBe(3)
  })

  it('end to end: round 1 crashes, the next pass re-runs the SAME head and requests the review', async () => {
    const recorded: RunRecord[] = []
    const log = vi.fn()
    const first = deps({
      readLedger: () => [],
      findOpenPr: async () => undefined,
      dispatch: vi.fn(async () => ({ outcome: 'SUCCESS' as const, branch: 'fleet/infra/7', pr: '55', worktree: '/wt' })),
      verifyMechanical: vi.fn(async () => crashedReport),
      record: vi.fn((r: RunRecord) => { recorded.push(r) }),
      log,
    })
    await tick(first)
    const terminal = recorded.filter((r) => r.outcome !== 'DISPATCHED')
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ outcome: 'UNVERIFIED', verification: { failedSha: NEW, runnerCrashed: true } })
    expect(first.secondOpinion).not.toHaveBeenCalled()
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/mechanical verification failed/)

    // The next pass: same head, a ledger holding exactly what the first wrote.
    const second = deps({
      readLedger: () => recorded,
      prHead: vi.fn(async () => ({ sha: NEW, branch: 'fleet/infra/7' })),
    })
    await tick(second)
    expect(second.verifyOpenPrHead).toHaveBeenCalledWith(expect.objectContaining({ pr: '55', headSha: NEW }))
    expect(second.requestReviewOnNewHead).toHaveBeenCalledWith('55', 'fleet/infra/7')
    expect(second.dispatch).not.toHaveBeenCalled()
  })
})

describe('the head export gets the trusted install, and only the trusted install (#2738)', () => {
  const scratch = (): { root: string; trusted: string; head: string } => {
    const root = tmpDir('reverify-link-')
    const trusted = join(root, 'trusted', 'node_modules')
    const head = join(root, 'head')
    mkdirSync(trusted, { recursive: true })
    mkdirSync(head)
    return { root, trusted, head }
  }

  it('links node_modules so it resolves, by realpath, to the trusted install — what prepareTestRoot demands', async () => {
    const { root, trusted, head } = scratch()
    try {
      await linkTrustedModules(head, trusted)
      expect(realpathSync(join(head, 'node_modules'))).toBe(realpathSync(trusted))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each([
    ['a committed directory', (h: string) => mkdirSync(join(h, 'node_modules'))],
    ['a committed file', (h: string) => writeFileSync(join(h, 'node_modules'), 'x')],
    ['a committed symlink elsewhere', (h: string) => symlinkSync('/tmp', join(h, 'node_modules'))],
    ['a committed DANGLING symlink', (h: string) => symlinkSync('/nonexistent-reverify-target', join(h, 'node_modules'))],
  ])('refuses an export that supplies its own node_modules: %s', async (_name, plant) => {
    const { root, trusted, head } = scratch()
    try {
      plant(head)
      await expect(linkTrustedModules(head, trusted)).rejects.toThrow(/contains node_modules/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

// The bound the first attempt at this fix lacked: verifying its real path
// reached 44,158 processes on 2026-11-11. Every test below asserts a CEILING on
// how many verifications start, never merely that the happy path terminates.
describe('re-verification is bounded (#2738, #2742)', () => {
  const scratch = (): string => tmpDir('llamenos-reverify-bound-')

  it('claimReentry refuses inside a verification — the recursion edge', () => {
    const dir = scratch()
    try {
      const c = claimReentry('55', NEW, { dir, env: { FLEET_IN_VERIFICATION: '1' } })
      expect(c.ok).toBe(false)
      if (!c.ok) expect(c.reason).toContain('inside a verification')
      // Any non-empty value counts, not only "1".
      expect(claimReentry('55', NEW, { dir, env: { FLEET_IN_VERIFICATION: 'true' } }).ok).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('claimReentry refuses a second re-entry of the same PR while the first is in flight, then allows it after release', () => {
    const dir = scratch()
    try {
      const first = claimReentry('55', NEW, { dir, env: {} })
      expect(first.ok).toBe(true)
      const second = claimReentry('https://github.com/o/r/pull/55', 'c'.repeat(40), { dir, env: {} })
      expect(second.ok).toBe(false)
      if (first.ok) first.release()
      expect(claimReentry('55', 'c'.repeat(40), { dir, env: {} }).ok).toBe(true)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('claimReentry allows one head exactly MAX_REENTRIES_PER_SHA times, and a new head gets a fresh allowance', () => {
    const dir = scratch()
    try {
      let granted = 0
      for (let i = 0; i < MAX_REENTRIES_PER_SHA + 5; i++) {
        const c = claimReentry('55', NEW, { dir, env: {} })
        if (c.ok) { granted++; c.release() }
      }
      expect(granted).toBe(MAX_REENTRIES_PER_SHA)
      const fresh = claimReentry('55', 'c'.repeat(40), { dir, env: {} })
      expect(fresh.ok).toBe(true)
      if (fresh.ok) fresh.release()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a refused attempt does not leave its in-flight lock behind', () => {
    const dir = scratch()
    try {
      for (let i = 0; i < MAX_REENTRIES_PER_SHA; i++) {
        const c = claimReentry('55', NEW, { dir, env: {} })
        if (c.ok) c.release()
      }
      expect(claimReentry('55', NEW, { dir, env: {} }).ok).toBe(false)
      // The refusal came from the ceiling; had it leaked the lock, a NEW head would now be refused too.
      expect(claimReentry('55', 'c'.repeat(40), { dir, env: {} }).ok).toBe(true)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('MUTATION GUARD: a head whose verification never records a verdict is verified at most MAX_REENTRIES_PER_SHA times across many passes', async () => {
    const dir = scratch()
    try {
      const verify = vi.fn(async (): Promise<VerifyReport> => { throw new Error('gh down') })
      // Same ledger every pass: nothing was recorded, so the head still looks owed.
      const d = deps({ verifyOpenPrHead: verify, claimReentry: (pr, sha) => claimReentry(pr, sha, { dir, env: {} }) })
      for (let pass = 0; pass < 25; pass++) await tick(d)
      expect(verify).toHaveBeenCalledTimes(MAX_REENTRIES_PER_SHA)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a tick running inside a verification starts no re-verification at all', async () => {
    const dir = scratch()
    try {
      const d = deps({ claimReentry: (pr, sha) => claimReentry(pr, sha, { dir, env: { FLEET_IN_VERIFICATION: '1' } }) })
      for (let pass = 0; pass < 5; pass++) await tick(d)
      expect(d.verifyOpenPrHead).not.toHaveBeenCalled()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('a tick wired without claimReentry never re-enters — the bound is not optional', async () => {
    const d = deps({ claimReentry: undefined })
    await tick(d)
    expect(d.verifyOpenPrHead).not.toHaveBeenCalled()
  })

  it('releases the claim when the verification throws', async () => {
    const release = vi.fn()
    const d = deps({
      verifyOpenPrHead: vi.fn(async () => { throw new Error('boom') }),
      claimReentry: () => ({ ok: true as const, release }),
    })
    await tick(d)
    expect(release).toHaveBeenCalledTimes(1)
  })
})

describe('rail: the live tick is wired with the bound (#2738)', () => {
  it('cli.ts hands tick a claimReentry, so the re-entry path cannot run unbounded in production', async () => {
    const { readFileSync } = await import('node:fs')
    const cli = readFileSync(join(__dirname, '../../orchestrator/src/cli.ts'), 'utf8')
    expect(cli).toMatch(/claimReentry:\s*\(pr,\s*sha\)\s*=>\s*claimReentry\(pr,\s*sha\)/)
  })
})
