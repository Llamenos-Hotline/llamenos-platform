import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  lastEarnedVerdict, cacheArtifactName, reviewSetTag, LAST_VERDICT_RUN_WINDOW,
  type LastVerdictDeps,
} from '../../orchestrator/src/review-cache.js'
import { REPO } from '../../orchestrator/src/gh.js'
import { CI_DIFF_FLAGS } from '../../orchestrator/src/ci.js'
import { claimDigest } from '../../orchestrator/src/review.js'
import { reviewBinding } from '../../orchestrator/src/review-cache.js'

/**
 * #1394: a push must never start a review. #2014: nor may it claim a verdict
 * for a different tree — a PASS earned on another tree is reported as exactly
 * that (`tree-changed`), a FAIL is carried (`carried`), and only a cache hit
 * for THIS tree is a `PASS:`.
 *
 * #3861: the gate CLI exits 0 on EVERY named outcome — the review check
 * always concludes success, and the gate is the review the publish job posts
 * (a carried FAIL re-requests changes; a no-verdict outcome comments and
 * re-runs). What these scenarios pin is therefore the OUTCOME and its text,
 * never a red exit: a push still never writes `outcome=run-engine`, and a
 * no-verdict outcome still never earns a `PASS:` name.
 *
 * Two layers, both driving real code:
 *
 *  1. `lastEarnedVerdict` over a fake Actions API — which run's record wins,
 *     and that every way the history can be unreadable is `unreadable`,
 *     never `none` (a green).
 *  2. The REAL `review-gate` CLI, as `fleet-review.yml` runs it, in a
 *     subprocess against a real git repo and a fake `gh` on PATH that logs
 *     every call. Each operator-named scenario is constructed and the gate's
 *     `outcome`, exit code and every `gh` call it made are asserted. The
 *     engine is only ever reached through `outcome=run-engine` (every
 *     engine step in fleet-review.yml is gated on it — pinned in
 *     guards.test.ts), so "the engine is not called on a push" is: no push
 *     scenario ever writes `outcome=run-engine`, and the one scenario that
 *     does is an explicit review request.
 */

const PR = '1394'
const BRANCH = 'fix/fleet-review-not-requested'
const CURRENT_RUN = 900
/** Where every `review_requested` review runs, and so records (#2815). */
const WORKFLOW_PATH = '.github/workflows/fleet-review-re-evaluate.yml'
/** The other writer: the operator's `workflow_dispatch` of fleet-review.yml. */
const DISPATCH_PATH = '.github/workflows/fleet-review.yml'
const HASH = 'ab'.repeat(32)
/** The live PR read every scenario shares (`common` below) — the title and
 *  body the gate keys the cache on alongside the tree (#2336). */
const CLAIM = { title: 'fix: shift math', body: '' }
const CLAIM_DIGEST = claimDigest(CLAIM)

interface FakeRun { id: number; head_sha: string; html_url: string; path?: string; created_at?: string }
interface FakeArtifact { id: number; name: string; expired: boolean }

/** A higher id is a later run: `created_at` is derived from it, one minute apart. */
const at = (id: number) => new Date(Date.UTC(2026, 0, 1) + id * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const run = (id: number, sha = `sha${id}`, path = WORKFLOW_PATH): FakeRun => ({ id, head_sha: sha, html_url: `https://github.com/${REPO}/actions/runs/${id}`, path, created_at: at(id) })
const record = (id: number, verdict: 'PASS' | 'FAIL', opts: { pr?: string; scope?: string; expired?: boolean } = {}): FakeArtifact => ({
  id, name: cacheArtifactName(opts.pr ?? PR, HASH, CLAIM_DIGEST, opts.scope, verdict), expired: opts.expired ?? false,
})

function fakeApi(
  runs: FakeRun[] | undefined, artifacts: Record<number, FakeArtifact[] | undefined>, failText?: string,
  dispatchRuns: FakeRun[] | 'unreadable' = [],
) {
  const calls: string[] = []
  const deps: LastVerdictDeps = {
    pr: PR, branch: BRANCH, currentRunId: String(CURRENT_RUN), log: () => {},
    async api<T>(path: string): Promise<T | undefined> {
      calls.push(path)
      const listing = (list: FakeRun[] | undefined) => (list === undefined ? undefined : ({ workflow_runs: list } as T))
      if (path.includes('/actions/workflows/fleet-review-re-evaluate.yml/')) return listing(runs)
      if (path.includes('/actions/workflows/fleet-review.yml/')) return listing(dispatchRuns === 'unreadable' ? undefined : dispatchRuns)
      if (path.includes('/actions/workflows/')) throw new Error(`listed an unexpected workflow: ${path}`)
      const m = /\/actions\/runs\/(\d+)\/artifacts/.exec(path)
      if (m) {
        const list = artifacts[Number(m[1])]
        return list === undefined ? undefined : ({ artifacts: list } as T)
      }
      return undefined
    },
    async failText() { return failText },
  }
  return { deps, calls }
}

describe('lastEarnedVerdict — the verdict a push carries forward', () => {
  it('finds the NEWEST run that recorded a verdict, skipping runs that recorded none', async () => {
    const { deps } = fakeApi([run(5), run(4), run(3)], { 5: [], 4: [record(41, 'PASS')], 3: [record(31, 'FAIL')] })
    const last = await lastEarnedVerdict(deps)
    expect(last.kind).toBe('found')
    if (last.kind !== 'found') throw new Error('unreachable')
    expect(last.earned.verdict).toBe('PASS')
    expect(last.earned.headSha).toBe('sha4')
    expect(last.earned.text).toContain('sha4')
    expect(last.earned.text).toContain(run(4).html_url)
  })

  it('a later FAIL outranks an earlier PASS — the last review said FAIL, so FAIL stands', async () => {
    const { deps } = fakeApi([run(5), run(4)], { 5: [record(51, 'FAIL')], 4: [record(41, 'PASS')] }, 'VERDICT: FAIL — unsafe unwrap')
    const last = await lastEarnedVerdict(deps)
    if (last.kind !== 'found') throw new Error(`expected found, got ${last.kind}`)
    expect(last.earned.verdict).toBe('FAIL')
    expect(last.earned.headSha).toBe('sha5')
    expect(last.earned.text).toMatch(/^VERDICT: FAIL \(carried\)/)
    expect(last.earned.text).toContain('VERDICT: FAIL — unsafe unwrap')
  })

  it('an EXPIRED FAIL is still a FAIL — its verdict is in the name — carried without its text', async () => {
    const { deps } = fakeApi([run(5)], { 5: [record(51, 'FAIL', { expired: true })] }, 'never read')
    const last = await lastEarnedVerdict(deps)
    if (last.kind !== 'found') throw new Error(`expected found, got ${last.kind}`)
    expect(last.earned.verdict).toBe('FAIL')
    expect(last.earned.text).not.toContain('never read')
    expect(last.earned.text).toContain('no longer readable')
  })

  // A record from before #2014 is named for a 24-hex diff hash, not a tree.
  // It is still a verdict this PR EARNED — a FAIL from then must still be
  // carried — even though no cache lookup can ever find it again.
  it('counts a record from the diff-keyed era too, so an old FAIL is still carried', async () => {
    const old = { id: 51, name: `fleet-review-fail-pr${PR}-${'cd'.repeat(12)}`, expired: false }
    const { deps } = fakeApi([run(5)], { 5: [old] }, 'VERDICT: FAIL — from before #2014')
    const last = await lastEarnedVerdict(deps)
    if (last.kind !== 'found') throw new Error(`expected found, got ${last.kind}`)
    expect(last.earned.verdict).toBe('FAIL')
  })

  it('counts a record under a review-set namespace (a crypto-content PR)', async () => {
    const scope = reviewSetTag(['crypto-security-reviewer'])
    const { deps } = fakeApi([run(5)], { 5: [record(51, 'PASS', { scope })] })
    expect((await lastEarnedVerdict(deps)).kind).toBe('found')
  })

  it('ignores another PR\'s records, this run, and runs from any other workflow', async () => {
    const foreign = { ...run(7), path: '.github/workflows/evil.yml' }
    const { deps, calls } = fakeApi([run(CURRENT_RUN), foreign, run(6)], {
      [CURRENT_RUN]: [record(1, 'PASS')], 7: [record(71, 'PASS')], 6: [record(61, 'PASS', { pr: '999' })],
    })
    const last = await lastEarnedVerdict(deps)
    expect(last).toEqual({ kind: 'none', runsSearched: 1 })
    expect(calls.some((c) => c.includes(`/runs/${CURRENT_RUN}/`))).toBe(false)
    expect(calls.some((c) => c.includes('/runs/7/'))).toBe(false)
  })

  // #2815: a review request reviews in fleet-review-re-evaluate.yml's runs,
  // an operator dispatch in fleet-review.yml's — one history, ordered by
  // when each run was CREATED, never by which list it came from.
  it('merges both writers newest-first: a later dispatch FAIL outranks an earlier review-request PASS', async () => {
    const { deps } = fakeApi([run(4)], { 4: [record(41, 'PASS')], 5: [record(51, 'FAIL')] }, 'VERDICT: FAIL — from a dispatch', [run(5, 'sha5', DISPATCH_PATH)])
    const last = await lastEarnedVerdict(deps)
    if (last.kind !== 'found') throw new Error(`expected found, got ${last.kind}`)
    expect(last.earned.verdict).toBe('FAIL')
    expect(last.earned.headSha).toBe('sha5')
  })

  it('merges both writers newest-first: a later review-request PASS outranks an earlier dispatch FAIL', async () => {
    const { deps } = fakeApi([run(6)], { 6: [record(61, 'PASS')], 5: [record(51, 'FAIL')] }, 'never read', [run(5, 'sha5', DISPATCH_PATH)])
    const last = await lastEarnedVerdict(deps)
    if (last.kind !== 'found') throw new Error(`expected found, got ${last.kind}`)
    expect(last.earned.verdict).toBe('PASS')
    expect(last.earned.headSha).toBe('sha6')
  })

  it('searches no deeper than the shallowest FULL page — an unread run of one writer may be the newer verdict', async () => {
    // The re-evaluate page is full (runs 1000..1099), so runs of the other
    // writer older than run 1000 are past the window and never searched.
    const page = Array.from({ length: LAST_VERDICT_RUN_WINDOW }, (_, i) => run(1099 - i))
    const empty = Object.fromEntries(page.map((r) => [r.id, [] as FakeArtifact[]]))
    const { deps, calls } = fakeApi(page, { ...empty, 5: [record(51, 'FAIL')] }, 'never read', [run(5, 'sha5', DISPATCH_PATH)])
    expect(await lastEarnedVerdict(deps)).toEqual({ kind: 'none', runsSearched: LAST_VERDICT_RUN_WINDOW })
    expect(calls.some((c) => c.includes('/runs/5/'))).toBe(false)
  })

  it('unreadable when a run has no creation time to order it by', async () => {
    const { deps } = fakeApi([{ ...run(5), created_at: undefined }], { 5: [record(51, 'PASS')] })
    expect((await lastEarnedVerdict(deps)).kind).toBe('unreadable')
  })

  it('unreadable when EITHER writer\'s run list fails — the dispatch list may hold the FAIL', async () => {
    const { deps } = fakeApi([run(4)], { 4: [record(41, 'PASS')] }, undefined, 'unreadable')
    expect((await lastEarnedVerdict(deps)).kind).toBe('unreadable')
  })

  it('none — a PR no review was ever earned on', async () => {
    const { deps, calls } = fakeApi([run(3), run(2)], { 3: [], 2: [] })
    expect(await lastEarnedVerdict(deps)).toEqual({ kind: 'none', runsSearched: 2 })
    expect(calls[0]).toContain(`branch=${encodeURIComponent(BRANCH)}`)
    expect(calls[0]).toContain(`per_page=${LAST_VERDICT_RUN_WINDOW}`)
    expect(calls[0]).toContain('status=completed')
  })

  // The fail-open this type exists to stop: a history that could not be
  // read must never be "nothing was earned", which a push concludes GREEN.
  it.each([
    ['the runs list fails', fakeApi(undefined, {})],
    ['a run\'s artifact list fails — it may hold the FAIL', fakeApi([run(5), run(4)], { 5: undefined, 4: [record(41, 'PASS')] })],
    ['one run recorded both a PASS and a FAIL', fakeApi([run(5)], { 5: [record(51, 'PASS'), record(52, 'FAIL')] })],
  ])('unreadable, never none — %s', async (_label, { deps }) => {
    expect((await lastEarnedVerdict(deps)).kind).toBe('unreadable')
  })

  it('unreadable for a PR that is not a number — never a regex over attacker text', async () => {
    const { deps } = fakeApi([run(5)], { 5: [record(51, 'PASS')] })
    expect((await lastEarnedVerdict({ ...deps, pr: '.*' })).kind).toBe('unreadable')
  })
})

// ---------------------------------------------------------------------------
// The real `review-gate` CLI, driven by injection.
// ---------------------------------------------------------------------------

/** A fake `gh`: answers from a route table, logs every argv, and fails for
 *  anything unrouted so an unexpected call cannot pass silently. */
const FAKE_GH = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n')
const routes = JSON.parse(readFileSync(process.env.FAKE_GH_ROUTES, 'utf8'))
const line = args.join(' ')
for (const r of routes) {
  if (!new RegExp(r.match).test(line)) continue
  if (r.download !== undefined) {
    const dir = args[args.indexOf('-D') + 1]
    const name = args[args.indexOf('-n') + 1]
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name + '.json'), JSON.stringify(r.download))
  }
  if (r.stdout !== undefined) process.stdout.write(typeof r.stdout === 'string' ? r.stdout : JSON.stringify(r.stdout))
  process.exit(r.status ?? 0)
}
process.stderr.write('fake gh: no route for ' + line + '\\n')
process.exit(1)
`

let root: string
let repo: string
let headDir: string
let binDir: string
let baseSha: string
let headSha: string

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'push-carries-verdict-'))
  repo = join(root, 'repo')
  mkdirSync(join(repo, 'apps', 'worker', 'services'), { recursive: true })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.invalid')
  git('config', 'user.name', 'test')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'apps', 'worker', 'services', 'shift.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '-q', '-m', 'base')
  baseSha = git('rev-parse', 'HEAD')
  // Tier 2 on purpose — executable backend code, no crypto content — so
  // the gate gets past `low-tier` and reaches the push/request decision.
  writeFileSync(join(repo, 'apps', 'worker', 'services', 'shift.ts'), 'export const a = 2\nexport const b = 3\n')
  git('commit', '-q', '-am', 'head')
  headSha = git('rev-parse', 'HEAD')
  headDir = join(root, 'head')
  mkdirSync(join(headDir, 'apps', 'worker', 'services'), { recursive: true })
  writeFileSync(join(headDir, 'apps', 'worker', 'services', 'shift.ts'), 'export const a = 2\nexport const b = 3\n')
  binDir = join(root, 'bin')
  mkdirSync(binDir)
  writeFileSync(join(binDir, 'gh'), FAKE_GH)
  chmodSync(join(binDir, 'gh'), 0o755)
})

afterAll(() => { rmSync(root, { recursive: true, force: true }) })

interface Route { match: string; status?: number; stdout?: unknown; download?: unknown }

/** Routes every scenario shares: the live PR read, and a cache MISS for
 *  this diff — so the gate has to decide on the push/request itself. */
const common: Route[] = [
  { match: `^api repos/${REPO}/pulls/${PR}$`, stdout: { labels: [], ...CLAIM } },
  { match: `^api repos/${REPO}/actions/artifacts\\?name=`, stdout: { artifacts: [] } },
  // The head's check runs (#2884): by default the review App recorded nothing.
  { match: `^api --paginate --slurp repos/${REPO}/commits/[0-9a-f]+/check-runs\\?per_page=100$`, stdout: [{ check_runs: [] }] },
]

/** The review-request writer's runs, and the dispatch writer's (none unless
 *  given) — the two histories `lastEarnedVerdict` merges (#2815). */
const runsRoute = (runs: FakeRun[] | 'fail', dispatch: FakeRun[] = []): Route[] => [
  runs === 'fail'
    ? { match: '/actions/workflows/fleet-review-re-evaluate\\.yml/runs', status: 1 }
    : { match: '/actions/workflows/fleet-review-re-evaluate\\.yml/runs', stdout: { workflow_runs: runs } },
  { match: '/actions/workflows/fleet-review\\.yml/runs', stdout: { workflow_runs: dispatch } },
]
const artifactsRoute = (id: number, list: FakeArtifact[]): Route =>
  ({ match: `/actions/runs/${id}/artifacts`, stdout: { artifacts: list } })

interface Scenario {
  action: 'synchronize' | 'review_requested'
  requestedReviewer?: string
  author?: string
  branch?: string
  /** The commits under judgement; the default pair otherwise. */
  head?: string
  base?: string
  /** Matched BEFORE the shared routes, so a scenario can override them. */
  routes: Route[]
}

interface GateRun { status: number | null; out: string; outputs: Record<string, string>; ghCalls: string[][] }

function reviewGate(s: Scenario): GateRun {
  const dir = mkdtempSync(join(root, 'run-'))
  const ghOutput = join(dir, 'github-output')
  const ghLog = join(dir, 'gh-log')
  writeFileSync(ghOutput, '')
  writeFileSync(ghLog, '')
  writeFileSync(join(dir, 'routes.json'), JSON.stringify([...s.routes, ...common]))
  const r = spawnSync('bun', [join(process.cwd(), 'orchestrator', 'src', 'cli.ts'), 'review-gate'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: `${binDir}${delimiter}${process.env['PATH'] ?? ''}`,
      HOME: process.env['HOME'] ?? '',
      FLEET_REPO_ROOT: repo,
      FLEET_DIR: join(dir, 'fleet'),
      FLEET_CI_BRANCH: s.branch ?? BRANCH,
      FLEET_CI_PR: PR,
      FLEET_CI_HEAD_DIR: headDir,
      FLEET_CI_HEAD_SHA: s.head ?? headSha,
      FLEET_CI_BASE_SHA: s.base ?? baseSha,
      FLEET_REVIEW_EVENT_NAME: 'pull_request',
      FLEET_REVIEW_EVENT_ACTION: s.action,
      FLEET_REVIEW_REQUESTED_REVIEWER: s.requestedReviewer ?? '',
      FLEET_REVIEW_REQUESTED_TEAM: '',
      FLEET_REVIEW_PR_AUTHOR: s.author ?? 'rhonda-rodododo',
      FLEET_REVIEW_CACHE_DIR: join(dir, 'cache'),
      GITHUB_OUTPUT: ghOutput,
      GITHUB_RUN_ID: String(CURRENT_RUN),
      FAKE_GH_LOG: ghLog,
      FAKE_GH_ROUTES: join(dir, 'routes.json'),
    },
  })
  const outputs = Object.fromEntries(
    readFileSync(ghOutput, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
  const ghCalls = existsSync(ghLog) ? readFileSync(ghLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []
  return { status: r.status, out: `${r.stdout}\n${r.stderr}`, outputs, ghCalls }
}

/** Every `gh` call a push made is a read: `api <GET path>` or `run download`. */
function onlyReads(calls: string[][]): void {
  for (const c of calls) {
    // `--paginate --slurp` only pages a GET — it never changes the method.
    const read = (c[0] === 'api' && c.length === 2) ||
      (c[0] === 'api' && c.length === 4 && c[1] === '--paginate' && c[2] === '--slurp') ||
      (c[0] === 'run' && c[1] === 'download')
    expect(read, `a push made a non-read gh call: ${c.join(' ')}`).toBe(true)
  }
}

describe('review-gate by injection — a push never starts a review, and never goes green on another tree\'s verdict', () => {
  it('a push with a review still requested of llamenos-auto, after a PASS on another tree: NO-VERDICT:tree-changed, no engine (#2014)', () => {
    // A synchronize payload never carries `requested_reviewer`; it is set
    // here anyway, the worst case, to show a push naming a trigger login is
    // still not a request.
    const g = reviewGate({
      action: 'synchronize', requestedReviewer: 'llamenos-auto',
      routes: [...runsRoute([run(8, 'earnedpass8')]), artifactsRoute(8, [record(81, 'PASS')])],
    })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('tree-changed')
    expect(g.outputs['earned_sha']).toBe('earnedpass8')
    expect(g.out).toContain('does not cover this head')
    expect(g.out).toContain('not a rejection of the code')
    onlyReads(g.ghCalls)
  })

  // #1564. This used to conclude `PASS:unreviewed` — a green `fleet/review`
  // on a PR nothing had ever reviewed. On #1549 that SUCCESS was what the
  // PR's statusCheckRollup resolved the required context to, while the
  // dispatched run that did read the diff REJECTED it, so the PR read CLEAN
  // carrying two HIGH findings. A push still never starts a review; it just
  // no longer publishes a pass for a verdict that does not exist. Since
  // #3861 the job is green but the outcome is NO-VERDICT:unreviewed, and the
  // publish job comments and asks for a review — never a pass review.
  it('a push with no review requested and none ever earned: NO-VERDICT:unreviewed, because nothing judged the diff', () => {
    const g = reviewGate({ action: 'synchronize', routes: [...runsRoute([run(8), run(7)]), artifactsRoute(8, []), artifactsRoute(7, [])] })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('unreviewed')
    expect(g.outputs['earned_sha']).toBe('')
    expect(g.out).toContain('NOTHING has judged this diff')
    // The red is an absence, not a finding: the check says so and says what
    // clears it, so nobody reads it as a rejection and edits the code.
    expect(g.out).toContain('not a rejection of the code')
    expect(g.out).toContain('request a review from')
    onlyReads(g.ghCalls)
  })

  // #2884. `review-and-merge` runs the review set on the operator's machine
  // and records its PASS as a check run authored by the review App — it cannot
  // write the artifact this carrier reads, so the carrier concluded `unreviewed`
  // and the required context (the worst of its carriers) stayed red under a
  // genuine PASS. The same head, with the App's PASS on it, must end green.
  const appCheckRun = (o: Record<string, unknown>) => ({
    id: 901, name: 'fleet/review/recorded', status: 'completed', conclusion: 'success',
    started_at: '2026-11-20T10:00:00Z', app: { slug: 'llamenos-fleet-review' },
    // What the PASS judged besides the commit: the general set and THIS description.
    external_id: reviewBinding(undefined, claimDigest(CLAIM)), ...o,
  })
  const headChecks = (checkRuns: unknown[]): Route =>
    ({ match: `^api --paginate --slurp repos/${REPO}/commits/[0-9a-f]+/check-runs\\?per_page=100$`, stdout: [{ check_runs: checkRuns }] })

  it('#2884: a head no review was earned on, carrying the review App\'s recorded PASS: GREEN, app-recorded, no engine', () => {
    const none = [...runsRoute([run(8), run(7)]), artifactsRoute(8, []), artifactsRoute(7, [])]
    // Without the App's check run this is #2871's carrier exactly.
    expect(reviewGate({ action: 'synchronize', routes: none }).outputs['outcome']).toBe('unreviewed')
    const g = reviewGate({ action: 'synchronize', routes: [headChecks([appCheckRun({})]), ...none] })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('app-recorded')
    expect(g.out).toContain('PASS recorded by the llamenos-fleet-review App')
    onlyReads(g.ghCalls)
  })

  it('#2884: only the review App\'s check run is believed, and its LATEST verdict decides', () => {
    const none = [...runsRoute([run(8), run(7)]), artifactsRoute(8, []), artifactsRoute(7, [])]
    const outcome = (checkRuns: unknown[]) =>
      reviewGate({ action: 'synchronize', routes: [headChecks(checkRuns), ...none] }).outputs['outcome']
    // A PASS from any other author — an Actions job, another app — is not the App's.
    expect(outcome([appCheckRun({ app: { slug: 'github-actions' } })])).toBe('unreviewed')
    expect(outcome([appCheckRun({ app: { slug: 'attacker-app' } })])).toBe('unreviewed')
    // A PASS bound to another review set, another description, or to nothing.
    expect(outcome([appCheckRun({ external_id: reviewBinding(undefined, claimDigest({ title: 'x', body: 'y' })) })])).toBe('unreviewed')
    expect(outcome([appCheckRun({ external_id: 'fleet-review:v1;set=set-0123456789ab;claim=00' })])).toBe('unreviewed')
    expect(outcome([appCheckRun({ external_id: '' })])).toBe('unreviewed')
    // A later failure by the App is not outvoted by its earlier pass.
    expect(outcome([
      appCheckRun({}),
      appCheckRun({ id: 902, conclusion: 'failure', started_at: '2026-11-20T11:00:00Z' }),
    ])).toBe('unreviewed')
  })

  it('#2884: a head check-run read that fails changes nothing — still unreviewed, never green', () => {
    const none = [...runsRoute([run(8), run(7)]), artifactsRoute(8, []), artifactsRoute(7, [])]
    const failing: Route = { match: `^api --paginate --slurp repos/${REPO}/commits/[0-9a-f]+/check-runs`, status: 1 }
    const g = reviewGate({ action: 'synchronize', routes: [failing, ...none] })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('unreviewed')
  })

  it('a changed diff after a FAIL: the FAIL stands, with its text and the head it was earned on, no engine', () => {
    const g = reviewGate({
      action: 'synchronize',
      routes: [
        ...runsRoute([run(9), run(8, 'earnedfail8')]), artifactsRoute(9, []), artifactsRoute(8, [record(81, 'FAIL')]),
        { match: '^run download 8 ', download: { verdict: 'FAIL', text: 'VERDICT: FAIL — shift window off by one' } },
      ],
    })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('carried')
    expect(g.outputs['earned_sha']).toBe('earnedfail8')
    expect(g.out).toContain('VERDICT: FAIL — shift window off by one')
    onlyReads(g.ghCalls)
  })

  it('a push whose history cannot be read fails closed — it never carries a FAIL into a green', () => {
    const g = reviewGate({ action: 'synchronize', routes: [...runsRoute('fail')] })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('carry-unreadable')
    onlyReads(g.ghCalls)
  })

  it('an explicit review request from llamenos-auto is the one path to the engine — and skips the history read', () => {
    const g = reviewGate({ action: 'review_requested', requestedReviewer: 'llamenos-auto', routes: [...runsRoute('fail')] })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('run-engine')
    expect(g.ghCalls.some((c) => c.join(' ').includes('/actions/workflows/'))).toBe(false)
  })

  describe('a PR authored by llamenos-auto (the release PR, fleet PRs)', () => {
    it('a push onto another tree is NO-VERDICT:tree-changed exactly as for any other author', () => {
      const g = reviewGate({
        action: 'synchronize', author: 'llamenos-auto',
        routes: [...runsRoute([run(8, 'earnedpass8')]), artifactsRoute(8, [record(81, 'PASS')])],
      })
      expect(g.status, g.out).toBe(0)
      expect(g.outputs['outcome']).toBe('tree-changed')
      // Whom to ask for another review is a login GitHub will accept (#1232).
      expect(g.out).toContain('`rhonda-rodododo`')
    })

    it('a review request from rhonda-rodododo reaches the engine', () => {
      const g = reviewGate({ action: 'review_requested', requestedReviewer: 'rhonda-rodododo', author: 'llamenos-auto', routes: [] })
      expect(g.status, g.out).toBe(0)
      expect(g.outputs['outcome']).toBe('run-engine')
    })

    it('a review request naming llamenos-auto is refused, naming rhonda-rodododo instead', () => {
      const g = reviewGate({ action: 'review_requested', requestedReviewer: 'llamenos-auto', author: 'llamenos-auto', routes: [] })
      expect(g.status, g.out).toBe(0)
      expect(g.outputs['outcome']).toBe('not-requested')
      expect(g.out).toContain('`rhonda-rodododo`')
    })
  })
})

// ---------------------------------------------------------------------------
// #2014 — a verdict covers the TREE it judged, and nothing else.
//
// #1975, exactly: rebased onto a newer `main`, its diff came through
// byte-for-byte while its tree changed, and the diff-keyed cache published
// the old tree's PASS as a green `fleet/review` four times. Every case below
// runs the real gate CLI against a real repo holding that shape.
// ---------------------------------------------------------------------------

describe('#2014: review-gate reuses a verdict only for the identical tree', () => {
  let base2: string
  let rebased: string
  let noopRebase: string
  let tree1: string
  let tree2: string
  const JUDGED_RUN = 77

  beforeAll(() => {
    // `main` moves on with an unrelated file; the PR is replayed onto it.
    git('checkout', '-q', '-b', 'main2', baseSha)
    writeFileSync(join(repo, 'apps', 'worker', 'services', 'other.ts'), 'export const z = 0\n')
    git('add', '.')
    git('commit', '-q', '-m', 'main moved')
    base2 = git('rev-parse', 'HEAD')
    writeFileSync(join(repo, 'apps', 'worker', 'services', 'shift.ts'), 'export const a = 2\nexport const b = 3\n')
    git('commit', '-q', '-am', 'head, rebased')
    rebased = git('rev-parse', 'HEAD')
    tree1 = git('rev-parse', `${headSha}^{tree}`)
    tree2 = git('rev-parse', `${rebased}^{tree}`)
    // A no-op rebase: a different commit carrying the IDENTICAL tree.
    noopRebase = git('commit-tree', tree1, '-p', baseSha, '-m', 'head, re-committed')
    git('checkout', '-q', 'main')
  })

  /** A PASS recorded by `fleet-review.yml` for `tree` — the artifact the
   *  real `artifactReviewCache.lookup` lists, and the run it checks. */
  const passRecordedFor = (tree: string): Route[] => [
    { match: `^api repos/${REPO}/actions/artifacts\\?name=${cacheArtifactName(PR, tree, CLAIM_DIGEST, undefined, 'PASS')}&`, stdout: { artifacts: [{ id: 701, expired: false, workflow_run: { id: JUDGED_RUN } }] } },
    { match: `^api repos/${REPO}/actions/runs/${JUDGED_RUN}$`, stdout: { path: WORKFLOW_PATH } },
  ]
  /** The same PASS in the run history a push reads (`lastEarnedVerdict`). */
  const earnedOn = (tree: string): Route[] => [
    ...runsRoute([run(JUDGED_RUN, headSha)]),
    artifactsRoute(JUDGED_RUN, [{ id: 701, name: cacheArtifactName(PR, tree, CLAIM_DIGEST, undefined, 'PASS'), expired: false }]),
  ]

  it('is the #1975 shape: identical diff text, different trees — so a diff-keyed cache WOULD hit', () => {
    const diff = (b: string, h: string) => git('diff', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `${b}...${h}`)
    expect(diff(base2, rebased)).toBe(diff(baseSha, headSha))
    expect(tree2).not.toBe(tree1)
    expect(git('rev-parse', `${noopRebase}^{tree}`)).toBe(tree1)
    expect(noopRebase).not.toBe(headSha)
  })

  it('a push onto a CHANGED tree after a PASS: NO-VERDICT:tree-changed, naming both, no engine', () => {
    const g = reviewGate({
      action: 'synchronize', head: rebased, base: base2,
      routes: [...passRecordedFor(tree1), ...earnedOn(tree1)],
    })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('tree-changed')
    expect(g.outputs['earned_sha']).toBe(headSha)
    expect(g.out).toContain(tree2)
    // It looked the cache up under the NEW tree, never the judged one.
    const lookups = g.ghCalls.map((c) => c.join(' ')).filter((c) => c.includes('/actions/artifacts?name='))
    expect(lookups.length).toBeGreaterThan(0)
    for (const l of lookups) {
      expect(l).toContain(`tree-${tree2}`)
      expect(l).not.toContain(tree1)
    }
    onlyReads(g.ghCalls)
  })

  // The #1975 reproduction itself: a PASS recorded under the pre-#2014 name
  // for THIS diff — `fleet-review-pass-pr<N>-<sha256(diff)[0:24]>`, the
  // name the four green runs on #1975 found. The diff-keyed gate hits it and
  // concludes `cache-hit` green; the tree-keyed one never asks for it.
  it('a pre-#2014 diff-keyed PASS for the same diff is never found — no record from that era can hit', () => {
    const rebasedDiff = git('diff', ...CI_DIFF_FLAGS, `${base2}...${rebased}`) + '\n'
    const oldName = `fleet-review-pass-pr${PR}-${createHash('sha256').update(rebasedDiff).digest('hex').slice(0, 24)}`
    const g = reviewGate({
      action: 'synchronize', head: rebased, base: base2,
      routes: [
        { match: `name=${oldName}`, stdout: { artifacts: [{ id: 702, expired: false, workflow_run: { id: JUDGED_RUN } }] } },
        ...passRecordedFor(tree1), ...earnedOn(tree1),
      ],
    })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('tree-changed')
    expect(g.ghCalls.some((c) => c.join(' ').includes(oldName))).toBe(false)
  })

  it('a review request on the CHANGED tree re-judges it — run-engine, not the old PASS', () => {
    const g = reviewGate({
      action: 'review_requested', requestedReviewer: 'llamenos-auto', head: rebased, base: base2,
      routes: passRecordedFor(tree1),
    })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('run-engine')
  })

  it('a push onto the IDENTICAL tree (a no-op rebase) reuses the PASS — cache-hit, no engine, no history read', () => {
    const g = reviewGate({ action: 'synchronize', head: noopRebase, routes: passRecordedFor(tree1) })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('cache-hit')
    expect(g.out).toContain(tree1)
    expect(g.ghCalls.some((c) => c.join(' ').includes('/actions/workflows/'))).toBe(false)
    onlyReads(g.ghCalls)
  })

  it('a review request on the IDENTICAL tree also reuses it — re-requesting never re-spends a review', () => {
    const g = reviewGate({ action: 'review_requested', requestedReviewer: 'llamenos-auto', head: noopRebase, routes: passRecordedFor(tree1) })
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('cache-hit')
  })
})

// ---------------------------------------------------------------------------
// #2336 — through the real CLI, the real `artifactReviewCache` and its real
// artifact names. #2332 was FAILed for a body claiming 36 keys where its diff
// delivered 35, had ONLY its body corrected, and the re-request replayed the
// cached FAIL in 23 seconds with no new verdict: the gate's cache was keyed on
// the tree, and the tree had (correctly) not changed. #1895 is the same
// deadlock reported from #1182; these three checks are its "check that proves
// it" — a description-only fix must be re-reviewed, never replayed.
// ---------------------------------------------------------------------------

describe('#2336: review-gate reuses a verdict only for the identical tree AND description', () => {
  const JUDGED_RUN = 88
  const MISDESCRIBED = { title: 'feat(i18n): land 36 strings', body: 'Adds 36 keys, including `voice.overLimitMessage`.' }
  const CORRECTED = { title: 'feat(i18n): land 35 strings', body: 'Adds 35 keys. `voice.overLimitMessage` was dropped.' }
  const REASON = 'VERDICT: FAIL — the PR claims 36 keys but delivers 35'
  let tree: string
  beforeAll(() => { tree = git('rev-parse', `${headSha}^{tree}`) })

  const describedAs = (claim: { title: string; body: string }): Route =>
    ({ match: `^api repos/${REPO}/pulls/${PR}$`, stdout: { labels: [], ...claim } })
  /** A substantive FAIL `fleet-review.yml` recorded under `name`. */
  const failRecordedAs = (name: string): Route[] => [
    { match: `^api repos/${REPO}/actions/artifacts\\?name=${name}&`, stdout: { artifacts: [{ id: 801, expired: false, workflow_run: { id: JUDGED_RUN } }] } },
    { match: `^api repos/${REPO}/actions/runs/${JUDGED_RUN}$`, stdout: { path: WORKFLOW_PATH } },
    { match: `^run download ${JUDGED_RUN} `, download: { verdict: 'FAIL', text: REASON } },
  ]
  const failedFor = (claim: { title: string; body: string }) =>
    failRecordedAs(cacheArtifactName(PR, tree, claimDigest(claim), undefined, 'FAIL'))
  const lookups = (g: GateRun) => g.ghCalls.map((c) => c.join(' ')).filter((c) => c.includes('/actions/artifacts?name='))
  const request = (routes: Route[]) => reviewGate({ action: 'review_requested', requestedReviewer: 'llamenos-auto', routes })

  it('re-requesting with nothing changed replays the cached FAIL — the cache still serves (check 3)', () => {
    const g = request([describedAs(MISDESCRIBED), ...failedFor(MISDESCRIBED)])
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome']).toBe('cache-hit')
    expect(g.out).toContain('delivers 35')
    // The replay names BOTH ways out, so a description finding is never read
    // as "push something to the tree".
    expect(g.out).toContain('correct the description')
  })

  it('re-requesting after ONLY the body was corrected reaches the engine — a new verdict, not a replay (check 2)', () => {
    const g = request([describedAs(CORRECTED), ...failedFor(MISDESCRIBED)])
    expect(g.status, g.out).toBe(0)
    expect(g.outputs['outcome'], 'a body-only fix replayed the cached FAIL — the #2332 deadlock').toBe('run-engine')
    // Looked up under the SAME tree and the CORRECTED claim, never the one the FAIL judged.
    const seen = lookups(g)
    expect(seen.length).toBeGreaterThan(0)
    for (const l of seen) {
      expect(l).toContain(`tree-${tree}-claim-${claimDigest(CORRECTED).slice(0, 32)}`)
      expect(l).not.toContain(claimDigest(MISDESCRIBED).slice(0, 32))
    }
  })

  // The literal #2332 state: a FAIL recorded under the tree-only name from
  // before #2336. The tree-keyed gate found it for any description; this one
  // never asks for it.
  it('a tree-only FAIL from before #2336 is never found, whatever the description now says', () => {
    const oldName = `fleet-review-fail-pr${PR}-tree-${tree}`
    const g = request([describedAs(CORRECTED), ...failRecordedAs(oldName)])
    expect(g.outputs['outcome']).toBe('run-engine')
    expect(lookups(g).some((l) => new RegExp(`name=${oldName}&`).test(l))).toBe(false)
  })
})
