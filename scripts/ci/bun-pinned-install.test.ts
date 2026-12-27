// @suite: repo
/**
 * CI installs Bun one way: the pinned, checksum-verified GitHub release asset (#4111).
 *
 * `oven-sh/setup-bun` downloads from bun.sh. When bun.sh returned 502 and then timed
 * out (2026-12-27, from ~18:20Z), every job without a warm tool cache failed at setup —
 * fleet/verify on #4109 retried for 14 minutes and died `Unexpected HTTP response: 502`
 * — so no PR could go green. .github/actions/setup-bun/install.sh now holds the version,
 * the source (github.com/oven-sh/bun/releases) and the SHA-256 of each archive, and
 * hashes the archive before unpacking it. This rail holds that in place:
 *
 *   * no workflow, composite action or tracked Dockerfile installs Bun any other way:
 *     no `oven-sh/setup-bun` (or any other setup-bun action), no bun.sh installer or
 *     download URL, no package-manager or mise install of Bun, no direct release
 *     download outside install.sh;
 *   * every job that installs Bun does it with the pinned action, after a checkout
 *     that carries it — and the base-checkout judges take it from their own commit,
 *     by the one sparse-checkout shape this file accepts;
 *   * install.sh pins a well-formed SHA-256 for every OS/arch the workflows run on,
 *     and a tampered archive fails the install, naming both digests, before unpacking;
 *   * ci.yml's `changes` job (every event) makes bun.sh unreachable before it installs,
 *     so CI itself proves the outage cannot fail setup again.
 *
 * Reads the repo and runs install.sh's functions locally; no network.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { cleanupTmpDirs, tmpDir } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const ROOT = join(import.meta.dir, '..', '..')
const INSTALLER = '.github/actions/setup-bun/install.sh'
const ACTION = '.github/actions/setup-bun/action.yml'
const LOCAL_ACTION = './.github/actions/setup-bun'
/** The base-checkout judges' form: the same action, fetched from the workflow's own commit. */
const OWN_COMMIT_ACTION = './.setup-bun/.github/actions/setup-bun'
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

interface Step {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
  env?: Record<string, unknown>
}
interface Job {
  'runs-on'?: unknown
  strategy?: { matrix?: Record<string, unknown> }
  steps?: Step[]
}
interface Doc {
  jobs?: Record<string, Job>
  runs?: { steps?: Step[] }
}

function files(dir: string, test: RegExp): string[] {
  const out: string[] = []
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const p = `${rel}/${e.name}`
      if (e.isDirectory()) walk(p)
      else if (test.test(e.name)) out.push(p)
    }
  }
  walk(dir)
  return out.sort()
}

const workflowFiles = (): string[] => files('.github/workflows', /\.ya?ml$/)
const actionFiles = (): string[] => files('.github/actions', /\.ya?ml$/)
const parse = (file: string): Doc => Bun.YAML.parse(read(file)) as Doc

function trackedDockerfiles(): string[] {
  const r = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
  expect(r.status, 'git ls-files must succeed').toBe(0)
  return r.stdout.split('\n').filter((f) => /(^|\/)Dockerfile(\.[^/]+)?$/.test(f)).sort()
}

/** Non-comment lines of a shell script, a Dockerfile or a step's `run:`. */
const codeLines = (text: string): string[] => text.split('\n').filter((l) => !/^\s*#/.test(l))

/**
 * Ways to install Bun that do not go through install.sh. Each is a shape that has
 * existed in this repo or is one edit away from it; a match anywhere in a workflow
 * `run:`, an action or a tracked Dockerfile (comments excluded) fails the rail.
 */
const FORBIDDEN: { why: string; re: RegExp }[] = [
  { why: 'bun.sh installer or download URL', re: /\bbun\.sh\/(install|download)\b/ },
  { why: 'a Bun release download outside install.sh', re: /github\.com\/oven-sh\/bun\/releases\/download/ },
  { why: 'a package-manager install of Bun', re: /\b(npm|pnpm|yarn|bun)\s+(i|install|add)\s+(-g\s+|--global\s+)?bun(@\S*)?(\s|$)/ },
  { why: 'a Homebrew install of Bun', re: /\bbrew\s+install\s+(\S+\/)?bun\b/ },
  { why: 'a mise install of Bun', re: /\bmise\s+(install|use)\s+(-g\s+)?bun\b/ },
  { why: 'a scoop/choco/winget install of Bun', re: /\b(scoop|choco|winget)\s+install\s+\S*bun\b/ },
]

export function forbiddenInstalls(where: string, text: string): string[] {
  const out: string[] = []
  for (const line of codeLines(text)) {
    for (const f of FORBIDDEN) if (f.re.test(line)) out.push(`${where}: ${f.why}: ${line.trim()}`)
  }
  return out
}

/** A `uses:` that installs Bun and is not the pinned action. */
export function foreignBunSetup(uses: string | undefined): boolean {
  if (!uses) return false
  if (uses === LOCAL_ACTION || uses === OWN_COMMIT_ACTION) return false
  return /setup-bun/i.test(uses)
}

const usesPinned = (s: Step): boolean => s.uses === LOCAL_ACTION || s.uses === OWN_COMMIT_ACTION
const isCheckout = (s: Step): boolean => s.uses?.startsWith('actions/checkout@') === true

/** Every (file, job, steps) in the workflows. */
function allJobs(): { file: string; id: string; job: Job }[] {
  return workflowFiles().flatMap((file) => Object.entries(parse(file).jobs ?? {}).map(([id, job]) => ({ file, id, job })))
}

/** Run one of install.sh's functions (the script only runs `main` when executed). */
function installer(call: string): { status: number | null; out: string } {
  const r = spawnSync('bash', ['-c', `source "$1"; ${call}`, 'bash', join(ROOT, INSTALLER)], { encoding: 'utf8' })
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
}

/** The pinned digests, as install.sh carries them (SHASUMS256.txt's line format). */
function pinnedDigests(): Map<string, string> {
  const block = /^PINNED_SHA256='\n([\s\S]*?)\n'$/m.exec(read(INSTALLER))
  expect(block, 'install.sh must carry a PINNED_SHA256 block').not.toBeNull()
  const map = new Map<string, string>()
  for (const line of (block as RegExpExecArray)[1].split('\n').filter(Boolean)) {
    const m = /^([0-9a-f]{64}) {2}(bun-[a-z0-9-]+\.zip)$/.exec(line)
    expect(m, `malformed pin line in install.sh: "${line}"`).not.toBeNull()
    const [, digest, asset] = m as RegExpExecArray
    expect(map.has(asset), `${asset} pinned twice`).toBe(false)
    map.set(asset, digest)
  }
  return map
}

/** Every runner label set a job can be scheduled with, `${{ matrix.X }}` expanded. */
function runnerLabels(job: Job): unknown[] {
  const runsOn = job['runs-on']
  const m = typeof runsOn === 'string' ? /^\$\{\{\s*matrix\.(\w+)\s*\}\}$/.exec(runsOn) : null
  if (!m) return [runsOn]
  const matrix = job.strategy?.matrix ?? {}
  const key = m[1]
  const values = [
    ...(Array.isArray(matrix[key]) ? (matrix[key] as unknown[]) : []),
    ...((matrix.include as Record<string, unknown>[] | undefined) ?? []).map((i) => i[key]).filter((v) => v !== undefined),
  ]
  expect(values.length, `runs-on: matrix.${key} has no values to expand`).toBeGreaterThan(0)
  return values
}

/**
 * `uname -s` / `uname -m` pairs a runner label set can mean. A label set this does
 * not recognise fails the rail: a new runner kind must be mapped (and pinned), not
 * waved through.
 */
export function platformsFor(labels: unknown): [string, string][] {
  const text = JSON.stringify(labels)
  if (/windows/i.test(text)) return [['MINGW64_NT-10.0-20348', 'x86_64']]
  if (/macos/i.test(text)) {
    if (/macos-13\b|\bX64\b/.test(text)) return [['Darwin', 'x86_64']]
    if (/ARM64|macos-latest|macos-1[4-9]\b|macos-2\d\b/.test(text)) return [['Darwin', 'arm64']]
  }
  if (/ubuntu|linux/i.test(text)) return /arm/i.test(text) ? [['Linux', 'aarch64']] : [['Linux', 'x86_64']]
  // A self-hosted box whose labels name no OS (fleet-review): either Linux arch.
  if (/self-hosted/.test(text) && !/macos|windows/i.test(text)) return [['Linux', 'x86_64'], ['Linux', 'aarch64']]
  throw new Error(`no platform mapping for runs-on ${text}; add it here and pin its archive in install.sh`)
}

describe('CI installs Bun only from the pinned, checksum-verified release asset (#4111)', () => {
  it('no workflow or action step uses oven-sh/setup-bun or any other setup-bun action', () => {
    const wrong: string[] = []
    let pinned = 0
    for (const file of [...workflowFiles(), ...actionFiles()]) {
      const doc = parse(file)
      const steps = [...Object.values(doc.jobs ?? {}).flatMap((j) => j.steps ?? []), ...(doc.runs?.steps ?? [])]
      for (const s of steps) {
        if (foreignBunSetup(s.uses)) wrong.push(`${file}: step "${s.name ?? ''}" uses ${s.uses}`)
        if (usesPinned(s)) pinned++
      }
    }
    expect(pinned, 'no step uses the pinned action — the rail would pass vacuously').toBeGreaterThan(50)
    expect(wrong, 'install Bun with uses: ./.github/actions/setup-bun').toEqual([])
  })

  it('no workflow run:, action or tracked Dockerfile installs Bun another way', () => {
    const wrong: string[] = []
    for (const file of [...workflowFiles(), ...actionFiles()]) {
      const doc = parse(file)
      const steps = [...Object.values(doc.jobs ?? {}).flatMap((j) => j.steps ?? []), ...(doc.runs?.steps ?? [])]
      steps.forEach((s, i) => wrong.push(...forbiddenInstalls(`${file} step ${i} "${s.name ?? ''}"`, s.run ?? '')))
    }
    // Shell scripts the workflows and actions run beside their YAML.
    for (const file of [...files('.github/actions', /\.sh$/), ...files('.github/scripts', /\.sh$/), ...files('scripts/ci', /\.sh$/)]) {
      if (file === INSTALLER) continue // the one place the release URL lives
      // Fetches only the release's signed SHASUMS256.txt.asc, to print digests for a
      // bump; it installs nothing and CI never runs it.
      if (file === 'scripts/ci/bun-release-digests.sh') continue
      wrong.push(...forbiddenInstalls(file, read(file)))
    }
    const dockerfiles = trackedDockerfiles()
    expect(dockerfiles.length, 'no tracked Dockerfiles found').toBeGreaterThan(3)
    for (const file of dockerfiles) wrong.push(...forbiddenInstalls(file, read(file)))
    expect(wrong, 'Bun installs that bypass .github/actions/setup-bun/install.sh').toEqual([])
  })

  it('every job installs Bun after a checkout that carries the action', () => {
    const wrong: string[] = []
    let jobs = 0
    for (const { file, id, job } of allJobs()) {
      const steps = job.steps ?? []
      steps.forEach((s, i) => {
        if (!usesPinned(s)) return
        jobs++
        const before = steps.slice(0, i)
        if (s.uses === LOCAL_ACTION) {
          // The workspace root must be a checkout: a local action resolves from it.
          if (!before.some((b) => isCheckout(b) && b.with?.path === undefined))
            wrong.push(`${file}:${id}: "${s.name ?? ''}" runs before any checkout of the workspace root`)
          return
        }
        // The own-commit form: immediately after a sparse checkout of the workflow's
        // own commit (github.sha) of exactly the action directory into .setup-bun.
        const fetch = before.at(-1)
        const w = fetch?.with ?? {}
        const ok =
          fetch !== undefined &&
          isCheckout(fetch) &&
          w.ref === '${{ github.sha }}' &&
          w.path === '.setup-bun' &&
          w['sparse-checkout'] === '.github/actions/setup-bun' &&
          w['sparse-checkout-cone-mode'] === false &&
          w['persist-credentials'] === false
        if (!ok) wrong.push(`${file}:${id}: "${s.name ?? ''}" uses ${OWN_COMMIT_ACTION} without the sparse own-commit checkout right before it`)
      })
    }
    expect(jobs, 'no job installs Bun — the rail would pass vacuously').toBeGreaterThan(50)
    expect(wrong).toEqual([])
  })

  it('the base-checkout judges take the installer from their own commit, not from the base', () => {
    for (const file of ['.github/workflows/fleet-verify.yml', '.github/workflows/release-notes-scope.yml']) {
      const steps = Object.values(parse(file).jobs ?? {}).flatMap((j) => j.steps ?? [])
      expect(steps.some((s) => s.uses === OWN_COMMIT_ACTION), `${file} must install Bun from its own commit`).toBe(true)
      expect(steps.some((s) => s.uses === LOCAL_ACTION), `${file}'s workspace is the BASE, which may predate the action`).toBe(false)
    }
  })

  it('the action has no inputs and touches no cache; the installer never writes under HOME', () => {
    const action = Bun.YAML.parse(read(ACTION)) as { inputs?: unknown; runs?: { using?: string; steps?: Step[] } }
    expect(action.inputs, 'the version is install.sh\'s; a caller must not be able to ask for another').toBeUndefined()
    expect(action.runs?.using).toBe('composite')
    const steps = action.runs?.steps ?? []
    expect(steps.filter((s) => s.uses !== undefined), 'the action runs install.sh and nothing else').toEqual([])
    expect(steps.map((s) => s.run ?? '').join('\n')).toContain('"$RUNNER_TEMP/setup-bun"')
    // Two self-hosted runners share one macOS user: a bun under $HOME is one file
    // both rewrite (merge group 40438235535, `Killed: 9`).
    expect(codeLines(read(INSTALLER)).filter((l) => /\$\{?HOME\b|~\//.test(l))).toEqual([])
  })

  it('install.sh downloads only from the GitHub release over https, never bun.sh', () => {
    const code = codeLines(read(INSTALLER)).join('\n')
    expect(code).toContain('RELEASE_URL="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"')
    expect(code).not.toMatch(/bun\.sh/)
    expect(code).toContain("--proto '=https' --proto-redir '=https'")
  })

  it('install.sh pins a SHA-256 for every OS/arch the workflows install Bun on', () => {
    const pins = pinnedDigests()
    const missing: string[] = []
    const seen = new Set<string>()
    for (const { file, id, job } of allJobs()) {
      if (!(job.steps ?? []).some(usesPinned)) continue
      for (const labels of runnerLabels(job)) {
        for (const [os, arch] of platformsFor(labels)) {
          const r = installer(`asset_for '${os}' '${arch}'`)
          expect(r.status, `${file}:${id}: asset_for ${os} ${arch} failed: ${r.out}`).toBe(0)
          const asset = r.out.trim()
          seen.add(asset)
          if (!pins.has(asset)) missing.push(`${file}:${id} (${JSON.stringify(labels)}): ${asset}`)
        }
      }
    }
    // Hosted Linux, the Macs (self-hosted and hosted) and the Windows legs.
    expect([...seen].sort()).toEqual(expect.arrayContaining(['bun-darwin-aarch64.zip', 'bun-linux-x64.zip', 'bun-windows-x64.zip']))
    expect(missing, 'runners whose archive install.sh does not pin').toEqual([])
    // Nothing pinned that no runner could use, beyond the two self-hosted fallbacks.
    const unused = [...pins.keys()].filter((a) => !seen.has(a) && a !== 'bun-darwin-x64.zip')
    expect(unused, 'pinned archives no runner maps to — drop them or map the runner').toEqual([])
  })

  it('asset_for refuses a platform it has no pin for, rather than guessing', () => {
    const r = installer("asset_for FreeBSD amd64")
    expect(r.status).not.toBe(0)
    expect(r.out).toContain("no pinned Bun for OS 'FreeBSD'")
    const s = installer('asset_for Linux riscv64')
    expect(s.status).not.toBe(0)
    expect(s.out).toContain("no pinned Bun for architecture 'riscv64'")
  })

  it('a tampered archive fails verification, naming the expected and the actual digest', () => {
    const dir = tmpDir('bun-pinned-install-')
    const zip = join(dir, 'bun-linux-x64.zip')
    writeFileSync(zip, 'not the release archive\n')
    const actual = new Bun.CryptoHasher('sha256').update(readFileSync(zip)).digest('hex')
    const expected = pinnedDigests().get('bun-linux-x64.zip') as string
    const r = installer(`verify_archive '${zip}' bun-linux-x64.zip`)
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('::error title=setup-bun::SHA-256 mismatch for bun-linux-x64.zip')
    expect(r.out).toContain(`expected ${expected}`)
    expect(r.out).toContain(`got ${actual}`)
  })

  it('an archive with no pin is refused before anything is hashed', () => {
    const r = installer("verify_archive /dev/null bun-linux-x64-baseline.zip")
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('no pinned SHA-256 for bun-linux-x64-baseline.zip')
  })

  it('install.sh verifies before it unpacks', () => {
    const main = /^main\(\) \{\n([\s\S]*?)\n\}$/m.exec(read(INSTALLER))
    expect(main, 'install.sh must define main()').not.toBeNull()
    const body = (main as RegExpExecArray)[1]
    const verify = body.indexOf('verify_archive "$work/$asset" "$asset"')
    const unpack = body.indexOf('unpack "$work/$asset"')
    expect(verify).toBeGreaterThan(-1)
    expect(unpack).toBeGreaterThan(verify)
  })

  it('Dockerfile.ci-base installs Bun with install.sh', () => {
    const text = read('deploy/docker/Dockerfile.ci-base')
    expect(text).toContain('COPY .github/actions/setup-bun/install.sh /tmp/install-bun.sh')
    expect(text).toMatch(/^RUN bash \/tmp\/install-bun\.sh \/usr\/local\b/m)
  })

  it("ci.yml's changes job makes bun.sh unreachable before it installs Bun, then checks the install", () => {
    const steps = parse('.github/workflows/ci.yml').jobs?.changes?.steps ?? []
    const block = steps.findIndex((s) => /0\.0\.0\.0 bun\.sh/.test(s.run ?? '') && /\/etc\/hosts/.test(s.run ?? ''))
    const setup = steps.findIndex(usesPinned)
    const check = steps.findIndex((s) => /bun --version/.test(s.run ?? ''))
    expect(block, 'the bun.sh block step is missing').toBeGreaterThan(-1)
    expect(setup, 'the block must come before the install').toBeGreaterThan(block)
    expect(check, 'the version check must follow the install').toBeGreaterThan(setup)
  })
})

// The rail is only evidence if it rejects the shapes it exists for.
describe('the rail rejects the install methods it was written for', () => {
  it('oven-sh/setup-bun and look-alikes are foreign; the pinned action is not', () => {
    expect(foreignBunSetup('oven-sh/setup-bun@735343b667d3e6f658f44d0eca948eb6282f2b76')).toBe(true)
    expect(foreignBunSetup('someone/setup-bun@v1')).toBe(true)
    expect(foreignBunSetup('./.github/actions/setup-bun-unpinned')).toBe(true)
    expect(foreignBunSetup(LOCAL_ACTION)).toBe(false)
    expect(foreignBunSetup(OWN_COMMIT_ACTION)).toBe(false)
    expect(foreignBunSetup('actions/checkout@abc')).toBe(false)
  })

  it('the old Dockerfile.ci-base line and other installs are caught; prose is not', () => {
    const caught = (t: string): number => forbiddenInstalls('x', t).length
    expect(caught('RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s "bun-v1.5.0"')).toBe(1)
    expect(caught('curl -fsSLO https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip')).toBe(1)
    expect(caught('npm install -g bun@1.5.0')).toBe(1)
    expect(caught('brew install oven-sh/bun/bun')).toBe(1)
    expect(caught('mise install bun@1.5.0')).toBe(1)
    expect(caught('# curl https://bun.sh/install was the old way')).toBe(0)
    expect(caught('bun install --frozen-lockfile')).toBe(0)
    expect(caught("echo '0.0.0.0 bun.sh' | sudo tee -a /etc/hosts")).toBe(0)
  })

  it('runner labels map to platforms, and an unknown one is refused', () => {
    expect(platformsFor(['self-hosted', 'macOS', 'ARM64', 'ios-e2e'])).toEqual([['Darwin', 'arm64']])
    expect(platformsFor('macos-latest')).toEqual([['Darwin', 'arm64']])
    expect(platformsFor('windows-latest')).toEqual([['MINGW64_NT-10.0-20348', 'x86_64']])
    expect(platformsFor('ubuntu-24.04')).toEqual([['Linux', 'x86_64']])
    expect(platformsFor(['self-hosted', 'linux', 'x64'])).toEqual([['Linux', 'x86_64']])
    expect(() => platformsFor('some-new-image')).toThrow('no platform mapping')
  })
})
