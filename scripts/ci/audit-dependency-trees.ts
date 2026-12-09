#!/usr/bin/env bun
/**
 * audit-dependency-trees.ts — `bun audit` over EVERY dependency tree the repo resolves (#3389).
 *
 * `bun audit` reads the lockfile of the directory it runs in, nothing else. The root
 * `workspaces` list pulls `packages/*`, `apps/worker` and `site` into the root lockfile;
 * `signal-notifier/` and `sip-bridge/` are NOT in it and resolve independently with their
 * own `bun.lock`. The `audit` job used to run `bun audit` once at the root, so an advisory
 * in either sidecar could never fail CI — and a hand-run audit of `signal-notifier/` found
 * six high-severity ones while the check stayed green for a year of commits.
 *
 * Nothing is listed here. The set of trees is DERIVED from what git tracks:
 *
 *   - a tree is a directory holding a tracked lockfile (`bun.lock` / `bun.lockb`);
 *   - a lockfile in a format `bun audit` cannot read (npm, yarn, pnpm) is a hard error —
 *     a tree nothing audits is exactly the defect this script exists to prevent;
 *   - every tracked `package.json` must be a tree root or a workspace member of one
 *     (matched against that tree's own `workspaces` globs); a manifest that is neither
 *     is a dependency tree with no lockfile, which nothing audits either, so it is a
 *     hard error too.
 *
 * So a fourth sidecar added tomorrow is audited the day its lockfile lands, and one added
 * without a lockfile fails CI until it has one. The advisory policy is unchanged and shared
 * by every tree: `--audit-level=high`, plus the dated, individually justified entries in
 * `.github/ci/audit-allowlist.txt`.
 *
 *   bun scripts/ci/audit-dependency-trees.ts            audit every tree (CI)
 *   bun scripts/ci/audit-dependency-trees.ts --list     print the trees and exit
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'

export const ALLOWLIST_PATH = '.github/ci/audit-allowlist.txt'

/** Lockfiles `bun audit` reads. */
const BUN_LOCKFILES: ReadonlySet<string> = new Set(['bun.lock', 'bun.lockb'])
/** Lockfiles other package managers write; `bun audit` cannot read them, so nothing would audit them. */
const FOREIGN_LOCKFILES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
])

export interface TreePlan {
  /** Repo-relative directories to run `bun audit` in, sorted; `.` is the root. */
  readonly trees: readonly string[]
  /** Everything that would leave a tracked dependency tree unaudited. Empty means the plan is sound. */
  readonly problems: readonly string[]
}

/** `workspaces` globs from a package.json's text (array form or `{ packages: [] }` form). */
export function workspaceGlobs(packageJson: string): readonly string[] {
  const parsed: unknown = JSON.parse(packageJson)
  if (typeof parsed !== 'object' || parsed === null || !('workspaces' in parsed)) return []
  const ws = parsed.workspaces
  if (Array.isArray(ws)) return ws.filter((g): g is string => typeof g === 'string')
  if (typeof ws === 'object' && ws !== null && 'packages' in ws && Array.isArray(ws.packages)) {
    return ws.packages.filter((g): g is string => typeof g === 'string')
  }
  return []
}

const dirOf = (file: string): string => {
  const d = posix.dirname(file)
  return d === '' ? '.' : d
}

const relativeTo = (root: string, dir: string): string => (root === '.' ? dir : dir.slice(root.length + 1))

/**
 * Decide the trees to audit from the tracked file list.
 * @param trackedFiles repo-relative, forward-slash paths (`git ls-files`)
 * @param readText     reads a tracked file's text (only package.json files are read)
 */
export function planTrees(trackedFiles: readonly string[], readText: (path: string) => string): TreePlan {
  const problems: string[] = []
  const roots = new Set<string>()

  for (const file of trackedFiles) {
    const name = posix.basename(file)
    if (BUN_LOCKFILES.has(name)) roots.add(dirOf(file))
    else if (FOREIGN_LOCKFILES.has(name)) {
      problems.push(`${file}: a ${name} is not a format \`bun audit\` reads, so nothing audits this tree — resolve it with bun (bun.lock) or extend this script`)
    }
  }

  const treeList = [...roots].sort()
  const members = new Map<string, readonly string[]>()
  for (const root of treeList) {
    const manifest = join(root, 'package.json').replaceAll('\\', '/')
    members.set(root, trackedFiles.includes(manifest) ? workspaceGlobs(readText(manifest)) : [])
  }

  for (const file of trackedFiles) {
    if (posix.basename(file) !== 'package.json') continue
    const dir = dirOf(file)
    if (roots.has(dir)) continue
    const covered = treeList.some((root) => {
      if (root !== '.' && !dir.startsWith(`${root}/`)) return false
      const rel = relativeTo(root, dir)
      return (members.get(root) ?? []).some((glob) => new Bun.Glob(glob.replace(/\/$/, '')).match(rel))
    })
    if (!covered) {
      problems.push(`${file}: a package.json with no lockfile of its own that no tree's \`workspaces\` includes — its dependencies are audited by nothing; give it a bun.lock or add it to a workspaces list`)
    }
  }

  return { trees: treeList, problems }
}

/** `--ignore=<GHSA>` arguments for every allowlisted advisory. */
export function ignoreArgs(allowlistText: string): string[] {
  const ids: string[] = []
  for (const line of allowlistText.split('\n')) {
    const m = /^(GHSA-[a-z0-9-]+)/.exec(line)
    if (m?.[1]) ids.push(`--ignore=${m[1]}`)
  }
  return ids
}

function gitTrackedFiles(): string[] {
  const r = spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`)
  return r.stdout.split('\0').filter(Boolean)
}

function main(): number {
  const plan = planTrees(gitTrackedFiles(), (p) => readFileSync(p, 'utf8'))

  if (process.argv.includes('--list')) {
    for (const t of plan.trees) console.log(t)
    return plan.problems.length === 0 ? 0 : 1
  }

  for (const p of plan.problems) console.error(`::error title=unaudited dependency tree::${p}`)
  if (plan.trees.length === 0) {
    console.error('::error title=unaudited dependency tree::no tracked bun lockfile found — the audit would measure nothing')
    return 1
  }

  const ignores = ignoreArgs(readFileSync(ALLOWLIST_PATH, 'utf8'))
  console.log(`Auditing ${plan.trees.length} dependency tree(s): ${plan.trees.join(', ')}`)
  console.log(`Ignoring ${ignores.length} allowlisted advisories from ${ALLOWLIST_PATH}`)

  const failed: string[] = []
  for (const tree of plan.trees) {
    console.log(`\n::group::bun audit — ${tree}`)
    // Never relax --audit-level: any HIGH or CRITICAL advisory not individually
    // allowlisted fails the job.
    const r = spawnSync('bun', ['audit', '--audit-level=high', ...ignores], { cwd: tree, stdio: 'inherit' })
    console.log('::endgroup::')
    if (r.status !== 0) {
      failed.push(tree)
      console.error(`::error title=bun audit failed::${tree} has a high or critical advisory (or bun audit itself failed, exit ${r.status})`)
    }
  }

  if (failed.length > 0 || plan.problems.length > 0) {
    console.error(`\naudit FAILED — advisories/errors in: ${[...failed, ...plan.problems.map(() => 'unaudited tree')].join(', ')}`)
    return 1
  }
  console.log(`\naudit passed over ${plan.trees.length} tree(s)`)
  return 0
}

if (import.meta.main) process.exit(main())
