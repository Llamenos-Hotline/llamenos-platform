// CI-structure guards that need no `bun install`: Bun's built-in YAML parser
// and node: built-ins only, so ci.yml's `docs-guard` job runs this file on
// every event with nothing but setup-bun.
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
// ── ...and setup-bun installs into a per-runner HOME ─────────────────────────
//
// The same two runners are the same macOS user, so setup-bun's
// `$HOME/.bun/bin/bun` is one file. Its cache restore is a `tar -xf -P` over
// that file — an in-place rewrite of a signed Mach-O that the other runner may
// be exec'ing or running (the native backend is a bun process for a whole
// job). macOS SIGKILLs a process whose executable no longer matches its
// signature: `bun install` died `Killed: 9` (exit 137) 40 ms in, before any
// test, in merge group 40438235535, 25 ms after the other runner's tar wrote
// the file. A setup-bun step with HOME under runner.temp gets its own copy.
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
  if (step.uses?.includes('oven-sh/setup-bun')) return true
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

/** Does this step install bun? */
export function installsBun(step: Step): boolean {
  return step.uses?.includes('oven-sh/setup-bun') === true
}

/** Does this step install bun under a HOME that only this runner can see? */
export function installsBunIntoPerRunnerHome(step: Step): boolean {
  return /^\$\{\{\s*runner\.temp\s*\}\}\/\S+$/.test(String(step.env?.HOME ?? ''))
}

/** Every self-hosted-Mac job whose setup-bun could rewrite a bun the co-tenant is running. */
export function bunHomeViolations(workflows: Map<string, Workflow>): { checked: string[]; violations: Violation[] } {
  const checked: string[] = []
  const violations: Violation[] = []
  for (const [file, wf] of workflows) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      if (!canRunOnSelfHostedMac(job)) continue
      for (const step of (job.steps ?? []).filter(installsBun)) {
        const where = `${file}:${id}:${step.name ?? step.uses}`
        checked.push(where)
        if (!installsBunIntoPerRunnerHome(step)) {
          violations.push({ job: where, problem: 'setup-bun runs without HOME=${{ runner.temp }}/…, so it rewrites the shared ~/.bun/bin/bun' })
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

describe('self-hosted Mac jobs install bun into a per-runner HOME', () => {
  const workflows = loadWorkflows()

  test('finds every setup-bun step that can land on the self-hosted Mac (an empty scan would pass vacuously)', () => {
    const { checked } = bunHomeViolations(workflows)
    expect(checked.map((c) => c.split(':').slice(0, 2).join(':'))).toEqual(
      expect.arrayContaining(['ci.yml:ios-build-test', 'ios-e2e.yml:build', 'ios-e2e.yml:ui']),
    )
  })

  test('each pins HOME under runner.temp on its setup-bun step', () => {
    const { violations } = bunHomeViolations(workflows)
    expect(violations).toEqual([])
  })
})

// The checker above is only evidence if it rejects the shapes it exists for.
// Each fixture is the real defect, in miniature.
describe('the BUN_TMPDIR check rejects the defects it was written for', () => {
  const mac = ['self-hosted', 'macOS', 'ARM64', 'ios-e2e']
  const setupBun: Step = { name: 'Setup Bun', uses: 'oven-sh/setup-bun@x' }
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

describe('the setup-bun HOME check rejects the defect it was written for', () => {
  const mac = ['self-hosted', 'macOS', 'ARM64', 'ios-e2e']
  const shared: Step = { name: 'Setup Bun', uses: 'oven-sh/setup-bun@x', env: { TMPDIR: '${{ runner.temp }}' } }
  const isolated: Step = { ...shared, env: { ...shared.env, HOME: '${{ runner.temp }}/bun-home' } }
  const one = (job: Job) => bunHomeViolations(new Map([['w.yml', { jobs: { j: job } }]])).violations

  test('a setup-bun step on the real HOME — merge group 40438235535\'s shape — is rejected', () => {
    expect(one({ 'runs-on': mac, steps: [shared] })).toHaveLength(1)
  })

  test('a HOME that is not per-runner is rejected', () => {
    const fixed = { ...shared, env: { HOME: '/opt/shared-home' } }
    expect(one({ 'runs-on': mac, steps: [fixed] })).toHaveLength(1)
  })

  test('a per-runner HOME passes, and hosted jobs are out of scope', () => {
    expect(one({ 'runs-on': mac, steps: [isolated] })).toEqual([])
    expect(one({ 'runs-on': 'macos-15', steps: [shared] })).toEqual([])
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
        'ci.yml:backend-bdd-opt-in',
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

  test('hosted early-exit and Mac runner shapes are both scanned', () => {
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

// ── A long merge-queue job stops once a real failure has decided the run (#3787) ──
//
// In a merge-queue run the first real failure of a required job decides the
// outcome: `ci-status` fails whatever the other jobs do next, and the retry is a
// new merge commit that runs everything again. A long job therefore calls
// scripts/ci/queue-early-exit.py (its behaviour is tested in
// scripts/ci/queue-early-exit.test.ts) at its start and between its batches.
//
// "Queue-gated" is `needs.changes.outputs.revalidate == 'true'` (a merge-group or
// manual run). A job that calls a reusable workflow is as long as the longest job
// in it. What each rule below defends:
//   * every such job over 15 minutes calls the helper — a new long queue job that
//     forgets it is a red check here, not a Mac held for 45 minutes;
//   * the step is named `queue-early-exit:<job id>[:<phase>]`, the structured
//     marker `ci-status` reads to tell an early exit from a real failure;
//   * the step can neither be skipped nor swallowed (no `if`, no
//     `continue-on-error`): an early exit is a FAILED step, so the job concludes
//     `failure`, "Re-run failed jobs" re-runs it, and it is never a pass;
//   * the first call comes before any real work, and `actions: read` is granted
//     to the jobs that call it, never to the whole workflow.

export const EARLY_EXIT_MIN_MINUTES = 15
export const EARLY_EXIT_STEP_PREFIX = 'queue-early-exit:'
const EARLY_EXIT_HELPER = 'scripts/ci/queue-early-exit.py'

const asList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])

/**
 * Steps allowed ahead of the first early-exit check: the checkout it needs, the fork-PR guard
 * that must stay first, the port allocation that only sets two env vars, and guards whose
 * condition proves they are dispatch-only and therefore do no merge-queue work.
 */
const MAY_PRECEDE_FIRST_CHECK = /^(Checkout|Refuse to run on a fork PR|Allocate this runner's backend ports)/
// The whole condition must be one conjunction led by dispatch-event equality:
// its false first operand short-circuits every later && for merge_group, while
// any || branch could make the step run there.
const WORKFLOW_DISPATCH_ONLY_RE = /^\s*github\.event_name\s*==\s*'workflow_dispatch'(?:\s*&&\s*(?![\s\S]*\|\|)[\s\S]+)?$/

export interface EarlyExitTarget {
  /** The ci.yml job id: the name every marker step carries. */
  id: string
  /** `file:job` of each job that actually runs the steps. */
  runners: Array<{ where: string; job: Job; workflow: Workflow }>
}

function canExceedEarlyExitThreshold(timeout: Job['timeout-minutes']): boolean {
  // FULL/SMOKE timeouts are expressions; include them so the FULL execution stays guarded.
  return typeof timeout === 'string' || (timeout ?? 0) > EARLY_EXIT_MIN_MINUTES
}

/** Every ci.yml job gated on the merge queue whose longest job exceeds the threshold. */
export function longQueueGatedJobs(workflows: Map<string, Workflow>): EarlyExitTarget[] {
  const ci = workflows.get('ci.yml')
  if (!ci) throw new Error('ci.yml not found')
  const out: EarlyExitTarget[] = []
  for (const [id, job] of Object.entries(ci.jobs ?? {})) {
    if (!/needs\.changes\.outputs\.revalidate\s*==\s*'true'/.test(String(job.if ?? ''))) continue
    if (job.uses) {
      const called = workflows.get(job.uses.replace('./.github/workflows/', ''))
      const long = Object.entries(called?.jobs ?? {}).filter(([, j]) => canExceedEarlyExitThreshold(j['timeout-minutes']))
      if (long.length > 0) {
        out.push({
          id,
          runners: long.map(([jid, j]) => ({ where: `${job.uses!.replace('./.github/workflows/', '')}:${jid}`, job: j, workflow: called! })),
        })
      }
    } else if (canExceedEarlyExitThreshold(job['timeout-minutes'])) {
      out.push({ id, runners: [{ where: `ci.yml:${id}`, job, workflow: ci }] })
    }
  }
  return out
}

/** What is wrong with one runner's early-exit steps; an empty list is a pass. */
export function earlyExitProblems(id: string, where: string, job: Job): string[] {
  const problems: string[] = []
  const steps = job.steps ?? []
  const checks = steps.map((s, i) => ({ s, i })).filter(({ s }) => (s.name ?? '').startsWith(EARLY_EXIT_STEP_PREFIX))
  const first = checks[0]
  if (!first) return [`${where}: calls ${EARLY_EXIT_HELPER} nowhere (no step named ${EARLY_EXIT_STEP_PREFIX}${id})`]
  if (first.s.name !== `${EARLY_EXIT_STEP_PREFIX}${id}`) {
    problems.push(`${where}: the first check is named "${first.s.name}", not "${EARLY_EXIT_STEP_PREFIX}${id}"`)
  }
  if (checks.length < 2) problems.push(`${where}: checks only once; it must also check between batches`)
  for (const { s } of checks) {
    const label = `${where}: "${s.name}"`
    const parts = (s.name ?? '').split(':')
    if (parts[1] !== id || parts.length > 3) problems.push(`${label} is not named ${EARLY_EXIT_STEP_PREFIX}${id}[:<phase>]`)
    if (!(s.run ?? '').includes(`${EARLY_EXIT_HELPER} check --watch `)) problems.push(`${label} does not run ${EARLY_EXIT_HELPER} check --watch …`)
    if (!s.env || !('GITHUB_TOKEN' in s.env)) problems.push(`${label} passes no GITHUB_TOKEN, so it could never read the job list`)
    if (s.if !== undefined) problems.push(`${label} has an \`if\`: an early exit that can be skipped is not one`)
    if (s['continue-on-error'] !== undefined) problems.push(`${label} sets continue-on-error: an early exit must FAIL the job, never be swallowed`)
  }
  if (job['continue-on-error'] !== undefined) problems.push(`${where}: the job sets continue-on-error, which would turn an early exit into a pass`)
  const before = steps.slice(0, first.i).filter((s) =>
    !MAY_PRECEDE_FIRST_CHECK.test(s.name ?? '') && !WORKFLOW_DISPATCH_ONLY_RE.test(String(s.if ?? '')))
  if (before.length > 0) {
    problems.push(`${where}: real work runs before the first check: ${before.map((s) => s.name ?? s.uses).join(', ')}`)
  }
  if (job.permissions?.actions !== 'read') problems.push(`${where}: the job does not grant \`actions: read\`, so the check could not read the run`)
  return problems
}

/**
 * A step that reports on a test log runs under `always()`, so a shard that stopped at an
 * early-exit check would still run it and add a second red step that buries the cause. It must
 * therefore skip on EVERY check of its job, not only the first: each check needs an `id` and the
 * report's `if` must test `steps.<id>.outcome`. An empty list is a pass.
 */
export const REPORT_STEP_MARKER = 'ui-tests.py report'
export function earlyExitReportGateProblems(where: string, job: Job): string[] {
  const steps = job.steps ?? []
  const checks = steps.filter((s) => (s.name ?? '').startsWith(EARLY_EXIT_STEP_PREFIX))
  const problems: string[] = []
  for (const report of steps.filter((s) => (s.run ?? '').includes(REPORT_STEP_MARKER))) {
    const cond = String(report.if ?? '')
    for (const check of checks) {
      if (!check.id) {
        problems.push(`${where}: "${check.name}" has no \`id\`, so "${report.name}" cannot skip when it stops the shard`)
      } else if (!cond.includes(`steps.${check.id}.outcome`)) {
        problems.push(`${where}: "${report.name}" does not skip when "${check.name}" (steps.${check.id}) stops the shard`)
      }
    }
  }
  return problems
}

describe('every long merge-queue job stops early once a real failure has decided the run (#3787)', () => {
  const workflows = loadWorkflows()
  const targets = longQueueGatedJobs(workflows)

  test('finds exactly the long queue-gated jobs (an empty scan would pass vacuously)', () => {
    expect(targets.map((t) => t.id).sort()).toEqual([
      'android-build-test',
      'android-e2e',
      'backend-bdd',
      'backend-bdd-opt-in',
      'backend-images',
      'desktop-e2e',
      'e2e',
      'ios-build-test',
      'ios-e2e',
    ])
    // A reusable workflow's long jobs are the ones that run, not the caller.
    expect(targets.find((t) => t.id === 'ios-e2e')!.runners.map((r) => r.where).sort()).toEqual(['ios-e2e.yml:build', 'ios-e2e.yml:ui'])
  })

  test('each calls the helper first, between batches, as a step that cannot be skipped or swallowed', () => {
    const problems = targets.flatMap((t) => t.runners.flatMap((r) => earlyExitProblems(t.id, r.where, r.job)))
    expect(problems).toEqual([])
  })

  test('a report step skips on every early-exit check of its job, so no stopped shard reports', () => {
    const ui = workflows.get('ios-e2e.yml')!.jobs!.ui
    const reports = (ui.steps ?? []).filter((s) => (s.run ?? '').includes(REPORT_STEP_MARKER))
    expect(reports).toHaveLength(1) // an empty scan would pass vacuously
    expect(earlyExitReportGateProblems('ios-e2e.yml:ui', ui)).toEqual([])
  })

  test('a report that omits any early-exit check, or a check with no id, is reported', () => {
    const check = (name: string, id?: string): Step => ({ id, name, run: `python3 ${EARLY_EXIT_HELPER} check --watch any`, env: { GITHUB_TOKEN: 'x' } })
    const report = (cond: string): Step => ({ name: 'Report', if: cond, run: `python3 apps/ios/scripts/${REPORT_STEP_MARKER} log` })
    const all = "always() && steps.a.outcome != 'failure' && steps.b.outcome != 'failure'"
    const job = (r: Step, bId?: string): Job => ({ steps: [check('queue-early-exit:x', 'a'), check('queue-early-exit:x:mid', bId), r] })
    expect(earlyExitReportGateProblems('w', job(report(all), 'b'))).toEqual([])
    expect(earlyExitReportGateProblems('w', job(report("always() && steps.a.outcome != 'failure'"), 'b'))).toEqual([expect.stringContaining('steps.b')])
    expect(earlyExitReportGateProblems('w', job(report('always()'), 'b'))).toHaveLength(2)
    expect(earlyExitReportGateProblems('w', job(report(all), undefined))).toEqual([expect.stringContaining('no `id`')])
  })

  test('actions: read is granted to the jobs that call it, never to a whole workflow', () => {
    for (const [file, wf] of workflows) {
      expect(`${file}: ${JSON.stringify(wf.permissions ?? {})}`).not.toMatch(/"actions"/)
    }
    const ci = workflows.get('ci.yml')!
    expect(ci.jobs!['ios-e2e'].permissions?.actions).toBe('read')
  })

  test('ci-status requires every one of them, so an early exit can never be missed', () => {
    const needs = asList(workflows.get('ci.yml')!.jobs!['ci-status'].needs)
    for (const t of targets) expect(needs).toContain(t.id)
  })

  test('ci-status reads the same marker the helper documents', () => {
    const helper = readFileSync(join(import.meta.dir, '..', EARLY_EXIT_HELPER), 'utf8')
    expect(helper).toContain(`EARLY_EXIT_STEP_PREFIX = "${EARLY_EXIT_STEP_PREFIX}"`)
    const script = (workflows.get('ci.yml')!.jobs!['ci-status'].steps ?? []).map((s) => s.run ?? '').join('\n')
    expect(script).toContain(`startswith("${EARLY_EXIT_STEP_PREFIX}")`)
  })

  test('a long queue-gated job that forgot the helper is reported', () => {
    const forgetful: Job = { steps: [{ name: 'Checkout' }, { name: 'Run tests' }], permissions: { contents: 'read' } }
    expect(earlyExitProblems('e2e', 'ci.yml:e2e', forgetful)).toEqual([expect.stringContaining('nowhere')])
  })

  test('a workflow_dispatch-only ref guard is not merge-queue work, while other conditional work is', () => {
    const good: Step = { name: 'queue-early-exit:ios-e2e', run: `python3 ${EARLY_EXIT_HELPER} check --watch any`, env: { GITHUB_TOKEN: 'x' } }
    const mid: Step = { ...good, name: 'queue-early-exit:ios-e2e:mid' }
    const job = (condition?: string): Job => ({
      steps: [
        { name: 'Checkout' },
        { name: 'Refuse a manual run of this workflow from any ref but main', if: condition, run: 'exit 1' },
        good,
        mid,
      ],
      permissions: { actions: 'read' },
    })
    for (const condition of [
      "github.event_name == 'workflow_dispatch'",
      "github.event_name == 'workflow_dispatch' && contains(github.workflow_ref, '/.github/workflows/ios-e2e.yml@') && github.ref != 'refs/heads/main'",
    ]) {
      expect(earlyExitProblems('ios-e2e', 'ios-e2e.yml:build', job(condition))).toEqual([])
    }
    for (const condition of [
      undefined,
      "github.event_name == 'workflow_dispatch' || github.ref != 'refs/heads/main'",
      "github.event_name == 'workflow_dispatch' && X || github.ref != 'refs/heads/main'",
      "github.event_name != 'workflow_dispatch' && github.ref != 'refs/heads/main'",
    ]) {
      expect(earlyExitProblems('ios-e2e', 'ios-e2e.yml:build', job(condition))).toEqual([expect.stringContaining('real work runs before')])
    }
  })

  test('a check that is conditional, swallowed or late is reported', () => {
    const good: Step = { name: 'queue-early-exit:e2e', run: `python3 ${EARLY_EXIT_HELPER} check --watch any`, env: { GITHUB_TOKEN: 'x' } }
    const mid: Step = { ...good, name: 'queue-early-exit:e2e:mid' }
    const base: Job = { steps: [{ name: 'Checkout' }, good, mid], permissions: { actions: 'read' } }
    expect(earlyExitProblems('e2e', 'w', base)).toEqual([])
    expect(earlyExitProblems('e2e', 'w', { ...base, steps: [{ name: 'Checkout' }, { ...good, if: "github.event_name == 'merge_group'" }, mid] })).toEqual([expect.stringContaining('`if`')])
    expect(earlyExitProblems('e2e', 'w', { ...base, steps: [{ name: 'Checkout' }, { ...good, 'continue-on-error': true }, mid] })).toEqual([expect.stringContaining('continue-on-error')])
    expect(earlyExitProblems('e2e', 'w', { ...base, 'continue-on-error': true })).toEqual([expect.stringContaining('continue-on-error')])
    expect(earlyExitProblems('e2e', 'w', { ...base, steps: [{ name: 'Checkout' }, { name: 'Install dependencies' }, good, mid] })).toEqual([expect.stringContaining('real work runs before')])
    expect(earlyExitProblems('e2e', 'w', { ...base, permissions: { contents: 'read' } })).toEqual([expect.stringContaining('actions: read')])
    expect(earlyExitProblems('e2e', 'w', { ...base, steps: [{ name: 'Checkout' }, good] })).toEqual([expect.stringContaining('only once')])
  })
})
