/**
 * Which files under `scripts/` and `.github/actions/` does each CI job (and each
 * platform's source tree) actually consume? Derived from the build, never listed
 * (#3888, #3891).
 *
 * Starting from every step of every `ci.yml` job (following composite actions and
 * reusable workflows), this walks what the step runs: script paths, `bun run`
 * package scripts, TypeScript imports, shell `source`s and sibling files, vitest
 * and Playwright projects, the `run` command of each ansible CI guard (the runner
 * finds those by listing their directory, so no file names them), and the scripts
 * the server image copies in. Separately
 * it walks the platform source trees for code that names a script (a Gradle test
 * that reads one, a Rust build script that asks for one). A `playwright test`
 * command runs the files of the projects it names, taken from the config it is
 * given, so a spec that reads a script makes that job a consumer of it.
 *
 * A path in a comment or in a plain `echo`/`printf` message is not an input. What
 * is left over-approximates on purpose: an extra consumer costs a few minutes of
 * CI, a missed one is a gate that silently stops running.
 *
 * The one cut: a test under `tests/` that names a file may only be reading it.
 * Without a way to start a process it depends on that file alone, not on what
 * the file names; and no test runs a workflow, only GitHub does.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { parse as parseYaml } from 'yaml'

export interface WorkflowStep {
  name?: string
  if?: string
  run?: string
  uses?: string
  with?: Record<string, unknown>
  env?: Record<string, unknown>
  'working-directory'?: string
}

interface WorkflowJob {
  if?: string
  uses?: string
  env?: Record<string, unknown>
  defaults?: { run?: { 'working-directory'?: string } }
  steps?: WorkflowStep[]
}

/** One consumption: `script` is reached from step `step` of `ci.yml` job `job`. */
export interface JobConsumption {
  script: string
  job: string
  step: string
  jobIf: string | undefined
  stepIf: string | undefined
  via: string
  /** The `*_tier` outputs the step's command switches on (`desktop_tier`, ...). */
  tiers: string[]
}

/** A platform source file that names a script. */
export interface TreeConsumption {
  script: string
  flag: string
  via: string
}

type Patterns = string | RegExp | readonly (string | RegExp)[]

/** What the walker needs of playwright.config.ts. */
export interface PlaywrightSuite {
  testDir?: string
  globalSetup?: string | readonly string[]
  projects?: readonly {
    name?: string
    testMatch?: Patterns
    testIgnore?: Patterns
    dependencies?: readonly string[]
    /** The step globs of a playwright-bdd project, whose spec files are generated. */
    bddSteps?: string | readonly string[]
  }[]
}

/** Platform source trees, and the flag whose jobs build them. */
export const SOURCE_TREES: readonly { tree: string; flag: string }[] = [
  { tree: 'apps/android', flag: 'android' },
  { tree: 'apps/ios', flag: 'ios' },
  { tree: 'apps/desktop', flag: 'desktop' },
  { tree: 'src/client', flag: 'desktop' },
  { tree: 'apps/worker', flag: 'backend' },
  { tree: 'src/server', flag: 'backend' },
  { tree: 'sip-bridge', flag: 'backend' },
  { tree: 'signal-notifier', flag: 'backend' },
  { tree: 'packages/crypto', flag: 'crypto' },
]

const CODE_FILE = /(\.(ts|tsx|js|mjs|cjs|sh|py|rs|kt|kts|swift|gradle|yml|yaml|json|toml|pins)|Dockerfile[^/]*)$/
/** The orchestrator suite is a leaf: what its tests may read is enforced at run
 *  time by its read fence and held to the `orchestrator` flag by
 *  split-groups.test.ts, so a path they merely name is not inferred here. */
const FENCED_SUITE = /^(vitest\.orchestrator\.config\.ts$|tests\/orchestrator\/)/
const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'build', '.gradle', 'generated', 'DerivedData', '.build'])
/** `run-ci-guards.py` runs every manifest it finds by listing this directory. */
const GUARD_DIR = 'deploy/ansible/ci-guards'
/** The directory itself as a whole string literal: a program that lists it. */
const NAMES_GUARD_DIR = new RegExp(`["']${GUARD_DIR}/?["']`)
const isGuardManifest = (file: string): boolean => dirname(file) === GUARD_DIR && file.endsWith('.toml')
/** A guard manifest's `run` command, in any of TOML's four string forms. */
const GUARD_RUN = /^run\s*=\s*(?:"""([\s\S]*?)"""|'''([\s\S]*?)'''|"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)')/gm
/** Playwright's own default `testMatch`. */
const DEFAULT_TEST_MATCH = /\.(spec|test)\.[cm]?[jt]sx?$/
const SPAWNS = /\bchild_process\b|\bBun\.(spawn(Sync)?\b|\$)|from\s+['"]bun['"]/
/** The ways a Python program starts another. */
const PY_SPAWNS = /\bsubprocess\b|\bos\.(system|popen|exec|spawn|posix_spawn)|\bfrom\s+os\s+import\b|\brunpy\b/
const TIER_SWITCH = /(?:\$\{?|outputs\.)(ios|android|desktop)_tier\b/gi

const globPattern = (glob: string): RegExp =>
  new RegExp(`^${glob.replace(/^\.\//, '').replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*/g, (s) => (s === '*' ? '[^/]*' : s === '**' ? '.*' : '(?:.*/)?'))}$`)

const listOf = <T>(value: T | readonly T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? [...value as readonly T[]] : [value as T]

export function makeConsumerWalker(root: string, playwright: PlaywrightSuite, readOverride: Record<string, string> = {}) {
  /** Every file this walker has opened: what a derivation from it depends on (#3898). */
  const opened = new Set<string>()
  const read = (p: string): string => {
    opened.add(p)
    return readOverride[p] ?? readFileSync(join(root, p), 'utf8')
  }
  const isFile = (p: string): boolean => p in readOverride || (existsSync(join(root, p)) && statSync(join(root, p)).isFile())

  const walkDir = (dir: string): string[] => {
    if (!existsSync(join(root, dir))) return []
    return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
      const p = dir === '' ? e.name : `${dir}/${e.name}`
      if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : walkDir(p)
      return e.isFile() ? [p] : []
    })
  }

  const scriptTables = new Map<string, Record<string, string>>()
  /** The `scripts` table `bun run` resolves against in `cwd`. */
  const packageScripts = (cwd: string): Record<string, string> => {
    const manifest = isFile(join(cwd, 'package.json')) ? join(cwd, 'package.json') : 'package.json'
    let table = scriptTables.get(manifest)
    if (table === undefined) {
      table = (JSON.parse(read(manifest)) as { scripts?: Record<string, string> }).scripts ?? {}
      scriptTables.set(manifest, table)
    }
    return table
  }
  const tsPaths = (JSON.parse(read('tsconfig.json')) as { compilerOptions: { paths: Record<string, string[]> } })
    .compilerOptions.paths

  /** Comment-stripped text: a path a comment merely mentions is not an input. */
  const executable = (text: string, path: string): string => {
    const marker = /\.(ts|tsx|js|mjs|cjs|rs|kt|kts|swift|gradle)$/.test(path) ? /^\s*(\/\/|\*|\/\*)/ : /^\s*#/
    // A line that only prints is advice to a human ("run `bun run x`"), not a
    // dependency. One that pipes, substitutes or chains can still execute.
    const message = /^\s*(?:-\s+)?(?:echo|printf|die)\b(?![^\n]*(?:\||\$\(|&&|;\s*\S))/
    return text.split('\n').filter((l) => !marker.test(l) && !message.test(l)).join('\n')
  }

  const firstFile = (candidates: string[]): string | undefined =>
    candidates.map((c) => normalize(c)).find((c) => !c.startsWith('..') && isFile(c))

  const resolveModule = (base: string): string | undefined => {
    const stem = base.replace(/\.js$/, '')
    return firstFile([base, `${stem}.ts`, `${stem}.tsx`, `${base}.ts`, `${base}.json`, join(base, 'index.ts')])
  }

  const imports = (text: string, from: string): string[] => {
    const out: string[] = []
    for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|require\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)) {
      const spec = m[1] as string
      let base: string | undefined
      if (spec.startsWith('.')) base = join(dirname(from), spec)
      else {
        for (const [alias, targets] of Object.entries(tsPaths)) {
          const prefix = alias.replace(/\*$/, '')
          if (prefix.endsWith('/') && spec.startsWith(prefix)) base = join((targets[0] as string).replace(/\*$/, ''), spec.slice(prefix.length))
        }
      }
      const resolved = base === undefined ? undefined : resolveModule(normalize(base))
      if (resolved !== undefined) out.push(resolved)
    }
    return out
  }

  const globFiles = (glob: string): string[] => {
    const clean = glob.replace(/^\.\//, '')
    const star = clean.indexOf('*')
    if (star === -1) return isFile(clean) ? [clean] : []
    const pattern = globPattern(clean)
    return walkDir(clean.slice(0, clean.lastIndexOf('/', star) + 1).replace(/\/$/, '')).filter((f) => pattern.test(f))
  }

  /** The files a vitest config runs: its include globs and setup files. */
  const vitestFiles = (config: string): string[] => {
    const text = executable(read(config), config)
    const list = (key: string): string[] =>
      [...text.matchAll(new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`, 'g'))].flatMap((m) =>
        [...(m[1] as string).matchAll(/["']([^"']+)["']/g)].map((s) => (s[1] as string).replace(/^\.\//, '')))
    return [...list('setupFiles').filter(isFile), ...list('include').flatMap(globFiles)]
  }

  const projects = playwright.projects ?? []
  const projectNames = projects.map((p) => p.name as string)
  const testDir = normalize(playwright.testDir ?? '.')

  /** The files one Playwright project runs. */
  const projectFiles = (name: string): string[] => {
    const project = projects.find((p) => p.name === name)
    if (project === undefined) throw new Error(`a CI command runs --project=${name}, which playwright.config.ts does not define`)
    if (project.bddSteps !== undefined) return listOf(project.bddSteps).flatMap(globFiles)
    const matcher = (patterns: Patterns | undefined) => {
      const all = listOf<string | RegExp>(patterns).map((p) => (typeof p === 'string' ? globPattern(p) : p))
      return (f: string): boolean => all.some((r) => r.test(f))
    }
    const matches = matcher(project.testMatch ?? DEFAULT_TEST_MATCH)
    const ignored = matcher(project.testIgnore)
    return walkDir(testDir).filter((f) => matches(f) && !ignored(f))
  }

  /** The projects a `playwright test <args>` command runs, dependencies included.
   *  No `--project`, or one assembled from a variable, means every project. */
  const selectedProjects = (args: string): string[] => {
    const named = [...args.matchAll(/--project[= ]["']?([A-Za-z0-9_-]+)/g)].map((m) => m[1] as string)
    const selected = new Set(named.length === 0 || /--project[= ]["']?\$/.test(args) ? projectNames : named)
    if (!args.includes('--no-deps')) {
      for (const name of selected) {
        for (const dep of projects.find((p) => p.name === name)?.dependencies ?? []) selected.add(dep)
      }
    }
    return [...selected]
  }

  /** Every repo file `text` (the contents of `from`, run in `cwd`) refers to. */
  const references = (text: string, from: string, cwd: string): string[] => {
    const out = new Set<string>()
    const add = (f: string | undefined): void => { if (f !== undefined) out.add(f) }
    const fromDir = from === '' ? '' : dirname(from)
    // A Python program with no way to start a process cannot run a command it
    // only quotes, so it is read the same way.
    const source = /\.(ts|tsx|js|mjs|cjs|rs|kt|kts|swift)$/.test(from) || (from.endsWith('.py') && !PY_SPAWNS.test(text))

    // In program source, a path is a whole string literal; a sentence that
    // happens to contain one is a message.
    const searched = source
      ? [...text.matchAll(/(["'`])((?:(?!\1)[^\s\\])+)\1/g)].map((m) => m[2] as string).join('\n')
      : text
    // `$ROOT/scripts/x`, `${GITHUB_WORKSPACE}/scripts/x`, `"$(dirname "$0")"/x`.
    const plain = searched
      .replace(/\$\(dirname[^)]*\)"?\//g, '')
      .replace(/\$\{\{[^}]*\}\}\/?/g, '')
      .replace(/\$\{[^}]*\}"?\//g, '')
      .replace(/\$[A-Za-z_][A-Za-z0-9_]*"?\//g, '')

    for (const m of plain.matchAll(/[A-Za-z0-9_./-]+\.(?:sh|py|ts|mjs|js|pins|kts|patterns|conf|txt|json)\b/g)) {
      const token = m[0].replace(/^-+/, '') // `${VAR:-$HERE/x}` leaves the default's `-`
      const bare = token.replace(/^(\.\.\/|\.\/|\/)+/, '')
      add(firstFile([join(cwd, token), join(fromDir, token), bare]))
    }
    // `join(import.meta.dir, 'lib', 'x.sh')` / `join(root, 'scripts', 'x.ts')`.
    for (const m of text.matchAll(/(?:join|resolve)\(([^()]*)\)/g)) {
      const segments = [...(m[1] as string).matchAll(/['"]([^'"]+)['"]/g)].map((s) => s[1] as string)
      if (segments.length === 0) continue
      add(firstFile([join(...segments), join(fromDir, ...segments)]))
    }
    for (const m of plain.matchAll(/vitest\.[a-z0-9-]+\.config\.ts/g)) {
      if (isFile(m[0]) && !FENCED_SUITE.test(m[0])) for (const f of vitestFiles(m[0])) out.add(f)
    }
    if (NAMES_GUARD_DIR.test(text)) {
      for (const f of walkDir(GUARD_DIR).filter(isGuardManifest)) out.add(f)
    }
    if (source) {
      for (const f of imports(text, from)) out.add(f)
      return [...out]
    }

    // `bun test` / `bun install` / `bun build` / `bun x` are bun's own commands,
    // not package scripts; `bun run test` is the script.
    for (const m of plain.matchAll(/\b(?:bun|npm)\s+(run\s+)?([A-Za-z0-9:_-]+)(?![A-Za-z0-9:_./-])/g)) {
      const name = m[2] as string
      if (m[1] === undefined && /^(test|install|build|x)$/.test(name)) continue
      const manifest = isFile(join(cwd, 'package.json')) ? join(cwd, 'package.json') : 'package.json'
      if (packageScripts(cwd)[name] !== undefined) out.add(`${manifest}#${name}`)
    }
    for (const m of plain.replace(/\\\n/g, ' ').matchAll(/\bplaywright\s+test\b([^\n;&|]*)/g)) {
      add('playwright.config.ts')
      for (const setup of listOf(playwright.globalSetup)) add(firstFile([setup]))
      for (const name of selectedProjects(m[1] as string)) for (const f of projectFiles(name)) out.add(f)
    }
    // A step that names the server's Dockerfile, or builds a compose stack, runs
    // what that image copies in.
    if (/deploy\/docker\/Dockerfile\b(?!\.)|\bcompose\b[^\n]*(\s--build\b|\sbuild\b)/.test(plain)) {
      add('deploy/docker/Dockerfile')
    }
    if (/(^|\/)Dockerfile[^/]*$/.test(from)) {
      for (const m of plain.matchAll(/^\s*COPY\s+(?!--from)(?:--\S+\s+)*(.+)\s+\S+\s*$/gm)) {
        for (const source of (m[1] as string).split(/\s+/)) add(firstFile([source]))
      }
    }
    return [...out]
  }

  /** What a guard manifest executes: its `run` value only, never its `why` prose. */
  const guardCommand = (file: string): string => {
    const commands = [...read(file).matchAll(GUARD_RUN)].map((m) => m.slice(1).find((v) => v !== undefined) as string)
    if (commands.length === 0) throw new Error(`${file} has no \`run\` string this walker can read`)
    return executable(commands.join('\n'), 'guard.sh')
  }

  /** What a file names: `runs` is followed further, `reads` is only an input. */
  interface Refs { runs: string[]; reads: string[] }
  const cache = new Map<string, Refs>()
  const fileReferences = (file: string): Refs => {
    let refs = cache.get(file)
    if (refs === undefined) {
      const hash = file.indexOf('#')
      if (hash !== -1) {
        const cwd = dirname(file.slice(0, hash)) === '.' ? '' : dirname(file.slice(0, hash))
        refs = { runs: references(packageScripts(cwd)[file.slice(hash + 1)] as string, '', cwd), reads: [] }
      } else if (isGuardManifest(file)) {
        // The runner executes `run` from the repo root.
        refs = { runs: references(guardCommand(file), '', ''), reads: [] }
      } else if (CODE_FILE.test(file) && !/\.json$|(^|\/)bun\.lock/.test(file) && !FENCED_SUITE.test(file)) {
        const text = executable(read(file), file)
        const named = references(text, file, '')
        if (file.startsWith('tests/')) {
          const imported = new Set(imports(text, file))
          const spawns = SPAWNS.test(text)
          const runs = named.filter((f) => imported.has(f) || (spawns && !f.startsWith('.github/workflows/')))
          refs = { runs, reads: named.filter((f) => !runs.includes(f)) }
        } else {
          refs = { runs: named, reads: [] }
        }
      } else {
        refs = { runs: [], reads: [] }
      }
      cache.set(file, refs)
    }
    return refs
  }

  /** `seeds` and everything reachable from them: file -> the file that names it. */
  const closure = (seeds: string[], via: string): Map<string, string> => {
    const seen = new Map<string, string>(seeds.map((s) => [s, via]))
    const queued = new Set(seeds)
    const queue = [...queued]
    while (queue.length > 0) {
      const file = queue.shift() as string
      const { runs, reads } = fileReferences(file)
      for (const next of [...runs, ...reads]) if (!seen.has(next)) seen.set(next, file)
      // Separately from `seen`: a file one consumer only reads another may run.
      for (const next of runs) {
        if (!queued.has(next)) {
          queued.add(next)
          queue.push(next)
        }
      }
    }
    return seen
  }

  const stringsOf = (value: unknown): string[] => {
    if (typeof value === 'string') return [value]
    if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringsOf)
    return []
  }

  /** A workflow job's steps with composite actions and reusable workflows expanded. */
  interface Flat { step: WorkflowStep; label: string; cwd: string }
  const flatten = (job: WorkflowJob, label: string): Flat[] => {
    if (job.uses?.startsWith('./')) {
      const file = normalize(job.uses)
      const called = parseYaml(read(file)) as { jobs: Record<string, WorkflowJob> }
      return Object.entries(called.jobs).flatMap(([id, j]) => flatten(j, `${label} > ${file}:${id}`))
    }
    const jobCwd = job.defaults?.run?.['working-directory'] ?? ''
    const expand = (steps: WorkflowStep[], prefix: string, inherited: string | undefined): Flat[] =>
      steps.flatMap((step, n) => {
        const name = `${prefix} > ${step.name ?? step.uses ?? `step ${n + 1}`}`
        const gated = inherited === undefined ? step : { ...step, if: inherited }
        if (step.uses?.startsWith('./')) {
          const file = `${normalize(step.uses)}/action.yml`
          const action = parseYaml(read(file)) as { runs: { steps?: WorkflowStep[] } }
          return [{ step: gated, label: name, cwd: '' }, ...expand(action.runs.steps ?? [], name, gated.if)]
        }
        return [{ step: gated, label: name, cwd: step['working-directory'] ?? jobCwd }]
      })
    const own = job.env === undefined ? [] : [{ step: { env: job.env }, label: `${label} > env`, cwd: '' }]
    return [...own, ...expand(job.steps ?? [], label, undefined)]
  }

  /** Every `scripts/` file and local composite action each job of `workflow` consumes. */
  const jobConsumptions = (workflow = '.github/workflows/ci.yml'): JobConsumption[] => {
    const parsed = parseYaml(read(workflow)) as { jobs: Record<string, WorkflowJob> }
    return Object.entries(parsed.jobs).flatMap(([id, job]) =>
      flatten(job, id).flatMap(({ step, label, cwd }) => {
        const text = stringsOf([step.run, step.with, step.env]).join('\n')
        const seeds = references(executable(text, 'step.sh'), '', cwd)
        if (step.uses?.startsWith('./')) seeds.push(`${normalize(step.uses)}/action.yml`)
        const tiers = [...new Set([...(step.run ?? '').matchAll(TIER_SWITCH)].map((m) => `${(m[1] as string).toLowerCase()}_tier`))]
        return [...closure(seeds, label)]
          .filter(([file]) => file.startsWith('scripts/') || file.startsWith('.github/actions/'))
          .map(([script, via]) => ({ script, job: id, step: label, jobIf: job.if, stepIf: step.if, via, tiers }))
      }))
  }

  /** Every `scripts/` file a platform source tree names, directly or through an import. */
  const treeConsumptions = (): TreeConsumption[] =>
    SOURCE_TREES.flatMap(({ tree, flag }) => {
      // `<tree>/scripts/` holds developer and CI helpers: the ones a job runs are
      // reached from the workflow that runs them, not from the platform's build.
      const files = walkDir(tree).filter((f) => CODE_FILE.test(f) && !/\.(json|yml|yaml|md)$/.test(f) && !f.startsWith(`${tree}/scripts/`))
      return files.flatMap((file) => {
        const direct = references(executable(read(file), file), file, '')
          .filter((r) => r.startsWith('scripts/'))
        return [...closure(direct, file)]
          .filter(([script]) => script.startsWith('scripts/'))
          .map(([script, via]) => ({ script, flag, via }))
      })
    })

  /** The files read so far; complete once the consumptions asked about have been derived. */
  const inputs = (): string[] => [...opened].sort()

  return { jobConsumptions, treeConsumptions, inputs }
}
