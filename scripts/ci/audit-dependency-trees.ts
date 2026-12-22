#!/usr/bin/env bun
/**
 * audit-dependency-trees.ts — every dependency tree the repo resolves, audited (#3389, #3921).
 *
 * The Bun trees are planned and run here; Cargo, RubyGems, pip and SwiftPM lockfiles in
 * audit-ecosystems.ts, which also refuses any other lockfile.
 *
 * `bun audit` reads the lockfile of the directory it runs in, nothing else. The root
 * `workspaces` list pulls `packages/*`, `apps/worker`, `src/client` and `site` into the root lockfile;
 * `signal-notifier/` and `sip-bridge/` are NOT in it and resolve independently with their
 * own `bun.lock`. The `audit` job used to run `bun audit` once at the root, so an advisory
 * in either sidecar could never fail CI — and a hand-run audit of `signal-notifier/` found
 * six high-severity ones while the check stayed green for a year of commits.
 *
 * Nothing is listed here. The set of trees is DERIVED from what git tracks:
 *
 *   - a tree is a directory holding a tracked lockfile (`bun.lock`);
 *   - a lockfile in a format `bun audit` cannot read (npm, yarn, pnpm) is a hard error —
 *     a tree nothing audits is exactly the defect this script exists to prevent;
 *   - every tracked `package.json` must be a tree root or a workspace member of one
 *     (matched against that tree's own `workspaces` globs); a manifest that is neither
 *     is a dependency tree with no lockfile, which nothing audits either, so it is a
 *     hard error too.
 *
 * So a fourth sidecar added tomorrow is audited the day its lockfile lands, and one added
 * without a lockfile fails CI until it has one.
 *
 * WHAT A FINDING MAY DO (#3796) is decided in audit-policy.ts, from two audits per tree:
 * `bun audit --prod` (what ships: the server runtime and the client libraries bundled into
 * the apps) and the full `bun audit`. Shipped high/critical blocks every merge; tooling-only
 * critical blocks every merge; tooling-only high blocks a PR that changes a manifest or
 * lockfile and is otherwise tracked with a 7-day deadline (audit-tracking.ts), after which it
 * blocks every merge. The dated entries in `.github/ci/audit-allowlist.txt` apply to both
 * scopes until their date passes. Every dated exception is judged here (datedProblems): that
 * file, each tracked deny.toml and audit.toml ignore — cargo-deny honours a lapsed one — and
 * the Kotlin SAST version overrides. A lapsed or undated one fails the run. So does output
 * nothing can read — an empty or errored `bun audit`, an unreadable tracking list the verdict
 * needs; it is never read as "no advisories".
 *
 *   bun scripts/ci/audit-dependency-trees.ts --deps-changed=git --tracking-file=<f>   gate (CI)
 *   bun scripts/ci/audit-dependency-trees.ts --sync-tracking                          scheduled audit
 *   bun scripts/ci/audit-dependency-trees.ts --list                                   print the trees and exit
 *
 * Needs `cargo` + `cargo-deny` and `osv-scanner` on PATH (versions pinned in ci.yml / audit.yml).
 *
 * `--deps-changed` is `true` (default — the strict reading), `false`, or `git`: diff
 * HEAD^1..HEAD, which is this change on a PR merge ref and on a merge-queue entry.
 *
 * A RustSec notice (unmaintained, unsound) is not a vulnerability and gets no deadline: it
 * blocks only the change that introduces it (see introduces()), and is a warning everywhere
 * else. deny.toml's dated ignores are the way to accept one.
 *
 * A yanked crate blocks every run, whether or not this change touched it: its registry has
 * withdrawn that version. Update the lockfile, or accept it with a dated ignore in deny.toml.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import {
  AuditUnreadableError,
  changesDependencies,
  classify,
  decide,
  IGNORE_MAX_DAYS,
  ignoreEntries,
  overrideEntries,
  parseAllowlist,
  parseAuditJson,
  parseDated,
  parseTracking,
  renderVerdict,
  type Advisory,
  type Finding,
  type TrackingRecord,
} from './audit-policy'
import { auditLocks, lockedCrates, planLockfiles, type Notice, type Yanked } from './audit-ecosystems'
import { applySync, listTrackingIssues, planSync } from './audit-tracking'

export const ALLOWLIST_PATH = '.github/ci/audit-allowlist.txt'
export const OVERRIDES_PATH = 'scripts/ci/kotlin-sast/overrides.txt'
/** The files that can mute a crate advisory: cargo-deny reads deny.toml, cargo-audit audit.toml. */
const IGNORE_FILE_RE = /(^|\/)(deny|audit)\.toml$/

/** Every advisory ignore and version override whose date no longer holds, as `<file>: <problem>`. */
export function datedProblems(trackedFiles: readonly string[], readText: (path: string) => string, now: Date): string[] {
  return trackedFiles.flatMap((file) => {
    const entries = IGNORE_FILE_RE.test(file) ? ignoreEntries : file === OVERRIDES_PATH ? overrideEntries : undefined
    if (!entries) return []
    return parseDated(entries(readText(file)), now, IGNORE_MAX_DAYS).problems.map((p) => `${file}: ${p}`)
  })
}

/** Lockfiles `bun audit` reads. */
const BUN_LOCKFILES: ReadonlySet<string> = new Set(['bun.lock'])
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

/** Runs one `bun audit --json` (optionally `--prod`) in a tree and returns its stdout. */
export type AuditExec = (tree: string, prod: boolean) => string

const bunAudit: AuditExec = (tree, prod) => {
  // bun is handed no severity floor and no ignore list: severity and the allowlist are applied by
  // audit-policy.ts, where they can be tested and where the scope of every suppression is visible.
  const r = spawnSync('bun', ['audit', '--json', ...(prod ? ['--prod'] : [])], { cwd: tree, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  // bun exits 1 when it FINDS advisories, so the exit code cannot separate "found" from "broke":
  // the output decides, and only output that parses counts.
  if (r.error) throw new AuditUnreadableError(`bun audit${prod ? ' --prod' : ''} in ${tree}`, String(r.error))
  if (r.stdout.trim() === '' && r.stderr.trim() !== '') {
    throw new AuditUnreadableError(`bun audit${prod ? ' --prod' : ''} in ${tree}`, r.stderr.trim().slice(0, 300))
  }
  return r.stdout
}

/** Audit every tree twice (full, then production only) and classify. Throws AuditUnreadableError. */
export function auditTrees(trees: readonly string[], exec: AuditExec = bunAudit): Finding[] {
  const all: Advisory[] = []
  const prod: Advisory[] = []
  for (const tree of trees) {
    all.push(...parseAuditJson(exec(tree, false), tree))
    prod.push(...parseAuditJson(exec(tree, true), tree))
  }
  return classify(all, prod)
}

function gitTrackedFiles(): string[] {
  const r = spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`)
  return r.stdout.split('\0').filter(Boolean)
}

function flag(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  return hit === undefined ? undefined : hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : 'true'
}

/** Whether THIS change touches a manifest or lockfile. Unreadable git history is an error, never "no". */
function depsChanged(mode: string): boolean {
  if (mode === 'true') return true
  if (mode === 'false') return false
  if (mode !== 'git') throw new Error(`--deps-changed must be true, false or git, got ${JSON.stringify(mode)}`)
  const r = spawnSync('git', ['diff', '--name-only', '-z', 'HEAD^1', 'HEAD'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`git diff HEAD^1 HEAD failed (checkout needs fetch-depth >= 2): ${r.stderr}`)
  return changesDependencies(r.stdout.split('\0').filter(Boolean))
}

/** Whether this change brings in what a notice is about. `mode` is `--deps-changed`. */
export function introduces(n: Pick<Notice, 'tree' | 'pkg' | 'version' | 'kind'>, mode: string, baseLock: (path: string) => string | null): boolean {
  if (mode !== 'git') return mode === 'true'
  const before = baseLock(`${n.tree}/Cargo.lock`)
  if (before === null) return true
  const locked = lockedCrates(before).get(n.pkg)
  // RustSec marks a crate unmaintained as a whole; any other notice is about a version, and a
  // sound copy of the same crate already in the lockfile does not make the affected one old.
  return n.kind === 'unmaintained' ? locked === undefined : !locked?.has(n.version)
}

/** A file as it was before this change; `null` when it did not exist. depsChanged() has already proved HEAD^1 does. */
function gitBaseFile(path: string): string | null {
  const r = spawnSync('git', ['show', `HEAD^1:${path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 ? r.stdout : null
}

function main(): number {
  const files = gitTrackedFiles()
  const read = (p: string): string => readFileSync(p, 'utf8')
  const plan = planTrees(files, read)
  const locks = planLockfiles(files, read)
  const problems = [...plan.problems, ...locks.problems]
  const audited = [...plan.trees, ...locks.cargo, ...locks.osv]

  if (process.argv.includes('--list')) {
    for (const t of audited) console.log(t)
    for (const p of problems) console.error(p)
    return problems.length === 0 ? 0 : 1
  }

  for (const p of problems) console.error(`::error title=unaudited dependency tree::${p}`)
  if (plan.trees.length === 0) {
    console.error('::error title=unaudited dependency tree::no tracked bun lockfile found — the audit would measure nothing')
    return 1
  }

  const now = new Date()
  const { ids: allowlist, problems: lapsed } = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'), now)
  console.log(`Auditing ${audited.length} dependency tree(s): ${audited.join(', ')}`)
  console.log(`Allowlisted advisories (${ALLOWLIST_PATH}, both scopes): ${allowlist.size}`)
  const undated = [...lapsed.map((p) => `${ALLOWLIST_PATH}: ${p}`), ...datedProblems(files, read, now)]
  for (const p of undated) console.error(`::error title=audit dated exception::${p}`)

  let findings: Finding[]
  let notices: readonly Notice[]
  let yanked: readonly Yanked[]
  try {
    const other = auditLocks(locks)
    findings = [...auditTrees(plan.trees), ...classify(other.all, other.prod)]
    notices = other.notices
    yanked = other.yanked
  } catch (e) {
    if (!(e instanceof AuditUnreadableError)) throw e
    console.error(`::error title=audit evidence unreadable::${e.message} — failing closed; this is not "no advisories"`)
    return 1
  }
  console.log(`${findings.length} advisory(ies): ${findings.filter((f) => f.scope === 'production').length} production, ${findings.filter((f) => f.scope === 'tooling').length} tooling-only`)

  const scheduled = process.argv.includes('--sync-tracking')
  let tracking: readonly TrackingRecord[] | null = null
  let changed = false
  if (scheduled) {
    // Scheduled run: no PR, so nothing "changes dependencies". Bring the issues in line, then
    // judge against what is now on GitHub. A sync that fails fails the run — a deadline nobody
    // can see is the defect this exists to prevent.
    try {
      const repo = process.env.GITHUB_REPOSITORY
      if (!repo) throw new Error('GITHUB_REPOSITORY is not set')
      const actions = planSync({ findings, allowlist, existing: listTrackingIssues(repo).issues, now })
      for (const a of actions) console.log(`tracking: ${a.kind} ${a.ghsa}${'number' in a ? ` #${a.number}` : ''}`)
      applySync(repo, actions)
      tracking = parseTracking(listTrackingIssues(repo).raw)
    } catch (e) {
      console.error(`::error title=audit tracking sync failed::${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  } else {
    const file = flag('tracking-file')
    if (file && existsSync(file)) {
      try {
        tracking = parseTracking(readFileSync(file, 'utf8'))
      } catch (e) {
        if (!(e instanceof AuditUnreadableError)) throw e
        console.error(`::error title=audit tracking unreadable::${e.message}`)
      }
    } else {
      console.warn(`::warning title=audit tracking unavailable::${file ?? 'no --tracking-file'} — a tooling-only high that needs its deadline fails closed`)
    }
    try {
      changed = depsChanged(flag('deps-changed') ?? 'true')
    } catch (e) {
      console.error(`::error title=audit scope unreadable::${e instanceof Error ? e.message : String(e)} — cannot tell whether this change touches dependencies, failing closed`)
      return 1
    }
  }

  const mode = scheduled ? 'false' : (flag('deps-changed') ?? 'true')
  let introduced = 0
  for (const n of notices) {
    const blocks = introduces(n, mode, gitBaseFile)
    if (blocks) introduced++
    console.log(`::${blocks ? 'error' : 'warning'} title=audit ${blocks ? 'blocks' : 'notes'} (${n.kind})::${n.pkg} (${n.id}, tree ${n.tree}) — ${n.title}${blocks ? '; this change introduces it — drop or upgrade the crate, or accept it with a dated ignore in deny.toml' : ''}`)
  }

  for (const y of yanked) {
    console.log(`::error title=audit blocks (yanked)::${y.pkg} ${y.version} (tree ${y.tree}) is yanked — update it (\`cargo update -p ${y.pkg}@${y.version}\`), or accept it with a dated ignore in deny.toml`)
  }

  const verdict = decide({ findings, allowlist, depsChanged: changed, tracking, now })
  console.log(`dependencies changed by this change: ${changed}`)
  for (const l of renderVerdict(verdict)) console.log(l)

  if (verdict.blocked || introduced > 0 || yanked.length > 0 || problems.length > 0 || undated.length > 0) {
    const also = [
      ...(problems.length > 0 ? [`${problems.length} unaudited tree problem(s)`] : []),
      ...(undated.length > 0 ? [`${undated.length} invalid dated exception(s)`] : []),
    ]
    console.error(`\naudit FAILED — ${[`${verdict.blocks.length + introduced + yanked.length} blocking finding(s)`, ...also].join(', ')}`)
    return 1
  }
  console.log(`\naudit passed over ${audited.length} tree(s)`)
  return 0
}

if (import.meta.main) process.exit(main())
