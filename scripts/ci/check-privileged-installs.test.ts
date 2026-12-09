// @suite: repo
// No fetch-and-run, and no unlocked install, in a job that can sign or publish (#3693).
// The rules and why they exist are in check-privileged-installs.ts. This file proves:
//
//   1. the real tree satisfies them, and the scan is not vacuously empty;
//   2. the release SBOM is generated in an unprivileged job, and the jobs that sign never
//      run the tool (the structure #3693 asks for, asserted rather than assumed);
//   3. each rule FAILS on the diff it exists for. A guard that has never been seen to
//      refuse something is not known to work, so the mutations below are applied to the
//      real workflow documents: the exact unpinned `npx --yes @cyclonedx/cdxgen` that
//      #3693 removed, put back, must be refused by name.
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { loadDocs, type Doc } from './bun-cache-trust.ts'
import {
  checkPrivilegedInstalls,
  commandsOf,
  effectiveCommand,
  violationsInScript,
} from './check-privileged-installs.ts'

const ROOT = join(import.meta.dir, '..', '..')
const RELEASE = '.github/workflows/release.yml'
const TAURI = '.github/workflows/tauri-release.yml'
const MOBILE = '.github/workflows/mobile-release.yml'
const UNPINNED_SBOM = 'npx --yes @cyclonedx/cdxgen -o sbom.cdx.json --spec-version 1.5 --exclude ".mcp.json"'

const real = (): Doc[] => loadDocs(ROOT)
/** A deep copy of the real documents with `edit` applied to one of them. */
function mutated(file: string, edit: (data: Record<string, any>) => void): Doc[] {
  const docs = structuredClone(real())
  const doc = docs.find((d) => d.file === file)
  if (!doc) throw new Error(`no such document: ${file}`)
  edit(doc.data as Record<string, any>)
  return docs
}
const jobOf = (data: Record<string, any>, id: string) => {
  const job = data.jobs?.[id]
  if (!job) throw new Error(`no such job: ${id}`)
  return job as { permissions?: unknown; needs?: unknown; steps: Record<string, any>[] }
}
const run = (docs: Doc[]) => checkPrivilegedInstalls(docs)

describe('the real tree', () => {
  const { violations, stats } = run(real())

  test('satisfies every rule', () => {
    expect(violations).toEqual([])
  })

  test('the scan covers the jobs that sign, attest and publish (it is not vacuous)', () => {
    const where = stats.scanned.map((s) => s.where)
    for (const id of [`${RELEASE}:release`, `${TAURI}:release`, `${MOBILE}:build-android`, `${RELEASE}:docker-stable`]) {
      expect(where).toContain(id)
    }
    expect(stats.jobsSeen).toBeGreaterThan(50)
    expect(stats.scanned.length).toBeGreaterThanOrEqual(8)
  })

  test('the unprivileged SBOM jobs are not in the privileged set, and hold nothing but contents: read', () => {
    const where = stats.scanned.map((s) => s.where)
    for (const [file, id] of [[RELEASE, 'sbom'], [TAURI, 'sbom']] as const) {
      expect(where).not.toContain(`${file}:${id}`)
      const doc = real().find((d) => d.file === file)!
      const job = jobOf(doc.data as Record<string, any>, id)
      expect(job.permissions).toEqual({ contents: 'read' })
      const checkout = job.steps.find((s) => String(s.uses ?? '').startsWith('actions/checkout@'))
      expect(checkout?.with?.['persist-credentials']).toBe(false)
    }
  })

  test('the jobs that sign never run the SBOM tool, and take its output from the sbom job', () => {
    for (const [file, id, needed] of [[RELEASE, 'release', 'sbom'], [TAURI, 'release', 'sbom']] as const) {
      const doc = real().find((d) => d.file === file)!
      const job = jobOf(doc.data as Record<string, any>, id)
      expect(job.needs).toContain(needed)
      const text = job.steps.map((s) => String(s.run ?? '')).join('\n')
      expect(text).not.toMatch(/cdxgen/)
      const dl = job.steps.find((s) => String(s.uses ?? '').startsWith('actions/download-artifact@') && String(s.with?.name).startsWith('sbom'))
      expect(dl).toBeDefined()
      expect(String(dl!.with.path)).toContain('runner.temp')
    }
  })

  test('the SBOM tool is an exact version, in a package with its own committed lockfile', async () => {
    const pkg = JSON.parse(await Bun.file(join(ROOT, 'scripts/release/sbom/package.json')).text())
    expect(pkg.devDependencies['@cyclonedx/cdxgen']).toMatch(/^\d+\.\d+\.\d+$/)
    expect(await Bun.file(join(ROOT, 'scripts/release/sbom/bun.lock')).exists()).toBe(true)
    const lock = await Bun.file(join(ROOT, 'scripts/release/sbom/bun.lock')).text()
    expect(lock).toContain(`"@cyclonedx/cdxgen@${pkg.devDependencies['@cyclonedx/cdxgen']}"`)
  })
})

describe('the exact diff #3693 removed is refused', () => {
  test('the unpinned npx SBOM step put back into release.yml:release names that job', () => {
    const docs = mutated(RELEASE, (d) => {
      jobOf(d, 'release').steps.push({ name: 'Generate CycloneDX SBOM', run: UNPINNED_SBOM })
    })
    const { violations } = run(docs)
    expect(violations).toHaveLength(1)
    expect(violations[0].rule).toBe('P1')
    expect(violations[0].where).toContain(`${RELEASE}:release`)
    expect(violations[0].where).toContain('Generate CycloneDX SBOM')
    expect(violations[0].problem).toContain('@cyclonedx/cdxgen')
  })

  test('the same step put back into tauri-release.yml:release is refused', () => {
    const docs = mutated(TAURI, (d) => {
      jobOf(d, 'release').steps.push({ name: 'Generate CycloneDX SBOM', run: 'npx --yes @cyclonedx/cdxgen -o sbom-desktop.cdx.json --spec-version 1.5' })
    })
    expect(run(docs).violations.map((v) => v.where.split(' step ')[0])).toEqual([`${TAURI}:release`])
  })

  test('pinning the top-level version does not make it acceptable: the tree beneath is still fetched', () => {
    const docs = mutated(RELEASE, (d) => {
      jobOf(d, 'release').steps.push({ name: 'sbom', run: 'npx --yes @cyclonedx/cdxgen@12.9.3 -o sbom.cdx.json' })
    })
    expect(run(docs).violations.map((v) => v.rule)).toEqual(['P1'])
  })

  test('granting the SBOM job a signing permission makes its fetch-and-run a violation', () => {
    const docs = mutated(RELEASE, (d) => {
      const job = jobOf(d, 'sbom')
      job.permissions = { contents: 'read', 'id-token': 'write' }
      job.steps.push({ name: 'fetch', run: UNPINNED_SBOM })
    })
    expect(run(docs).violations.map((v) => v.where.split(' step ')[0])).toEqual([`${RELEASE}:sbom`])
  })

  test('the pinned, locked form (a frozen install, then the local binary) passes in the same place', () => {
    const docs = mutated(RELEASE, (d) => {
      jobOf(d, 'release').steps.push(
        { name: 'install', run: 'bash "$GITHUB_WORKSPACE/scripts/ci/bun-install-bounded.sh"' },
        { name: 'sbom', run: 'scripts/release/sbom/node_modules/.bin/cdxgen -o sbom.cdx.json --spec-version 1.5' },
      )
    })
    expect(run(docs).violations).toEqual([])
  })

  test('an unpinned cargo install in a job that signs the Android build is refused; the pinned form passes', () => {
    const bad = mutated(MOBILE, (d) => {
      const step = jobOf(d, 'build-android').steps.find((s) => s.name === 'Install cargo-ndk')!
      step.run = 'cargo install cargo-ndk --locked'
    })
    const v = run(bad).violations
    expect(v.map((x) => x.rule)).toEqual(['P3'])
    expect(v[0].where).toContain(`${MOBILE}:build-android`)
    expect(run(real()).violations).toEqual([])
  })
})

describe('what makes a job privileged', () => {
  const withJob = (job: Record<string, unknown>, workflowPermissions?: unknown): Doc[] => {
    const docs = structuredClone(real())
    docs.push({ file: '.github/workflows/synthetic.yml', data: { permissions: workflowPermissions, jobs: { j: { 'runs-on': 'ubuntu-latest', steps: [{ run: 'npx some-tool' }], ...job } } } } as unknown as Doc)
    return docs
  }
  const refused = (docs: Doc[]) => run(docs).violations.some((v) => v.where.startsWith('.github/workflows/synthetic.yml:j'))

  test('contents: write, id-token: write, attestations: write, packages: write and write-all each make it so', () => {
    for (const permissions of [{ contents: 'write' }, { 'id-token': 'write' }, { attestations: 'write' }, { packages: 'write' }, 'write-all']) {
      expect(refused(withJob({ permissions }))).toBe(true)
    }
  })

  test('read-only and unrelated write scopes do not', () => {
    for (const permissions of [{ contents: 'read' }, {}, { 'pull-requests': 'write' }, 'read-all']) {
      expect(refused(withJob({ permissions }))).toBe(false)
    }
  })

  test('a job inherits the workflow permissions it does not override', () => {
    expect(refused(withJob({}, { contents: 'write' }))).toBe(true)
    expect(refused(withJob({ permissions: { contents: 'read' } }, { contents: 'write' }))).toBe(false)
  })

  test('a job with no permissions anywhere gets the repository default token, so it fails closed', () => {
    expect(refused(withJob({}, undefined))).toBe(true)
  })

  test('a composite action is held to the privileged standard: it runs inside whichever job calls it', () => {
    const docs = structuredClone(real())
    docs.push({ file: '.github/actions/synthetic/action.yml', data: { runs: { using: 'composite', steps: [{ shell: 'bash', run: 'pip install requests' }] } } } as unknown as Doc)
    const v = run(docs).violations
    expect(v.map((x) => [x.rule, x.where.split(' step ')[0]])).toEqual([['P2', '.github/actions/synthetic/action.yml']])
  })
})

describe('P1: fetch-and-run', () => {
  const rules = (script: string) => violationsInScript(script).map((v) => v.rule)

  test.each([
    'npx --yes @cyclonedx/cdxgen -o sbom.json',
    'npx cdxgen@12.9.3',
    'bunx tauri signer sign "$f"',
    'bun x cowsay',
    'npm exec -- some-tool',
    'pnpm dlx some-tool',
    'yarn dlx some-tool',
    'pnpx some-tool',
    'uvx ruff check',
    'pipx run black .',
    'uv tool run ruff',
    'cd site && bunx --bun astro build',
    'git ls-files | xargs -r -d "\\n" bunx eslint',
    'sudo npx some-tool',
    'FOO=bar npx some-tool',
    'timeout 60 npx some-tool',
    'if true; then\n  npx some-tool\nfi',
    'echo start && npx some-tool',
    'echo "$(npx some-tool)"',
    'out=$(bunx some-tool)',
    'npx -p some-tool some-bin',
  ])('refuses %j', (script) => {
    expect(rules(script)).toContain('P1')
  })

  test.each([
    'bunx --no-install tauri signer sign "$f"',
    'npx --no-install eslint .',
    'npx --no eslint .',
    'scripts/release/sbom/node_modules/.bin/cdxgen -o sbom.json',
    './node_modules/.bin/tauri signer sign x',
    'bun run build',
    'bun scripts/ci/audit-dependency-trees.ts',
    'echo "Run \'bunx tauri signer generate\' and commit the public key."',
    'echo "::error::use npx here"',
    '# npx some-tool is described, not run',
    'cat <<EOF\nnpx some-tool\nEOF',
    "cat <<'NOTE' > notes.txt\nbunx some-tool\nNOTE",
    'grep -n "npx" workflow.yml',
    'echo npxfoo',
  ])('accepts %j', (script) => {
    expect(rules(script)).not.toContain('P1')
  })
})

describe('P2: pip', () => {
  const rules = (script: string) => violationsInScript(script).map((v) => v.rule)

  test.each([
    'pip install requests',
    'pip install --user ansible',
    'pip3 install -r requirements.txt',
    'python3 -m pip install requests',
    'python -m pip install --upgrade pip',
    'uv pip install requests',
    'sudo pip install --break-system-packages cryptography requests',
    'pip install requests>=2',
    'pip install "requests==2.*"',
    'pip install -r requirements.txt',
  ])('refuses %j', (script) => {
    expect(rules(script)).toContain('P2')
  })

  test.each([
    'pip install --require-hashes -r requirements.txt',
    'pip install ansible==14.1.0 ansible-lint==26.6.0',
    'pip install --user ansible==14.1.0',
    'python3 -m pip install --require-hashes -r r.txt',
    'pip install "requests[security]==2.32.3"',
    'pip --version',
    'echo "pip install requests"',
  ])('accepts %j', (script) => {
    expect(rules(script)).not.toContain('P2')
  })
})

describe('P3: cargo install', () => {
  const rules = (script: string) => violationsInScript(script).map((v) => v.rule)

  test.each([
    'cargo install cargo-ndk',
    'cargo install cargo-ndk --locked',
    'cargo install cargo-ndk --version 4.1.2',
    'cargo install cargo-ndk --version "^4" --locked',
    'cargo install --git https://example.com/x.git --locked',
    'cargo +nightly install cargo-fuzz --locked',
    'cargo install cargo-ndk@4',
    'cargo install cargo-ndk@4.1 --locked',
  ])('refuses %j', (script) => {
    expect(rules(script)).toContain('P3')
  })

  test.each([
    'cargo install cargo-ndk --version 4.1.2 --locked',
    'cargo install cargo-ndk --locked --version=4.1.2',
    'cargo install cargo-ndk@4.1.2 --locked',
    'cargo install gungraun-runner --version "$GUNGRAUN_VERSION" --locked --root ~/.cargo-tools'.replace('"$GUNGRAUN_VERSION"', '0.17.0'),
    'cargo install --path apps/cli --locked',
    'cargo build --release',
    'cargo test --locked',
  ])('accepts %j', (script) => {
    expect(rules(script)).not.toContain('P3')
  })

  test('a version that only the shell can resolve is not exact, so it is refused (the rail cannot see what it will be)', () => {
    expect(rules('cargo install gungraun-runner --version "$GUNGRAUN_VERSION" --locked')).toContain('P3')
  })
})

describe('the tokeniser', () => {
  test('splits on every command separator and keeps a quoted string as one word', () => {
    expect(commandsOf('a && b || c; d | e\nf "g h" \'i j\' k\\ l')).toEqual([['a'], ['b'], ['c'], ['d'], ['e'], ['f', 'g h', 'i j', 'k l']])
  })

  test('a line continuation joins a command', () => {
    expect(commandsOf('cargo install \\\n  cargo-ndk \\\n  --locked')).toEqual([['cargo', 'install', 'cargo-ndk', '--locked']])
  })

  test('a ${{ }} expression is one word even with spaces inside it', () => {
    expect(commandsOf('echo ${{ matrix.os == \'linux\' }} done')).toEqual([['echo', "${{ matrix.os == 'linux' }}", 'done']])
  })

  test('redirections are not separators', () => {
    expect(commandsOf('npx x 2>&1 | tee log')).toEqual([['npx', 'x', '2>&1'], ['tee', 'log']])
  })

  test('effectiveCommand peels assignments, keywords and wrappers', () => {
    expect(effectiveCommand(['FOO=1', 'sudo', '-E', 'timeout', '30', 'bunx', 'x'])).toEqual(['bunx', 'x'])
    expect(effectiveCommand(['xargs', '-r', '-d', '\\n', 'bunx', 'eslint'])).toEqual(['bunx', 'eslint'])
    expect(effectiveCommand(['then'])).toEqual([])
  })
})
