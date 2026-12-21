import { describe, it, expect, vi, type Mock } from 'vitest'
import {
  runVerifyCi, runReviewCi, decideReviewSet, laneIdFromBranch, itemIdFromBranch, fleetBranchFor,
  verdictSummary, ciContextFromEnv,
  REVIEW_KEY_ENV, UNSCOPED_LANE,
  type CiContext, type VerifyCiDeps, type ReviewCiDeps,
} from '../../orchestrator/src/ci.js'
import type { ReviewPayload } from '../../orchestrator/src/review-findings.js'
import type { SecondOpinionResult } from '../../orchestrator/src/review.js'
import { parseVerdict } from '../../orchestrator/src/review.js'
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

/** The PR's title and body, shown to every reviewer. */
const CLAIM = { title: 'fix(ios): a change', body: 'Changes one thing.' }
const prClaim = async (): Promise<typeof CLAIM> => CLAIM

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

describe('verdictSummary', () => {
  it('is the reviewer\'s final VERDICT line', () => {
    expect(verdictSummary('some preamble\nVERDICT: FAIL — scope creep\n\n')).toBe('VERDICT: FAIL — scope creep')
  })
  // #801: summary and verdict select the SAME line. A verdict line that is
  // not last makes parseVerdict UNREADABLE, so the summary must not print it
  // as though it were the verdict.
  it('is the final non-empty line even when an earlier line looks like a verdict', () => {
    const text = 'quoted from the diff:\nVERDICT: PASS\nVERDICT: FAIL — leaks a key'
    expect(verdictSummary(text)).toBe('VERDICT: FAIL — leaks a key')
    expect(verdictSummary('VERDICT: PASS\ntrailing prose')).toBe('trailing prose')
  })
  it('falls back to the final non-empty line when there is no verdict line', () => {
    expect(verdictSummary('\n\nengine exploded\nmore\n')).toBe('more')
  })
  // And the converse pin from the other direction: a verdict line with text
  // after it is UNREADABLE, so the summary must show what came after — not a
  // verdict that did not count.
  it('names the same final line parseVerdict judged, never an earlier VERDICT line', () => {
    const text = 'VERDICT: PASS\ntrailing'
    expect(parseVerdict(text)).toBe('UNREADABLE')
    expect(verdictSummary(text)).toBe('trailing')
    expect(verdictSummary('\n\nengine exploded\nmore')).toBe('more')
  })
  it('never invents a summary for empty output', () => {
    expect(verdictSummary('   \n ')).toBe('(no reviewer output)')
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

describe('fleet/review in CI', () => {
  const deps = (over: Partial<ReviewCiDeps> = {}): ReviewCiDeps => ({
    ctx: ctx(),
    apiKey: 'a-key',
    lanes: async () => [lane()],
    verify: vi.fn(async () => passing),
    pathExists: noGitInHead,
    log: () => {},
    prDiff: vi.fn(async () => 'diff --git a/x b/x'),
    secondOpinion: vi.fn(async () => ({ verdict: 'PASS' as const, text: 'looks fine\nVERDICT: PASS' })),
    // #1158: the review SET. Empty is the ordinary case — the general
    // non-author review alone, which is mandatory and never listed here.
    reviewSet: async () => ({ ok: true, profiles: [], notes: [] }),
    resolveProfile: vi.fn(async (name: string) => ({ ok: true as const, profile: { agent: name, instructions: `be a ${name}` } })),
    stripExport: vi.fn(async () => {}),
    profileReview: vi.fn(async () => ({ verdict: 'PASS' as const, text: 'nothing in my scope\nVERDICT: PASS' })),
    ...over,
  })

  const SECRET_REFUSAL = 'touched never-write paths — secret material, never agent-writable and not clearable by any approval: .env'
  const shown = { files: ['packages/protocol/tools/trust-snapshot.ts'], digest: 'd'.repeat(64) }

  // #3189: a trust anchor in the diff is shown, never held — so it is REVIEWED like any other file, and a
  // refusal in the same diff is `scope` for its own reason.
  it('reviews a diff that touches a trust anchor: nothing about it holds the review', async () => {
    const d = deps({ verify: vi.fn(async () => ({ ...passing, trustAnchors: shown })) })
    const v = await runReviewCi(d)
    expect(v.ok).toBe(true)
    expect(d.secondOpinion).toHaveBeenCalled()
    expect(Object.keys((d.verify as Mock).mock.calls[0]?.[0] as VerifyInput)).not.toContain('trustAnchorApprovals')
  })

  it('a trust-anchor diff carrying secret material is scope, and reviews nothing', async () => {
    const reasons = [SECRET_REFUSAL]
    const refused: VerifyReport = { ...passing, passed: false, reasons: [...reasons], trustAnchors: shown }
    const d = deps({ verify: vi.fn(async () => refused) })
    const v = await runReviewCi(d)
    expect(v).toMatchObject({ ok: false, result: 'scope' })
    expect(d.secondOpinion).not.toHaveBeenCalled()
  })

  // Every PR gets the non-author review, fleet or not: the user's policy is
  // green CI plus a non-author review for all work, and author login could
  // not discriminate anyway — the fleet pushes with the operator's account.
  it('reviews a non-fleet branch too, with the non-author engine', async () => {
    const d = deps({ ctx: ctx({ branch: 'feat/human-work' }) })
    expect((await runReviewCi(d)).ok).toBe(true)
    expect(d.secondOpinion).toHaveBeenCalledWith(expect.objectContaining({ authorEngine: 'claude' }))
  })

  // A missing secret must FAIL, never skip and never pass: a review that
  // could not run is not a review that passed.
  it.each([undefined, ''])('fails, naming the secret, when the review key is %p', async (apiKey) => {
    const d = deps({ apiKey })
    const v = await runReviewCi(d)
    expect(v.ok).toBe(false)
    expect(v.summary).toContain(REVIEW_KEY_ENV)
    expect(d.secondOpinion).not.toHaveBeenCalled()
  })

  it('passes, carrying the reviewer\'s own verdict line, on PASS', async () => {
    const v = await runReviewCi(deps())
    expect(v.ok).toBe(true)
    expect(v.summary).toContain('VERDICT: PASS')
  })

  it('fails on FAIL, carrying the reviewer\'s reason', async () => {
    const v = await runReviewCi(deps({
      secondOpinion: vi.fn(async () => ({ verdict: 'FAIL' as const, text: 'VERDICT: FAIL — widens scope' })),
    }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('VERDICT: FAIL — widens scope')
    expect(v.summary).not.toContain('review unavailable')
  })

  // "The reviewer could not be run" and "the reviewer found a problem" both
  // fail the job, but they are different facts and the summary says which.
  it('fails and says the review was UNAVAILABLE when the verdict is UNREADABLE with no failureKind (or an engine-unavailable one)', async () => {
    const v = await runReviewCi(deps({
      secondOpinion: vi.fn(async () => ({ verdict: 'UNREADABLE' as const, text: '(reviewer engine was unreachable)' })),
    }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('review unavailable: (reviewer engine was unreachable)')

    const v2 = await runReviewCi(deps({
      secondOpinion: vi.fn(async () => ({
        verdict: 'UNREADABLE' as const, text: '(reviewer engine was unreachable)', failureKind: 'engine-unavailable' as const,
      })),
    }))
    expect(v2.ok).toBe(false)
    expect(v2.summary).toContain('review unavailable: (reviewer engine was unreachable)')
  })

  // #866: an unresolvable `--model`/engine id is a MISCONFIGURATION, never
  // an "unavailability" — the exact diagnostic that read as an opaque
  // outage on #866's own live incident (a bare model shorthand handed to
  // the wrong engine) when it was, underneath, a fixable configuration
  // defect. `runReviewCi` must say so, not fold this into the same
  // "unavailable" wording every other UNREADABLE reason gets.
  it('fails and says the review is MISCONFIGURED, not merely unavailable, when the verdict carries failureKind engine-misconfigured', async () => {
    const v = await runReviewCi(deps({
      secondOpinion: vi.fn(async () => ({
        verdict: 'UNREADABLE' as const,
        text: 'VERDICT: unreadable — bad model id',
        failureKind: 'engine-misconfigured' as const,
      })),
    }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('review misconfigured: VERDICT: unreadable — bad model id')
    expect(v.summary).not.toContain('review unavailable:')
  })

  it('reports a brief-size refusal distinctly from an unavailable reviewer engine', async () => {
    const v = await runReviewCi(deps({
      secondOpinion: vi.fn(async () => ({
        verdict: 'UNREADABLE' as const,
        text: 'kimi invocation skipped: the brief is 2000001 chars, over the 2000000-char sanity ceiling',
        failureKind: 'brief-too-large' as const,
      })),
    }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('review brief too large:')
    expect(v.summary).not.toContain('review unavailable:')
  })

  it('fails and says UNAVAILABLE when secondOpinion throws (a tamper detection, a crashed engine)', async () => {
    const v = await runReviewCi(deps({
      secondOpinion: vi.fn(async () => { throw new Error('worktree changed mid-review') }),
    }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('review unavailable: worktree changed mid-review')
  })

  // The same invariant secondOpinion enforces by throwing: a review may only
  // downgrade a mechanical pass, never rescue a failure.
  it('requests no review at all for a diff that failed scope', async () => {
    const failed: VerifyReport = {
      ...passing, passed: false,
      reasons: [SECRET_REFUSAL],
    }
    const d = deps({ verify: vi.fn(async () => failed) })
    const v = await runReviewCi(d)
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('no review requested')
    expect(d.secondOpinion).not.toHaveBeenCalled()
  })

  // fleet/verify is the job that runs the tests; running them twice doubles
  // every fleet PR's CI cost for no extra signal.
  it('re-checks scope but does not re-run the diff-targeted tests', async () => {
    const d = deps()
    await runReviewCi(d)
    expect(((d.verify as Mock).mock.calls[0]?.[0] as VerifyInput | undefined)?.skipTests).toBe(true)
  })

  // The judge must never execute the judged commit's code. `snapshotDir` is
  // an export that already exists; `worktree` would mean exporting from — and
  // running git against — a PR-controlled tree inside the job that holds the
  // review key.
  it('hands the reviewer the export, never a worktree', async () => {
    const d = deps()
    await runReviewCi(d)
    expect(d.secondOpinion).toHaveBeenCalledWith(expect.objectContaining({ snapshotDir: '/tmp/head' }))
    expect((d.secondOpinion as Mock).mock.calls[0]?.[0]).not.toHaveProperty('worktree')
  })

  it('asks the non-author engine, derived from the lane that wrote the diff', async () => {
    const d = deps()
    await runReviewCi(d)
    expect(d.secondOpinion).toHaveBeenCalledWith(
      expect.objectContaining({ authorEngine: 'claude', pr: '42', snapshotDir: '/tmp/head' }))
  })

  it('does not refuse a lane PR changing a CI workflow, and requires a security PASS for it (#3860)', async () => {
    const changedFiles = ['.github/workflows/ci.yml']
    const supplyChainReport: VerifyReport = {
      ...passing,
      changedFiles,
      supplyChainReview: { files: changedFiles, reason: 'security review and code-owner approval are required' },
    }
    const d = deps({
      verify: vi.fn(async () => supplyChainReport),
      reviewSet: (files) => decideReviewSet({
        labels: [], changedFiles: files,
        resolve: async (name) => ({ ok: true, profile: { agent: name, instructions: 'review supply-chain security' } }),
      }),
    })
    const v = await runReviewCi(d)
    expect(v.ok, v.summary).toBe(true)
    expect(d.profileReview).toHaveBeenCalledTimes(1)
    expect(v.summary).toContain('supply-chain-reviewer: PASS')
  })
})

// The load-bearing invariant of the round that fixed the gate: a `.git` in
// the head directory means the workflow CHECKED OUT the commit under
// judgement instead of exporting it — which is how the judge came to be
// running the defendant's code in the first place. Both gates must refuse,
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

  it('review-ci refuses when the head dir contains a .git, before touching the key', async () => {
    const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
    const v = await runReviewCi({
      ctx: ctx(), apiKey: 'a-key', lanes: async () => [lane()], verify: vi.fn(async () => passing),
      pathExists: hasGitInHead, log: () => {},
      prDiff: vi.fn(async () => ''), secondOpinion,
      reviewSet: async () => ({ ok: true, profiles: [], notes: [] }),
      resolveProfile: async (n) => ({ ok: true, profile: { agent: n, instructions: 'x' } }),
      stripExport: async () => {},
      profileReview: async () => ({ verdict: 'PASS', text: 'VERDICT: PASS' }),
    })
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('must be exported as data')
    expect(secondOpinion).not.toHaveBeenCalled()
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

// ---------------------------------------------------------------------------
// #1158 — the batch. One job, one check, N reviews, ANY FAIL FAILS.
// ---------------------------------------------------------------------------

describe('fleet/review runs the whole review set in one job', () => {
  const CRYPTO = 'crypto-security-reviewer'
  const passing: VerifyReport = {
    passed: true, reasons: [], changedFiles: ['packages/crypto/src/x.rs'], addedLines: 3,
    impact: 'high', impactReasons: ['crypto'], testsRun: [], testsPassed: true, verifiedCommit: 'c0ffee',
  }
  const PASS = (who: string): SecondOpinionResult => ({ verdict: 'PASS', text: `${who} ok\nVERDICT: PASS` })

  const deps = (over: Partial<ReviewCiDeps> = {}): ReviewCiDeps => ({
    ctx: ctx(),
    apiKey: 'a-key',
    lanes: async () => [lane()],
    verify: vi.fn(async () => passing),
    pathExists: () => false,
    log: () => {},
    prDiff: vi.fn(async () => 'diff --git a/x b/x'),
    secondOpinion: vi.fn(async () => PASS('general')),
    reviewSet: async () => ({ ok: true, profiles: [], notes: [] }),
    resolveProfile: vi.fn(async (name: string) => ({ ok: true as const, profile: { agent: name, instructions: `be a ${name}` } })),
    stripExport: vi.fn(async () => {}),
    profileReview: vi.fn(async () => PASS(CRYPTO)),
    prClaim,
    ...over,
  })

  it('runs the general review and every profile, in one call, and passes when all pass', async () => {
    const d = deps({ reviewSet: async () => ({ ok: true, profiles: [CRYPTO, 'a-reviewer'], notes: [] }) })
    const v = await runReviewCi(d)
    expect(v.ok).toBe(true)
    expect(d.secondOpinion).toHaveBeenCalledTimes(1)
    expect(d.profileReview).toHaveBeenCalledTimes(2)
    expect(v.summary).toContain('3 reviews')
    expect(v.summary).toContain('general: PASS')
    expect(v.summary).toContain(`${CRYPTO}: PASS`)
  })

  it('starts every reviewer before any of them finishes — the batch is concurrent, not serial', async () => {
    let live = 0
    let peak = 0
    const hold = async (): Promise<SecondOpinionResult> => {
      live += 1; peak = Math.max(peak, live)
      await new Promise((r) => setTimeout(r, 5))
      live -= 1
      return PASS('x')
    }
    await runReviewCi(deps({ reviewSet: async () => ({ ok: true, profiles: [CRYPTO, 'a-reviewer'], notes: [] }), secondOpinion: hold, profileReview: hold }))
    expect(peak).toBe(3)
  })

  // The export is stripped of agent configuration and symlinks ONCE, and
  // that must complete before ANY reviewer reads the tree. `secondOpinion`
  // strips it too, but a strip racing a concurrent reader is a reader that
  // may see `.claude/` or a symlink out of the export.
  it('strips the export exactly once, before any reviewer starts reading it', async () => {
    const order: string[] = []
    const d = deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      stripExport: vi.fn(async () => { order.push('strip') }),
      secondOpinion: async () => { order.push('general'); return PASS('general') },
      profileReview: async () => { order.push('profile'); return PASS(CRYPTO) },
    })
    await runReviewCi(d)
    expect(d.stripExport).toHaveBeenCalledTimes(1)
    expect(d.stripExport).toHaveBeenCalledWith('/tmp/head')
    expect(order[0]).toBe('strip')
  })

  it('fails the check, reviewing nothing, when the export cannot be stripped', async () => {
    const d = deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      stripExport: async () => { throw new Error('EACCES') },
    })
    const v = await runReviewCi(d)
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('refusing to hand any reviewer an unstripped tree')
    expect(d.secondOpinion).not.toHaveBeenCalled()
    expect(d.profileReview).not.toHaveBeenCalled()
  })

  it('ANY FAIL FAILS — a profile FAIL fails the check even when the general review passed', async () => {
    const v = await runReviewCi(deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      profileReview: async () => ({ verdict: 'FAIL', text: 'raw string label\nVERDICT: FAIL — raw crypto context' }),
    }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain(`${CRYPTO}: FAIL`)
    expect(v.summary).toContain('general: PASS')
  })

  it('a profile that could not be RUN fails, named as unavailable rather than as a finding', async () => {
    const v = await runReviewCi(deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      profileReview: async () => ({ verdict: 'UNREADABLE', text: 'engine died', failureKind: 'engine-unavailable' }),
    }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain(`${CRYPTO} unavailable:`)
  })

  it('a profile that THROWS fails only itself — the other verdicts survive', async () => {
    const v = await runReviewCi(deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      profileReview: async () => { throw new Error('spawn ENOENT') },
    }))
    expect(v.ok).toBe(false)
    expect(v.summary).toContain(`${CRYPTO} unavailable: spawn ENOENT`)
    expect(v.summary).toContain('general: PASS')
  })

  // The fail-open an earlier revision of #1158 shipped: the gate step
  // resolved the set and handed it to this one through an env var, but on a
  // `pull_request` event the workflow file is the PR's OWN copy — so a PR
  // could empty that variable and its crypto review would silently never
  // run, leaving a reusable general-only PASS for a set nobody approved.
  it('decides the review set ITSELF, from the changed files, never from what invoked it', async () => {
    const d = deps({
      reviewSet: vi.fn(async () => ({ ok: true as const, profiles: [CRYPTO], notes: [] })),
    })
    await runReviewCi(d)
    expect(d.reviewSet).toHaveBeenCalledWith(passing.changedFiles)
    expect(d.profileReview).toHaveBeenCalledTimes(1)
  })

  it('fails CLOSED, reviewing nothing, when it cannot decide its own review set', async () => {
    const d = deps({ reviewSet: async () => ({ ok: false, reason: 'the PR\'s labels could not be read' }) })
    const v = await runReviewCi(d)
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('review set refused')
    expect(d.secondOpinion).not.toHaveBeenCalled()
  })

  it('fails CLOSED, before any review runs, when a profile does not resolve in the BASE registry', async () => {
    const d = deps({
      reviewSet: async () => ({ ok: true, profiles: ['bogus-reviewer'], notes: [] }),
      resolveProfile: async () => ({ ok: false, reason: 'no agent definition "bogus-reviewer.md"' }),
    })
    const v = await runReviewCi(d)
    expect(v.ok).toBe(false)
    expect(v.summary).toContain('review set refused')
    expect(d.secondOpinion).not.toHaveBeenCalled()
    expect(d.profileReview).not.toHaveBeenCalled()
  })

  // Every reviewer's findings reach the PR inside the ONE review (#3868) —
  // never a separate comment, and never just the one-line verdict.
  it('writes one review payload carrying every reviewer\'s findings, REQUEST_CHANGES on a FAIL', async () => {
    const payloads: ReviewPayload[] = []
    const d = deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      secondOpinion: async () => ({ verdict: 'PASS', text: 'nothing to report\nVERDICT: PASS' }),
      profileReview: async () => ({ verdict: 'FAIL', text: 'the HKDF info is a raw string\nVERDICT: FAIL — raw label' }),
      publishPayload: async (p) => { payloads.push(p) },
    })
    await runReviewCi(d)
    expect(payloads).toHaveLength(1)
    expect(payloads[0]?.event).toBe('REQUEST_CHANGES')
    expect(payloads[0]?.body).toContain('the HKDF info is a raw string')
  })

  it('writes an APPROVE payload when every reviewer passes', async () => {
    const payloads: ReviewPayload[] = []
    const clean = { verdict: 'PASS' as const, text: 'Read the diff.\n\n## Findings\n\nNone.' }
    await runReviewCi(deps({
      secondOpinion: async () => clean,
      profileReview: async () => clean,
      publishPayload: async (p) => { payloads.push(p) },
    }))
    expect(payloads.map((p) => p.event)).toEqual(['APPROVE'])
  })

  // A PASS whose text has no readable findings section shows nothing of what
  // was checked, so it cannot approve.
  it('writes a COMMENT, never an APPROVE, when a passing reviewer\'s findings cannot be read', async () => {
    const payloads: ReviewPayload[] = []
    await runReviewCi(deps({ publishPayload: async (p) => { payloads.push(p) } }))
    expect(payloads.map((p) => p.event)).toEqual(['COMMENT'])
  })

  it('writes NO payload when any reviewer produced no verdict — nothing honest to post', async () => {
    const payloads: ReviewPayload[] = []
    const v = await runReviewCi(deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      profileReview: async () => ({ verdict: 'UNREADABLE', text: 'the engine timed out' }),
      publishPayload: async (p) => { payloads.push(p) },
    }))
    expect(v.ok).toBe(false)
    expect(payloads).toEqual([])
  })

  it('hands each profile its own resolved instructions, the diff, the export path and the PR\'s claim', async () => {
    const claim = { title: 'fix(x): rename a type', body: 'a pure rename, nothing else' }
    const cleanupBase = vi.fn(async () => {})
    const d = deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      prClaim: async () => claim,
      exportBase: async () => ({ dir: '/tmp/base', cleanup: cleanupBase }),
    })
    await runReviewCi(d)
    // The claim reaches the PROFILE too, not only the generalist (#1696) —
    // the reviewer that rejected #1653 on unchanged context lines was a
    // profile, so a claim wired to the generalist alone would fix the half
    // that was not broken.
    expect(d.profileReview).toHaveBeenCalledWith(
      { agent: CRYPTO, instructions: `be a ${CRYPTO}` },
      'diff --git a/x b/x',
      passing.changedFiles,
      claim,
      '/tmp/base',
    )
    expect(d.secondOpinion).toHaveBeenCalledWith(expect.objectContaining({ claim }))
    expect(cleanupBase).toHaveBeenCalledTimes(1)
  })

  it('an unreadable PR read hands every reviewer no claim at all — never an invented one', async () => {
    const d = deps({
      reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
      prClaim: async () => undefined,
    })
    const v = await runReviewCi(d)
    // Fail-soft, exactly like `exportBase`: a missing claim is a worse
    // review, never an unsafe one, so it must not fail the gate.
    expect(v.ok).toBe(true)
    expect(d.profileReview).toHaveBeenCalledWith(
      { agent: CRYPTO, instructions: `be a ${CRYPTO}` }, 'diff --git a/x b/x', passing.changedFiles, undefined,
    )
  })

  it('a prClaim that THROWS does not fail the review', async () => {
    const d = deps({
      prClaim: async () => { throw new Error('gh exploded') },
    })
    const v = await runReviewCi(d)
    expect(v.ok).toBe(true)
    expect(d.secondOpinion).toHaveBeenCalledWith(expect.objectContaining({ claim: undefined }))
  })

  it('a set of exactly one keeps the pre-#1158 summary shape byte for byte', async () => {
    const v = await runReviewCi(deps({ secondOpinion: async () => ({ verdict: 'PASS', text: 'looks fine\nVERDICT: PASS' }) }))
    expect(v.summary).toBe('VERDICT: PASS\n\nlooks fine\nVERDICT: PASS')
  })

  // -------------------------------------------------------------------------
  // #3866 — the crypto profile's ONE Fable final pass: "final" = the run that
  // would otherwise APPROVE. One weekly slot per PR; no slot → Opus stands.
  // -------------------------------------------------------------------------
  describe('the Fable final pass', () => {
    const clean = { verdict: 'PASS' as const, text: 'Read the diff.\n\n## Findings\n\nNone.' }
    const fableFinding = {
      verdict: 'PASS' as const,
      text: 'checked\n\n## Findings\n\nF1 note (non-blocking): tidy\n- path: packages/crypto/src/x.rs:1\n- problem: p\n- fix: f',
    }
    const reserved = { status: 'reserved' as const, week: '2026-W51', slot: 1, path: '/ledger/slot-1.json' }

    it('runs Fable once, after an approving Opus batch, with the reserved slot, and adds its findings as CF', async () => {
      const payloads: ReviewPayload[] = []
      const profileReview = vi.fn(async (_p: unknown, _d: unknown, _f: unknown, _c: unknown, _b: unknown, fable?: { model: string; slot: { week: string; slot: number } }) =>
        fable === undefined ? clean : fableFinding)
      const reserveFableSlot = vi.fn(async () => reserved)
      const v = await runReviewCi(deps({
        reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
        secondOpinion: async () => clean,
        profileReview,
        reserveFableSlot,
        publishPayload: async (p) => { payloads.push(p) },
      }))
      expect(v.ok, v.summary).toBe(true)
      expect(reserveFableSlot).toHaveBeenCalledWith('42')
      expect(profileReview).toHaveBeenCalledTimes(2)
      // The second call is the Fable pass: the routing model and the reserved
      // slot travel with it (the budget guard honours the Fable id only so).
      expect(profileReview.mock.calls[1]?.[5]).toEqual({ model: 'claude-fable-5-2', slot: { week: '2026-W51', slot: 1 } })
      expect(payloads).toHaveLength(1)
      expect(payloads[0]?.event).toBe('APPROVE')
      expect(payloads[0]?.body).toContain('CF1 note (non-blocking): tidy')
      expect(payloads[0]?.body).toContain('crypto-security-reviewer (Fable)')
      expect(v.summary).toContain('crypto-security-reviewer (Fable): PASS')
    })

    it('does not spend a slot when the batch would not approve', async () => {
      const reserveFableSlot = vi.fn(async () => reserved)
      const profileReview = vi.fn(async () => ({ verdict: 'FAIL' as const, text: 'bad\nVERDICT: FAIL — raw label' }))
      const v = await runReviewCi(deps({
        reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
        profileReview, reserveFableSlot,
      }))
      expect(v.ok).toBe(false)
      expect(reserveFableSlot).not.toHaveBeenCalled()
      expect(profileReview).toHaveBeenCalledTimes(1)
    })

    it('does not spend a slot when the crypto profile was not selected', async () => {
      const reserveFableSlot = vi.fn(async () => reserved)
      const payloads: ReviewPayload[] = []
      await runReviewCi(deps({
        secondOpinion: async () => clean,
        reserveFableSlot,
        publishPayload: async (p) => { payloads.push(p) },
      }))
      expect(reserveFableSlot).not.toHaveBeenCalled()
      expect(payloads.map((p) => p.event)).toEqual(['APPROVE'])
    })

    it('budget spent: the Opus verdict stands and posts, with a note — never UNREADABLE', async () => {
      const payloads: ReviewPayload[] = []
      const profileReview = vi.fn(async () => clean)
      const v = await runReviewCi(deps({
        reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
        secondOpinion: async () => clean,
        profileReview,
        reserveFableSlot: async () => ({ status: 'refused', reason: 'the ISO-week budget is exhausted (4/4 passes)' }),
        publishPayload: async (p) => { payloads.push(p) },
      }))
      expect(v.ok, v.summary).toBe(true)
      expect(profileReview).toHaveBeenCalledTimes(1)
      expect(payloads).toHaveLength(1)
      expect(payloads[0]?.event).toBe('APPROVE')
      expect(payloads[0]?.body).toContain('Fable budget spent, ran on Opus')
    })

    it('Fable starts but gives no verdict: nothing posted, a red run — the slot is spent', async () => {
      const payloads: ReviewPayload[] = []
      const profileReview = vi.fn(async (_p: unknown, _d: unknown, _f: unknown, _c: unknown, _b: unknown, fable?: unknown) =>
        fable === undefined ? clean : { verdict: 'UNREADABLE' as const, text: 'the engine timed out' })
      const v = await runReviewCi(deps({
        reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
        secondOpinion: async () => clean,
        profileReview,
        reserveFableSlot: async () => reserved,
        publishPayload: async (p) => { payloads.push(p) },
      }))
      expect(v.ok).toBe(false)
      expect(payloads).toEqual([])
      expect(profileReview).toHaveBeenCalledTimes(2)
    })

    it('a Fable pass that THROWS fails only itself — the Opus verdicts survive in the summary', async () => {
      const profileReview = vi.fn(async (_p: unknown, _d: unknown, _f: unknown, _c: unknown, _b: unknown, fable?: unknown) => {
        if (fable !== undefined) throw new Error('spawn ENOENT')
        return clean
      })
      const v = await runReviewCi(deps({
        reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
        secondOpinion: async () => clean,
        profileReview,
        reserveFableSlot: async () => reserved,
      }))
      expect(v.ok).toBe(false)
      expect(v.summary).toContain('crypto-security-reviewer (Fable) unavailable: spawn ENOENT')
      expect(v.summary).toContain('general: PASS')
    })

    it('a Fable FAIL requests changes with a CF finding — the approving Opus batch is overruled', async () => {
      const payloads: ReviewPayload[] = []
      const fableFail = {
        verdict: 'FAIL' as const,
        text: 'checked\n\n## Findings\n\nF1 issue (blocking): raw label\n- path: packages/crypto/src/x.rs:1\n- problem: p\n- fix: f',
      }
      const profileReview = vi.fn(async (_p: unknown, _d: unknown, _f: unknown, _c: unknown, _b: unknown, fable?: unknown) =>
        fable === undefined ? clean : fableFail)
      const v = await runReviewCi(deps({
        reviewSet: async () => ({ ok: true, profiles: [CRYPTO], notes: [] }),
        secondOpinion: async () => clean,
        profileReview,
        reserveFableSlot: async () => reserved,
        publishPayload: async (p) => { payloads.push(p) },
      }))
      expect(v.ok).toBe(false)
      expect(payloads).toHaveLength(1)
      expect(payloads[0]?.event).toBe('REQUEST_CHANGES')
      expect(payloads[0]?.body).toContain('CF1 issue (blocking): raw label')
      expect(v.summary).toContain('crypto-security-reviewer (Fable): FAIL')
    })
  })
})
