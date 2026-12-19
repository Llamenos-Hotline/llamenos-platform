import fs from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'

/**
 * The read fence for the NARROW orchestrator-test group (#3817).
 *
 * The narrow group runs only when the CI `orchestrator` flag is true, and that flag
 * is a path regex in `.github/scripts/detect-changed-platforms.sh`. The regex is
 * sound exactly as long as the group reads nothing it does not name. Nothing else
 * checks that: a test that starts reading `apps/worker/` still passes, the regex
 * still says a backend-only change skips it, and the gate goes green having measured
 * nothing. So the group runs under this fence. It watches every `fs` read a test
 * makes, and every repo path a test hands to a child process, and a read of a repo
 * path outside what `narrow-inputs.ts` declares fails the test file that made it,
 * in the PR that adds the read.
 *
 * Three kinds of read are told apart, because they answer differently to a change:
 *
 *   content  reads one file. Declared by its exact path, or by a directory prefix
 *            (a trailing `/`).
 *   exists   asks whether a path exists or what type it is (stat, access,
 *            existsSync). Same declarations, and also accepts a directory that
 *            merely contains a declared input: removing the last declared input
 *            under it is itself a change to a declared input.
 *   listing  enumerates a directory (readdir, opendir, a recursive copy). Its answer changes
 *            when a file is ADDED under it, so only a declared directory prefix
 *            covers it — an exact file entry never does.
 *   tree     runs `git` against the repository itself (`git ls-files`, `git diff`,
 *            `git log`…). Git's output is the whole tracked tree or its history, and
 *            the fence cannot see which paths it covered, so no declaration can
 *            describe it: it is never covered. A test that does this is wide.
 *            `trackedFiles()` (`tests/orchestrator/codeowners.ts`) is this read.
 *
 * What it cannot see: what any other child process reads on its own (`bash`, a script
 * sourcing a library). It sees the explicit paths a test hands over as arguments and
 * nothing a script opens by itself, so a narrow test whose subprocess scans the real
 * repo is a hole the fence cannot close: it belongs in the wide group. `git` is the
 * one program whose reads are the repository's by definition, so it is the one the
 * fence does name: a `git` run in the repo (its working directory, `-C`, `--git-dir`
 * or `--work-tree`) is a `tree` read. A `git` run in a scratch directory is not.
 */

// Captured at load, before the setup file patches `fs`: the fence's own probe is not a read.
const realExists = fs.existsSync.bind(fs)

/** A word that could be a single path: no whitespace, quoting or shell syntax. */
const PATH_WORD = /^[^\s'"`$;|&<>(){}\\*?]{1,255}$/

export type ReadKind = 'content' | 'listing' | 'exists' | 'tree'

export interface FenceConfig {
  /** Absolute repo root. */
  root: string
  /** Repo-relative trees the group owns: reads inside them are never fenced. */
  ownTrees: readonly string[]
  /** Repo-relative declared inputs: a file path, or a directory prefix ending in `/`. */
  inputs: readonly string[]
}

export interface Violation {
  /** Repo-relative path that was read . */
  path: string
  kind: ReadKind
  op: string
}

/** Repo-relative, `/`-separated path of `p`, `''` for the root, `null` outside the repo. */
export function toRel(root: string, p: string): string | null {
  // A relative path resolves against the process's CURRENT directory, which a test
  // may have moved into a scratch repo: that is where the read really lands.
  const rel = relative(root, resolve(p))
  if (rel === '') return ''
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

const underTree = (rel: string, tree: string): boolean => {
  const t = tree.replace(/\/$/, '')
  return rel === t || rel.startsWith(`${t}/`)
}

/** Tool boilerplate at any depth: vite, vitest and node resolve through it on every run. */
const isToolBoilerplate = (rel: string): boolean => rel.split('/').includes('node_modules')

/** Is a read of `rel` (repo-relative, `/`-separated, never the root) of this kind covered by `inputs`? */
export function covered(rel: string, kind: ReadKind, inputs: readonly string[]): boolean {
  // The tree is whatever git says it is; no declared path can stand for it.
  if (kind === 'tree') return false
  for (const input of inputs) {
    if (input.endsWith('/')) {
      if (underTree(rel, input)) return true
      // The directory merely containing a declared input answers an existence question.
      if (kind === 'exists' && input.startsWith(`${rel}/`)) return true
      continue
    }
    if (kind === 'listing') continue
    if (rel === input) return true
    if (kind === 'exists' && input.startsWith(`${rel}/`)) return true
  }
  return false
}

/**
 * `git` subcommands that read the repository's own metadata and never its tracked
 * files or history. `remote` reads `.git/config` (`actualRepository()` in
 * `repo-identity.ts` asks for the origin URL); it cannot change with a source edit.
 */
const GIT_METADATA_ONLY: ReadonlySet<string> = new Set(['remote'])

/**
 * Subcommands that touch only the object database of the repository `--git-dir` names,
 * never the work tree. With a `--git-dir` and no `--work-tree` they read only that
 * repository, whatever the working directory is (`merge-sim.ts` merges a file's three
 * versions in a throwaway object store this way). Any other subcommand with that same
 * `--git-dir` may read the work tree, which defaults to the working directory.
 */
const GIT_OBJECT_STORE_ONLY: ReadonlySet<string> = new Set(['cat-file', 'hash-object', 'mktree', 'commit-tree', 'merge-tree', 'update-ref', 'worktree'])

/** Global options that take their value as the NEXT word. */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'])

export interface GitCall {
  /** The first non-option word after `git`, `''` when there is none. */
  subcommand: string
  /** Directories whose repository the call reads: where it starts (after each `-C`), or `--git-dir` / `--work-tree`. */
  dirs: string[]
}

/** Options of `init` and `clone` that take their value as the next word, so it is not the target. */
const GIT_TARGET_VALUE_OPTIONS = new Set(['-b', '--initial-branch', '--branch', '--template', '--separate-git-dir', '--object-format', '--shared', '-o', '--origin', '--depth', '--reference', '--config', '--filter', '-j', '--jobs'])

function positionals(args: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const w = args[i] as string
    if (w === '--') { out.push(...args.slice(i + 1)); break }
    if (!w.startsWith('-')) { out.push(w); continue }
    if (GIT_TARGET_VALUE_OPTIONS.has(w)) i++
  }
  return out
}

/** A git URL or scp-style address, as opposed to a path on this machine. */
const REMOTE_SOURCE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/|^[^/\s]+@[^/\s]+:/

/**
 * Parse the words after `git` (up to the end of that command) as git itself reads them.
 *
 * `git init <dir>` and `git clone <source> <dir>` do not read the directory they run
 * in: the first names where it creates a repository, the second what it copies from.
 */
export function parseGitCall(args: readonly string[], startDir: string): GitCall {
  let dir = startDir
  const named: string[] = []
  let subcommand = ''
  let gitDir = false
  let workTree = false
  let i = 0
  for (; i < args.length; i++) {
    const w = args[i] as string
    if (!w.startsWith('-')) { subcommand = w; break }
    if (w === '-C') { const v = args[++i]; if (v !== undefined) dir = resolve(dir, v); continue }
    const eq = w.indexOf('=')
    const name = eq === -1 ? w : w.slice(0, eq)
    if (!GIT_VALUE_OPTIONS.has(name)) continue
    const v = eq === -1 ? args[++i] : w.slice(eq + 1)
    if (v === undefined) continue
    if (name === '--git-dir') { gitDir = true; named.push(resolve(startDir, v)) }
    if (name === '--work-tree') { workTree = true; named.push(resolve(startDir, v)) }
  }
  const positional = positionals(args.slice(i + 1))
  if (subcommand === 'init') return { subcommand, dirs: [resolve(dir, positional[positional.length - 1] ?? '.')] }
  if (subcommand === 'clone') {
    const source = positional[0]
    return { subcommand, dirs: source === undefined || REMOTE_SOURCE.test(source) ? [] : [resolve(dir, source)] }
  }
  if (!gitDir && !workTree) return { subcommand, dirs: [dir] }
  // An out-of-tree `--git-dir` alone leaves the work tree at the working directory, which
  // only the commands that touch the object store alone are free of.
  return { subcommand, dirs: gitDir && !workTree && !GIT_OBJECT_STORE_ONLY.has(subcommand) ? [...named, dir] : named }
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh'])
/** Words, and the operators that end a command (a newline included). */
const SHELL_TOKEN = /&&|\|\||[;|&()`\n]|[^\s;|&()`]+/g
const SHELL_OPERATOR = /^(&&|\|\||[;|&()`\n])$/
/** Words after which a command starts: keywords and the prefixes that run the next word. */
const COMMAND_PREFIX = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'exec', 'time', 'sudo', 'command', 'env', 'xargs', '-c'])

/**
 * Every `git` call this spawn makes. Direct (`spawn('git', args)`) when the program
 * is git; otherwise, for a shell (a command line, `shell: true`, or `bash -c`), every
 * word `git` that stands where a command starts. A `git` inside an `echo`'s text is
 * not one; a `git` anywhere a command can start is, whether or not the script gets there.
 */
export function gitCallsOf(program: string, argv: readonly string[], shell: boolean, startDir: string): GitCall[] {
  if (!shell && basename(program) === 'git') return [parseGitCall(argv, startDir)]
  if (!shell && !SHELLS.has(basename(program))) return []
  const tokens = [program, ...argv].flatMap((w) => [...(w.match(SHELL_TOKEN) ?? []), '\n']).map((t) => t.replace(/^['"]|['"]$/g, ''))
  const calls: GitCall[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (basename(tokens[i] as string) !== 'git') continue
    const prev = tokens[i - 1]
    const atCommand = prev === undefined || SHELL_OPERATOR.test(prev) || COMMAND_PREFIX.has(prev) || /^[A-Za-z_]\w*=/.test(prev)
    if (!atCommand) continue
    const rest: string[] = []
    for (let j = i + 1; j < tokens.length && !SHELL_OPERATOR.test(tokens[j] as string); j++) rest.push(tokens[j] as string)
    calls.push(parseGitCall(rest, startDir))
  }
  return calls
}

export class ReadFence {
  readonly violations: Violation[] = []
  /** Every repo path read outside the owned trees, for the audit report. */
  readonly observed = new Map<string, Set<ReadKind>>()
  /** One sample `op` per observed path and kind, so an audit says WHICH call read it. */
  readonly ops = new Map<string, string>()

  constructor(private readonly cfg: FenceConfig) {}

  /** Record one read. */
  check(op: string, kind: ReadKind, target: unknown): void {
    const raw = pathOf(target)
    if (raw === undefined) return
    this.record(op, kind, raw)
  }

  /**
   * Record a child process: each argument that is an explicit path (it contains a
   * `/`) naming an existing repo path is a content read of it. The working directory
   * is NOT counted: nearly every spawn in the suite leaves it at the repo root while
   * reading only what it is handed, so a rule on it would flag all of them and could
   * not be satisfied by declaring anything.
   */
  checkSpawn(op: string, cwd: unknown, words: readonly string[], git?: { program: string; argv: readonly string[]; shell: boolean }): void {
    const dir = pathOf(cwd) ?? process.cwd()
    if (git) this.checkGit(op, gitCallsOf(git.program, git.argv, git.shell, resolve(dir)))
    for (const w of words) {
      if (!PATH_WORD.test(w) || !w.includes('/')) continue
      const abs = resolve(dir, w.replace(/^[A-Za-z_]+=/, ''))
      if (toRel(this.cfg.root, abs) === null) continue
      if (!realExists(abs)) continue
      this.record(`${op} argument`, 'content', abs)
    }
  }

  /**
   * A `git` run in the repo reads the tracked tree or its history, whatever its output
   * says; one run in a scratch directory (a temp dir the test built) reads nothing here.
   */
  private checkGit(op: string, calls: readonly GitCall[]): void {
    for (const call of calls) {
      if (GIT_METADATA_ONLY.has(call.subcommand)) continue
      const inRepo = call.dirs.map((d) => toRel(this.cfg.root, d)).find((rel): rel is string => rel !== null && !this.cfg.ownTrees.some((t) => underTree(rel, t)))
      if (inRepo === undefined) continue
      const where = inRepo === '' ? '.' : inRepo
      const shown = `git ${call.subcommand} (in ${where})`
      const kinds = this.observed.get(shown) ?? new Set<ReadKind>()
      kinds.add('tree')
      this.observed.set(shown, kinds)
      this.ops.set(`tree ${shown}`, op)
      this.violations.push({ path: shown, kind: 'tree', op })
    }
  }

  private record(op: string, kind: ReadKind, raw: string): void {
    const rel = toRel(this.cfg.root, raw)
    if (rel === null) return // outside the repo: temp dirs, $HOME, system files
    // The root itself: tooling stats it constantly.
    if (rel === '') return
    if (this.cfg.ownTrees.some((t) => underTree(rel, t)) || isToolBoilerplate(rel)) return
    const shown = rel
    const kinds = this.observed.get(shown) ?? new Set<ReadKind>()
    kinds.add(kind)
    this.observed.set(shown, kinds)
    this.ops.set(`${kind} ${shown}`, op)
    if (covered(rel, kind, this.cfg.inputs)) return
    this.violations.push({ path: shown, kind, op })
  }
}

function pathOf(target: unknown): string | undefined {
  if (typeof target === 'string') return target
  if (target instanceof URL) return target.protocol === 'file:' ? decodeURIComponent(target.pathname) : undefined
  if (Buffer.isBuffer(target)) return target.toString()
  return undefined // a file descriptor: its path was checked when it was opened
}

export function describeViolations(vs: readonly Violation[]): string {
  const seen = new Set<string>()
  const lines: string[] = []
  for (const v of vs) {
    const key = `${v.kind} ${v.path}`
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(`  ${v.kind} ${v.path}  (${v.op})`)
  }
  return lines.join('\n')
}
