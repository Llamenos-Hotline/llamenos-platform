import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve as resolvePath, sep } from 'node:path'
import { checkScopeRouting } from './scope.js'
import { reviewLanesFor } from './route.js'
import { classifyImpact, isGeneratedArtifactPath } from './impact.js'
import { NEVER_WRITE_PATHS, GRANT_EXCLUDED_PATHS, GRANT_EXCLUSION_EXCEPTIONS } from './config.js'
import {
  secretFinding, secretRefusal, trustAnchorDigest, trustAnchorFinding, type TrustAnchorContent,
  type WriteFinding,
} from './write-gate.js'
import type { TrustSnapshotChange } from '../../packages/protocol/tools/trust-snapshot.js'
import { scrubSecrets } from './github-app.js'
import { judgeFragmentChange, type FragmentRoute, type LaneScopeDelta } from './fragment-route.js'
import { withVerificationMarker } from './review-and-merge-guards.js'
import { resolveVitestNode, withNodeOnPath, type NodeResolutionDeps } from './node-runtime.js'
import type { Lane } from './config.js'

const execFileAsync = promisify(execFile)

/**
 * Why a PR whose branch names no lane may still write the supply chain (#3308).
 *
 * A branch that is not `fleet/<lane>/<item>` has no lane, so it owns no
 * supply-chain path and is refused every one (`checkScopeRouting`). Two kinds
 * of PR are automation, not authors, and cannot be given a lane: knope's
 * release PR and Dependabot's bumps. Each is recognised by something its
 * sender cannot pick freely — the SHAPE of the diff, or the verified identity
 * of the PR author and every commit — and NEVER by the branch name
 * (`ci.ts` `automatedProvenance`). Only `runVerifyCi` constructs one.
 */
export interface AutomatedProvenance {
  kind: 'release-pr' | 'bot-authored'
  /** What was established, for the job log and the report. */
  reason: string
}

export interface VerifyInput {
  /**
   * Where git runs. This must be a TRUSTED checkout: in CI it is the PR's
   * BASE commit, never the head. Everything this function decides — the
   * changed-file list, and therefore scope, never-write and impact — is
   * computed by git here, from repository history, with no code from the
   * commit under judgement executing anywhere.
   */
  worktree: string
  /** The right-hand side of the diff range. In CI this is the PR's head SHA,
   *  fetched into the base checkout as an object — not checked out. */
  branch: string
  /** The left-hand side of the diff range. Defaults to `origin/main`; CI
   *  passes the PR's base SHA so the range is exactly the PR's own change. */
  base?: string
  lane: Lane
  /**
   * Every configured lane, so the files outside the authoring lane can be
   * attributed to the lanes that should review them (`reviewLanes`). Optional,
   * and it changes the REPORT only, never the verdict: callers that cannot
   * enumerate lanes (the dispatcher's own verify, the review loop) omit it and
   * the report simply names no reviewing lanes.
   */
  allLanes?: Lane[]
  /**
   * Scope and impact only — used by the `fleet/review` CI job, where
   * `fleet/verify` is the job that runs the diff-targeted tests and running
   * them a second time buys no extra signal. A report produced this way has
   * `testsRun: []` and `testsPassed: undefined`, so it can never be mistaken
   * for one whose tests passed: `buildGateTrace` renders it `tests=none`.
   */
  skipTests?: boolean
  /**
   * Where the diff-targeted tests run. Defaults to `worktree` (the fleet's
   * own worker on the operator's box, where the two are the same tree). CI
   * passes a `git archive` export of the head instead, so the tests run
   * against the PR's files while every DECISION above was already made from
   * the base checkout.
   *
   * Only the export's TEST CODE runs, and only inside vitest's forked
   * workers. Everything that runs in vitest's MAIN process — the process that
   * writes the result file and owns the exit code this gate reads — comes
   * from `worktree`: the runner binary, the config's contents, the dependency
   * tree. See `prepareTestRoot`.
   */
  testDir?: string
  /**
   * The environment the vitest child runs in. Absent means the caller's own
   * (the fleet's worker worktree on the operator's box, where that is the
   * point); a caller that runs a commit it did not dispatch itself (#2738's
   * re-verification of an open PR's head) passes a scrubbed one so the code
   * under test never inherits the fleet's credentials.
   */
  testEnv?: NodeJS.ProcessEnv
  /**
   * Set only for a PR that is provably automation (`AutomatedProvenance`). It
   * lifts the supply-chain refusal and nothing else: never-write still binds
   * it absolutely. Absent is the strict case, and it is the default for every
   * caller — a lane-less PR with no provenance is refused the supply chain.
   */
  automated?: AutomatedProvenance
  /** Seam for the Node lookup (`resolveVitestNode`); production never sets it. */
  nodeResolution?: NodeResolutionDeps
}

export interface VerifyReport {
  passed: boolean
  reasons: string[]
  changedFiles: string[]
  addedLines: number
  impact: 'low' | 'high'
  impactReasons: string[]
  testsRun?: string[]
  testsPassed?: boolean
  /**
   * True when a test target failed WITHOUT reaching a verdict — the runner
   * crashed, wrote no result file or an unreadable one, or the host had no
   * Node it could run on — and NO target produced a real red result. Always
   * accompanies `testsPassed: false`. The gate trace renders it
   * `tests=<suite>:crash`, so "the head's tests are red" and "the runner never
   * ran them" stop sharing a word (#2738). Both still fail THIS gate, but a
   * crash is an infrastructure outcome: the review loop, the ledger and the
   * re-entry pass treat it as "no verdict yet", never as an adverse one
   * (#2889). One real red result alongside a crash is a red head, not a crash.
   */
  testsRunnerCrashed?: boolean
  /** One line per target whose result file was read and was green — the
   *  positive evidence behind `testsPassed: true`, printed in the job log. */
  testResults?: string[]
  /**
   * The exact commit this report examined: the resolved right-hand side of
   * the diff range, captured once, up front. It no longer has to be compared
   * against anything at merge time: a commit status is attached to ONE SHA,
   * so GitHub itself refuses to merge a head that does not carry its own
   * green `fleet/verify`. It survives as the `sha=` field of the gate trace,
   * which `llamenos-fleet status <issue>` reads back. `undefined` only when
   * `git rev-parse` itself failed — which already implies `passed: false`.
   */
  verifiedCommit?: string
  /** The trust-anchor files this diff touches and the content digest of that change (`trustAnchorDigest`;
   *  absent when the files' bytes could not be read) — present only when it touched one. Information, never a
   *  gate (#3189): the human sign-off on these files is asked for at the release, where the check runs from
   *  the last release's tree, not once per PR. The digest shown here is the same one a release sign-off names
   *  when the PR's change is the whole change since that release. */
  trustAnchors?: { files: string[]; digest?: string }
  /**
   * How the trust snapshot (`packages/protocol/tools/trust-snapshot.ts`) moved
   * between the merge base and the head — present only when the diff touches a
   * file the extractor reads. Information, not a gate: a changed snapshot is
   * shown here and in the PR's own diff of `trust.snapshot.json`, and the human
   * sign-off is asked for where a client artifact is produced (#3069).
   */
  trustSnapshot?: TrustSnapshotChange
  /**
   * The other lanes whose files this diff touches, each with the files that
   * name it — who should REVIEW the PR (#3056). Routing metadata only: a
   * cross-lane diff is the intended shape of a full-stack PR (#2979), so it
   * never fails the gate and never needs a label. Present only when the
   * caller supplied `allLanes`; absent is "not asked", not "no other lane".
   */
  reviewLanes?: { lane: string; files: string[] }[]
  /**
   * Present when the supply-chain refusal was LIFTED for this PR because it is
   * automation (`AutomatedProvenance`) — shown, so a green `scope=pass` over a
   * CI or manifest diff always says why it was not refused (#3308).
   */
  supplyChainWaivedFor?: AutomatedProvenance
  /**
   * The per-lane owned / not-owned path change a fragment edit makes, merge
   * base to head (#3537) — present whenever the diff touches a fragment, so a
   * reviewer sees the change in authority rather than diffing prose for it.
   */
  laneScopeDelta?: LaneScopeDelta[]
  /** Present when the fragment route lifted the supply-chain refusal (#3537). */
  fragmentRoute?: FragmentRoute
}

/** Parses `git diff --name-only` output. Blank lines (a trailing newline, or
 *  one stray in the middle) are dropped rather than kept as an empty-string
 *  "changed file" that would then vacuously match every glob. */
export function changedFilesFrom(diffNameOnly: string): string[] {
  return diffNameOnly.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
}

/**
 * The REVIEWABLE added-line count of a diff, from `git diff --numstat -z`
 * (`<added>\t<deleted>\t<path>\0` per file; `-z` so a path is never quoted).
 *
 * It reads git's own per-file totals rather than re-parsing hunk text. The
 * text parser this replaced told a file header from content POSITIONALLY (a
 * `+++ ` line right after a `--- ` line), and a removed line `-- x` followed by
 * an added line `++ y` renders as exactly that pair — so a hunk body could
 * forge a header, and once a header decides which file's lines are left out of
 * the count (#2641), forging one would hide a real file's lines from the
 * threshold. A numstat entry names its path outside the hunk text altogether.
 *
 * Generated artifacts (`isGeneratedArtifactPath`) are left out: their size is a
 * function of the schema, not of the change, and `migration-drift` guards them
 * independently. A binary file reports `-` and counts as 0, as before.
 */
export function addedLinesFromNumstat(numstatZ: string): number {
  let n = 0
  for (const entry of numstatZ.split('\0')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(entry.replace(/^\n/, ''))
    if (m === null) continue
    const [, added, , path] = m
    if (added === undefined || path === undefined || added === '-') continue
    if (isGeneratedArtifactPath(path)) continue
    n += Number(added)
  }
  return n
}

interface TestRoute {
  prefix: string
  config: string
  /**
   * The SUITE this route runs — the WHOLE of `config`'s own `include` set.
   * A label: it names the suite in the gate trace (`tests=<suite>:pass`) and
   * in the result filename, and it is NEVER passed to vitest as a filter.
   *
   * It used to be, and that was #1587. The label was `apps/worker` and it
   * went to vitest as a positional filename filter, while
   * `vitest.unit.config.ts` — the config the real `backend-unit` suite runs —
   * also includes `deploy/docker/tests/**`. So the gate ran 5206 of the
   * suite's 5280 tests, found no failure among them, and certified a head
   * whose `backend-unit` was RED. `tests=apps/worker:pass` reads as "the
   * backend's tests pass"; it meant "the tests whose path contains
   * apps/worker pass", and the narrowing was invisible in the output.
   *
   * There is no filter any more: the gate runs exactly what the suite runs,
   * so the two cannot disagree about which tests are the backend's. The
   * label is therefore the suite's own name (`vitest.unit.config.ts` calls
   * itself `worker-unit`), never a path, so it cannot imply a scope again.
   */
  suite: string
}

/**
 * Diff-targeted, not whole-repo: a route maps a changed path prefix to the
 * ONE vitest config that covers it, so verifyMechanical runs only the suites
 * relevant to what the worker actually touched — but each of those suites
 * WHOLE, exactly as CI runs it (see `TestRoute.suite`).
 *
 * Order matters only in that both orchestrator source and its own tests route
 * to the same fleet suite — a worker's change to `tests/orchestrator/*.test.ts`
 * must re-run the fleet suite exactly as a change to `orchestrator/src/*.ts`
 * would, not silently skip verification because the path prefix looked like
 * "just tests". `deploy/docker/tests/` is here for the same reason, in the
 * other direction: those files EXECUTE inside the `worker-unit` suite, so
 * editing one must re-run that suite rather than nothing at all.
 *
 * Every `include` glob of every config named here is covered by one of these
 * prefixes — derived from the configs themselves, and pinned by a rail in
 * tests/orchestrator/verify-runs-the-whole-suite.test.ts so a glob added to
 * a config cannot leave the gate running a suite it cannot be triggered by.
 */
const TEST_ROUTES: readonly TestRoute[] = [
  { prefix: 'tests/orchestrator/', config: 'vitest.orchestrator.config.ts', suite: 'orchestrator' },
  { prefix: 'orchestrator/', config: 'vitest.orchestrator.config.ts', suite: 'orchestrator' },
  { prefix: 'apps/worker/', config: 'vitest.unit.config.ts', suite: 'worker-unit' },
  { prefix: 'deploy/docker/tests/', config: 'vitest.unit.config.ts', suite: 'worker-unit' },
]

function routesFor(changed: string[]): TestRoute[] {
  const seen = new Set<string>()
  const out: TestRoute[] = []
  for (const f of changed) {
    for (const r of TEST_ROUTES) {
      if (f.startsWith(r.prefix) && !seen.has(r.suite)) {
        seen.add(r.suite)
        out.push(r)
      }
    }
  }
  return out
}

/** The `include` globs of the configs `TEST_ROUTES` names, read off the
 *  configs themselves. Exported for the rail that checks every one of them is
 *  reachable through some route prefix — the gate and the suite must not be
 *  able to disagree about which files are a suite's tests (#1587). */
export function routedConfigs(): { config: string; prefixes: string[] }[] {
  const byConfig = new Map<string, string[]>()
  for (const r of TEST_ROUTES) {
    byConfig.set(r.config, [...(byConfig.get(r.config) ?? []), r.prefix])
  }
  return [...byConfig].map(([config, prefixes]) => ({ config, prefixes }))
}

/**
 * Maps changed files to the test suites they touch. Deliberately returns `[]`
 * — never `['.']` or any other whole-suite sentinel — when nothing maps: a
 * README-only diff has no suite to run, and falling back to "everything" is
 * exactly the slow, diff-irrelevant behaviour this function exists to avoid.
 */
export function testTargetsFor(changed: string[]): string[] {
  return routesFor(changed).map((r) => r.suite)
}

/**
 * Atlas's scar, made mechanical: a previous version of this gate built a
 * `bash -lc` string out of worker-authored filenames, so a committed file
 * named `$(...)` would have executed inside the process holding every
 * credential the orchestrator has. `verifyMechanical` only ever runs test
 * targets via `execFile` argv — never a shell — which already closes that
 * hole for command substitution. This check is the belt-and-suspenders
 * layer on top: even without shell interpretation, a leading `-` can still
 * be read as a CLI flag by the test runner itself (silently disabling
 * coverage, or worse), and `..` can walk a "test target" outside the repo
 * entirely. Restricting to an allowlisted character set removes every shell
 * metacharacter as a possibility too, so a future refactor that starts
 * deriving targets from diff content — rather than this file's fixed,
 * hardcoded route table — does not reopen the hole by accident. Treat this
 * as load-bearing, not defensive.
 *
 * Fix-round finding (V2): the original character-class allowlist accepted a
 * LEADING `/` — `/etc/passwd` has no `-`, no `..`, and every character it
 * contains is in `[A-Za-z0-9_./-]`, so it passed. An absolute path is never
 * a legitimate test target (every real one is relative to the worktree), so
 * it is now rejected outright. On top of that, when a `repoRoot` is given,
 * the path is resolved against it and the result must land INSIDE that
 * root — checked with a trailing separator (`root + sep`), not a bare
 * `startsWith(root)`, because a bare prefix check would wrongly accept a
 * sibling directory that merely shares a string prefix with the root (e.g.
 * root `/repo` and target `/repo-evil/x`). `repoRoot` is optional so this
 * function stays usable as a pure syntactic check wherever no filesystem
 * context is available.
 */
const SAFE_TEST_PATH_RE = /^[A-Za-z0-9_./-]+$/

/**
 * Exported separately from `isSafeTestPath` so the separator-safe boundary
 * math is directly unit-testable on its own: `isSafeTestPath`'s earlier
 * leading-`/` rejection already refuses every absolute `p`, which would
 * otherwise make a bare `startsWith(root)` bug (accepting the sibling
 * `/repo-evil` as if it were inside `/repo`) unreachable through
 * `isSafeTestPath` alone and therefore invisible to a test suite that only
 * calls the public function.
 */
export function resolvesWithinRoot(root: string, p: string): boolean {
  const absRoot = resolvePath(root)
  const resolved = resolvePath(absRoot, p)
  return resolved === absRoot || resolved.startsWith(absRoot + sep)
}

export function isSafeTestPath(p: string, repoRoot?: string): boolean {
  if (p.length === 0) return false
  if (p.startsWith('-')) return false
  if (p.startsWith('/')) return false
  if (p.includes('..')) return false
  if (!SAFE_TEST_PATH_RE.test(p)) return false
  if (repoRoot !== undefined && !resolvesWithinRoot(repoRoot, p)) return false
  return true
}

/**
 * The trust-snapshot CLI of the checkout this gate runs from — trusted code,
 * never the head's (#3069). Run as a child process, not imported: nothing in
 * `orchestrator/src` imports from outside it (the credential-boundary rail in
 * `tests/orchestrator/forgery-rails.ts`), so the extractor cannot become a
 * path by which a credential export is re-exported back into the gate.
 */
const TRUST_SNAPSHOT_CLI = resolvePath(import.meta.dirname, '..', '..', 'packages', 'protocol', 'tools', 'trust-snapshot-cli.ts')

/** The child's whole environment: enough to find `bun` and its cache — no
 *  token, no agent socket, nothing that authenticates as anyone. */
function trustSnapshotEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

function isTrustSnapshotChange(v: unknown): v is TrustSnapshotChange {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  const optString = (k: string): boolean => o[k] === undefined || typeof o[k] === 'string'
  return typeof o['changed'] === 'boolean'
    && Array.isArray(o['changes']) && o['changes'].every((c) => typeof c === 'string')
    && optString('baseDigest') && optString('headDigest') && optString('error')
    && (o['committedStale'] === undefined || typeof o['committedStale'] === 'boolean')
}

/**
 * How the trust snapshot moved between the merge base of `base` and `head`, and `head`, in `worktree`, or
 * `undefined` when no changed file is one the extractor reads. Both sides are
 * read from git objects, so the head is data and none of its code runs. Never
 * throws: a comparison that could not run is reported in `error`, never read
 * as "nothing changed".
 */
async function trustSnapshotChange(
  worktree: string, base: string, head: string, changedFiles: readonly string[],
): Promise<TrustSnapshotChange | undefined> {
  const failed = (why: string): TrustSnapshotChange => ({ changed: false, changes: [], error: `the trust snapshot could not be read: ${why}` })
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string } | { spawnError: string }>((done) => {
    const child = spawn('bun', [TRUST_SNAPSHOT_CLI, 'compare', '--root', resolvePath(worktree), base, head], {
      cwd: dirname(TRUST_SNAPSHOT_CLI), env: trustSnapshotEnv(), stdio: ['pipe', 'pipe', 'pipe'], timeout: 5 * 60_000,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d })
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr += d })
    child.on('error', (e) => done({ spawnError: e.message }))
    child.on('close', (code) => done({ code, stdout, stderr }))
    child.stdin.on('error', () => { /* the child exited early; its exit status says why */ })
    child.stdin.end(JSON.stringify(changedFiles))
  })
  if ('spawnError' in result) return failed(`the extractor could not be started (${result.spawnError})`)
  if (result.code !== 0) return failed(`the extractor exited ${String(result.code)}: ${scrubSecrets(result.stderr.trim().split('\n').slice(-3).join(' '))}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    return failed('the extractor printed something that is not JSON')
  }
  if (parsed === null) return undefined
  return isTrustSnapshotChange(parsed) ? parsed : failed('the extractor printed a result of the wrong shape')
}

async function runGit(worktree: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', worktree, ...args], {
      maxBuffer: 32 * 1024 * 1024,
    })
    return stdout
  } catch {
    return undefined
  }
}

export interface TestRunResult {
  /** The runner's exit code; `undefined` when it died on a signal (including
   *  `execFile`'s own timeout kill) and so never exited at all. */
  exitCode: number | undefined
  signal: string | undefined
  output: string
}

/**
 * The runner, by ABSOLUTE path into the trusted checkout. Never `bunx vitest`:
 * with cwd = the head export, `bunx` resolves `<cwd>/node_modules/.bin/vitest`
 * first — so a PR that commits that file supplies its own "runner", which
 * writes a green result to the path it is handed and exits 0 — and it reads
 * the export's own `bunfig.toml` on the way.
 */
export function trustedVitestBin(worktree: string): string {
  return join(resolvePath(worktree), 'node_modules', '.bin', 'vitest')
}

/**
 * Vitest's JSON reporter writes its result to `outputFile` — a document with
 * a fixed, typed shape, read here instead of the human-readable text reporter.
 * The text reporter is prose for people: its summary wording is not a
 * contract, and an OOM-killed, crashed or misconfigured runner prints no
 * summary at all — which a text scraper cannot tell apart from "nothing
 * failed".
 *
 * `--config` is the gate's own wrapper (absolute, outside the test root) and
 * `--root` is the test root, so nothing here is resolved against the cwd.
 */
function vitestArgv(config: string, testRoot: string, outputFile: string): string[] {
  // NO positional filter (#1587). The config's own `include` set is the
  // suite; narrowing it here is how the gate came to run 5206 of
  // `vitest.unit.config.ts`'s 5280 tests and report `tests=apps/worker:pass`
  // on a head whose `backend-unit` was red. Nothing worker-authored reaches
  // this argv at all now, which is also strictly safer than the character
  // allowlist that used to guard the filter.
  return ['run', '--config', config, '--root', testRoot, '--reporter=json', `--outputFile=${outputFile}`]
}

/** One `resolve.alias` entry: a package name, and the directory inside the
 *  test root that its imports must resolve to. */
export interface WorkspaceAlias {
  /** The package name exactly as it is imported (`@llamenos/i18n`). Vite
   *  matches a string `find` against the whole specifier or against a
   *  `<find>/…` subpath, so one entry covers `@llamenos/i18n/languages` too. */
  find: string
  replacement: string
}

/**
 * Every workspace package the TRUSTED install links into `node_modules`,
 * re-pointed at the same relative directory inside `testRoot` (#1525).
 *
 * The `__dirname` aliases in the vitest configs (`@shared/*`, `@worker/*`,
 * `@protocol/*`, `@/*`) already follow the export, because `prepareTestRoot`
 * installs the trusted config's BYTES into the export root and `__dirname` is
 * then the export. A workspace package has no alias at all: `@llamenos/i18n`
 * is a real package name, resolved through `node_modules/@llamenos/i18n`,
 * which `bun install` writes as the relative symlink `../../packages/i18n` —
 * relative to the checkout holding the install, which under this gate is the
 * BASE. So every bare workspace import under the gate loaded the base's copy,
 * and the gate judged the PR's code against `main`'s `packages/i18n`,
 * `packages/crypto`, `apps/worker` and so on. That fails a PR which ADDS to a
 * workspace package (#1510) and — the direction that matters — silently
 * PASSES one that breaks it.
 *
 * DERIVED, never enumerated. The list is read off the trusted install itself,
 * so a sixth workspace package, a rename, a new scope, or a package whose
 * directory does not match its name (`@llamenos/worker` → `apps/worker`) is
 * covered the moment `bun install` links it — there is no list for anyone to
 * forget to extend. A `tests/orchestrator` rail re-derives the expected set
 * from the root `package.json` workspaces and fails if any linked workspace
 * package comes back without an alias.
 *
 * A link is a workspace package iff its REALPATH lands inside the trusted
 * worktree and outside its `node_modules`. Realpath, not `readlink` resolved
 * against the directory walked into: a scope directory can itself be a
 * symlink, in which case the relative target is relative to the link's real
 * parent and resolving it against the walked path names a directory that does
 * not exist. Everything else in `node_modules` — every published dependency —
 * realpaths outside the worktree and is left alone: this re-points the PR's
 * OWN packages, never the dependency tree, which must keep coming from the
 * trusted install.
 */
export async function workspaceAliases(worktree: string, testRoot: string): Promise<WorkspaceAlias[]> {
  const modules = join(resolvePath(worktree), 'node_modules')
  const [realWorktree, realModules] = await Promise.all([
    realpath(worktree).catch(() => undefined),
    realpath(modules).catch(() => undefined),
  ])
  if (realWorktree === undefined || realModules === undefined) return []

  const specifiers: string[] = []
  for (const entry of await readdir(modules, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.startsWith('.')) continue
    if (entry.name.startsWith('@')) {
      for (const scoped of await readdir(join(modules, entry.name)).catch(() => [])) {
        specifiers.push(`${entry.name}/${scoped}`)
      }
      continue
    }
    specifiers.push(entry.name)
  }

  const out: WorkspaceAlias[] = []
  for (const specifier of specifiers) {
    const target = await realpath(join(modules, specifier)).catch(() => undefined)
    if (target === undefined) continue
    if (!target.startsWith(realWorktree + sep)) continue
    if (target === realModules || target.startsWith(realModules + sep)) continue
    out.push({ find: specifier, replacement: resolvePath(testRoot, relative(realWorktree, target)) })
  }
  // Longest name first, so a package whose name prefixes another's
  // (`@scope/a` and `@scope/ab` are both legal) can never shadow it, and the
  // order is stable rather than filesystem-dependent.
  out.sort((a, b) => b.find.length - a.find.length || a.find.localeCompare(b.find))
  return out
}

type Prepared = { ok: true; config: string } | { ok: false; reason: string }

/**
 * Makes the test root safe to hand to vitest, and returns the config to pass
 * it. Vitest's MAIN process — which writes `--outputFile` and owns the exit
 * code — executes the config file, and anything the config tells it to load
 * (`globalSetup`, a PostCSS config found by searching the root). A PR that
 * controls any of those controls the verdict: a `globalSetup` or an `exit`
 * listener can rewrite the result file green and set `process.exitCode = 0`
 * after the real, failing report was written. So, when the test root is not
 * the trusted checkout itself (CI's head export):
 *
 * 1. Its `node_modules` must BE the trusted install — the same directory by
 *    realpath. A committed `node_modules/` (real directory, or a symlink
 *    pointing elsewhere) is refused outright: dependencies the PR supplies
 *    would load in the main process too.
 * 2. The export's own copy of the config is REPLACED with the trusted
 *    checkout's bytes. Not "pass the base config's absolute path": the
 *    configs build `resolve.alias` from `__dirname`, so a base config loaded
 *    from the base checkout points `@worker/*` at the BASE's source, and a PR
 *    that breaks an aliased module would go green having never been tested.
 *    Same bytes, loaded from the export's root, resolve against the export.
 *    The consequence is deliberate: a PR's edit to a `vitest.*.config.ts` is
 *    not in effect under this gate (those files are code-owned instead).
 *
 * In both modes the config is then loaded through a wrapper written to the
 * gate's own temp dir, which pins `css.postcss` to an inline object. Vite
 * otherwise SEARCHES the root for a PostCSS config and executes it in the main
 * process the first time any test imports a stylesheet — measured: a
 * `postcss.config.cjs` in the export ran with argv `.bin/vitest run`.
 */
async function prepareTestRoot(
  worktree: string, testRoot: string, route: TestRoute, resultDir: string,
): Promise<Prepared> {
  const configName = basename(route.config)
  if (configName !== route.config) {
    // Unreachable with the fixed route table; refuse rather than write through a path.
    return { ok: false, reason: `${route.suite}: refusing a config path that is not a root file: ${route.config}` }
  }
  const rootConfig = join(resolvePath(testRoot), configName)

  if (resolvePath(testRoot) !== resolvePath(worktree)) {
    const trustedModules = await realpath(join(worktree, 'node_modules')).catch(() => undefined)
    const rootModules = await realpath(join(testRoot, 'node_modules')).catch(() => undefined)
    if (trustedModules === undefined || rootModules !== trustedModules) {
      return {
        ok: false,
        reason: `${route.suite}: untrusted test root — ${join(testRoot, 'node_modules')} is not the trusted ` +
          `install (${trustedModules ?? 'missing'}); it resolves to ${rootModules ?? 'nothing'}. ` +
          'A commit under judgement may not supply its own node_modules.',
      }
    }
    try {
      const trustedBytes = await readFile(join(worktree, configName))
      // `rm` unlinks a symlink rather than following it, and `wx` is
      // O_CREAT|O_EXCL: the write can only create a fresh regular file, never
      // write through something the export planted at that name.
      await rm(rootConfig, { force: true })
      await writeFile(rootConfig, trustedBytes, { flag: 'wx' })
    } catch (e) {
      return {
        ok: false,
        reason: `${route.suite}: could not install the trusted ${configName} into the test root — ` +
          `${e instanceof Error ? e.message : String(e)}`,
      }
    }
  }

  // Appended, never prepended: vite's alias list is first-match-wins, so a
  // more specific entry the trusted config already carries — notably
  // `@llamenos/crypto/ffi` → the pure-TS mock, since the real module loads a
  // native .so through `bun:ffi` — must keep winning over the whole-package
  // entry generated here.
  const aliases = await workspaceAliases(worktree, testRoot)

  const wrapper = join(resultDir, `${route.suite.replaceAll('/', '_')}.vitest.config.mjs`)
  await writeFile(wrapper, [
    `import loaded from ${JSON.stringify(rootConfig)}`,
    `const workspace = ${JSON.stringify(aliases)}`,
    '// Vite accepts `resolve.alias` as either an array of {find,replacement}',
    '// or an object; normalised to the array form so the workspace entries can',
    '// be appended in a defined order.',
    'const entries = (a) => Array.isArray(a) ? a : Object.entries(a ?? {}).map(([find, replacement]) => ({ find, replacement }))',
    '// Inline PostCSS options: vite never searches the test root for a PostCSS config.',
    '// Workspace aliases: bare `@scope/pkg` imports resolve into the test root,',
    '// not through node_modules into the trusted checkout that holds the install.',
    'const pin = (c) => ({',
    '  ...c,',
    '  css: { ...(c.css ?? {}), postcss: {} },',
    '  resolve: { ...(c.resolve ?? {}), alias: [...entries(c.resolve?.alias), ...workspace] },',
    '})',
    "export default typeof loaded === 'function' ? async (env) => pin(await loaded(env)) : pin(loaded)",
    '',
  ].join('\n'), { flag: 'wx' })
  return { ok: true, config: wrapper }
}

async function runVitestTarget(
  worktree: string, testRoot: string, route: TestRoute, config: string, outputFile: string, env?: NodeJS.ProcessEnv,
): Promise<TestRunResult> {
  if (!isSafeTestPath(route.suite, testRoot)) {
    // Should be unreachable — every suite label above comes from the fixed
    // TEST_ROUTES table, never from diff content — but a gate that trusts
    // its own invariants is exactly how the reference system's hole opened.
    // Since #1587 the label no longer reaches vitest's argv; it still names a
    // file the gate writes (the result JSON and the config wrapper), so the
    // same check still has a job to do.
    throw new Error(`refusing to run an unsafe suite label: ${JSON.stringify(route.suite)}`)
  }
  try {
    const { stdout, stderr } = await execFileAsync(trustedVitestBin(worktree), vitestArgv(config, testRoot, outputFile), {
      cwd: testRoot, timeout: 10 * 60_000, maxBuffer: 32 * 1024 * 1024,
      // #2742: a test run is a verification, and a test that shells out to
      // `review-and-merge` (the 2026-11-11 recursion) must be refused by it.
      // #2738: the env is the caller's scrubbed one when it ran a commit it did
      // not dispatch itself; the marker is added to either.
      env: withVerificationMarker(env),
    })
    return { exitCode: 0, signal: undefined, output: `${stdout}${stderr}` }
  } catch (e) {
    const err = e as { code?: number | string | null; signal?: string | null; stdout?: string; stderr?: string }
    return {
      // A string `code` (ENOENT, ERR_CHILD_PROCESS_STDIO_MAXBUFFER, …) means
      // the runner never produced an exit code of its own.
      exitCode: typeof err.code === 'number' ? err.code : undefined,
      signal: typeof err.signal === 'string' ? err.signal : undefined,
      output: `${err.stdout ?? ''}${err.stderr ?? ''}${typeof err.code === 'string' ? `\n${err.code}` : ''}`,
    }
  }
}

/**
 * The fields of vitest's JSON result this gate relies on. `numTotalTests`
 * alone proves nothing ran: vitest counts every COLLECTED test there,
 * skipped and todo included, so a suite wrapped in `describe.skipIf(true)`
 * reports N total, 0 passed, `success: true`, exit 0.
 */
export interface VitestJsonCounts {
  numTotalTests: number
  numPassedTests: number
  numFailedTests: number
  /** Skipped (`.skip`, `.skipIf`, filtered out) — collected, never run. */
  numPendingTests: number
  numTodoTests: number
  numFailedTestSuites: number
  success: boolean
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

/** `undefined` unless every field the verdict depends on is present and
 *  well-typed — a document missing `numFailedTests` is unparseable, never a
 *  document reporting zero failures. */
export function parseVitestJson(text: string): VitestJsonCounts | undefined {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof doc !== 'object' || doc === null) return undefined
  const d = doc as Record<string, unknown>
  const { numTotalTests, numPassedTests, numFailedTests, numPendingTests, numTodoTests, numFailedTestSuites, success } = d
  if (!isCount(numTotalTests) || !isCount(numPassedTests) || !isCount(numFailedTests)) return undefined
  if (!isCount(numPendingTests) || !isCount(numTodoTests) || !isCount(numFailedTestSuites)) return undefined
  if (typeof success !== 'boolean') return undefined
  return { numTotalTests, numPassedTests, numFailedTests, numPendingTests, numTodoTests, numFailedTestSuites, success }
}

/** The last few lines of the runner's own output, for a reader of the job log
 *  when no result could be read — bounded so a crash dump cannot flood it, and
 *  scrubbed, because a dying runner's stderr is exactly where an env dump or a
 *  connection string ends up (`scrubTestOutput`, defined below). */
function outputTail(output: string): string {
  const lines = scrubTestOutput(output).split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0)
  if (lines.length === 0) return ' (runner printed nothing)'
  return `; last output: ${lines.slice(-5).join(' | ')}`
}

// ---------------------------------------------------------------------------
// Naming the failures (#1495 — a failure signal must identify itself)
// ---------------------------------------------------------------------------

/**
 * How many failing tests get named in the job log. A diff-targeted run that
 * breaks a shared module can fail hundreds of tests at once; the first dozen
 * are enough to identify the cause, and the count is always printed in full
 * alongside them, so nothing is hidden by the cap — only repeated.
 */
const MAX_NAMED_FAILURES = 12
/** Per-failure message budget. One line, enough for an assertion diff's head. */
const MAX_FAILURE_MESSAGE = 200
/** Hard ceiling on the whole named-failures block, whatever the above produce. */
const MAX_FAILURE_BLOCK = 6000

/** One failing test (or one file that failed before any test could run). */
export interface VitestFailure {
  /** The test file, relative to the test root when one was given. */
  file: string
  /** `describe > it`, or `undefined` for a file that failed to load/collect
   *  at all — which has no test name to report, only a file and an error. */
  test?: string
  /** First line of the failure, scrubbed and truncated. */
  message?: string
  /** The package a resolver said it could not find (`Cannot find package 'x'`,
   *  `Failed to resolve import "x"`, `Cannot find module 'x'`), reduced to its
   *  package name. Present only for that error shape (#3078). */
  missingPackage?: string
}

/**
 * The package NAME a bare import specifier belongs to: `@scope/name/sub.js`
 * is `@scope/name`, `name/sub` is `name`. `undefined` for a relative or
 * absolute path, a `node:`/`bun:` builtin, a URL, or anything else that is not
 * a package import — those can never be "a dependency this PR added".
 */
export function packageNameOfSpecifier(spec: string): string | undefined {
  if (spec.length === 0 || spec.startsWith('.') || spec.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec)) {
    return undefined
  }
  const parts = spec.split('/')
  if (spec.startsWith('@')) return parts.length >= 2 && parts[0].length > 1 && parts[1].length > 0 ? `${parts[0]}/${parts[1]}` : undefined
  return parts[0]
}

/** The three shapes a resolver uses to say "that package is not installed". */
const MISSING_PACKAGE_PATTERNS: readonly RegExp[] = [
  /Cannot find (?:package|module) ['"]([^'"\s]+)['"]/,
  /Failed to resolve import ['"]([^'"\s]+)['"]/,
  /Could not resolve ['"]([^'"\s]+)['"]/,
]

/** The package a failure message says is missing, or `undefined` when the
 *  message is not a resolution failure for a package. */
export function missingPackageFrom(message: string): string | undefined {
  for (const pattern of MISSING_PACKAGE_PATTERNS) {
    const m = pattern.exec(message)
    if (m?.[1] !== undefined) return packageNameOfSpecifier(m[1])
  }
  return undefined
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const

/** Every dependency NAME a manifest declares, across all four dependency
 *  fields. An unparseable or absent manifest declares none. */
function declaredDependencies(manifestText: string | undefined): Set<string> {
  const out = new Set<string>()
  if (manifestText === undefined) return out
  let doc: unknown
  try {
    doc = JSON.parse(manifestText)
  } catch {
    return out
  }
  if (typeof doc !== 'object' || doc === null) return out
  for (const field of DEPENDENCY_FIELDS) {
    const block = (doc as Record<string, unknown>)[field]
    if (typeof block !== 'object' || block === null || Array.isArray(block)) continue
    for (const name of Object.keys(block)) out.add(name)
  }
  return out
}

/**
 * The dependency names a manifest gained: declared by `headText`, not by
 * `baseText`. A version bump of a package the base already declares is NOT an
 * addition (the base lockfile has the package, so the import resolves); a
 * brand-new manifest (`baseText === undefined`) adds everything it declares.
 */
export function addedDependencies(baseText: string | undefined, headText: string | undefined): Set<string> {
  const before = declaredDependencies(baseText)
  return new Set([...declaredDependencies(headText)].filter((name) => !before.has(name)))
}

/**
 * Every dependency this diff ADDS to any `package.json` it touches (#3078).
 *
 * The gate installs from the BASE lockfile by design, so such a package is
 * absent from the install the HEAD's tests run against. Both sides are read
 * from git objects (the merge base and the head), so no head code runs. A side
 * that cannot be read yields NO additions — the failure is then reported as an
 * ordinary test failure, never wrongly excused as this condition.
 */
export async function addedManifestDependencies(
  worktree: string, base: string, head: string, changedFiles: readonly string[],
): Promise<Set<string>> {
  const added = new Set<string>()
  const manifests = changedFiles.filter((f) => basename(f) === 'package.json')
  if (manifests.length === 0) return added
  const mergeBase = (await runGit(worktree, ['merge-base', base, head]))?.trim()
  if (mergeBase === undefined || mergeBase.length === 0) return added
  for (const file of manifests) {
    const headText = await runGit(worktree, ['show', `${head}:${file}`])
    if (headText === undefined) continue // deleted at the head: adds nothing
    // A manifest absent at the merge base is a new workspace; `git show`
    // failing is indistinguishable from a read error, so ask `cat-file -e`.
    const existed = (await runGit(worktree, ['cat-file', '-e', `${mergeBase}:${file}`])) !== undefined
    const baseText = existed ? await runGit(worktree, ['show', `${mergeBase}:${file}`]) : undefined
    if (existed && baseText === undefined) continue // could not read the base side: say nothing
    for (const name of addedDependencies(baseText, headText)) added.add(name)
  }
  return added
}

/**
 * Secrets never reach the job log. `scrubSecrets` covers the credential
 * shapes the orchestrator itself handles (PEMs, JWTs, every `gh*_` token
 * form); these three patterns cover what a TEST's failure message can carry
 * that those miss — a connection URL with inline credentials (the
 * `DATABASE_URL` shape above all), an assignment whose NAME ends in
 * `TOKEN`/`SECRET`/`PASSWORD`/`APIKEY`/`PRIVATEKEY`/`DATABASE_URL`/`DSN`
 * echoed out of an env dump, and an `Authorization: Bearer` header printed
 * by a failing HTTP assertion. A bare `…KEY` is deliberately NOT matched:
 * `publicKey` and `hubKey` appear all over this repo's assertions and are
 * diagnostics, not secrets — redacting them would cost the readability this
 * whole change exists to buy.
 *
 * Applied to every byte of runner-derived text this module prints, not just
 * to messages that look suspicious: a scrubber applied selectively is a
 * scrubber with a gap.
 */
function scrubTestOutput(text: string): string {
  return scrubSecrets(text)
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1[redacted]@')
    .replace(
      /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|PRIVATEKEY|PRIVATE_KEY|DATABASE_URL|DSN))\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
      '$1$2[redacted]',
    )
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
}

/** One line, scrubbed, bounded. Scrub BEFORE flattening and truncating —
 *  the other order can cut a secret's tail off and defeat its own pattern.
 *  The test root is stripped out of stack frames too: under the gate it is a
 *  throwaway `RUNNER_TEMP` path that is pure noise in a log, and dropping it
 *  buys back characters for the part of the message that identifies the
 *  failure. */
function failureLine(raw: string, testRoot: string | undefined): string {
  const scrubbed = scrubTestOutput(raw).replace(/\s+/g, ' ').trim()
  const local = testRoot === undefined ? scrubbed : scrubbed.split(resolvePath(testRoot) + sep).join('')
  return local.length > MAX_FAILURE_MESSAGE ? `${local.slice(0, MAX_FAILURE_MESSAGE)}…` : local
}

function relativeToRoot(file: string, testRoot: string | undefined): string {
  if (testRoot === undefined) return file
  const prefix = resolvePath(testRoot) + sep
  return file.startsWith(prefix) ? file.slice(prefix.length) : file
}

/**
 * Pulls the IDENTITY of each failure out of vitest's JSON report — the file,
 * the `describe > it` name, and the first line of the assertion error.
 *
 * This is the half of the report `judgeTargetRun` used to throw away. The
 * counts alone ("3 failed test(s)") are a verdict with no subject: the gate
 * runs against a `git archive` export of the head with the BASE checkout's
 * `node_modules`, so a test can fail here and nowhere else, and an operator
 * who cannot name it cannot reproduce it either. Everything needed to name it
 * is already in the file the gate reads — see #1510, where three failures
 * were unidentifiable for a day.
 *
 * Tolerant by construction: the report's shape is validated field by field
 * and anything unrecognised is skipped rather than thrown on. This function
 * only ever produces TEXT FOR A LOG — it must never be able to change, or
 * crash, a verdict `judgeTargetRun` has already reached from the counts.
 */
export function parseVitestFailures(text: string, testRoot?: string): VitestFailure[] {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return []
  }
  if (typeof doc !== 'object' || doc === null) return []
  const files = (doc as Record<string, unknown>).testResults
  if (!Array.isArray(files)) return []

  const out: VitestFailure[] = []
  for (const entry of files) {
    if (typeof entry !== 'object' || entry === null) continue
    const f = entry as Record<string, unknown>
    const file = relativeToRoot(typeof f.name === 'string' ? f.name : '(unknown file)', testRoot)
    const assertions = Array.isArray(f.assertionResults) ? f.assertionResults : []

    let named = 0
    for (const a of assertions) {
      if (typeof a !== 'object' || a === null) continue
      const r = a as Record<string, unknown>
      if (r.status !== 'failed') continue
      named++
      const messages = Array.isArray(r.failureMessages) ? r.failureMessages.filter((m) => typeof m === 'string') : []
      const message = messages.length > 0 ? failureLine(messages[0] as string, testRoot) : undefined
      const missingPackage = messages.length > 0 ? missingPackageFrom(messages[0] as string) : undefined
      out.push({
        file,
        test: typeof r.fullName === 'string' && r.fullName.length > 0
          ? r.fullName
          : (typeof r.title === 'string' ? r.title : '(unnamed test)'),
        ...(message !== undefined && message.length > 0 ? { message } : {}),
        ...(missingPackage !== undefined ? { missingPackage } : {}),
      })
    }

    // A file that failed with no failing assertion in it never got as far as
    // running a test — an import error, a collection error, a `beforeAll`
    // throw. Its `message` is the only identity it has, and it is precisely
    // the case the counts render as a bare "N failed suite(s)".
    if (f.status === 'failed' && named === 0) {
      const message = typeof f.message === 'string' && f.message.length > 0 ? failureLine(f.message, testRoot) : undefined
      const missingPackage = typeof f.message === 'string' ? missingPackageFrom(f.message) : undefined
      out.push({
        file,
        ...(message !== undefined ? { message } : {}),
        ...(missingPackage !== undefined ? { missingPackage } : {}),
      })
    }
  }
  return out
}

/**
 * Renders the failures for the job log: one indented line per failure, its
 * message beneath it, capped three ways (count, per-message length, total
 * block size) so a 400-failure run cannot flood the log it exists to make
 * readable. The elision is always stated, never silent.
 *
 * When the report named nothing — a shape this parser does not recognise —
 * it says SO and falls back to the runner's own output tail. "Could not name
 * them" and "there were none to name" must not look alike (#1495).
 */
function namedFailures(
  resultText: string, run: TestRunResult, testRoot: string | undefined, added: ReadonlySet<string>,
): string {
  const failures = parseVitestFailures(resultText, testRoot)
  if (failures.length === 0) {
    return `; the result file named no individual failure, so the counts above are all it carried${outputTail(run.output)}`
  }
  const shown = failures.slice(0, MAX_NAMED_FAILURES)
  const lines = shown.map((f) => {
    const head = f.test === undefined ? `${f.file} (failed before any test ran)` : `${f.file} > ${f.test}`
    return f.message === undefined ? `    ${head}` : `    ${head}\n      ${f.message}`
  })
  if (failures.length > shown.length) {
    lines.push(`    (+${failures.length - shown.length} more failure(s) not listed)`)
  }
  const block = lines.join('\n')
  const bounded = block.length > MAX_FAILURE_BLOCK ? `${block.slice(0, MAX_FAILURE_BLOCK)}\n    (truncated)` : block
  return `${addedDependencyDiagnosis(failures, added)}; failing:\n${bounded}`
}

/**
 * Names the one failure shape that is the gate's design, not the PR's defect
 * (#3078): the head's tests import a package the head's own manifest diff ADDS.
 * The gate installs from the BASE lockfile and never runs the head's install
 * (a head lockfile would execute head-chosen code), so that package is absent
 * from the tree the suite loads against, and the suite dies at import before a
 * single test runs.
 *
 * Discriminates on the manifest diff, never on the error text alone: the same
 * "Cannot find package" for a package the base already declares is a real wrong
 * import, and says nothing here. Computed over EVERY failure, not the shown
 * dozen, so the cap can never hide the diagnosis.
 */
function addedDependencyDiagnosis(failures: readonly VitestFailure[], added: ReadonlySet<string>): string {
  const names = [...new Set(
    failures.flatMap((f) => (f.missingPackage !== undefined && added.has(f.missingPackage) ? [f.missingPackage] : [])),
  )]
  if (names.length === 0) return ''
  const list = names.map((n) => `"${n}"`).join(', ')
  return `; ${names.length === 1 ? 'the unresolvable package' : 'the unresolvable packages'} ${list} ` +
    `${names.length === 1 ? 'is' : 'are'} added by THIS PR's own package.json diff, and the gate installs from the BASE lockfile ` +
    `by design (it never runs code from the commit it judges), so the suite cannot load them: this is not a broken import. ` +
    `Land the dependency in its own PR first (package.json + the lockfile, no new imports), then rebase this PR onto it`
}

function describeExit(run: TestRunResult): string {
  if (run.signal !== undefined) return `was killed by ${run.signal}`
  if (run.exitCode === undefined) return 'never started or produced no exit code'
  return `exited ${run.exitCode}`
}

/**
 * `noVerdict: true` marks a failure that is NOT a statement about the head's
 * tests: the runner died, wrote nothing, or wrote something that is not a
 * vitest report. Only a result file that was read and held failures is a
 * verdict on the code (#2738: a runner that crashed at module load on the
 * author's worktree was recorded as `tests=orchestrator:fail`, and the PR was
 * then treated as having failed its tests for good).
 */
export type TargetOutcome =
  | { passed: true; evidence: string }
  | { passed: false; reason: string; noVerdict?: true }

/**
 * Judges ONE target. The only way to `passed: true` is a result file that
 * exists, parses, reports zero failed tests and zero failed suites, at least
 * one EXECUTED test (total minus skipped minus todo) and at least one PASSED
 * test, and `success`, from a runner that exited 0. Every other combination
 * — including every way of not knowing — is a failure, and each "could not
 * tell" case says which one it was, so the job log distinguishes a runner
 * that died from one that wrote garbage from one that wrote nothing.
 */
export function judgeTargetRun(
  target: string, run: TestRunResult, resultText: string | undefined, testRoot?: string,
  addedDeps: ReadonlySet<string> = new Set(),
): TargetOutcome {
  if (resultText === undefined) {
    if (run.exitCode !== 0) {
      return {
        passed: false,
        reason: `${target}: runner-exit — the test runner ${describeExit(run)} and wrote no result file${outputTail(run.output)}`,
        noVerdict: true,
      }
    }
    return {
      passed: false,
      reason: `${target}: missing result — the test runner exited 0 but wrote no result file${outputTail(run.output)}`,
      noVerdict: true,
    }
  }
  const counts = parseVitestJson(resultText)
  if (counts === undefined) {
    return {
      passed: false,
      reason: `${target}: unparseable result — the result file is not a vitest JSON report (runner ${describeExit(run)})`,
      noVerdict: true,
    }
  }
  const notRun = counts.numPendingTests + counts.numTodoTests
  const executed = counts.numTotalTests - notRun
  const summary = `${counts.numFailedTests} failed test(s), ${counts.numFailedTestSuites} failed suite(s), ` +
    `${counts.numPassedTests} passed, ${notRun} skipped/todo, of ${counts.numTotalTests} test(s)`
  if (counts.numFailedTests > 0 || counts.numFailedTestSuites > 0) {
    return { passed: false, reason: `${target}: tests failed — ${summary}${namedFailures(resultText, run, testRoot, addedDeps)}` }
  }
  if (executed <= 0) {
    return {
      passed: false,
      reason: `${target}: no tests ran — ${summary}; a run that executed nothing proves nothing`,
    }
  }
  if (counts.numPassedTests === 0) {
    return { passed: false, reason: `${target}: no test passed — ${summary}; a run with no passing test proves nothing` }
  }
  if (!counts.success || run.exitCode !== 0) {
    return {
      passed: false,
      reason: `${target}: runner-exit — the result reports ${summary}, but the runner ${describeExit(run)}` +
        `${counts.success ? '' : ' and the result is marked unsuccessful'}${outputTail(run.output)}`,
    }
  }
  return { passed: true, evidence: `${target}: result file read — ${summary}` }
}

/**
 * Pins `git diff` against the runner's own git config, so the gate's input is
 * a function of the two commits alone: no renames (a rename would hide the
 * OLD path from every check — renaming `cert_pin.rs` away, or a `.env` to an
 * innocent name), no external or textconv driver, no colour, and the default
 * `a/`/`b/` prefixes.
 */
const GATE_DIFF_FLAGS: readonly string[] = [
  '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/',
]

/** The most head-commit bytes the gate will read in one diff. Far above any
 *  real PR (the largest tracked file is ~2 MiB); past it the read fails and
 *  every changed file is refused as unreadable rather than half-inspected. */
const MAX_HEAD_BYTES = 128 * 1024 * 1024

/**
 * The head commit's bytes for `files`, read the only way this gate is
 * allowed to read them: `git cat-file --batch` in `worktree`, which is the
 * TRUSTED BASE CHECKOUT. `fleet-verify.yml` fetches the head sha as an OBJECT
 * into it and never checks it out, and `rangeFor` (ci.ts) passes that sha as
 * `branch`, so the content is available without the commit under judgement
 * being checked out, installed, or executed. The bytes are only ever
 * pattern-matched, never run.
 *
 * Every changed file present at the head is read (#2556) — not only `*.pem`
 * as before — because the secret class now includes a private key under ANY
 * name, and that can only be seen in the bytes. One process for the whole
 * diff, not one per file.
 *
 * A file that cannot be read is ABSENT from the map, and the caller refuses
 * it: "I could not look" is never "it is safe".
 */
async function readHeadBlobs(worktree: string, rev: string, files: string[]): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>()
  // `cat-file --batch` reads one object name per line, so a path containing a
  // newline cannot be asked for — it stays unread, and is refused.
  const askable = files.filter((f) => !f.includes('\n'))
  if (askable.length === 0) return out
  const stdout = await new Promise<Buffer | undefined>((resolve) => {
    const child = spawn('git', ['-C', worktree, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    child.stdout.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_HEAD_BYTES) {
        overflow = true
        child.kill()
        return
      }
      chunks.push(c)
    })
    child.on('error', () => resolve(undefined))
    child.on('close', (code) => resolve(code === 0 && !overflow ? Buffer.concat(chunks) : undefined))
    child.stdin.on('error', () => { /* the close handler reports the failure */ })
    child.stdin.end(askable.map((f) => `${rev}:${f}\n`).join(''))
  })
  if (stdout === undefined) return out
  let offset = 0
  for (const f of askable) {
    const nl = stdout.indexOf(0x0a, offset)
    if (nl < 0) break
    const header = stdout.subarray(offset, nl).toString('utf8')
    offset = nl + 1
    // `<sha> <type> <size>` for a found object; `<name> missing` otherwise.
    const m = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(header)
    if (m === null) continue
    const length = Number(m[2])
    if (m[1] === 'blob') out.set(f, stdout.subarray(offset, offset + length))
    offset += length + 1
  }
  return out
}

/**
 * The `trustAnchorDigest` of this diff's change to the trust-anchor `files`
 * (#3155): each file's bytes at the merge base and at the head, read from git
 * objects exactly as the secret class reads the head (`readHeadBlobs`), so the
 * head is data. `undefined` when any side of any file could not be read — a
 * digest over a partial read would be a digest of something else, and "could
 * not read" must never mint a sign-off-able value. The caller fails closed.
 *
 * Which side a file lacks is taken from the diff itself, never inferred from a
 * failed read: `--diff-filter=A` names the files with no base, and `present`
 * (the caller's `--diff-filter=d` list) the files with a head.
 */
async function trustAnchorChangeDigest(
  worktree: string, baseRef: string, branch: string, range: string,
  files: readonly string[], present: readonly string[], headBytes: ReadonlyMap<string, Buffer>,
): Promise<string | undefined> {
  const mergeBase = (await runGit(worktree, ['merge-base', baseRef, branch]))?.trim()
  const addedRaw = await runGit(worktree, ['diff', ...GATE_DIFF_FLAGS, '--name-only', '--diff-filter=A', range])
  if (mergeBase === undefined || mergeBase.length === 0 || addedRaw === undefined) return undefined
  const added = changedFilesFrom(addedRaw)
  const atBase = files.filter((f) => !added.includes(f))
  const baseBytes = await readHeadBlobs(worktree, mergeBase, atBase)
  const content: TrustAnchorContent[] = []
  for (const path of files) {
    const base = added.includes(path) ? null : baseBytes.get(path)
    const head = present.includes(path) ? headBytes.get(path) : null
    if (base === undefined || head === undefined) return undefined
    content.push({ path, base, head })
  }
  return trustAnchorDigest(content)
}

/**
 * Order is the design, not a style choice:
 *
 * 1. Scope — a never-write file, or a supply-chain file outside the PR's own
 *    lane, is an immediate fail naming the offenders. Any other file outside
 *    the lane is NOT a failure: it is attributed to the lane that owns it and
 *    reported as `reviewLanes` (#3056).
 * 2. Impact — recorded on the report, never itself a fail, and no longer a
 *    gate anywhere in this process: a diff touching a sensitive path is held
 *    by GitHub's own "require review from Code Owners" rule against
 *    `CODEOWNERS`. `classifyImpact` survives to DESCRIBE a diff (the trace,
 *    the digest, the reviewer's turn budget), never to decide about it.
 * 3. Diff-targeted SUITES, run by argv via `execFile` — never a shell. Which
 *    suites run is decided by the diff (`TEST_ROUTES`); each suite that runs
 *    runs WHOLE, exactly as CI runs it. Those are two different questions and
 *    #1587 is what conflating them cost: a positional filter narrowed the
 *    `worker-unit` suite to the files whose path contained `apps/worker`,
 *    the gate reported `tests=apps/worker:pass` over 5206 of 5280 tests, and
 *    the head it certified had a red `backend-unit`. A suite the gate decides
 *    to run and then runs only part of is a signal narrower than it reads.
 *    The runner, the config's contents and the dependency tree come from
 *    `worktree`; the test root supplies test files and nothing that runs in
 *    vitest's main process (`prepareTestRoot`).
 * 4. Tests pass only on positive evidence. Each target's machine-readable
 *    result must be read and show no failures (`judgeTargetRun`); a runner
 *    that crashed, was OOM-killed, or wrote nothing readable FAILS the gate.
 *    "Could not tell" is never "passed" — a required check that goes green
 *    when its runner dies is no check at all.
 */
export async function verifyMechanical(input: VerifyInput): Promise<VerifyReport> {
  const { worktree, branch, lane } = input
  const baseRef = input.base ?? 'origin/main'
  const range = `${baseRef}...${branch}`
  const testRoot = input.testDir ?? worktree

  // Captured FIRST and once: the commit under judgement — the RIGHT-HAND
  // side of the range, resolved, not the worktree's own HEAD. Those are the
  // same thing on the operator's box, where the worktree is checked out on
  // the branch being verified. They are NOT the same in CI, where git runs
  // in the trusted BASE checkout and the commit being judged is only an
  // object in it: `rev-parse HEAD` there names the base, so the trace would
  // have identified the wrong commit entirely — and `status.ts` reads this
  // field back as "the commit this report examined".
  const headShaRaw = await runGit(worktree, ['rev-parse', branch])
  if (headShaRaw === undefined) {
    return {
      passed: false,
      reasons: [`could not resolve HEAD in ${worktree} — git rev-parse failed`],
      changedFiles: [],
      addedLines: 0,
      impact: 'low',
      impactReasons: [],
    }
  }
  const verifiedCommit = headShaRaw.trim()

  const nameOnly = await runGit(worktree, ['diff', ...GATE_DIFF_FLAGS, '--name-only', range])
  if (nameOnly === undefined) {
    return {
      passed: false,
      reasons: [`could not compute the diff against origin/main for ${branch} — git diff failed`],
      changedFiles: [],
      addedLines: 0,
      impact: 'low',
      impactReasons: [],
      verifiedCommit,
    }
  }

  const numstat = await runGit(worktree, ['diff', ...GATE_DIFF_FLAGS, '--numstat', '-z', range])
  const changedFiles = changedFilesFrom(nameOnly)
  const addedLines = addedLinesFromNumstat(numstat ?? '')
  // The files the head still HAS — everything changed except deletions.
  // Their bytes are what the secret class reads; a deleted file has none.
  const presentRaw = await runGit(worktree, ['diff', ...GATE_DIFF_FLAGS, '--name-only', '--diff-filter=d', range])

  const reasons: string[] = []
  // If the present-file list itself could not be computed, every changed
  // file is treated as present: each is then read, and any that cannot be is
  // refused below. Never "no files present, nothing to inspect".
  const present = presentRaw === undefined ? changedFiles : changedFilesFrom(presentRaw)
  const headBytes = await readHeadBlobs(worktree, branch, present)
  const { forbidden, supplyChain, outside } = checkScopeRouting(
    changedFiles,
    lane.scope,
    NEVER_WRITE_PATHS,
    input.automated === undefined ? GRANT_EXCLUDED_PATHS : [],
    (f) => headBytes.get(f),
    GRANT_EXCLUSION_EXCEPTIONS,
  )

  // CLASS 1 — secrets. What `checkScopeRouting` forbade, each with the fact
  // that decided it, plus every present file whose bytes could not be read
  // and so could not be shown to hold no key.
  const secrets: WriteFinding[] = forbidden.map((f) => ({
    file: f,
    why: secretFinding(f, NEVER_WRITE_PATHS, headBytes.get(f)) ?? 'it is refused by the never-write list',
  }))
  for (const f of present) {
    if (headBytes.has(f) || forbidden.includes(f)) continue
    secrets.push({ file: f, why: 'its content could not be read from the head commit, so it cannot be shown to hold no private key' })
  }
  if (secrets.length > 0) reasons.push(secretRefusal(secrets))

  // CLASS 2 — the files that implement the trust control (`TRUST_ANCHOR_FILES`,
  // #3069): the sign-off ledger and the snapshot extractor and its tests. SHOWN,
  // never gated (#3189). The review of a change to the check itself moved to the
  // release boundary, where it is run from the LAST release's tree
  // (`scripts/release/trust-check.sh`), so a candidate that weakens the extractor
  // never runs its own weakened check, and a human signs the cumulative change
  // since that release once, not once per PR. This still names the files and
  // computes their content digest (#3155), so the PR and the review show what
  // changed; it never pushes a refusal reason. Not a scope question either (the
  // owning lane still owns the file). A file that merely CARRIES a pin is not
  // judged here — see `trustSnapshot` below: what changed is a value, and a
  // value is compared.
  const trust: WriteFinding[] = []
  for (const f of changedFiles) {
    const why = trustAnchorFinding(f)
    if (why !== undefined) trust.push({ file: f, why })
  }
  let trustAnchors: VerifyReport['trustAnchors']
  if (trust.length > 0) {
    const files = trust.map((t) => t.file)
    const digest = await trustAnchorChangeDigest(worktree, baseRef, branch, range, files, present, headBytes)
    trustAnchors = { files, ...(digest === undefined ? {} : { digest }) }
  }
  // The trust snapshot: shown, never gated. Read from git objects at the merge
  // base and at the head, so the head is data and no code from it runs. Only
  // computed when the diff touches something the extractor reads.
  const trustSnapshot = await trustSnapshotChange(worktree, baseRef, branch, changedFiles)
  // CLASS 3 — supply chain. CI, deploy and the files that decide what the
  // scanners accept, written by a PR whose own lane does not own them. The one
  // outside-the-lane class that stays a refusal (see `checkScopeRouting`): only
  // the owning lane's own PR may write them.
  //
  // The lane-scope fragments are judged here too (#3537): a lane PR is refused
  // every one, a lane-less PR may change them through the fragment route, and
  // any PR whose head fragments break the loader's limits is refused.
  const fragmentRules = await judgeFragmentChange({
    worktree, baseRef, head: branch, lane, changedFiles, present, supplyChain,
  })
  const refusedSupplyChain = fragmentRules.supplyChain
  if (refusedSupplyChain.length > 0) {
    reasons.push(
      `touched files outside lane "${lane.id}"'s scope that only their owning lane's own PR may write ` +
      `(CI, deploy, supply chain): ${refusedSupplyChain.join(', ')}`,
    )
  }
  reasons.push(...fragmentRules.reasons)
  // Everything else outside the lane is routing: name the lanes to ask.
  const reviewLanes = input.allLanes === undefined ? undefined : reviewLanesFor(outside, lane.id, input.allLanes)
  const scopeFailed = secrets.length > 0 || refusedSupplyChain.length > 0 || fragmentRules.reasons.length > 0
  const annotations = {
    ...(input.automated === undefined ? {} : { supplyChainWaivedFor: input.automated }),
    ...(fragmentRules.laneScopeDelta === undefined ? {} : { laneScopeDelta: fragmentRules.laneScopeDelta }),
    ...(fragmentRules.route === undefined ? {} : { fragmentRoute: fragmentRules.route }),
  }

  const { impact, reasons: impactReasons } = classifyImpact(changedFiles, addedLines)

  // Scope failure is immediate and unconditional: do not spend time running
  // tests for a diff that already touched what it must not have.
  if (scopeFailed) {
    return { passed: false, reasons, changedFiles, addedLines, impact, impactReasons, verifiedCommit, trustAnchors, trustSnapshot, ...(reviewLanes === undefined ? {} : { reviewLanes }), ...annotations }
  }

  const routes = input.skipTests === true ? [] : routesFor(changedFiles)
  const testsRun = routes.map((r) => r.suite)
  let testsPassed: boolean | undefined
  let sawNoVerdict = false
  let sawRealFailure = false
  const testResults: string[] = []

  if (routes.length > 0) {
    // Read once, only when a suite is routed: what the head's manifests ADD
    // names a "Cannot find package" failure as the gate's design (#3078).
    const addedDeps = await addedManifestDependencies(worktree, baseRef, branch, changedFiles)
    const resultDir = await mkdtemp(join(tmpdir(), 'llamenos-fleet-verify-'))
    try {
      let allPassed = true
      // The Node the runner will run on is chosen once, up front (#2889): a
      // host whose PATH offers only a Node vitest cannot start on is named
      // here, not discovered as a stack trace from every suite.
      const baseEnv = input.testEnv ?? process.env
      const node = await resolveVitestNode(worktree, baseEnv, input.nodeResolution)
      const runEnv = node.ok ? withNodeOnPath(baseEnv, node.binDir) : baseEnv
      for (const route of routes) {
        const prepared = await prepareTestRoot(worktree, testRoot, route, resultDir)
        if (!prepared.ok) {
          allPassed = false
          sawRealFailure = true
          reasons.push(prepared.reason)
          continue
        }
        if (!node.ok) {
          allPassed = false
          sawNoVerdict = true
          reasons.push(`${route.suite}: node-unavailable — ${node.reason}`)
          continue
        }
        const outputFile = join(resultDir, `${route.suite.replaceAll('/', '_')}.json`)
        const run = await runVitestTarget(worktree, testRoot, route, prepared.config, outputFile, runEnv)
        const resultText = await readFile(outputFile, 'utf8').catch(() => undefined)
        const outcome = judgeTargetRun(route.suite, run, resultText, testRoot, addedDeps)
        if (outcome.passed) {
          testResults.push(outcome.evidence)
        } else {
          allPassed = false
          if (outcome.noVerdict === true) sawNoVerdict = true
          else sawRealFailure = true
          reasons.push(outcome.reason)
        }
      }
      testsPassed = allPassed
    } finally {
      await rm(resultDir, { recursive: true, force: true })
    }
  }

  return {
    // Explicit, not `testsPassed !== false`: with suites routed, only a
    // positively read, all-green result for EVERY target passes.
    passed: !scopeFailed && (routes.length === 0 || testsPassed === true),
    reasons,
    changedFiles,
    addedLines,
    impact,
    impactReasons,
    testsRun,
    testsPassed,
    ...(sawNoVerdict && !sawRealFailure ? { testsRunnerCrashed: true } : {}),
    testResults,
    verifiedCommit,
    trustAnchors,
    trustSnapshot,
    ...(reviewLanes === undefined ? {} : { reviewLanes }),
    ...annotations,
  }
}
