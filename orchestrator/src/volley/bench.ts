/**
 * The volley's offline bench (plan Task 15, `rv bench`): a frozen corpus of
 * past PRs replayed through the old reviewer and through the volley's
 * experts, side by side, with posting disabled. Nothing here writes to
 * GitHub or triggers a workflow: expert reviews go to `fileSink`, and the old
 * arm only reads the text `invokeVerifierEngine` returns.
 *
 * The corpus (`orchestrator/volley/bench/corpus.json`) is ground truth, so
 * the operator confirms it; an agent never grades its own exam. Each PR is
 * either `clean` or carries known `defects`, each found later by a fix PR.
 * A defect is caught when a BLOCKING finding matches it (a non-blocking one
 * would not have stopped the merge; it is counted as `mentioned`), at one of
 * two levels, both reported for every arm:
 * - line level: for a `lines` defect, a finding located on the same path and
 *   side whose lines come within ±`LINE_SLACK` of the defect's; for an
 *   `evidence` defect (the diff is right but the PR's proof is vacuous), a
 *   finding whose text names the missing evidence (any pattern,
 *   case-insensitive; line overlap does not apply);
 * - path level: a line-level catch, or a finding that names the defect's path
 *   with no line within reach (no line at all, or one too far away).
 * The scorecard's gate compares path-level recall (the old reviewer cannot
 * anchor lines, so a line-level gate would favour the volley); line-level
 * recall and the line-anchored share (line catches over path catches) are
 * reported beside it as the volley's precision indicator.
 *
 * The arms:
 * - `old`: today's `fleet/review`, called as production calls it: the
 *   general reviewer (`buildReviewPrompt`) and every profile the PR's content
 *   or `-reviewer` labels require (`buildProfileReviewPrompt`), each through
 *   `invokeVerifierEngine` over stripped head and base exports. It writes no
 *   line comments, so its verdict becomes findings: one blocking
 *   pseudo-comment per `VERDICT: FAIL` reason line, located by the
 *   `path:line` references in that reason (a bare path is a path-level
 *   mention), plus each out-of-scope finding as a non-blocking one.
 *   `invokeVerifierEngine` reports no token usage, so the old arm's usage is
 *   `null` (the baseline measures it). Each run's verdict, reason and text
 *   are saved to `<out>/old/<case>/review.txt`, so the path-level catches can
 *   be audited.
 * - `expert`: one roster expert on one engine and model, run through the
 *   daemon's own path (context bundle, rendered prompt, `runJob`) on every PR
 *   the roster selects it for, with no fallback engine, so a failed run is a
 *   failure of the engine under test. Its review is posted to `fileSink`, and
 *   the anchors are read back from that dry run: a finding the poster moves
 *   to "Findings outside the diff" (or a continuation) is scored as
 *   unanchored, matched by its path and text only (path level at best, or an
 *   evidence match), and counted separately (`unanchored`).
 *
 * The scorecard's bench row (report.ts) reads `scorecard` from the latest
 * report: present only when the run is complete (no failed run) and holds
 * the old arm plus exactly one arm per roster expert, i.e. one volley
 * configuration. Volley recall is the union of its experts' catches.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, mkdirSync, renameSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { CI_DIFF_FLAGS } from '../ci.js'
import { classifyImpact } from '../impact.js'
import { FLEET_DIR, VOLLEY_DIR, VOLLEY_JOBS_DIR } from '../paths.js'
import { fleetRuntimeRoot } from '../provenance.js'
import {
  DEFAULT_MAX_TURNS, DEFAULT_TIMEOUT_MS, HIGH_IMPACT_MAX_TURNS, HIGH_IMPACT_TIMEOUT_MS,
  OUT_OF_SCOPE_HEADING_RE, SECTION_END_RE,
  buildReviewPrompt, exportReviewSnapshot, invokeVerifierEngine, outOfScopeFindings, parseVerdict, requiredAdditionalReviewers, stripReviewerControlFiles,
  type EngineRun, type PrClaim, type ReviewSnapshot,
} from '../review.js'
import { AGENT_REGISTRY_DIR, buildProfileReviewPrompt, isReviewerLabel, resolveReviewerLabel, type ReviewerResolution } from '../specialist.js'
import type { VerifyReport } from '../verify.js'
import { writeContext } from './context.js'
import { credentialLeak } from './credential-scan.js'
import { loginSecrets } from './logins.js'
import { packRootCache, productionHost, productionRoster, selectedByFor } from './daemon.js'
import { localRepo } from './host-git.js'
import { HARNESS_REFUSED, runJob, type JobResult, type JobSpec } from './harness.js'
import type { VolleyRepo } from './host-git.js'
import type { BenchScore } from './metrics/report.js'
export { BENCH_CORPUS_FILE } from './metrics/report.js'
import { addUsage, uncachedEquivalent, ZERO_USAGE, type Usage } from './metrics/usage.js'
import { diffLinesOf, fileSink, postReview, type DiffFile, type Side } from './poster.js'
import { isBlocking, ReviewResult, type CComment } from './protocol.js'
import { DIFF_ARGS, git } from './rangediff.js'
import { VOLLEY_ENGINES, selectExperts, type Expert, type VolleyEngine } from './roster.js'
import { readSkillLock, renderPrompt, type SkillLock } from './skills.js'

/** Where each run's report and dry runs go, one directory per run. */
export const BENCH_RUNS_DIR = join(VOLLEY_DIR, 'bench')
/**
 * The bench's own clone, kept apart from the daemon's. It lives beside
 * `FLEET_DIR`, not inside it: a job worktree's gitdir is bound read-only into
 * the sandbox, and the sandbox refuses any mount inside `FLEET_DIR`.
 */
export const BENCH_REPO_DIR = join(dirname(FLEET_DIR), '.llamenos-volley-bench', 'repo')
/**
 * Where the bench takes its commits from by default: the checkout this code
 * runs from (`orchestrator/src/volley/` is three levels below its root), so no
 * machine's directory layout is written into the source. `--repo-source` names
 * another clone.
 */
export const BENCH_REPO_SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** How far (in lines, either side) a finding may sit from a defect's lines and still match it. */
export const LINE_SLACK = 10

// ---------------------------------------------------------------------------
// The corpus
// ---------------------------------------------------------------------------

const Sha = z.string().regex(/^[0-9a-f]{40}$/, 'a full 40-character commit sha')
const LineNo = z.number().int().positive()
const Pattern = z.string().min(1).refine((p) => {
  try {
    new RegExp(p, 'i')
    return true
  } catch {
    return false
  }
}, 'not a valid regular expression')

const LineMatch = z.strictObject({
  kind: z.literal('lines'),
  path: z.string().min(1),
  /** The diff side the lines are on: RIGHT (head) unless the defect is a removed line. */
  side: z.enum(['LEFT', 'RIGHT']).default('RIGHT'),
  start: LineNo,
  end: LineNo,
}).refine((m) => m.start <= m.end, 'start must not exceed end')

const EvidenceMatch = z.strictObject({
  kind: z.literal('evidence'),
  /** Case-insensitive patterns; a blocking finding whose text matches any names the missing evidence. */
  patterns: z.array(Pattern).min(1),
})

export const BenchDefect = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** The PR that fixed it; absent for a synthetic case. */
  fixPr: z.number().int().positive().optional(),
  summary: z.string().min(1),
  /** A security or crypto defect: the scorecard gate fails when the volley misses one the old reviewer caught. */
  critical: z.boolean(),
  /** Any one match catches it. */
  match: z.array(z.union([LineMatch, EvidenceMatch])).min(1),
})
export type BenchDefect = z.infer<typeof BenchDefect>

export const BenchPr = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** The GitHub PR; absent for a synthetic case. */
  pr: z.number().int().positive().optional(),
  kind: z.enum(['defect', 'clean']),
  title: z.string(),
  body: z.string(),
  author: z.string().min(1),
  labels: z.array(z.string()).default([]),
  lane: z.string().optional(),
  /** The linked issue (the brief), as the daemon would show it. */
  briefIssue: z.number().int().positive().optional(),
  briefBody: z.string().default(''),
  base: Sha,
  /** The judged head. A synthetic case gives `patch` instead. */
  head: Sha.optional(),
  /** A synthetic case: a patch file (relative to the corpus file) applied to `base` makes the head. */
  patch: z.string().min(1).optional(),
  defects: z.array(BenchDefect).default([]),
}).refine((p) => (p.head === undefined) !== (p.patch === undefined), 'give exactly one of head and patch')
  .refine((p) => p.patch === undefined || p.pr === undefined, 'a synthetic (patch) case has no PR number')
  .refine((p) => (p.kind === 'defect') === (p.defects.length > 0), 'a defect PR lists its defects; a clean PR lists none')
export type BenchPr = z.infer<typeof BenchPr>

export const CorpusSchema = z.strictObject({
  version: z.literal(1),
  description: z.string().optional(),
  prs: z.array(BenchPr).min(1),
}).refine((c) => new Set(c.prs.map((p) => p.id)).size === c.prs.length, 'duplicate PR id')
  .refine((c) => {
    const ids = c.prs.flatMap((p) => p.defects.map((d) => d.id))
    return new Set(ids).size === ids.length
  }, 'duplicate defect id')

/** A parsed corpus, the directory its patch files are relative to, and the sha256 of its file (the report pins it). */
export interface BenchCorpus { prs: BenchPr[]; dir: string; sha256: string }

export function loadCorpus(file: string): BenchCorpus {
  const bytes = readFileSync(file)
  const parsed = CorpusSchema.safeParse(JSON.parse(bytes.toString('utf8')))
  if (!parsed.success) throw new Error(`invalid bench corpus ${file}: ${z.prettifyError(parsed.error)}`)
  return { prs: parsed.data.prs, dir: dirname(resolve(file)), sha256: sha256(bytes) }
}

// ---------------------------------------------------------------------------
// Arms
// ---------------------------------------------------------------------------

export type BenchArm = { kind: 'old' } | { kind: 'expert'; expert: string; engine: VolleyEngine; model?: string }

export const armId = (a: BenchArm): string => a.kind === 'old' ? 'old' : `${a.expert}@${a.engine}${a.model === undefined ? '' : `:${a.model}`}`

/** `old` or `<expert>@<engine>[:<model>]`. */
export function parseArm(s: string): BenchArm {
  if (s === 'old') return { kind: 'old' }
  const m = /^([a-z][a-z0-9-]*)@([a-z]+)(?::([A-Za-z0-9._-]+))?$/.exec(s)
  const engine = m?.[2]
  if (m === null || engine === undefined || !(VOLLEY_ENGINES as readonly string[]).includes(engine)) {
    throw new Error(`not a bench arm: ${s} (old, or <expert>@<engine>[:<model>] with engine one of ${VOLLEY_ENGINES.join(', ')})`)
  }
  return { kind: 'expert', expert: m[1] ?? '', engine: engine as VolleyEngine, ...(m[3] === undefined ? {} : { model: m[3] }) }
}

// ---------------------------------------------------------------------------
// Findings and matching
// ---------------------------------------------------------------------------

export interface BenchLocation { path: string; side: Side; start: number; end: number }

/**
 * One scored finding: an expert comment, or one of the old arm's
 * pseudo-comments. `locations` carry lines (an inline anchor, or a
 * `path:line` reference); `paths` are mentions with no line (an unanchored
 * finding's file, a bare path in a FAIL reason).
 */
export interface BenchFinding { blocking: boolean; text: string; locations: BenchLocation[]; paths: string[]; unanchored?: boolean }

export type MatchLevel = 'line' | 'path'

/**
 * A path a finding names, resolved against the PR's changed files: itself
 * when it is one; else the one changed file it is a path-boundary suffix of
 * (a basename, or `dir/file.ts`); else, when no changed file or several
 * match, the mention unchanged (it can then only match a defect path
 * exactly). Never a substring match. Both arms go through this one rule.
 */
export function resolvePath(mention: string, changed: readonly string[]): string {
  if (changed.includes(mention)) return mention
  const hits = changed.filter((f) => f.endsWith(`/${mention}`))
  return hits.length === 1 ? (hits[0] ?? mention) : mention
}

/** `f` with every path it names resolved against `changed` (`resolvePath`). */
export function resolveFinding(f: BenchFinding, changed: readonly string[]): BenchFinding {
  return {
    ...f,
    locations: f.locations.map((l) => ({ ...l, path: resolvePath(l.path, changed) })),
    paths: [...new Set(f.paths.map((p) => resolvePath(p, changed)))],
  }
}

/**
 * How `f` matches `d` (blocking or not): at line level, path level, or not
 * at all. An evidence match is path level: it names what is missing, never
 * where.
 */
export function matchDefect(f: BenchFinding, d: BenchDefect): MatchLevel | undefined {
  let level: MatchLevel | undefined
  for (const m of d.match) {
    if (m.kind === 'evidence') {
      if (m.patterns.some((p) => new RegExp(p, 'i').test(f.text))) level = 'path'
      continue
    }
    if (f.locations.some((l) => l.path === m.path && l.side === m.side && l.start - LINE_SLACK <= m.end && l.end + LINE_SLACK >= m.start)) return 'line'
    if (f.locations.some((l) => l.path === m.path) || f.paths.includes(m.path)) level = 'path'
  }
  return level
}

/** The poster's inline anchors, read back from a `fileSink` review request. */
interface PostedAnchor { path: string; side: Side; start: number; end: number }

/** The inline comments of the review request `fileSink` wrote under `dir`. */
export function postedAnchors(dir: string): PostedAnchor[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('-review.json'))
  if (files.length !== 1) throw new Error(`bench: expected one review request in ${dir}, found ${files.length}`)
  const req = JSON.parse(readFileSync(join(dir, files[0] ?? ''), 'utf8')) as { body: string }
  const payload = JSON.parse(req.body) as { comments?: { path: string; line: number; side: Side; start_line?: number }[] }
  return (payload.comments ?? []).map((c) => ({ path: c.path, side: c.side, start: c.start_line ?? c.line, end: c.line }))
}

/**
 * An expert review's comments as findings, anchored where the poster put
 * them inline (`posted`, in the result's order) and unanchored otherwise.
 */
export function expertFindings(result: ReviewResult, posted: readonly PostedAnchor[]): BenchFinding[] {
  const left = [...posted]
  return result.comments.map((c) => {
    const cc: CComment = { label: c.label, decorations: c.decorations, subject: c.subject, body: c.body }
    const start = c.line ?? c.startLine
    const end = c.line ?? c.endLine
    const i = left.findIndex((a) => a.path === c.path && a.side === c.side && a.start === start && a.end === end)
    const anchor = i === -1 ? undefined : left.splice(i, 1)[0]
    const text = `${c.subject}\n${c.body}`
    return anchor === undefined
      ? {
          blocking: isBlocking(cc), text, locations: [], unanchored: true,
          // Unanchored: its path and the paths its text names, at path level only.
          paths: [...new Set([...(c.path === undefined ? [] : [c.path]), ...pathMentions(text), ...locationRefs(text).map((l) => l.path)])],
        }
      : { blocking: isBlocking(cc), text, locations: [anchor], paths: [] }
  })
}

const PATH = String.raw`(?:[\w.@-]+\/)*[\w@-][\w.@-]*\.[A-Za-z][A-Za-z0-9]*`

/** `path:line` and `path:start-end` references (a path with an extension), as RIGHT-side locations. */
export function locationRefs(text: string): BenchLocation[] {
  const out: BenchLocation[] = []
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w./-])(${PATH}):(\d+)(?:\s*[-–]\s*(\d+))?`, 'g'))) {
    const start = Number(m[2])
    const end = m[3] === undefined ? start : Math.max(start, Number(m[3]))
    if (start > 0) out.push({ path: m[1] ?? '', side: 'RIGHT', start, end })
  }
  return out
}

/** Paths named with no line (`path` not followed by `:<line>`). */
export function pathMentions(text: string): string[] {
  return [...new Set([...text.matchAll(new RegExp(String.raw`(?<![\w./-])(${PATH})(?![\w/-]|\.[\w/]|:\d)`, 'g'))].map((m) => m[1] ?? ''))]
}

const FAIL_LINE = /^VERDICT: FAIL\b/
/**
 * The review text without its out-of-scope section and verdict lines. The
 * section's start and end are review.ts's own patterns (`outOfScopeFindings`
 * reads the section with them), so both parsers agree on where it is.
 */
function inScopeText(text: string): string {
  const kept: string[] = []
  let skipping = false
  for (const line of text.split('\n')) {
    if (OUT_OF_SCOPE_HEADING_RE.test(line)) {
      skipping = true
      continue
    }
    if (skipping && SECTION_END_RE.test(line)) skipping = false
    if (!skipping && !line.startsWith('VERDICT:')) kept.push(line)
  }
  return kept.join('\n')
}

/**
 * The old reviewer's run as findings. It writes prose, not line comments, so
 * for a FAIL each `VERDICT: FAIL` reason line becomes one blocking
 * pseudo-comment located by the references in that reason AND by every
 * `path:line` in the review body outside the out-of-scope section (the safe
 * direction: it can only credit the old reviewer more) (`path:line` as locations,
 * bare paths as path-level mentions). Each out-of-scope finding becomes a
 * non-blocking one. A PASS or UNREADABLE run blocks nothing.
 */
export function oldArmFindings(text: string): BenchFinding[] {
  const out: BenchFinding[] = []
  if (parseVerdict(text) === 'FAIL') {
    const body = inScopeText(text)
    for (const line of text.split('\n').map((l) => l.trimEnd()).filter((l) => FAIL_LINE.test(l))) {
      const reason = line.replace(/^VERDICT: FAIL\s*(?:—|-{1,2})?\s*/, '')
      out.push({
        blocking: true, text: `${reason}\n${body}`,
        locations: [...locationRefs(reason), ...locationRefs(body)],
        paths: [...new Set([...pathMentions(reason), ...pathMentions(body)])],
      })
    }
  }
  for (const f of outOfScopeFindings(text)) out.push({ blocking: false, text: f, locations: locationRefs(f), paths: pathMentions(f) })
  return out
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface BenchPrResult {
  id: string
  pr?: number
  kind: BenchPr['kind']
  status: 'reviewed' | 'not-selected' | 'failed'
  /** Why it failed, or why the expert was not selected. */
  reason?: string
  /** The old arm's verdict, or the expert review's state. */
  verdict?: string
  findings: number
  blocking: number
  /** Findings the poster could not anchor inline (expert arms; 0 for the old arm). */
  unanchored: number
  /** Defect ids a blocking finding matched at line level. */
  caught: string[]
  /** Defect ids a blocking finding matched at path level or better (a superset of `caught`). */
  caughtPath: string[]
  /** Defect ids only a non-blocking finding matched, at either level. */
  mentioned: string[]
  usage: Usage | null
  wallMs: number
}

export interface Recall { caught: number; total: number; value: number | null }

export interface BenchArmReport {
  arm: string
  spec: BenchArm
  prs: BenchPrResult[]
  /** Over every defect in the corpus, at line level (the scorecard's measure) and at path level. */
  recall: { line: Recall; path: Recall }
  /** Of the defects this arm caught at path level, the fraction it caught with a line anchor (null when it caught none). */
  lineAnchoredShare: number | null
  /** Findings the poster could not anchor inline, over every reviewed PR. */
  unanchored: number
  /** Findings per reviewed PR. */
  commentsPerPr: number | null
  /** The noise proxy: blocking findings on clean PRs. */
  cleanBlocking: { comments: number; prs: number; perPr: number | null }
  /** `null` for the old arm (`invokeVerifierEngine` reports none). */
  usage: Usage | null
  uncachedEquivalent: number | null
  wallMs: number
  reviewed: number
  failed: number
  notSelected: number
}

export interface BenchReport {
  version: 1
  /** sha256 of the corpus file: the scorecard reads a report only for the confirmed corpus. */
  corpusSha256: string
  /** sha256 of the roster the experts ran from (its canonical JSON). */
  rosterSha256: string
  startedAt: string
  finishedAt: string
  corpus: { prs: number; defects: number; critical: number; clean: number }
  arms: BenchArmReport[]
  /** No run failed. */
  complete: boolean
  /**
   * Present only for a complete run of the old arm plus one arm per roster
   * expert: the scorecard's bench row. Its gate compares PATH-level recall,
   * the volley's experts' union against the old arm (the old reviewer cannot
   * anchor lines, so a line-level gate would favour the volley); line-level
   * recall and the line-anchored share ride beside it as the volley's
   * precision indicator.
   */
  scorecard?: BenchScore
  /** Why `scorecard` is absent. */
  scorecardNote?: string
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export interface BenchDeps {
  roster: readonly Expert[]
  /** A clone holding (or able to fetch through `repo.ensure`) every corpus sha. */
  repoDir: string
  repo: Pick<VolleyRepo, 'ensure' | 'addWorktree' | 'removeWorktree'>
  runJob(spec: JobSpec): Promise<JobResult>
  packRoot(): Promise<string>
  writeContext: typeof writeContext
  renderPrompt: typeof renderPrompt
  /** review.ts `invokeVerifierEngine`, as-is in production. */
  invokeVerifier: typeof invokeVerifierEngine
  /** specialist.ts `resolveReviewerLabel` against the agent registry. */
  resolveProfile(name: string): Promise<ReviewerResolution>
  /** Where job roots go (private, 0700). */
  jobsDir: string
  /** Live secret values the old arm's saved text must not hold (default: the volley's login tokens). */
  secrets?: () => readonly string[]
  now(): number
  log(line: string): void
}

export interface BenchOptions { corpus: BenchCorpus; arms: readonly BenchArm[]; out: string }

/** What one PR is, once its head exists locally. */
interface PreparedPr {
  spec: BenchPr
  head: string
  /** For selection and the bundle. */
  files: { path: string; changes: number }[]
  /** For `diffLinesOf`. */
  diffFiles: DiffFile[]
  /** The diff the old reviewer reads (CI's `base...head`). */
  ciDiff: string
  addedLines: number
}

const UTF8 = new TextDecoder('utf-8', { fatal: true })
const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
/** `DIFF_ARGS` that turn on patch output alongside any other format; the counts are read without them. */
const patchFormatArg = (a: string): boolean => a === '--binary' || a.startsWith('--unified') || a.startsWith('--inter-hunk-context')

/** The head of a synthetic case: `base` plus the patch, as a commit with a fixed identity and date (so its sha is stable). */
export async function syntheticHead(repoDir: string, base: string, patchFile: string, message: string): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), 'rv-bench-index-'))
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    GIT_INDEX_FILE: join(scratch, 'index'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LEFTHOOK: '0',
    GIT_AUTHOR_NAME: 'rv bench', GIT_AUTHOR_EMAIL: 'bench@volley.invalid', GIT_AUTHOR_DATE: '2026-12-03T00:00:00Z',
    GIT_COMMITTER_NAME: 'rv bench', GIT_COMMITTER_EMAIL: 'bench@volley.invalid', GIT_COMMITTER_DATE: '2026-12-03T00:00:00Z',
  }
  const run = (args: readonly string[]): Promise<string> => new Promise((ok, fail) => {
    execFile('git', ['-C', repoDir, '-c', 'core.hooksPath=/dev/null', ...args], { env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err === null) ok(stdout.trim())
      else fail(new Error(`bench: git ${args[0] ?? ''} failed for the synthetic head: ${stderr || err.message}`))
    })
  })
  try {
    await run(['read-tree', base])
    await run(['apply', '--cached', '--whitespace=nowarn', patchFile])
    const tree = await run(['write-tree'])
    return await run(['commit-tree', tree, '-p', base, '-m', message])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function prepare(p: BenchPr, corpus: BenchCorpus, d: BenchDeps): Promise<PreparedPr> {
  await d.repo.ensure(p.pr, [p.base, ...(p.head === undefined ? [] : [p.head])])
  const head = p.head ?? await syntheticHead(d.repoDir, p.base, join(corpus.dir, p.patch ?? ''), p.title)
  const range = `${p.base}...${head}`
  const numstat = UTF8.decode(await git(d.repoDir, [...DIFF_ARGS.filter((a) => !patchFormatArg(a)), '--numstat', '-z', range, '--'])).split('\0').filter((x) => x !== '')
  const files: PreparedPr['files'] = []
  let addedLines = 0
  for (const row of numstat) {
    const [added = '-', deleted = '-', path = ''] = row.split('\t')
    const a = added === '-' ? 0 : Number(added)
    files.push({ path, changes: a + (deleted === '-' ? 0 : Number(deleted)) })
    addedLines += a
  }
  const diffFiles: DiffFile[] = []
  for (const f of files) {
    const text = (await git(d.repoDir, [...DIFF_ARGS, range, '--', f.path])).toString('utf8')
    const hunk = text.search(/^@@ /m)
    const status = /^deleted file mode /m.test(text) ? 'removed' : /^new file mode /m.test(text) ? 'added' : 'modified'
    diffFiles.push({ path: f.path, status, ...(hunk === -1 ? {} : { patch: text.slice(hunk) }) })
  }
  const ciDiff = (await git(d.repoDir, ['diff', ...CI_DIFF_FLAGS, range])).toString('utf8')
  return { spec: p, head, files, diffFiles, ciDiff, addedLines }
}

/** Score one arm's findings on one PR. */
function score(p: PreparedPr, raw: readonly BenchFinding[]): Pick<BenchPrResult, 'findings' | 'blocking' | 'unanchored' | 'caught' | 'caughtPath' | 'mentioned'> {
  const changed = p.files.map((f) => f.path)
  const findings = raw.map((f) => resolveFinding(f, changed))
  const level = (d: BenchDefect, blocking: boolean): MatchLevel | undefined => {
    const levels = findings.filter((f) => f.blocking || !blocking).map((f) => matchDefect(f, d))
    return levels.includes('line') ? 'line' : levels.includes('path') ? 'path' : undefined
  }
  const { defects } = p.spec
  const caught = defects.filter((d) => level(d, true) === 'line').map((d) => d.id)
  const caughtPath = defects.filter((d) => level(d, true) !== undefined).map((d) => d.id)
  const mentioned = defects.filter((d) => !caughtPath.includes(d.id) && level(d, false) !== undefined).map((d) => d.id)
  return {
    findings: findings.length, blocking: findings.filter((f) => f.blocking).length, unanchored: findings.filter((f) => f.unanchored === true).length,
    caught, caughtPath, mentioned,
  }
}

const base = (p: PreparedPr): Pick<BenchPrResult, 'id' | 'pr' | 'kind'> => ({ id: p.spec.id, ...(p.spec.pr === undefined ? {} : { pr: p.spec.pr }), kind: p.spec.kind })
const nothing = { findings: 0, blocking: 0, unanchored: 0, caught: [], caughtPath: [], mentioned: [] }
/** The number a synthetic case (no PR) is bundled and dry-run posted under: the poster refuses a non-positive one. */
export const SYNTHETIC_PR_NUMBER = 999_999
const prNumberOf = (p: BenchPr): number => p.pr ?? SYNTHETIC_PR_NUMBER
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 2000)

/**
 * The old reviewer's text for one case, kept so its path-level catch can be
 * audited: per run, the verdict, the VERDICT reason and its whole text. Held
 * to the credential rule the expert sink applies (`credentialLeak`), but
 * withheld rather than refused: the run is still scored.
 */
function oldReviewRecord(runs: readonly EngineRun[], names: readonly string[], secrets: readonly string[]): string {
  return runs.map((r, i) => {
    const header = `## run ${i + 1}: ${names[i] ?? 'general'}`
    if (!r.reached) return `${header}\nverdict: NOT REACHED (${r.failureKind ?? 'engine-unavailable'})\n`
    const leak = credentialLeak(r.assistantText, secrets)
    if (leak !== undefined) return `${header}\nverdict: ${parseVerdict(r.assistantText)}\n[withheld: ${leak}]\n`
    const reason = r.assistantText.split('\n').filter((l) => l.startsWith('VERDICT:')).map((l) => l.replace(/^VERDICT:\s*(?:PASS|FAIL)?\s*(?:—|-{1,2})?\s*/, '')).join(' / ')
    return `${header}\nverdict: ${parseVerdict(r.assistantText)}\nreason: ${reason}\n\n${r.assistantText}\n`
  }).join('\n')
}

/** The old reviewer on one PR: the general review plus each required profile, as `fleet/review` runs them. */
async function runOld(p: PreparedPr, d: BenchDeps, outDir: string): Promise<BenchPrResult> {
  const started = d.now()
  const changedFiles = p.files.map((f) => f.path)
  const { impact, reasons } = classifyImpact(changedFiles, p.addedLines)
  // What production hands the prompt: `secondOpinion` runs only on a passed
  // verify report (its reasons are then empty), and `buildReviewPrompt` reads
  // only the changed files and the impact classification, computed here
  // exactly as verify.ts does. Running the mechanical verify itself (the
  // PR's tests) would change nothing the reviewer is shown.
  const report: VerifyReport = { passed: true, reasons: [], changedFiles, addedLines: p.addedLines, impact, impactReasons: reasons }
  const claim: PrClaim = { title: p.spec.title, body: p.spec.body }
  const prRef = p.spec.pr === undefined ? p.spec.id : String(p.spec.pr)
  const snapshots: ReviewSnapshot[] = []
  try {
    const head = await exportReviewSnapshot(d.repoDir, p.head)
    snapshots.push(head)
    const baseTree = await exportReviewSnapshot(d.repoDir, p.spec.base)
    snapshots.push(baseTree)
    await stripReviewerControlFiles(head.dir)
    await stripReviewerControlFiles(baseTree.dir)
    const high = impact === 'high'
    const runs: EngineRun[] = [await d.invokeVerifier({
      authorEngine: 'claude', exportDir: head.dir, baseDir: baseTree.dir, diff: p.ciDiff,
      brief: (parts) => buildReviewPrompt(prRef, parts, report, head.dir, baseTree.dir, claim),
      pr: prRef, changedFiles,
      maxTurns: high ? HIGH_IMPACT_MAX_TURNS : DEFAULT_MAX_TURNS, timeoutMs: high ? HIGH_IMPACT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS,
    })]
    const wanted = [...new Set([...p.spec.labels.filter(isReviewerLabel), ...requiredAdditionalReviewers(changedFiles, `${p.spec.title}\n\n${p.spec.body}`)])].sort()
    const names = ['general', ...wanted]
    for (const name of wanted) {
      const resolved = await d.resolveProfile(name)
      if (!resolved.ok) throw new Error(`profile ${name} cannot be run: ${resolved.reason}`)
      runs.push(await d.invokeVerifier({
        authorEngine: 'claude', exportDir: head.dir, baseDir: baseTree.dir, diff: p.ciDiff,
        brief: (parts) => buildProfileReviewPrompt(resolved.profile, prRef, parts, changedFiles, head.dir, claim, baseTree.dir),
        maxTurns: HIGH_IMPACT_MAX_TURNS, timeoutMs: HIGH_IMPACT_TIMEOUT_MS,
      }))
    }
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'review.txt'), oldReviewRecord(runs, names, (d.secrets ?? loginSecrets)()))
    const findings = runs.flatMap((r) => (r.reached ? oldArmFindings(r.assistantText) : []))
    const verdicts = runs.map((r) => (r.reached ? parseVerdict(r.assistantText) : `NOT REACHED (${r.failureKind ?? 'engine-unavailable'})`))
    const unreached = runs.filter((r) => !r.reached)
    return {
      ...base(p), ...score(p, findings),
      status: unreached.length > 0 ? 'failed' : 'reviewed',
      ...(unreached.length > 0 ? { reason: unreached.map((r) => r.failureKind ?? 'engine-unavailable').join(', ') } : {}),
      verdict: verdicts.join(' / '), usage: null, wallMs: d.now() - started,
    }
  } catch (e) {
    return { ...base(p), ...nothing, status: 'failed', reason: errorText(e), usage: null, wallMs: d.now() - started }
  } finally {
    for (const s of snapshots) await s.cleanup().catch(() => undefined)
  }
}

/** The roster expert as the arm runs it: the arm's engine and model, no fallback. */
function armExpert(expert: Expert, arm: Extract<BenchArm, { kind: 'expert' }>): Expert {
  const { fallback: _f, model: _m, ...rest } = expert
  const model = arm.model ?? (arm.engine === expert.engine ? expert.model : undefined)
  return { ...rest, engine: arm.engine, ...(model === undefined ? {} : { model }) }
}

/** One expert arm on one PR, through the daemon's job path, posting to `fileSink` under `sinkDir`. */
async function runExpert(p: PreparedPr, arm: Extract<BenchArm, { kind: 'expert' }>, d: BenchDeps, sinkDir: string): Promise<BenchPrResult> {
  const roster = d.roster.find((e) => e.name === arm.expert)
  if (roster === undefined) throw new Error(`bench: ${arm.expert} is not a roster expert`)
  const selection = selectExperts({
    author: p.spec.author, labels: p.spec.labels, body: `${p.spec.title}\n\n${p.spec.body}`, files: p.files,
    isRelease: false, commits: undefined, headSha: p.head,
  }, d.roster)
  if (!selection.experts.includes(arm.expert)) {
    return { ...base(p), ...nothing, status: 'not-selected', reason: selection.exemption ?? 'not selected by its globs', usage: null, wallMs: 0 }
  }
  const expert = armExpert(roster, arm)
  const started = d.now()
  mkdirSync(d.jobsDir, { recursive: true, mode: 0o700 })
  const jobRoot = mkdtempSync(join(d.jobsDir, `bench-${p.spec.id}-${arm.expert}-`))
  chmodSync(jobRoot, 0o700)
  const worktree = join(jobRoot, 'worktree')
  let worktreeAdded = false
  try {
    for (const sub of ['cwd', 'in', 'out']) mkdirSync(join(jobRoot, sub), { mode: 0o700 })
    await d.repo.addWorktree(worktree, p.head)
    worktreeAdded = true
    const packDir = join(jobRoot, 'pack')
    cpSync(await d.packRoot(), packDir, { recursive: true })
    const contextPath = join(jobRoot, 'in', 'context.md')
    await d.writeContext({
      pr: {
        number: prNumberOf(p.spec), base: p.spec.base, head: p.head, briefBody: p.spec.briefBody, body: p.spec.body,
        ...(p.spec.briefIssue === undefined ? {} : { briefIssue: p.spec.briefIssue }),
      },
      expert, selectedBy: selectedByFor(expert, { labels: p.spec.labels, files: p.files }), worktree, out: contextPath,
    })
    const prompt = d.renderPrompt('review', expert, packDir, { contextPath, packDir, engine: expert.engine })
    const result = await d.runJob({
      kind: 'review', pr: prNumberOf(p.spec), expert, engine: expert.engine, ...(expert.model === undefined ? {} : { model: expert.model }),
      jobRoot, worktree, packDir, contextPath, resultPath: join(jobRoot, 'out', 'result.json'), prompt, turnCap: expert.turnCap.review,
    })
    const wallMs = d.now() - started
    if (!result.ok) return { ...base(p), ...nothing, status: 'failed', reason: `${result.reason}: ${result.detail.slice(0, 500)}`, usage: result.usage, wallMs }
    const review = ReviewResult.parse(result.result)
    const posted = await postReview({
      pr: prNumberOf(p.spec), expert: expert.name, head: p.head, result: review, diffLines: diffLinesOf(p.diffFiles), openFromExpert: 0,
    }, fileSink(sinkDir, d.roster), (line) => d.log(line))
    return { ...base(p), ...score(p, expertFindings(review, postedAnchors(sinkDir))), status: 'reviewed', verdict: posted.event, usage: result.usage, wallMs }
  } catch (e) {
    return { ...base(p), ...nothing, status: 'failed', reason: errorText(e), usage: null, wallMs: d.now() - started }
  } finally {
    if (worktreeAdded) await d.repo.removeWorktree(worktree).catch((e: unknown) => d.log(`bench: worktree removal: ${errorText(e)}`))
    rmSync(jobRoot, { recursive: true, force: true })
  }
}

function summarise(arm: BenchArm, prs: BenchPrResult[], corpus: readonly BenchPr[]): BenchArmReport {
  const total = corpus.reduce((n, p) => n + p.defects.length, 0)
  const recall = (caught: number): Recall => ({ caught, total, value: total === 0 ? null : caught / total })
  const lineCaught = prs.reduce((n, r) => n + r.caught.length, 0)
  const pathCaught = prs.reduce((n, r) => n + r.caughtPath.length, 0)
  const reviewed = prs.filter((r) => r.status === 'reviewed')
  const clean = reviewed.filter((r) => r.kind === 'clean')
  const cleanComments = clean.reduce((n, r) => n + r.blocking, 0)
  const usages = prs.flatMap((r) => (r.usage === null ? [] : [r.usage]))
  const usage = arm.kind === 'old' ? null : usages.reduce(addUsage, ZERO_USAGE)
  return {
    arm: armId(arm), spec: arm, prs,
    recall: { line: recall(lineCaught), path: recall(pathCaught) },
    lineAnchoredShare: lineShare(lineCaught, pathCaught),
    unanchored: reviewed.reduce((n, r) => n + r.unanchored, 0),
    commentsPerPr: reviewed.length === 0 ? null : reviewed.reduce((n, r) => n + r.findings, 0) / reviewed.length,
    cleanBlocking: { comments: cleanComments, prs: clean.length, perPr: clean.length === 0 ? null : cleanComments / clean.length },
    usage, uncachedEquivalent: usage === null ? null : uncachedEquivalent(usage),
    wallMs: prs.reduce((n, r) => n + r.wallMs, 0),
    reviewed: reviewed.length, failed: prs.filter((r) => r.status === 'failed').length, notSelected: prs.filter((r) => r.status === 'not-selected').length,
  }
}

/** Line-level catches over path-level catches: how much of what was found was found on the line. */
const lineShare = (line: number, path: number): number | null => (path === 0 ? null : line / path)

/** The scorecard row, when `arms` are one complete volley configuration beside the old arm. */
function scorecardOf(arms: readonly BenchArmReport[], corpus: readonly BenchPr[], roster: readonly Expert[]): { scorecard: BenchScore } | { note: string } {
  const old = arms.find((a) => a.spec.kind === 'old')
  if (old === undefined) return { note: 'no old arm' }
  const experts = arms.filter((a) => a.spec.kind === 'expert')
  const names = experts.map((a) => (a.spec.kind === 'expert' ? a.spec.expert : ''))
  const missing = roster.filter((e) => !names.includes(e.name)).map((e) => e.name)
  if (missing.length > 0) return { note: `no arm for ${missing.join(', ')}` }
  if (new Set(names).size !== names.length) return { note: 'more than one arm for an expert (a sweep, not one configuration)' }
  if (arms.some((a) => a.failed > 0)) return { note: 'a run failed' }
  const all = corpus.flatMap((p) => p.defects)
  if (all.length === 0) return { note: 'the corpus has no defects' }
  const volleyPath = new Set(experts.flatMap((a) => a.prs.flatMap((r) => r.caughtPath)))
  const oldPath = new Set(old.prs.flatMap((r) => r.caughtPath))
  const volleyLine = new Set(experts.flatMap((a) => a.prs.flatMap((r) => r.caught)))
  const oldLine = new Set(old.prs.flatMap((r) => r.caught))
  const missedCritical = all.filter((d) => d.critical && oldPath.has(d.id) && !volleyPath.has(d.id)).length
  return {
    scorecard: {
      recall: volleyPath.size / all.length, oldRecall: oldPath.size / all.length, missedCritical,
      // Noise: blocking findings on clean PRs, the volley's summed across its experts.
      cleanBlocking: experts.reduce((n, a) => n + a.cleanBlocking.comments, 0), oldCleanBlocking: old.cleanBlocking.comments,
      lineRecall: volleyLine.size / all.length, oldLineRecall: oldLine.size / all.length,
      lineAnchoredShare: lineShare(volleyLine.size, volleyPath.size),
    },
  }
}

/** Arms the harness would refuse, or naming no roster expert, fail here before any PR runs. */
function checkArms(arms: readonly BenchArm[], roster: readonly Expert[]): void {
  if (arms.length === 0) throw new Error('bench: no arms')
  const ids = arms.map(armId)
  if (new Set(ids).size !== ids.length) throw new Error(`bench: duplicate arm in ${ids.join(', ')}`)
  for (const a of arms) {
    if (a.kind === 'old') continue
    if (!roster.some((e) => e.name === a.expert)) throw new Error(`bench: ${a.expert} is not a roster expert`)
    const refused = HARNESS_REFUSED[a.engine]
    if (refused !== undefined) throw new Error(`bench: ${armId(a)}: the harness refuses ${a.engine}: ${refused}`)
  }
}

/**
 * Replay `corpus` through each arm, PR by PR, writing each expert arm's dry
 * run under `out/<arm>/<pr id>/` and the report to `out/report.json`.
 */
export async function runBench(opts: BenchOptions, d: BenchDeps): Promise<BenchReport> {
  checkArms(opts.arms, d.roster)
  const startedAt = new Date(d.now()).toISOString()
  mkdirSync(opts.out, { recursive: true })
  const results = new Map<string, BenchPrResult[]>(opts.arms.map((a) => [armId(a), []]))
  for (const spec of opts.corpus.prs) {
    let prepared: PreparedPr
    try {
      prepared = await prepare(spec, opts.corpus, d)
    } catch (e) {
      // A PR that cannot be read fails on every arm: the run is incomplete, never silently smaller.
      for (const a of opts.arms) {
        results.get(armId(a))?.push({ id: spec.id, ...(spec.pr === undefined ? {} : { pr: spec.pr }), kind: spec.kind, ...nothing, status: 'failed', reason: errorText(e), usage: null, wallMs: 0 })
      }
      continue
    }
    for (const a of opts.arms) {
      d.log(`bench: ${spec.id} on ${armId(a)}`)
      const r = a.kind === 'old' ? await runOld(prepared, d, join(opts.out, armId(a), spec.id)) : await runExpert(prepared, a, d, join(opts.out, armId(a), spec.id))
      results.get(armId(a))?.push(r)
    }
  }
  const arms = opts.arms.map((a) => summarise(a, results.get(armId(a)) ?? [], opts.corpus.prs))
  const sc = scorecardOf(arms, opts.corpus.prs, d.roster)
  const report: BenchReport = {
    version: 1, corpusSha256: opts.corpus.sha256, rosterSha256: sha256(JSON.stringify(d.roster)), startedAt, finishedAt: new Date(d.now()).toISOString(),
    corpus: {
      prs: opts.corpus.prs.length,
      defects: opts.corpus.prs.reduce((n, p) => n + p.defects.length, 0),
      critical: opts.corpus.prs.reduce((n, p) => n + p.defects.filter((x) => x.critical).length, 0),
      clean: opts.corpus.prs.filter((p) => p.kind === 'clean').length,
    },
    arms, complete: arms.every((a) => a.failed === 0),
    ...('scorecard' in sc ? { scorecard: sc.scorecard } : { scorecardNote: sc.note }),
  }
  writeFileSync(join(opts.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  return report
}

/**
 * Make `reportFile` the scorecard's `latest` file, atomically, only when it
 * is a complete, scored run on the confirmed corpus (`confirmedCorpus`).
 * Anything else (a failed job, a sweep, a `--corpus` run) stays in its own
 * run directory and never overwrites the latest good report. Returns
 * whether it was promoted.
 */
export function promoteToLatest(report: BenchReport, reportFile: string, latest: string, confirmedCorpus: boolean): boolean {
  if (!confirmedCorpus || !report.complete || report.scorecard === undefined) return false
  mkdirSync(dirname(latest), { recursive: true })
  const tmp = `${latest}.${process.pid}.tmp`
  copyFileSync(reportFile, tmp)
  renameSync(tmp, latest)
  return true
}

/** The bench on this host: its own clone fed from the local `repoSource` (no token, no network), harness host, pack and roster, and the old reviewer as production runs it. */
export function productionBenchDeps(log: (line: string) => void, repoSource: string = BENCH_REPO_SOURCE, lock: () => SkillLock = readSkillLock): BenchDeps {
  const roster = productionRoster()
  const host = productionHost(log)
  return {
    roster, repoDir: BENCH_REPO_DIR, repo: localRepo(BENCH_REPO_DIR, repoSource),
    runJob: (spec) => runJob(spec, host),
    packRoot: packRootCache(BENCH_REPO_DIR, lock), writeContext, renderPrompt,
    invokeVerifier: invokeVerifierEngine,
    resolveProfile: (name) => resolveReviewerLabel(name, join(fleetRuntimeRoot(), AGENT_REGISTRY_DIR)),
    jobsDir: VOLLEY_JOBS_DIR, now: Date.now, log,
  }
}
