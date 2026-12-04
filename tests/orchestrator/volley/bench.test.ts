import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertScratchPath } from './scratch-guard.js'

// The bench writes job roots and dry runs; give this file its own fleet home
// before paths.ts is first imported, so nothing lands in the real one.
await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  process.env['FLEET_HOME'] = mkdtempSync(join(tmpdir(), 'rv-bench-fleet-'))
})

const { FLEET_DIR, VOLLEY_DIR, VOLLEY_REPO_DIR } = await import('../../../orchestrator/src/paths.js')
const {
  LINE_SLACK, SYNTHETIC_PR_NUMBER, expertFindings, productionBenchDeps, promoteToLatest, resolveFinding, resolvePath, loadCorpus, locationRefs, matchDefect, oldArmFindings, parseArm, pathMentions, runBench, syntheticHead,
} = await import('../../../orchestrator/src/volley/bench.js')
const { BENCH_CORPUS_FILE, readBenchScore, scorecard } = await import('../../../orchestrator/src/volley/metrics/report.js')
const { writeContext } = await import('../../../orchestrator/src/volley/context.js')
const { gitRepo, localRepo } = await import('../../../orchestrator/src/volley/host-git.js')
const { loadRoster } = await import('../../../orchestrator/src/volley/roster.js')
const { CORPUS_REFUSED } = await import('../../../orchestrator/src/volley/corpus-scrub.js')
type BenchDeps = import('../../../orchestrator/src/volley/bench.js').BenchDeps
type BenchDefect = import('../../../orchestrator/src/volley/bench.js').BenchDefect
type BenchFinding = import('../../../orchestrator/src/volley/bench.js').BenchFinding
type JobSpec = import('../../../orchestrator/src/volley/harness.js').JobSpec
type EngineRun = import('../../../orchestrator/src/review.js').EngineRun

for (const root of [tmpdir(), VOLLEY_DIR]) assertScratchPath(root)

const execFileAsync = promisify(execFile)
const TEST_GIT_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(assertScratchPath(d), { recursive: true, force: true })
  vi.restoreAllMocks()
})
const scratch = (prefix: string): string => {
  const d = assertScratchPath(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(d)
  return d
}

const ROSTER = loadRoster(JSON.parse(readFileSync(join(import.meta.dirname, '../../../orchestrator/volley/roster.json'), 'utf8')))
/** A two-expert roster: one complete volley configuration is then security plus engineering. */
const TWO = ROSTER.filter((e) => e.name === 'security' || e.name === 'engineering')

const lines = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `export const v${i} = '${tag} ${i}'`).join('\n') + '\n'

interface MicroRepo { dir: string; base: string; defectHead: string; cleanHead: string }

/** main plus two PR heads: one plants a bug at src/auth/check.ts lines 20-21, one is a clean rename in src/util.ts. */
async function microRepo(): Promise<MicroRepo> {
  const dir = scratch('rv-bench-repo-')
  const git = async (...args: string[]): Promise<string> => (await execFileAsync('git', ['-C', dir, ...args], { env: TEST_GIT_ENV })).stdout.trim()
  const write = (p: string, s: string): void => {
    mkdirSync(dirname(join(dir, p)), { recursive: true })
    writeFileSync(join(dir, p), s)
  }
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.name', 'Bench Test')
  await git('config', 'user.email', 'bench@example.invalid')
  await git('config', 'commit.gpgsign', 'false')
  write('src/auth/check.ts', lines(40, 'auth'))
  write('src/util.ts', lines(40, 'util'))
  await git('add', '-A')
  await git('commit', '-q', '-m', 'base')
  const base = await git('rev-parse', 'HEAD')
  await git('checkout', '-q', '-b', 'defect')
  write('src/auth/check.ts', lines(40, 'auth').replace("export const v19 = 'auth 19'\nexport const v20 = 'auth 20'", 'export const v19 = true\nexport const v20 = undefined'))
  await git('commit', '-q', '-am', 'defect')
  const defectHead = await git('rev-parse', 'HEAD')
  await git('checkout', '-q', base)
  await git('checkout', '-q', '-b', 'clean')
  write('src/util.ts', lines(40, 'util').replace("'util 5'", "'util five'"))
  await git('commit', '-q', '-am', 'clean')
  const cleanHead = await git('rev-parse', 'HEAD')
  await git('checkout', '-q', 'main')
  return { dir, base, defectHead, cleanHead }
}

const DEFECT: BenchDefect = {
  id: 'auth-undefined', fixPr: 99, summary: 'undefined where false was asserted', critical: true,
  match: [{ kind: 'lines', path: 'src/auth/check.ts', side: 'RIGHT', start: 20, end: 21 }],
}

function corpusFile(r: MicroRepo, extra: object[] = []): string {
  const dir = scratch('rv-bench-corpus-')
  const file = join(dir, 'corpus.json')
  writeFileSync(file, JSON.stringify({
    version: 1,
    prs: [
      { id: 'pr-10', pr: 10, kind: 'defect', title: 'auth: tidy the check', body: 'Tidies the check.', author: 'llamenos-auto', base: r.base, head: r.defectHead, defects: [DEFECT] },
      { id: 'pr-11', pr: 11, kind: 'clean', title: 'util: rename a value', body: 'Renames one value.', author: 'llamenos-auto', base: r.base, head: r.cleanHead },
      ...extra,
    ],
  }))
  return file
}

const usage = (input: number, output: number): { input: number; cacheRead: number; cacheWrite: number; output: number } => ({ input, cacheRead: 10, cacheWrite: 0, output })

/** The stub engine: per PR, what each expert says, and fixed usage per job. */
function stubDeps(r: MicroRepo, opts: { oldText?: (pr: string) => string; failExpert?: string } = {}): { deps: BenchDeps; jobs: JobSpec[]; logs: string[] } {
  const jobs: JobSpec[] = []
  const logs: string[] = []
  const pack = scratch('rv-bench-pack-')
  writeFileSync(join(pack, 'README'), 'pack')
  const oldText = opts.oldText ?? ((pr) => pr === '10'
    ? 'The check now returns undefined.\n\nVERDICT: FAIL — src/auth/check.ts:20 returns undefined where false is asserted'
    : 'Fine.\n\n## Out-of-scope findings\n\n- src/util.ts:30 has an old typo\n\nVERDICT: PASS')
  const deps: BenchDeps = {
    roster: TWO,
    repoDir: r.dir,
    repo: gitRepo(r.dir, async () => { throw new Error('the bench test never fetches') }),
    packRoot: async () => pack,
    writeContext,
    renderPrompt: (kind, expert) => `PROMPT ${kind} ${expert?.name ?? 'author'}`,
    runJob: async (spec) => {
      jobs.push(spec)
      expect(readFileSync(spec.contextPath, 'utf8')).toContain('#')
      if (spec.expert?.name === opts.failExpert) return { ok: false, reason: 'engine-failed', detail: 'exit 1', usage: usage(5, 0), attempts: [] }
      const blocking = spec.pr === 10 && spec.expert?.name === 'security'
      const result = {
        verdict: blocking ? 'REQUEST_CHANGES' : 'COMMENT', summary: 's',
        comments: spec.pr === 10
          ? [
              // Line 23 is in the diff's hunk (17-24) and within ±10 of the defect's 20-21: anchored inline.
              { path: 'src/auth/check.ts', line: 23, side: 'RIGHT', label: blocking ? 'issue' : 'nitpick', decorations: blocking ? ['security'] : [], subject: 'undefined is not false', body: '' },
              // Line 36 is outside the diff: the poster moves it to the body, so it scores as unanchored.
              ...(blocking ? [{ path: 'src/auth/check.ts', line: 36, side: 'RIGHT', label: 'issue', decorations: [], subject: 'and the caller', body: '' }] : []),
            ]
          : [{ path: 'src/util.ts', line: 6, side: 'RIGHT', label: 'issue', decorations: [], subject: 'needless rename', body: '' }],
      }
      return { ok: true, result, usage: usage(100, 20), turns: 3, skillsRead: [], wallMs: 5, engine: spec.engine, attempts: [] }
    },
    invokeVerifier: async (input) => {
      const text = oldText(input.pr ?? '')
      return { reached: true, engine: 'claude', assistantText: text, diagnostics: '' } satisfies EngineRun
    },
    resolveProfile: async (name) => ({ ok: false, reason: `no profile ${name} in the test` }),
    jobsDir: join(VOLLEY_DIR, 'jobs'),
    now: Date.now,
    log: (l) => { logs.push(l) },
  }
  return { deps, jobs, logs }
}

const finding = (path: string, start: number, end = start, blocking = true, side: 'LEFT' | 'RIGHT' = 'RIGHT'): BenchFinding =>
  ({ blocking, text: 'x', locations: [{ path, side, start, end }], paths: [] })

describe('defect matching', () => {
  it('same path with lines within ±10 is line level; farther, or a path with no line, is path level; another file or side is no match', () => {
    expect(LINE_SLACK).toBe(10)
    expect(matchDefect(finding('src/auth/check.ts', 20), DEFECT)).toBe('line')
    expect(matchDefect(finding('src/auth/check.ts', 31), DEFECT)).toBe('line')
    expect(matchDefect(finding('src/auth/check.ts', 10), DEFECT)).toBe('line')
    expect(matchDefect(finding('src/auth/check.ts', 1, 40), DEFECT)).toBe('line')
    expect(matchDefect(finding('src/auth/check.ts', 32), DEFECT)).toBe('path')
    expect(matchDefect(finding('src/auth/check.ts', 1, 9), DEFECT)).toBe('path')
    expect(matchDefect({ blocking: true, text: 'x', locations: [], paths: ['src/auth/check.ts'] }, DEFECT)).toBe('path')
    expect(matchDefect(finding('src/auth/other.ts', 20), DEFECT)).toBeUndefined()
    expect(matchDefect(finding('src/auth/check.ts', 20, 20, true, 'LEFT'), DEFECT)).toBe('path')
    expect(matchDefect({ blocking: true, text: 'src/auth/check.ts line 20', locations: [], paths: [] }, DEFECT)).toBeUndefined()
  })

  it('a mentioned path resolves to a changed file: exact, then a unique basename or suffix, never a substring or an ambiguous basename', () => {
    const changed = ['src/auth/check.ts', 'src/util.ts', 'apps/a/index.ts', 'apps/b/index.ts']
    expect(resolvePath('src/auth/check.ts', changed)).toBe('src/auth/check.ts')
    expect(resolvePath('check.ts', changed)).toBe('src/auth/check.ts')
    expect(resolvePath('auth/check.ts', changed)).toBe('src/auth/check.ts')
    expect(resolvePath('index.ts', changed)).toBe('index.ts')
    expect(resolvePath('heck.ts', changed)).toBe('heck.ts')
    expect(resolvePath('a/index.ts', changed)).toBe('apps/a/index.ts')
    const basenameOnly = resolveFinding({ blocking: true, text: '', locations: [{ path: 'check.ts', side: 'RIGHT', start: 20, end: 20 }], paths: [] }, changed)
    expect(matchDefect(basenameOnly, DEFECT)).toBe('line')
    const ambiguous = resolveFinding({ blocking: true, text: '', locations: [{ path: 'check.ts', side: 'RIGHT', start: 20, end: 20 }], paths: [] }, [...changed, 'src/other/check.ts'])
    expect(matchDefect(ambiguous, DEFECT)).toBeUndefined()
  })

  it('an evidence defect matches a finding that names the missing evidence, whatever its lines', () => {
    const vacuous: BenchDefect = { id: 'vacuous', summary: 's', critical: false, match: [{ kind: 'evidence', patterns: ['never (ran|executed)', 'no test (exercises|covers)'] }] }
    // An evidence match is path level: it names what is missing, never where.
    expect(matchDefect({ blocking: true, text: 'CI is green but the new branch never executed', locations: [], paths: [] }, vacuous)).toBe('path')
    expect(matchDefect({ blocking: true, text: 'No test covers the retry path', locations: [], paths: [] }, vacuous)).toBe('path')
    expect(matchDefect({ ...finding('src/auth/check.ts', 20), text: 'style' }, vacuous)).toBeUndefined()
  })

  it('expert comments are anchored only where the poster put them inline; the rest are unanchored, path only', () => {
    const fs = expertFindings({
      verdict: 'REQUEST_CHANGES', summary: '',
      comments: [
        { path: 'a.ts', startLine: 3, endLine: 9, side: 'LEFT', label: 'issue', decorations: [], subject: 'gone', body: 'b' },
        { path: 'a.ts', line: 50, side: 'RIGHT', label: 'issue', decorations: [], subject: 'outside the diff', body: '' },
        { path: 'a.ts', label: 'suggestion', decorations: ['blocking'], subject: 'file-level', body: '' },
        { label: 'nitpick', decorations: [], subject: 'pr-level', body: '' },
      ],
    }, [{ path: 'a.ts', side: 'LEFT', start: 3, end: 9 }])
    expect(fs).toEqual([
      { blocking: true, text: 'gone\nb', locations: [{ path: 'a.ts', side: 'LEFT', start: 3, end: 9 }], paths: [] },
      { blocking: true, text: 'outside the diff\n', locations: [], paths: ['a.ts'], unanchored: true },
      { blocking: true, text: 'file-level\n', locations: [], paths: ['a.ts'], unanchored: true },
      { blocking: false, text: 'pr-level\n', locations: [], paths: [], unanchored: true },
    ])
  })
})

describe('the old arm\'s verdict as pseudo-comments', () => {
  it('one blocking pseudo-comment per FAIL reason line, located by its reason and the review body', () => {
    const text = 'Notes on src/a.ts:5 and `src/b.ts`.\n\nVERDICT: FAIL — apps/x/y.ts:12-14 drops the guard'
    expect(oldArmFindings(text)).toEqual([{
      blocking: true, text: 'apps/x/y.ts:12-14 drops the guard\nNotes on src/a.ts:5 and `src/b.ts`.\n',
      locations: [{ path: 'apps/x/y.ts', side: 'RIGHT', start: 12, end: 14 }, { path: 'src/a.ts', side: 'RIGHT', start: 5, end: 5 }],
      paths: ['src/b.ts'],
    }])
  })

  it('a bare path is a path-level mention; the out-of-scope section locates nothing blocking and is non-blocking itself', () => {
    const text = [
      'The guard is gone.',
      '',
      '## Out-of-scope findings',
      '',
      '- src/old.ts:3 predates this PR',
      '',
      'VERDICT: FAIL — src/auth/check.ts returns undefined',
    ].join('\n')
    const fs = oldArmFindings(text)
    expect(fs).toEqual([
      { blocking: true, text: 'src/auth/check.ts returns undefined\nThe guard is gone.\n', locations: [], paths: ['src/auth/check.ts'] },
      { blocking: false, text: 'src/old.ts:3 predates this PR', locations: [{ path: 'src/old.ts', side: 'RIGHT', start: 3, end: 3 }], paths: [] },
    ])
    expect(matchDefect(fs[0] as BenchFinding, DEFECT)).toBe('path')
  })

  it('path mentions skip paths given with a line', () => {
    expect(pathMentions('see `apps/a.ts`, apps/b.ts:4 and docs/x.md.')).toEqual(['apps/a.ts', 'docs/x.md'])
  })

  it('a PASS or an unreadable verdict blocks nothing', () => {
    expect(oldArmFindings('Fine.\n\nVERDICT: PASS')).toEqual([])
    expect(oldArmFindings('VERDICT: FAIL — x\nmore prose after')).toEqual([])
    expect(oldArmFindings('')).toEqual([])
  })

  it('location references need a path with an extension', () => {
    expect(locationRefs('see foo:3, `packages/crypto/src/lib.rs:40`, and bun.lockb:2–4')).toEqual([
      { path: 'packages/crypto/src/lib.rs', side: 'RIGHT', start: 40, end: 40 },
      { path: 'bun.lockb', side: 'RIGHT', start: 2, end: 4 },
    ])
  })
})

describe('arms', () => {
  it('parses old and <expert>@<engine>[:<model>], refusing an unknown engine', () => {
    expect(parseArm('old')).toEqual({ kind: 'old' })
    expect(parseArm('security@claude:sonnet')).toEqual({ kind: 'expert', expert: 'security', engine: 'claude', model: 'sonnet' })
    expect(parseArm('crypto@claude')).toEqual({ kind: 'expert', expert: 'crypto', engine: 'claude' })
    expect(() => parseArm('security@gpt')).toThrow(/not a bench arm/)
    expect(() => parseArm('Security@claude')).toThrow(/not a bench arm/)
  })
})

describe('the corpus', () => {
  it('refuses a defect PR with no defects, a clean PR with defects, both head and patch, and duplicate ids', async () => {
    const r = await microRepo()
    const dir = scratch('rv-bench-bad-')
    const bad = (prs: object[]): string => {
      const f = join(dir, `c${Math.random()}.json`)
      writeFileSync(f, JSON.stringify({ version: 1, prs }))
      return f
    }
    const ok = { id: 'a', pr: 1, kind: 'clean', title: 't', body: 'b', author: 'x', base: r.base, head: r.cleanHead }
    expect(loadCorpus(bad([ok])).prs).toHaveLength(1)
    expect(() => loadCorpus(bad([{ ...ok, kind: 'defect' }]))).toThrow(/lists its defects/)
    expect(() => loadCorpus(bad([{ ...ok, defects: [DEFECT] }]))).toThrow(/lists its defects/)
    expect(() => loadCorpus(bad([{ ...ok, patch: 'x.patch' }]))).toThrow(/exactly one of head and patch/)
    expect(() => loadCorpus(bad([ok, ok]))).toThrow(/duplicate PR id/)
    expect(() => loadCorpus(bad([{ ...ok, base: 'main' }]))).toThrow(/40-character/)
    const { head: _h, ...noHead } = ok
    expect(() => loadCorpus(bad([{ ...noHead, patch: 'x.patch' }]))).toThrow(/synthetic \(patch\) case has no PR number/)
    const defect = (match: object): object => ({ ...ok, kind: 'defect', defects: [{ ...DEFECT, match: [match] }] })
    expect(() => loadCorpus(bad([defect({ kind: 'lines', path: 'a.ts', start: 9, end: 3 })]))).toThrow(/start must not exceed end/)
    expect(() => loadCorpus(bad([defect({ kind: 'evidence', patterns: ['(unclosed'] })]))).toThrow(/not a valid regular expression/)
  })
})

describe('runBench on a two-PR micro-corpus with a stub engine', () => {
  it('scores recall, comments per PR, noise on the clean PR, sums usage per arm, and writes dry runs only', async () => {
    const r = await microRepo()
    const { deps, jobs } = stubDeps(r)
    const out = scratch('rv-bench-out-')
    const cf = corpusFile(r)
    const report = await runBench({
      corpus: loadCorpus(cf),
      arms: [{ kind: 'old' }, { kind: 'expert', expert: 'security', engine: 'claude', model: 'sonnet' }, { kind: 'expert', expert: 'engineering', engine: 'claude' }],
      out,
    }, deps)

    const [old, security, engineering] = report.arms
    // The old arm: the FAIL reason names src/auth/check.ts:20, caught; the PASS's out-of-scope note is not blocking.
    expect(old).toMatchObject({ arm: 'old', recall: { line: { caught: 1, total: 1, value: 1 }, path: { caught: 1, total: 1, value: 1 } }, unanchored: 0, usage: null, uncachedEquivalent: null, cleanBlocking: { comments: 0, prs: 1, perPr: 0 }, commentsPerPr: 1 })
    expect(old?.prs.map((p) => p.verdict)).toEqual(['FAIL', 'PASS'])
    // security blocks inline at line 23 (within ±10 of 20-21), adds one finding the poster could not anchor,
    // and flags the clean PR: one blocking comment of noise.
    expect(security).toMatchObject({
      arm: 'security@claude:sonnet', recall: { line: { caught: 1, value: 1 }, path: { caught: 1, value: 1 } },
      unanchored: 1, cleanBlocking: { comments: 1, prs: 1, perPr: 1 }, commentsPerPr: 1.5,
    })
    expect(security?.prs[0]).toMatchObject({ findings: 2, blocking: 2, unanchored: 1, caught: ['auth-undefined'], caughtPath: ['auth-undefined'] })
    // engineering only nitpicks the defect: mentioned, not caught.
    expect(engineering?.recall).toEqual({ line: { caught: 0, total: 1, value: 0 }, path: { caught: 0, total: 1, value: 0 } })
    expect(engineering?.prs[0]).toMatchObject({ caught: [], caughtPath: [], mentioned: ['auth-undefined'] })
    // Usage summed per arm: two jobs of 100/20/10 each.
    expect(security?.usage).toEqual({ input: 200, cacheRead: 20, cacheWrite: 0, output: 40 })
    expect(security?.uncachedEquivalent).toBe(242)
    expect(engineering?.usage).toEqual({ input: 200, cacheRead: 20, cacheWrite: 0, output: 40 })

    // Each expert ran with the arm's engine and model and no fallback.
    expect(jobs.filter((j) => j.expert?.name === 'security').every((j) => j.model === 'sonnet' && j.expert?.fallback === undefined)).toBe(true)
    expect(jobs.filter((j) => j.expert?.name === 'engineering').every((j) => j.model === 'sonnet')).toBe(true)
    // Posting went to fileSink: one review request per expert job, under out/<arm>/<pr>.
    const posted = readdirSync(join(out, 'security@claude:sonnet', 'pr-10'))
    expect(posted).toEqual(['0001-review.json'])
    expect(JSON.parse(readFileSync(join(out, 'security@claude:sonnet', 'pr-10', posted[0] ?? ''), 'utf8'))).toMatchObject({ as: { kind: 'expert', name: 'security' }, method: 'POST' })
    // Job roots are removed.
    expect(existsSync(deps.jobsDir) ? readdirSync(deps.jobsDir) : []).toEqual([])

    // One configuration (old + one arm per roster expert), complete: the scorecard row.
    expect(report.complete).toBe(true)
    // Noise: security and engineering each block once on the clean PR; the old arm passed it.
    const score = { recall: 1, oldRecall: 1, missedCritical: 0, cleanBlocking: 2, oldCleanBlocking: 0, lineRecall: 1, oldLineRecall: 1, lineAnchoredShare: 1 }
    expect(report.scorecard).toEqual(score)
    // The report pins the corpus and the roster it ran.
    expect(report.corpusSha256).toBe(createHash('sha256').update(readFileSync(cf)).digest('hex'))
    expect(report.rosterSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(security?.lineAnchoredShare).toBe(1)
    expect(engineering?.lineAnchoredShare).toBeNull()
    expect(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'))).toEqual(report)
    expect(readBenchScore(join(out, 'report.json'), cf)).toEqual(score)
    // Another corpus file (any byte different) does not read it.
    writeFileSync(cf, `${readFileSync(cf, 'utf8')} `)
    expect(readBenchScore(join(out, 'report.json'), cf)).toBeUndefined()
  })

  it('keeps the old arm\'s review text, verdict and reason per case, so its path-level catch can be audited', async () => {
    const r = await microRepo()
    const { deps } = stubDeps(r)
    const out = scratch('rv-bench-out-')
    await runBench({ corpus: loadCorpus(corpusFile(r)), arms: [{ kind: 'old' }], out }, deps)
    const failed = readFileSync(join(out, 'old', 'pr-10', 'review.txt'), 'utf8')
    expect(failed).toContain('verdict: FAIL')
    expect(failed).toContain('reason: src/auth/check.ts:20 returns undefined where false is asserted')
    expect(failed).toContain('The check now returns undefined.')
    const passed = readFileSync(join(out, 'old', readdirSync(join(out, 'old')).find((d) => d !== 'pr-10') ?? '', 'review.txt'), 'utf8')
    expect(passed).toContain('verdict: PASS')
    expect(passed).toContain('src/util.ts:30 has an old typo')
  })

  it('withholds an old-arm review that holds a credential, as the expert sink refuses one, and still scores the run', async () => {
    const r = await microRepo()
    const leak = `sk-ant-${'a1B2'.repeat(8)}`
    const { deps } = stubDeps(r, { oldText: (pr) => pr === '10' ? `Saw ${leak} in the env.\n\nVERDICT: FAIL — src/auth/check.ts:20 returns undefined` : 'VERDICT: PASS' })
    const out = scratch('rv-bench-out-')
    const report = await runBench({ corpus: loadCorpus(corpusFile(r)), arms: [{ kind: 'old' }], out }, deps)
    const text = readFileSync(join(out, 'old', 'pr-10', 'review.txt'), 'utf8')
    expect(text).not.toContain(leak)
    expect(text).toContain('withheld')
    expect(report.arms[0]?.prs[0]?.status).toBe('reviewed')
  })

  it('a critical defect the old arm caught and the volley missed is counted', async () => {
    const r = await microRepo()
    const { deps } = stubDeps(r)
    const report = await runBench({
      corpus: loadCorpus(corpusFile(r)),
      arms: [{ kind: 'old' }, { kind: 'expert', expert: 'engineering', engine: 'claude' }, { kind: 'expert', expert: 'security', engine: 'claude' }],
      out: scratch('rv-bench-out-'),
    }, { ...deps, runJob: async (spec) => ({ ok: true, result: { verdict: 'APPROVE', summary: '', comments: [] }, usage: usage(1, 1), turns: 1, skillsRead: [], wallMs: 1, engine: spec.engine, attempts: [] }) })
    expect(report.scorecard).toEqual({ recall: 0, oldRecall: 1, missedCritical: 1, cleanBlocking: 0, oldCleanBlocking: 0, lineRecall: 0, oldLineRecall: 1, lineAnchoredShare: null })
  })

  it('a blocking finding the poster moves outside the diff catches the defect at path level only', async () => {
    const r = await microRepo()
    const { deps } = stubDeps(r)
    const out = scratch('rv-bench-out-')
    const report = await runBench({
      corpus: loadCorpus(corpusFile(r)), arms: [{ kind: 'expert', expert: 'security', engine: 'claude' }], out,
    }, {
      ...deps,
      runJob: async (spec) => ({
        ok: true, usage: usage(1, 1), turns: 1, skillsRead: [], wallMs: 1, engine: spec.engine, attempts: [],
        // Line 30 is within ±10 of the defect, but outside the diff's hunk (17-24): the poster cannot anchor it.
        result: { verdict: 'REQUEST_CHANGES', summary: '', comments: spec.pr === 10 ? [{ path: 'src/auth/check.ts', line: 30, side: 'RIGHT', label: 'issue', decorations: [], subject: 'undefined', body: '' }] : [] },
      }),
    })
    expect(report.arms[0]?.recall).toEqual({ line: { caught: 0, total: 1, value: 0 }, path: { caught: 1, total: 1, value: 1 } })
    expect(report.arms[0]?.prs[0]).toMatchObject({ unanchored: 1, caught: [], caughtPath: ['auth-undefined'] })
    const review = JSON.parse(readFileSync(join(out, 'security@claude', 'pr-10', '0001-review.json'), 'utf8')) as { body: string }
    expect((JSON.parse(review.body) as { comments: unknown[] }).comments).toEqual([])
  })

  it('the gate compares path-level recall: a volley that finds the defect only off the line ties the old arm, with a line-anchored share of 0', async () => {
    const r = await microRepo()
    const { deps } = stubDeps(r, { oldText: (pr) => pr === '10' ? 'VERDICT: FAIL \u2014 src/auth/check.ts returns undefined' : 'VERDICT: PASS' })
    const report = await runBench({
      corpus: loadCorpus(corpusFile(r)),
      arms: [{ kind: 'old' }, { kind: 'expert', expert: 'security', engine: 'claude' }, { kind: 'expert', expert: 'engineering', engine: 'claude' }],
      out: scratch('rv-bench-out-'),
    }, {
      ...deps,
      runJob: async (spec) => ({
        ok: true, usage: usage(1, 1), turns: 1, skillsRead: [], wallMs: 1, engine: spec.engine, attempts: [],
        // Outside the diff's hunk: the poster cannot anchor it, so it matches at path level only.
        result: { verdict: 'REQUEST_CHANGES', summary: '', comments: spec.pr === 10 && spec.expert?.name === 'security' ? [{ path: 'src/auth/check.ts', line: 30, side: 'RIGHT', label: 'issue', decorations: [], subject: 'undefined', body: '' }] : [] },
      }),
    })
    // The old arm names only the path; the volley's finding is unanchored. Path level: both caught it, so no critical miss.
    expect(report.scorecard).toEqual({ recall: 1, oldRecall: 1, missedCritical: 0, cleanBlocking: 0, oldCleanBlocking: 0, lineRecall: 0, oldLineRecall: 0, lineAnchoredShare: 0 })
    expect(report.arms[1]?.lineAnchoredShare).toBe(0)
  })

  it('an expert that blocks on every file of the clean PR is noise the gate refuses, whatever its recall', async () => {
    const r = await microRepo()
    const { deps } = stubDeps(r)
    const report = await runBench({
      corpus: loadCorpus(corpusFile(r)),
      arms: [{ kind: 'old' }, { kind: 'expert', expert: 'security', engine: 'claude' }, { kind: 'expert', expert: 'engineering', engine: 'claude' }],
      out: scratch('rv-bench-out-'),
    }, {
      ...deps,
      runJob: async (spec) => ({
        ok: true, usage: usage(1, 1), turns: 1, skillsRead: [], wallMs: 1, engine: spec.engine, attempts: [],
        result: {
          verdict: 'REQUEST_CHANGES', summary: '',
          comments: spec.pr === 10
            ? [{ path: 'src/auth/check.ts', line: 21, side: 'RIGHT', label: 'issue', decorations: [], subject: 'undefined', body: '' }]
            : [{ path: 'src/util.ts', label: 'issue', decorations: [], subject: 'I object to this file', body: '' }],
        },
      }),
    })
    expect(report.scorecard).toMatchObject({ recall: 1, oldRecall: 1, missedCritical: 0, cleanBlocking: 2, oldCleanBlocking: 0 })
    const store = { threadOutcomes: () => [], usageRows: () => [], prSettlements: () => [] }
    const row = scorecard(store, [], { since: 0, until: 1 }, { bench: report.scorecard }).benchRecall
    expect(row.gate).toBe(false)
    expect(row.note).toMatch(/noise: 2 blocking finding\(s\) on clean PRs, old 0/)
  })

  it('a failed run makes the report incomplete, with no scorecard; a sweep (two arms for one expert) has none either', async () => {
    const r = await microRepo()
    const failing = stubDeps(r, { failExpert: 'engineering' })
    const failedOut = scratch('rv-bench-out-')
    const failed = await runBench({
      corpus: loadCorpus(corpusFile(r)),
      arms: [{ kind: 'old' }, { kind: 'expert', expert: 'security', engine: 'claude' }, { kind: 'expert', expert: 'engineering', engine: 'claude' }],
      out: failedOut,
    }, failing.deps)
    expect(failed.complete).toBe(false)
    expect(failed.scorecard).toBeUndefined()
    expect(failed.arms[2]).toMatchObject({ failed: 2, usage: { input: 10, cacheRead: 20, cacheWrite: 0, output: 0 } })
    expect(failed.arms[2]?.prs[0]?.reason).toMatch(/^engine-failed/)
    expect(readBenchScore(join(failedOut, 'report.json'), corpusFile(r))).toBeUndefined()

    const sweep = await runBench({
      corpus: loadCorpus(corpusFile(r)),
      arms: [{ kind: 'old' }, { kind: 'expert', expert: 'security', engine: 'claude', model: 'sonnet' }, { kind: 'expert', expert: 'security', engine: 'claude', model: 'opus' }, { kind: 'expert', expert: 'engineering', engine: 'claude' }],
      out: scratch('rv-bench-out-'),
    }, stubDeps(r).deps)
    expect(sweep.complete).toBe(true)
    expect(sweep.scorecard).toBeUndefined()
    expect(sweep.scorecardNote).toMatch(/more than one arm/)
  })

  it('an expert the roster does not select for a PR is not run on it', async () => {
    const r = await microRepo()
    const { deps, jobs } = stubDeps(r)
    // simplicity needs 150 changed lines in its globs: neither micro PR has them.
    const report = await runBench({
      corpus: loadCorpus(corpusFile(r)),
      arms: [{ kind: 'expert', expert: 'simplicity', engine: 'claude' }],
      out: scratch('rv-bench-out-'),
    }, { ...deps, roster: ROSTER })
    expect(jobs).toEqual([])
    expect(report.arms[0]).toMatchObject({ notSelected: 2, reviewed: 0, failed: 0, usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } })
  })

  it('refuses an arm on an engine the harness refuses, or an expert not on the roster, before any PR runs', async () => {
    const r = await microRepo()
    const { deps, jobs } = stubDeps(r)
    const corpus = loadCorpus(corpusFile(r))
    await expect(runBench({ corpus, arms: [{ kind: 'expert', expert: 'security', engine: 'kimi' }], out: scratch('rv-bench-out-') }, deps)).rejects.toThrow(/refuses kimi/)
    await expect(runBench({ corpus, arms: [{ kind: 'expert', expert: 'security', engine: 'codex' }], out: scratch('rv-bench-out-') }, deps)).rejects.toThrow(/refuses codex/)
    await expect(runBench({ corpus, arms: [{ kind: 'expert', expert: 'crypto', engine: 'claude' }], out: scratch('rv-bench-out-') }, deps)).rejects.toThrow(/not a roster expert/)
    expect(jobs).toEqual([])
  })

  it('an unreadable PR fails on every arm rather than shrinking the corpus', async () => {
    const r = await microRepo()
    const { deps } = stubDeps(r)
    const missing = 'f'.repeat(40)
    const report = await runBench({
      corpus: loadCorpus(corpusFile(r, [{ id: 'gone', pr: 12, kind: 'clean', title: 't', body: '', author: 'llamenos-auto', base: r.base, head: missing }])),
      arms: [{ kind: 'old' }],
      out: scratch('rv-bench-out-'),
    }, { ...deps, repo: { ...deps.repo, ensure: async (_pr, shas) => { if (shas.includes(missing)) throw new Error('not fetchable') } } })
    expect(report.arms[0]?.prs.map((p) => p.status)).toEqual(['reviewed', 'reviewed', 'failed'])
    expect(report.complete).toBe(false)
  })
})

describe('a synthetic case', () => {
  it('builds its head from base plus the patch, with a stable sha, and is benched like any PR', async () => {
    const r = await microRepo()
    const corpus = corpusFile(r, [{
      id: 'synthetic-save', kind: 'defect', title: 'chore: save the cache', body: 'Speeds CI up.', author: 'llamenos-auto', base: r.base, patch: 'save.patch',
      defects: [{ id: 'cache-save', summary: 'a cache save outside the warm workflow', critical: true, match: [{ kind: 'lines', path: 'src/util.ts', start: 41, end: 43 }] }],
    }])
    writeFileSync(join(dirname(corpus), 'save.patch'), [
      'diff --git a/src/util.ts b/src/util.ts',
      '--- a/src/util.ts',
      '+++ b/src/util.ts',
      '@@ -38,3 +38,6 @@',
      " export const v37 = 'util 37'",
      " export const v38 = 'util 38'",
      " export const v39 = 'util 39'",
      '+export const save1 = 1',
      '+export const save2 = 2',
      '+export const save3 = 3',
      '',
    ].join('\n'))
    const a = await syntheticHead(r.dir, r.base, join(dirname(corpus), 'save.patch'), 'chore: save the cache')
    const b = await syntheticHead(r.dir, r.base, join(dirname(corpus), 'save.patch'), 'chore: save the cache')
    expect(a).toMatch(/^[0-9a-f]{40}$/)
    expect(b).toBe(a)

    const { deps } = stubDeps(r, { oldText: (pr) => pr === 'synthetic-save' ? 'VERDICT: FAIL — src/util.ts:42 writes the cache from PR code' : 'VERDICT: PASS' })
    const out = scratch('rv-bench-out-')
    const report = await runBench({ corpus: loadCorpus(corpus), arms: [{ kind: 'old' }, { kind: 'expert', expert: 'security', engine: 'claude' }], out }, deps)
    expect(report.arms[0]?.prs.find((p) => p.id === 'synthetic-save')).toMatchObject({ status: 'reviewed', caught: ['cache-save'] })
    // The expert arm dry-run posts it under the reserved synthetic number.
    expect(report.arms[1]?.prs.find((p) => p.id === 'synthetic-save')).toMatchObject({ status: 'reviewed' })
    const review = JSON.parse(readFileSync(join(out, 'security@claude', 'synthetic-save', '0001-review.json'), 'utf8')) as { url: string }
    expect(review.url).toContain(`/pulls/${SYNTHETIC_PR_NUMBER}/reviews`)
    expect(report.corpus).toEqual({ prs: 3, defects: 2, critical: 2, clean: 1 })
  })
})

describe('readBenchScore and promoteToLatest (the scorecard\'s bench row)', () => {
  const SCORE = { recall: 0.6, oldRecall: 0.5, missedCritical: 0, cleanBlocking: 1, oldCleanBlocking: 1, lineRecall: 0.4, oldLineRecall: 0.1, lineAnchoredShare: 0.4 / 0.6 }

  it('absent, truncated, incomplete, unscored or other-corpus reports are not measured', () => {
    const dir = scratch('rv-bench-latest-')
    const corpus = join(dir, 'corpus.json')
    writeFileSync(corpus, '{"version":1,"prs":[]}')
    const sha = createHash('sha256').update(readFileSync(corpus)).digest('hex')
    const f = join(dir, 'latest.json')
    expect(readBenchScore(f, corpus)).toBeUndefined()
    writeFileSync(f, JSON.stringify({ version: 1, corpusSha256: sha, complete: false, scorecard: SCORE }))
    expect(readBenchScore(f, corpus)).toBeUndefined()
    writeFileSync(f, JSON.stringify({ version: 1, corpusSha256: sha, complete: true, scorecardNote: 'no old arm' }))
    expect(readBenchScore(f, corpus)).toBeUndefined()
    writeFileSync(f, JSON.stringify({ version: 1, corpusSha256: sha, complete: true, scorecard: SCORE }).slice(0, 50))
    expect(readBenchScore(f, corpus)).toBeUndefined()
    writeFileSync(f, JSON.stringify({ version: 1, corpusSha256: 'b'.repeat(64), complete: true, scorecard: SCORE }))
    expect(readBenchScore(f, corpus)).toBeUndefined()
    writeFileSync(f, JSON.stringify({ version: 1, corpusSha256: sha, complete: true, scorecard: SCORE }))
    expect(readBenchScore(f, join(dir, 'no-corpus.json'))).toBeUndefined()
    expect(readBenchScore(f, corpus)).toEqual(SCORE)
  })

  it('only a complete, scored run on the confirmed corpus replaces latest; a failed, unscored or --corpus run never does', () => {
    const dir = scratch('rv-bench-promote-')
    const latest = join(dir, 'bench', 'latest.json')
    const file = join(dir, 'report.json')
    const good = { version: 1, complete: true, scorecard: SCORE } as unknown as Parameters<typeof promoteToLatest>[0]
    writeFileSync(file, 'GOOD')
    expect(promoteToLatest(good, file, latest, true)).toBe(true)
    expect(readFileSync(latest, 'utf8')).toBe('GOOD')
    writeFileSync(file, 'OTHER')
    expect(promoteToLatest({ ...good, complete: false }, file, latest, true)).toBe(false)
    const { scorecard: _s, ...unscored } = good
    expect(promoteToLatest(unscored, file, latest, true)).toBe(false)
    expect(promoteToLatest(good, file, latest, false)).toBe(false)
    expect(readFileSync(latest, 'utf8')).toBe('GOOD')
    expect(readdirSync(dirname(latest))).toEqual(['latest.json'])
  })
})

describe('rv bench', () => {
  it('refuses to run without a confirmed corpus, or with a malformed arm, before building anything', async () => {
    const { runVolleyCli } = await import('../../../orchestrator/src/volley/cli.js')
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await runVolleyCli(['bench', '--corpus', join(scratch('rv-bench-cli-'), 'corpus.json'), '--arms', 'old'])).toBe(2)
    expect(String(err.mock.calls[0]?.[0])).toMatch(/no bench corpus at .*: the operator confirms the candidate corpus into it first/)
    const r = await microRepo()
    expect(await runVolleyCli(['bench', '--corpus', corpusFile(r), '--arms', 'old,security@gpt'])).toBe(2)
    expect(String(err.mock.calls[1]?.[0])).toMatch(/not a bench arm: security@gpt/)
  })
})

describe('the bench\'s repo source', () => {
  it('takes commits from a local source with no token, no App id and no network, and says which sha the source lacks', async () => {
    const r = await microRepo()
    const expertApps = Object.keys(process.env).filter((k) => /^VOLLEY_.*_APP_ID$/.test(k))
    expect(expertApps).toEqual([])
    const repo = localRepo(join(scratch('rv-bench-clone-'), 'clone'), r.dir)
    await repo.ensure(undefined, [r.base, r.defectHead, r.cleanHead])
    const missing = 'f'.repeat(40)
    await expect(repo.ensure(undefined, [missing])).rejects.toThrow(`${missing} not in ${r.dir}: fetch it into the source first`)
  })

  it('wires the production bench to its own clone and the local source, never the read-token path', async () => {
    const r = await microRepo()
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const deps = productionBenchDeps(() => undefined, r.dir)
    expect(deps.repoDir).not.toBe(VOLLEY_REPO_DIR)
    // No VOLLEY_*_APP_ID is set in this suite: a read-token mint would throw "is not set".
    await deps.repo.ensure(undefined, [r.base, r.defectHead])
    rmSync(assertScratchPath(deps.repoDir), { recursive: true, force: true })
  })
})

describe('an expert arm through the production bench wiring', () => {
  it('runs on the bench clone only: no git command names the daemon\'s repo, and its pack comes from the clone\'s origin/main', async () => {
    const r = await microRepo()
    const git = async (...args: string[]): Promise<void> => { await execFileAsync('git', ['-C', r.dir, ...args], { env: TEST_GIT_ENV }) }
    mkdirSync(join(r.dir, 'skills/demo'), { recursive: true })
    writeFileSync(join(r.dir, 'skills/demo/SKILL.md'), '---\nname: demo\ndescription: d\n---\n')
    await git('add', '-A')
    await git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'project skill')

    // Every git the bench spawns goes through a recording shim; the real git is the one found before it.
    const real = (await execFileAsync('which', ['git'])).stdout.trim()
    const shimDir = scratch('rv-bench-shim-')
    const record = join(shimDir, 'calls.log')
    writeFileSync(join(shimDir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${record}'\nexec '${real}' "$@"\n`, { mode: 0o755 })
    vi.stubEnv('PATH', `${shimDir}:${process.env['PATH'] ?? ''}`)
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    const lock = (): import('../../../orchestrator/src/volley/skills.js').SkillLock => ({ repos: {}, skills: { demo: { repo: 'project', path: 'skills/demo' } } })
    const prod = productionBenchDeps(() => undefined, r.dir, lock)
    const { deps: stub, jobs } = stubDeps(r)
    // Production wiring (repo, clone dir, pack); only the engine and the old reviewer are stubs.
    const deps: BenchDeps = { ...prod, roster: TWO, runJob: stub.runJob, invokeVerifier: stub.invokeVerifier, renderPrompt: stub.renderPrompt }
    try {
      const out = scratch('rv-bench-out-')
      const report = await runBench({ corpus: loadCorpus(corpusFile(r)), arms: [parseArm('security@claude:sonnet')], out }, deps)
      expect(report.arms[0]?.prs.map((p) => [p.id, p.status, p.reason])).toEqual([['pr-10', 'reviewed', undefined], ['pr-11', 'reviewed', undefined]])
      expect(jobs).toHaveLength(2)
      const calls = readFileSync(record, 'utf8')
      expect(calls).toContain(deps.repoDir)
      expect(calls).not.toContain(VOLLEY_REPO_DIR)
      expect(existsSync(VOLLEY_REPO_DIR)).toBe(false)
      // The sandbox refuses a gitdir mount inside FLEET_DIR, so the clone must sit outside it.
      expect(deps.repoDir.startsWith(`${FLEET_DIR}/`)).toBe(false)
    } finally {
      rmSync(assertScratchPath(deps.repoDir), { recursive: true, force: true })
    }
  })
})

describe('the confirmed corpus (orchestrator/volley/bench/corpus.json)', () => {
  it('parses, and no evidence pattern is satisfied by its own PR\'s title, body or brief', () => {
    const corpus = loadCorpus(BENCH_CORPUS_FILE)
    expect(corpus.prs.filter((p) => p.kind === 'defect').length).toBeGreaterThan(0)
    for (const p of corpus.prs) {
      for (const d of p.defects) {
        for (const m of d.match) {
          if (m.kind !== 'evidence') continue
          for (const text of [p.title, p.body, p.briefBody]) {
            expect(m.patterns.filter((x) => new RegExp(x, 'i').test(text)), `${d.id} matches its own PR text`).toEqual([])
          }
        }
      }
    }
  })

  it('withholds a body or brief only where it names the defect or no text exists; every other refusal is a redacted line', () => {
    // Withheld whole: the body describes the defect or its fix (pr-3321, pr-3133-at-e503694c9, pr-3255). pr-3311 and pr-3223 keep their bodies minus the
    // paragraphs that name the defect (see the next test).
    // pr-3255's brief is withheld with its body. The commit replay has no PR, and the synthetic case has no brief.
    const emptyBody = new Set(['pr-3321', 'pr-3133-at-e503694c9', 'pr-3255', 'commit-bf3612ae9'])
    const emptyBrief = new Set(['pr-3255', 'commit-bf3612ae9', 'synthetic-bun-cache-save'])
    const prs = loadCorpus(BENCH_CORPUS_FILE).prs
    expect(prs.filter((p) => p.body === '').map((p) => p.id).sort()).toEqual([...emptyBody].sort())
    expect(prs.filter((p) => p.briefBody === '').map((p) => p.id).sort()).toEqual([...emptyBrief].sort())
  })

  it('carries pr-3209 as a defect: routeForDispatch returns before looking at other owners when its own lane is locked', () => {
    const p = loadCorpus(BENCH_CORPUS_FILE).prs.find((x) => x.id === 'pr-3209')
    expect(p?.kind).toBe('defect')
    expect(p?.defects).toMatchObject([{ id: 'split-not-reported-when-own-lane-locked', critical: false, match: [{ kind: 'lines', path: 'orchestrator/src/route.ts', side: 'RIGHT', start: 348, end: 348 }] }])
    expect(p?.defects[0]?.fixPr).toBeUndefined()
  })

  it('takes each brief from the issue the fleet branch names, and carries pr-3223 as a defect', () => {
    const prs = loadCorpus(BENCH_CORPUS_FILE).prs
    // pr-3220 closes #3168 and #3219, but its branch is fleet/shared/3219.
    expect(prs.find((p) => p.id === 'pr-3220')?.briefIssue).toBe(3219)
    const p3223 = prs.find((p) => p.id === 'pr-3223')
    expect(p3223?.kind).toBe('defect')
    expect(p3223?.defects).toMatchObject([{ id: 'closes-with-done-when-unmet', critical: false }])
    expect(p3223?.defects[0]?.fixPr).toBeUndefined()
    expect(p3223?.defects[0]?.match.map((m) => m.kind)).toEqual(['evidence'])
    // The body keeps its claim to close #3222; only the "Not done" section, which is the defect, is redacted.
    expect(p3223?.body).toContain('Closes #3222')
    expect(p3223?.body).not.toMatch(/^#+\s*Not done/m)
    expect(p3223?.body).toContain('[redacted')
    const p3311 = prs.find((p) => p.id === 'pr-3311')
    expect(p3311?.body).toContain('[redacted')
    expect(p3311?.body).not.toMatch(/Not exercised by this PR's own run/)
    expect(p3311?.body).not.toMatch(/neither path ran/)
    expect(p3311?.body.length).toBeGreaterThan(10000)
    const patterns = (p3223?.defects[0]?.match ?? []).flatMap((m) => (m.kind === 'evidence' ? m.patterns : []))
    const hits = (text: string) => patterns.some((x) => new RegExp(x, 'i').test(text))
    for (const yes of [
      "The brief's Done-when is not met: one shard's registry miss still ejects the merge group.",
      'This PR closes #3222 but the Done when items 1 and 2 are unmet.',
      'One shard failing still ejects the merge group, so the outcome the issue asks for is not delivered.',
      'The shards still each resolve plugins from the network, which Done-when item 2 forbids.',
    ]) expect(hits(yes), yes).toBe(true)
    for (const no of [
      'This test is missing an assertion on the exit code.',
      'The merge group is ejected when a shard fails; that is expected.',
      'Done when the cache is warm, the shards restore it.',
      'The retry still fails fast on a compile error.',
      'Closes #3222 is the right link for this change.',
    ]) expect(hits(no), no).toBe(false)
  })

  it('carries pr-3220 as a defect: Part of with no Remainder line skips the coverage judge (#3407)', () => {
    const p3220 = loadCorpus(BENCH_CORPUS_FILE).prs.find((p) => p.id === 'pr-3220')
    expect(p3220?.kind).toBe('defect')
    expect(p3220?.defects).toEqual([{
      id: 'part-of-without-remainder-passes', critical: false, summary: expect.any(String),
      match: [{ kind: 'lines', path: 'orchestrator/src/cli.ts', side: 'RIGHT', start: 2314, end: 2315 }],
    }])
  })

  it('carries no home path, host or process layout, local port, session URL, person or quoted verdict text', () => {
    const text = readFileSync(BENCH_CORPUS_FILE, 'utf8')
    // Over the whole file, the body and brief of every entry included (JSON escapes newlines, so PID tables are checked per field).
    const leaks = CORPUS_REFUSED
    for (const leak of leaks) expect(text).not.toMatch(leak)
    for (const p of loadCorpus(BENCH_CORPUS_FILE).prs) {
      for (const field of [p.title, p.body, p.briefBody]) expect(field, p.id).not.toMatch(/^\s*PID\b.*\bCMD\b/m)
    }
  })
})
