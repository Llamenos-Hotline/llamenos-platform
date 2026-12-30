// @suite: repo
// The audit gate must see every dependency tree the repo resolves (#3389).
//
// `bun audit` reads only the lockfile of the directory it runs in, and the root
// `workspaces` list leaves signal-notifier/ and sip-bridge/ out, so a root-only audit
// reported green over trees it never read. This file proves:
//
//   1. the real repo's plan is sound and equals every tracked lockfile directory;
//   2. each way a tree could escape the gate is REFUSED: a lockfile `bun audit`
//      cannot read, a package.json with no lockfile and no workspace parent, a new
//      sidecar (which must be picked up without anyone editing a list);
//   3. the CI wiring is real: the audit job runs this script, and the path filter that
//      gates the job fires on a sidecar's manifest and lockfile (a root-only anchor
//      let a PR touching only signal-notifier/package.json skip the audit entirely).
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cleanupTmpDirs, tmpDir } from '../../tests/helpers/tmp'
import { auditTrees, datedProblems, planTrees, workspaceGlobs } from './audit-dependency-trees'
import { LOCKFILE_RE } from './audit-ecosystems'
import { AuditUnreadableError, parseAllowlist } from './audit-policy'

const ROOT = join(import.meta.dir, '..', '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const tracked = (): string[] => {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  expect(r.status).toBe(0)
  return r.stdout.split('\0').filter(Boolean)
}

const FILES = ['package.json', 'bun.lock', 'apps/worker/package.json', 'packages/a/package.json', 'site/package.json']
const MANIFESTS: Record<string, string> = {
  'package.json': JSON.stringify({ workspaces: ['packages/*', 'apps/worker', 'site'] }),
}
const readFake = (p: string): string => MANIFESTS[p] ?? '{}'

afterAll(cleanupTmpDirs)

describe('the real repo', () => {
  test('every tracked lockfile directory is audited and nothing is left over', () => {
    const files = tracked()
    const plan = planTrees(files, read)
    expect(plan.problems).toEqual([])
    const lockDirs = [
      ...new Set(
        files
          .filter((f) => /(^|\/)bun\.lockb?$/.test(f))
          .map((f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.')),
      ),
    ].sort()
    expect([...plan.trees]).toEqual(lockDirs)
  })

  test('the scan is not vacuous: root and both sidecars are trees', () => {
    const plan = planTrees(tracked(), read)
    expect(plan.trees).toContain('.')
    expect(plan.trees).toContain('signal-notifier')
    expect(plan.trees).toContain('sip-bridge')
  })

  test('every entry in the allowlist has a reason and a date (the gate itself fails once it passes)', () => {
    const text = read('.github/ci/audit-allowlist.txt')
    // Read as of the epoch with no upper bound: this checks the form, never today's date.
    const { ids, problems } = parseAllowlist(text, new Date(0), Infinity)
    expect(problems).toEqual([])
    expect(ids.size).toBe(text.split('\n').filter((l) => /^(GHSA|RUSTSEC|PYSEC|CVE)-/.test(l)).length)
  })
})

// The required `audit` job IS this script. cargo-deny honours a lapsed ignore, so the script has
// to refuse it itself: run it whole, in a throwaway repo, with only `bun audit` stubbed.
describe('the gate refuses a lapsed or undated advisory ignore', () => {
  const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
  const denyToml = (expires: string): string =>
    `[advisories]\nignore = [\n  { id = "RUSTSEC-2026-0001", reason = "why [expires ${expires}]" },\n]\n`
  const auditToml = (expires: string): string => `[advisories]\nignore = [\n  "RUSTSEC-2026-0002", # why [expires ${expires}]\n]\n`

  function gate(files: Record<string, string>): { status: number | null; out: string } {
    const dir = tmpDir('audit-gate-')
    const all = { 'package.json': '{}', 'bun.lock': '', '.github/ci/audit-allowlist.txt': '', ...files }
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
    const bin = tmpDir('audit-gate-bin-')
    writeFileSync(join(bin, 'bun'), "#!/bin/sh\necho '{}'\n")
    chmodSync(join(bin, 'bun'), 0o755)
    // A hook's GIT_DIR would point `git ls-files` back at this repo.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
    for (const args of [['init', '-q'], ['add', '-A']]) {
      expect(spawnSync('git', args, { cwd: dir, env }).status).toBe(0)
    }
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/ci/audit-dependency-trees.ts'), '--deps-changed=false'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...env, PATH: `${bin}:${process.env.PATH}` },
    })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }

  test.each([
    ['deny.toml', denyToml, 'RUSTSEC-2026-0001'],
    ['apps/x/.cargo/audit.toml', auditToml, 'RUSTSEC-2026-0002'],
  ])('%s: a lapsed ignore fails the gate and a future one passes it', (path, toml, id) => {
    const lapsed = gate({ [path]: toml(day(-1)) })
    expect(lapsed.status).toBe(1)
    expect(lapsed.out).toContain(`${path}: ${id}: expired on ${day(-1)}`)

    const live = gate({ [path]: toml(day(30)) })
    expect(live.out).toContain('audit passed')
    expect(live.status).toBe(0)
  })

  test('a lapsed override review date fails it too', () => {
    const path = 'scripts/ci/kotlin-sast/overrides.txt'
    const lapsed = gate({ [path]: `# c\nmcp==1.30.0  # why [expires ${day(-1)}]\n` })
    expect(lapsed.status).toBe(1)
    expect(lapsed.out).toContain(`${path}: mcp==1.30.0: expired on ${day(-1)}`)
    expect(gate({ [path]: `mcp==1.30.0  # why [expires ${day(30)}]\n` }).status).toBe(0)
  })

  const NOW = new Date('2026-12-18T12:00:00Z')
  const problems = (path: string, text: string): string[] => datedProblems([path], () => text, NOW)

  test.each([
    ['deny.toml', 'no expiry', '[advisories]\nignore = [{ id = "RUSTSEC-2026-0001", reason = "why" }]\n', 'expires YYYY-MM-DD'],
    ['deny.toml', 'no reason at all', '[advisories]\nignore = [{ id = "RUSTSEC-2026-0001" }]\n', 'expires YYYY-MM-DD'],
    ['deny.toml', 'a bare id', '[advisories]\nignore = ["RUSTSEC-2026-0001"]\n', 'expires YYYY-MM-DD'],
    ['deny.toml', 'a lapsed crate ignore', '[advisories]\nignore = [{ crate = "x@1.0.0", reason = "why [expires 2026-12-17]" }]\n', 'x@1.0.0: expired'],
    ['deny.toml', 'more than 90 days out', denyToml('2027-03-19'), 'more than 90 days out'],
    ['.cargo/audit.toml', 'an inline array', '[advisories]\nignore = ["RUSTSEC-2026-0001"] # why [expires 2027-01-01]\n', 'expires YYYY-MM-DD'],
    ['.cargo/audit.toml', 'listed twice, one lapsed', auditToml('2027-01-01').replace('\n]\n', '\n  "RUSTSEC-2026-0002", # why [expires 2026-01-01]\n]\n'), 'expired on 2026-01-01'],
  ])('%s with %s is refused', (path, _name, text, message) => {
    expect(problems(path, text).join('\n')).toContain(message)
  })

  test('an ignore is valid through its last day, and 90 days out is the furthest', () => {
    for (const d of ['2026-12-18', '2027-03-18']) expect(problems('deny.toml', denyToml(d))).toEqual([])
  })

  test('a file that is not TOML is an error, never "no ignores"', () => {
    expect(() => problems('deny.toml', '[advisories\n')).toThrow()
  })

  test('every ignore and override the repo carries has a reason and a date (read as of the epoch: form only)', () => {
    const files = tracked()
    expect(files).toContain('deny.toml')
    const invalid = datedProblems(files, read, new Date(0)).filter((p) => !p.includes('days out'))
    expect(invalid).toEqual([])
  })
})

describe('plan mutations', () => {
  test('a workspace member is covered by its parent tree', () => {
    expect(planTrees(FILES, readFake)).toEqual({ trees: ['.'], problems: [] })
  })

  test('a new sidecar with its own bun.lock is picked up with no list edited', () => {
    const plan = planTrees([...FILES, 'newcar/package.json', 'newcar/bun.lock'], readFake)
    expect(plan.trees).toEqual(['.', 'newcar'])
    expect(plan.problems).toEqual([])
  })

  test('a lockfile bun audit cannot read is refused', () => {
    for (const lock of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json']) {
      const plan = planTrees([...FILES, `newcar/package.json`, `newcar/${lock}`], readFake)
      expect(plan.problems.join('\n')).toContain(`newcar/${lock}`)
    }
  })

  test('a package.json with no lockfile and no workspace parent is refused', () => {
    const plan = planTrees([...FILES, 'newcar/package.json'], readFake)
    expect(plan.problems).toHaveLength(1)
    expect(plan.problems[0]).toContain('newcar/package.json')
  })

  test('a package.json under a tree that does not list it as a workspace is refused', () => {
    const plan = planTrees([...FILES, 'packages/a/deep/package.json', 'tools/x/package.json'], readFake)
    expect(plan.problems.map((p) => p.split(':')[0]).sort()).toEqual(['packages/a/deep/package.json', 'tools/x/package.json'])
  })

  test('workspaces in object form are read', () => {
    expect(workspaceGlobs(JSON.stringify({ workspaces: { packages: ['a/*'] } }))).toEqual(['a/*'])
    expect(workspaceGlobs('{}')).toEqual([])
  })
})

const advisory = (ghsa: string, severity = 'high'): unknown => ({
  id: 1,
  url: `https://github.com/advisories/${ghsa}`,
  title: 't',
  severity,
  vulnerable_versions: '<1',
})

describe('auditTrees — two audits per tree, and an unreadable one is an error', () => {
  const stub = (out: Record<string, string>) => (tree: string, prod: boolean): string => out[`${tree}|${prod ? 'prod' : 'all'}`] ?? ''

  test('production scope comes from the --prod audit, per tree', () => {
    const findings = auditTrees(
      ['.', 'sip-bridge'],
      stub({
        '.|all': JSON.stringify({ vite: [advisory('GHSA-aaaa-aaaa-aaaa')], 'client-lib': [advisory('GHSA-bbbb-bbbb-bbbb')] }),
        '.|prod': JSON.stringify({ 'client-lib': [advisory('GHSA-bbbb-bbbb-bbbb')] }),
        'sip-bridge|all': '{}',
        'sip-bridge|prod': '{}',
      }),
    )
    expect(findings.map((f) => [f.pkg, f.scope]).sort()).toEqual([
      ['client-lib', 'production'],
      ['vite', 'tooling'],
    ])
  })

  test('an unreadable --prod audit throws instead of leaving everything tooling-scoped', () => {
    expect(() => auditTrees(['.'], stub({ '.|all': '{}' }))).toThrow(AuditUnreadableError)
    expect(() => auditTrees(['.'], stub({ '.|all': JSON.stringify({ vite: [advisory('GHSA-aaaa-aaaa-aaaa')] }), '.|prod': 'error: boom' }))).toThrow(AuditUnreadableError)
  })

  test('an unreadable full audit in any tree throws', () => {
    expect(() => auditTrees(['.', 'x'], stub({ '.|all': '{}', '.|prod': '{}' }))).toThrow(/x/)
  })
})

describe('CI wiring', () => {
  const ci = read('.github/workflows/ci.yml')
  const auditJob = ci.slice(ci.indexOf('\n  audit:\n'), ci.indexOf('\n  e2e:\n'))

  test('the audit job runs the every-tree script and no longer a root-only bun audit', () => {
    expect(auditJob).toContain('bun scripts/ci/audit-dependency-trees.ts')
    expect(auditJob).not.toMatch(/^\s*bun audit/m)
    expect(auditJob).not.toContain('continue-on-error')
  })

  test('severity and the allowlist are applied by audit-policy, never relaxed on the bun command line', () => {
    const script = read('scripts/ci/audit-dependency-trees.ts')
    expect(script).not.toMatch(/--audit-level/)
    expect(script).not.toMatch(/--ignore/)
    expect(script).toContain("'--json'")
    expect(script).toContain("'--prod'")
  })

  test('the PR/queue audit job reads this change from git, loads the tracking issues and may read issues', () => {
    expect(auditJob).toContain('--deps-changed=git')
    expect(auditJob).toContain('--tracking-file=')
    expect(auditJob).toMatch(/fetch-depth: 2/)
    expect(auditJob).toMatch(/issues: read/)
    expect(auditJob).not.toMatch(/issues: write/)
    expect(auditJob).toContain('gh_read')
  })

  test('the audit job runs for every code change, not only manifest changes, so a lapsed deadline blocks every merge', () => {
    expect(auditJob).toMatch(/if: needs\.changes\.outputs\.app == 'true' \|\| needs\.changes\.outputs\.audit == 'true'/)
  })

  describe('the scheduled audit workflow', () => {
    const wf = read('.github/workflows/audit.yml')
    test('runs daily and by hand, never on a pull request, and is the only place that writes issues', () => {
      expect(wf).toMatch(/cron: '/)
      expect(wf).toContain('workflow_dispatch:')
      expect(wf).not.toMatch(/^\s*pull_request/m)
      expect(wf).toMatch(/issues: write/)
      expect(wf).toContain('--sync-tracking')
      expect(wf).not.toContain('continue-on-error')
    })
  })

  describe('the scheduled security audit (#3587)', () => {
    const wf = Bun.YAML.parse(read('.github/workflows/security-audit.yml')) as {
      on: Record<'push' | 'pull_request', { paths: string[] }>
      jobs: Record<string, { permissions: Record<string, string>; steps: { run?: string }[] }>
    }
    const job = wf.jobs['dependency-audit']!
    const commands = job.steps.map((s) => s.run ?? '').join('\n')

    test('runs the gate’s script over every tree, not a root-only bun audit', () => {
      expect(commands).toContain('bun scripts/ci/audit-dependency-trees.ts --deps-changed=false --tracking-file=')
      expect(commands).not.toMatch(/^\s*bun audit/m)
      expect(job.permissions.issues).toBe('read')
    })

    test.each(['push', 'pull_request'] as const)('%s starts it for every tracked manifest and lockfile', (event) => {
      const globs = wf.on[event].paths.map((p) => new Bun.Glob(p))
      const inputs = tracked().filter((f) => /(^|\/)(package\.json|bun\.lock|Cargo\.toml|Cargo\.lock)$/.test(f))
      expect(inputs).toContain('sip-bridge/bun.lock')
      expect(inputs.filter((file) => !globs.some((g) => g.match(file)))).toEqual([])
    })
  })

  const auditRe = (() => {
    const m = /^AUDIT_RE='(.*)'$/m.exec(read('.github/scripts/detect-changed-platforms.sh'))
    if (!m?.[1]) throw new Error('AUDIT_RE not found in detect-changed-platforms.sh')
    return new RegExp(m[1])
  })()

  test.each([
    'package.json',
    'bun.lock',
    'signal-notifier/package.json',
    'signal-notifier/bun.lock',
    'sip-bridge/package.json',
    'sip-bridge/bun.lock',
    'apps/worker/package.json',
    'newcar/package-lock.json',
    '.github/ci/audit-allowlist.txt',
    'scripts/ci/audit-dependency-trees.ts',
    'scripts/ci/audit-policy.ts',
    'scripts/ci/audit-tracking.ts',
    'scripts/ci/audit-ecosystems.ts',
    'deny.toml',
    'packages/crypto/.cargo/audit.toml',
    'scripts/ci/kotlin-sast/overrides.txt',
    'newcar/Cargo.lock',
    'newcar/Cargo.toml',
    'newcar/Gemfile.lock',
    'newcar/Package.resolved',
    'newcar/requirements.txt',
    // Lockfile types nothing audits: the gate refuses them, so their own PR has to run it (under
    // site/ such a file is otherwise "docs only").
    'site/go.sum',
    'site/uv.lock',
    'site/Podfile.lock',
    'site/poetry.lock',
    'site/gradle.lockfile',
    'site/requirements-dev.txt',
    'site/deno.lock',
    'site/.terraform.lock.hcl',
    'site/packages.lock.json',
    'site/gradle/verification-metadata.xml',
  ])('a change to %s triggers the audit', (file) => {
    expect(auditRe.test(file)).toBe(true)
  })

  test('the path filter carries the whole lockfile pattern the gate uses', () => {
    expect(auditRe.source.replaceAll('\\/', '/')).toContain(LOCKFILE_RE.source.replaceAll('\\/', '/').replace(/\$$/, ''))
  })

  test('the path filter script reports audit=true for a new lockfile under site/ alone', () => {
    const r = spawnSync('bash', ['.github/scripts/detect-changed-platforms.sh'], { cwd: ROOT, input: 'site/go.sum\n', encoding: 'utf8' })
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/^audit=true$/m)
  })

  test.each(['README.md', 'signal-notifier/src/index.ts', 'docs/package.json.md', 'apps/worker/app.ts', 'site/src/package.jsonx'])(
    'a change to %s does not',
    (file) => {
      expect(auditRe.test(file)).toBe(false)
    },
  )
})
