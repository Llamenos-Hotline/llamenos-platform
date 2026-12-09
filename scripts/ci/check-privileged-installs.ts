#!/usr/bin/env bun
// No fetch-and-run, and no unlocked install, in a job that can sign or publish (#3693).
//
// WHY THIS IS A GUARD. The release job that checksums, attests and signs the release
// assets generated the SBOM with `npx --yes @cyclonedx/cdxgen`: no version, no lockfile,
// so every release ran whatever npm served that day, with its whole dependency tree,
// inside a job holding `contents: write`, `id-token: write` and `attestations: write`
// and a checkout that persisted the token. A signature and a provenance attestation
// vouch only for what the job that made them did; if an attacker chose what ran, the
// signature vouches for the attacker's output. Moving the SBOM into an unprivileged job
// fixes that instance. This rail is the only thing that stops the next one: it fails
// when a privileged job (or a composite action, which runs inside whichever job calls it)
// fetches a program from a registry at run time without a lockfile.
//
// A PRIVILEGED JOB is one whose effective token (its own `permissions`, else the
// workflow's) can write `contents`, `id-token`, `attestations` or `packages`, or is
// `write-all`. A job with NO permissions anywhere inherits the repository default, which
// this file cannot see, so it is treated as privileged (fail closed): say `permissions:`.
//
// WHAT IS REFUSED in a privileged job's `run:` steps (and in every composite action):
//
//   P1  npx / bunx / bun x / npm exec / pnpm dlx / yarn dlx / pnpx / uvx / pipx run,
//       unless it is told to run only what is already installed (`--no-install`; for
//       npx also `--no`). Pinning the top-level package
//       (`npx cdxgen@12.9.3`) is not enough either: its transitive tree is still
//       resolved at run time. The way in is a committed lockfile installed frozen
//       (scripts/release/sbom is the model), run from node_modules/.bin.
//   P2  pip install / pip3 install / python -m pip install / uv pip install, unless
//       `--require-hashes` is given (locked), or every requirement is an exact
//       `name==x.y.z` with no `-r`/`-c` file.
//   P3  cargo install, unless it carries `--locked` and names an exact version
//       (`--version X.Y.Z`, or `crate@X.Y.Z`), or builds from `--path`.
//
// Commands are found by tokenising each `run:` the way a shell would (quotes, comments,
// heredocs, `&&`/`||`/`;`/`|`/`$(`), so the word `bunx` inside an echoed message or a
// comment is not a command, while `foo && bunx x`, `sudo pip install x` and
// `xargs -r bunx x` are. Pure functions over parsed YAML (Bun's built-in parser, node:
// built-ins only), so a test can mutate the real tree and watch a rule fail.
//
//   bun scripts/ci/check-privileged-installs.ts [repo-root]
//
// Exit code: 0 = pass, 1 = violations found.
import { type Doc, type Job, type Step, type Violation, loadDocs } from './bun-cache-trust.ts'

export type { Violation }

type Permissions = string | Record<string, unknown> | undefined | null
type DocWithPermissions = Doc & { data: Doc['data'] & { permissions?: Permissions } }
type JobWithPermissions = Job & { permissions?: Permissions }

/** The token scopes that let a job sign, attest, publish or push. */
export const PRIVILEGED_SCOPES: readonly string[] = ['contents', 'id-token', 'attestations', 'packages']

export interface PrivilegedJob {
  readonly where: string
  /** Why the job counts as privileged. */
  readonly because: string
}
export interface Stats {
  /** Every privileged job (and composite action) whose `run:` steps were scanned. */
  readonly scanned: PrivilegedJob[]
  readonly jobsSeen: number
}

/** Why this job's token can write, or `undefined` if it cannot. */
export function privilegeOf(doc: DocWithPermissions, job: JobWithPermissions): string | undefined {
  const own = job.permissions
  const effective: Permissions = own !== undefined ? own : doc.data.permissions
  if (effective === undefined || effective === null) {
    return 'no `permissions:` on the job or the workflow, so it gets the repository default token'
  }
  if (typeof effective === 'string') return effective === 'write-all' ? '`permissions: write-all`' : undefined
  const granted = PRIVILEGED_SCOPES.filter((scope) => String(effective[scope] ?? '').trim() === 'write')
  return granted.length > 0 ? granted.map((s) => `\`${s}: write\``).join(', ') : undefined
}

// ── a small shell tokeniser ─────────────────────────────────────────────────────

/** Words of one simple command; a quoted string is one word, whatever is inside it. */
export type Command = string[]

/**
 * Split a `run:` script into simple commands. Not a shell: it understands exactly what is
 * needed to tell a command word from text that merely contains one: quoting, comments,
 * line continuations, here-documents, `${{ … }}` expressions and the command separators.
 */
export function commandsOf(script: string): Command[] {
  const out: Command[] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  const endWord = () => {
    if (inWord) words.push(word)
    word = ''
    inWord = false
  }
  const endCommand = () => {
    endWord()
    if (words.length > 0) out.push(words)
    words = []
  }
  const heredocs: string[] = []
  const nested: Command[] = []
  const text = script.replace(/\\\r?\n/g, ' ')
  let i = 0
  let atLineStart = true
  while (i < text.length) {
    // Inside a here-document body, skip whole lines until its terminator.
    if (atLineStart && heredocs.length > 0) {
      const eol = text.indexOf('\n', i)
      const line = text.slice(i, eol === -1 ? text.length : eol)
      if (line.trim() === heredocs[0]) heredocs.shift()
      i = eol === -1 ? text.length : eol + 1
      continue
    }
    atLineStart = false
    const c = text[i]
    const two = text.slice(i, i + 2)
    if (c === "'") {
      const end = text.indexOf("'", i + 1)
      word += text.slice(i + 1, end === -1 ? text.length : end)
      inWord = true
      i = end === -1 ? text.length : end + 1
    } else if (c === '"') {
      i += 1
      inWord = true
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length) {
          word += text[i + 1]
          i += 2
        } else if (text.startsWith('${{', i)) {
          const end = text.indexOf('}}', i)
          const stop = end === -1 ? text.length : end + 2
          word += text.slice(i, stop)
          i = stop
        } else if (text.startsWith('$(', i)) {
          // A command substitution inside double quotes still runs: scan its body as commands.
          let depth = 1
          let j = i + 2
          while (j < text.length && depth > 0) {
            if (text[j] === '(') depth += 1
            else if (text[j] === ')') depth -= 1
            j += 1
          }
          nested.push(...commandsOf(text.slice(i + 2, depth === 0 ? j - 1 : j)))
          word += text.slice(i, j)
          i = j
        } else {
          word += text[i]
          i += 1
        }
      }
      i += 1
    } else if (c === '\\' && i + 1 < text.length) {
      word += text[i + 1]
      inWord = true
      i += 2
    } else if (text.startsWith('${{', i)) {
      const end = text.indexOf('}}', i)
      const stop = end === -1 ? text.length : end + 2
      word += text.slice(i, stop)
      inWord = true
      i = stop
    } else if (c === '#' && !inWord) {
      const eol = text.indexOf('\n', i)
      i = eol === -1 ? text.length : eol
    } else if (two === '<<' && text[i + 2] !== '<') {
      const m = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(text.slice(i))
      if (m) {
        heredocs.push(m[2])
        i += m[0].length
      } else {
        word += c
        inWord = true
        i += 1
      }
    } else if (c === '\n') {
      endCommand()
      atLineStart = true
      i += 1
    } else if (two === '&&' || two === '||') {
      endCommand()
      i += 2
    } else if (c === ';' || c === '|' || c === '(' || c === ')' || c === '`' || c === '{' || c === '}') {
      // `{`/`}` only separate when standing alone as a word; inside a word (`${VAR}`, `a{b,c}`) they are text.
      if ((c === '{' || c === '}') && inWord) {
        word += c
        i += 1
      } else {
        endCommand()
        i += 1
      }
    } else if (c === '&') {
      // `2>&1`, `&>file` are redirections; a lone `&` backgrounds and separates.
      if (inWord && /[<>0-9]$/.test(word)) {
        word += c
        inWord = true
        i += 1
      } else if (text[i + 1] === '>') {
        word += c
        inWord = true
        i += 1
      } else {
        endCommand()
        i += 1
      }
    } else if (c === '$' && text[i + 1] === '(') {
      endCommand()
      i += 2
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      i += 1
    } else {
      word += c
      inWord = true
      i += 1
    }
  }
  endCommand()
  return [...out, ...nested]
}

const KEYWORDS: ReadonlySet<string> = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'time', 'exec', 'command', 'nohup', 'builtin'])
/** Wrapper commands that run the next command, and the flags of theirs that take a separate value. */
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T']),
  xargs: new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '-i', '-l', '-e']),
  env: new Set(['-u', '-C', '-S']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
}
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** The command a simple command actually runs: its words with leading assignments and wrappers peeled off. */
export function effectiveCommand(words: Command): Command {
  let i = 0
  for (let guard = 0; guard < 64 && i < words.length; guard++) {
    const w = words[i]
    if (ASSIGNMENT.test(w) || KEYWORDS.has(w)) {
      i += 1
      continue
    }
    const valueFlags = WRAPPER_VALUE_FLAGS[w]
    if (valueFlags) {
      i += 1
      while (i < words.length && words[i].startsWith('-')) {
        const takesValue = valueFlags.has(words[i]) && !words[i].includes('=')
        i += takesValue ? 2 : 1
      }
      // `timeout 30 cmd` and `env A=b cmd`: a duration or assignment follows the flags.
      if (w === 'timeout' && i < words.length && /^\d+[smhd]?$/.test(words[i])) i += 1
      continue
    }
    break
  }
  return words.slice(i)
}

// ── the rules ───────────────────────────────────────────────────────────────────

const hasFlag = (args: readonly string[], ...names: string[]): boolean =>
  args.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)))
const positionals = (args: readonly string[], valueFlags: ReadonlySet<string> = new Set()): string[] => {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('-')) {
      if (valueFlags.has(args[i]) && !args[i].includes('=')) i += 1
    } else out.push(args[i])
  }
  return out
}

const EXACT_PY = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?==\d[A-Za-z0-9.!+_-]*$/
const EXACT_SEMVER = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/
const PIP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-i', '--index-url', '--extra-index-url', '-f', '--find-links', '-t', '--target', '--prefix', '--root', '-c', '--constraint', '-r', '--requirement', '--python', '--python-version', '--platform', '--abi', '--implementation', '--progress-bar', '--timeout', '--retries', '--cache-dir', '--log', '--proxy', '--cert', '--client-cert', '--trusted-host', '--only-binary', '--no-binary', '--config-settings', '-C', '--global-option', '--install-option'])
const CARGO_VALUE_FLAGS: ReadonlySet<string> = new Set(['--version', '--vers', '--root', '--git', '--branch', '--tag', '--rev', '--path', '--registry', '--index', '--bin', '--example', '--features', '-F', '--profile', '--target', '--target-dir', '--jobs', '-j', '--config', '--color', '--manifest-path'])

/** P1: a program fetched and run in one go. Returns the problem, or undefined if the command is fine. */
function fetchAndRun(cmd: Command): string | undefined {
  const [head, ...rest] = cmd
  let runner: string | undefined
  let args: string[] = rest
  if (head === 'npx' || head === 'bunx' || head === 'pnpx' || head === 'uvx') runner = head
  else if (head === 'bun' && rest[0] === 'x') [runner, args] = ['bun x', rest.slice(1)]
  else if (head === 'npm' && (rest[0] === 'exec' || rest[0] === 'x')) [runner, args] = [`npm ${rest[0]}`, rest.slice(1)]
  else if ((head === 'pnpm' || head === 'yarn') && rest[0] === 'dlx') [runner, args] = [`${head} dlx`, rest.slice(1)]
  else if (head === 'pipx' && (rest[0] === 'run' || rest[0] === 'install')) [runner, args] = [`pipx ${rest[0]}`, rest.slice(1)]
  else if (head === 'uv' && rest[0] === 'tool' && rest[1] === 'run') [runner, args] = ['uv tool run', rest.slice(2)]
  if (runner === undefined) return undefined
  // `npx --no-install x` / `bunx --no-install x` runs only what is already installed.
  if (hasFlag(args, '--no-install', '--no')) return undefined
  const named = positionals(args, new Set(['-p', '--package', '-c', '--call', '--registry', '--cache', '--workspace', '-w', '--prefix', '--userconfig', '--from', '--with', '--python']))[0] ?? ''
  const spec = named === '' ? '' : ` \`${named}\``
  return `\`${runner}\`${spec} fetches a program and its whole dependency tree from a registry at run time. Pinning the top-level version is not enough, because its transitive tree is still resolved then. Install it from a committed lockfile with the bounded frozen install and run it from node_modules/.bin (scripts/release/sbom is the model), or do the work in an unprivileged job`
}

/** P2: a pip install that is neither hash-locked nor exact-pinned. */
function unlockedPip(cmd: Command): string | undefined {
  const [head, ...rest] = cmd
  let args: string[] | undefined
  let label = 'pip install'
  const isPython = /^python(3(\.\d+)?)?$/.test(head)
  if ((head === 'pip' || head === 'pip3' || /^pip3\.\d+$/.test(head)) && rest.includes('install')) args = rest.slice(rest.indexOf('install') + 1)
  else if (isPython && rest[0] === '-m' && rest[1] === 'pip' && rest.includes('install')) args = rest.slice(rest.indexOf('install') + 1)
  else if (head === 'uv' && rest[0] === 'pip' && rest.includes('install')) {
    args = rest.slice(rest.indexOf('install') + 1)
    label = 'uv pip install'
  } else if (head === 'uv' && rest[0] === 'add') {
    args = rest.slice(1)
    label = 'uv add'
  }
  if (args === undefined) return undefined
  if (hasFlag(args, '--require-hashes')) return undefined
  const files = hasFlag(args, '-r', '--requirement', '-c', '--constraint', '-e', '--editable')
  const specs = positionals(args, PIP_VALUE_FLAGS)
  if (!files && specs.length > 0 && specs.every((s) => EXACT_PY.test(s))) return undefined
  const what = specs.length > 0 ? ` (${specs.join(' ')})` : files ? ' (from a requirements file)' : ''
  return `\`${label}\`${what} is neither hash-locked nor pinned to exact \`name==version\`. Pass \`--require-hashes\` with a hashed requirements file, or pin every requirement exactly`
}

/** P3: a cargo install that is not locked and exact. */
function unlockedCargo(cmd: Command): string | undefined {
  const [head, ...rest] = cmd
  if (head !== 'cargo') return undefined
  const sub = rest.findIndex((a) => a === 'install')
  if (sub === -1) return undefined
  // `cargo +toolchain install`: any toolchain selector precedes the subcommand.
  if (rest.slice(0, sub).some((a) => !a.startsWith('+') && !a.startsWith('-'))) return undefined
  const args = rest.slice(sub + 1)
  const crates = positionals(args, CARGO_VALUE_FLAGS)
  if (hasFlag(args, '--path') && crates.length === 0) return undefined // builds code already in the checkout
  const locked = hasFlag(args, '--locked')
  const versionValue = (() => {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--version' || args[i] === '--vers') return args[i + 1]
      const m = /^--vers(?:ion)?=(.*)$/.exec(args[i])
      if (m) return m[1]
    }
    return undefined
  })()
  const exactByFlag = versionValue !== undefined && EXACT_SEMVER.test(versionValue.replace(/^=/, ''))
  const exactBySpec = crates.length > 0 && crates.every((c) => /@/.test(c) && EXACT_SEMVER.test(c.slice(c.lastIndexOf('@') + 1)))
  const problems: string[] = []
  if (!locked) problems.push('no `--locked` (its dependencies would be re-resolved)')
  if (!exactByFlag && !exactBySpec) problems.push('no exact version (`--version X.Y.Z` or `crate@X.Y.Z`)')
  if (problems.length === 0) return undefined
  return `\`cargo install ${crates.join(' ')}\` has ${problems.join(' and ')}`
}

const RULES: readonly { readonly id: string; readonly check: (cmd: Command) => string | undefined }[] = [
  { id: 'P1', check: fetchAndRun },
  { id: 'P2', check: unlockedPip },
  { id: 'P3', check: unlockedCargo },
]

/** Every violation in one `run:` script. Exposed so a test can feed it a script directly. */
export function violationsInScript(script: string): { rule: string; problem: string }[] {
  const found: { rule: string; problem: string }[] = []
  for (const raw of commandsOf(script)) {
    const cmd = effectiveCommand(raw)
    if (cmd.length === 0) continue
    for (const rule of RULES) {
      const problem = rule.check(cmd)
      if (problem !== undefined) found.push({ rule: rule.id, problem })
    }
  }
  return found
}

// ── the check ───────────────────────────────────────────────────────────────────

export function checkPrivilegedInstalls(docs: Doc[]): { violations: Violation[]; stats: Stats } {
  const violations: Violation[] = []
  const scanned: PrivilegedJob[] = []
  let jobsSeen = 0

  const scan = (where: string, because: string, steps: readonly Step[]) => {
    scanned.push({ where, because })
    steps.forEach((step, i) => {
      if (typeof step.run !== 'string') return
      const at = `${where} step ${i + 1} (${step.name ?? 'run'})`
      for (const v of violationsInScript(step.run)) {
        violations.push({ rule: v.rule, where: at, problem: `${v.problem}. This job is privileged: ${because}.` })
      }
    })
  }

  for (const doc of docs as DocWithPermissions[]) {
    // A composite action runs inside whichever job calls it, so it is held to the privileged standard.
    if (doc.data.runs?.steps) {
      scan(doc.file, 'a composite action runs inside the job that calls it, including a privileged one', doc.data.runs.steps)
      continue
    }
    for (const [id, job] of Object.entries(doc.data.jobs ?? {})) {
      jobsSeen += 1
      const because = privilegeOf(doc, job as JobWithPermissions)
      if (because !== undefined) scan(`${doc.file}:${id}`, because, job.steps ?? [])
    }
  }
  return { violations, stats: { scanned, jobsSeen } }
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.cwd()
  const { violations, stats } = checkPrivilegedInstalls(loadDocs(root))
  console.log(`check-privileged-installs: scanned ${stats.scanned.length} privileged job(s) / composite action(s) of ${stats.jobsSeen} job(s):`)
  for (const s of stats.scanned) console.log(`  ${s.where}  (${s.because})`)
  if (stats.scanned.length === 0) {
    console.error('::error::no privileged job was found at all; the rail is looking at the wrong place, so it is refusing to pass')
    process.exit(1)
  }
  for (const v of violations) console.error(`::error title=${v.rule} privileged install::${v.where}: ${v.problem}`)
  if (violations.length > 0) {
    console.error(`\n${violations.length} violation(s). A tool fetched at run time inside a job that signs or publishes undoes the signature. See scripts/ci/check-privileged-installs.ts.`)
    process.exit(1)
  }
  console.log('OK: no privileged job fetches a program without a lockfile.')
}
