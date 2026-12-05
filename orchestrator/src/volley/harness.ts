/**
 * The volley's harness runner (spec §5.4, plan Task 11): one headless coding
 * agent session per review, follow-up or author job, inside the layer-1
 * sandbox (sandbox.ts), with the job's egress proxy (egress.ts) and its
 * rv-run bridge (rv-bridge.ts) as its only ways out.
 *
 * Tools, per engine (`engineArgv`):
 * - claude: `Read` scoped to the worktree, pack and inputs, `Grep`, `Glob`,
 *   and `Bash(rv run:*)`; the job HOME (its login) is denied to every file
 *   tool, and every other Bash command is denied (`dontAsk`, probed:
 *   compound commands, substitutions and plain shell are refused). The
 *   author adds `Edit` and `Write`, scoped to the worktree, in `acceptEdits`
 *   with prompts off. The only engine that can run code (`canRunCode`).
 * - kimi: built (an agent file granting `Read`, `Grep`, `Glob`, plus `Edit`,
 *   `Write` for the author; no subagents, no Bash, since its permission rules
 *   do not confine Bash to `rv run`) but refused: its Read reaches its own
 *   token store and cannot be path-scoped (probed), so a prompt-injected kimi
 *   could post its token. That also settles its unscoped author Write.
 * - codex: built from its documented flags, never verified (no login on the
 *   probe host), and refused: it reads files only through its shell, which
 *   its exec policy cannot confine to `rv run` (rules have no default deny).
 *
 * The prompt (rendered by the daemon, Task 12) is written to the job's input
 * dir and the engine is told to read it. The engine's final message is the
 * result: no reviewer holds a write tool. It is parsed, written to the job's
 * result file and validated against the kind's schema (protocol.ts). A
 * missing, unparsable or schema-invalid result, a turn or wall cap, or a
 * failed run is `ok: false`, retried once on the expert's fallback engine;
 * usage is recorded for every attempt.
 */
import { spawn } from 'node:child_process'
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix, sep } from 'node:path'
import { z } from 'zod'
import { VOLLEY_JOBS_DIR } from '../paths.js'
import { startEgressProxy, type EgressAllowlist, type EgressEvent } from './egress.js'
import { parseKimiWire } from './metrics/baseline.js'
import { addUsage, ZERO_USAGE, type Usage } from './metrics/usage.js'
import { AuthorResult, FollowupResult, normaliseReviewAnchors, ReviewResult } from './protocol.js'
import type { Expert, VolleyEngine } from './roster.js'
import { startRvBridge, type RvBridge, type RvBridgeEvent } from './rv-bridge.js'
import { pruneLoginDir } from './logins.js'
import {
  DEFAULT_RV_LIMITS, ENGINE_LOGIN_PATHS, assertWorktreeGitShape, layer1Argv,
  type Layer1Spec, type RunLimits, type Toolchain,
} from './sandbox.js'

export type JobKind = 'review' | 'followup' | 'author'

export interface JobSpec {
  kind: JobKind
  pr: number
  /** The reviewing expert; absent for the author. Its `fallback` is the retry engine. */
  expert?: Expert
  engine: VolleyEngine
  /** The engine's model alias (`expert.model` when absent). */
  model?: string
  /** `VOLLEY_JOBS_DIR/<job>`, private (0700), holding `worktree`, `packDir` and `in/`. */
  jobRoot: string
  worktree: string
  /** The expert's skill pack (Task 12), inside the job root. */
  packDir: string
  /** The context bundle (Task 9), inside the job's input dir `<jobRoot>/in`. */
  contextPath: string
  /** Where the result goes, outside layer 1's view (`<jobRoot>/out/...`). */
  resultPath: string
  /** The rendered prompt (Task 12). */
  prompt: string
  /** Model round-trips allowed (claude: `--max-turns`; kimi: checked after the run). */
  turnCap: number
  /** Wall-clock cap for one attempt, in seconds (default `DEFAULT_JOB_WALL_SEC`). */
  wallSec?: number
}

/** What the daemon supplies to every job. */
export interface HarnessHost {
  /** The operator's home (sandbox.ts `Layer1Spec.hostHome`). */
  hostHome: string
  /** Each engine's executable (a regular file). */
  engineBins: Partial<Record<VolleyEngine, string>>
  /** The bun that runs the egress forwarder and the rv client in layer 1. */
  runtimeBin: string
  egress: EgressAllowlist
  /** Layer 2's toolchains (toolchains.ts `resolveToolchains`). */
  toolchains: readonly Toolchain[]
  rvLimits?: RunLimits
  log?: (e: HarnessEvent) => void
  /** Runs one harness argv; tests inject one. Default: `spawnHarness`. */
  launch?: Launch
}

export type HarnessEvent =
  | { kind: 'attempt'; engine: VolleyEngine; ok: boolean; reason?: string; usage: Usage; turns: number; wallMs: number }
  | { kind: 'egress'; event: EgressEvent }
  | { kind: 'rv'; event: RvBridgeEvent }
  | { kind: 'pruned'; engine: VolleyEngine; entries: string[] }
  /** Where a result came from: claude's schema-constrained `structured_output`, or the final message's text. */
  | { kind: 'result-path'; engine: VolleyEngine; path: 'structured' | 'text' }
  /** A review comment with an inconsistent anchor was made unanchored (its location moved into the body) instead of failing the review. */
  | { kind: 'anchor-normalised'; engine: VolleyEngine; index: number }

export interface LaunchResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export type Launch = (argv: readonly string[], opts: { timeoutMs: number }) => Promise<LaunchResult>

export const DEFAULT_JOB_WALL_SEC = 1800
/** The most of an engine's stdout the daemon holds; the rest is dropped. */
export const MAX_ENGINE_OUTPUT_BYTES = 32 * 1024 * 1024

export type FailReason =
  | 'missing-result' | 'invalid-result' | 'schema-invalid' | 'turn-cap' | 'wall-cap'
  | 'engine-failed' | 'engine-refused' | 'worktree-git-shape'

export interface Attempt { engine: VolleyEngine; usage: Usage; turns: number; wallMs: number; reason?: FailReason; detail?: string }

export type JobResult =
  | { ok: true; result: unknown; usage: Usage; turns: number; skillsRead: string[]; wallMs: number; engine: VolleyEngine; attempts: Attempt[] }
  | { ok: false; reason: FailReason; detail: string; usage: Usage; attempts: Attempt[] }

/**
 * Engines the harness will not run, and why. Distinct from `engines.json`'s
 * `verified` (which the roster loader enforces): these cannot be confined to
 * read, search and `rv run`.
 */
export const HARNESS_REFUSED: Readonly<Partial<Record<VolleyEngine, string>>> = {
  kimi: 'kimi\'s Read reaches its own OAuth token store in the job HOME (probed), and neither its permission rules nor its agent file can scope a path, so a prompt-injected kimi could put its token into a posted review',
  codex: 'codex reads files only through its shell, and its exec policy cannot confine that shell to rv run (prefix rules have no default deny)',
  opencode: 'opencode has no verified lockdown (sandbox.ts ENGINE_NOT_LAUNCHABLE)',
}

/**
 * Whether a harness on `engine` can run code (`rv run`): the expert prompt
 * (Task 12) offers "run it with rv run" only when this is true. claude alone
 * has a shell grant that can be confined to `rv run`.
 */
export function canRunCode(engine: VolleyEngine): boolean {
  return engine === 'claude' && HARNESS_REFUSED.claude === undefined
}

/** The one shell command a harness may run. */
export const RV_RUN_RULE = 'Bash(rv run:*)'

/** The result schema of each job kind: the validator here, and the JSON Schema the prompt states (skills.ts). */
export const RESULT_SCHEMAS: Readonly<Record<JobKind, z.ZodType>> = { review: ReviewResult, followup: FollowupResult, author: AuthorResult }

/** The job's input dir: prompt, context bundle and agent file, bound read-only. */
export const inputDir = (spec: Pick<JobSpec, 'jobRoot'>): string => join(spec.jobRoot, 'in')
const kimiAgentFile = (spec: Pick<JobSpec, 'jobRoot' | 'kind'>): string => join(inputDir(spec), `kimi-${spec.kind}.agent.md`)

/** The short first message: the real prompt is a file, read with the engine's own Read tool. */
export function bootstrapPrompt(promptPath: string): string {
  return `Read the file ${promptPath} in full and follow its instructions exactly. Your final message must be the result JSON it asks for, and nothing else.`
}

/**
 * claude's built-in tool set (`--tools`) and its pre-approved rules
 * (`--allowedTools`); anything else is denied (`dontAsk`, or prompts off).
 * Reading is granted only as `Read` rules on the worktree, the skill pack
 * and the job's inputs; claude applies Read rules to Grep and Glob, so they
 * need no grant of their own and reach nothing else (probed: Grep and Glob
 * work in the worktree and are denied in HOME, `/run/rv` and `/etc`). The
 * lockdown settings also deny the job HOME and `/run/rv` (where the login
 * is) outright (claude-lockdown.json). The author's edits are scoped to the
 * worktree. `//` makes a rule path absolute.
 */
function claudeTools(spec: Pick<JobSpec, 'kind' | 'worktree' | 'packDir' | 'jobRoot'>): { tools: string; allowed: string } {
  const read = [`Read(/${spec.worktree}/**)`, `Read(/${spec.packDir}/**)`, `Read(/${inputDir(spec)}/**)`]
  if (spec.kind !== 'author') return { tools: 'Read,Grep,Glob,Bash', allowed: [...read, RV_RUN_RULE].join(',') }
  return {
    tools: 'Read,Grep,Glob,Edit,Write,Bash',
    allowed: [...read, `Edit(/${spec.worktree}/**)`, `Write(/${spec.worktree}/**)`, RV_RUN_RULE].join(','),
  }
}

/** Where a job's claude rules may point: reads at these dirs exactly, edits at the worktree alone. */
export interface RuleScope { readable: readonly string[]; writable: readonly string[] }
export const ruleScope = (spec: Pick<JobSpec, 'worktree' | 'packDir' | 'jobRoot'>): RuleScope =>
  ({ readable: [spec.worktree, spec.packDir, inputDir(spec)], writable: [spec.worktree] })

/**
 * claude's `--json-schema`, from the zod result schema: it constrains the
 * final result and arrives in the `result` event as `structured_output`.
 * Draft-07, which the CLI's validator knows (it refuses 2020-12). The schema is a tool input, so it must describe an object; the followup
 * result is an array and takes the text path alone.
 */
function jsonSchemaArgs(kind: JobKind): string[] {
  const schema = z.toJSONSchema(RESULT_SCHEMAS[kind], { target: 'draft-7' })
  return schema['type'] === 'object' ? ['--json-schema', JSON.stringify(schema)] : []
}

/**
 * The engine's own args for `spec`, after the binary, its lockdown flags and
 * its worktree flag (sandbox.ts `engineLaunchArgs`, added by `layer1Argv`).
 * Checked by `assertHarnessArgv` before it is returned.
 */
export function engineArgv(spec: JobSpec, promptPath: string): string[] {
  const model = spec.model ?? spec.expert?.model
  const boot = bootstrapPrompt(promptPath)
  let argv: string[]
  switch (spec.engine) {
    case 'claude': {
      const { tools, allowed } = claudeTools(spec)
      argv = [
        '-p', boot, '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        '--max-turns', String(spec.turnCap), '--tools', tools, '--allowedTools', allowed,
        ...(spec.kind === 'author' ? ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none'] : ['--permission-mode', 'dontAsk']),
        ...jsonSchemaArgs(spec.kind),
        ...(model === undefined ? [] : ['--model', model]),
      ]
      break
    }
    case 'kimi':
      argv = [
        '--skills-dir', spec.packDir, '--agent-file', kimiAgentFile(spec), '--output-format', 'stream-json',
        ...(model === undefined ? [] : ['-m', model]), '-p', boot,
      ]
      break
    case 'codex':
      argv = [
        'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config',
        '--sandbox', spec.kind === 'author' ? 'workspace-write' : 'read-only', '-c', 'approval_policy="never"',
        ...(spec.kind === 'author' ? ['--add-dir', spec.worktree] : []),
        ...(model === undefined ? [] : ['-m', model]), boot,
      ]
      break
    case 'opencode':
      throw new Error(`harness: refusing opencode: ${HARNESS_REFUSED.opencode ?? ''}`)
  }
  assertHarnessArgv(spec.engine, argv, ruleScope(spec))
  return argv
}

/** Flags that hand a harness a general shell or skip its permission checks. */
const FORBIDDEN_FLAGS: ReadonlySet<string> = new Set([
  '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust', '-y', 'bypassPermissions', 'danger-full-access',
])
/** kimi's approval modes: Ask When Needed and Never Ask. */
const KIMI_APPROVAL_MODE = /^--(yolo|auto)$/

/**
 * A rule list split the way claude reads it: on commas and whitespace outside
 * parentheses, so `Bash(rv run:*)` is one rule and `Bash(rv run:*) Bash` two.
 */
export function splitRules(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const c of list) {
    if (c === '(') depth++
    if (c === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && (c === ',' || /\s/.test(c))) {
      if (cur !== '') out.push(cur)
      cur = ''
    } else {
      cur += c
    }
  }
  if (cur !== '') out.push(cur)
  return out
}

/** claude's built-in tools a harness may hold at all. */
const CLAUDE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'])

/**
 * The dir a `Read`/`Edit`/`Write` rule grants, when it is exactly
 * `<Tool>(//<dir>/**)` with `<dir>` absolute, normalised, free of `.` and
 * `..` segments, repeated slashes and glob or rule syntax; else undefined.
 */
export function ruleDir(rule: string): { tool: string; dir: string } | undefined {
  const m = /^(Read|Edit|Write)\(\/(\/[^()*?[\]{}]+)\/\*\*\)$/.exec(rule)
  const tool = m?.[1]
  const dir = m?.[2]
  if (tool === undefined || dir === undefined) return undefined
  if (posix.normalize(dir) !== dir || dir.split('/').some((seg, i) => (i > 0 && (seg === '' || seg === '.' || seg === '..')))) return undefined
  return { tool, dir }
}

/**
 * Throws unless `argv` keeps the harness to read, search and `rv run`: no
 * `gh`, no permission bypass; for claude, `--tools` only from
 * `CLAUDE_TOOLS` and `--allowedTools` an allowlist: `Bash(rv run:*)`, and
 * `Read`/`Edit`/`Write` rules (`ruleDir`) on exactly `scope`'s dirs (reads
 * on `readable`, edits on `writable`). kimi must run its agent file.
 */
export function assertHarnessArgv(engine: VolleyEngine, argv: readonly string[], scope: RuleScope): void {
  for (const a of argv) {
    if (FORBIDDEN_FLAGS.has(a) || KIMI_APPROVAL_MODE.test(a)) throw new Error(`harness: ${engine} argv may not contain ${a}`)
    if (a === 'gh' || /(^|[\s,(/])gh(\s|$)/.test(a)) throw new Error(`harness: ${engine} argv may not name gh: ${a}`)
  }
  /** Every value given to any spelling of a flag, as `--f v` or `--f=v`. */
  const values = (...spellings: string[]): string[] => argv.flatMap((a, i) => {
    if (spellings.includes(a)) return [argv[i + 1] ?? '']
    const eq = spellings.find((f) => a.startsWith(`${f}=`))
    return eq === undefined ? [] : [a.slice(eq.length + 1)]
  })
  if (engine === 'claude') {
    // Every occurrence of every spelling (claude --help: --tools, --allowedTools/--allowed-tools,
    // --disallowedTools/--disallowed-tools), so a repeated flag cannot widen what the first one says.
    const toolLists = values('--tools')
    if (toolLists.length !== 1) throw new Error(`harness: claude needs exactly one --tools, got ${toolLists.length}`)
    for (const t of toolLists.flatMap((v) => v.split(','))) {
      if (!CLAUDE_TOOLS.has(t)) throw new Error(`harness: claude may not hold the tool ${JSON.stringify(t)}`)
    }
    if (values('--disallowedTools', '--disallowed-tools').length > 0) throw new Error('harness: claude argv may not edit the deny list')
    const allowed = values('--allowedTools', '--allowed-tools').flatMap(splitRules)
    for (const t of allowed) {
      if (t === RV_RUN_RULE) continue
      if (t.startsWith('Bash')) throw new Error(`harness: claude may hold no Bash grant but ${RV_RUN_RULE}, not ${t}`)
      const rule = ruleDir(t)
      if (rule === undefined) throw new Error(`harness: claude may hold only ${RV_RUN_RULE} and Read/Edit/Write rules scoped to one normalised dir, not ${t}`)
      const dirs = rule.tool === 'Read' ? scope.readable : scope.writable
      if (!dirs.includes(rule.dir)) throw new Error(`harness: claude's ${rule.tool} rule may name only ${dirs.join(', ')}, not ${rule.dir}`)
    }
    const modes = values('--permission-mode')
    if (modes.length !== 1) throw new Error(`harness: claude needs exactly one --permission-mode, got ${modes.length}`)
    const mode = modes[0]
    if (mode !== 'dontAsk' && mode !== 'acceptEdits') throw new Error(`harness: claude permission mode must be dontAsk or acceptEdits, not ${String(mode)}`)
  }
  if (engine === 'kimi' && (argv.includes('--agent') || !argv.includes('--agent-file'))) {
    throw new Error('harness: kimi must run with the volley agent file, not a named agent')
  }
}

/** The kimi agent file for `kind`: read and search, edit for the author, no shell, no subagents. */
export function kimiAgentDefinition(kind: JobKind): string {
  const tools = kind === 'author' ? ['Read', 'Grep', 'Glob', 'Edit', 'Write'] : ['Read', 'Grep', 'Glob']
  return [
    '---',
    `name: volley-${kind}`,
    `description: The llamenos review volley's ${kind} harness`,
    `tools: [${tools.join(', ')}]`,
    'disallowedTools: [Bash, Agent, AgentSwarm, WebSearch, Skill]',
    'subagents: []',
    '---',
    '',
    'You are running headless inside a sandbox for the llamenos review volley. Follow the instructions in the prompt file you are given.',
    '',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

function jsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const v: unknown = JSON.parse(line)
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) out.push(v as Record<string, unknown>)
    } catch { /* a truncated or non-JSON line costs that line only */ }
  }
  return out
}

const isSkillPath = (p: unknown): p is string => typeof p === 'string' && /(^|\/)SKILL\.md$/.test(p)
const uniqueSorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort()

/** claude's last `result` event: from `--output-format stream-json` (or a single `json` result). */
function claudeResultEvent(stdout: string): Record<string, unknown> | undefined {
  return jsonLines(stdout).filter((e) => e['type'] === 'result').at(-1)
}

function claudeUsage(result: Record<string, unknown>): Usage {
  // Per-model totals cover every model the session used (a helper model
  // included); `usage` is the main model's alone.
  const perModel = Object.values(obj(result['modelUsage'])).map(obj)
  if (perModel.length > 0) {
    return perModel.reduce<Usage>((a, m) => addUsage(a, {
      input: num(m['inputTokens']), cacheRead: num(m['cacheReadInputTokens']),
      cacheWrite: num(m['cacheCreationInputTokens']), output: num(m['outputTokens']),
    }), ZERO_USAGE)
  }
  const u = obj(result['usage'])
  return { input: num(u['input_tokens']), cacheRead: num(u['cache_read_input_tokens']), cacheWrite: num(u['cache_creation_input_tokens']), output: num(u['output_tokens']) }
}

/** codex `exec --json`: `input_tokens` includes the cached part, so it is split out. */
function codexUsage(u: Record<string, unknown>): Usage {
  const input = num(u['input_tokens'])
  const cached = Math.min(num(u['cached_input_tokens']), input)
  return { input: input - cached, cacheRead: cached, cacheWrite: num(u['cache_write_input_tokens']), output: num(u['output_tokens']) }
}

/**
 * Usage, model round-trips and the `SKILL.md` files read, from an engine's
 * transcript: claude's and codex's stdout; for kimi, its session wire log
 * (`agents/main/wire.jsonl` in the job HOME), since its stream-json output
 * carries no usage. A truncated or garbled transcript yields what it holds.
 */
export function parseEngineUsage(engine: VolleyEngine, transcript: string): { usage: Usage; turns: number; skillsRead: string[] } {
  switch (engine) {
    case 'claude': {
      const lines = jsonLines(transcript)
      const skills = lines.filter((e) => e['type'] === 'assistant').flatMap((e) => {
        const content = obj(e['message'])['content']
        return Array.isArray(content) ? content.map(obj) : []
      }).filter((c) => c['type'] === 'tool_use' && c['name'] === 'Read').map((c) => obj(c['input'])['file_path']).filter(isSkillPath)
      const result = claudeResultEvent(transcript)
      return result === undefined
        ? { usage: ZERO_USAGE, turns: 0, skillsRead: uniqueSorted(skills) }
        : { usage: claudeUsage(result), turns: num(result['num_turns']), skillsRead: uniqueSorted(skills) }
    }
    case 'kimi': {
      const { usage, turns } = parseKimiWire(transcript)
      const skills = jsonLines(transcript).filter((e) => e['type'] === 'context.append_loop_event').map((e) => obj(e['event']))
        .filter((ev) => ev['type'] === 'tool.call' && ev['name'] === 'Read').map((ev) => obj(ev['args'])['path']).filter(isSkillPath)
      return { usage, turns, skillsRead: uniqueSorted(skills) }
    }
    case 'codex': {
      const lines = jsonLines(transcript)
      const usage = lines.filter((e) => e['type'] === 'turn.completed').reduce((a, e) => addUsage(a, codexUsage(obj(e['usage']))), ZERO_USAGE)
      const items = lines.filter((e) => e['type'] === 'item.completed').map((e) => obj(e['item']))
      const skills = items.filter((i) => i['type'] === 'command_execution').flatMap((i) => {
        const cmd = i['command']
        return typeof cmd === 'string' ? (cmd.match(/[^\s'"]*SKILL\.md/g) ?? []) : []
      })
      return { usage, turns: items.length, skillsRead: uniqueSorted(skills) }
    }
    case 'opencode':
      return { usage: ZERO_USAGE, turns: 0, skillsRead: [] }
  }
}

/** The engine's final message, and whether it stopped at its turn cap. */
export function finalMessage(engine: VolleyEngine, stdout: string): { text: string | undefined; structured?: unknown; turnCapped: boolean } {
  switch (engine) {
    case 'claude': {
      const r = claudeResultEvent(stdout)
      const subtype = r?.['subtype']
      const text = r?.['result']
      const structured = r?.['structured_output']
      return {
        text: subtype === 'success' && typeof text === 'string' ? text : undefined,
        ...(subtype === 'success' && typeof structured === 'object' && structured !== null ? { structured } : {}),
        turnCapped: subtype === 'error_max_turns',
      }
    }
    case 'kimi': {
      const last = jsonLines(stdout).filter((e) => e['role'] === 'assistant').at(-1)
      const text = last?.['content']
      return { text: typeof text === 'string' && (last?.['tool_calls'] === undefined) ? text : undefined, turnCapped: false }
    }
    case 'codex': {
      const msgs = jsonLines(stdout).filter((e) => e['type'] === 'item.completed').map((e) => obj(e['item'])).filter((i) => i['type'] === 'agent_message')
      const text = msgs.at(-1)?.['text']
      return { text: typeof text === 'string' ? text : undefined, turnCapped: false }
    }
    case 'opencode':
      return { text: undefined, turnCapped: false }
  }
}

/** JSON from a final message: the whole message, or its one fenced block. */
export function extractResultJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const candidates = [text.trim()]
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(text.trim())
  if (fenced?.[1] !== undefined) candidates.push(fenced[1])
  for (const c of candidates) {
    try { return { ok: true, value: JSON.parse(c) } } catch { /* next */ }
  }
  return { ok: false }
}

// ---------------------------------------------------------------------------
// Running a job
// ---------------------------------------------------------------------------

const within = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep)
const strictlyWithin = (p: string, root: string): boolean => p !== root && within(p, root)

/** Throws unless the spec's paths sit where layer 1 and the daemon expect them. */
function assertJobLayout(spec: JobSpec): void {
  if (dirname(spec.jobRoot) !== VOLLEY_JOBS_DIR) throw new Error(`harness: jobRoot must be directly under ${VOLLEY_JOBS_DIR}: ${spec.jobRoot}`)
  const st = lstatSync(spec.jobRoot)
  if (!st.isDirectory() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) {
    throw new Error(`harness: the job root must be a private (0700) directory owned by this user: ${spec.jobRoot}`)
  }
  if (!strictlyWithin(spec.contextPath, inputDir(spec)) || !existsSync(spec.contextPath)) {
    throw new Error(`harness: contextPath must be an existing file inside ${inputDir(spec)}: ${spec.contextPath}`)
  }
  if (!strictlyWithin(spec.resultPath, join(spec.jobRoot, 'out'))) throw new Error(`harness: resultPath must be inside ${join(spec.jobRoot, 'out')}: ${spec.resultPath}`)
  if (!Number.isSafeInteger(spec.turnCap) || spec.turnCap <= 0) throw new Error(`harness: turnCap must be a positive integer, got ${spec.turnCap}`)
}

/**
 * One job per engine at a time where the engine's login dir is also its
 * state dir (claude's `.claude`): pruned before and after, so no job sees
 * what another left. Engines whose login paths are pure token stores
 * (kimi) run concurrently.
 */
const loginLocks = new Map<VolleyEngine, Promise<unknown>>()
async function withLoginDir<T>(engine: VolleyEngine, log: (e: HarnessEvent) => void, fn: () => Promise<T>): Promise<T> {
  if (!ENGINE_LOGIN_PATHS[engine].some((l) => l.keep !== undefined)) return fn()
  const prior = loginLocks.get(engine) ?? Promise.resolve()
  const mine = prior.catch(() => undefined).then(async () => {
    const before = pruneLoginDir(engine)
    if (before.length > 0) log({ kind: 'pruned', engine, entries: before })
    try {
      return await fn()
    } finally {
      const after = pruneLoginDir(engine)
      if (after.length > 0) log({ kind: 'pruned', engine, entries: after })
    }
  })
  loginLocks.set(engine, mine)
  return mine
}

/** Spawns `argv` with an empty env (bwrap clears it anyway), collecting capped output, killed at `timeoutMs`. */
export const spawnHarness: Launch = (argv, { timeoutMs }) => new Promise((resolve, reject) => {
  const [bin, ...args] = argv
  if (bin === undefined) { reject(new Error('harness: empty argv')); return }
  const child = spawn(bin, args, { env: {}, stdio: ['ignore', 'pipe', 'pipe'] })
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
  const collect = (stream: NodeJS.ReadableStream): (() => string) => {
    const parts: Buffer[] = []
    let size = 0
    stream.on('data', (b: Buffer) => {
      const room = MAX_ENGINE_OUTPUT_BYTES - size
      if (room > 0) { parts.push(b.subarray(0, room)); size += Math.min(room, b.length) }
    })
    return () => Buffer.concat(parts).toString('utf8')
  }
  const stdout = collect(child.stdout)
  const stderr = collect(child.stderr)
  child.on('error', (e) => { clearTimeout(timer); reject(e) })
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: stdout(), stderr: stderr(), timedOut }) })
})

/**
 * The text of the regular file at `path`, or undefined when there is none, or
 * its real path is not `path` (a symlink somewhere on the way). One open with
 * O_NOFOLLOW (and O_NONBLOCK, so a planted FIFO is refused by the type check rather than
 * hanging the open), then the type check and the read go through the descriptor, so a
 * file swapped in after the open is never the one read.
 */
function readRegularFile(path: string): string | undefined {
  let real: string
  try { real = realpathSync(path) } catch { return undefined }
  if (real !== path) return undefined
  let fd: number
  try { fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK) } catch { return undefined }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd, 'utf8') : undefined
  } finally {
    closeSync(fd)
  }
}

/**
 * kimi's session wire in a job HOME (one session per fresh HOME). The HOME
 * is the harness's to write, so the wire is read only when its real path is
 * inside it: a planted symlink anywhere on the way reads nothing.
 */
function kimiWire(jobHome: string): string {
  const sessions = join(jobHome, '.kimi-code/sessions')
  if (!existsSync(sessions)) return ''
  for (const wd of readdirSync(sessions)) {
    if (!wd.startsWith('wd_')) continue
    for (const s of readdirSync(join(sessions, wd))) {
      const wire = join(sessions, wd, s, 'agents/main/wire.jsonl')
      const text = readRegularFile(wire)
      if (text !== undefined) return text
    }
  }
  return ''
}

const fresh = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { mode: 0o700 })
}

type AttemptOutcome = { ok: true; attempt: Attempt; result: unknown; skillsRead: string[] } | { ok: false; attempt: Attempt }

async function runAttempt(spec: JobSpec, host: HarnessHost): Promise<AttemptOutcome> {
  const log = host.log ?? (() => undefined)
  const engine = spec.engine
  const started = Date.now()
  const fail = (reason: FailReason, detail: string, usage: Usage = ZERO_USAGE, turns = 0): AttemptOutcome =>
    ({ ok: false, attempt: { engine, usage, turns, wallMs: Date.now() - started, reason, detail } })
  const refused = HARNESS_REFUSED[engine]
  if (refused !== undefined) return fail('engine-refused', refused)
  const engineBin = host.engineBins[engine]
  if (engineBin === undefined) return fail('engine-refused', `no ${engine} binary configured`)

  const jobHome = join(spec.jobRoot, 'home')
  const egressSocket = join(spec.jobRoot, 'egress.sock')
  const rvSocket = join(spec.jobRoot, 'rv.sock')
  fresh(jobHome)
  if (!existsSync(join(spec.jobRoot, 'cwd'))) mkdirSync(join(spec.jobRoot, 'cwd'), { mode: 0o700 })
  for (const s of [egressSocket, rvSocket]) rmSync(s, { force: true })
  mkdirSync(dirname(spec.resultPath), { recursive: true, mode: 0o700 })
  // Lexical checks passed in assertJobLayout; the real path must agree (no symlinked `out/`).
  if (!strictlyWithin(join(realpathSync(dirname(spec.resultPath)), basename(spec.resultPath)), realpathSync(join(spec.jobRoot, 'out')))
    || realpathSync(join(spec.jobRoot, 'out')) !== join(spec.jobRoot, 'out')) {
    return fail('engine-refused', `resultPath must really be inside ${join(spec.jobRoot, 'out')}: ${spec.resultPath}`)
  }
  rmSync(spec.resultPath, { force: true })
  const promptPath = join(inputDir(spec), 'prompt.md')
  writeFileSync(promptPath, spec.prompt, { mode: 0o600 })
  if (engine === 'kimi') writeFileSync(kimiAgentFile(spec), kimiAgentDefinition(spec.kind), { mode: 0o600 })

  const writable = spec.kind === 'author'
  const layer1: Layer1Spec = {
    engine, hostHome: host.hostHome, jobRoot: spec.jobRoot, jobHome, worktree: spec.worktree, writable,
    packDir: spec.packDir, inputDir: inputDir(spec), engineBin, runtimeBin: host.runtimeBin, egressSocket,
    // Only an engine whose shell is confined to `rv run` gets the bridge.
    ...(canRunCode(engine) ? { rvSocket } : {}),
  }
  // The sockets must exist before layer1Argv validates the mounts.
  const proxy = await startEgressProxy({ socketPath: egressSocket, allow: host.egress[engine], log: (event) => log({ kind: 'egress', event }) })
  let bridge: RvBridge | undefined
  try {
    bridge = canRunCode(engine)
      ? await startRvBridge({ socketPath: rvSocket, worktree: spec.worktree, limits: host.rvLimits ?? DEFAULT_RV_LIMITS, toolchains: host.toolchains, log: (event) => log({ kind: 'rv', event }) })
      : undefined
  } catch (e) {
    await proxy.close()
    for (const sock of [egressSocket, rvSocket]) rmSync(sock, { force: true })
    return fail('engine-failed', `the rv bridge did not start: ${e instanceof Error ? e.message : String(e)}`)
  }
  let run: LaunchResult
  try {
    let argv: string[]
    try {
      argv = layer1Argv(layer1, engineArgv(spec, promptPath))
    } catch (e) {
      return fail('engine-refused', e instanceof Error ? e.message : String(e))
    }
    run = await (host.launch ?? spawnHarness)(argv, { timeoutMs: (spec.wallSec ?? DEFAULT_JOB_WALL_SEC) * 1000 })
  } catch (e) {
    return fail('engine-failed', e instanceof Error ? e.message : String(e))
  } finally {
    await bridge?.close()
    await proxy.close()
    for (const s of [egressSocket, rvSocket]) rmSync(s, { force: true })
  }

  const transcript = engine === 'kimi' ? kimiWire(jobHome) : run.stdout
  const { usage, turns, skillsRead: allSkills } = parseEngineUsage(engine, transcript)
  // Real paths: a pack-looking path that is a symlink out of the pack does not count.
  const packReal = realpathSync(spec.packDir)
  const skillsRead = allSkills.filter((p) => strictlyWithin(p, spec.packDir) && existsSync(p) && strictlyWithin(realpathSync(p), packReal))
  const failed = (reason: FailReason, detail: string): AttemptOutcome => fail(reason, detail, usage, turns)

  if (writable) {
    try {
      assertWorktreeGitShape(spec.worktree)
    } catch (e) {
      return failed('worktree-git-shape', e instanceof Error ? e.message : String(e))
    }
  }
  if (run.timedOut) return failed('wall-cap', `stopped after ${spec.wallSec ?? DEFAULT_JOB_WALL_SEC} s`)
  const final = finalMessage(engine, run.stdout)
  if (final.turnCapped || turns > spec.turnCap) return failed('turn-cap', `${turns} turns, cap ${spec.turnCap}`)
  let value: unknown
  if (final.structured !== undefined) {
    // The CLI's constraint is not the trust boundary: zod still judges it below.
    log({ kind: 'result-path', engine, path: 'structured' })
    writeFileSync(spec.resultPath, JSON.stringify(final.structured), { mode: 0o600 })
    value = final.structured
  } else {
    if (final.text === undefined) {
      return run.code === 0
        ? failed('missing-result', 'the engine ended with no final message')
        : failed('engine-failed', `exit ${String(run.code)}: ${run.stderr.slice(-2000)}`)
    }
    log({ kind: 'result-path', engine, path: 'text' })
    writeFileSync(spec.resultPath, final.text, { mode: 0o600 })
    const json = extractResultJson(final.text)
    if (!json.ok) return failed('invalid-result', 'the final message is not JSON')
    value = json.value
  }
  if (spec.kind === 'review') value = normaliseReviewAnchors(value, (index) => log({ kind: 'anchor-normalised', engine, index }))
  const parsed = RESULT_SCHEMAS[spec.kind].safeParse(value)
  if (!parsed.success) return failed('schema-invalid', parsed.error.message.slice(0, 2000))
  return { ok: true, attempt: { engine, usage, turns, wallMs: Date.now() - started }, result: parsed.data, skillsRead }
}

function withoutModel(e: Expert): Expert {
  const { model: _m, ...rest } = e
  return rest
}

/**
 * Runs `spec` and, when it fails for any reason but the git-shape gate,
 * once more on the expert's fallback engine. Every attempt's usage is kept
 * (`attempts`) and summed (`usage`). An author job (writable worktree) is
 * held to `assertWorktreeGitShape` after it runs; a failure there is final
 * and the daemon discards the worktree.
 */
export async function runJob(spec: JobSpec, host: HarnessHost): Promise<JobResult> {
  assertJobLayout(spec)
  const log = host.log ?? (() => undefined)
  const attempts: Attempt[] = []
  const engines = [spec.engine, ...(spec.expert?.fallback !== undefined && spec.expert.fallback !== spec.engine ? [spec.expert.fallback] : [])]
  for (const engine of engines) {
    // A fallback engine runs on its own default model: the expert's model names the primary's.
    const { model: _model, ...rest } = spec
    const attemptSpec: JobSpec = engine === spec.engine ? spec : { ...rest, engine, expert: spec.expert === undefined ? undefined : withoutModel(spec.expert) }
    const outcome = await withLoginDir(engine, log, () => runAttempt(attemptSpec, host))
    attempts.push(outcome.attempt)
    const { usage, turns, wallMs, reason } = outcome.attempt
    log({ kind: 'attempt', engine, ok: outcome.ok, ...(reason === undefined ? {} : { reason }), usage, turns, wallMs })
    const total = attempts.reduce((a, x) => addUsage(a, x.usage), ZERO_USAGE)
    if (outcome.ok) {
      return { ok: true, result: outcome.result, usage: total, turns, skillsRead: outcome.skillsRead, wallMs, engine, attempts }
    }
    if (reason === 'worktree-git-shape') break
  }
  const last = attempts.at(-1)
  return { ok: false, reason: last?.reason ?? 'engine-failed', detail: last?.detail ?? '', usage: attempts.reduce((a, x) => addUsage(a, x.usage), ZERO_USAGE), attempts }
}
