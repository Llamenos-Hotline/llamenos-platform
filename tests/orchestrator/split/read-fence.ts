import fs from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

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
 *
 * What it cannot see: what a child process reads on its own (`git`, `bash`, a script
 * sourcing a library). It sees the explicit paths a test hands over as arguments and
 * nothing a script opens by itself, so a narrow test whose subprocess scans the real
 * repo is a hole the fence cannot close: it belongs in the wide group.
 */

// Captured at load, before the setup file patches `fs`: the fence's own probe is not a read.
const realExists = fs.existsSync.bind(fs)

/** A word that could be a single path: no whitespace, quoting or shell syntax. */
const PATH_WORD = /^[^\s'"`$;|&<>(){}\\*?]{1,255}$/

export type ReadKind = 'content' | 'listing' | 'exists'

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
  checkSpawn(op: string, cwd: unknown, words: readonly string[]): void {
    const dir = pathOf(cwd) ?? process.cwd()
    for (const w of words) {
      if (!PATH_WORD.test(w) || !w.includes('/')) continue
      const abs = resolve(dir, w.replace(/^[A-Za-z_]+=/, ''))
      if (toRel(this.cfg.root, abs) === null) continue
      if (!realExists(abs)) continue
      this.record(`${op} argument`, 'content', abs)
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
    lines.push(`  ${v.kind.padEnd(7)} ${v.path}  (${v.op})`)
  }
  return lines.join('\n')
}
