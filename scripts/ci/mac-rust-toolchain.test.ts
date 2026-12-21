// @suite: repo
// Break-it suite for #3115: two iOS jobs on the Mac shared ONE asdf-managed rustup
// home, so a second `rustup target add` lost a rename race and failed "Install Rust
// stable" on a PR with nothing wrong in it.
//
// The race itself needs two real toolchain installs, so it was reproduced by hand
// against a scratch home (job1 `could not rename 'downloaded' file ... rolling back
// changes`, job2 ok). What CI can pin, and what this file pins, is the two things
// that make the isolation hold or not:
//   - `setup` gives each runner its own, different homes under one root and writes
//     nothing outside it, and refuses to run without a runner name;
//   - `verify` goes RED when the isolation did not hold (the asdf home, a shim
//     rustc, a missing target) - the control that proves the gate can still fail;
//   - no Mac job installs Rust through the shared path any more.
import { describe, expect, test, afterAll } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const ROOT = resolve(import.meta.dir, '../..')
const SCRIPT = join(ROOT, 'scripts/ci/mac-rust-toolchain.sh')

/** The pins committed beside the script, parsed independently of the script's own awk. */
function realPins() {
  let version = ''
  const digests: Record<string, string> = {}
  for (const line of readFileSync(join(ROOT, 'scripts/ci/mac-rustup-init.pins'), 'utf8').split('\n')) {
    const [key, value] = line.trim().split(/\s+/)
    if (!key || key.startsWith('#') || !value) continue
    if (key === 'version') version = value
    else digests[key] = value
  }
  return { version, digests }
}

function sandbox() {
  const dir = tmpDir('mac-rust-')
  return { dir, root: join(dir, 'ci-rust'), env: join(dir, 'github_env'), path: join(dir, 'github_path') }
}

/** A stand-in rustup/rustc pair. `home` is what `rustup show home` reports. */
function fakeToolchain(bin: string, home: string, installed: string[]) {
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'rustup'),
    `#!/bin/sh
case "$1 $2" in
  "--version "*) echo "rustup 0.0.0 (fake)" ;;
  "show home") echo "${home}" ;;
  "target list") printf '%s\\n' ${installed.map((t) => `"${t}"`).join(' ')} ;;
esac
`,
  )
  writeFileSync(join(bin, 'rustc'), '#!/bin/sh\necho "rustc 0.0.0 (fake)"\n')
  writeFileSync(join(bin, 'cargo'), '#!/bin/sh\necho "cargo 0.0.0 (fake)"\n')
  chmodSync(join(bin, 'rustup'), 0o755)
  chmodSync(join(bin, 'rustc'), 0o755)
  chmodSync(join(bin, 'cargo'), 0o755)
}

function run(args: string[], env: Record<string, string>) {
  return spawnSync('bash', [SCRIPT, ...args], {
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent-home', ...env },
    encoding: 'utf8',
  })
}

describe('setup', () => {
  test('each runner gets its own homes, exported and put on PATH, with nothing written elsewhere', () => {
    const sb = sandbox()
    const out: Record<string, { env: string; path: string }> = {}
    for (const name of ['ios-runner-1', 'ios-runner-2']) {
      // A warm host: rustup already bootstrapped, so no network is needed.
      const home = join(sb.root, name)
      fakeToolchain(join(home, 'cargo', 'bin'), join(home, 'rustup'), [])
      const env = join(sb.dir, `${name}.env`)
      const path = join(sb.dir, `${name}.path`)
      writeFileSync(env, '')
      writeFileSync(path, '')
      const r = run(['setup'], { RUNNER_NAME: name, MAC_RUST_ROOT: sb.root, GITHUB_ENV: env, GITHUB_PATH: path })
      expect(r.status, r.stderr).toBe(0)
      out[name] = { env: readFileSync(env, 'utf8'), path: readFileSync(path, 'utf8') }
    }
    const a = out['ios-runner-1']
    const b = out['ios-runner-2']
    expect(a.env).toContain(`RUSTUP_HOME=${sb.root}/ios-runner-1/rustup`)
    expect(a.env).toContain(`CARGO_HOME=${sb.root}/ios-runner-1/cargo`)
    expect(b.env).toContain(`RUSTUP_HOME=${sb.root}/ios-runner-2/rustup`)
    expect(a.path.trim()).toBe(`${sb.root}/ios-runner-1/cargo/bin`)
    // the whole point: the two runners can never name the same directory
    expect(a.env).not.toEqual(b.env)
    // and nothing else appeared next to them
    expect(readdirSync(sb.root).sort()).toEqual(['ios-runner-1', 'ios-runner-2'])
    expect(a.env).not.toContain('.asdf')
  })

  test('refuses to run without a runner name instead of falling back to a shared directory', () => {
    const sb = sandbox()
    const r = run(['setup'], { MAC_RUST_ROOT: sb.root })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('RUNNER_NAME is empty')
    expect(existsSync(sb.root)).toBe(false)
  })

  test('a runner name cannot escape the root', () => {
    const sb = sandbox()
    const name = '../../escape'
    const home = join(sb.root, '.._.._escape')
    fakeToolchain(join(home, 'cargo', 'bin'), join(home, 'rustup'), [])
    const r = run(['setup'], { RUNNER_NAME: name, MAC_RUST_ROOT: sb.root })
    expect(r.status, r.stderr).toBe(0)
    expect(existsSync(join(sb.dir, 'escape'))).toBe(false)
  })
})

describe('setup when rustup is absent (#3314)', () => {
  const NAME = 'ios-runner-2'
  const TRIPLE = 'test-apple-darwin' // the host triple is an override: these tests run on Linux too

  const VERSION = '9.9.9'

  /**
   * A directory standing in for static.rust-lang.org/rustup/archive, served over
   * file://, and the pins file the script is told to trust. `served` is what the
   * "CDN" hands out; `pinned` is what the committed pin says it must hash to
   * (default: the served bytes, i.e. an honest CDN). The .sha256 beside the binary
   * always matches whatever is SERVED: it is the thing the script must not trust.
   */
  function fakeDist(initBody: string, opts: { pinned?: string; pinsText?: string; version?: string; triple?: string } = {}) {
    const triple = opts.triple ?? TRIPLE
    const sb = sandbox()
    const version = opts.version ?? VERSION
    const dist = join(sb.dir, 'archive')
    mkdirSync(join(dist, version, triple), { recursive: true })
    const init = `#!/bin/sh\n${initBody}\n`
    writeFileSync(join(dist, version, triple, 'rustup-init'), init)
    const served = createHash('sha256').update(init).digest('hex')
    writeFileSync(join(dist, version, triple, 'rustup-init.sha256'), `${served} *./rustup-init\n`)
    const pins = join(sb.dir, 'pins')
    writeFileSync(pins, opts.pinsText ?? `version ${VERSION}\n${triple} ${opts.pinned ?? served}\n`)
    return { sb, base: `file://${dist}`, pins, served }
  }

  /** What `rustup-init -y` does on a real host: copy itself in, then symlink the proxies. */
  const INSTALLS_RUSTUP = `
mkdir -p "$CARGO_HOME/bin"
printf '#!/bin/sh\\necho "rustup 9.9.9 (fake init)"\\n' > "$CARGO_HOME/bin/rustup"
chmod +x "$CARGO_HOME/bin/rustup"
ln -sf rustup "$CARGO_HOME/bin/cargo"`

  function setup(sb: ReturnType<typeof sandbox>, base: string, pins?: string, triple = TRIPLE) {
    return run(['setup'], {
      RUNNER_NAME: NAME,
      MAC_RUST_ROOT: sb.root,
      MAC_RUST_DIST_BASE: base,
      MAC_RUST_HOST_TRIPLE: triple,
      MAC_RUST_CURL_RETRIES: '0',
      TMPDIR: sb.dir,
      ...(pins ? { MAC_RUST_PINS_FILE: pins } : {}),
    })
  }

  test('a runner whose proxies dangle gets rustup back, and says what it found', () => {
    const { sb, base, pins } = fakeDist(INSTALLS_RUSTUP)
    // exactly the host state of #3314: proxies present, rustup itself gone
    const bin = join(sb.root, NAME, 'cargo', 'bin')
    mkdirSync(bin, { recursive: true })
    symlinkSync('rustup', join(bin, 'cargo'))
    symlinkSync('rustup', join(bin, 'rustc'))
    const r = setup(sb, base, pins)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('rustup is absent from')
    expect(r.stdout).toContain('of which 2 symlinks')
    expect(r.stdout).toContain('rustup: rustup 9.9.9 (fake init)')
  })

  test('FAILS naming curl and its exit status when the download fails, never "finished"', () => {
    const { sb, pins } = fakeDist(INSTALLS_RUSTUP)
    const r = setup(sb, `file://${sb.dir}/no-such-dist`, pins)
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/curl exited [1-9]\d* fetching file:\/\/.*no-such-dist/)
    expect(r.stderr).toContain('rustup-init was not run')
    expect(r.stderr).not.toContain('finished')
    expect(r.stderr).toContain('rustup on PATH:')
  })

  test('downloads from the versioned archive path of the pinned version', () => {
    const { sb, base, pins } = fakeDist(INSTALLS_RUSTUP)
    const r = setup(sb, base, pins)
    expect(r.status, r.stderr).toBe(0)
    // a pin bump is the only way another version is ever asked for
    const bumped = fakeDist(INSTALLS_RUSTUP, { version: '9.9.8' })
    writeFileSync(bumped.pins, readFileSync(bumped.pins, 'utf8').replace('version 9.9.8', 'version 9.9.9'))
    const miss = setup(bumped.sb, bumped.base, bumped.pins)
    expect(miss.status).toBe(1)
    expect(miss.stderr).toContain(`/${VERSION}/${TRIPLE}/rustup-init`)
  })

  // The case #3316 exists for. The old check compared the binary with a .sha256
  // fetched from the same place, so a substituted binary arrived with a digest that
  // matched it. The committed pin is the only thing allowed to say what to run.
  test('FAILS before running a binary that differs from the committed digest, even with a matching .sha256 beside it', () => {
    const marker = join(sandbox().dir, 'ran')
    const { sb, base, pins, served } = fakeDist(`touch '${marker}'\n${INSTALLS_RUSTUP}`, { pinned: 'a'.repeat(64) })
    // the "CDN" really does serve a digest that matches the bytes it serves
    expect(readFileSync(join(base.slice('file://'.length), VERSION, TRIPLE, 'rustup-init.sha256'), 'utf8')).toContain(served)
    const r = setup(sb, base, pins)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`has sha256 '${served}', the committed pin is '${'a'.repeat(64)}'`)
    expect(r.stderr).toContain('rustup-init was not run')
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(sb.root, NAME, 'cargo', 'bin', 'rustup'))).toBe(false)
  })

  test('never reads a .sha256 served beside the binary: a wrong one does not fail a binary the pin vouches for', () => {
    const { sb, base, pins } = fakeDist(INSTALLS_RUSTUP)
    writeFileSync(join(base.slice('file://'.length), VERSION, TRIPLE, 'rustup-init.sha256'), `${'b'.repeat(64)} *./rustup-init\n`)
    const r = setup(sb, base, pins)
    expect(r.status, r.stderr).toBe(0)
  })

  test('with no pins override it judges against the COMMITTED pins, which no fixture binary can match', () => {
    const marker = join(sandbox().dir, 'ran')
    const triple = 'aarch64-apple-darwin'
    const { sb, base } = fakeDist(`touch '${marker}'\n${INSTALLS_RUSTUP}`, { version: realPins().version, triple })
    // the archive is served under the real pinned version; the bytes are not rustup-init
    const r = setup(sb, base, undefined, triple)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('the committed pin is')
    expect(existsSync(marker)).toBe(false)
  })

  test('does not fall back to the moving dist path when the pinned download is missing', () => {
    const marker = join(sandbox().dir, 'ran')
    const { sb, base, pins } = fakeDist(`touch '${marker}'\n${INSTALLS_RUSTUP}`)
    // the same honest bytes ARE served at the old unversioned location
    const dist = base.slice('file://'.length)
    mkdirSync(join(dist, TRIPLE), { recursive: true })
    writeFileSync(join(dist, TRIPLE, 'rustup-init'), readFileSync(join(dist, VERSION, TRIPLE, 'rustup-init')))
    rmSync(join(dist, VERSION), { recursive: true })
    const r = setup(sb, base, pins)
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/curl exited [1-9]\d* fetching/)
    expect(existsSync(marker)).toBe(false)
  })

  test('FAILS with the observations when rustup-init exits 0 but leaves no rustup', () => {
    const { sb, base, pins } = fakeDist('exit 0')
    const bin = join(sb.root, NAME, 'cargo', 'bin')
    mkdirSync(bin, { recursive: true })
    symlinkSync('rustup', join(bin, 'cargo'))
    const r = setup(sb, base, pins)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('looked for:      ' + join(bin, 'rustup'))
    expect(r.stderr).toContain('rustup-init rc:  0')
    expect(r.stderr).toContain('PATH:')
    expect(r.stderr).toContain('directory listing of ' + bin)
    expect(r.stderr).toContain('rustup-init (exit 0)')
    expect(r.stderr).toContain('is absent')
  })

  test('refuses a download base that is not https:// or file://', () => {
    const sb = sandbox()
    const r = setup(sb, 'http://static.rust-lang.org/rustup/archive')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('neither https:// nor file://')
  })

  test('the pins override is refused against an https base: only tests, over file://, may name their own pins', () => {
    const { sb, pins } = fakeDist(INSTALLS_RUSTUP)
    const r = setup(sb, 'https://static.rust-lang.org/rustup/archive', pins)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('only honoured together with a file:// MAC_RUST_DIST_BASE')
    // and with no base at all (the default is https)
    const noBase = run(['setup'], { RUNNER_NAME: NAME, MAC_RUST_ROOT: sb.root, MAC_RUST_HOST_TRIPLE: TRIPLE, MAC_RUST_PINS_FILE: pins, TMPDIR: sb.dir })
    expect(noBase.status).toBe(1)
    expect(noBase.stderr).toContain('only honoured together with a file:// MAC_RUST_DIST_BASE')
  })

  test.each([
    ['no version', `${TRIPLE} ${'a'.repeat(64)}\n`, 'names no rustup version'],
    ['a version that is not x.y.z', `version ../../evil\n${TRIPLE} ${'a'.repeat(64)}\n`, 'is not x.y.z'],
    ['no digest for the host triple', 'version 9.9.9\nother-triple ' + 'a'.repeat(64) + '\n', `pins no sha256 for '${TRIPLE}'`],
    ['a digest that is not 64 hex digits', `version 9.9.9\n${TRIPLE} deadbeef\n`, 'not 64 lowercase hex digits'],
  ])('FAILS before downloading anything when the pins file has %s', (_why, pinsText, message) => {
    const { sb, base, pins } = fakeDist(INSTALLS_RUSTUP, { pinsText })
    const r = setup(sb, base, pins)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(message)
    expect(r.stderr).not.toContain('curl exited')
  })
})

describe('the committed pins (#3316)', () => {
  test('name one x.y.z version and a sha256 for each Mac host triple', () => {
    const { version, digests } = realPins()
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(Object.keys(digests).sort()).toEqual(['aarch64-apple-darwin', 'x86_64-apple-darwin'])
    for (const d of Object.values(digests)) expect(d).toMatch(/^[0-9a-f]{64}$/)
    // two triples, two binaries: one digest standing for both would pin nothing
    expect(new Set(Object.values(digests)).size).toBe(2)
  })

  test('the script fetches from the archive and no longer asks for a .sha256 or the dist path', () => {
    const code = readFileSync(SCRIPT, 'utf8')
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n')
    expect(code).toContain('https://static.rust-lang.org/rustup/archive')
    expect(code).not.toContain('rustup/dist')
    expect(code).not.toContain('.sha256')
  })
})

describe('verify', () => {
  const targets = 'aarch64-apple-ios,aarch64-apple-ios-sim'
  function verify(opts: { reportedHome?: string; rustcDir?: 'own' | 'shim'; installed?: string[] }) {
    const sb = sandbox()
    const own = join(sb.root, 'ios-runner-1')
    const ownBin = join(own, 'cargo', 'bin')
    fakeToolchain(ownBin, opts.reportedHome ?? join(own, 'rustup'), opts.installed ?? targets.split(','))
    let pathDirs = ownBin
    if (opts.rustcDir === 'shim') {
      // an asdf-shim-like dir ahead of the runner's own bin
      const shim = join(sb.dir, 'asdf-shims')
      fakeToolchain(shim, join(own, 'rustup'), targets.split(','))
      pathDirs = `${shim}:${ownBin}`
    }
    return run(['verify', targets], {
      RUNNER_NAME: 'ios-runner-1',
      MAC_RUST_ROOT: sb.root,
      PATH: `${pathDirs}:/usr/bin:/bin`,
    })
  }

  test('passes when the toolchain is the runner\'s own and both targets are installed', () => {
    const r = verify({})
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('toolchain ok')
    // rustup's own version and a cargo call through the proxy are in the evidence
    expect(r.stdout).toContain('rustup 0.0.0')
    expect(r.stdout).toContain('cargo 0.0.0')
  })

  test('FAILS when rustup still points at the shared asdf installation', () => {
    const r = verify({ reportedHome: '/opt/shared-asdf/installs/rust/1.93.1' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('still sharing a toolchain')
  })

  test('FAILS when rustc resolves to a shim ahead of the runner\'s own bin', () => {
    const r = verify({ rustcDir: 'shim' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('shim or a shared install is ahead')
  })

  test('FAILS naming the target when one is missing', () => {
    const r = verify({ installed: ['aarch64-apple-ios'] })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("target 'aarch64-apple-ios-sim' is not installed")
  })
})

describe('no Mac job installs Rust through the shared path', () => {
  const MAC_LABEL = 'ios-e2e'
  const files = ['ci.yml', 'ios-e2e.yml']

  test('every self-hosted Mac job uses the per-runner action, never dtolnay/rust-toolchain', () => {
    let macJobs = 0
    let viaAction = 0
    for (const f of files) {
      const wf = parseYaml(readFileSync(join(ROOT, '.github/workflows', f), 'utf8')) as {
        jobs: Record<string, { 'runs-on'?: unknown; steps?: { uses?: string }[] }>
      }
      for (const [name, job] of Object.entries(wf.jobs)) {
        const labels = Array.isArray(job['runs-on']) ? (job['runs-on'] as string[]) : []
        if (!labels.includes('self-hosted') || !labels.includes(MAC_LABEL)) continue
        macJobs++
        for (const step of job.steps ?? []) {
          expect(step.uses ?? '', `${f}:${name} installs Rust through the shared asdf path`).not.toContain('dtolnay/rust-toolchain')
          if (step.uses === './.github/actions/mac-rust-toolchain') viaAction++
        }
      }
    }
    // ios-build-test, ios-compile-check, and ios-e2e's build job
    expect(macJobs).toBeGreaterThanOrEqual(3)
    expect(viaAction).toBe(3)
  })

  test('the composite action runs setup before the toolchain and verify after it', () => {
    const action = parseYaml(readFileSync(join(ROOT, '.github/actions/mac-rust-toolchain/action.yml'), 'utf8')) as {
      runs: { steps: { run?: string; uses?: string }[] }
    }
    const steps = action.runs.steps
    const setupAt = steps.findIndex((s) => s.run?.includes('mac-rust-toolchain.sh" setup'))
    const installAt = steps.findIndex((s) => s.uses?.startsWith('dtolnay/rust-toolchain@'))
    const verifyAt = steps.findIndex((s) => s.run?.includes('mac-rust-toolchain.sh" verify'))
    expect(setupAt).toBeGreaterThanOrEqual(0)
    expect(installAt).toBeGreaterThan(setupAt)
    expect(verifyAt).toBeGreaterThan(installAt)
  })
})

describe('rust-cache never touches the runner\'s cargo/bin (#3314)', () => {
  // rust-cache's save-time cleanBin removes every regular file that was in
  // $CARGO_HOME/bin when it started. On a Mac runner that is `rustup`.
  test('every rust-cache step that follows the per-runner action sets cache-bin: false', () => {
    let checked = 0
    for (const f of ['ci.yml', 'ios-e2e.yml']) {
      const wf = parseYaml(readFileSync(join(ROOT, '.github/workflows', f), 'utf8')) as {
        jobs: Record<string, { 'runs-on'?: unknown; steps?: { uses?: string; with?: Record<string, unknown> }[] }>
      }
      for (const [name, job] of Object.entries(wf.jobs)) {
        const steps = job.steps ?? []
        if (!steps.some((s) => s.uses === './.github/actions/mac-rust-toolchain')) continue
        for (const step of steps) {
          if (!/^swatinem\/rust-cache@/i.test(step.uses ?? '')) continue
          checked++
          expect(step.with?.['cache-bin'], `${f}:${name} lets rust-cache clean the runner's cargo/bin`).toBe(false)
        }
      }
    }
    expect(checked).toBe(3)
  })
})
