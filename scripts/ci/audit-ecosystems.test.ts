// @suite: repo
// Rust, Ruby, Python and Swift advisories gate merges like Bun ones (#3921). Scanner output is
// stubbed with the shapes cargo-deny 0.20.2 and osv-scanner 2.7.1 print; nothing here touches
// the network. Under test: no lockfile of any type escapes, unreadable output fails closed, and
// each finding reaches audit-policy.ts with the severity and scope that give the right verdict.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { allowlistIds, introduces, planTrees } from './audit-dependency-trees'
import { auditLocks, LOCKFILE_RE, EXEMPT_LOCKFILES, parseCargoDeny, parseOsvJson, planLockfiles } from './audit-ecosystems'
import { AuditUnreadableError, MANIFEST_RE, classify, decide, parseTracking } from './audit-policy'

const ROOT = join(import.meta.dir, '..', '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const tracked = (): string[] => {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  expect(r.status).toBe(0)
  return r.stdout.split('\0').filter(Boolean)
}

describe('every tracked lockfile is audited or has a recorded reason', () => {
  const files = tracked()
  const locks = planLockfiles(files, read)

  test('the real repo plan is sound', () => {
    expect(locks.problems).toEqual([])
    const named = (re: RegExp) => files.filter((f) => re.test(f)).sort()
    expect(locks.cargo).toEqual(named(/(^|\/)Cargo\.lock$/).map((f) => dirname(f)))
    expect(locks.cargo.length).toBeGreaterThan(0)
    expect(locks.osv).toEqual(named(/(^|\/)(Gemfile\.lock|Package\.resolved|requirements\.txt)$/))
    expect(locks.osv.length).toBeGreaterThan(0)
  })

  test('nothing that looks like a lockfile falls between the two plans', () => {
    const bunTrees = planTrees(files, read).trees
    const audited = new Set([
      ...locks.osv,
      ...locks.cargo.map((d) => `${d}/Cargo.lock`),
      ...bunTrees.map((t) => (t === '.' ? 'bun.lock' : `${t}/bun.lock`)),
      ...EXEMPT_LOCKFILES.keys(),
    ])
    expect(files.filter((f) => LOCKFILE_RE.test(f) && !audited.has(f))).toEqual([])
  })

  test.each([
    'apps/ios/Podfile.lock',
    'tools/go.sum',
    'tools/uv.lock',
    'tools/poetry.lock',
    'tools/composer.lock',
    'tools/other.lockb',
    'tools/deno.lock',
    'tools/flake.lock',
    'tools/gradle.lockfile',
    'apps/android/gradle/verification-metadata.xml',
    'deploy/tofu/.terraform.lock.hcl',
    'deploy/helm/llamenos/Chart.lock',
    'tools/Pipfile.lock',
    'tools/packages.lock.json',
    'tools/requirements-dev.txt',
    'tools/requirements.yml',
  ])('a new unaudited %s fails the guard', (file) => {
    expect(planLockfiles([file], () => '').problems.join('\n')).toContain(file)
  })

  test('manifests and prose are not lockfiles', () => {
    expect(planLockfiles(['x/requirements.in', 'docs/m1-user-testing-requirements.md', 'x/Cargo.toml'], () => '').problems).toEqual([])
  })

  test('a Swift pin with no version needs a recorded reason; a versioned one is scanned', () => {
    const resolved = (pins: unknown) => () => JSON.stringify({ pins, version: 2 })
    const plan = (pins: unknown) => planLockfiles(['x/Package.resolved'], resolved(pins)).problems
    expect(plan([{ identity: 'swift-nio', state: { version: '2.0.0' } }])).toEqual([])
    expect(plan([{ identity: 'linphone-sdk-swift-ios', state: { revision: 'abc' } }])).toEqual([])
    expect(plan([{ identity: 'something-new', state: { revision: 'abc' } }])[0]).toContain('something-new')
    expect(planLockfiles(['x/Package.resolved'], () => '{}').problems).toHaveLength(1)
  })
})

const deny = (errors: unknown[], count = errors.length): string =>
  [
    ...errors.map((fields) => JSON.stringify({ type: 'diagnostic', fields })),
    JSON.stringify({ type: 'summary', fields: { advisories: { errors: count, warnings: 0, notes: 0, helps: 0 } } }),
  ].join('\n')

const crateError = (name: string, id: string, informational: string | null = null) => ({
  severity: 'error',
  code: informational ?? 'vulnerability',
  advisory: { id, title: `${name} issue`, informational },
  graphs: [{ Krate: { name, version: '1.0.0' } }],
})

describe('parseCargoDeny', () => {
  test('a vulnerability is `high`; an informational advisory is a notice', () => {
    const out = parseCargoDeny(deny([crateError('time', 'RUSTSEC-2020-0071'), crateError('basic-toml', 'RUSTSEC-2026-0374', 'unmaintained')]), 'x')
    expect(out.advisories).toMatchObject([{ pkg: 'time', ghsa: 'RUSTSEC-2020-0071', severity: 'high', range: '1.0.0', tree: 'x' }])
    expect(out.notices).toMatchObject([{ pkg: 'basic-toml', id: 'RUSTSEC-2026-0374', kind: 'unmaintained' }])
  })

  test('a clean run is a summary with no errors, and ignored advisories are not errors', () => {
    const note = JSON.stringify({ type: 'diagnostic', fields: { severity: 'note', code: 'vulnerability' } })
    expect(parseCargoDeny(`${note}\n${deny([])}`, '.')).toEqual({ advisories: [], notices: [] })
  })

  test('a stale lockfile says how to fix it', () => {
    const log = JSON.stringify({ type: 'log', fields: { level: 'ERROR', message: 'cannot update the lock file because --locked was passed' } })
    expect(() => parseCargoDeny(log, 'apps/desktop')).toThrow(/commit the Cargo\.lock/)
  })

  test.each([
    ['empty output', ''],
    ['a cargo error with no summary (advisory db not fetched, stale lockfile)', 'error: the lock file needs to be updated'],
    ['a truncated JSON line', '{"type":"summ'],
    ['fewer errors than the summary counts', deny([], 1)],
    ['an error that names no advisory', deny([{ severity: 'error', code: 'index-failure', message: 'x' }])],
  ])('%s throws', (_name, text) => {
    expect(() => parseCargoDeny(text, '.')).toThrow(AuditUnreadableError)
  })
})

const osv = (name: string, id: string, max_severity: string): string =>
  JSON.stringify({
    results: [{ packages: [{ package: { name, version: '1.0.0' }, vulnerabilities: [{ id, summary: 's' }], groups: [{ ids: [id], aliases: [id], max_severity }] }] }],
  })

describe('parseOsvJson', () => {
  test.each([
    ['9.8', 'critical'],
    ['9.0', 'critical'],
    ['8.7', 'high'],
    ['7.0', 'high'],
    ['4.3', 'moderate'],
    ['3.7', 'low'],
    ['', 'high'],
  ])('CVSS %p is %s', (score, severity) => {
    expect(parseOsvJson(osv('rubyzip', 'GHSA-47m2-wp7j-p9vc', score), 'Gemfile.lock')[0]?.severity).toBe(severity as 'high')
  })

  test('a GHSA alias names the finding when the primary id is another database', () => {
    const text = JSON.stringify({
      results: [{ packages: [{ package: { name: 'x', version: '1' }, vulnerabilities: [], groups: [{ ids: ['PYSEC-2024-1'], aliases: ['PYSEC-2024-1', 'GHSA-AAAA-aaaa-aaaa'], max_severity: '8' }] }] }],
    })
    expect(parseOsvJson(text, 'requirements.txt')[0]?.ghsa).toBe('GHSA-aaaa-aaaa-aaaa')
  })

  test.each(['', 'No package sources found', '{}', '{"results":{}}'])('%p throws', (text) => {
    expect(() => parseOsvJson(text, 'x')).toThrow(AuditUnreadableError)
  })
})

describe('the verdict', () => {
  const plan = { cargo: ['x'], osv: ['x/Gemfile.lock', 'x/Package.resolved'], problems: [] }
  const run = (full: string, prod: string, depsChanged: boolean, gem = '{"results":[]}', swift = '{"results":[]}') => {
    const a = auditLocks(plan, (_d, prodOnly) => (prodOnly ? prod : full), (f) => (f.endsWith('.resolved') ? swift : gem))
    return decide({ findings: classify(a.all, a.prod), allowlist: new Set(), depsChanged, tracking: [], now: new Date() })
  }
  const vuln = deny([crateError('time', 'RUSTSEC-2020-0071')])

  test('a shipped crate vulnerability blocks every merge, as a shipped Bun high does', () => {
    expect(run(vuln, vuln, false).blocks[0]?.reason).toBe('production-high')
  })

  test('a dev-only crate vulnerability blocks a dependency change and is tracked on an unrelated one', () => {
    expect(run(vuln, deny([]), true).blocks[0]?.reason).toBe('tooling-high-dependency-change')
    const unrelated = run(vuln, deny([]), false)
    expect(unrelated.blocked).toBe(false)
    expect(unrelated.warnings[0]?.reason).toBe('tooling-high-untracked')
  })

  test('a gem is tooling and a Swift package ships', () => {
    const gem = osv('rubyzip', 'GHSA-47m2-wp7j-p9vc', '8.7')
    expect(run(deny([]), deny([]), false, gem).blocked).toBe(false)
    expect(run(deny([]), deny([]), false, undefined, gem).blocks[0]?.reason).toBe('production-high')
  })

  test('a RustSec id can be tracked, so its deadline is read back', () => {
    const line = JSON.stringify({ number: 1, title: 'Dependency advisory RUSTSEC-2020-0071 (tooling-only, high): fix', created_at: '2026-01-01T00:00:00Z' })
    expect(parseTracking(line)[0]?.ghsa).toBe('RUSTSEC-2020-0071')
    expect(allowlistIds('RUSTSEC-2020-0071  # why')).toEqual(['RUSTSEC-2020-0071'])
  })
})

describe('a notice blocks only the change that introduces the crate', () => {
  const lock = '[[package]]\nname = "basic-toml"\nversion = "0.1.10"\n'
  const n = { tree: 'x', pkg: 'basic-toml' }

  test('already locked before this change: no; new, or a new lockfile: yes', () => {
    expect(introduces(n, 'git', () => lock)).toBe(false)
    expect(introduces(n, 'git', () => '')).toBe(true)
    expect(introduces(n, 'git', () => null)).toBe(true)
  })

  test('--deps-changed=false never blocks, true is the strict reading', () => {
    expect(introduces(n, 'false', () => null)).toBe(false)
    expect(introduces(n, 'true', () => lock)).toBe(true)
  })
})

describe('CI wiring', () => {
  const tool = /tool: (cargo-deny@[\d.]+),(osv-scanner@[\d.]+)/
  const pins = (wf: string): string[] => tool.exec(read(`.github/workflows/${wf}`))?.slice(1) ?? []

  test('the gate and the scheduled audit install the same pinned scanners, the same cargo-deny as the daily job', () => {
    expect(pins('ci.yml')).toHaveLength(2)
    expect(pins('audit.yml')).toEqual(pins('ci.yml'))
    expect(read('.github/workflows/security-audit.yml')).toContain(`tool: ${pins('ci.yml')[0]}`)
  })

  test.each(['x/Cargo.lock', 'x/Cargo.toml', 'x/Gemfile.lock', 'x/Gemfile', 'x/Package.resolved', 'x/requirements.txt'])(
    'a change to %s is a dependency change',
    (file) => {
      expect(MANIFEST_RE.test(file)).toBe(true)
    },
  )
})
