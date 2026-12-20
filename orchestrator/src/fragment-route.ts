import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  FRAGMENTS_DIR, isFragmentPath, laneScopesFrom, laneScopeViolations, type FragmentSource, type LaneScope,
} from './fragments.js'
import { NEVER_WRITE_PATHS, UNSCOPED_LANE_ID, type Lane } from './config.js'

const execFileAsync = promisify(execFile)

/**
 * The route by which the lane-scope fragments change (#3537).
 *
 * The fragments are grant-excluded (`.claude/` in `GRANT_EXCLUDED_PATHS`) and
 * owned by no lane, so a lane PR is refused them and, since #3308, so is a
 * lane-less PR — which left the rules bounding every lane amendable by no
 * reviewed PR at all. The route reopens exactly one door, and only for a
 * lane-less PR (`verifyMechanical`):
 *
 * - its ONLY grant-excluded files are fragments and the agent definitions
 *   `build-agents.sh` renders from them;
 * - every rendered definition at the head is byte-identical to what the BASE
 *   commit's `build-agents.sh` renders from the head's sources, in either the
 *   legacy or migrated source layout;
 * - the head's fragments pass the loader's limits (`laneScopeViolations`).
 *
 * Why it is safe: `fleet-verify.yml` judges from a trusted checkout of the PR
 * base, so the lanes that judge a PR come from `main`'s fragments, never the
 * branch's. Editing a fragment cannot widen the scope that judges the same PR.
 * What is left is the change's effect after merge, and that is shown —
 * `laneScopeDelta`, in the check's summary — to the human whose approval is
 * already required: CODEOWNERS on `.claude/agents/`, with last-push approval.
 * No new sign-off exists, and none is needed.
 */

/** The rendered agent definitions sit directly in this directory. */
export const AGENTS_DIR = '.claude/agents/'
/** The renderer. Always run from the BASE checkout, never the head. */
export const BUILD_AGENTS_SCRIPT = `${AGENTS_DIR}build-agents.sh`

/** A `.md` file directly inside `AGENTS_DIR` — where `build-agents.sh` writes.
 *  Hand-written definitions live here too; `renderedAgentsCheck` tells them apart. */
export function isAgentDefinitionPath(file: string): boolean {
  if (!file.startsWith(AGENTS_DIR)) return false
  const name = file.slice(AGENTS_DIR.length)
  return name.length > '.md'.length && !name.includes('/') && name.endsWith('.md')
}

interface TreeEntry { mode: string; type: string; sha: string; path: string }

/** Regular files only. A symlink or submodule in a tree the gate reads or
 *  materialises is refused, never followed. */
const REGULAR_MODES = new Set(['100644', '100755'])

async function git(worktree: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', worktree, ...args], { maxBuffer: 32 * 1024 * 1024 })
    return stdout
  } catch {
    return undefined
  }
}

async function lsTree(worktree: string, rev: string, dir: string): Promise<TreeEntry[] | undefined> {
  const out = await git(worktree, ['ls-tree', '-r', '-z', '--full-tree', rev, '--', dir])
  if (out === undefined) return undefined
  const entries: TreeEntry[] = []
  for (const record of out.split('\0')) {
    if (record.length === 0) continue
    const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(record)
    if (m === null) return undefined
    entries.push({ mode: m[1] as string, type: m[2] as string, sha: m[3] as string, path: m[4] as string })
  }
  return entries
}

async function readBlob(worktree: string, sha: string): Promise<Buffer | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', worktree, 'cat-file', 'blob', sha], {
      encoding: 'buffer', maxBuffer: 32 * 1024 * 1024,
    })
    return stdout
  } catch {
    return undefined
  }
}

/** The fragments at `rev`, read from git objects — the commit is data. A
 *  string is why they could not be read; the caller fails closed on it. */
export async function readFragmentsAt(worktree: string, rev: string): Promise<FragmentSource[] | string> {
  const entries = await lsTree(worktree, rev, FRAGMENTS_DIR)
  if (entries === undefined) return `could not list ${FRAGMENTS_DIR} at ${rev}`
  const out: FragmentSource[] = []
  for (const e of entries) {
    if (!isFragmentPath(e.path)) continue
    if (e.type !== 'blob' || !REGULAR_MODES.has(e.mode)) return `${e.path} at ${rev} is not a regular file (mode ${e.mode})`
    const bytes = await readBlob(worktree, e.sha)
    if (bytes === undefined) return `could not read ${e.path} at ${rev}`
    out.push({ file: e.path, markdown: bytes.toString('utf8') })
  }
  return out
}

/** Rename candidates whose destination is new at the merge base and whose blob
 *  exactly matches the legacy source there. Undefined means the trees could not
 *  be read; the caller fails closed. */
async function verifiedLegacySourceRenames(
  worktree: string, baseRef: string, head: string, candidates: readonly string[],
): Promise<string[] | undefined> {
  if (candidates.length === 0) return []
  const mergeBase = (await git(worktree, ['merge-base', baseRef, head]))?.trim()
  if (mergeBase === undefined || mergeBase.length === 0) return undefined
  const [baseEntries, headEntries] = await Promise.all([
    lsTree(worktree, mergeBase, FRAGMENTS_DIR),
    lsTree(worktree, head, FRAGMENTS_DIR),
  ])
  if (baseEntries === undefined || headEntries === undefined) return undefined
  const baseByPath = new Map(baseEntries.map((e) => [e.path, e]))
  const headByPath = new Map(headEntries.map((e) => [e.path, e]))
  const regularBlob = (e: TreeEntry | undefined): e is TreeEntry =>
    e !== undefined && e.type === 'blob' && REGULAR_MODES.has(e.mode)
  return candidates.filter((f) => {
    const source = `${f}.source`
    const legacy = baseByPath.get(f)
    const migrated = headByPath.get(source)
    return !baseByPath.has(source) && regularBlob(legacy) && regularBlob(migrated) && legacy.sha === migrated.sha
  })
}

/** One lane's change in authority: owned and not-owned paths added and removed. */
export interface LaneScopeDelta {
  lane: string
  owned: { added: string[]; removed: string[] }
  notOwned: { added: string[]; removed: string[] }
}

const added = (from: readonly string[], to: readonly string[]): string[] => to.filter((p) => !from.includes(p))

/** Per lane, what `head` adds to and removes from `base`. Lanes whose scope
 *  did not change are omitted; a lane present on one side only is all-added
 *  or all-removed. Sorted by lane id. */
export function laneScopeDelta(base: Record<string, LaneScope>, head: Record<string, LaneScope>): LaneScopeDelta[] {
  const empty: LaneScope = { owned: [], notOwned: [] }
  const lanes = [...new Set([...Object.keys(base), ...Object.keys(head)])].sort()
  const out: LaneScopeDelta[] = []
  for (const lane of lanes) {
    const b = base[lane] ?? empty
    const h = head[lane] ?? empty
    const d: LaneScopeDelta = {
      lane,
      owned: { added: added(b.owned, h.owned), removed: added(h.owned, b.owned) },
      notOwned: { added: added(b.notOwned, h.notOwned), removed: added(h.notOwned, b.notOwned) },
    }
    if (d.owned.added.length + d.owned.removed.length + d.notOwned.added.length + d.notOwned.removed.length > 0) out.push(d)
  }
  return out
}

/** What a fragment change does to lane scope, merge base to head. */
export interface FragmentScopeChange {
  delta: LaneScopeDelta[]
  /** The head's fragments against the loader's limits. Non-empty refuses the PR. */
  violations: string[]
}

/**
 * The scope change of a diff that touches fragments, parsed with the gate's
 * own loader (`laneScopesFrom`) from the fragments at the merge base and at the
 * head — the same range the gate diffs. A string is why it could not be
 * computed; the caller fails closed.
 */
export async function fragmentScopeChange(
  worktree: string, baseRef: string, head: string, neverWrite: readonly string[],
): Promise<FragmentScopeChange | string> {
  const mergeBase = (await git(worktree, ['merge-base', baseRef, head]))?.trim()
  if (mergeBase === undefined || mergeBase.length === 0) return `could not find the merge base of ${baseRef} and ${head}`
  const base = await readFragmentsAt(worktree, mergeBase)
  if (typeof base === 'string') return base
  const headSources = await readFragmentsAt(worktree, head)
  if (typeof headSources === 'string') return headSources
  return {
    delta: laneScopeDelta(laneScopesFrom(base), laneScopesFrom(headSources)),
    violations: laneScopeViolations(headSources, neverWrite),
  }
}

/** The environment the renderer runs in: a PATH for bash and coreutils, a C
 *  locale so `grep`/`awk` behave the same on every runner, and nothing else. */
function renderEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C', HOME: home }
}

/**
 * Whether the head's rendered agent definitions are byte-identical to what
 * `build-agents.sh` renders from the head's own sources.
 *
 * The script is the BASE checkout's copy (`worktree` is the trusted base),
 * run on the head's `.claude/agents/` tree materialised from git objects into a
 * scratch directory: regular files only — a symlink there could make the
 * script read or write outside the scratch directory, so any is refused. The
 * script reads, concatenates and leak-checks text; nothing from the head runs.
 *
 * Refused when the script fails (a leak, a missing source), when any rendered
 * definition at the head differs from its render or is absent, and when a
 * definition the PR changed (`changedDefinitions`) is not one the script
 * renders — a hand-written definition is not on this route.
 */
export async function renderedAgentsCheck(
  worktree: string, head: string, changedDefinitions: readonly string[],
): Promise<{ ok: true; rendered: string[] } | { ok: false; reason: string }> {
  const fail = (reason: string) => ({ ok: false as const, reason })
  const script = await readFile(join(worktree, BUILD_AGENTS_SCRIPT)).catch(() => undefined)
  if (script === undefined) return fail(`the base commit has no ${BUILD_AGENTS_SCRIPT} to render with`)
  const entries = await lsTree(worktree, head, AGENTS_DIR)
  if (entries === undefined) return fail(`could not list ${AGENTS_DIR} at the head`)
  const irregular = entries.filter((e) => e.type !== 'blob' || !REGULAR_MODES.has(e.mode))
  if (irregular.length > 0) {
    return fail(`${irregular.map((e) => `${e.path} (mode ${e.mode})`).join(', ')} at the head is not a regular file, so the tree is not rendered`)
  }

  const scratch = await mkdtemp(join(tmpdir(), 'llamenos-fleet-render-'))
  try {
    const committed = new Map<string, Buffer>()
    for (const e of entries) {
      if (e.path === BUILD_AGENTS_SCRIPT) continue
      const bytes = await readBlob(worktree, e.sha)
      if (bytes === undefined) return fail(`could not read ${e.path} at the head`)
      if (isAgentDefinitionPath(e.path)) committed.set(e.path, bytes)
      const target = join(scratch, e.path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes)
    }
    const scriptPath = join(scratch, BUILD_AGENTS_SCRIPT)
    await mkdir(dirname(scriptPath), { recursive: true })
    await writeFile(scriptPath, script)

    let stdout: string
    try {
      ;({ stdout } = await execFileAsync('bash', [scriptPath], {
        cwd: scratch, env: renderEnv(scratch), timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
      }))
    } catch (e) {
      const stderr = typeof (e as { stderr?: unknown }).stderr === 'string' ? (e as { stderr: string }).stderr : String(e)
      return fail(`${BUILD_AGENTS_SCRIPT} refused the head's sources: ${stderr.trim().split('\n').slice(-5).join(' | ')}`)
    }

    const rendered = stdout.split('\n')
      .filter((l) => l.startsWith('BUILT: '))
      .map((l) => AGENTS_DIR + l.slice(l.lastIndexOf('/') + 1))
      .sort()
    if (rendered.length === 0) return fail(`${BUILD_AGENTS_SCRIPT} rendered nothing from the head's sources`)
    const drift: string[] = []
    for (const path of rendered) {
      const want = await readFile(join(scratch, path))
      const have = committed.get(path)
      if (have === undefined) drift.push(`${path} is absent at the head`)
      else if (!have.equals(want)) drift.push(`${path} differs from its render`)
    }
    const notRendered = changedDefinitions.filter((p) => !rendered.includes(p))
    if (notRendered.length > 0) drift.push(`${notRendered.join(', ')} is not rendered by ${BUILD_AGENTS_SCRIPT}`)
    if (drift.length > 0) {
      return fail(`the rendered agent definitions are not byte-identical to ${BUILD_AGENTS_SCRIPT}'s output from the head's sources: ${drift.join('; ')} — run \`bun run agents:build\` and commit the result`)
    }
    return { ok: true, rendered }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** What the fragment rules make of one diff. */
export interface FragmentJudgement {
  /** The supply-chain files still refused once the fragment rules ran. */
  supplyChain: string[]
  /** Refusals the fragment rules add. */
  reasons: string[]
  /** The per-lane scope change — present whenever the diff touches a fragment
   *  and the change could be computed, whatever the verdict. */
  laneScopeDelta?: LaneScopeDelta[]
  /** Present only when the route lifted the supply-chain refusal. */
  route?: FragmentRoute
}

/** The files the fragment route admitted, shown on the report. */
export interface FragmentRoute {
  fragments: string[]
  definitions: string[]
}

export interface FragmentJudgementInput {
  worktree: string
  baseRef: string
  head: string
  lane: Lane
  changedFiles: readonly string[]
  /** The changed files the head still has (everything but deletions). */
  present: readonly string[]
  /** What `checkScopeRouting` refused as supply chain. */
  supplyChain: readonly string[]
}

/**
 * The fragment rules (#3537), applied after `checkScopeRouting`. A diff that
 * touches no fragment is returned unchanged. Otherwise:
 *
 * 1. The scope change is computed and the head's fragments are held to the
 *    loader's limits, for EVERY PR: a violation refuses, and a change that
 *    cannot be computed refuses (fail closed).
 * 2. A LANE PR is refused every fragment it touches — its own lane's
 *    included, and even one its scope claims to own. A lane does not edit the
 *    scope it is judged by.
 * 3. A LANE-LESS PR has its supply-chain refusal lifted only when every file
 *    in it is a fragment or an agent definition, at least one is a fragment,
 *    none is deleted (a legacy source deleted together with a newly added,
 *    byte-identical `.md.source` counterpart is a rename, not a deletion), and
 *    `renderedAgentsCheck` passes. Any other grant-excluded file keeps the
 *    whole refusal.
 */
export async function judgeFragmentChange(input: FragmentJudgementInput): Promise<FragmentJudgement> {
  const fragments = input.changedFiles.filter(isFragmentPath)
  if (fragments.length === 0) return { supplyChain: [...input.supplyChain], reasons: [] }

  const reasons: string[] = []
  const supplyChain = [...input.supplyChain]
  let laneScopeDelta: LaneScopeDelta[] | undefined
  const change = await fragmentScopeChange(input.worktree, input.baseRef, input.head, NEVER_WRITE_PATHS)
  if (typeof change === 'string') {
    reasons.push(`the lane-scope change in this diff could not be computed, so it can be neither shown nor checked (fail closed): ${change}`)
  } else {
    laneScopeDelta = change.delta
    if (change.violations.length > 0) {
      reasons.push(`the head's fragments fail the lane-scope loader — no fragment may grant a never-write path or a fragment (#3537): ${change.violations.join('; ')}`)
    }
  }
  const judged = (extra: Partial<FragmentJudgement> = {}): FragmentJudgement => ({
    supplyChain, reasons, ...(laneScopeDelta === undefined ? {} : { laneScopeDelta }), ...extra,
  })

  if (input.lane.id !== UNSCOPED_LANE_ID) {
    for (const f of fragments) if (!supplyChain.includes(f)) supplyChain.push(f)
    return judged()
  }

  const renameCandidates = fragments.filter((f) =>
    f.endsWith('-supervisor.md') &&
    !input.present.includes(f) &&
    input.changedFiles.includes(`${f}.source`) &&
    input.present.includes(`${f}.source`),
  )
  const verifiedRenames = await verifiedLegacySourceRenames(
    input.worktree, input.baseRef, input.head, renameCandidates,
  )
  const renamedLegacySources = verifiedRenames ?? []
  if (verifiedRenames === undefined) {
    reasons.push('the paired legacy-source renames could not be verified against the merge base (fail closed)')
  }
  const onRoute = (f: string) => isFragmentPath(f) || isAgentDefinitionPath(f)
  const others = supplyChain.filter((f) => !onRoute(f))
  if (others.length > 0) {
    reasons.push(
      'the fragment route (#3537) admits a lane-less PR only when its sole grant-excluded files are fragments ' +
      `and the definitions ${BUILD_AGENTS_SCRIPT} renders from them; this PR also writes ${others.join(', ')}`,
    )
    return judged()
  }
  const routeFiles = supplyChain.filter(onRoute)
  // An automated PR's supply-chain refusal is already lifted; it never reaches
  // this route, and the route never widens what automation may do.
  if (routeFiles.length === 0) return judged()
  const deleted = routeFiles.filter((f) => !input.present.includes(f) && !renamedLegacySources.includes(f))
  if (deleted.length > 0) {
    reasons.push(
      `the fragment route (#3537) refuses a deletion (${deleted.join(', ')}): ${BUILD_AGENTS_SCRIPT} skips a missing ` +
      'fragment and never removes a definition, so a deletion cannot be shown byte-identical to its output',
    )
    return judged()
  }
  const definitions = routeFiles.filter(isAgentDefinitionPath)
  const render = await renderedAgentsCheck(input.worktree, input.head, definitions)
  if (!render.ok) {
    reasons.push(`the fragment route (#3537) is closed to this PR: ${render.reason}`)
    return judged()
  }
  if (reasons.length > 0) return judged()
  return {
    supplyChain: [],
    reasons,
    ...(laneScopeDelta === undefined ? {} : { laneScopeDelta }),
    route: { fragments: routeFiles.filter(isFragmentPath), definitions },
  }
}
