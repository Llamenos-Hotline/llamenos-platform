import { describe, it, expect, vi, type Mock } from 'vitest'
import {
  runVerifyCi, laneIdFromBranch, itemIdFromBranch, fleetBranchFor,
  ciContextFromEnv, UNSCOPED_LANE,
  type CiContext, type VerifyCiDeps,
} from '../../orchestrator/src/ci.js'
import type { Lane } from '../../orchestrator/src/config.js'
import type { VerifyInput, VerifyReport } from '../../orchestrator/src/verify.js'

const lane = (): Lane => ({
  id: 'ios', mode: 'off', cap: 1, engine: 'claude',
  requireLabel: 'agent-dispatchable', vetoLabels: ['needs-human'],
  scope: { owned: ['apps/ios/'], notOwned: [] },
})

const ctx = (over: Partial<CiContext> = {}): CiContext => ({
  branch: 'fleet/ios/123', repoDir: '/base', headDir: '/tmp/head',
  baseSha: 'base111', headSha: 'head222', pr: '42', ...over,
})

/** The head export has no `.git` — that is the invariant under test. */
const noGitInHead = (p: string): boolean => p !== '/tmp/head/.git'

const passing: VerifyReport = {
  passed: true, reasons: [], changedFiles: ['apps/ios/a.swift'], addedLines: 3,
  impact: 'low', impactReasons: [], testsRun: ['orchestrator'], testsPassed: true, verifiedCommit: 'c0ffee',
}

describe('laneIdFromBranch', () => {
  it('derives the lane from a fleet branch', () => {
    expect(laneIdFromBranch('fleet/ios/123')).toBe('ios')
  })
  it.each(['main', 'feat/whatever', 'fleet/ios', 'fleet/ios/123/extra', 'notfleet/ios/1'])(
    'returns undefined for %s', (b) => { expect(laneIdFromBranch(b)).toBeUndefined() })
})

describe('fleetBranchFor', () => {
  it('writes the branch the readers parse back — round trip', () => {
    const b = fleetBranchFor('shared', '704')
    expect(b).toBe('fleet/shared/704')
    expect(laneIdFromBranch(b)).toBe('shared')
    expect(itemIdFromBranch(b)).toBe('704')
  })
  // A writer that produced a branch its own reader rejects would silently
  // recreate #812: the fleet must refuse to dispatch such an item instead.
  it.each([['ios', '7/04'], ['io/s', '704'], ['', '704'], ['ios', '']])(
    'throws for lane "%s" / item "%s" rather than writing an unreadable branch', (laneId, itemId) => {
      expect(() => fleetBranchFor(laneId, itemId)).toThrow(/fleet branch/)
    })
})

describe('ciContextFromEnv', () => {
  it('refuses to build a context without a branch', () => {
    expect(ciContextFromEnv({}, '/wt')).toBeUndefined()
    expect(ciContextFromEnv({ FLEET_CI_BRANCH: '' }, '/wt')).toBeUndefined()
  })
  // A gate that does not know which trees it is comparing must refuse, not
  // fall back to a default — a default here would mean judging the wrong
  // commit and reporting green.
  it.each(['FLEET_CI_HEAD_DIR', 'FLEET_CI_HEAD_SHA', 'FLEET_CI_BASE_SHA'])(
    'refuses when %s is missing', (missing) => {
      const env: NodeJS.ProcessEnv = {
        FLEET_CI_BRANCH: 'fleet/ios/1', FLEET_CI_HEAD_DIR: '/tmp/head',
        FLEET_CI_HEAD_SHA: 'h', FLEET_CI_BASE_SHA: 'b',
      }
      delete env[missing]
      expect(ciContextFromEnv(env, '/base')).toBeUndefined()
    })

  it('builds one from the full set, defaulting only the PR label', () => {
    const env = {
      FLEET_CI_BRANCH: 'fleet/ios/1', FLEET_CI_HEAD_DIR: '/tmp/head',
      FLEET_CI_HEAD_SHA: 'h', FLEET_CI_BASE_SHA: 'b', FLEET_CI_PR: '9',
    }
    expect(ciContextFromEnv(env, '/base')).toEqual({
      branch: 'fleet/ios/1', repoDir: '/base', headDir: '/tmp/head',
      headSha: 'h', baseSha: 'b', pr: '9',
    })
    expect(ciContextFromEnv({ ...env, FLEET_CI_PR: undefined }, '/base')?.pr).toBe('(unknown)')
  })
})

describe('fleet/verify in CI', () => {
  const deps = (over: Partial<VerifyCiDeps> = {}): VerifyCiDeps => ({
    ctx: ctx(),
    lanes: async () => [lane()],
    verify: vi.fn(async () => passing),
    pathExists: noGitInHead,
    log: () => {},
    ...over,
  })

  // No opt-out: a human's branch is verified too. It has no lane, so there
  // is no owned-path scope to hold it to — but never-write still binds it,
  // which is exactly what an empty `owned` list means to `checkScope` (the
  // "never-write binds even an unrestricted lane" rail in guards.test.ts
  // proves that half; this proves CI actually hands it that lane).
  it('still verifies a non-fleet branch, against a lane with no owned scope', async () => {
    const d = deps({ ctx: ctx({ branch: 'feat/human-work' }) })
    expect((await runVerifyCi(d)).ok).toBe(true)
    const input = (d.verify as Mock).mock.calls[0]?.[0] as VerifyInput | undefined
    expect(input?.lane).toBe(UNSCOPED_LANE)
    expect(input?.lane.scope.owned).toEqual([])
  })

  it('fails a non-fleet branch whose diff failed the never-write check', async () => {
    const failed: VerifyReport = {
      ...passing, passed: false, reasons: ['touched never-write paths: deploy/secrets/prod.pem'],
    }
    const d = deps({ ctx: ctx({ branch: 'feat/human-work' }), verify: vi.fn(async () => failed) })
    const v = await runVerifyCi(d)
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('touched never-write paths')
  })

  // #3056: lane write-scope is routing, not a gate. `scope:<lane>` labels no
  // longer exist as an input — the gate neither reads them nor needs them —
  // and the lanes a diff touches are reported to the reader instead.
  describe('cross-lane routing (#3056)', () => {
    const desktopLane = (): Lane => ({
      id: 'desktop', mode: 'off', cap: 1, engine: 'claude',
      requireLabel: 'agent-dispatchable', vetoLabels: ['needs-human'],
      scope: { owned: ['src/client/'], notOwned: [] },
    })
    const bothLanes = async (): Promise<Lane[]> => [lane(), desktopLane()]

    it('hands verify every lane so the files outside the PR\'s own can be attributed', async () => {
      const d = deps({ lanes: bothLanes })
      await runVerifyCi(d)
      const calls = (d.verify as Mock).mock.calls as [VerifyInput][]
      expect(calls.length).toBeGreaterThan(1)
      for (const [input] of calls) expect((input.allLanes ?? []).map((l) => l.id)).toEqual(['ios', 'desktop'])
    })

    it('passes verify no grant input at all: a label cannot widen what the gate allows', async () => {
      const d = deps({ lanes: bothLanes })
      await runVerifyCi(d)
      const input = (d.verify as Mock).mock.calls[0]?.[0] as Record<string, unknown>
      expect(input).not.toHaveProperty('grantedLanes')
    })

    it('names the reviewing lanes in the summary of a PASSING gate', async () => {
      const routed: VerifyReport = { ...passing, reviewLanes: [{ lane: 'desktop', files: ['src/client/a.ts'] }] }
      const v = await runVerifyCi(deps({ lanes: bothLanes, verify: vi.fn(async () => routed) }))
      expect(v.ok).toBe(true)
      expect(v.summary).toContain('review lanes: desktop (src/client/a.ts)')
    })

    it('names them on a FAILING gate too, so a refusal says who else is involved', async () => {
      const failed: VerifyReport = {
        ...passing, passed: false, reasons: ['touched never-write paths: .env'],
        reviewLanes: [{ lane: 'desktop', files: ['src/client/a.ts'] }],
      }
      const v = await runVerifyCi(deps({ lanes: bothLanes, verify: vi.fn(async () => failed) }))
      expect(v.ok).toBe(false)
      expect(v.summary).toContain('review lanes: desktop (src/client/a.ts)')
    })

    it('says nothing about lanes for a single-lane PR', async () => {
      const v = await runVerifyCi(deps({ lanes: bothLanes }))
      expect(v.summary).not.toContain('review lanes')
    })
  })

  it('passes with the gate trace as its summary when verification passes', async () => {
    expect(await runVerifyCi(deps())).toEqual({
      ok: true,
      summary: 'scope=pass impact=low tests=orchestrator:pass review=not-run sha=c0ffee',
    })
  })

  it('prints the result-file evidence behind a passing test verdict', async () => {
    const evidenced: VerifyReport = {
      ...passing, testResults: ['orchestrator: result file read — 0 failed test(s), 0 failed suite(s), 12 passed, 0 skipped/todo, of 12 test(s)'],
    }
    const v = await runVerifyCi(deps({ verify: vi.fn(async () => evidenced) }))
    expect(v.ok).toBe(true)
    expect(v.summary).toBe([
      'scope=pass impact=low tests=orchestrator:pass review=not-run sha=c0ffee',
      '- orchestrator: result file read — 0 failed test(s), 0 failed suite(s), 12 passed, 0 skipped/todo, of 12 test(s)',
    ].join('\n'))
  })

  it('runs the diff-targeted tests — it must never quietly skip them', async () => {
    const d = deps()
    await runVerifyCi(d)
    // Phase 2 (call 1) is the one that runs tests; phase 1 must not.
    const calls = (d.verify as Mock).mock.calls.map((c) => c[0] as VerifyInput)
    expect(calls[0]?.skipTests).toBe(true)
    expect(calls[1]?.skipTests).not.toBe(true)
    expect(calls[1]?.lane.id).toBe('ios')
  })

  it('fails when scope fails, naming the offending path', async () => {
    const failed: VerifyReport = {
      ...passing, passed: false, testsRun: undefined, testsPassed: undefined,
      reasons: ['touched never-write paths: .env'],
    }
    const v = await runVerifyCi(deps({ verify: vi.fn(async () => failed) }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('scope=fail(touched never-write paths: .env)')
  })

  // verifyMechanical already refuses to set `passed` for a real test failure;
  // this asserts the CI entry point carries that through rather than passing
  // on a report it did not read.
  it('fails when the tests failed, even though scope passed', async () => {
    const failed: VerifyReport = { ...passing, passed: false, testsPassed: false, reasons: ['diff-targeted tests failed'] }
    expect((await runVerifyCi(deps({ verify: vi.fn(async () => failed) }))).ok).toBe(false)
  })

  // #3189: a trust-anchor change is shown on the PR and never held, so nothing here reads a sign-off — and
  // verify is handed no lookup for one.
  it('hands verify no trust-anchor approval lookup in either pass, and passes a diff that touches an anchor', async () => {
    const withAnchor: VerifyReport = { ...passing, trustAnchors: { files: ['packages/protocol/tools/trust-snapshot.ts'], digest: 'd'.repeat(64) } }
    const d = deps({ verify: vi.fn(async () => withAnchor) })
    const v = await runVerifyCi(d)
    expect(v.ok).toBe(true)
    const calls = (d.verify as Mock).mock.calls.map((c) => c[0] as VerifyInput)
    expect(calls).toHaveLength(2)
    for (const input of calls) expect(Object.keys(input)).not.toContain('trustAnchorApprovals')
  })

  // No refusal depends on a lane (#3860), so a branch naming a lane that does
  // not exist is verified like any branch that names none.
  it('judges a fleet branch naming a lane that does not exist as lane-less', async () => {
    const d = deps({ ctx: ctx({ branch: 'fleet/nosuchlane/1' }) })
    const v = await runVerifyCi(d)
    expect(v.ok, v.summary).toBe(true)
    const calls = (d.verify as Mock).mock.calls.map((c) => c[0] as VerifyInput)
    expect(calls.length).toBeGreaterThan(0)
    for (const input of calls) expect(input.lane).toEqual(UNSCOPED_LANE)
  })
})

// The load-bearing invariant of the round that fixed the gate: a `.git` in
// the head directory means the workflow CHECKED OUT the commit under
// judgement instead of exporting it — which is how the judge came to be
// running the defendant's code in the first place. The gate must refuse,
// loudly, rather than proceed on a tree they could also be executing from.
describe('the commit under judgement is data, never a checkout', () => {
  const hasGitInHead = (): boolean => true

  it('verify-ci refuses when the head dir contains a .git', async () => {
    const verify = vi.fn(async () => passing)
    const v = await runVerifyCi({
      ctx: ctx(), lanes: async () => [lane()], verify, pathExists: hasGitInHead, log: () => {},
    })
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('must be exported as data')
    expect(verify).not.toHaveBeenCalled()
  })

  // Every decision is computed in the BASE checkout over the fetched head
  // object. If the adapter ever pointed git at the head dir (or at cwd), the
  // PR would be describing its own diff.
  it('computes the diff inside the base checkout, over base...head', async () => {
    const verify = vi.fn(async () => passing)
    await runVerifyCi({
      ctx: ctx(), lanes: async () => [lane()], verify, pathExists: noGitInHead, log: () => {},
    })
    const first = (verify as Mock).mock.calls[0]?.[0] as VerifyInput
    expect(first.worktree).toBe('/base')
    expect(first.base).toBe('base111')
    expect(first.branch).toBe('head222')
  })

  it('runs the diff-targeted tests in the head export, not in the base checkout', async () => {
    const verify = vi.fn(async () => passing)
    await runVerifyCi({
      ctx: ctx(), lanes: async () => [lane()], verify, pathExists: noGitInHead, log: () => {},
    })
    const second = (verify as Mock).mock.calls[1]?.[0] as VerifyInput
    expect(second.testDir).toBe('/tmp/head')
    expect(second.worktree).toBe('/base')
  })

  // Phase 2 exists only to AND in. A scope failure must stop before any of
  // the judged commit's code runs at all.
  it('never reaches the test phase when scope already failed', async () => {
    const failed: VerifyReport = { ...passing, passed: false, reasons: ['touched never-write paths: .env'] }
    const verify = vi.fn(async () => failed)
    const v = await runVerifyCi({
      ctx: ctx(), lanes: async () => [lane()], verify, pathExists: noGitInHead, log: () => {},
    })
    expect(v.ok).toBe(false)
    expect(verify).toHaveBeenCalledTimes(1)
  })
})
