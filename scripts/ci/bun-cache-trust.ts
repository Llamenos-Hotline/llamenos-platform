// Who may WRITE bun's package cache, and who may READ one that outlives a job (#3312).
//
// WHY THIS IS A GUARD AND NOT A CONVENTION. bun does not re-check a package that is
// already in its install cache against the lockfile (measured, bun 1.3.5 and 1.3.11:
// a deliberately wrong hash installs from a warm cache without complaint and fails on
// a cold one). So the integrity of every install that restores a cache is exactly the
// integrity of whatever wrote it. The design (.github/actions/bun-install) therefore
// has ONE writer: bun-cache-warm.yml, on `main`, from an empty directory, so every byte
// was downloaded and checked by bun. Every other job restores read-only.
//
// The dangerous diff looks like a chore: a "speed up CI" change that saves bun's cache
// from one more place, so that a PR job can plant packages that `main` then restores.
// A save is therefore identified by WHAT IT WRITES (the path), never by what it is
// called (the key), and each way of reaching one is a rule below. Every rule has a
// mutation test that builds that exact diff and requires the rule to fail on it.
//
//   R1  a cache step that can SAVE (`actions/cache/save`, or the combined
//       `actions/cache`, which saves on a miss) whose `path` names bun's install
//       cache: the home cache, a parent of it, or whatever BUN_INSTALL_CACHE_DIR
//       points at. Whatever the key is called.
//   R2  a cache step that can save whose `key` carries the `bun-install-` prefix,
//       wherever it is and whatever it saves.
//   R3  a caller passing `warm` to the composite action from anywhere but
//       bun-cache-warm.yml, or any `warm` that is not the literal 'false'; and the
//       action's own `warm` default drifting from 'false'.
//   R4  the composite action's own save step losing `inputs.warm == 'true'` as a
//       REQUIRED condition (or being or-ed with anything).
//   R5  bun-cache-warm.yml gaining a trigger beyond push to `main`, schedule and
//       workflow_dispatch. `pull_request` or `merge_group` would let unmerged code
//       write the cache.
//   R6  a job that can run on a self-hosted runner (whose $HOME survives the job)
//       installing with bun's cache anywhere but a directory under RUNNER_TEMP, or
//       restoring the shared cache; and any restore of the Linux-built entry on a
//       macOS or Windows runner.
//   R7  a bare `bun install` in a workflow or action: every install goes through the
//       bounded wrapper, so none escapes the classification and the isolation checks.
//   R8  a `run:` that talks to the Actions cache service directly.
//
// Pure functions over parsed YAML, so a test can mutate the real tree and watch a rule
// fail. Bun's built-in YAML parser and node: built-ins only: it runs in docs-guard.
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export interface Step {
  name?: string
  uses?: string
  if?: unknown
  run?: string
  env?: Record<string, unknown>
  with?: Record<string, unknown>
}
export interface Job {
  'runs-on'?: unknown
  env?: Record<string, unknown>
  strategy?: unknown
  steps?: Step[]
}
// A workflow has `jobs`; a composite action has `runs.steps` and `inputs`.
export interface Doc {
  file: string
  data: {
    on?: unknown
    true?: unknown
    env?: Record<string, unknown>
    jobs?: Record<string, Job>
    inputs?: Record<string, { default?: unknown }>
    runs?: { steps?: Step[] }
  }
}
export interface Violation {
  rule: string
  where: string
  problem: string
}

export const WARM_WORKFLOW = '.github/workflows/bun-cache-warm.yml'
export const BUN_INSTALL_ACTION = '.github/actions/bun-install/action.yml'
const ACTION_USE = './.github/actions/bun-install'
const WRAPPER_SCRIPT = 'scripts/ci/bun-install-bounded.sh'

/** Every workflow and composite action under `root`, parsed, keyed by repo-relative path. */
export function loadDocs(root: string): Doc[] {
  const docs: Doc[] = []
  const wf = join(root, '.github', 'workflows')
  for (const f of readdirSync(wf).sort()) {
    if (/\.ya?ml$/.test(f)) docs.push({ file: `.github/workflows/${f}`, data: Bun.YAML.parse(readFileSync(join(wf, f), 'utf8')) as Doc['data'] })
  }
  const ac = join(root, '.github', 'actions')
  if (existsSync(ac)) {
    for (const d of readdirSync(ac).sort()) {
      for (const name of ['action.yml', 'action.yaml']) {
        const p = join(ac, d, name)
        if (existsSync(p)) docs.push({ file: `.github/actions/${d}/${name}`, data: Bun.YAML.parse(readFileSync(p, 'utf8')) as Doc['data'] })
      }
    }
  }
  return docs
}

// ── paths ───────────────────────────────────────────────────────────────────────

const HOME_CACHE = '~/.bun/install/cache'
const TEMP = '<RUNNER_TEMP>'

/** One spelling for the places a cache can live, so two spellings of one directory compare equal. */
export function normPath(raw: string, bunCacheDirs: string[] = []): string {
  let p = String(raw).trim().replace(/^['"]|['"]$/g, '')
  p = p
    .replace(/\$\{\{\s*env\.BUN_INSTALL_CACHE_DIR\s*\}\}|\$\{?BUN_INSTALL_CACHE_DIR\}?/g, bunCacheDirs[0] ?? HOME_CACHE)
    .replace(/\$\{\{\s*env\.BUN_INSTALL\s*\}\}|\$\{?BUN_INSTALL\}?/g, '~/.bun')
    .replace(/\$\{\{\s*(runner\.temp|env\.RUNNER_TEMP)\s*\}\}|\$\{?RUNNER_TEMP\}?/g, TEMP)
    .replace(/\$\{\{\s*(env\.HOME|runner\.home)\s*\}\}|\$\{?HOME\}?/g, '~')
    .replace(/^\/(home|Users)\/[^/]+/, '~')
    .replace(/\/(\*\*?|\*\*\/\*)$/g, '')
    .replace(/\/+$/, '')
  return p
}

/** The directories a document sets BUN_INSTALL_CACHE_DIR to (env blocks and GITHUB_ENV exports), normalised. */
export function bunCacheDirsIn(node: unknown): string[] {
  const out: string[] = []
  const walk = (v: unknown) => {
    if (v === null || typeof v !== 'object') return
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'BUN_INSTALL_CACHE_DIR' && typeof val === 'string') out.push(normPath(val))
      if (k === 'run' && typeof val === 'string') {
        for (const m of val.matchAll(/BUN_INSTALL_CACHE_DIR=("?)([^"\s]+)\1/g)) out.push(normPath(m[2]))
      }
      walk(val)
    }
  }
  walk(node)
  return [...new Set(out)]
}

/** Does this `path:` value (a multi-line list) name bun's install cache, or a directory that contains it? */
export function namesBunCache(pathValue: unknown, extraDirs: string[] = []): boolean {
  const dirs = [HOME_CACHE, ...extraDirs]
  for (const line of String(pathValue ?? '').split('\n')) {
    const raw = line.trim()
    if (raw === '' || raw.startsWith('!') || raw.startsWith('#')) continue
    const n = normPath(raw, extraDirs)
    for (const c of dirs) {
      if (n === c || c.startsWith(`${n}/`) || n.startsWith(`${c}/`)) return true
    }
    // The cache is whatever BUN_INSTALL_CACHE_DIR names, and `~` or `/` contains all of it.
    if (n === '~') return true
    if (/\.bun\b|bun[-_.]?(install[-_.]?)?cache|BUN_INSTALL/i.test(raw)) return true
  }
  return false
}

// ── steps ───────────────────────────────────────────────────────────────────────

function stepsOf(doc: Doc): { where: string; job?: Job; jobId?: string; steps: Step[] }[] {
  if (doc.data.runs?.steps) return [{ where: doc.file, steps: doc.data.runs.steps }]
  return Object.entries(doc.data.jobs ?? {}).map(([id, job]) => ({ where: `${doc.file}:${id}`, job, jobId: id, steps: job.steps ?? [] }))
}

/** `actions/cache`, `actions/cache/save`, `actions/cache/restore` and any other action whose name ends in `cache[/save|/restore]`. */
function isCacheUse(uses: string | undefined): boolean {
  return /(^|\/)cache(\/(save|restore))?@/.test(uses ?? '')
}
/** Everything but an explicit restore can write: `actions/cache` saves on a miss. */
function canSave(uses: string | undefined): boolean {
  return isCacheUse(uses) && !/\/restore@/.test(uses ?? '')
}
const isBunInstallAction = (s: Step) => (s.uses ?? '').split('@')[0] === ACTION_USE

function ifText(s: Step): string {
  return String(s.if ?? '').replace(/\$\{\{|\}\}/g, ' ')
}

/** Is `warm` passed as anything but the literal 'false'? */
function warmValue(s: Step): string | undefined {
  const w = s.with?.warm
  return w === undefined ? undefined : String(w).trim()
}

const BARE_INSTALL = /(^|&&|;|\|\||\||\(|\$\()\s*bun\s+(install|i)\b/
/** A step that can write bun's package cache: the action, the wrapper, or a bare bun install/add/x. */
function writesBunCache(s: Step): boolean {
  if (isBunInstallAction(s)) return true
  const run = s.run ?? ''
  if (run.includes(WRAPPER_SCRIPT)) return true
  return run.split('\n').some((l) => !l.trim().startsWith('#') && (BARE_INSTALL.test(l) || /(^|&&|;|\|\||\||\(|\s)(bunx\s|bun\s+(x|add|update)\b)/.test(l)))
}

function selfHosted(job: Job): boolean {
  return /self-hosted/.test(JSON.stringify(job['runs-on'] ?? ''))
}
function nonLinuxHosted(job: Job): boolean {
  return /macos|windows/i.test(JSON.stringify([job['runs-on'], job.strategy]))
}

function under(dir: string | undefined): boolean {
  return dir !== undefined && dir.startsWith(`${TEMP}/`) && !dir.includes('/../') && !dir.endsWith('/..')
}

// ── the check ───────────────────────────────────────────────────────────────────

export interface Stats {
  saveSteps: string[]
  installSites: number
  selfHostedWriters: string[]
  warmCallers: string[]
}

export function checkBunCacheTrust(docs: Doc[]): { violations: Violation[]; stats: Stats } {
  const violations: Violation[] = []
  const stats: Stats = { saveSteps: [], installSites: 0, selfHostedWriters: [], warmCallers: [] }
  const add = (rule: string, where: string, problem: string) => violations.push({ rule, where, problem })

  for (const doc of docs) {
    const isAction = doc.file === BUN_INSTALL_ACTION
    const isWarmWorkflow = doc.file === WARM_WORKFLOW
    const docDirs = bunCacheDirsIn(doc.data)

    for (const { where, job, steps } of stepsOf(doc)) {
      const dirs = [...new Set([...docDirs, ...bunCacheDirsIn(job)])]
      steps.forEach((step, i) => {
        const at = `${where} step ${i + 1} (${step.name ?? step.uses ?? 'run'})`

        // R1 / R2 / R4: anything that can write the Actions cache.
        if (canSave(step.uses)) {
          const key = String(step.with?.key ?? '')
          const names = namesBunCache(step.with?.path, dirs)
          const bunKey = key.includes('bun-install-')
          const combined = !/\/save@/.test(step.uses ?? '')
          if (isAction && !combined) {
            stats.saveSteps.push(at)
            const cond = ifText(step)
            if (!/inputs\.warm\s*==\s*'true'/.test(cond) || /\|\||\bor\b|!=\s*'true'|!\s*inputs\.warm/.test(cond.replace(/steps\.cache\.outputs\.cache-hit\s*!=\s*'true'/g, ''))) {
              add('R4', at, `the save step must require \`inputs.warm == 'true'\` and nothing may be or-ed with it (its condition is: ${JSON.stringify(step.if ?? null)})`)
            }
          } else if (isWarmWorkflow && !combined) {
            stats.saveSteps.push(at)
          } else {
            if (names) add('R1', at, `a step that saves writes bun's install cache (path: ${JSON.stringify(step.with?.path ?? null)}); only ${BUN_INSTALL_ACTION}, called from ${WARM_WORKFLOW}, may`)
            if (bunKey) add('R2', at, `a step that saves under a \`bun-install-\` key (${key}); only ${BUN_INSTALL_ACTION}, called from ${WARM_WORKFLOW}, may`)
          }
          if (isAction && combined) add('R1', at, `the action must use actions/cache/restore and actions/cache/save, never the combined actions/cache, which saves on a miss`)
        }

        // R3: who may warm.
        if (isBunInstallAction(step)) {
          stats.installSites += 1
          const w = warmValue(step)
          if (w !== undefined && w !== 'false') {
            if (isWarmWorkflow && w === 'true') stats.warmCallers.push(at)
            else add('R3', at, `\`warm: ${w}\` is passed outside ${WARM_WORKFLOW}, or is not the literal 'true' there; the only writer of the cache is the warm workflow`)
          }
        } else if (step.run?.includes(WRAPPER_SCRIPT)) {
          stats.installSites += 1
        }

        // R7: no install that escapes the wrapper.
        for (const line of (step.run ?? '').split('\n')) {
          if (!line.trim().startsWith('#') && BARE_INSTALL.test(line)) {
            add('R7', at, `a bare \`bun install\` (${line.trim().slice(0, 80)}); use ./.github/actions/bun-install or ${WRAPPER_SCRIPT}`)
          }
        }

        // R8: the cache service by hand.
        if (/_apis\/artifactcache|ACTIONS_CACHE_URL|ACTIONS_CACHE_SERVICE_V2/.test(step.run ?? '')) {
          add('R8', at, 'a run step talks to the Actions cache service directly, which is a cache write the other rules cannot see')
        }
      })

      // R6: runners that keep state between jobs, and runners the entry was not built for.
      if (job) {
        if (nonLinuxHosted(job) && !selfHosted(job)) {
          steps.forEach((s, i) => {
            if (isBunInstallAction(s) && (s.with?.cache === undefined || s.with.cache === 'restore')) {
              add('R6', `${where} step ${i + 1}`, 'restores the Linux-built dependency cache on a macOS or Windows runner (it can never hit); use `cache: none`')
            }
          })
        }
        if (selfHosted(job)) {
          let exported: string | undefined
          steps.forEach((s, i) => {
            const at = `${where} step ${i + 1} (${s.name ?? s.uses ?? 'run'})`
            if (typeof s.run === 'string' && /GITHUB_ENV/.test(s.run)) {
              const m = [...s.run.matchAll(/BUN_INSTALL_CACHE_DIR=("?)([^"\s]+)\1/g)].pop()
              if (m) exported = normPath(m[2])
            }
            if (!writesBunCache(s)) return
            stats.selfHostedWriters.push(at)
            const effective = s.env?.BUN_INSTALL_CACHE_DIR !== undefined ? normPath(String(s.env.BUN_INSTALL_CACHE_DIR))
              : exported ?? (job.env?.BUN_INSTALL_CACHE_DIR !== undefined ? normPath(String(job.env.BUN_INSTALL_CACHE_DIR))
              : doc.data.env?.BUN_INSTALL_CACHE_DIR !== undefined ? normPath(String(doc.data.env.BUN_INSTALL_CACHE_DIR)) : undefined)
            if (!under(effective)) {
              add('R6', at, `can run on a self-hosted runner but bun's cache is ${effective ?? 'unset (~/.bun/install/cache, which survives the job)'}, not a directory under RUNNER_TEMP`)
            }
            if (isBunInstallAction(s) && s.with?.cache !== 'isolated') {
              add('R6', at, `can run on a self-hosted runner and does not say \`cache: isolated\` (it would restore a cache into a directory that may outlive the job)`)
            }
            if (!isBunInstallAction(s) && (s.run ?? '').includes(WRAPPER_SCRIPT) && String(s.env?.BUN_INSTALL_ISOLATED_CACHE ?? '') !== '1') {
              add('R6', at, 'can run on a self-hosted runner and calls the wrapper without BUN_INSTALL_ISOLATED_CACHE: \'1\', so nothing makes it refuse a cache outside RUNNER_TEMP')
            }
          })
          // Any other place on the job that points the cache outside RUNNER_TEMP.
          for (const d of bunCacheDirsIn(job)) {
            if (!under(d)) add('R6', where, `sets BUN_INSTALL_CACHE_DIR to ${d}, outside RUNNER_TEMP, on a job that can run self-hosted`)
          }
        }
      }
    }

    // R3 (the action's own default) and R5 (the warm workflow's triggers).
    if (isAction) {
      const def = doc.data.inputs?.warm?.default
      if (String(def) !== 'false') add('R3', doc.file, `the action's \`warm\` input must default to 'false' (it defaults to ${JSON.stringify(def ?? null)})`)
    }
    if (isWarmWorkflow) {
      const on = (doc.data.on ?? doc.data.true) as Record<string, unknown> | string | string[] | undefined
      const triggers = on === undefined ? [] : typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on)
      for (const t of triggers) {
        if (!['push', 'schedule', 'workflow_dispatch'].includes(t)) add('R5', doc.file, `trigger \`${t}\` lets code that has not been merged write the cache; allowed are push to main, schedule and workflow_dispatch`)
      }
      const push = typeof on === 'object' && on !== null && !Array.isArray(on) ? (on.push as Record<string, unknown> | null | undefined) : undefined
      if (triggers.includes('push')) {
        const b = push?.branches
        if (!Array.isArray(b) || b.length !== 1 || b[0] !== 'main' || push?.tags !== undefined || push?.['branches-ignore'] !== undefined || push?.['tags-ignore'] !== undefined) {
          add('R5', doc.file, `push must be exactly \`branches: [main]\` with no tags and no ignore lists (got ${JSON.stringify(push ?? null)})`)
        }
      }
    }
  }
  return { violations, stats }
}
