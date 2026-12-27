// CI-structure guards that need no `bun install`: Bun's built-in YAML parser
// and node: built-ins only, so ci.yml's `docs-guard` job runs this file on
// every event with nothing but the pinned Bun install (.github/actions/setup-bun).
//
// ── Self-hosted Mac jobs give `bun install` a per-runner BUN_TMPDIR ──────────
//
// Two self-hosted runners share one Mac, and the two Mac jobs of a merge group
// start `bun install` in the same instant (#1910's `ui (0)`/`ui (3)`: 2 µs
// apart; #1916's ios-build-test/build: 43 ms apart). bun 1.3.5 on macOS does
// not read TMPDIR for installs — its temp dir is `BUN_TMPDIR orelse
// "/private/tmp"` — so both write a node-gyp shim dir into one /private/tmp
// under a name derived from `now_ns | 12345`. The macOS clock is microsecond
// resolution and the OR folds neighbouring microseconds together, so the two
// compute the same name and APFS fails the loser's create with ENOENT:
// `error: FileNotFound creating node-gyp tempdir`, an ejected merge group,
// and no test ever ran. Full measurements are on the step in ios-e2e.yml.
//
// #1919 pinned TMPDIR on each bun step for that error. bun never reads it
// there, so it changed nothing, and no test asserted anything about it. These
// tests assert the variable bun actually reads, on every job that can land on
// that host, before the first step that could run bun.
//
// ── ...and each job installs its own bun, never into the shared HOME ─────────
//
// The same two runners are the same macOS user, so `$HOME/.bun/bin/bun` is one
// file. oven-sh/setup-bun installed there, and its cache restore was a
// `tar -xf -P` over that file — an in-place rewrite of a signed Mach-O that the
// other runner may be exec'ing or running (the native backend is a bun process
// for a whole job). macOS SIGKILLs a process whose executable no longer matches
// its signature: `bun install` died `Killed: 9` (exit 137) 40 ms in, before any
// test, in merge group 40438235535, 25 ms after the other runner's tar wrote
// the file. The first fix pinned HOME under runner.temp on that step. Since
// #4111 every job installs bun with .github/actions/setup-bun, which installs
// under RUNNER_TEMP (per runner, emptied between jobs) and never touches HOME;
// the guard below holds every Mac job to that action and the action to that
// directory.
//
// ── The installed Playwright must support the image its job runs on ─────────
//
// Playwright keeps a browser build and an apt dependency list per OS release
// and refuses a release it has no entry for. GitHub moved `ubuntu-latest` to
// 26.04 under us; @playwright/test 1.59.1 has no 26.04 entry, so `playwright
// install --with-deps chromium` died with `Playwright does not support
// chromium on ubuntu26.04-x64` and ejected four merge groups in a day
// (#2315), while `desktop-e2e`, pinned to 24.04, passed in the same runs.
// Those jobs only run in the merge queue, so nothing on a PR would have
// shown it. #2320 answered with a pin; #2324 upgraded Playwright and inverted
// this guard: a job that installs a Playwright browser may run on any image
// (`ubuntu-latest` included) as long as the declared @playwright/test floor
// is at least the first release that has a build for it. `ubuntu-latest` is
// resolved from the runner this guard itself runs on (docs-guard is on
// `ubuntu-latest`), so the next LTS rollout turns every PR red — not a merge
// group — until PLAYWRIGHT_FIRST_SUPPORTING gains an entry for it.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const WORKFLOWS = join(import.meta.dir, '..', '.github', 'workflows')

interface Step {
  id?: string
  name?: string
  uses?: string
  run?: string
  if?: unknown
  'continue-on-error'?: unknown
  'timeout-minutes'?: number | string
  env?: Record<string, unknown>
}
interface Job {
  name?: string
  'runs-on'?: unknown
  env?: Record<string, unknown>
  strategy?: { matrix?: Record<string, unknown> }
  steps?: Step[]
  if?: unknown
  needs?: string | string[]
  uses?: string
  'timeout-minutes'?: number | string
  'continue-on-error'?: unknown
  permissions?: Record<string, string>
}
interface Workflow {
  env?: Record<string, unknown>
  permissions?: Record<string, string>
  jobs?: Record<string, Job>
}

/** Every workflow file, parsed. */
export function loadWorkflows(dir: string = WORKFLOWS): Map<string, Workflow> {
  const out = new Map<string, Workflow>()
  for (const file of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(file)) continue
    out.set(file, Bun.YAML.parse(readFileSync(join(dir, file), 'utf8')) as Workflow)
  }
  return out
}

/**
 * Can this job be scheduled onto the self-hosted Mac? `runs-on` may be a
 * label list, a string, or an expression choosing between a self-hosted label
 * set and a hosted image (ios-e2e.yml's mixed matrix) — so match the labels
 * anywhere in its serialised form rather than modelling each shape.
 */
export function canRunOnSelfHostedMac(job: Job): boolean {
  const runsOn = JSON.stringify(job['runs-on'] ?? '')
  return /self-hosted/.test(runsOn) && /macOS/i.test(runsOn)
}

/** A step that runs bun, or installs it. */
export function touchesBun(step: Step): boolean {
  if (installsBun(step)) return true
  // The bounded installer runs `bun install` for the job (#3312).
  if (step.uses?.startsWith('./.github/actions/bun-install')) return true
  return /(^|[^\w-])bunx?(\s|$)/m.test(step.run ?? '')
}

/** The step that exports a per-runner BUN_TMPDIR to every later step. */
export function exportsPerRunnerBunTmpdir(step: Step): boolean {
  return /^\s*echo\s+"?BUN_TMPDIR=\$RUNNER_TEMP\/[\w.-]+"?\s*>>\s*"?\$GITHUB_ENV"?\s*$/m.test(step.run ?? '')
}

export interface Violation {
  job: string
  problem: string
}

/** Every self-hosted-Mac job whose `bun install` could share /private/tmp. */
export function bunTmpdirViolations(workflows: Map<string, Workflow>): { checked: string[]; violations: Violation[] } {
  const checked: string[] = []
  const violations: Violation[] = []
  for (const [file, wf] of workflows) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      if (!canRunOnSelfHostedMac(job)) continue
      const where = `${file}:${id}`
      checked.push(where)
      const steps = job.steps ?? []
      const firstBun = steps.findIndex(touchesBun)
      const exporter = steps.findIndex(exportsPerRunnerBunTmpdir)
      if (firstBun === -1) continue
      if (exporter === -1) {
        violations.push({ job: where, problem: 'runs bun but never exports BUN_TMPDIR=$RUNNER_TEMP/… to $GITHUB_ENV' })
      } else if (exporter > firstBun) {
        violations.push({
          job: where,
          problem: `exports BUN_TMPDIR at step ${exporter} but bun first runs at step ${firstBun} (${steps[firstBun].name ?? steps[firstBun].uses})`,
        })
      }
      // A later `env:` BUN_TMPDIR wins over GITHUB_ENV and would quietly put
      // the step back on a shared directory.
      const overrides = [
        wf.env?.BUN_TMPDIR !== undefined ? 'workflow env' : '',
        job.env?.BUN_TMPDIR !== undefined ? 'job env' : '',
        ...steps.map((s, i) => (s.env?.BUN_TMPDIR !== undefined ? `step ${i} (${s.name ?? s.uses}) env` : '')),
      ].filter(Boolean)
      for (const o of overrides) violations.push({ job: where, problem: `${o} sets BUN_TMPDIR, overriding the per-runner export` })
    }
  }
  return { checked, violations }
}

/** The pinned action (#4111), in either of the two forms a workflow may use it. */
const PINNED_SETUP_BUN = ['./.github/actions/setup-bun', './.setup-bun/.github/actions/setup-bun']

/** Does this step install bun? Any setup-bun action counts, pinned or not. */
export function installsBun(step: Step): boolean {
  return /setup-bun/i.test(step.uses ?? '')
}

/** Does this step install bun with the pinned action, which installs under RUNNER_TEMP? */
export function installsBunPerJob(step: Step): boolean {
  return PINNED_SETUP_BUN.includes(step.uses ?? '') && step.env?.HOME === undefined
}

/** The pinned action's install directory: per runner, never HOME. */
export function pinnedActionInstallsUnderRunnerTemp(actionYaml: string, installer: string): boolean {
  const code = (t: string): string => t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
  return code(actionYaml).includes('prefix="$RUNNER_TEMP/setup-bun"') && !/\$\{?HOME\b|~\//.test(code(installer))
}

/** Every self-hosted-Mac step that installs bun anywhere but its own per-job directory. */
export function bunHomeViolations(workflows: Map<string, Workflow>): { checked: string[]; violations: Violation[] } {
  const checked: string[] = []
  const violations: Violation[] = []
  for (const [file, wf] of workflows) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      if (!canRunOnSelfHostedMac(job)) continue
      for (const step of (job.steps ?? []).filter(installsBun)) {
        const where = `${file}:${id}:${step.name ?? step.uses}`
        checked.push(where)
        if (!installsBunPerJob(step)) {
          violations.push({
            job: where,
            problem: `installs bun with ${step.uses}${step.env?.HOME !== undefined ? ' under a step-level HOME' : ''}, not the pinned action's per-job RUNNER_TEMP directory`,
          })
        }
      }
    }
  }
  return { checked, violations }
}

describe('self-hosted Mac jobs give bun install a per-runner BUN_TMPDIR', () => {
  const workflows = loadWorkflows()

  test('finds every job that can land on the self-hosted Mac (an empty scan would pass vacuously)', () => {
    const { checked } = bunTmpdirViolations(workflows)
    expect(checked).toEqual(expect.arrayContaining(['ci.yml:ios-build-test', 'ios-e2e.yml:build', 'ios-e2e.yml:ui']))
  })

  test('each exports BUN_TMPDIR under RUNNER_TEMP before its first bun step, and nothing overrides it', () => {
    const { violations } = bunTmpdirViolations(workflows)
    expect(violations).toEqual([])
  })
})

describe('self-hosted Mac jobs install their own bun, never into the shared HOME', () => {
  const workflows = loadWorkflows()

  test('finds every bun install that can land on the self-hosted Mac (an empty scan would pass vacuously)', () => {
    const { checked } = bunHomeViolations(workflows)
    expect(checked.map((c) => c.split(':').slice(0, 2).join(':'))).toEqual(
      expect.arrayContaining(['ci.yml:ios-build-test', 'ios-e2e.yml:build', 'ios-e2e.yml:ui']),
    )
  })

  test('each installs with the pinned action', () => {
    const { violations } = bunHomeViolations(workflows)
    expect(violations).toEqual([])
  })

  test('the pinned action installs under RUNNER_TEMP and the installer never writes under HOME', () => {
    const dir = join(import.meta.dir, '..', '.github', 'actions', 'setup-bun')
    expect(pinnedActionInstallsUnderRunnerTemp(readFileSync(join(dir, 'action.yml'), 'utf8'), readFileSync(join(dir, 'install.sh'), 'utf8'))).toBe(true)
  })
})

// The checker above is only evidence if it rejects the shapes it exists for.
// Each fixture is the real defect, in miniature.
describe('the BUN_TMPDIR check rejects the defects it was written for', () => {
  const mac = ['self-hosted', 'macOS', 'ARM64', 'ios-e2e']
  const setupBun: Step = { name: 'Setup Bun', uses: './.github/actions/setup-bun' }
  const install: Step = { name: 'Install', run: 'bun install --frozen-lockfile' }
  const exporter: Step = {
    name: 'Give bun a per-runner temp dir',
    run: 'mkdir -p "$RUNNER_TEMP/bun-tmp"\necho "BUN_TMPDIR=$RUNNER_TEMP/bun-tmp" >> "$GITHUB_ENV"\n',
  }
  const one = (job: Job) => bunTmpdirViolations(new Map([['w.yml', { jobs: { j: job } }]])).violations

  test("#1919's shape — TMPDIR pinned, BUN_TMPDIR absent — is rejected", () => {
    const pinnedTmpdir = { ...install, env: { TMPDIR: '${{ runner.temp }}' } }
    expect(one({ 'runs-on': mac, steps: [setupBun, pinnedTmpdir] })).toHaveLength(1)
  })

  test('an export placed after the first bun step is rejected', () => {
    expect(one({ 'runs-on': mac, steps: [setupBun, install, exporter] })[0]?.problem).toContain('bun first runs at step 0')
  })

  test('a step-level BUN_TMPDIR override back onto /private/tmp is rejected', () => {
    const override = { ...install, env: { BUN_TMPDIR: '/private/tmp' } }
    expect(one({ 'runs-on': mac, steps: [exporter, setupBun, override] })[0]?.problem).toContain('overriding')
  })

  test("ios-e2e.yml's mixed self-hosted/hosted runs-on expression is recognised as the Mac", () => {
    const mixed = `\${{ matrix.host == 'mac' && fromJSON('["self-hosted", "macOS", "ARM64", "ios-e2e"]') || 'macos-15' }}`
    expect(one({ 'runs-on': mixed, steps: [setupBun, install] })).toHaveLength(1)
  })

  test('the fixed shape passes, and hosted or Linux self-hosted jobs are out of scope', () => {
    expect(one({ 'runs-on': mac, steps: [exporter, setupBun, install] })).toEqual([])
    expect(one({ 'runs-on': 'macos-15', steps: [setupBun, install] })).toEqual([])
    expect(one({ 'runs-on': ['self-hosted', 'linux', 'x64'], steps: [setupBun, install] })).toEqual([])
  })

  test('scripts that run bun count as bun steps; words merely containing "bun" do not', () => {
    expect(touchesBun({ run: 'set -e\nbunx vitest run' })).toBe(true)
    expect(touchesBun({ run: 'echo ok && bun run codegen' })).toBe(true)
    expect(touchesBun({ run: 'echo bundle exec fastlane' })).toBe(false)
    expect(touchesBun({ run: 'rm -rf bun-cache' })).toBe(false)
  })

  test('the bounded installer counts as a bun step, so it cannot run before BUN_TMPDIR is exported', () => {
    expect(touchesBun({ uses: './.github/actions/bun-install' })).toBe(true)
    const bounded: Step = { name: 'Install', uses: './.github/actions/bun-install' }
    expect(one({ 'runs-on': mac, steps: [bounded, exporter] })[0]?.problem).toContain('bun first runs at step 0')
    expect(one({ 'runs-on': mac, steps: [exporter, setupBun, bounded] })).toEqual([])
  })
})

describe('the Mac bun-install check rejects the defects it was written for', () => {
  const mac = ['self-hosted', 'macOS', 'ARM64', 'ios-e2e']
  const pinned: Step = { name: 'Setup Bun', uses: './.github/actions/setup-bun', env: { TMPDIR: '${{ runner.temp }}' } }
  const one = (job: Job) => bunHomeViolations(new Map([['w.yml', { jobs: { j: job } }]])).violations

  test("oven-sh/setup-bun on the real HOME — merge group 40438235535's shape — is rejected", () => {
    expect(one({ 'runs-on': mac, steps: [{ name: 'Setup Bun', uses: 'oven-sh/setup-bun@x' }] })).toHaveLength(1)
  })

  test('the pinned action under a step-level HOME is rejected (HOME is not what it installs under)', () => {
    expect(one({ 'runs-on': mac, steps: [{ ...pinned, env: { HOME: '/opt/shared-home' } }] })).toHaveLength(1)
  })

  test('the pinned action passes, in either form, and hosted jobs are out of scope', () => {
    expect(one({ 'runs-on': mac, steps: [pinned] })).toEqual([])
    expect(one({ 'runs-on': mac, steps: [{ ...pinned, uses: './.setup-bun/.github/actions/setup-bun' }] })).toEqual([])
    expect(one({ 'runs-on': 'macos-15', steps: [{ name: 'Setup Bun', uses: 'oven-sh/setup-bun@x' }] })).toEqual([])
  })

  test('an action that installs under HOME is rejected', () => {
    expect(pinnedActionInstallsUnderRunnerTemp('prefix="$RUNNER_TEMP/setup-bun"', 'mkdir -p "$HOME/.bun/bin"')).toBe(false)
    expect(pinnedActionInstallsUnderRunnerTemp('prefix="$HOME/.bun"', 'echo ok')).toBe(false)
    expect(pinnedActionInstallsUnderRunnerTemp('prefix="$RUNNER_TEMP/setup-bun"', '# $HOME is never used\necho ok')).toBe(true)
  })
})

/** Does this step fetch a Playwright browser or its OS packages? */
export function installsPlaywright(step: Step): boolean {
  return /\bplaywright\s+install(-deps)?\b/.test(step.run ?? '')
}

/**
 * Every runner label this job can be scheduled with. A `${{ matrix.X }}`
 * expression is expanded from the job's own matrix (`X: [...]` and
 * `include: [{ X }]`); any other expression is returned verbatim, so it fails
 * the fixed-image check below instead of being waved through unread.
 */
export function runnerLabels(job: Job): string[] {
  const runsOn = job['runs-on']
  if (Array.isArray(runsOn)) return runsOn.map(String)
  const label = String(runsOn ?? '')
  const key = label.match(/^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/)?.[1]
  if (key === undefined) return [label]
  const matrix = job.strategy?.matrix ?? {}
  const axis = Array.isArray(matrix[key]) ? (matrix[key] as unknown[]) : []
  const include = Array.isArray(matrix.include) ? (matrix.include as Record<string, unknown>[]) : []
  const values = [...axis, ...include.map((row) => row[key]).filter((v) => v !== undefined)].map(String)
  return values.length > 0 ? values : [label]
}

/**
 * First @playwright/test release whose registry has a browser build and apt
 * dependency list for each Ubuntu release (checked against the
 * `playwright-core` tarballs: 1.44.0 has no `ubuntu24.04-x64`, 1.45.0 does;
 * 1.60.0 has no `ubuntu26.04-x64`, 1.61.0 does). An Ubuntu release absent
 * from this table is unsupported until someone reads Playwright's release
 * notes and adds it — which is the point: the next LTS fails here, on a PR.
 */
export const PLAYWRIGHT_FIRST_SUPPORTING: Readonly<Record<string, string>> = {
  '24.04': '1.45.0',
  '26.04': '1.61.0',
}

/** What `ubuntu-latest` meant when this guard was last updated. */
const UBUNTU_LATEST_KNOWN = '26.04'

const versionParts = (v: string): number[] => v.split('.').map(Number)

/** `a` is at least `b`; both are plain `x.y.z`. */
export function atLeast(a: string, b: string): boolean {
  const [x, y] = [versionParts(a), versionParts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return true
}

/**
 * What `ubuntu-latest` resolves to *now*: the newer of the recorded value and
 * the OS of a GitHub-hosted runner, so a rollout is seen by the first PR that
 * lands on the new image. Off a hosted runner (a laptop, the self-hosted Mac)
 * the host OS says nothing about `ubuntu-latest`, so only the record is used.
 */
export function ubuntuLatest(
  env: Record<string, string | undefined> = process.env,
  osRelease: () => string = () => readFileSync('/etc/os-release', 'utf8'),
): string {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted') return UBUNTU_LATEST_KNOWN
  let text: string
  try {
    text = osRelease()
  } catch {
    return UBUNTU_LATEST_KNOWN
  }
  const id = text.match(/^ID=("?)(\w+)\1$/m)?.[2]
  const version = text.match(/^VERSION_ID="?(\d+\.\d+)"?$/m)?.[1]
  if (id !== 'ubuntu' || version === undefined) return UBUNTU_LATEST_KNOWN
  return atLeast(version, UBUNTU_LATEST_KNOWN) ? version : UBUNTU_LATEST_KNOWN
}

/** The Ubuntu release a runner label names, or undefined when it names none we can read. */
export function ubuntuRelease(label: string, latest: string = ubuntuLatest()): string | undefined {
  if (label === 'ubuntu-latest') return latest
  return label.match(/^ubuntu-(\d{2}\.\d{2})(-arm)?$/)?.[1]
}

/** The lowest version a semver range admits, e.g. `^1.64.1` → `1.64.1`; undefined for `*`, `latest`, tags. */
export function rangeFloor(range: string): string | undefined {
  return range.match(/^[\^~>=\s]*(\d+\.\d+\.\d+)(?![\w.-])/)?.[1]
}

const PLAYWRIGHT_RANGE = (() => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8')) as {
    devDependencies?: Record<string, string>
    dependencies?: Record<string, string>
  }
  return pkg.devDependencies?.['@playwright/test'] ?? pkg.dependencies?.['@playwright/test'] ?? '(not declared)'
})()

/**
 * Every job that installs a Playwright browser on an image the declared
 * Playwright floor does not support. `range` and `latest` are parameters so
 * the rejection tests can exercise the next-LTS case without waiting for it.
 */
export function playwrightRunnerViolations(
  workflows: Map<string, Workflow>,
  range: string = PLAYWRIGHT_RANGE,
  latest: string = ubuntuLatest(),
): { checked: string[]; violations: Violation[] } {
  const checked: string[] = []
  const violations: Violation[] = []
  const floor = rangeFloor(range)
  for (const [file, wf] of workflows) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      if (!(job.steps ?? []).some(installsPlaywright)) continue
      const where = `${file}:${id}`
      checked.push(where)
      for (const label of runnerLabels(job)) {
        const release = ubuntuRelease(label, latest)
        const resolved = label === 'ubuntu-latest' ? `\`ubuntu-latest\` (= ubuntu ${release})` : `\`${label}\``
        const base = `installs a Playwright browser on runs-on ${resolved}; @playwright/test ${range}`
        if (release === undefined) {
          violations.push({
            job: where,
            problem: `${base} cannot be checked against an image this guard cannot read (not ubuntu-latest or ubuntu-NN.NN); use a label it can resolve`,
          })
          continue
        }
        const first = PLAYWRIGHT_FIRST_SUPPORTING[release]
        if (first === undefined) {
          violations.push({
            job: where,
            problem:
              `${base} has no known build for ubuntu ${release}. Find the first Playwright release that ships ` +
              `one (its release notes, or \`ubuntu${release}-x64\` in playwright-core's registry), upgrade to it, ` +
              `and add it to PLAYWRIGHT_FIRST_SUPPORTING (#2324)`,
          })
        } else if (floor === undefined || !atLeast(floor, first)) {
          violations.push({
            job: where,
            problem: `${base} declares a floor of ${floor ?? '(unparseable)'}, but ubuntu ${release} needs >= ${first}; raise the range in package.json (#2324)`,
          })
        }
      }
    }
  }
  return { checked, violations }
}

describe('the installed Playwright supports the image each Playwright job runs on', () => {
  const workflows = loadWorkflows()

  test('finds every job that installs a Playwright browser (an empty scan would pass vacuously)', () => {
    const { checked } = playwrightRunnerViolations(workflows)
    expect(checked).toEqual(
      expect.arrayContaining([
        'ci.yml:e2e',
        'ci.yml:desktop-e2e',
        'ci.yml:backend-bdd',
        'main-canary.yml:e2e',
      ]),
    )
  })

  test('every one runs on an image the declared Playwright floor has a build for', () => {
    const { violations } = playwrightRunnerViolations(workflows)
    expect(violations).toEqual([])
  })

  test('the table covers every release the repo names, so the check cannot pass by skipping one', () => {
    for (const [file, wf] of workflows) {
      for (const [id, job] of Object.entries(wf.jobs ?? {})) {
        if (!(job.steps ?? []).some(installsPlaywright)) continue
        for (const label of runnerLabels(job)) {
          expect(ubuntuRelease(label), `${file}:${id} runs-on ${label}`).toBeDefined()
        }
      }
    }
  })
})

describe('the Playwright runner check rejects the defect it was written for', () => {
  const install: Step = { name: 'Install Playwright browsers', run: 'bunx playwright install --with-deps chromium' }
  const deps: Step = { name: 'Install Playwright deps (cached)', run: 'bunx playwright install-deps chromium' }
  const one = (job: Job, range = '^1.64.1', latest = '26.04') =>
    playwrightRunnerViolations(new Map([['w.yml', { jobs: { j: job } }]]), range, latest).violations

  test("#2315's shape — `ubuntu-latest` = 26.04 with Playwright 1.59.1 — is rejected, naming the image and the needed version", () => {
    const [v] = one({ 'runs-on': 'ubuntu-latest', steps: [install] }, '^1.59.1')
    expect(v?.problem).toContain('`ubuntu-latest` (= ubuntu 26.04)')
    expect(v?.problem).toContain('@playwright/test ^1.59.1')
    expect(v?.problem).toContain('needs >= 1.61.0')
  })

  test('the next LTS is rejected until the table learns it — no human has to remember', () => {
    const [v] = one({ 'runs-on': 'ubuntu-latest', steps: [install] }, '^1.64.1', '28.04')
    expect(v?.problem).toContain('ubuntu-latest')
    expect(v?.problem).toContain('no known build for ubuntu 28.04')
    expect(one({ 'runs-on': 'ubuntu-28.04', steps: [install] })).toHaveLength(1)
  })

  test('a floating label is fine while the floor supports what it resolves to', () => {
    expect(one({ 'runs-on': 'ubuntu-latest', steps: [install] })).toEqual([])
    expect(one({ 'runs-on': 'ubuntu-latest', steps: [install] }, '~1.61.0')).toEqual([])
    expect(one({ 'runs-on': 'ubuntu-24.04-arm', steps: [install] }, '1.45.0')).toEqual([])
  })

  test('the cached-browser branch (`install-deps` only) is in scope too', () => {
    expect(one({ 'runs-on': 'ubuntu-latest', steps: [deps] }, '^1.59.1')).toHaveLength(1)
  })

  test('a matrix runs-on is expanded, and one unsupported row is enough to reject', () => {
    const matrix = { include: [{ platform: 'ubuntu-24.04' }, { platform: 'ubuntu-latest' }] }
    const job: Job = { 'runs-on': '${{ matrix.platform }}', strategy: { matrix }, steps: [install] }
    expect(one(job, '^1.50.0').map((v) => v.problem)).toEqual([expect.stringContaining('`ubuntu-latest`')])
  })

  test('an expression or label the check cannot read is rejected, not passed unread', () => {
    expect(one({ 'runs-on': "${{ inputs.runner || 'ubuntu-24.04' }}", steps: [install] })).toHaveLength(1)
    expect(one({ 'runs-on': 'macos-latest', steps: [install] })).toHaveLength(1)
  })

  test('a range with no readable floor is rejected', () => {
    expect(one({ 'runs-on': 'ubuntu-latest', steps: [install] }, 'latest')).toHaveLength(1)
    expect(one({ 'runs-on': 'ubuntu-latest', steps: [install] }, '(not declared)')).toHaveLength(1)
  })

  test('jobs that install no browser are out of scope', () => {
    expect(one({ 'runs-on': 'ubuntu-latest', steps: [{ run: 'bunx playwright test --project=bdd' }] }, '^1.0.0')).toEqual([])
  })
})

describe('`ubuntu-latest` is resolved from the hosted runner the guard runs on', () => {
  const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }
  const os = (id: string, version: string) => () => `NAME="x"\nID=${id}\nVERSION_ID="${version}"\n`

  test('a newer hosted image than the record wins — this is what makes the next LTS visible', () => {
    expect(ubuntuLatest(hosted, os('ubuntu', '28.04'))).toBe('28.04')
  })

  test('an older or equal hosted image (mid-rollout) never lowers the record', () => {
    expect(ubuntuLatest(hosted, os('ubuntu', '24.04'))).toBe('26.04')
    expect(ubuntuLatest(hosted, os('ubuntu', '26.04'))).toBe('26.04')
  })

  test('off a hosted runner the host OS is ignored', () => {
    expect(ubuntuLatest({}, os('ubuntu', '28.04'))).toBe('26.04')
    expect(ubuntuLatest({ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' }, os('ubuntu', '28.04'))).toBe('26.04')
  })

  test('a non-Ubuntu or unreadable os-release falls back to the record', () => {
    expect(ubuntuLatest(hosted, os('debian', '13.0'))).toBe('26.04')
    expect(
      ubuntuLatest(hosted, () => {
        throw new Error('ENOENT')
      }),
    ).toBe('26.04')
  })

  test('range floors', () => {
    expect([rangeFloor('^1.64.1'), rangeFloor('~1.61.0'), rangeFloor('>=1.45.0'), rangeFloor('1.64.1')]).toEqual([
      '1.64.1',
      '1.61.0',
      '1.45.0',
      '1.64.1',
    ])
    expect([rangeFloor('latest'), rangeFloor('*'), rangeFloor('1.64.1-beta.1')]).toEqual([undefined, undefined, undefined])
  })
})

// ── Simulator boot/launch cannot hold an iOS job for hours (#3857) ──────────
//
// Merge-group run 50602498345 spent ~1h43m in `Boot simulator` without running
// an XCUITest. ci-status classifies an iOS job whose failed step is `Boot simulator`
// as infrastructure with no verdict while keeping the run red; early-exit semantics
// stay untouched.

export const SIMULATOR_BOOT_LAUNCH_TIMEOUT_MINUTES = 10

export function bootsOrLaunchesSimulator(step: Step): boolean {
  return /(^|[^\w-])(?:xcrun\s+)?simctl\s+(?:boot|bootstatus|launch)(?:\s|$)/m.test(step.run ?? '')
}

export function simulatorBootLaunchViolations(workflows: Map<string, Workflow>): { checked: string[]; violations: Violation[] } {
  const checked: string[] = []
  const violations: Violation[] = []
  for (const [file, wf] of workflows) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      for (const step of (job.steps ?? []).filter(bootsOrLaunchesSimulator)) {
        const where = `${file}:${id}:${step.name ?? 'unnamed step'}`
        checked.push(where)
        if (step['timeout-minutes'] !== SIMULATOR_BOOT_LAUNCH_TIMEOUT_MINUTES) {
          violations.push({ job: where, problem: `simulator boot/launch must set timeout-minutes: ${SIMULATOR_BOOT_LAUNCH_TIMEOUT_MINUTES}` })
        }
      }
    }
  }
  return { checked, violations }
}

describe('every simulator boot/launch step has its own bounded timeout (#3857)', () => {
  const workflows = loadWorkflows()

  test('finds the real boot and warm-up launch steps (an empty scan would pass vacuously)', () => {
    const { checked } = simulatorBootLaunchViolations(workflows)
    expect(checked).toEqual([
      'ios-e2e.yml:ui:Boot simulator',
      'ios-e2e.yml:ui:Warm the app (install, launch once, terminate)',
    ])
  })

  test('every real boot/launch step has a 10-minute step timeout', () => {
    expect(simulatorBootLaunchViolations(workflows).violations).toEqual([])
  })

  const one = (step: Step, job: Partial<Job> = {}) =>
    simulatorBootLaunchViolations(new Map([['ios.yml', { jobs: { ui: { 'runs-on': 'macos-15', steps: [step], ...job } } }]]))
  const boot: Step = { name: 'Boot simulator', run: 'xcrun simctl boot "$UDID"\nxcrun simctl bootstatus "$UDID" -b' }

  test('a missing or non-10-minute step timeout is rejected; a job timeout is not a substitute', () => {
    expect(one(boot).violations).toHaveLength(1)
    expect(one(boot, { 'timeout-minutes': 10 }).violations).toHaveLength(1)
    expect(one({ ...boot, 'timeout-minutes': 30 }).violations).toHaveLength(1)
    expect(one({ ...boot, 'timeout-minutes': 10 }).violations).toEqual([])
  })

  test('hosted Linux and Mac runner shapes are both scanned', () => {
    expect(one(boot, { 'runs-on': 'ubuntu-24.04' }).violations).toHaveLength(1)
    expect(one(boot, { 'runs-on': ['self-hosted', 'macOS', 'ARM64', 'ios-e2e'] }).violations).toHaveLength(1)
  })

  test('launch through a shell helper counts; unrelated simulator commands do not', () => {
    const launch: Step = { name: 'Warm app', run: 'phase xcrun simctl launch "$UDID" "$BUNDLE_ID"' }
    expect(bootsOrLaunchesSimulator(launch)).toBe(true)
    expect(one({ ...launch, 'timeout-minutes': 10 }).violations).toEqual([])
    expect(bootsOrLaunchesSimulator({ run: 'xcrun simctl install "$UDID" app.app\nxcrun simctl terminate "$UDID" app' })).toBe(false)
    expect(bootsOrLaunchesSimulator({ run: 'xcrun simctl spawn "$UDID" launchctl list' })).toBe(false)
  })
})

// ── A real failure cancels what it has already decided (#3869) ──────────────
//
// Mac runner time is the scarcest CI resource. One watcher job (ci.yml's
// `fail-fast`) runs scripts/ci/fail-fast.py `watch`: on merge_group the first
// real failure cancels the RUN (`POST /actions/runs/{id}/cancel` — GitHub has no
// per-job cancel), and the `if: always()` verdict jobs still report. MERGE
// QUEUE ONLY (#3869 ruling): PR-head runs are never cancelled — the watcher's
// `if:` gates it to merge_group and the helper exits without an API call on any
// other event. This REPLACED #3787's per-job `queue-early-exit:` failed steps —
// cancellation is what makes siblings show cancelled instead of a second red,
// and it stops long single steps (xcodebuild mid-shard) a step-boundary check
// never could. The helper's behaviour is tested against a fake Actions API
// (real endpoints, late needs-gated jobs) in scripts/ci/fail-fast.test.ts;
// ci-status's never-green property in scripts/ci/ci-status-fail-fast.test.ts.
// What the rules below defend:
//   * the watcher exists, starts in parallel (no `needs:`), never on a Mac,
//     runs ONLY on merge_group, survives its own run cancel (`always()` in the
//     `if:`), and holds the `actions: write` the cancel API needs;
//   * no per-job cancel code remains: the run-level cancel is the only one;
//   * ci-status requires every suite, so a cancelled one reads red, never green;
//   * no job keeps a #3787 check step: one mechanism, not two;
//   * e2e keeps starting in parallel with the cheap tier (no new `needs:`);
//   * Mac cleanup runs on cancellation: every teardown step is `always()`;
//   * ci-status's pass bucket is exactly success|skipped — a cancelled required
//     job can never read as passing.

export const WATCH_HELPER = 'scripts/ci/fail-fast.py'
/** The ci.yml job ids of the UI/emulator suites. */
export const EXPENSIVE_JOB_IDS = ['ios-e2e', 'android-e2e', 'desktop-e2e', 'e2e']

const asList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])

/** Teardown steps on a persistent Mac: they must run however the job ends. */
export const MAC_TEARDOWN_STEP = /^(Delete|Remove|Stop|Sweep)\b/

export function macCleanupProblems(where: string, job: Job): string[] {
  const problems: string[] = []
  for (const step of (job.steps ?? []).filter((s) => MAC_TEARDOWN_STEP.test(s.name ?? ''))) {
    const cond = String(step.if ?? '')
    if (!/always\(\)|cancelled\(\)/.test(cond)) {
      problems.push(`${where}: "${step.name}" does not run on cancellation (if: ${cond || 'none'}); a cancelled job would leave the runner dirty`)
    }
  }
  return problems
}

describe('the fail-fast watcher cancels what a real failure has decided (#3869)', () => {
  const workflows = loadWorkflows()
  const ci = workflows.get('ci.yml')!
  const helper = readFileSync(join(import.meta.dir, '..', WATCH_HELPER), 'utf8')

  test('ci.yml has exactly one watcher: parallel, hosted Linux, actions: write, running the helper', () => {
    const watcher = ci.jobs!['fail-fast']
    expect(watcher, 'ci.yml has no fail-fast job').toBeDefined()
    expect(watcher.needs, 'the watcher must start with everything else, not behind a needs chain').toBeUndefined()
    expect(watcher.if, 'merge_group only (#3869 ruling), and always() so it survives the run cancel it issues').toBe("always() && github.event_name == 'merge_group'")
    expect(canRunOnSelfHostedMac(watcher), 'the watcher must never spend a Mac slot').toBe(false)
    expect(watcher.permissions).toEqual({ contents: 'read', actions: 'write' })
    expect(watcher['timeout-minutes']).toBeGreaterThan(0)
    const step = (watcher.steps ?? []).find((s) => (s.run ?? '').includes(`${WATCH_HELPER} watch`))
    expect(step, 'no step runs the helper in watch mode').toBeDefined()
    expect(step!.env, 'the watcher passes no GITHUB_TOKEN, so it could never read or cancel').toHaveProperty('GITHUB_TOKEN')
    // The only job in ci.yml holding actions: write.
    for (const [id, job] of Object.entries(ci.jobs!)) {
      if (id !== 'fail-fast') expect(job.permissions?.actions, `${id} holds actions: write`).not.toBe('write')
    }
  })

  test('the merge-group cancel is run-level: GitHub has no per-job cancel API (F1)', () => {
    expect(helper).toContain('/actions/runs/{run}/cancel')
    expect(helper).toContain('def cancel_run(')
    // No PR-head per-job machinery remains (#3869 ruling: merge queue only).
    expect(helper).not.toContain('def cancel_job(')
    expect(helper).not.toContain('/actions/jobs/')
    expect(helper).not.toContain('EXPENSIVE_BASES')
    expect(helper).not.toContain('NEVER_CANCEL')
  })

  test('the verdict jobs carry if: always() so a run cancel still lets them report red (F1)', () => {
    for (const id of ['ci-status', 'platform-suite-coverage']) {
      expect(String(ci.jobs![id].if ?? ''), `${id} must survive a run cancel`).toContain('always()')
    }
  })

  test('ci-status requires every suite, so a cancelled one reads red, never green', () => {
    const needs = asList(ci.jobs!['ci-status'].needs)
    for (const id of EXPENSIVE_JOB_IDS) expect(needs).toContain(id)
    expect(ci.jobs!['platform-suite-coverage']).toBeDefined()
  })

  test('no job keeps a #3787 check step or the routing adapter: one mechanism, not two', () => {
    for (const [file, wf] of workflows) {
      for (const [id, job] of Object.entries(wf.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          expect((step.name ?? '').startsWith('queue-early-exit:'), `${file}:${id} keeps a failed-step early exit`).toBe(false)
          expect(step.run ?? '', `${file}:${id} calls the removed check/route modes`).not.toMatch(/queue-early-exit\.(py check|ts)/)
        }
        expect(id, `${file} keeps the early_exit_route job`).not.toBe('early_exit_route')
      }
    }
    expect(helper).not.toContain('def check(')
  })

  test('the expensive suites keep starting in parallel with the cheap tier (no new needs)', () => {
    const allowed: Record<string, string[]> = {
      'ios-e2e': ['changes'],
      'android-e2e': ['changes', 'backend-images'],
      e2e: ['changes', 'build', 'backend-images'],
      'desktop-e2e': ['changes', 'build', 'backend-images'],
    }
    for (const [id, needs] of Object.entries(allowed)) {
      expect(asList(ci.jobs![id].needs).sort(), `${id} grew a needs edge that delays it`).toEqual([...needs].sort())
    }
  })

  test('every Mac teardown step runs on cancellation, so a cancelled job leaves the runner clean', () => {
    const problems: string[] = []
    let checked = 0
    for (const [file, wf] of workflows) {
      for (const [id, job] of Object.entries(wf.jobs ?? {})) {
        if (!canRunOnSelfHostedMac(job)) continue
        const teardown = (job.steps ?? []).filter((s) => MAC_TEARDOWN_STEP.test(s.name ?? ''))
        if (teardown.length === 0) continue
        checked += 1
        problems.push(...macCleanupProblems(`${file}:${id}`, job))
      }
    }
    // Non-vacuous: the scan must see the jobs whose cleanup this rule exists for.
    expect(checked).toBeGreaterThanOrEqual(4)
    expect(problems).toEqual([])
  })

  test('a timed-out shard still reports: the ui report step is plain always(), not !cancelled()', () => {
    const ui = workflows.get('ios-e2e.yml')!.jobs!.ui
    const reports = (ui.steps ?? []).filter((s) => (s.run ?? '').includes('ui-tests.py report'))
    expect(reports).toHaveLength(1) // an empty scan would pass vacuously
    const cond = String(reports[0].if ?? '')
    expect(cond).toContain('always()')
    // A job-level timeout cancels the shard; !cancelled() would skip the
    // report on exactly that shard. A cancelled job concludes cancelled
    // regardless of its steps, so reporting adds no second red check.
    expect(cond).not.toContain('!cancelled()')
  })

  test('ci-status passes only success|skipped — a cancelled required job can never read as green', () => {
    const script = (ci.jobs!['ci-status'].steps ?? []).map((s) => s.run ?? '').join('\n')
    expect(script).toContain('success|skipped) ;;')
    expect(script).not.toMatch(/success\|skipped\|cancelled/)
    // The behaviour behind the shape: scripts/ci/ci-status-fail-fast.test.ts runs
    // this script with cancelled results and asserts exit 1.
  })

  test('the cleanup check rejects a teardown step that skips on cancellation', () => {
    const job = (cond?: string): Job => ({
      'runs-on': ['self-hosted', 'macOS', 'ARM64', 'ios-e2e'],
      steps: [{ name: "Delete this shard's simulator", if: cond, run: 'bash scripts/ci/mac-runner-disk-guard.sh delete-sim "$UDID"' }],
    })
    const one = (j: Job) => macCleanupProblems('w', j)
    expect(one(job())).toHaveLength(1)
    expect(one(job('success()'))).toHaveLength(1)
    expect(one(job('always()'))).toEqual([])
    expect(one(job('always() && !cancelled()'))).toEqual([])
    expect(one(job('cancelled()'))).toEqual([])
  })
})


// ── Every simulator a workflow picks is on the pinned iOS runtime ────────────
//
// The two Mac runners carried different iOS runtimes (26.5 and 27.3) and each job
// took "the newest available", so the shards of one gate silently tested different
// OS versions depending on where they landed. The runtime is named once, in
// scripts/ci/ios-runtime.pin; scripts/ci/ios-runtime.sh creates the device on it,
// fails loudly (naming the runner) on a host without it, and asserts the device's
// runtime equals the pin. These rules keep a workflow from going around that:
//   * no workflow creates a simulator or lists runtimes itself;
//   * every job that boots a simulator or addresses one in a `-destination`
//     creates it through ios-runtime.sh and asserts the device against the pin;
//   * every `platform=iOS Simulator` destination names OS=${IOS_RUNTIME_VERSION}
//     from the pin file it sources in the same step (never a literal).
// `generic/platform=iOS Simulator` destinations (the compile check, CodeQL) build
// against the SDK and boot nothing, so they are out of scope.

const RUNTIME_SCRIPT = 'scripts/ci/ios-runtime.sh'
const RUNTIME_PIN = 'scripts/ci/ios-runtime.pin'
const SIM_DESTINATION = /-destination\s+["']?platform=iOS Simulator[^\n]*/g

export function simulatorRuntimePinViolations(workflows: Map<string, Workflow>): { checked: string[]; violations: Violation[] } {
  const checked: string[] = []
  const violations: Violation[] = []
  for (const [file, wf] of workflows) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      const steps = job.steps ?? []
      let selects = false
      for (const step of steps) {
        const run = step.run ?? ''
        const where = `${file}:${id}:${step.name ?? 'unnamed step'}`
        const destinations = run.match(SIM_DESTINATION) ?? []
        const creates = /simctl\s+create\b/.test(run)
        const listsRuntimes = /simctl\s+list\s+runtimes\b/.test(run)
        if (destinations.length || creates || listsRuntimes || bootsOrLaunchesSimulator(step)) {
          selects = true
          checked.push(where)
        }
        if (creates) violations.push({ job: where, problem: `create simulators with ${RUNTIME_SCRIPT} create, never \`simctl create\` (it picks whatever runtime it is given)` })
        if (listsRuntimes) violations.push({ job: where, problem: `runtime selection belongs to ${RUNTIME_SCRIPT}; a workflow must not list runtimes and pick one` })
        if (destinations.length) {
          if (!run.includes(RUNTIME_PIN)) violations.push({ job: where, problem: `a simulator destination must source ${RUNTIME_PIN} in the same step` })
          for (const d of destinations) {
            if (!d.includes('OS=${IOS_RUNTIME_VERSION}')) violations.push({ job: where, problem: `destination does not pin OS=\${IOS_RUNTIME_VERSION}: ${d.trim()}` })
          }
        }
      }
      if (!selects) continue
      const where = `${file}:${id}`
      if (!steps.some((s) => (s.run ?? '').includes(`${RUNTIME_SCRIPT} create`))) {
        violations.push({ job: where, problem: `boots or addresses a simulator but never creates it through ${RUNTIME_SCRIPT} create` })
      }
      if (!steps.some((s) => (s.run ?? '').includes(`${RUNTIME_SCRIPT} assert-device`))) {
        violations.push({ job: where, problem: `boots or addresses a simulator but never runs ${RUNTIME_SCRIPT} assert-device (the runtime it used is neither printed nor compared to the pin)` })
      }
    }
  }
  return { checked, violations }
}

describe('every workflow simulator is on the pinned iOS runtime', () => {
  const workflows = loadWorkflows()

  test('finds the real simulator-selecting steps (an empty scan would pass vacuously)', () => {
    const { checked } = simulatorRuntimePinViolations(workflows)
    expect(checked).toEqual(
      expect.arrayContaining([
        'ci.yml:ios-build-test:Build and test',
        'ios-e2e.yml:build:Build app + UI tests for testing',
        'ios-e2e.yml:ui:Boot simulator',
        'ios-e2e.yml:ui:Run XCUITests (shard ${{ matrix.shard }})',
      ]),
    )
  })

  test('no simulator-selecting step goes around the pin', () => {
    expect(simulatorRuntimePinViolations(workflows).violations).toEqual([])
  })

  test('the pin file names a version and a runtime build, and no workflow hardcodes either', () => {
    const pin = readFileSync(join(import.meta.dir, '..', RUNTIME_PIN), 'utf8')
    const version = /^IOS_RUNTIME_VERSION=(\d+\.\d+)$/m.exec(pin)?.[1]
    const build = /^IOS_RUNTIME_BUILD=([0-9A-Z]+)$/m.exec(pin)?.[1]
    expect(version).toBeDefined()
    expect(build).toBeDefined()
    for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
      const text = readFileSync(join(WORKFLOWS, file), 'utf8')
      expect(text.includes(`OS=${version}`)).toBe(false)
      expect(text.includes(build!)).toBe(false)
    }
  })

  const step = (run: string, name = 'step'): Step => ({ name, run })
  const wf = (...steps: Step[]) => new Map<string, Workflow>([['w.yml', { jobs: { j: { 'runs-on': 'macos-15', steps } } }]])
  const create = step(`UDID=$(bash ${RUNTIME_SCRIPT} create n)\nbash ${RUNTIME_SCRIPT} assert-device "$UDID"`, 'create')
  const good = step(`. ${RUNTIME_PIN}\nxcodebuild test -destination "platform=iOS Simulator,id=$U,OS=\${IOS_RUNTIME_VERSION}"`, 'test')

  test('a job that creates through the script, asserts, and pins OS in its destination is clean', () => {
    expect(simulatorRuntimePinViolations(wf(create, good)).violations).toEqual([])
  })

  test('a raw `simctl create`, or a runtime listing, is rejected', () => {
    expect(simulatorRuntimePinViolations(wf(create, good, step('xcrun simctl create n t r'))).violations).toHaveLength(1)
    expect(simulatorRuntimePinViolations(wf(create, good, step('xcrun simctl list runtimes -j'))).violations).toHaveLength(1)
  })

  test('a destination without OS=, or without sourcing the pin, is rejected', () => {
    const noOs = step(`. ${RUNTIME_PIN}\nxcodebuild test -destination "platform=iOS Simulator,id=$U"`)
    const noSource = step('xcodebuild test -destination "platform=iOS Simulator,id=$U,OS=${IOS_RUNTIME_VERSION}"')
    const literal = step(`. ${RUNTIME_PIN}\nxcodebuild test -destination "platform=iOS Simulator,id=$U,OS=27.3"`)
    expect(simulatorRuntimePinViolations(wf(create, noOs)).violations).toHaveLength(1)
    expect(simulatorRuntimePinViolations(wf(create, noSource)).violations).toHaveLength(1)
    expect(simulatorRuntimePinViolations(wf(create, literal)).violations).toHaveLength(1)
  })

  test('a job that addresses a simulator without creating or asserting through the script is rejected', () => {
    expect(simulatorRuntimePinViolations(wf(good)).violations).toHaveLength(2)
    expect(simulatorRuntimePinViolations(wf(step(`bash ${RUNTIME_SCRIPT} create n`), good)).violations).toHaveLength(1)
  })

  test('generic destinations select nothing and are ignored', () => {
    const generic = step('xcodebuild build-for-testing -destination "generic/platform=iOS Simulator"')
    expect(simulatorRuntimePinViolations(wf(generic)).violations).toEqual([])
  })
})
