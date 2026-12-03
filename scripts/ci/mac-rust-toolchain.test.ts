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
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

const ROOT = resolve(import.meta.dir, '../..')
const SCRIPT = join(ROOT, 'scripts/ci/mac-rust-toolchain.sh')

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'mac-rust-'))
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
    for (const name of ['mac-mini-ios-1', 'mac-mini-ios-2']) {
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
    const a = out['mac-mini-ios-1']
    const b = out['mac-mini-ios-2']
    expect(a.env).toContain(`RUSTUP_HOME=${sb.root}/mac-mini-ios-1/rustup`)
    expect(a.env).toContain(`CARGO_HOME=${sb.root}/mac-mini-ios-1/cargo`)
    expect(b.env).toContain(`RUSTUP_HOME=${sb.root}/mac-mini-ios-2/rustup`)
    expect(a.path.trim()).toBe(`${sb.root}/mac-mini-ios-1/cargo/bin`)
    // the whole point: the two runners can never name the same directory
    expect(a.env).not.toEqual(b.env)
    // and nothing else appeared next to them
    expect(readdirSync(sb.root).sort()).toEqual(['mac-mini-ios-1', 'mac-mini-ios-2'])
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
  const NAME = 'mac-mini-ios-2'
  const TRIPLE = 'test-apple-darwin' // the host triple is an override: these tests run on Linux too

  /** A directory standing in for static.rust-lang.org/rustup/dist, served over file://. */
  function fakeDist(initBody: string, opts: { digest?: string } = {}) {
    const sb = sandbox()
    const triple = TRIPLE
    const dist = join(sb.dir, 'dist')
    mkdirSync(join(dist, triple), { recursive: true })
    const init = `#!/bin/sh\n${initBody}\n`
    writeFileSync(join(dist, triple, 'rustup-init'), init)
    const digest = opts.digest ?? createHash('sha256').update(init).digest('hex')
    writeFileSync(join(dist, triple, 'rustup-init.sha256'), `${digest} *rustup-init\n`)
    return { sb, base: `file://${dist}` }
  }

  /** What `rustup-init -y` does on a real host: copy itself in, then symlink the proxies. */
  const INSTALLS_RUSTUP = `
mkdir -p "$CARGO_HOME/bin"
printf '#!/bin/sh\\necho "rustup 9.9.9 (fake init)"\\n' > "$CARGO_HOME/bin/rustup"
chmod +x "$CARGO_HOME/bin/rustup"
ln -sf rustup "$CARGO_HOME/bin/cargo"`

  function setup(sb: ReturnType<typeof sandbox>, base: string) {
    return run(['setup'], { RUNNER_NAME: NAME, MAC_RUST_ROOT: sb.root, MAC_RUST_DIST_BASE: base, MAC_RUST_HOST_TRIPLE: TRIPLE, MAC_RUST_CURL_RETRIES: "0", TMPDIR: sb.dir })
  }

  test('a runner whose proxies dangle gets rustup back, and says what it found', () => {
    const { sb, base } = fakeDist(INSTALLS_RUSTUP)
    // exactly the host state of #3314: proxies present, rustup itself gone
    const bin = join(sb.root, NAME, 'cargo', 'bin')
    mkdirSync(bin, { recursive: true })
    symlinkSync('rustup', join(bin, 'cargo'))
    symlinkSync('rustup', join(bin, 'rustc'))
    const r = setup(sb, base)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('rustup is absent from')
    expect(r.stdout).toContain('of which 2 symlinks')
    expect(r.stdout).toContain('rustup: rustup 9.9.9 (fake init)')
  })

  test('FAILS naming curl and its exit status when the download fails, never "finished"', () => {
    const { sb } = fakeDist(INSTALLS_RUSTUP)
    const r = setup(sb, `file://${sb.dir}/no-such-dist`)
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/curl exited [1-9]\d* fetching file:\/\/.*no-such-dist/)
    expect(r.stderr).toContain('rustup-init was not run')
    expect(r.stderr).not.toContain('finished')
    expect(r.stderr).toContain('rustup on PATH:')
  })

  test('FAILS before running anything whose digest does not match the published one', () => {
    const marker = join(sandbox().dir, 'ran')
    const { sb, base } = fakeDist(`touch '${marker}'\n${INSTALLS_RUSTUP}`, { digest: 'deadbeef' })
    const r = setup(sb, base)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain("the published digest is 'deadbeef'")
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(join(sb.root, NAME, 'cargo', 'bin', 'rustup'))).toBe(false)
  })

  test('FAILS with the observations when rustup-init exits 0 but leaves no rustup', () => {
    const { sb, base } = fakeDist('exit 0')
    const bin = join(sb.root, NAME, 'cargo', 'bin')
    mkdirSync(bin, { recursive: true })
    symlinkSync('rustup', join(bin, 'cargo'))
    const r = setup(sb, base)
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
    const r = setup(sb, 'http://static.rust-lang.org/rustup/dist')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('neither https:// nor file://')
  })
})

describe('verify', () => {
  const targets = 'aarch64-apple-ios,aarch64-apple-ios-sim'
  function verify(opts: { reportedHome?: string; rustcDir?: 'own' | 'shim'; installed?: string[] }) {
    const sb = sandbox()
    const own = join(sb.root, 'mac-mini-ios-1')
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
      RUNNER_NAME: 'mac-mini-ios-1',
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
