import { createReadStream, existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { gh, REPO } from '../../gh.js'
import { readAll, type RunRecord } from '../../ledger.js'
import { FLEET_DIR } from '../../paths.js'
import { addUsage, uncachedEquivalent, ZERO_USAGE, type Usage } from './usage.js'

/**
 * Reconstructs what the OLD review path cost per PR, from the local session
 * logs it left behind, because the old path never recorded usage itself. It
 * must run before the new path changes anything those logs describe.
 */

export interface BaselinePr {
  pr: number
  /** kimi review sessions measured for this PR (the gate's and the pre-PR loop's alike:
   *  both go through the same reviewer contract and are indistinguishable in the log). */
  reviewRuns: number
  /** Measured kimi usage plus `claudeFallbacks` x the median measured review (an estimate). */
  reviewUsage: Usage
  /** Ledger dispatches of the PR's item made after a FAIL verdict. */
  fixRedispatches: number
  fixUsage: Usage
  /** The worker's own revision turns answering the pre-PR advisory loop's feedback. */
  preprUsage: Usage
  actionsRuns: number
  failVerdicts: number
  /** Reviews posted as "reviewed by claude (kimi unavailable)": no transcript survives. */
  claudeFallbacks: number
}

// ---------------------------------------------------------------------------
// Log parsers
// ---------------------------------------------------------------------------

function jsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const v: unknown = JSON.parse(line)
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) out.push(v as Record<string, unknown>)
    } catch { /* a truncated tail costs one line */ }
  }
  return out
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

/** kimi's `llm` usage record -> Usage. */
function kimiUsage(v: unknown): Usage {
  const u = obj(v)
  return { input: num(u['inputOther']), cacheRead: num(u['inputCacheRead']), cacheWrite: num(u['inputCacheCreation']), output: num(u['output']) }
}

/** The numbered-file view kimi's read tool returns: `   12<TAB>text` per line. */
const stripLineNumbers = (s: string): string => s.replace(/^ *\d+\t/gm, '')

/**
 * One kimi `agents/main/wire.jsonl`. Usage is the sum of its `usage.record`
 * events (the same numbers `step.end` and the assistant message repeat, so
 * summing those too would triple-count).
 *
 * `firstPrompt` is the first user prompt. The reviewer is invoked with
 * `-p @<brief file>`, so the prompt is only a file reference and the contract
 * text exists in the log solely as the result of kimi reading that file; a
 * leading `@` reference is therefore resolved to the first tool result that
 * carries the contract (or, failing that, the first tool result).
 */
export function parseKimiWire(text: string): { usage: Usage; firstPrompt: string; turns: number } {
  let usage = ZERO_USAGE
  let turns = 0
  let firstPrompt: string | undefined
  let firstResult: string | undefined
  let contractResult: string | undefined
  for (const e of jsonLines(text)) {
    const type = e['type']
    if (type === 'usage.record') {
      usage = addUsage(usage, kimiUsage(e['usage']))
      turns++
    } else if (type === 'turn.prompt' && firstPrompt === undefined) {
      const input = e['input']
      firstPrompt = Array.isArray(input)
        ? input.map((p) => { const t = obj(p)['text']; return typeof t === 'string' ? t : '' }).join('')
        : ''
    } else if (type === 'context.append_loop_event') {
      const ev = obj(e['event'])
      if (ev['type'] !== 'tool.result') continue
      const output = obj(ev['result'])['output']
      if (typeof output !== 'string') continue
      firstResult ??= output
      if (contractResult === undefined && VERDICT_INSTRUCTION_RE.test(output)) contractResult = output
    }
  }
  let prompt = firstPrompt ?? ''
  if (prompt.startsWith('@')) {
    const resolved = contractResult ?? firstResult
    if (resolved !== undefined) prompt = stripLineNumbers(resolved)
  }
  return { usage, firstPrompt: prompt, turns }
}

/** Epoch ms of a kimi wire's `metadata` line, or undefined. */
export function kimiCreatedAt(text: string): number | undefined {
  const first = text.slice(0, text.indexOf('\n') === -1 ? undefined : text.indexOf('\n'))
  try {
    const v = obj(JSON.parse(first))['created_at']
    return typeof v === 'number' ? v : undefined
  } catch { return undefined }
}

/** The reviewer contract's final instruction (review.ts `VERDICT_CONTRACT`). */
const VERDICT_INSTRUCTION_RE = /VERDICT: PASS[\s\S]{0,40}VERDICT: FAIL/

/**
 * `## Pull request`, then the PR as `prClaimSection` renders it: a bare number,
 * a PR URL, `#N`, or `N — title`.
 */
const PR_HEADER_RE = /## Pull request\s*\n+\s*(?:\S*\/pull\/|#)?(\d+)/

/** A review session shows the contract's verdict instruction AND a PR header
 *  in its first prompt. The health-check pings quote `VERDICT: PASS` but carry no header. */
export function isReviewPrompt(firstPrompt: string): boolean {
  return VERDICT_INSTRUCTION_RE.test(firstPrompt) && PR_HEADER_RE.test(firstPrompt)
}

export function reviewPrNumber(firstPrompt: string): number | undefined {
  const m = PR_HEADER_RE.exec(firstPrompt)
  return m?.[1] === undefined ? undefined : Number(m[1])
}

function claudeUsage(v: unknown): Usage {
  const u = obj(v)
  return {
    input: num(u['input_tokens']), cacheRead: num(u['cache_read_input_tokens']),
    cacheWrite: num(u['cache_creation_input_tokens']), output: num(u['output_tokens']),
  }
}

/** Claude writes one line per content block of a message, each repeating the
 *  message's usage, so a message is counted once, by id. */
function assistantMessages(lines: Record<string, unknown>[]): { id: string; usage: Usage; index: number }[] {
  const byId = new Map<string, { id: string; usage: Usage; index: number }>()
  lines.forEach((l, index) => {
    if (l['type'] !== 'assistant') return
    const m = obj(l['message'])
    const id = typeof m['id'] === 'string' ? m['id'] : `line-${index}`
    if (!byId.has(id)) byId.set(id, { id, usage: claudeUsage(m['usage']), index })
  })
  return [...byId.values()]
}

export function parseClaudeTranscript(text: string): { usage: Usage; cwd: string; turns: number } {
  const lines = jsonLines(text)
  const msgs = assistantMessages(lines)
  const cwd = lines.map((l) => l['cwd']).find((c): c is string => typeof c === 'string') ?? ''
  return { usage: msgs.reduce((a, m) => addUsage(a, m.usage), ZERO_USAGE), cwd, turns: msgs.length }
}

/** `reviseWithWorker` (cli.ts) types this opening into the worker's own session. */
const ADVISORY_FEEDBACK = 'The non-author reviewer requested changes on this PR'

/**
 * The pre-PR advisory loop's cost on the author's side: usage of every
 * assistant message after the first advisory-feedback message the loop typed
 * into the worker's session. (The reviewer's own tokens are in kimi's log.)
 */
export function advisoryRevisionUsage(text: string): Usage {
  const lines = jsonLines(text)
  const at = lines.findIndex((l) => {
    if (l['type'] !== 'user') return false
    const c = obj(l['message'])['content']
    const s = typeof c === 'string' ? c
      : Array.isArray(c) ? c.map((p) => { const t = obj(p)['text']; return typeof t === 'string' ? t : '' }).join('') : ''
    return s.includes(ADVISORY_FEEDBACK)
  })
  if (at === -1) return ZERO_USAGE
  return assistantMessages(lines).filter((m) => m.index > at).reduce((a, m) => addUsage(a, m.usage), ZERO_USAGE)
}

/** Epoch ms of a transcript's first timestamped line, or undefined. */
export function transcriptStart(text: string): number | undefined {
  for (const l of jsonLines(text)) {
    const t = l['timestamp']
    if (typeof t === 'string') { const ms = Date.parse(t); if (!Number.isNaN(ms)) return ms }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Pure derivations
// ---------------------------------------------------------------------------

/** Dispatch times strictly after the item's first FAIL verdict: each is a NEEDS_FIX re-dispatch. */
export function fixRedispatchTimes(dispatchTimes: number[], firstFailAt: number | undefined): number[] {
  if (firstFailAt === undefined) return []
  return dispatchTimes.filter((t) => t > firstFailAt).sort((a, b) => a - b)
}

/** Component-wise median, so "the median review" is one Usage that can be charged per fallback. */
export function medianUsage(us: Usage[]): Usage {
  if (us.length === 0) return ZERO_USAGE
  const med = (xs: number[]): number => {
    const s = [...xs].sort((a, b) => a - b)
    const mid = s.length >> 1
    return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2
  }
  return {
    input: med(us.map((u) => u.input)), cacheRead: med(us.map((u) => u.cacheRead)),
    cacheWrite: med(us.map((u) => u.cacheWrite)), output: med(us.map((u) => u.output)),
  }
}

const scale = (u: Usage, k: number): Usage =>
  ({ input: u.input * k, cacheRead: u.cacheRead * k, cacheWrite: u.cacheWrite * k, output: u.output * k })

// ---------------------------------------------------------------------------
// Edges: GitHub (read-only), session logs
// ---------------------------------------------------------------------------

export interface PrFacts {
  /** Epoch ms of every posted FAIL verdict. */
  failTimes: number[]
  claudeFallbacks: number
  /** Every head sha a review was posted against. */
  heads: string[]
}

interface GhReview { body?: string | null; submitted_at?: string | null; commit_id?: string | null }
interface GhComment { body?: string | null; created_at?: string | null }

const FAIL_LINE_RE = /^VERDICT: FAIL\b/m
const FALLBACK_MARK = 'reviewed by claude (kimi unavailable)'

export function summarisePrFacts(reviews: GhReview[], comments: GhComment[]): PrFacts {
  const failTimes: number[] = []
  let claudeFallbacks = 0
  const heads = new Set<string>()
  const bodies: { body: string; at: number }[] = []
  for (const r of reviews) {
    if (r.commit_id) heads.add(r.commit_id)
    bodies.push({ body: r.body ?? '', at: Date.parse(r.submitted_at ?? '') })
  }
  for (const c of comments) bodies.push({ body: c.body ?? '', at: Date.parse(c.created_at ?? '') })
  for (const { body, at } of bodies) {
    if (FAIL_LINE_RE.test(body)) failTimes.push(at)
    if (body.includes(FALLBACK_MARK)) claudeFallbacks++
  }
  return { failTimes: failTimes.filter((t) => !Number.isNaN(t)).sort((a, b) => a - b), claudeFallbacks, heads: [...heads] }
}

// ---- shared rate limit -----------------------------------------------------
// Other fleet sessions draw on the same core limit. `gh api rate_limit` is not
// itself metered, so it is read every RATE_CHECK_EVERY calls, and the harvest
// sleeps to the reset whenever remaining is at or below RATE_FLOOR + RATE_MARGIN.
// The margin covers what can be spent between two checks: the calls themselves
// (a `--paginate` call is several requests) plus the rest of the fleet's draw.

const RATE_CHECK_EVERY = 5
const RATE_FLOOR = 1500
const RATE_MARGIN = 500
const VOLLEY_DIR = join(FLEET_DIR, 'volley')
const LOG_FILE = join(VOLLEY_DIR, 'baseline.log')
const CACHE_DIR = join(VOLLEY_DIR, 'baseline-cache')

async function logLine(msg: string): Promise<void> {
  await mkdir(VOLLEY_DIR, { recursive: true })
  await appendFile(LOG_FILE, `${new Date().toISOString()} ${msg}\n`)
}

export interface RateLimit { remaining: number; reset: number }

export interface ThrottleOptions {
  read: () => Promise<RateLimit>
  sleep: (ms: number) => Promise<void>
  log: (msg: string) => Promise<void>
  now?: () => number
  every?: number
  floor?: number
  margin?: number
}

/** Call `before()` ahead of every GitHub call; it returns the last remaining value it read. */
export function createThrottle(o: ThrottleOptions): { before: () => Promise<number | undefined> } {
  const every = o.every ?? RATE_CHECK_EVERY
  const limit = (o.floor ?? RATE_FLOOR) + (o.margin ?? RATE_MARGIN)
  const now = o.now ?? Date.now
  let calls = 0
  let remaining: number | undefined
  return {
    async before() {
      if (calls++ % every === 0) {
        const rl = await o.read()
        remaining = rl.remaining
        if (rl.remaining <= limit) {
          const waitMs = Math.max(0, rl.reset * 1000 - now()) + 5_000
          await o.log(`rate limit remaining ${rl.remaining} <= ${limit}: sleeping ${Math.round(waitMs / 1000)}s until reset`)
          await o.sleep(waitMs)
          await o.log('resumed after rate-limit reset')
          calls = 0 // re-read straight away: the window has rolled over
        }
      }
      return remaining
    },
  }
}

let lastRemaining: number | undefined
const throttle = createThrottle({
  read: async () => JSON.parse(await gh(['api', 'rate_limit', '--jq', '.resources.core'])) as RateLimit,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: logLine,
})

/** A read-only `gh` call that waits out the shared rate-limit floor first. */
export async function meteredGh(args: string[]): Promise<string> {
  lastRemaining = await throttle.before()
  return gh(args)
}

/**
 * A disk-cached value. The write is temp-file-then-rename, so a kill mid-write
 * leaves no truncated entry; a corrupt entry from any earlier cause is a miss.
 */
export async function cached<T>(dir: string, name: string, fetch: () => Promise<T>): Promise<T> {
  const file = join(dir, `${name}.json`)
  try { return JSON.parse(await readFile(file, 'utf8')) as T } catch { /* miss, or unreadable: refetch */ }
  const v = await fetch()
  await mkdir(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(v))
  await rename(tmp, file)
  return v
}

export async function ghPages<T>(path: string): Promise<T[]> {
  const out = await meteredGh(['api', '--paginate', '--slurp', path])
  return (JSON.parse(out) as T[][]).flat()
}

const readPrFacts = (pr: number): Promise<PrFacts> => cached(CACHE_DIR, `pr-${pr}`, async () => {
  const reviews = await ghPages<GhReview>(`repos/${REPO}/pulls/${pr}/reviews?per_page=100`)
  const comments = await ghPages<GhComment>(`repos/${REPO}/issues/${pr}/comments?per_page=100`)
  const head = await meteredGh(['api', `repos/${REPO}/pulls/${pr}`, '--jq', '.head.sha'])
  const facts = summarisePrFacts(reviews, comments)
  const sha = head.trim()
  return sha && !facts.heads.includes(sha) ? { ...facts, heads: [...facts.heads, sha] } : facts
})

/** Count only: `per_page=1` and the total, no timing calls. */
const countActionsRuns = (sha: string): Promise<number> => cached(CACHE_DIR, `sha-${sha}`, async () => {
  const out = await meteredGh(['api', `repos/${REPO}/actions/runs?head_sha=${sha}&per_page=1`, '--jq', '.total_count'])
  return Number(out.trim()) || 0
})

/** Workflow runs across every head a review was posted against: the scorecard's count for a PR on the new path. */
export async function actionsRunsForPr(pr: number): Promise<number> {
  let n = 0
  for (const sha of (await readPrFacts(pr)).heads) n += await countActionsRuns(sha)
  return n
}

const PROGRESS_EVERY = 25
const logProgress = (done: number, total: number): Promise<void> =>
  logLine(`${done}/${total} PRs done, rate-limit remaining ${lastRemaining ?? 'unknown'}`)

export interface SessionFile { text: string }
export interface KimiSession { createdAt: number; text: string }

const KIMI_SESSIONS_DIR = join(homedir(), '.kimi-code', 'sessions')
const CLAUDE_PROJECTS_DIR = join(homedir(), '.claude', 'projects')

async function* kimiSessions(sinceMs: number): AsyncGenerator<KimiSession> {
  if (!existsSync(KIMI_SESSIONS_DIR)) return
  for (const wd of await readdir(KIMI_SESSIONS_DIR)) {
    const wdDir = join(KIMI_SESSIONS_DIR, wd)
    for (const s of await readdir(wdDir).catch(() => [] as string[])) {
      const file = join(wdDir, s, 'agents', 'main', 'wire.jsonl')
      if (!existsSync(file)) continue
      const head = await readHead(file)
      const createdAt = kimiCreatedAt(head)
      if (createdAt === undefined || createdAt < sinceMs) continue
      yield { createdAt, text: await readFile(file, 'utf8') }
    }
  }
}

async function readHead(file: string): Promise<string> {
  const stream = createReadStream(file, { encoding: 'utf8', end: 4095 })
  let s = ''
  for await (const chunk of stream) s += String(chunk)
  return s
}

async function* claudeFleetTranscripts(): AsyncGenerator<SessionFile> {
  if (!existsSync(CLAUDE_PROJECTS_DIR)) return
  for (const slug of await readdir(CLAUDE_PROJECTS_DIR)) {
    if (!slug.includes('-llamenos-fleet-')) continue
    const dir = join(CLAUDE_PROJECTS_DIR, slug)
    for (const f of await readdir(dir)) {
      if (f.endsWith('.jsonl')) yield { text: await readFile(join(dir, f), 'utf8') }
    }
  }
}

// ---------------------------------------------------------------------------
// Harvest
// ---------------------------------------------------------------------------

export interface HarvestDeps {
  ledger: () => RunRecord[]
  kimiSessions: (sinceMs: number) => AsyncIterable<KimiSession>
  claudeTranscripts: () => AsyncIterable<SessionFile>
  prFacts: (pr: number) => Promise<PrFacts>
  actionsRuns: (sha: string) => Promise<number>
  progress?: (done: number, total: number) => Promise<void>
}

const LIVE_DEPS: HarvestDeps = {
  ledger: readAll, kimiSessions, claudeTranscripts: claudeFleetTranscripts,
  prFacts: readPrFacts, actionsRuns: countActionsRuns,
  progress: (done, total) => (done % PROGRESS_EVERY === 0 || done === total ? logProgress(done, total) : Promise.resolve()),
}

/** `YYYY-MM-DD` -> epoch ms at UTC midnight (`until` is inclusive: pass end=true). */
function dayMs(day: string, end: boolean): number {
  const ms = Date.parse(`${day}T00:00:00Z`)
  if (Number.isNaN(ms)) throw new Error(`not a YYYY-MM-DD date: ${day}`)
  return end ? ms + 86_400_000 : ms
}

const prNumber = (pr: string): number | undefined => {
  const m = /(\d+)\s*$/.exec(pr)
  return m?.[1] === undefined ? undefined : Number(m[1])
}

/** The worktree a fleet worker runs in is `<projects>/llamenos-fleet-<lane>-<item>` (cli.ts `nameFor`). */
const worktreeKey = (lane: string, itemId: string): string => `llamenos-fleet-${lane}-${itemId}`

/** The worker worktree a cwd sits in, normalised to `worktreeKey` form. Current
 *  dispatches live in `llamenos-fleet-runtime-fleet-<lane>-<item>`; older ones
 *  in `llamenos-fleet-<lane>-<item>`. */
export function worktreeOfCwd(cwd: string): string | undefined {
  const seg = cwd.split('/').find((x) => x.startsWith('llamenos-fleet-'))
  return seg?.replace(/^llamenos-fleet-runtime-fleet-/, 'llamenos-fleet-')
}

interface WorkerTranscript { start: number; usage: Usage; advisory: Usage }

export async function harvestBaseline(
  opts: { since: string; until: string },
  deps: HarvestDeps = LIVE_DEPS,
): Promise<BaselinePr[]> {
  const sinceMs = dayMs(opts.since, false)
  const untilMs = dayMs(opts.until, true)
  const inWindow = (t: number): boolean => t >= sinceMs && t < untilMs

  // kimi reviews, per PR
  const reviews = new Map<number, Usage[]>()
  for await (const s of deps.kimiSessions(sinceMs)) {
    if (!inWindow(s.createdAt)) continue
    const w = parseKimiWire(s.text)
    if (!isReviewPrompt(w.firstPrompt)) continue
    const pr = reviewPrNumber(w.firstPrompt)
    if (pr === undefined) continue
    reviews.set(pr, [...(reviews.get(pr) ?? []), w.usage])
  }
  const medianReview = medianUsage([...reviews.values()].flat())

  // ledger: item per PR, dispatch times per item
  const ledger = deps.ledger()
  const itemOfPr = new Map<number, { lane: string; itemId: string }>()
  const ledgerPrs = new Set<number>()
  /** The fleet's own FAIL: a REJECTED row is a review loop that ended without a PASS. */
  const rejectedAt = new Map<number, number[]>()
  const dispatches = new Map<string, number[]>()
  for (const r of ledger) {
    const key = worktreeKey(r.lane, r.itemId)
    if (r.outcome === 'DISPATCHED') dispatches.set(key, [...(dispatches.get(key) ?? []), r.ts])
    const pr = r.pr === undefined ? undefined : prNumber(r.pr)
    if (pr === undefined) continue
    // The join uses every ledger row (a PR can predate the window); membership uses only in-window ones.
    itemOfPr.set(pr, { lane: r.lane, itemId: r.itemId })
    if (inWindow(r.ts)) ledgerPrs.add(pr)
    if (r.outcome === 'REJECTED') rejectedAt.set(pr, [...(rejectedAt.get(pr) ?? []), r.ts])
  }

  // worker transcripts, per worktree
  const transcripts = new Map<string, WorkerTranscript[]>()
  for await (const f of deps.claudeTranscripts()) {
    const t = parseClaudeTranscript(f.text)
    const wt = worktreeOfCwd(t.cwd)
    const start = transcriptStart(f.text)
    if (wt === undefined || start === undefined) continue
    transcripts.set(wt, [...(transcripts.get(wt) ?? []), { start, usage: t.usage, advisory: advisoryRevisionUsage(f.text) }])
  }

  const prs = new Set<number>([...reviews.keys(), ...ledgerPrs])
  const out: BaselinePr[] = []
  const ordered = [...prs].sort((a, b) => a - b)
  for (const pr of ordered) {
    const facts = await deps.prFacts(pr)
    let actionsRuns = 0
    for (const sha of facts.heads) actionsRuns += await deps.actionsRuns(sha)

    const measured = reviews.get(pr) ?? []
    const item = itemOfPr.get(pr)
    const key = item === undefined ? undefined : worktreeKey(item.lane, item.itemId)
    // The gate's FAIL verdicts mostly surface as a check, not a comment, so the
    // ledger's REJECTED rows are a second source for the same fact.
    const rejected = rejectedAt.get(pr) ?? []
    const firstFail = Math.min(facts.failTimes[0] ?? Infinity, rejected[0] ?? Infinity)
    const redispatches = key === undefined ? [] : fixRedispatchTimes(dispatches.get(key) ?? [], Number.isFinite(firstFail) ? firstFail : undefined)
    const firstFix = redispatches[0]
    let fixUsage = ZERO_USAGE
    let preprUsage = ZERO_USAGE
    for (const t of key === undefined ? [] : transcripts.get(key) ?? []) {
      if (firstFix !== undefined && t.start >= firstFix) fixUsage = addUsage(fixUsage, t.usage)
      else preprUsage = addUsage(preprUsage, t.advisory)
    }
    out.push({
      pr,
      reviewRuns: measured.length,
      reviewUsage: addUsage(measured.reduce(addUsage, ZERO_USAGE), scale(medianReview, facts.claudeFallbacks)),
      fixRedispatches: redispatches.length,
      fixUsage,
      preprUsage,
      actionsRuns,
      // the two channels observe the same verdicts, so take the larger, not the sum
      failVerdicts: Math.max(facts.failTimes.length, rejected.length),
      claudeFallbacks: facts.claudeFallbacks,
    })
    await deps.progress?.(out.length, ordered.length)
  }
  return out
}

// ---------------------------------------------------------------------------
// CLI: `llamenos-fleet rv metrics baseline --since D --until D --out FILE`
// ---------------------------------------------------------------------------

export interface BaselineSummary {
  totalPrs: number
  medianReviewTokens: number
  totalFixRedispatches: number
  prsWithoutKimiSession: number
}

export function summariseBaseline(rows: BaselinePr[]): BaselineSummary {
  const tokens = rows.map((r) => uncachedEquivalent(r.reviewUsage)).sort((a, b) => a - b)
  const mid = tokens.length >> 1
  const median = tokens.length === 0 ? 0 : tokens.length % 2 === 1 ? (tokens[mid] ?? 0) : ((tokens[mid - 1] ?? 0) + (tokens[mid] ?? 0)) / 2
  return {
    totalPrs: rows.length,
    medianReviewTokens: median,
    totalFixRedispatches: rows.reduce((n, r) => n + r.fixRedispatches, 0),
    prsWithoutKimiSession: rows.filter((r) => r.reviewRuns === 0).length,
  }
}

const DEFAULT_OUT = join(VOLLEY_DIR, 'baseline.json')

export function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}

export async function runBaselineCli(args: string[]): Promise<number> {
  const since = flag(args, '--since')
  if (since === undefined) {
    process.stderr.write('usage: llamenos-fleet rv metrics baseline --since YYYY-MM-DD [--until YYYY-MM-DD] [--out FILE]\n')
    return 2
  }
  const until = flag(args, '--until') ?? new Date().toISOString().slice(0, 10)
  const out = flag(args, '--out') ?? DEFAULT_OUT
  await logLine(`start since=${since} until=${until}`)
  const rows = await harvestBaseline({ since, until })
  const summary = summariseBaseline(rows)
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, JSON.stringify({
    since, until, generatedAt: new Date().toISOString(),
    estimates: 'reviewUsage includes claudeFallbacks x the median measured kimi review (no claude transcript survives); preprUsage is the author-side revision cost only',
    summary, prs: rows,
  }, null, 2) + '\n')
  await logLine(`finished: ${JSON.stringify(summary)}`)
  process.stdout.write(`${JSON.stringify(summary)}\nwrote ${out}\n`)
  return 0
}
