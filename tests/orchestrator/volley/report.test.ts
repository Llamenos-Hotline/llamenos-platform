import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BaselinePr } from '../../../orchestrator/src/volley/metrics/baseline.js'
import {
  THRESHOLDS, escapedDefects, readConfirmedEscapes, findEscapedDefects, median, percentile, renderScorecard, runEscapedCli, runReportCli, scorecard,
  type MergedPr, type MetricsPaths, type ScorecardInputs,
} from '../../../orchestrator/src/volley/metrics/report.js'
import { skillName, type Usage } from '../../../orchestrator/src/volley/metrics/usage.js'
import { openStore, type Store, type ThreadOutcome } from '../../../orchestrator/src/volley/store.js'

const H0 = '0'.repeat(40)
const BASE = 'b'.repeat(40)
const WINDOW = { since: 1000, until: 2000 }
const u = (input: number, output = 0, cacheRead = 0, cacheWrite = 0): Usage => ({ input, cacheRead, cacheWrite, output })
const tmp = (): string => mkdtempSync(join(tmpdir(), 'volley-report-'))
const open = (): Store => openStore(join(tmp(), 'volley.db'))

interface Seed {
  pr: number
  /** When it closed. */
  at?: number
  rounds?: number
  approved?: boolean
  /** Default true: closed unmerged PRs are the exception. */
  merged?: boolean
  escalated?: boolean
  review?: Usage
  author?: Usage
  engine?: string
  skills?: string[]
  expert?: string
  outcomes?: ThreadOutcome[]
  blocks?: { finding: string; clearedBy?: 'expert' | 'operator' }[]
}

let jobN = 0
/** One PR's whole life in the store, ended by `dropPr` as the daemon does on close. */
function seed(s: Store, o: Seed): void {
  const { pr, at = 1500, expert = 'security' } = o
  const j = `job-${++jobN}`
  s.putSnapshot({ pr, closed: true, merged: o.merged ?? true } as never)
  s.select(pr, expert, 'globs')
  for (let i = 0; i < (o.rounds ?? 1); i++) s.bumpRound(pr, expert)
  s.recordJob({ id: j, pr, expert, kind: 'review', head: H0, startedAt: at - 10 })
  s.recordUsage(j, o.review ?? u(1000), { kind: 'review', expert, engine: o.engine ?? 'claude', ...(o.skills === undefined ? {} : { skills: o.skills.join(',') }) })
  if (o.author !== undefined) {
    const a = `job-${++jobN}`
    s.recordJob({ id: a, pr, kind: 'author_respond', head: H0, startedAt: at - 5 })
    s.recordUsage(a, o.author, { kind: 'author', expert, engine: o.engine ?? 'claude' })
  }
  if (o.approved ?? true) s.recordVerdict(pr, { expert, state: 'APPROVED', sha: H0, base: BASE, patchIds: {} }, j, at - 1)
  if (o.escalated === true) s.setEscalated(pr, expert, true)
  ;(o.outcomes ?? []).forEach((outcome, i) => s.recordThreadOutcome(pr, `T${pr}-${i}`, outcome, { expert, blocking: true }, at - 2))
  for (const b of o.blocks ?? []) {
    s.addPrBlock(pr, { expert, finding: b.finding, subject: 'x' }, j, at - 3)
    if (b.clearedBy !== undefined) s.clearPrBlock(pr, expert, b.finding, b.clearedBy)
  }
  s.dropPr(pr, at)
}

const old = (pr: number, over: Partial<BaselinePr> = {}): BaselinePr => ({
  pr, reviewRuns: 1, reviewUsage: u(200_000, 20_000), fixRedispatches: 1, fixUsage: u(70_000, 10_000), preprUsage: u(0),
  actionsRuns: 3, failVerdicts: 1, claudeFallbacks: 0, ...over,
})
const BASELINE = [old(101), old(102), old(103)]

/** Ten settled PRs that clear every gate and every stretch except precision's and the bench's. */
function goodWorld(): Store {
  const s = open()
  const rounds = [1, 1, 1, 1, 1, 1, 1, 2, 2, 3]
  rounds.forEach((r, i) => seed(s, {
    pr: i + 1, rounds: r, review: u(30_000), author: u(10_000), skills: i < 5 ? ['tdd'] : [],
    outcomes: [i === 9 ? 'operator-fp' : i === 8 ? 'downgraded' : 'fixed'],
  }))
  return s
}
const DAY = 86_400_000
/** Report time long after the seeded closes (t = 1500), and a baseline harvested before them. */
const MATURE = { now: 1500 + 15 * DAY, baselineUntil: 1000 }
const BENCH_OK = { recall: 0.8, oldRecall: 0.7, missedCritical: 0, cleanBlocking: 2, oldCleanBlocking: 3, lineRecall: 0.5, oldLineRecall: 0.1, lineAnchoredShare: 0.625 }
const goodInputs = (): ScorecardInputs => ({
  ...MATURE,
  actionsRuns: new Map(Array.from({ length: 10 }, (_, i) => [i + 1, 1] as const)),
  escaped: [{ pr: 101, fixPr: 300 }],
  bench: BENCH_OK,
  skillIndex: { security: ['tdd', 'semgrep'] },
})

afterEach(() => vi.restoreAllMocks())

describe('scorecard', () => {
  it('passes every gate row on a good synthetic world, with thresholds from the plan', () => {
    expect(THRESHOLDS.precision).toEqual({ gate: 0.70, stretch: 0.85 })
    expect(THRESHOLDS.operatorFp).toEqual({ gate: 0.10, stretch: 0.05 })
    expect(THRESHOLDS.rounds).toEqual({ gate: { median: 2, p90: 3 }, stretch: { median: 1, p90: 2 } })
    expect(THRESHOLDS.escalation).toEqual({ gate: 0.10, stretch: 0.05 })
    expect(THRESHOLDS.tokens).toEqual({ gate: 1, stretch: 0.70 })

    const s = scorecard(goodWorld(), BASELINE, WINDOW, goodInputs())
    expect(s.prs).toBe(10)
    expect(s.settledPrs).toBe(10)
    expect(s.precision).toMatchObject({ value: 0.9, n: 10, gate: true, stretch: true })
    expect(s.operatorFp).toMatchObject({ value: 0.1, gate: true, stretch: false }) // exactly at the gate
    expect(s.rounds).toMatchObject({ value: 1, p90: 2, gate: true, stretch: true })
    expect(s.escalation).toMatchObject({ value: 0, gate: true, stretch: true })
    expect(s.tokens).toMatchObject({ value: 40_000, old: 300_000, gate: true, stretch: true })
    expect(s.claudeTokens).toMatchObject({ value: 40_000, old: 80_000, gate: true, stretch: true })
    expect(s.actionsRuns).toMatchObject({ value: 1, old: 3, gate: true, stretch: true })
    expect(s.escapedDefects).toMatchObject({ value: 0, gate: true })
    expect(s.benchRecall).toMatchObject({ value: 0.8, old: 0.7, gate: true, stretch: false })
    expect(s.gate).toBe(true)
  })

  it('a missing gate input does not pass: no bench, no run counts, no escaped list', () => {
    const s = scorecard(goodWorld(), BASELINE, WINDOW)
    expect(s.benchRecall.gate).toBe(false)
    expect(s.actionsRuns.gate).toBe(false)
    expect(s.escapedDefects.gate).toBe(false)
    expect(s.gate).toBe(false)
    expect(s.benchRecall.note).toMatch(/not measured/)
  })

  it('an empty window passes nothing', () => {
    const s = scorecard(goodWorld(), BASELINE, { since: 5000, until: 6000 }, goodInputs())
    expect([s.precision, s.operatorFp, s.rounds, s.escalation, s.tokens].map((r) => r.gate)).toEqual([false, false, false, false, false])
  })

  it('precision counts fixed + downgraded over blocking comments with an end state; accepted disputes and escalations do not credit', () => {
    const s = open()
    seed(s, { pr: 1, outcomes: ['fixed', 'downgraded', 'accepted-dispute', 'deferred', 'escalated', 'open'] })
    const sc = scorecard(s, BASELINE, WINDOW)
    expect(sc.precision).toMatchObject({ value: 2 / 6, n: 6, gate: false })
    expect(sc.openBlocking).toBe(1)
  })

  it('an open, uncleared blocker stays in the denominator and lowers precision (threads and PR-level blocks alike)', () => {
    const s = open()
    seed(s, { pr: 1, outcomes: ['fixed', 'fixed'], blocks: [{ finding: 'a', clearedBy: 'expert' }] })
    expect(scorecard(s, BASELINE, WINDOW).precision.value).toBe(1)
    const t = open()
    seed(t, { pr: 1, outcomes: ['fixed', 'fixed', 'open'], blocks: [{ finding: 'a', clearedBy: 'expert' }, { finding: 'b' }] })
    expect(scorecard(t, BASELINE, WINDOW).precision).toMatchObject({ value: 3 / 5, n: 5 })
    expect(scorecard(t, BASELINE, WINDOW).operatorFp.n).toBe(5)
  })

  it('non-blocking comments are not in the precision denominator', () => {
    const s = open()
    seed(s, { pr: 1, outcomes: ['fixed'] })
    s.recordThreadOutcome(1, 'nit', 'operator-fp', { expert: 'security', blocking: false }, 1500)
    expect(scorecard(s, BASELINE, WINDOW).operatorFp.value).toBe(0)
  })

  it('operator false positives past the gate fail it', () => {
    const s = open()
    seed(s, { pr: 1, outcomes: ['fixed', 'fixed', 'fixed', 'fixed', 'fixed', 'fixed', 'fixed', 'fixed', 'operator-fp', 'operator-fp'] })
    expect(scorecard(s, BASELINE, WINDOW).operatorFp).toMatchObject({ value: 0.2, gate: false })
  })

  it('rounds: the p90 gates as well as the median', () => {
    const s = open()
    ;[1, 1, 1, 1, 4].forEach((r, i) => seed(s, { pr: i + 1, rounds: r }))
    expect(scorecard(s, BASELINE, WINDOW).rounds).toMatchObject({ value: 1, p90: 4, gate: false })
  })

  it('escalation counts every closed PR, settled or not', () => {
    const s = open()
    seed(s, { pr: 1 })
    seed(s, { pr: 2, approved: false, escalated: true })
    const sc = scorecard(s, BASELINE, WINDOW)
    expect(sc.prs).toBe(2)
    expect(sc.settledPrs).toBe(1)
    expect(sc.escalation).toMatchObject({ value: 0.5, gate: false })
  })

  it('settled means merged: a closed, unmerged PR is out of every per-settled-PR row but still counts for escalation', () => {
    const s = open()
    seed(s, { pr: 1, review: u(30_000), rounds: 1 })
    seed(s, { pr: 2, review: u(500_000), rounds: 3, merged: false, escalated: true })
    expect(s.prSettlements().map((p) => [p.pr, p.settled])).toEqual([[1, true], [2, false]])
    const sc = scorecard(s, BASELINE, WINDOW, { actionsRuns: new Map([[1, 1], [2, 9]]) })
    expect(sc.prs).toBe(2)
    expect(sc.settledPrs).toBe(1)
    expect(sc.tokens.value).toBe(30_000)
    expect(sc.rounds.value).toBe(1)
    expect(sc.actionsRuns.value).toBe(1)
    expect(sc.escalation.value).toBe(0.5)
  })

  it('PR-level blocks are blocking comments: an expert clearing is fixed, the operator overruling is operator-fp, uncleared is open', () => {
    const s = open()
    seed(s, { pr: 1, blocks: [{ finding: 'a', clearedBy: 'expert' }, { finding: 'b', clearedBy: 'operator' }, { finding: 'c' }] })
    expect(s.threadOutcomes().map((o) => [o.thread, o.outcome, o.blocking])).toEqual([
      ['block:1:security:a', 'fixed', true], ['block:1:security:b', 'operator-fp', true], ['block:1:security:c', 'open', true],
    ])
    const sc = scorecard(s, BASELINE, WINDOW)
    expect(sc.precision).toMatchObject({ value: 1 / 3, n: 3 })
    expect(sc.operatorFp.value).toBe(1 / 3)
    expect(sc.openBlocking).toBe(1)
  })

  it('a PR that closes outside the window is not counted', () => {
    const s = open()
    seed(s, { pr: 1, at: 500 })
    seed(s, { pr: 2, at: 1500 })
    expect(scorecard(s, BASELINE, WINDOW).prs).toBe(1)
  })

  it('tokens use the uncached-equivalent: cache reads at 0.1x, cache writes at 1.25x', () => {
    const s = open()
    seed(s, { pr: 1, review: u(1000, 100, 10_000, 800), author: u(0, 50) })
    const sc = scorecard(s, [old(101, { reviewUsage: u(5000), fixUsage: u(0) })], WINDOW)
    expect(sc.tokens.value).toBe(1000 + 100 + 1000 + 1000 + 50)
    expect(sc.tokens.raw.new).toEqual({ input: 1000, cacheRead: 10_000, cacheWrite: 800, output: 150 })
    expect(sc.tokens.old).toBe(5000)
  })

  it('claude-quota tokens count the claude engine only on the new side, and the worker sessions plus fallback estimate on the old', () => {
    const s = open()
    seed(s, { pr: 1, review: u(60_000), author: u(10_000), engine: 'claude' })
    const heavy = scorecard(s, BASELINE, WINDOW)
    expect(heavy.claudeTokens).toMatchObject({ value: 70_000, old: 80_000, gate: true })

    const k = open()
    seed(k, { pr: 1, review: u(60_000), engine: 'kimi' })
    expect(scorecard(k, BASELINE, WINDOW).claudeTokens.value).toBe(0)

    // two reviews on the old PR, one of them a claude fallback: half the review cost is claude's
    const fb = scorecard(s, [old(101, { reviewRuns: 1, claudeFallbacks: 1, reviewUsage: u(200_000), fixUsage: u(10_000), preprUsage: u(5_000) })], WINDOW)
    expect(fb.claudeTokens.old).toBe(10_000 + 5_000 + 100_000)
  })

  it('claude-heavy new path fails the claude row even when the all-engine row passes', () => {
    const s = open()
    seed(s, { pr: 1, review: u(150_000), engine: 'claude' })
    const sc = scorecard(s, BASELINE, WINDOW)
    expect(sc.tokens.gate).toBe(true) // 150k <= 300k
    expect(sc.claudeTokens.gate).toBe(false) // 150k > 80k
  })

  it('escaped defects compare per-PR rates, new against old', () => {
    const w = (escaped: { pr: number; fixPr: number }[]) => scorecard(goodWorld(), BASELINE, WINDOW, { escaped, ...MATURE })
    expect(w([{ pr: 3, fixPr: 300 }]).escapedDefects).toMatchObject({ value: 0.1, old: 0, gate: false })
    const e = scorecard(goodWorld(), BASELINE, WINDOW, { escaped: [{ pr: 101, fixPr: 300 }, { pr: 102, fixPr: 301 }, { pr: 3, fixPr: 302 }], ...MATURE })
    expect(e.escapedDefects).toMatchObject({ value: 0.1, old: 2 / 3, gate: true })
  })

  it('escaped defects count only PRs old enough for a fix PR to show, on both sides; none qualifying is not measured and fails', () => {
    const escaped = [{ pr: 3, fixPr: 300 }]
    // closed at t = 1500; report only 3 days later: too young
    const young = scorecard(goodWorld(), BASELINE, WINDOW, { escaped, now: 1500 + 3 * DAY, baselineUntil: 1000 })
    expect(young.escapedDefects).toMatchObject({ value: null, old: null, n: 0, gate: false })
    expect(young.escapedDefects.note).toMatch(/not measured.*14 days/)
    // new side old enough, baseline harvested yesterday: the old rate is not measurable
    const freshBaseline = scorecard(goodWorld(), BASELINE, WINDOW, { escaped, now: 1500 + 15 * DAY, baselineUntil: 1500 + 14 * DAY })
    expect(freshBaseline.escapedDefects).toMatchObject({ value: null, gate: false })
    // baseline end unknown: not measured
    expect(scorecard(goodWorld(), BASELINE, WINDOW, { escaped, now: 1500 + 15 * DAY }).escapedDefects.gate).toBe(false)
    // both old enough: only the mature PRs are the denominator
    const s = open()
    seed(s, { pr: 1, at: 1100 })
    seed(s, { pr: 2, at: 1900 })
    const half = scorecard(s, BASELINE, WINDOW, { escaped: [{ pr: 2, fixPr: 9 }], now: 1500 + 14 * DAY, baselineUntil: 1000 })
    expect(half.escapedDefects).toMatchObject({ n: 1, value: 0 })
    expect(half.escapedDefects.gate).toBe(true)
  })

  it('names the engines the new side ran on instead of assuming one', () => {
    const k = open()
    seed(k, { pr: 1, review: u(1000), engine: 'codex' })
    expect(scorecard(k, BASELINE, WINDOW).newEngines).toEqual(['codex'])
    expect(renderScorecard(scorecard(k, BASELINE, WINDOW))).toContain('The new side ran on: codex')
  })

  it('only confirmed escapes reach the gate row; candidates are listed apart', () => {
    const candidates = [{ pr: 3, fixPr: 300, evidence: 'fix: crash after #3' }, { pr: 4, fixPr: 301, evidence: 'revert #4' }]
    const unconfirmed = scorecard(goodWorld(), BASELINE, WINDOW, { candidates, ...MATURE })
    expect(unconfirmed.escapedDefects).toMatchObject({ value: null, gate: false })
    expect(unconfirmed.escapedDefects.note).toMatch(/not confirmed/)
    expect(unconfirmed.escapedCandidates).toHaveLength(2)
    const confirmed = scorecard(goodWorld(), BASELINE, WINDOW, { candidates, escaped: [{ pr: 3, fixPr: 300 }], ...MATURE })
    expect(confirmed.escapedDefects).toMatchObject({ value: 0.1, old: 0, gate: false })
    expect(confirmed.escapedCandidates.map((c) => c.pr)).toEqual([4])
    const md = renderScorecard(unconfirmed)
    expect(md).toContain('## Escaped-defect candidates (unconfirmed, information only, not in the gate)')
    expect(md).toContain('| #3 | #300 | fix: crash after #3 |')
    expect(md).toContain('not confirmed')
  })

  it('escapes a backslash and a pipe in a candidate\'s evidence, so a trailing backslash cannot undo the pipe escape', () => {
    const evidence = 'a|b \\| c\\'
    const md = renderScorecard(scorecard(goodWorld(), BASELINE, WINDOW, { candidates: [{ pr: 5, fixPr: 500, evidence }], ...MATURE }))
    expect(md).toContain('| #5 | #500 | a\\|b \\\\\\| c\\\\ |')
  })

  it('bench: a missed security/crypto defect fails the gate whatever the recall', () => {
    const sc = scorecard(goodWorld(), BASELINE, WINDOW, { bench: { ...BENCH_OK, recall: 0.9, missedCritical: 1 } })
    expect(sc.benchRecall.gate).toBe(false)
    expect(sc.benchRecall.note).toMatch(/security\/crypto/)
  })

  it('bench: more blocking findings on clean PRs than the old reviewer fails the gate whatever the recall', () => {
    expect(scorecard(goodWorld(), BASELINE, WINDOW, { bench: { ...BENCH_OK, cleanBlocking: 3 } }).benchRecall.gate).toBe(true)
    const sc = scorecard(goodWorld(), BASELINE, WINDOW, { bench: { ...BENCH_OK, recall: 1, cleanBlocking: 4 } })
    expect(sc.benchRecall.gate).toBe(false)
    expect(sc.benchRecall.stretch).toBe(false)
    expect(sc.benchRecall.note).toMatch(/noise: 4 blocking finding\(s\) on clean PRs, old 3/)
  })

  it('breaks down per expert: tokens per comment, precision, and each skill read against precision', () => {
    const sc = scorecard(goodWorld(), BASELINE, WINDOW, goodInputs())
    const sec = sc.perExpert.find((e) => e.expert === 'security')
    expect(sec).toMatchObject({ jobs: 10, tokens: 300_000, comments: 10, tokensPerComment: 30_000, blocking: 10, precision: 0.9, operatorFp: 0.1 })
    // author-respond jobs are not the expert's own cost
    expect(sec?.skills).toEqual([
      { skill: 'semgrep', jobs: 10, jobsRead: 0, precisionRead: null, precisionNotRead: 0.9 },
      { skill: 'tdd', jobs: 10, jobsRead: 5, precisionRead: 1, precisionNotRead: 0.8 },
    ])
  })
})

describe('renderScorecard', () => {
  it('renders the rows with thresholds, raw counts, the baseline caveats and per-expert skills', () => {
    const md = renderScorecard(scorecard(goodWorld(), [...BASELINE, old(104, { claudeFallbacks: 2 })], WINDOW, goodInputs()))
    expect(md).toContain('| Live precision | 90.0% | n/a | 10 | pass (at least 70.0%) | met (at least 85.0%) |')
    expect(md).toContain('| Operator-flagged false positives | 10.0% | n/a | 10 | pass (at most 10.0%) | no (at most 5.0%) |')
    expect(md).toContain('Tokens per settled PR, median, uncached-equivalent (1)')
    expect(md).toContain('| All engines | in 400,000 / cache-read 0 / cache-write 0 / out 0 |')
    expect(md).toContain('UNMEASURED (preprUsage = 0)')
    expect(md).toContain('Claude-fallback reviews in the baseline (2) are estimates')
    expect(md).toContain('| security | tdd | 5 / 10 | 100.0% | 80.0% |')
    expect(md).toContain('| security | semgrep | 0 / 10 |')
    expect(md).toContain('every gate row passes')
  })

  it('says the gate is closed, and why a row is blank', () => {
    const md = renderScorecard(scorecard(open(), BASELINE, WINDOW))
    expect(md).toContain('not open')
    expect(md).toContain('FAIL (at least 70.0%)')
    expect(md).toContain('not measured: needs the offline bench')
  })
})

describe('helpers', () => {
  it('median and nearest-rank percentile', () => {
    expect(median([])).toBeNull()
    expect(median([3, 1, 2])).toBe(2)
    expect(median([1, 2, 3, 4])).toBe(2.5)
    expect(percentile([1, 2, 3, 4], 0.9)).toBe(4)
    expect(percentile([1, 1, 1, 1, 1, 1, 1, 2, 2, 3], 0.9)).toBe(2)
    expect(percentile([], 0.9)).toBeNull()
  })

  it('skillName reads the skill a pack path names', () => {
    expect(skillName('/JOB/pack/skills/tdd/SKILL.md')).toBe('tdd')
    expect(skillName('/JOB/worktree/README.md')).toBeUndefined()
  })
})

describe('escaped defects', () => {
  const DAY = 86_400_000
  const pr = (number: number, day: number, title = 'chore: x', body = ''): MergedPr => ({ number, title, body, mergedAt: day * DAY })

  it('lists a later PR that names a reviewed PR with fix wording within 14 days, with the line as evidence', () => {
    const found = findEscapedDefects([pr(10, 0), pr(11, 3, 'fix: crash after #10')], new Set([10]))
    expect(found).toEqual([{ pr: 10, fixPr: 11, evidence: 'fix: crash after #10' }])
  })

  it('reads the body too, and wording like revert or regression', () => {
    expect(findEscapedDefects([pr(10, 0), pr(11, 2, 'chore: cleanup', 'Reverts #10\nunrelated')], new Set([10]))).toHaveLength(1)
    expect(findEscapedDefects([pr(10, 0), pr(11, 2, 'x', 'regression from #10')], new Set([10]))).toHaveLength(1)
  })

  it('ignores a mention with no fix wording, an earlier PR, one past 14 days, an unreviewed PR, and itself', () => {
    const reviewed = new Set([10])
    expect(findEscapedDefects([pr(10, 0), pr(11, 3, 'docs: see #10')], reviewed)).toEqual([])
    expect(findEscapedDefects([pr(10, 5), pr(11, 3, 'fix: #10')], reviewed)).toEqual([])
    expect(findEscapedDefects([pr(10, 0), pr(11, 15, 'fix: #10')], reviewed)).toEqual([])
    expect(findEscapedDefects([pr(10, 0), pr(11, 3, 'fix: #10')], new Set([99]))).toEqual([])
    expect(findEscapedDefects([pr(10, 0, 'fix: #10')], reviewed)).toEqual([])
    expect(findEscapedDefects([pr(10, 0), pr(11, 14, 'fix: #10')], reviewed)).toHaveLength(1)
  })

  it('does not take a URL fragment or a longer number for a PR reference', () => {
    const prs = [pr(10, 0), pr(11, 3, 'fix: see https://example.test/page/#10'), pr(12, 3, 'fix: #100')]
    expect(findEscapedDefects(prs, new Set([10]))).toEqual([])
  })

  it('escapedDefects reads through an injected lister', async () => {
    const list = vi.fn(async () => [pr(10, 0), pr(11, 1, 'fix: #10')])
    expect(await escapedDefects('2026-12-01', new Set([10]), list)).toHaveLength(1)
    expect(list).toHaveBeenCalledWith('2026-12-01')
  })
})

const day = (offset: number): string => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10)

describe('rv metrics report', () => {
  function fixture(): MetricsPaths {
    const dir = tmp()
    const store = join(dir, 'volley.db')
    const s = openStore(store)
    seed(s, { pr: 1, at: Date.now() - 20 * DAY, outcomes: ['fixed'] })
    s.close()
    const baseline = join(dir, 'baseline.json')
    writeFileSync(baseline, JSON.stringify({ since: '2026-01-01', until: '2026-02-01', prs: BASELINE }))
    const benchCorpus = join(dir, 'corpus.json')
    writeFileSync(benchCorpus, '{"version":1,"prs":[]}\n')
    return { store, baseline, confirmed: join(dir, 'escaped-confirmed.json'), bench: join(dir, 'bench', 'latest.json'), benchCorpus }
  }

  it('the bench row comes from the latest bench report on the confirmed corpus; anything else is not measured', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const paths = fixture()
    const sha = createHash('sha256').update(readFileSync(paths.benchCorpus)).digest('hex')
    const md = async (): Promise<string> => {
      out.mockClear()
      await runReportCli(['--since', day(-30), '--offline'], paths)
      return String(out.mock.calls[0]?.[0])
    }
    const score = { ...BENCH_OK, recall: 0.9, oldRecall: 0.5, lineRecall: 0.6, oldLineRecall: 0.1, lineAnchoredShare: 0.6 / 0.9 }
    expect(await md()).toContain('not measured: needs the offline bench')
    mkdirSync(dirname(paths.bench), { recursive: true })
    writeFileSync(paths.bench, JSON.stringify({ version: 1, corpusSha256: sha, complete: false, scorecard: score }))
    expect(await md()).toContain('not measured: needs the offline bench')
    writeFileSync(paths.bench, JSON.stringify({ version: 1, corpusSha256: 'a'.repeat(64), complete: true, scorecard: score }))
    expect(await md()).toContain('not measured: needs the offline bench')
    writeFileSync(paths.bench, JSON.stringify({ version: 1, corpusSha256: sha, complete: true, scorecard: score }).slice(0, 60))
    expect(await md()).toContain('not measured: needs the offline bench')
    writeFileSync(paths.bench, JSON.stringify({ version: 1, corpusSha256: sha, complete: true, scorecard: score }))
    const text = await md()
    expect(text).toContain('| Bench recall on known defects | 90.0% | 50.0% |')
    // The gate is path level; line-level recall and the line-anchored share ride beside it.
    expect(text).toContain('path-level gate; line-level recall 60.0% (old 10.0%), line-anchored share 66.7%')
  })

  it('writes the markdown to --out, offline', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const paths = fixture()
    const out = join(tmp(), 'nested', 'report.md')
    expect(await runReportCli(['--since', day(-30), '--until', day(0), '--out', out, '--offline'], paths)).toBe(0)
    expect(existsSync(out)).toBe(true)
    expect(readFileSync(out, 'utf8')).toContain(`# Review volley scorecard, ${day(-30)} to ${day(0)}`)
    expect(String(write.mock.calls[0]?.[0])).toBe(`wrote ${out}\n`)
  })

  it('prints to stdout without --out', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    expect(await runReportCli(['--since', day(-30), '--offline'], fixture())).toBe(0)
    expect(String(write.mock.calls[0]?.[0])).toContain('Review volley scorecard')
  })

  it('refuses a missing baseline or store, naming the path', async () => {
    const paths = fixture()
    await expect(runReportCli(['--offline'], { ...paths, baseline: join(tmp(), 'none.json') })).rejects.toThrow(/no baseline/)
    await expect(runReportCli(['--offline'], { ...paths, store: join(tmp(), 'none.db') })).rejects.toThrow(/no volley store/)
  })

  it('--confirm appends to the confirmed file, once per pair, and the report then reads it', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const paths = fixture()
    expect(readConfirmedEscapes(paths.confirmed)).toBeUndefined()
    expect(await runEscapedCli(['--confirm', '1:50'], paths)).toBe(0)
    expect(await runEscapedCli(['--confirm', '1:50'], paths)).toBe(0)
    expect(await runEscapedCli(['--confirm', '101:51'], paths)).toBe(0)
    expect(JSON.parse(readFileSync(paths.confirmed, 'utf8'))).toEqual([{ pr: 1, fixPr: 50 }, { pr: 101, fixPr: 51 }])
    write.mockClear()
    await runReportCli(['--since', day(-30), '--offline'], paths)
    const md = String(write.mock.calls[0]?.[0])
    expect(md).toMatch(/\| Escaped defects per PR \(PRs 14\+ days old\) \| 1 \| 0.33 \|/)
  })

  it('--confirm refuses anything but PR:FIXPR; with no confirmed file the report says not confirmed', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const paths = fixture()
    expect(await runEscapedCli(['--confirm', 'abc'], paths)).toBe(2)
    expect(existsSync(paths.confirmed)).toBe(false)
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    await runReportCli(['--since', day(-30), '--offline'], paths)
    expect(String(out.mock.calls[0]?.[0])).toContain('not confirmed')
    expect(err).toHaveBeenCalled()
  })

  it('escaped needs --since', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    expect(await runEscapedCli([], fixture())).toBe(2)
    expect(String(err.mock.calls[0]?.[0])).toContain('usage')
  })
})
