import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { REPO } from '../../gh.js'
import { VOLLEY_DIR, VOLLEY_STORE_FILE } from '../../paths.js'
import { openStore, type OutcomeRow, type PrSettlement, type Store, type UsageRow } from '../store.js'
import { actionsRunsForPr, flag, meteredGh, type BaselinePr } from './baseline.js'
import { addUsage, uncachedEquivalent, ZERO_USAGE, type Usage } from './usage.js'

/**
 * The scorecard (plan, "Measurement: how we know it is better"): one row per
 * metric, each with the thresholds copied from the plan. The floodgates open
 * only when every `gate` row passes; a row with no data does not pass.
 */

/** The plan's gate and stretch thresholds, verbatim. */
export const THRESHOLDS = {
  /** Live precision: (fixed + downgraded) / blocking comments. */
  precision: { gate: 0.70, stretch: 0.85 },
  /** Operator-flagged false positives / blocking comments. */
  operatorFp: { gate: 0.10, stretch: 0.05 },
  rounds: { gate: { median: 2, p90: 3 }, stretch: { median: 1, p90: 2 } },
  /** Share of PRs with an escalated expert. */
  escalation: { gate: 0.10, stretch: 0.05 },
  /** New median / old median, tokens and Claude-quota tokens alike. */
  tokens: { gate: 1, stretch: 0.70 },
  /** Workflow runs per settled PR. */
  actionsRuns: { stretch: 1 },
  benchRecall: { stretchFactor: 1.25 },
} as const

/** A fix PR names a defect within this long after the merge. */
const ESCAPE_WINDOW_MS = 14 * 86_400_000

export interface ScorecardWindow {
  /** Epoch ms, inclusive. */
  since: number
  /** Epoch ms, exclusive. */
  until: number
}

/**
 * The bench row's input (bench.ts). The gate: PATH-level recall on the known
 * defects, volley against the old reviewer (the old reviewer cannot anchor
 * lines), no security/crypto defect the old reviewer caught that the volley
 * missed, and no more blocking findings on clean PRs than the old reviewer
 * (the plan states no other noise bound). Beside it, the volley's precision
 * indicator: line-level recall both sides and the line-anchored share (line
 * catches over path catches; null when the volley caught none).
 */
export interface BenchScore {
  recall: number
  oldRecall: number
  missedCritical: number
  cleanBlocking: number
  oldCleanBlocking: number
  lineRecall: number
  oldLineRecall: number
  lineAnchoredShare: number | null
}

/** What the store cannot supply: GitHub reads and the offline bench (Task 15). */
export interface ScorecardInputs {
  /** Workflow runs per settled PR on the new path (`actionsRunsForPr`). */
  actionsRuns?: ReadonlyMap<number, number>
  /** Report time, epoch ms (default now): escapes need 14 days to show. */
  now?: number
  /** End of the baseline's harvest window, epoch ms (exclusive). */
  baselineUntil?: number
  /** The operator-CONFIRMED escaped defects (`escaped-confirmed.json`). Absent means not confirmed, and the row fails. */
  escaped?: readonly ConfirmedEscape[]
  /** `escapedDefects` candidates, shown for information and never in the gate. */
  candidates?: readonly EscapedDefect[]
  /** `rv bench`'s latest complete report (`readBenchScore`). */
  bench?: BenchScore
  /** Skills each expert is offered (the roster), so a skill never read shows up. */
  skillIndex?: Readonly<Record<string, readonly string[]>>
}

export interface ConfirmedEscape { pr: number; fixPr: number }

export interface Row {
  /** The new path's value, null with no data. */
  value: number | null
  /** The old path's, null where there is no baseline for it. */
  old: number | null
  /** What the value is over: PRs or comments. */
  n: number
  gate: boolean
  stretch: boolean
  /** Why a row has no value, or what its number leaves out. */
  note?: string
}

export interface TokenRow extends Row {
  /** Totals of the raw counts the uncached-equivalent was made from. */
  raw: { new: Usage; old: Usage }
}

export interface RoundsRow extends Row {
  /** `value` is the median. */
  p90: number | null
}

export interface SkillStat {
  skill: string
  jobs: number
  jobsRead: number
  /** Precision of the expert's blocking comments on PRs where it read the skill, and where it did not. */
  precisionRead: number | null
  precisionNotRead: number | null
}

export interface ExpertBreakdown {
  expert: string
  jobs: number
  /** Uncached-equivalent tokens of the expert's review and follow-up jobs. */
  tokens: number
  comments: number
  tokensPerComment: number | null
  blocking: number
  precision: number | null
  operatorFp: number | null
  skills: SkillStat[]
}

export interface Scorecard {
  window: ScorecardWindow
  /** PRs that closed in the window, and the settled subset. */
  prs: number
  settledPrs: number
  /** Blocking comments still open: in the precision rows' denominator, uncredited. */
  openBlocking: number
  benchRecall: Row
  precision: Row
  operatorFp: Row
  rounds: RoundsRow
  escalation: Row
  tokens: TokenRow
  claudeTokens: TokenRow
  actionsRuns: Row
  escapedDefects: Row
  /** Candidates the operator has not confirmed: information only. */
  escapedCandidates: EscapedDefect[]
  perExpert: ExpertBreakdown[]
  /** Engines the new side's usage rows ran on. */
  newEngines: string[]
  /** True when every gate row passes. */
  gate: boolean
  /** The old path's numbers this compares against, and what they leave out. */
  baseline: { prs: number; preprMeasured: boolean; claudeFallbackReviews: number }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Nearest-rank percentile (p in 0..1) of `xs`; null when empty. */
export function percentile(xs: readonly number[], p: number): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] ?? null
}

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2
}

const sumUsage = (us: readonly Usage[]): Usage => us.reduce(addUsage, ZERO_USAGE)
const ratio = (a: number, b: number): number | null => (b === 0 ? null : a / b)
const at = (v: number | null, ok: (v: number) => boolean): boolean => v !== null && ok(v)

interface Tally { blocking: number; credited: number; fp: number; open: number }

/** Every blocking comment is in the denominator, an open one uncredited (the plan's
 *  "÷ blocking comments"); `credited` = fixed + downgraded. */
function tally(rows: readonly OutcomeRow[]): Tally {
  const t: Tally = { blocking: 0, credited: 0, fp: 0, open: 0 }
  for (const r of rows) {
    if (!r.blocking) continue
    t.blocking++
    if (r.outcome === 'open') t.open++
    if (r.outcome === 'fixed' || r.outcome === 'downgraded') t.credited++
    if (r.outcome === 'operator-fp') t.fp++
  }
  return t
}

/** The old path's Claude-quota tokens for one PR: the worker's own sessions
 *  (NEEDS_FIX re-dispatches, advisory revisions) plus the Claude-fallback reviews,
 *  estimated at the PR's mean review (kimi ran every other review). */
function oldClaudeTokens(b: BaselinePr): number {
  const reviews = b.reviewRuns + b.claudeFallbacks
  const fallback = reviews === 0 ? 0 : (uncachedEquivalent(b.reviewUsage) / reviews) * b.claudeFallbacks
  return uncachedEquivalent(b.fixUsage) + uncachedEquivalent(b.preprUsage) + fallback
}

const oldClaudeUsage = (b: BaselinePr): Usage => {
  const reviews = b.reviewRuns + b.claudeFallbacks
  const k = reviews === 0 ? 0 : b.claudeFallbacks / reviews
  const r = b.reviewUsage
  return sumUsage([b.fixUsage, b.preprUsage, { input: r.input * k, cacheRead: r.cacheRead * k, cacheWrite: r.cacheWrite * k, output: r.output * k }])
}

function tokenRow(newPerPr: number[], oldPerPr: number[], newRaw: Usage, oldRaw: Usage, note?: string): TokenRow {
  const value = median(newPerPr)
  const old = median(oldPerPr)
  const have = value !== null && old !== null
  return {
    value, old, n: newPerPr.length,
    gate: have && value <= old * THRESHOLDS.tokens.gate,
    stretch: have && value <= old * THRESHOLDS.tokens.stretch,
    raw: { new: newRaw, old: oldRaw },
    ...(note === undefined ? {} : { note }),
  }
}

// ---------------------------------------------------------------------------
// Scorecard
// ---------------------------------------------------------------------------

export function scorecard(store: Pick<Store, 'threadOutcomes' | 'usageRows' | 'prSettlements'>, baseline: readonly BaselinePr[], window: ScorecardWindow, inputs: ScorecardInputs = {}): Scorecard {
  const closed: PrSettlement[] = store.prSettlements().filter((s) => s.at >= window.since && s.at < window.until)
  const inWindow = new Set(closed.map((s) => s.pr))
  const settled = closed.filter((s) => s.settled)
  const settledSet = new Set(settled.map((s) => s.pr))
  const outcomes = store.threadOutcomes().filter((o) => inWindow.has(o.pr))
  const usage = store.usageRows().filter((u) => inWindow.has(u.pr))

  const t = tally(outcomes)
  const precision = ratio(t.credited, t.blocking)
  const fpRate = ratio(t.fp, t.blocking)

  const rounds = settled.map((s) => s.rounds)
  const roundsMedian = median(rounds)
  const roundsP90 = percentile(rounds, 0.9)
  const escalation = ratio(closed.filter((s) => s.escalated).length, closed.length)

  // tokens per settled PR, and the Claude-only share
  const perPr = (rows: readonly UsageRow[]): number[] => settled.map((s) => rows.filter((u) => u.pr === s.pr).reduce((n, u) => n + uncachedEquivalent(u.usage), 0))
  const settledUsage = usage.filter((u) => settledSet.has(u.pr))
  const claudeUsage = settledUsage.filter((u) => u.engine === 'claude')
  const tokens = tokenRow(perPr(settledUsage), baseline.map((b) => uncachedEquivalent(addUsage(addUsage(b.reviewUsage, b.fixUsage), b.preprUsage))),
    sumUsage(settledUsage.map((u) => u.usage)), sumUsage(baseline.flatMap((b) => [b.reviewUsage, b.fixUsage, b.preprUsage])))
  const claudeTokens = tokenRow(perPr(claudeUsage), baseline.map(oldClaudeTokens),
    sumUsage(claudeUsage.map((u) => u.usage)), sumUsage(baseline.map(oldClaudeUsage)),
    'old side: the worker sessions plus Claude-fallback reviews (estimated)')

  // workflow runs
  const runs = settled.flatMap((s) => inputs.actionsRuns?.get(s.pr) ?? [])
  const runsMedian = median(runs)
  const runsOld = median(baseline.map((b) => b.actionsRuns))

  // Escaped defects, as a rate per PR on each side. A fix PR can come up to 14 days after
  // a merge, so only PRs that closed 14 days before the report count, on both sides.
  const cutoff = (inputs.now ?? Date.now()) - ESCAPE_WINDOW_MS
  const matureNew = settled.filter((p) => p.at <= cutoff)
  const matureNewSet = new Set(matureNew.map((p) => p.pr))
  const oldMature = inputs.baselineUntil !== undefined && inputs.baselineUntil <= cutoff
  const oldPrs = new Set(baseline.map((b) => b.pr))
  const escapedNew = new Set((inputs.escaped ?? []).map((e) => e.pr).filter((p) => matureNewSet.has(p)))
  const escapedOld = new Set((inputs.escaped ?? []).map((e) => e.pr).filter((p) => oldPrs.has(p) && !settledSet.has(p)))
  const measurable = inputs.escaped !== undefined && matureNew.length > 0 && oldMature && baseline.length > 0
  const escNew = measurable ? ratio(escapedNew.size, matureNew.length) : null
  const escOld = measurable ? ratio(escapedOld.size, baseline.length) : null
  const escNote = inputs.escaped === undefined
    ? 'not confirmed: no escaped-confirmed.json (list candidates with rv metrics escaped, confirm with --confirm PR:FIXPR)'
    : !measurable ? 'not measured: no settled PR, or no baseline PR, is 14 days old yet (a fix PR needs that long to show)' : undefined

  const bench = inputs.bench
  const benchNote = (b: BenchScore): { note?: string } => {
    const parts: string[] = [
      ...(b.missedCritical > 0 ? [`${b.missedCritical} security/crypto defect(s) the old reviewer caught were missed`] : []),
      ...(b.cleanBlocking > b.oldCleanBlocking ? [`noise: ${b.cleanBlocking} blocking finding(s) on clean PRs, old ${b.oldCleanBlocking}`] : []),
      `path-level gate; line-level recall ${pct(b.lineRecall)} (old ${pct(b.oldLineRecall)}), line-anchored share ${pct(b.lineAnchoredShare)}`,
    ]
    return { note: parts.join('; ') }
  }
  const benchRow: Row = bench === undefined
    ? { value: null, old: null, n: 0, gate: false, stretch: false, note: 'not measured: needs the offline bench (rv bench)' }
    : {
      value: bench.recall, old: bench.oldRecall, n: 0,
      gate: bench.recall >= bench.oldRecall && bench.missedCritical === 0 && bench.cleanBlocking <= bench.oldCleanBlocking,
      stretch: bench.recall >= bench.oldRecall * THRESHOLDS.benchRecall.stretchFactor && bench.missedCritical === 0 && bench.cleanBlocking <= bench.oldCleanBlocking,
      ...benchNote(bench),
    }

  const rows = {
    benchRecall: benchRow,
    precision: {
      value: precision, old: null, n: t.blocking,
      gate: at(precision, (v) => v >= THRESHOLDS.precision.gate), stretch: at(precision, (v) => v >= THRESHOLDS.precision.stretch),
    },
    operatorFp: {
      value: fpRate, old: null, n: t.blocking,
      gate: at(fpRate, (v) => v <= THRESHOLDS.operatorFp.gate), stretch: at(fpRate, (v) => v <= THRESHOLDS.operatorFp.stretch),
    },
    rounds: {
      value: roundsMedian, p90: roundsP90, old: null, n: settled.length,
      gate: roundsMedian !== null && roundsP90 !== null && roundsMedian <= THRESHOLDS.rounds.gate.median && roundsP90 <= THRESHOLDS.rounds.gate.p90,
      stretch: roundsMedian !== null && roundsP90 !== null && roundsMedian <= THRESHOLDS.rounds.stretch.median && roundsP90 <= THRESHOLDS.rounds.stretch.p90,
    },
    escalation: {
      value: escalation, old: null, n: closed.length,
      gate: at(escalation, (v) => v <= THRESHOLDS.escalation.gate), stretch: at(escalation, (v) => v <= THRESHOLDS.escalation.stretch),
    },
    tokens, claudeTokens,
    actionsRuns: {
      value: runsMedian, old: runsOld, n: runs.length,
      gate: runsMedian !== null && runsOld !== null && runsMedian <= runsOld,
      stretch: at(runsMedian, (v) => v <= THRESHOLDS.actionsRuns.stretch),
      ...(runs.length === 0 ? { note: 'not measured: no Actions run counts supplied for the settled PRs' } : {}),
    },
    escapedDefects: {
      value: escNew, old: escOld, n: matureNew.length,
      gate: escNew !== null && escOld !== null && escNew <= escOld, stretch: false,
      ...(escNote === undefined ? {} : { note: escNote }),
    },
  } satisfies { [K in 'benchRecall' | 'precision' | 'operatorFp' | 'rounds' | 'escalation' | 'tokens' | 'claudeTokens' | 'actionsRuns' | 'escapedDefects']: Row | RoundsRow }

  const gate = [rows.benchRecall, rows.precision, rows.operatorFp, rows.rounds, rows.escalation, rows.tokens, rows.claudeTokens, rows.actionsRuns, rows.escapedDefects].every((r) => r.gate)

  return {
    window, prs: closed.length, settledPrs: settled.length, openBlocking: t.open, ...rows,
    escapedCandidates: (inputs.candidates ?? []).filter((c) => !(inputs.escaped ?? []).some((e) => e.pr === c.pr && e.fixPr === c.fixPr)),
    newEngines: [...new Set(settledUsage.map((u) => u.engine))].sort(),
    perExpert: breakdown(outcomes, usage, inputs.skillIndex ?? {}),
    gate,
    baseline: {
      prs: baseline.length,
      preprMeasured: baseline.some((b) => uncachedEquivalent(b.preprUsage) > 0),
      claudeFallbackReviews: baseline.reduce((n, b) => n + b.claudeFallbacks, 0),
    },
  }
}

/** Per expert: cost per comment, precision, and what reading each skill did to it. */
function breakdown(outcomes: readonly OutcomeRow[], usage: readonly UsageRow[], skillIndex: Readonly<Record<string, readonly string[]>>): ExpertBreakdown[] {
  const reviewJobs = usage.filter((u) => u.expert !== undefined && u.kind !== 'author_respond')
  const experts = [...new Set([...outcomes.map((o) => o.expert), ...reviewJobs.flatMap((u) => u.expert ?? []), ...Object.keys(skillIndex)])]
    .filter((e) => e !== '').sort()
  return experts.map((expert) => {
    const mine = outcomes.filter((o) => o.expert === expert)
    const jobs = reviewJobs.filter((u) => u.expert === expert)
    const tokens = jobs.reduce((n, u) => n + uncachedEquivalent(u.usage), 0)
    const t = tally(mine)
    const jobIds = new Set(jobs.map((u) => u.jobId))
    const skills = [...new Set([...jobs.flatMap((u) => u.skills), ...(skillIndex[expert] ?? [])])].sort().map((skill): SkillStat => {
      const readPrs = new Set(jobs.filter((u) => u.skills.includes(skill)).map((u) => u.pr))
      const read = tally(mine.filter((o) => readPrs.has(o.pr)))
      const notRead = tally(mine.filter((o) => !readPrs.has(o.pr)))
      return {
        skill, jobs: jobIds.size, jobsRead: new Set(jobs.filter((u) => u.skills.includes(skill)).map((u) => u.jobId)).size,
        precisionRead: ratio(read.credited, read.blocking), precisionNotRead: ratio(notRead.credited, notRead.blocking),
      }
    })
    return {
      expert, jobs: jobIds.size, tokens, comments: mine.length, tokensPerComment: ratio(tokens, mine.length),
      blocking: t.blocking, precision: ratio(t.credited, t.blocking), operatorFp: ratio(t.fp, t.blocking), skills,
    }
  })
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const mark = (b: boolean): string => (b ? 'pass' : 'FAIL')
const pct = (v: number | null): string => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`)
const int = (v: number | null): string => (v === null ? 'n/a' : Math.round(v).toLocaleString('en-US'))
const dec = (v: number | null): string => (v === null ? 'n/a' : String(Math.round(v * 100) / 100))
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
const rawLine = (u: Usage): string =>
  `in ${int(u.input)} / cache-read ${int(u.cacheRead)} / cache-write ${int(u.cacheWrite)} / out ${int(u.output)}`

export function renderScorecard(s: Scorecard): string {
  const T = THRESHOLDS
  const out: string[] = []
  out.push(`# Review volley scorecard, ${day(s.window.since)} to ${day(s.window.until - 1)}`, '')
  out.push(`${s.prs} PRs closed in the window, ${s.settledPrs} settled. ${s.openBlocking} blocking comments are still open: they stay in the precision denominator, uncredited.`)
  out.push(`**Gate: ${s.gate ? 'every gate row passes' : 'not open (a gate row fails or has no data)'}**`, '')
  out.push('| Metric | New | Old | n | Gate | Stretch |', '|---|---|---|---|---|---|')
  const row = (label: string, value: string, old: string, r: Row, gate: string, stretch: string): void => {
    out.push(`| ${label} | ${value} | ${old} | ${r.n} | ${mark(r.gate)} (${gate}) | ${r.stretch ? 'met' : 'no'} (${stretch}) |`)
  }
  row('Bench recall on known defects', pct(s.benchRecall.value), pct(s.benchRecall.old), s.benchRecall, 'at least old, no security/crypto miss', '+25%')
  row('Live precision', pct(s.precision.value), 'n/a', s.precision, `at least ${pct(T.precision.gate)}`, `at least ${pct(T.precision.stretch)}`)
  row('Operator-flagged false positives', pct(s.operatorFp.value), 'n/a', s.operatorFp, `at most ${pct(T.operatorFp.gate)}`, `at most ${pct(T.operatorFp.stretch)}`)
  row('Rounds to settle, median / p90', `${dec(s.rounds.value)} / ${dec(s.rounds.p90)}`, 'n/a', s.rounds,
    `at most ${T.rounds.gate.median} / ${T.rounds.gate.p90}`, `${T.rounds.stretch.median} / ${T.rounds.stretch.p90}`)
  row('Escalation rate', pct(s.escalation.value), 'n/a', s.escalation, `at most ${pct(T.escalation.gate)}`, `at most ${pct(T.escalation.stretch)}`)
  row('Tokens per settled PR, median, uncached-equivalent (1)', int(s.tokens.value), int(s.tokens.old), s.tokens, 'at most old', '-30%')
  row('Claude-quota tokens per settled PR, median (1)(2)', int(s.claudeTokens.value), int(s.claudeTokens.old), s.claudeTokens, 'at most old', '-30%')
  row('Actions workflow runs per settled PR, median', dec(s.actionsRuns.value), dec(s.actionsRuns.old), s.actionsRuns, 'at most old', `at most ${T.actionsRuns.stretch}`)
  row('Escaped defects per PR (PRs 14+ days old)', dec(s.escapedDefects.value), dec(s.escapedDefects.old), s.escapedDefects, 'not above old', 'none')
  out.push('')

  const notes = [['Bench recall', s.benchRecall], ['Precision', s.precision], ['Claude-quota tokens', s.claudeTokens], ['Actions runs', s.actionsRuns], ['Escaped defects', s.escapedDefects]] as const
  for (const [name, r] of notes) if (r.note !== undefined) out.push(`- ${name}: ${r.note}`)
  out.push('', '## Raw token counts (totals over the same PRs)', '',
    '| | New | Old |', '|---|---|---|',
    `| All engines | ${rawLine(s.tokens.raw.new)} | ${rawLine(s.tokens.raw.old)} |`,
    `| Claude only | ${rawLine(s.claudeTokens.raw.new)} | ${rawLine(s.claudeTokens.raw.old)} |`, '')
  out.push('(1) The old path is understated: its pre-PR advisory loop is ' +
    (s.baseline.preprMeasured ? 'measured only on the author side' : 'UNMEASURED (preprUsage = 0)') +
    `, so its cost per PR is a floor. The baseline covers ${s.baseline.prs} PRs.`)
  out.push(`(2) Claude-fallback reviews in the baseline (${s.baseline.claudeFallbackReviews}) are estimates, each charged the PR's mean measured review. The new side ran on: ${s.newEngines.length === 0 ? 'no engine recorded' : s.newEngines.join(', ')}; the old path ran kimi first, so its Claude share is small.`, '')

  out.push('## Escaped-defect candidates (unconfirmed, information only, not in the gate)', '')
  if (s.escapedCandidates.length === 0) out.push('None listed.')
  else {
    out.push('| PR | Fix PR | Evidence |', '|---|---|---|')
    for (const c of s.escapedCandidates) out.push(`| #${c.pr} | #${c.fixPr} | ${c.evidence.replace(/[\\|]/g, '\\$&')} |`)
  }
  out.push('', '## Per expert', '',
    '| Expert | Jobs | Tokens | Comments | Tokens / comment | Blocking | Precision | Operator FP |', '|---|---|---|---|---|---|---|---|')
  for (const e of s.perExpert) out.push(`| ${e.expert} | ${e.jobs} | ${int(e.tokens)} | ${e.comments} | ${int(e.tokensPerComment)} | ${e.blocking} | ${pct(e.precision)} | ${pct(e.operatorFp)} |`)
  out.push('', '## Skills read against precision', '',
    'Precision of the expert\'s blocking comments on PRs where it read the skill, against PRs where it did not. A skill never read, or read with no precision gain, is a candidate to remove.', '',
    '| Expert | Skill | Jobs read | Precision read | Precision not read |', '|---|---|---|---|---|')
  for (const e of s.perExpert) for (const k of e.skills) out.push(`| ${e.expert} | ${k.skill} | ${k.jobsRead} / ${k.jobs} | ${pct(k.precisionRead)} | ${pct(k.precisionNotRead)} |`)
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------------------
// Escaped defects
// ---------------------------------------------------------------------------

export interface MergedPr { number: number; title: string; body: string; mergedAt: number }
export interface EscapedDefect { pr: number; fixPr: number; evidence: string }

const FIX_WORDING = /\b(fix(?:es|ed|ing)?|revert(?:s|ed|ing)?|regress(?:ion|es|ed)?|hotfix)\b/i
const REF = /(?:^|[^\w/])#(\d{1,7})\b/g

/**
 * Later PRs whose title or body names a reviewed PR with fix, revert or
 * regression wording, merged within 14 days after it. A candidate list: the
 * operator confirms each (a PR that merely mentions another is not a defect).
 * The evidence is the line that names the PR.
 */
export function findEscapedDefects(prs: readonly MergedPr[], reviewed: ReadonlySet<number>): EscapedDefect[] {
  const byNumber = new Map(prs.map((p) => [p.number, p]))
  const out: EscapedDefect[] = []
  for (const fix of prs) {
    const seen = new Set<number>()
    for (const line of `${fix.title}\n${fix.body}`.split('\n')) {
      if (!FIX_WORDING.test(line)) continue
      for (const m of line.matchAll(REF)) {
        const ref = Number(m[1])
        const target = byNumber.get(ref)
        if (target === undefined || ref === fix.number || seen.has(ref) || !reviewed.has(ref)) continue
        const gap = fix.mergedAt - target.mergedAt
        if (gap <= 0 || gap > ESCAPE_WINDOW_MS) continue
        seen.add(ref)
        out.push({ pr: ref, fixPr: fix.number, evidence: line.trim().slice(0, 200) })
      }
    }
  }
  return out.sort((a, b) => a.pr - b.pr || a.fixPr - b.fixPr)
}

const DAY_MS = 86_400_000

interface SearchItem { number: number; title: string; body: string | null; pull_request?: { merged_at?: string | null } }

/** Merged PRs since `since` (YYYY-MM-DD), read-only, through the shared rate-limit floor. */
async function listMergedPrs(since: string): Promise<MergedPr[]> {
  const q = encodeURIComponent(`repo:${REPO} is:pr is:merged merged:>=${since}`)
  const pages = JSON.parse(await meteredGh(['api', '--paginate', '--slurp', `search/issues?q=${q}&per_page=100`])) as { items: SearchItem[] }[]
  return pages.flatMap((p) => p.items).flatMap((i) => {
    const mergedAt = Date.parse(i.pull_request?.merged_at ?? '')
    return Number.isNaN(mergedAt) ? [] : [{ number: i.number, title: i.title, body: i.body ?? '', mergedAt }]
  })
}

/**
 * Later PRs that name a reviewed PR with fix/revert/regression wording within
 * 14 days, for the operator to confirm. `reviewed` is the PRs on either path
 * (the store's and the baseline's), so both sides get a rate. Search results
 * stop at 1000 PRs; a longer window is read in pieces.
 */
export async function escapedDefects(
  since: string, reviewed: ReadonlySet<number>, list: (since: string) => Promise<MergedPr[]> = listMergedPrs,
): Promise<EscapedDefect[]> {
  return findEscapedDefects(await list(since), reviewed)
}

// ---------------------------------------------------------------------------
// CLI: `llamenos-fleet rv metrics report|escaped`
// ---------------------------------------------------------------------------

const UsageSchema = z.object({ input: z.number(), cacheRead: z.number(), cacheWrite: z.number(), output: z.number() })
const BaselineSchema = z.object({
  /** The harvest window's last day, inclusive. */
  until: z.string(),
  prs: z.array(z.object({
    pr: z.number(), reviewRuns: z.number(), reviewUsage: UsageSchema, fixRedispatches: z.number(), fixUsage: UsageSchema,
    preprUsage: UsageSchema, actionsRuns: z.number(), failVerdicts: z.number(), claudeFallbacks: z.number(),
  })),
})

export interface MetricsPaths { store: string; baseline: string; confirmed: string; bench: string; benchCorpus: string }
/** Where `rv bench` writes its latest complete report on the confirmed corpus, and the scorecard reads its row. */
export const BENCH_LATEST_FILE = join(VOLLEY_DIR, 'bench', 'latest.json')
/** The operator-confirmed bench corpus. `corpus.candidate.json` beside it is the drafting record and is never run. */
export const BENCH_CORPUS_FILE = fileURLToPath(new URL('../../../volley/bench/corpus.json', import.meta.url))
const DEFAULT_PATHS: MetricsPaths = {
  store: VOLLEY_STORE_FILE, baseline: join(VOLLEY_DIR, 'baseline.json'), confirmed: join(VOLLEY_DIR, 'escaped-confirmed.json'),
  bench: BENCH_LATEST_FILE, benchCorpus: BENCH_CORPUS_FILE,
}

const Ratio = z.number().min(0).max(1)
const Count = z.number().int().nonnegative()
const BenchLatestSchema = z.object({
  version: z.literal(1),
  corpusSha256: z.string().regex(/^[0-9a-f]{64}$/),
  complete: z.boolean(),
  scorecard: z.object({
    recall: Ratio, oldRecall: Ratio, missedCritical: Count, cleanBlocking: Count, oldCleanBlocking: Count,
    lineRecall: Ratio, oldLineRecall: Ratio, lineAnchoredShare: Ratio.nullable(),
  }).optional(),
})

/**
 * The bench row from a bench report (bench.ts `BenchReport`), or undefined,
 * which the scorecard shows as not measured (a failing row): no report, an
 * unreadable or truncated one, a run on another corpus than the confirmed
 * `corpusFile` (sha256 pinned), a run with a failed job, or a run that was
 * not one volley configuration beside the old reviewer (no `scorecard`).
 */
export function readBenchScore(path: string, corpusFile: string): BenchScore | undefined {
  try {
    if (!existsSync(path) || !existsSync(corpusFile)) return undefined
    const parsed = BenchLatestSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    if (!parsed.success || !parsed.data.complete) return undefined
    const corpusSha = createHash('sha256').update(readFileSync(corpusFile)).digest('hex')
    return parsed.data.corpusSha256 === corpusSha ? parsed.data.scorecard : undefined
  } catch {
    return undefined
  }
}

const ConfirmedSchema = z.array(z.object({ pr: z.number().int().positive(), fixPr: z.number().int().positive() }))

/** The operator-confirmed escapes, or undefined when none has been confirmed yet (no file). */
export function readConfirmedEscapes(path: string): ConfirmedEscape[] | undefined {
  return existsSync(path) ? ConfirmedSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) : undefined
}

/** Append one confirmed escape (a PR and the fix PR that names it); a repeat is a no-op. */
export async function confirmEscape(path: string, pr: number, fixPr: number): Promise<ConfirmedEscape[]> {
  const list = readConfirmedEscapes(path) ?? []
  if (!list.some((e) => e.pr === pr && e.fixPr === fixPr)) list.push({ pr, fixPr })
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(list, null, 2)}\n`)
  return list
}

const dayMs = (day: string, end: boolean): number => {
  const ms = Date.parse(`${day}T00:00:00Z`)
  if (Number.isNaN(ms)) throw new Error(`not a YYYY-MM-DD date: ${day}`)
  return end ? ms + DAY_MS : ms
}
const today = (): string => new Date().toISOString().slice(0, 10)

function readBaseline(path: string): z.infer<typeof BaselineSchema> {
  if (!existsSync(path)) throw new Error(`no baseline at ${path}: run rv metrics baseline first`)
  return BaselineSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

/** Skills each expert is offered, from roster.json's names (no Apps resolved: this only reads). */
function rosterSkills(): Record<string, string[]> | undefined {
  try {
    const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../../../volley/roster.json', import.meta.url)), 'utf8')) as { experts?: { name?: string; skills?: string[] }[] }
    return Object.fromEntries((raw.experts ?? []).flatMap((e) => (e.name === undefined || e.skills === undefined ? [] : [[e.name, e.skills] as const])))
  } catch { return undefined }
}

/** `rv metrics report [--since D] [--until D] [--out FILE] [--offline]`: markdown to stdout or FILE. `--offline` makes no GitHub read. */
export async function runReportCli(args: string[], paths: MetricsPaths = DEFAULT_PATHS): Promise<number> {
  const since = flag(args, '--since') ?? new Date(Date.now() - 7 * DAY_MS).toISOString().slice(0, 10)
  const until = flag(args, '--until') ?? today()
  const out = flag(args, '--out')
  const offline = args.includes('--offline')
  const window = { since: dayMs(since, false), until: dayMs(until, true) }
  const harvested = readBaseline(paths.baseline)
  const baseline = harvested.prs
  if (!existsSync(paths.store)) throw new Error(`no volley store at ${paths.store}`)
  const store = openStore(paths.store)
  try {
    const skillIndex = rosterSkills()
    const inputs: ScorecardInputs = { baselineUntil: dayMs(harvested.until, true), ...(skillIndex === undefined ? {} : { skillIndex }) }
    if (!offline) {
      const settled = store.prSettlements().filter((s) => s.settled && s.at >= window.since && s.at < window.until).map((s) => s.pr)
      const runs = new Map<number, number>()
      for (const pr of settled) runs.set(pr, await actionsRunsForPr(pr))
      const reviewed = new Set([...baseline.map((b) => b.pr), ...store.prSettlements().map((s) => s.pr)])
      inputs.actionsRuns = runs
      inputs.candidates = await escapedDefects(since, reviewed)
    }
    const confirmed = readConfirmedEscapes(paths.confirmed)
    if (confirmed !== undefined) inputs.escaped = confirmed
    const bench = readBenchScore(paths.bench, paths.benchCorpus)
    if (bench !== undefined) inputs.bench = bench
    const md = renderScorecard(scorecard(store, baseline, window, inputs))
    if (out === undefined) process.stdout.write(`${md}\n`)
    else {
      await mkdir(dirname(out), { recursive: true })
      await writeFile(out, `${md}\n`)
      process.stdout.write(`wrote ${out}\n`)
    }
    return 0
  } finally {
    store.close()
  }
}

/**
 * `rv metrics escaped --since D`: the candidate list, JSON on stdout.
 * `rv metrics escaped --confirm PR:FIXPR`: record a candidate the operator confirmed
 * (the only list the scorecard's gate row reads).
 */
export async function runEscapedCli(args: string[], paths: MetricsPaths = DEFAULT_PATHS): Promise<number> {
  const confirm = flag(args, '--confirm')
  if (confirm !== undefined) {
    const m = /^(\d+):(\d+)$/.exec(confirm)
    if (m === null) {
      process.stderr.write('usage: llamenos-fleet rv metrics escaped --confirm PR:FIXPR\n')
      return 2
    }
    process.stdout.write(`${JSON.stringify(await confirmEscape(paths.confirmed, Number(m[1]), Number(m[2])), null, 2)}\n`)
    return 0
  }
  const since = flag(args, '--since')
  if (since === undefined) {
    process.stderr.write('usage: llamenos-fleet rv metrics escaped --since YYYY-MM-DD | --confirm PR:FIXPR\n')
    return 2
  }
  dayMs(since, false)
  const reviewed = new Set<number>(existsSync(paths.baseline) ? readBaseline(paths.baseline).prs.map((b) => b.pr) : [])
  if (existsSync(paths.store)) {
    const store = openStore(paths.store)
    try { for (const s of store.prSettlements()) reviewed.add(s.pr) } finally { store.close() }
  }
  process.stdout.write(`${JSON.stringify(await escapedDefects(since, reviewed), null, 2)}\n`)
  return 0
}
