import { describe, it, expect, vi } from 'vitest'
import {
  buildBoard, classifyPr, isBotAuthor,
  normalizeCheckRunState, normalizeStatusContextState, renderBoard, renderBoardPorcelain,
  fetchBoardFactsWith, deriveBranchRuleset, parseCodeOwners, codeOwnersOf,
  resolveMergeable, staleGreenNote,
  runBoard,
  type BoardFacts, type PrFact, type PrCheckContext, type FleetStateFact, type BoardFetchDeps,
  type BranchGate, type BranchRuleset, type CheckState,
} from '../../orchestrator/src/board.js'
import { VERIFY_JOB } from '../../orchestrator/src/ci.js'

const HEAD = 'head-sha-111'
const OTHER_SHA = 'stale-sha-999'
const OWNER = 'rhonda-rodododo'

const FLEET_OK: FleetStateFact = { halted: false, isQuotaHalt: false }

/** `main`'s live ruleset, from `gh api repos/:owner/:repo/rules/branches/main`
 *  (the #961 incident's shape; `fleet/review` is no longer a check, #3868):
 *  four required contexts, code-owner review required, zero approving
 *  reviews otherwise. */
const MAIN_RULES: BranchRuleset = {
  branch: 'main',
  requiredContexts: ['ci-status', 'gitleaks', 'CodeQL', VERIFY_JOB],
  requireCodeOwnerReview: true,
  requiredApprovingReviewCount: 0,
  requireExtraApprovalForUnattributedChanges: true,
}

const GATE: BranchGate = {
  ruleset: { ok: true, rules: MAIN_RULES },
  codeOwners: {
    ok: true,
    rules: [
      { pattern: 'packages/crypto/', owners: [OWNER] },
      { pattern: 'apps/worker/lib/auth.ts', owners: [OWNER, 'second-owner'] },
    ],
  },
}

/** Every required context PASSing on the current head — the baseline every
 *  classification test starts from and overrides away from. Derived from the
 *  ruleset fixture, exactly as the board derives its own required set from
 *  the live ruleset. */
function cheapPassChecks(sha = HEAD): PrCheckContext[] {
  return MAIN_RULES.requiredContexts.map((name) => ({ name, kind: 'CheckRun', sha, state: 'PASS' }))
}

function ctx(name: string, state: CheckState, sha = HEAD): PrCheckContext {
  return { name, kind: 'CheckRun', sha, state }
}

function pr(overrides: Partial<PrFact> = {}): PrFact {
  return {
    number: 1,
    authorLogin: 'someone',
    isDraft: false,
    createdAt: '2026-01-01T00:00:00Z',
    headRefOid: HEAD,
    headRefName: 'fleet/backend/1',
    baseRefName: 'main',
    mergeStateStatus: 'CLEAN',
    mergeable: 'MERGEABLE',
    labels: [],
    reviews: [],
    files: ['docs/notes.md'],
    changedFiles: 1,
    checks: cheapPassChecks(),
    reviewRequests: [],
    ...overrides,
  }
}

/** The owned path every review test touches, and its owner's approval. */
const OWNED = 'packages/crypto/src/hpke.rs'
const OWNER_APPROVED = { reviews: [{ login: OWNER, state: 'APPROVED' as const }] }

const classify = (p: PrFact, gate: BranchGate = GATE) => classifyPr(p, gate)

const facts = (prs: PrFact[], fleet: FleetStateFact = FLEET_OK, baseHeads: Record<string, string | undefined> = {}): BoardFacts =>
  ({ fleet, prs, gates: { main: GATE }, baseHeads })

/** `gh api repos/:owner/:repo/rules/branches/main` on 2026-09-25, verbatim
 *  (the #961 incident) — the raw body `fetchBranchRules` returns. */
const LIVE_MAIN_RULES = [
  { type: 'deletion', ruleset_id: 15885614 },
  { type: 'non_fast_forward', ruleset_id: 15885614 },
  {
    type: 'pull_request', ruleset_id: 15885614,
    parameters: {
      required_approving_review_count: 0, dismiss_stale_reviews_on_push: false, required_reviewers: [],
      require_code_owner_review: true, require_last_push_approval: false, required_review_thread_resolution: false,
      require_extra_approval_for_unattributed_changes: true, allowed_merge_methods: ['squash'],
    },
  },
  {
    type: 'required_status_checks', ruleset_id: 15885614,
    parameters: {
      strict_required_status_checks_policy: false, do_not_enforce_on_create: true,
      required_status_checks: [
        { context: 'ci-status' }, { context: 'gitleaks' }, { context: 'CodeQL' }, { context: VERIFY_JOB },
      ],
    },
  },
]

type GqlPrNodeFixture = Awaited<ReturnType<BoardFetchDeps['queryOpenPrs']>> extends infer R
  ? R extends { data?: { repository?: { pullRequests?: { nodes: (infer N)[] } } | null } | null } ? N : never
  : never
type GqlContextFixture = GqlPrNodeFixture['commits']['nodes'][number]['commit'] extends infer C
  ? C extends { statusCheckRollup: { contexts: { nodes: (infer X)[] } } | null } ? X : never
  : never

/** One open-PR node exactly as `PR_QUERY` returns it. */
function gqlPr(number: number, contexts: GqlContextFixture[] = []): GqlPrNodeFixture {
  return {
    number,
    author: { login: 'a-human' },
    isDraft: false,
    createdAt: '2026-01-01T00:00:00Z',
    headRefOid: HEAD,
    headRefName: `fleet/backend/${number}`,
    baseRefName: 'main',
    mergeStateStatus: 'CLEAN',
    mergeable: 'MERGEABLE',
    labels: { nodes: [] },
    changedFiles: 1,
    files: { nodes: [{ path: 'docs/notes.md' }] },
    latestOpinionatedReviews: { nodes: [] },
    reviewRequests: { nodes: [] },
    commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { nodes: contexts } } } }] },
  }
}

describe('isBotAuthor', () => {
  it.each(['app/dependabot', 'app/github-actions', 'dependabot[bot]', 'github-actions[bot]', 'some-app[bot]', 'app/whatever'])(
    'treats %s as a bot', (login) => { expect(isBotAuthor(login)).toBe(true) })
  it.each(['rhonda-rodododo', 'a-human'])('does not treat %s as a bot', (login) => { expect(isBotAuthor(login)).toBe(false) })
})

describe('normalizeCheckRunState', () => {
  it('is PENDING while not completed', () => { expect(normalizeCheckRunState('IN_PROGRESS', null)).toBe('PENDING') })
  it.each(['SUCCESS', 'SKIPPED', 'NEUTRAL'])('is PASS for a completed %s', (c) => {
    expect(normalizeCheckRunState('COMPLETED', c)).toBe('PASS')
  })
  it.each(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'])(
    'is FAIL for a completed %s', (c) => { expect(normalizeCheckRunState('COMPLETED', c)).toBe('FAIL') })
})

describe('normalizeStatusContextState', () => {
  it('is PASS for SUCCESS', () => { expect(normalizeStatusContextState('SUCCESS')).toBe('PASS') })
  it.each(['PENDING', 'EXPECTED'])('is PENDING for %s', (s) => { expect(normalizeStatusContextState(s)).toBe('PENDING') })
  it.each(['ERROR', 'FAILURE'])('is FAIL for %s', (s) => { expect(normalizeStatusContextState(s)).toBe('FAIL') })
})

describe('classifyPr — OPERATOR', () => {
  it('a draft is OPERATOR regardless of everything else', () => {
    expect(classify(pr({ isDraft: true, checks: [] })).action).toBe('OPERATOR')
  })

  it('the knope release PR (branch "release", bot author) is OPERATOR', () => {
    expect(classify(pr({ headRefName: 'release', authorLogin: 'app/github-actions' })).action).toBe('OPERATOR')
  })

  it('a human PR on a branch literally named "release" is NOT auto-classified OPERATOR by branch alone', () => {
    expect(classify(pr({ headRefName: 'release', authorLogin: 'a-human' })).action).toBe('MERGE')
  })
})

describe('classifyPr — cheap required contexts', () => {
  it('NEEDS_FIX when a cheap context failed, and names it', () => {
    const result = classify(pr({ checks: [{ name: VERIFY_JOB, kind: 'CheckRun', sha: HEAD, state: 'FAIL' }, { name: 'ci-status', kind: 'CheckRun', sha: HEAD, state: 'PASS' }] }))
    expect(result.action).toBe('NEEDS_FIX')
    expect(result.failingContexts).toContain(VERIFY_JOB)
  })

  it('WAITING when a cheap context is still pending', () => {
    const result = classify(pr({ checks: [{ name: VERIFY_JOB, kind: 'CheckRun', sha: HEAD, state: 'PENDING' }, { name: 'ci-status', kind: 'CheckRun', sha: HEAD, state: 'PASS' }] }))
    expect(result.action).toBe('WAITING')
  })

  it('WAITING when a cheap context has not posted on this head at all', () => {
    const result = classify(pr({ checks: [{ name: 'ci-status', kind: 'CheckRun', sha: HEAD, state: 'PASS' }] }))
    expect(result.action).toBe('WAITING')
  })
})

describe('classifyPr — review is GitHub\'s (#3868)', () => {
  it('MERGE when no owned path is touched', () => {
    expect(classify(pr({ authorLogin: 'a-human' })).action).toBe('MERGE')
  })

  it('MERGE when an owned path carries its owner\'s approval', () => {
    expect(classify(pr({ files: [OWNED], ...OWNER_APPROVED })).action).toBe('MERGE')
  })

  it('REQUEST_REVIEW when an owned path is unapproved and nobody is requested — nothing will review it', () => {
    const result = classify(pr({ files: [OWNED] }))
    expect(result.action).toBe('REQUEST_REVIEW')
    expect(result.reason).toContain('no review is requested')
  })

  it('a bot author is no different: REQUEST_REVIEW, then MERGE once approved — the board never approves', () => {
    expect(classify(pr({ authorLogin: 'app/dependabot', files: [OWNED] })).action).toBe('REQUEST_REVIEW')
    expect(classify(pr({ authorLogin: 'app/dependabot', files: [OWNED], ...OWNER_APPROVED })).action).toBe('MERGE')
  })

  it('WAITING while a requested review is owed', () => {
    const result = classify(pr({ files: [OWNED], reviewRequests: ['llamenos-auto'] }))
    expect(result.action).toBe('WAITING')
    expect(result.reason).toContain('review requested from llamenos-auto')
  })

  it('NEEDS_FIX when a reviewer requested changes — fix, push, re-request', () => {
    const result = classify(pr({ files: [OWNED], reviews: [{ login: OWNER, state: 'CHANGES_REQUESTED' }] }))
    expect(result.action).toBe('NEEDS_FIX')
    expect(result.reason).toContain('re-request the review')
  })

  it('a review label is not a review: it changes nothing', () => {
    expect(classify(pr({ labels: ['crypto-security-reviewer'] })).action).toBe('MERGE')
    expect(classify(pr({ labels: ['review'], files: [OWNED] })).action).toBe('REQUEST_REVIEW')
  })

  it('a failing required check outranks every review state', () => {
    const checks = [ctx(VERIFY_JOB, 'FAIL'), ...cheapPassChecks().filter((c) => c.name !== VERIFY_JOB)]
    expect(classify(pr({ files: [OWNED], ...OWNER_APPROVED, checks })).action).toBe('NEEDS_FIX')
  })
})

describe('classifyPr — the head-binding rule (mandatory rail #1, per the brief)', () => {
  // #862's own shape: a PASS recorded against a SHA that is not the PR's
  // current head must read as if the context were simply ABSENT on this head.
  it('a required context PASS on a stale SHA is treated as missing, not as a live PASS', () => {
    const checks = [...cheapPassChecks().filter((c) => c.name !== VERIFY_JOB), ctx(VERIFY_JOB, 'PASS', OTHER_SHA)]
    const result = classify(pr({ checks }))
    expect(result.action).not.toBe('MERGE')
    expect(result.action).toBe('WAITING')
  })

  it('a cheap context (ci-status) on a stale SHA is treated as missing, not as a live PASS', () => {
    const staleCiStatus: PrCheckContext = { name: 'ci-status', kind: 'CheckRun', sha: OTHER_SHA, state: 'PASS' }
    const verifyOnHead: PrCheckContext = { name: VERIFY_JOB, kind: 'CheckRun', sha: HEAD, state: 'PASS' }
    const result = classify(pr({ checks: [staleCiStatus, verifyOnHead] }))
    expect(result.action).toBe('WAITING')
  })
})

describe('buildBoard — totality', () => {
  it('every PR lands in exactly one row, and every action is a public action', () => {
    const view = buildBoard(facts([
      pr({ number: 1, isDraft: true }),
      pr({ number: 2, files: [OWNED] }),
      pr({ number: 3, authorLogin: 'a-human' }),
    ]))
    expect(view.rows).toHaveLength(3)
    const publicActions = new Set(['MERGE', 'REQUEST_REVIEW', 'REBASE', 'NEEDS_FIX', 'REVIEW_BLOCKED', 'CANNOT_DECIDE', 'WAITING', 'OPERATOR'])
    for (const row of view.rows) expect(publicActions.has(row.action)).toBe(true)
  })

  it('carries the fleet state through unchanged', () => {
    const halted: FleetStateFact = { halted: true, haltReason: 'engine quota exhausted (claude) — retry after 2026-01-01T00:00:00.000Z', isQuotaHalt: true }
    const view = buildBoard(facts([], halted))
    expect(view.fleet).toEqual(halted)
  })
})

describe('renderBoard', () => {
  it('groups by action and includes the fleet line', () => {
    const view = buildBoard(facts([pr({ number: 5, authorLogin: 'a-human', checks: cheapPassChecks() })]))
    const out = renderBoard(view)
    expect(out).toContain('fleet: not halted')
    expect(out).toContain('## MERGE')
    expect(out).toContain('#5 @a-human')
  })

  it('says so when there are no open PRs', () => {
    expect(renderBoard(buildBoard(facts([])))).toContain('no open pull requests')
  })
})

describe('renderBoardPorcelain', () => {
  it('emits one unpadded pipe-delimited fleet line first, then one row per PR', () => {
    const view = buildBoard(facts([pr({ number: 9, authorLogin: 'a-human', checks: cheapPassChecks() })]))
    const lines = renderBoardPorcelain(view).split('\n')
    expect(lines[0]?.startsWith('fleet|no|')).toBe(true)
    expect(lines).toHaveLength(2)
    const fields = lines[1]?.split('|') ?? []
    expect(fields[0]).toBe('9')
    expect(fields[1]).toBe('MERGE')
    expect(fields[2]).toBe('a-human')
  })

  it('never contains a padded/aligned column — porcelain rows are the raw join, no column(1) formatting', () => {
    const view = buildBoard(facts([pr({ number: 1, checks: cheapPassChecks() })]))
    const out = renderBoardPorcelain(view)
    expect(out).not.toMatch(/ {2,}/)
  })
})

describe('fetchBoardFactsWith', () => {
  const deps = (over: Partial<BoardFetchDeps> = {}): BoardFetchDeps => ({
    queryOpenPrs: vi.fn(async () => ({ data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } })),
    checkFleetHalt: vi.fn(async () => ({ halted: false })),
    fetchBranchRules: vi.fn(async () => LIVE_MAIN_RULES),
    fetchCodeOwners: vi.fn(async () => null),
    fetchMergeable: vi.fn(async () => 'MERGEABLE'),
    fetchBaseHeadDate: vi.fn(async () => undefined),
    ...over,
  })
  const onePr = (node: GqlPrNodeFixture) => async () => ({ data: { repository: { pullRequests: { nodes: [node], pageInfo: { hasNextPage: false, endCursor: null } } } } })

  it('fetches every page and builds a row for the highest open PR number', async () => {
    const numbers = Array.from({ length: 61 }, (_, i) => 1768 + i)
    const pages = [
      { nodes: numbers.slice(0, 20).map((n) => gqlPr(n)), pageInfo: { hasNextPage: true, endCursor: 'cursor-1' } },
      { nodes: numbers.slice(20, 40).map((n) => gqlPr(n)), pageInfo: { hasNextPage: true, endCursor: 'cursor-2' } },
      { nodes: numbers.slice(40, 60).map((n) => gqlPr(n)), pageInfo: { hasNextPage: true, endCursor: 'cursor-3' } },
      { nodes: numbers.slice(60).map((n) => gqlPr(n)), pageInfo: { hasNextPage: false, endCursor: null } },
    ]
    const queryOpenPrs = vi.fn(async (after?: string) => {
      const pageIndex = after === undefined ? 0 : Number(after.slice(-1))
      const page = pages[pageIndex]
      if (page === undefined) throw new Error(`unexpected cursor ${after}`)
      return { data: { repository: { pullRequests: page } } }
    })

    const result = await fetchBoardFactsWith(deps({ queryOpenPrs }))
    const view = buildBoard(result)

    expect(result.prs).toHaveLength(numbers.length)
    expect(view.rows).toHaveLength(numbers.length)
    expect(view.rows.some((row) => row.number === 1828)).toBe(true)
    expect(queryOpenPrs.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, 'cursor-1', 'cursor-2', 'cursor-3'])
  })

  it('fails instead of treating a missing response as an empty PR list', async () => {
    const queryOpenPrs = async () => undefined
    await expect(fetchBoardFactsWith(deps({ queryOpenPrs }))).rejects.toThrow(/no response/i)
  })

  it('fails with the HTML error cause instead of treating it as an empty PR list', async () => {
    const queryOpenPrs = vi.fn(async () => '<html><title>Unicorn!</title></html>')
    await expect(fetchBoardFactsWith(deps({ queryOpenPrs }))).rejects.toThrow(/Unicorn/)
    expect(queryOpenPrs).toHaveBeenCalledTimes(3)
  })

  it('includes GraphQL errors when the response has no repository pull requests', async () => {
    const queryOpenPrs = async () => ({ errors: [{ message: 'repository unavailable' }], stderr: 'GraphQL request failed' })
    await expect(fetchBoardFactsWith(deps({ queryOpenPrs }))).rejects.toThrow(/repository unavailable.*GraphQL request failed/)
  })

  it('fails on GraphQL partial data instead of silently using an incomplete PR page', async () => {
    const queryOpenPrs = async () => ({
      data: { repository: { pullRequests: { nodes: [gqlPr(1)], pageInfo: { hasNextPage: false, endCursor: null } } } },
      errors: [{ message: 'files could not be loaded' }],
    })
    await expect(fetchBoardFactsWith(deps({ queryOpenPrs }))).rejects.toThrow(/files could not be loaded/)
  })

  it('retries a transient 5xx page error, but returns the complete page only after success', async () => {
    const queryOpenPrs = vi.fn()
      .mockRejectedValueOnce(new Error('HTTP 502: Unicorn!'))
      .mockResolvedValueOnce({ data: { repository: { pullRequests: { nodes: [gqlPr(1828)], pageInfo: { hasNextPage: false, endCursor: null } } } } })
    const result = await fetchBoardFactsWith(deps({ queryOpenPrs }))
    expect(queryOpenPrs).toHaveBeenCalledTimes(2)
    expect(result.prs.map((item) => item.number)).toEqual([1828])
  })

  it('fails the pass if a later page throws instead of returning only the first page', async () => {
    const queryOpenPrs = vi.fn(async (after?: string) => {
      if (after !== undefined) throw new Error('second page unavailable')
      return { data: { repository: { pullRequests: { nodes: [gqlPr(1)], pageInfo: { hasNextPage: true, endCursor: 'next' } } } } }
    })
    await expect(fetchBoardFactsWith(deps({ queryOpenPrs }))).rejects.toThrow(/second page unavailable/)
    expect(queryOpenPrs).toHaveBeenCalledTimes(2)
  })

  it('prints the genuine empty board and returns exit code zero', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await expect(runBoard([], deps())).resolves.toBe(0)
      expect(stdout.mock.calls.some(([chunk]) => String(chunk).includes('(no open pull requests)'))).toBe(true)
    } finally {
      stdout.mockRestore()
    }
  })

  it('does not print a board when an open-PR read fails', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await expect(runBoard([], deps({ queryOpenPrs: async () => undefined }))).rejects.toThrow(/no response/i)
      expect(stdout).not.toHaveBeenCalled()
    } finally {
      stdout.mockRestore()
    }
  })

  it('reads the fleet halt state through checkFleetHalt, not a re-implemented file read', async () => {
    const result = await fetchBoardFactsWith(deps({ checkFleetHalt: async () => ({ halted: true, reason: 'halted by hand' }) }))
    expect(result.fleet).toEqual({ halted: true, haltReason: 'halted by hand', isQuotaHalt: false })
  })

  it('classifies a QUOTA halt reason correctly', async () => {
    const reason = 'engine quota exhausted (claude) — retry after 2026-01-01T00:00:00.000Z'
    const result = await fetchBoardFactsWith(deps({ checkFleetHalt: async () => ({ halted: true, reason }) }))
    expect(result.fleet.isQuotaHalt).toBe(true)
  })

  it('maps a GraphQL PR node into a PrFact, with both CheckRun and StatusContext contexts normalized', async () => {
    const node = gqlPr(41, [
      { __typename: 'CheckRun', name: 'ci-status', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { __typename: 'StatusContext', context: VERIFY_JOB, state: 'SUCCESS' },
    ])
    node.labels = { nodes: [{ name: 'agent-dispatchable' }] }
    node.latestOpinionatedReviews = { nodes: [{ author: { login: OWNER }, state: 'APPROVED' }] }
    const result = await fetchBoardFactsWith(deps({ queryOpenPrs: onePr(node) }))
    expect(result.prs).toHaveLength(1)
    const [pr0] = result.prs
    expect(pr0?.labels).toEqual(['agent-dispatchable'])
    expect(pr0?.baseRefName).toBe('main')
    expect(pr0?.files).toEqual(['docs/notes.md'])
    expect(pr0?.changedFiles).toBe(1)
    expect(pr0?.reviews).toEqual([{ login: OWNER, state: 'APPROVED' }])
    expect(pr0?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'ci-status', kind: 'CheckRun', state: 'PASS' }),
      expect.objectContaining({ name: VERIFY_JOB, kind: 'StatusContext', state: 'PASS' }),
    ]))
  })
})

// ---------------------------------------------------------------------------
// The #961 incident: the board said MERGE on a PR GitHub refused, because it
// gated on a hardcoded ['ci-status', 'fleet/verify'] and never saw the
// ruleset's `gitleaks`. Every test below is built from the ruleset, and each
// one fails against the hardcoded list.
// ---------------------------------------------------------------------------

/** PR #961's own rollup, verbatim: every context green except `gitleaks`. */
const SHAPE_961 = (): PrCheckContext[] => [
  ctx('ci-status', 'PASS'), ctx('CodeQL', 'PASS'), ctx(VERIFY_JOB, 'PASS'), ctx('gitleaks', 'FAIL'),
]

describe('the #961 incident — the required set is derived from the ruleset', () => {
  it('ci-status/CodeQL/fleet/verify pass but gitleaks fails → NEEDS_FIX naming gitleaks, never MERGE', () => {
    const result = classify(pr({ number: 961, authorLogin: OWNER, checks: SHAPE_961() }))
    expect(result.action).not.toBe('MERGE')
    expect(result.action).toBe('NEEDS_FIX')
    expect(result.failingContexts).toEqual(['gitleaks'])
  })

  it('the same PR through buildBoard never lands in the MERGE bucket', () => {
    const view = buildBoard(facts([pr({ number: 961, authorLogin: OWNER, checks: SHAPE_961() })]))
    expect(view.rows.map((r) => r.action)).toEqual(['NEEDS_FIX'])
    expect(renderBoard(view)).not.toContain('## MERGE')
  })

  it('a ruleset-required context that never posted on the head is WAITING, never MERGE', () => {
    const withoutCodeQl = [ctx('ci-status', 'PASS'), ctx('gitleaks', 'PASS'), ctx(VERIFY_JOB, 'PASS')]
    const result = classify(pr({ authorLogin: OWNER, checks: withoutCodeQl }))
    expect(result.action).toBe('WAITING')
    expect(result.reason).toContain('CodeQL')
  })

  it('a context the operator adds to the ruleset later is enforced with no code change', () => {
    const rules: BranchRuleset = { ...MAIN_RULES, requiredContexts: [...MAIN_RULES.requiredContexts, 'sbom'] }
    const gate: BranchGate = { ...GATE, ruleset: { ok: true, rules } }
    const allGreen = cheapPassChecks()
    expect(classify(pr({ authorLogin: OWNER, checks: allGreen }), gate).action).toBe('WAITING')
    expect(classify(pr({ authorLogin: OWNER, checks: [...allGreen, ctx('sbom', 'FAIL')] }), gate).action).toBe('NEEDS_FIX')
    expect(classify(pr({ authorLogin: OWNER, checks: [...allGreen, ctx('sbom', 'PASS')] }), gate).action).toBe('MERGE')
  })

  it('a failing context the ruleset does NOT require does not block', () => {
    const result = classify(pr({ authorLogin: OWNER, checks: [...cheapPassChecks(), ctx('lint-advisory', 'FAIL')] }))
    expect(result.action).toBe('MERGE')
  })

  it('a same-named context that failed alongside a passing one is not read as a pass', () => {
    const result = classify(pr({ authorLogin: OWNER, checks: [...cheapPassChecks(), ctx('gitleaks', 'FAIL')] }))
    expect(result.action).toBe('NEEDS_FIX')
    expect(result.failingContexts).toEqual(['gitleaks'])
  })
})

describe('ruleset unavailable → CANNOT_DECIDE, never a guessed MERGE', () => {
  it('a failed ruleset read makes an otherwise all-green PR CANNOT_DECIDE', () => {
    const gate: BranchGate = { ruleset: { ok: false, reason: 'GET rules/branches/main failed: exit 1: HTTP 502' } }
    const result = classify(pr({ authorLogin: OWNER, checks: cheapPassChecks() }), gate)
    expect(result.action).toBe('CANNOT_DECIDE')
    expect(result.reason).toContain('HTTP 502')
  })

  it('a PR whose base branch has no gathered gate is CANNOT_DECIDE', () => {
    const view = buildBoard(facts([pr({ baseRefName: 'release-1.x', authorLogin: OWNER, checks: cheapPassChecks() })]))
    expect(view.rows.map((r) => r.action)).toEqual(['CANNOT_DECIDE'])
  })

  it('code-owner review required but CODEOWNERS unreadable → CANNOT_DECIDE', () => {
    const gate: BranchGate = { ruleset: GATE.ruleset, codeOwners: { ok: false, reason: 'graphql: timeout' } }
    const result = classify(pr({ authorLogin: OWNER, checks: cheapPassChecks() }), gate)
    expect(result.action).toBe('CANNOT_DECIDE')
  })

  it('drafts and the knope release PR stay OPERATOR — those never depended on the ruleset', () => {
    const gate: BranchGate = { ruleset: { ok: false, reason: 'down' } }
    expect(classify(pr({ isDraft: true }), gate).action).toBe('OPERATOR')
  })
})

describe('deriveBranchRuleset', () => {
  it('reads the live main ruleset shape into the required set and review requirements', () => {
    const live = [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      { type: 'pull_request', parameters: { required_approving_review_count: 0, require_code_owner_review: true, require_extra_approval_for_unattributed_changes: true } },
      { type: 'required_status_checks', parameters: { required_status_checks: [
        { context: 'ci-status' }, { context: 'gitleaks' }, { context: 'CodeQL' }, { context: VERIFY_JOB },
      ] } },
    ]
    expect(deriveBranchRuleset('main', live)).toEqual({ ok: true, rules: MAIN_RULES })
  })

  it('unions required contexts across every rule, and takes the strictest review requirement', () => {
    const result = deriveBranchRuleset('main', [
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'a' }, { context: 'b' }] } },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'b' }, { context: 'c', integration_id: 15368 }] } },
      { type: 'pull_request', parameters: { required_approving_review_count: 1, require_code_owner_review: false } },
      { type: 'pull_request', parameters: { required_approving_review_count: 2, require_code_owner_review: true } },
    ])
    expect(result).toEqual({
      ok: true,
      rules: {
        branch: 'main', requiredContexts: ['a', 'b', 'c'],
        requireCodeOwnerReview: true, requiredApprovingReviewCount: 2, requireExtraApprovalForUnattributedChanges: false,
      },
    })
  })

  it.each([
    ['an empty rule list', []],
    ['rules with no required status checks', [{ type: 'deletion' }, { type: 'pull_request', parameters: { require_code_owner_review: true } }]],
    ['a non-array body', { message: 'Not Found' }],
    ['a required_status_checks rule with a malformed entry', [{ type: 'required_status_checks', parameters: { required_status_checks: [{ ctx: 'x' }] } }]],
  ])('refuses %s instead of guessing a required set', (_label, raw) => {
    const result = deriveBranchRuleset('main', raw)
    expect(result.ok).toBe(false)
  })
})

describe('fetchBoardFactsWith — ruleset acquisition', () => {
  const baseDeps = (over: Partial<BoardFetchDeps> = {}): BoardFetchDeps => ({
    queryOpenPrs: async () => ({ data: { repository: { pullRequests: { nodes: [gqlPr(1), gqlPr(2), gqlPr(3)], pageInfo: { hasNextPage: false, endCursor: null } } } } }),
    checkFleetHalt: async () => ({ halted: false }),
    fetchBranchRules: async () => LIVE_MAIN_RULES,
    fetchCodeOwners: async () => `packages/crypto/ @${OWNER}\n`,
    fetchMergeable: async () => 'MERGEABLE',
    fetchBaseHeadDate: async () => undefined,
    ...over,
  })

  it('fetches the ruleset and CODEOWNERS once per invocation, not once per PR', async () => {
    const fetchBranchRules = vi.fn(async () => LIVE_MAIN_RULES)
    const fetchCodeOwners = vi.fn(async () => `packages/crypto/ @${OWNER}\n`)
    const result = await fetchBoardFactsWith(baseDeps({ fetchBranchRules, fetchCodeOwners }))
    expect(fetchBranchRules).toHaveBeenCalledTimes(1)
    expect(fetchBranchRules).toHaveBeenCalledWith('main')
    expect(fetchCodeOwners).toHaveBeenCalledTimes(1)
    expect(result.gates.main?.ruleset).toEqual({ ok: true, rules: MAIN_RULES })
  })

  it('never caches across invocations — a second board run re-reads the ruleset', async () => {
    const fetchBranchRules = vi.fn(async () => LIVE_MAIN_RULES)
    await fetchBoardFactsWith(baseDeps({ fetchBranchRules }))
    await fetchBoardFactsWith(baseDeps({ fetchBranchRules }))
    expect(fetchBranchRules).toHaveBeenCalledTimes(2)
  })

  it('a thrown ruleset read becomes an explicit failure carrying the gh detail, and the board says CANNOT_DECIDE', async () => {
    const result = await fetchBoardFactsWith(baseDeps({
      fetchBranchRules: async () => { throw new Error('exit 1: HTTP 404: Not Found') },
    }))
    expect(result.gates.main?.ruleset.ok).toBe(false)
    const view = buildBoard(result)
    expect(view.rows.every((r) => r.action === 'CANNOT_DECIDE')).toBe(true)
    expect(renderBoard(view)).toContain('HTTP 404')
    expect(renderBoard(view)).not.toContain('## MERGE')
  })

  it('a repository with no CODEOWNERS file on the base branch has no owned paths', async () => {
    const result = await fetchBoardFactsWith(baseDeps({ fetchCodeOwners: async () => null }))
    expect(result.gates.main?.codeOwners).toEqual({ ok: true, rules: [] })
  })

  it('CODEOWNERS is not read at all when the ruleset does not require code-owner review', async () => {
    const fetchCodeOwners = vi.fn(async () => '')
    const noOwners = LIVE_MAIN_RULES.map((r) => r.type === 'pull_request'
      ? { ...r, parameters: { ...r.parameters, require_code_owner_review: false } } : r)
    const result = await fetchBoardFactsWith(baseDeps({ fetchBranchRules: async () => noOwners, fetchCodeOwners }))
    expect(fetchCodeOwners).not.toHaveBeenCalled()
    expect(result.gates.main?.codeOwners).toBeUndefined()
  })
})

describe('the ruleset pull_request requirements', () => {
  const green = (): PrCheckContext[] => cheapPassChecks()

  it('a human PR touching a code-owned file with no code-owner approval is REQUEST_REVIEW, never MERGE', () => {
    const result = classify(pr({ authorLogin: 'a-human', files: ['packages/crypto/src/lib.rs'], checks: green() }))
    expect(result.action).toBe('REQUEST_REVIEW')
    expect(result.reason).toContain('packages/crypto/src/lib.rs')
  })

  it('a code-owned file whose ONLY owner is the author can never be approved — REVIEW_BLOCKED', () => {
    const result = classify(pr({ authorLogin: OWNER, files: ['packages/crypto/src/lib.rs'], checks: green() }))
    expect(result.action).toBe('REVIEW_BLOCKED')
  })

  it('an approval from a listed code owner satisfies the requirement', () => {
    const result = classify(pr({
      authorLogin: OWNER, files: ['apps/worker/lib/auth.ts'], reviews: [{ login: 'second-owner', state: 'APPROVED' }], checks: green(),
    }))
    expect(result.action).toBe('MERGE')
  })

  it('an approval from someone who is NOT a code owner of that file does not satisfy it', () => {
    const result = classify(pr({
      authorLogin: 'a-human', files: ['packages/crypto/src/lib.rs'], reviews: [{ login: 'second-owner', state: 'APPROVED' }], checks: green(),
    }))
    expect(result.action).toBe('REQUEST_REVIEW')
  })

  it('a PR touching only unowned files needs no code-owner approval', () => {
    expect(classify(pr({ authorLogin: OWNER, files: ['docs/x.md'], checks: green() })).action).toBe('MERGE')
  })

  it('a PR whose file list was truncated cannot be proven free of owned files — REVIEW_BLOCKED', () => {
    const result = classify(pr({ authorLogin: OWNER, files: ['docs/x.md'], changedFiles: 250, checks: green() }))
    expect(result.action).toBe('REVIEW_BLOCKED')
  })

  it('required_approving_review_count is enforced', () => {
    const gate: BranchGate = { ...GATE, ruleset: { ok: true, rules: { ...MAIN_RULES, requiredApprovingReviewCount: 1 } } }
    expect(classify(pr({ authorLogin: OWNER, checks: green() }), gate).action).toBe('REQUEST_REVIEW')
    expect(classify(pr({ authorLogin: OWNER, checks: green(), reviews: [{ login: 'x', state: 'APPROVED' }] }), gate).action).toBe('MERGE')
  })

  it('a self-approval never counts toward required approvals', () => {
    const gate: BranchGate = { ...GATE, ruleset: { ok: true, rules: { ...MAIN_RULES, requiredApprovingReviewCount: 1 } } }
    expect(classify(pr({ authorLogin: OWNER, checks: green(), reviews: [{ login: OWNER, state: 'APPROVED' }] }), gate).action)
      .toBe('REQUEST_REVIEW')
  })

  it('an outstanding CHANGES_REQUESTED review blocks even when nothing else requires review — NEEDS_FIX', () => {
    const result = classify(pr({ authorLogin: OWNER, checks: green(), reviews: [{ login: 'x', state: 'CHANGES_REQUESTED' }] }))
    expect(result.action).toBe('NEEDS_FIX')
  })

  it('a bot PR touching a code-owned file with no approval needs a review requested, like anyone\'s', () => {
    expect(classify(pr({ authorLogin: 'app/dependabot', files: ['packages/crypto/Cargo.toml'], checks: green() })).action)
      .toBe('REQUEST_REVIEW')
  })

  it('the bot extra-approval requirement is read from the ruleset, not assumed', () => {
    const gate: BranchGate = { ...GATE, ruleset: { ok: true, rules: { ...MAIN_RULES, requireExtraApprovalForUnattributedChanges: false } } }
    expect(classify(pr({ authorLogin: 'app/dependabot', checks: green() }), gate).action).toBe('MERGE')
  })
})

describe('GitHub\'s own mergeStateStatus is the final word on MERGE', () => {
  const green = (): PrCheckContext[] => cheapPassChecks()

  it('BLOCKED with every derived requirement met is OPERATOR (an unmodelled requirement), never MERGE', () => {
    const result = classify(pr({ authorLogin: OWNER, mergeStateStatus: 'BLOCKED', checks: green() }))
    expect(result.action).toBe('OPERATOR')
    expect(result.reason).toContain('BLOCKED')
  })

  it('DIRTY is REBASE, never NEEDS_FIX — a conflicted PR\'s checks are stale by construction (#1842)', () => {
    expect(classify(pr({ authorLogin: OWNER, mergeStateStatus: 'DIRTY', checks: green() })).action).toBe('REBASE')
  })

  it('UNKNOWN is WAITING (GitHub has not computed mergeability yet)', () => {
    expect(classify(pr({ authorLogin: OWNER, mergeStateStatus: 'UNKNOWN', checks: green() })).action).toBe('WAITING')
  })

  it.each(['CLEAN', 'UNSTABLE', 'HAS_HOOKS'])('%s permits MERGE', (state) => {
    expect(classify(pr({ authorLogin: OWNER, mergeStateStatus: state, checks: green() })).action).toBe('MERGE')
  })
})

describe('CODEOWNERS parsing and matching', () => {
  const rules = () => parseCodeOwners([
    '# comment line',
    '',
    'apps/worker/lib/auth.ts  @a',
    'packages/crypto/          @b @org/team',
    '**/*.pem                  @c',
    'packages/crypto/README.md',
  ].join('\n'))

  it('matches with gitignore semantics — the syntax GitHub parses CODEOWNERS with', () => {
    expect(codeOwnersOf(rules(), 'apps/worker/lib/auth.ts')).toEqual(['a'])
    expect(codeOwnersOf(rules(), 'apps/worker/lib/auth.tsx')).toEqual([])
    expect(codeOwnersOf(rules(), 'packages/crypto/src/lib.rs')).toEqual(['b', 'org/team'])
    expect(codeOwnersOf(rules(), 'deploy/certs/server.pem')).toEqual(['c'])
  })

  it('the last matching line wins, including a line with no owners (which un-owns the path)', () => {
    expect(codeOwnersOf(rules(), 'packages/crypto/README.md')).toEqual([])
  })

  it('a team owner is never assumed satisfied by an individual approval the board cannot verify', () => {
    const gate: BranchGate = { ...GATE, codeOwners: { ok: true, rules: parseCodeOwners('packages/crypto/ @org/team\n') } }
    const result = classify(pr({
      authorLogin: OWNER, files: ['packages/crypto/x.rs'], reviews: [{ login: 'someone', state: 'APPROVED' }],
      checks: cheapPassChecks(),
    }), gate)
    expect(result.action).toBe('REVIEW_BLOCKED')
  })
})

describe('fetchBoardFactsWith — reviewRequests (#1760)', () => {
  const gateDeps = {
    checkFleetHalt: async () => ({ halted: false }),
    fetchBranchRules: async () => LIVE_MAIN_RULES,
    fetchCodeOwners: async () => null,
    fetchMergeable: async () => 'MERGEABLE',
    fetchBaseHeadDate: async () => undefined,
  }

  it('maps user logins and team slugs from reviewRequests nodes', async () => {
    const node = gqlPr(7)
    node.reviewRequests = {
      nodes: [
        { requestedReviewer: { __typename: 'User', login: 'llamenos-auto' } },
        { requestedReviewer: { __typename: 'Team', slug: 'core-team' } },
        { requestedReviewer: null },
      ],
    }
    const factsOut = await fetchBoardFactsWith({ ...gateDeps, queryOpenPrs: async () => ({ data: { repository: { pullRequests: { nodes: [node], pageInfo: { hasNextPage: false, endCursor: null } } } } }) })
    expect(factsOut.prs[0]?.reviewRequests).toEqual(['llamenos-auto', 'core-team'])
  })
})

describe('classifyPr — REBASE, the #1842 conflicted bucket', () => {
  const green = (): PrCheckContext[] => cheapPassChecks()

  it('a fully green, review-PASSing PR with mergeable=CONFLICTING is REBASE, never MERGE — the stale-green trap itself', () => {
    const result = classify(pr({ authorLogin: OWNER, mergeable: 'CONFLICTING', checks: green() }))
    expect(result.action).toBe('REBASE')
    expect(result.reason).toContain('mergeable=CONFLICTING')
    expect(result.reason).toContain('integrate')
  })

  it('a review request on a conflicted PR can never fire a run, so CONFLICTING beats REQUEST_REVIEW', () => {
    // fleet/review ABSENT and requested_reviewers empty is the born-dead
    // state — but on a conflicted PR no review action can clear anything.
    const result = classify(pr({ mergeable: 'CONFLICTING', checks: cheapPassChecks(), reviewRequests: [] }))
    expect(result.action).toBe('REBASE')
  })

  it('CONFLICTING beats NEEDS_FIX — the failing checks are stale too, and the rebase re-runs everything', () => {
    const result = classify(pr({
      mergeable: 'CONFLICTING',
      checks: [{ name: VERIFY_JOB, kind: 'CheckRun', sha: HEAD, state: 'FAIL' }],
    }))
    expect(result.action).toBe('REBASE')
  })

  it('mergeStateStatus=DIRTY is REBASE even when mergeable has not caught up (either signal is decisive)', () => {
    expect(classify(pr({ mergeStateStatus: 'DIRTY', mergeable: 'UNKNOWN', checks: green() })).action).toBe('REBASE')
  })

  it('a persistent mergeable=UNKNOWN is unknown, never conflicted and never treated as mergeable evidence', () => {
    const result = classify(pr({ authorLogin: OWNER, mergeable: 'UNKNOWN', mergeStateStatus: 'CLEAN', checks: green() }))
    expect(result.action).not.toBe('REBASE')
    expect(result.action).toBe('MERGE')
  })

  it('a draft conflicted PR stays OPERATOR — drafts are never auto-actionable', () => {
    expect(classify(pr({ isDraft: true, mergeable: 'CONFLICTING', checks: green() })).action).toBe('OPERATOR')
  })

  it('the knope release PR stays OPERATOR even when conflicted — cutting a release is a human decision', () => {
    expect(classify(pr({ headRefName: 'release', authorLogin: 'app/github-actions', mergeable: 'CONFLICTING', checks: green() })).action)
      .toBe('OPERATOR')
  })
})

describe('staleGreenNote — ageing the evidence (#1842)', () => {
  const BASE_HEAD = '2026-10-12T08:00:00Z'
  const greenStarted = (name: string, startedAt: string | undefined): PrCheckContext =>
    ({ name, kind: 'CheckRun', sha: HEAD, state: 'PASS', startedAt })

  it('names a required green check whose run predates the base head, with both timestamps', () => {
    const p = pr({ checks: [greenStarted('ci-status', '2026-10-04T10:00:00Z')] })
    const note = staleGreenNote(p, MAIN_RULES, BASE_HEAD)
    expect(note).toContain('ci-status')
    expect(note).toContain('2026-10-04T10:00:00Z')
    expect(note).toContain(BASE_HEAD)
  })

  it('stays quiet for a check started after the base head — a freshly-reviewed PR says nothing', () => {
    const p = pr({ checks: [greenStarted('ci-status', '2026-10-12T09:00:00Z')] })
    expect(staleGreenNote(p, MAIN_RULES, BASE_HEAD)).toBeUndefined()
  })

  it('stays quiet when the check carries no startedAt — un-ageable is never "fresh"', () => {
    const p = pr({ checks: [greenStarted('ci-status', undefined)] })
    expect(staleGreenNote(p, MAIN_RULES, BASE_HEAD)).toBeUndefined()
  })

  it('stays quiet when the base head date could not be read', () => {
    const p = pr({ checks: [greenStarted('ci-status', '2026-10-04T10:00:00Z')] })
    expect(staleGreenNote(p, MAIN_RULES, undefined)).toBeUndefined()
  })

  it('stays quiet for a FAILING check — only greens are evidence anyone would trust', () => {
    const p = pr({ checks: [{ name: 'ci-status', kind: 'CheckRun', sha: HEAD, state: 'FAIL', startedAt: '2026-10-04T10:00:00Z' }] })
    expect(staleGreenNote(p, MAIN_RULES, BASE_HEAD)).toBeUndefined()
  })

  it('stays quiet for a stale green that is NOT a required context', () => {
    const p = pr({ checks: [greenStarted('e2e-linux', '2026-10-04T10:00:00Z')] })
    expect(staleGreenNote(p, MAIN_RULES, BASE_HEAD)).toBeUndefined()
  })

  it('stays quiet for a green on a stale SHA — the head-binding rule already discarded it', () => {
    const p = pr({ checks: [{ name: 'ci-status', kind: 'CheckRun', sha: OTHER_SHA, state: 'PASS', startedAt: '2026-10-04T10:00:00Z' }] })
    expect(staleGreenNote(p, MAIN_RULES, BASE_HEAD)).toBeUndefined()
  })

  it('stays quiet when the same-named context\'s CURRENT verdict is red — an older PASS beside a newer FAIL is not a green anyone trusts', () => {
    const p = pr({
      checks: [
        { name: VERIFY_JOB, kind: 'CheckRun', sha: HEAD, state: 'PASS', startedAt: '2026-10-04T10:00:00Z' },
        { name: VERIFY_JOB, kind: 'CheckRun', sha: HEAD, state: 'FAIL', startedAt: '2026-10-12T09:00:00Z' },
      ],
    })
    expect(staleGreenNote(p, MAIN_RULES, BASE_HEAD)).toBeUndefined()
  })

  it('buildBoard appends the note to the row reason without changing the action', () => {
    const staleGreen: PrCheckContext[] = [
      ...MAIN_RULES.requiredContexts.filter((n) => n !== VERIFY_JOB).map((name) => greenStarted(name, '2026-10-04T10:00:00Z')),
      greenStarted(VERIFY_JOB, '2026-10-12T09:00:00Z'),
    ]
    const view = buildBoard(facts(
      [pr({ authorLogin: OWNER, checks: staleGreen })],
      FLEET_OK,
      { main: BASE_HEAD },
    ))
    const row = view.rows[0]
    expect(row?.action).toBe('MERGE')
    expect(row?.reason).toContain('stale green')
    expect(row?.reason).toContain('ci-status')
    expect(row?.reason).not.toContain(`${VERIFY_JOB} (started`)
  })

  it('buildBoard leaves a fully fresh row untouched', () => {
    const fresh: PrCheckContext[] = [
      ...MAIN_RULES.requiredContexts.map((name) => greenStarted(name, '2026-10-12T09:00:00Z')),
    ]
    const view = buildBoard(facts([pr({ authorLogin: OWNER, checks: fresh })], FLEET_OK, { main: BASE_HEAD }))
    expect(view.rows[0]?.reason).not.toContain('stale green')
  })
})

describe('resolveMergeable — one query is not an answer (#1842)', () => {
  const noSleep = async () => {}

  it('returns a resolved GraphQL verdict immediately, without any REST read', async () => {
    const fetchMergeable = vi.fn(async () => 'CONFLICTING')
    await expect(resolveMergeable({ fetchMergeable, sleep: noSleep }, 1373, 'MERGEABLE')).resolves.toBe('MERGEABLE')
    expect(fetchMergeable).not.toHaveBeenCalled()
  })

  it('polls an UNKNOWN verdict until GitHub has computed the merge commit', async () => {
    const fetchMergeable = vi.fn()
      .mockResolvedValueOnce('UNKNOWN')
      .mockResolvedValueOnce('CONFLICTING')
    await expect(resolveMergeable({ fetchMergeable, sleep: noSleep }, 1373, 'UNKNOWN')).resolves.toBe('CONFLICTING')
    expect(fetchMergeable).toHaveBeenCalledTimes(2)
    expect(fetchMergeable).toHaveBeenCalledWith(1373)
  })

  it('a persistent UNKNOWN is returned as UNKNOWN after the attempt budget — never as mergeable', async () => {
    const fetchMergeable = vi.fn(async () => 'UNKNOWN')
    await expect(resolveMergeable({ fetchMergeable, sleep: noSleep }, 1373, 'UNKNOWN')).resolves.toBe('UNKNOWN')
    expect(fetchMergeable).toHaveBeenCalledTimes(4)
  })

  it('a failed read folds into UNKNOWN and is retried, not mistaken for a verdict', async () => {
    const fetchMergeable = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce('MERGEABLE')
    await expect(resolveMergeable({ fetchMergeable, sleep: noSleep }, 1373, 'UNKNOWN')).resolves.toBe('MERGEABLE')
    expect(fetchMergeable).toHaveBeenCalledTimes(2)
  })
})

describe('fetchBoardFactsWith — mergeable resolution and evidence ageing (#1842)', () => {
  const deps = (over: Partial<BoardFetchDeps> = {}): BoardFetchDeps => ({
    queryOpenPrs: vi.fn(async () => ({ data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } })),
    checkFleetHalt: vi.fn(async () => ({ halted: false })),
    fetchBranchRules: vi.fn(async () => LIVE_MAIN_RULES),
    fetchCodeOwners: vi.fn(async () => null),
    fetchMergeable: vi.fn(async () => 'MERGEABLE'),
    fetchBaseHeadDate: vi.fn(async () => undefined),
    sleep: async () => {},
    ...over,
  })
  const onePr = (node: GqlPrNodeFixture) => async () => ({ data: { repository: { pullRequests: { nodes: [node], pageInfo: { hasNextPage: false, endCursor: null } } } } })

  it('re-polls a GraphQL UNKNOWN mergeable and classifies off the resolved value', async () => {
    const node = gqlPr(7)
    node.mergeable = 'UNKNOWN'
    const fetchMergeable = vi.fn(async () => 'CONFLICTING')
    const result = await fetchBoardFactsWith(deps({ fetchMergeable, queryOpenPrs: onePr(node) }))
    expect(fetchMergeable).toHaveBeenCalledWith(7)
    expect(result.prs[0]?.mergeable).toBe('CONFLICTING')
    expect(buildBoard(result).rows[0]?.action).toBe('REBASE')
  })

  it('does not spend a REST read on a verdict GraphQL already resolved', async () => {
    const node = gqlPr(7)
    node.mergeable = 'MERGEABLE'
    const fetchMergeable = vi.fn(async () => 'CONFLICTING')
    await fetchBoardFactsWith(deps({ fetchMergeable, queryOpenPrs: onePr(node) }))
    expect(fetchMergeable).not.toHaveBeenCalled()
  })

  it('carries a CheckRun startedAt through to the PrCheckContext', async () => {
    const node = gqlPr(7, [
      { __typename: 'CheckRun', name: 'ci-status', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-10-04T10:00:00Z' },
    ])
    const result = await fetchBoardFactsWith(deps({ queryOpenPrs: onePr(node) }))
    expect(result.prs[0]?.checks.find((c) => c.name === 'ci-status')?.startedAt).toBe('2026-10-04T10:00:00Z')
  })

  it('reads the base head date once per base branch, not once per PR', async () => {
    const fetchBaseHeadDate = vi.fn(async () => '2026-10-12T08:00:00Z')
    const result = await fetchBoardFactsWith(deps({
      fetchBaseHeadDate,
      queryOpenPrs: async () => ({ data: { repository: { pullRequests: { nodes: [gqlPr(1), gqlPr(2)], pageInfo: { hasNextPage: false, endCursor: null } } } } }),
    }))
    expect(fetchBaseHeadDate).toHaveBeenCalledTimes(1)
    expect(fetchBaseHeadDate).toHaveBeenCalledWith('main')
    expect(result.baseHeads.main).toBe('2026-10-12T08:00:00Z')
  })
})
