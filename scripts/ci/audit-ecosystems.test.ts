// @suite: repo
// Rust, Ruby, Python, Swift and Android advisories gate merges like Bun ones (#3921, #3583). Scanner output is
// stubbed with the shapes cargo-deny 0.20.2 and osv-scanner 2.7.1 print; nothing here touches
// the network. Under test: no lockfile of any type escapes, unreadable output fails closed, and
// each finding reaches audit-policy.ts with the severity and scope that give the right verdict.
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { introduces, planTrees } from './audit-dependency-trees'
import { auditLocks, LOCKFILE_RE, EXEMPT_LOCKFILES, parseCargoDeny, parseOsvJson, planLockfiles } from './audit-ecosystems'
import { AuditUnreadableError, MANIFEST_RE, classify, decide, parseAllowlist, parseTracking } from './audit-policy'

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
    expect(locks.osv).toEqual(named(/(^|\/)(Gemfile\.lock|Package\.resolved|requirements\.txt|gradle\/verification-metadata\.xml)$/))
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
    'tools/verification-metadata.xml',
    'deploy/tofu/.terraform.lock.hcl',
    'deploy/helm/llamenos/Chart.lock',
    'tools/Pipfile.lock',
    'tools/packages.lock.json',
    'tools/requirements-dev.txt',
    'tools/requirements.yml',
  ])('a new unaudited %s fails the guard', (file) => {
    expect(planLockfiles([file], () => '').problems.join('\n')).toContain(file)
  })

  test('the Gradle checksum list is scanned', () => {
    const file = 'apps/android/gradle/verification-metadata.xml'
    expect(planLockfiles([file], () => '')).toEqual({ cargo: [], osv: [file], problems: [] })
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

// cargo-deny 0.20.2, captured: a yank is an error with a crate and no advisory; a crate it could
// not look up in the registry index is only a warning.
const yankedError = {
  severity: 'error',
  code: 'yanked',
  message: 'detected yanked crate (try `cargo update -p sha2`)',
  graphs: [{ Krate: { name: 'sha2', version: '0.11.2' } }],
}
const unchecked = JSON.stringify({
  type: 'diagnostic',
  fields: { severity: 'warning', code: 'index-failure', message: 'unable to check for yanked crates', graphs: [{ Krate: { name: 'sha2', version: '0.10.9' } }] },
})

describe('parseCargoDeny', () => {
  test('a yanked crate is named with the version that is locked', () => {
    const out = parseCargoDeny(deny([yankedError, crateError('time', 'RUSTSEC-2020-0071')]), 'x')
    expect(out.yanked).toEqual([{ tree: 'x', pkg: 'sha2', version: '0.11.2' }])
    expect(out.advisories).toMatchObject([{ pkg: 'time' }])
  })

  test('a crate whose yank status could not be read is not "not yanked"', () => {
    expect(() => parseCargoDeny(`${unchecked}\n${deny([])}`, 'x')).toThrow(/sha2 0\.10\.9/)
  })


  test('a vulnerability is `high`; an informational advisory is a notice', () => {
    const out = parseCargoDeny(deny([crateError('time', 'RUSTSEC-2020-0071'), crateError('basic-toml', 'RUSTSEC-2026-0374', 'unmaintained')]), 'x')
    expect(out.advisories).toMatchObject([{ pkg: 'time', ghsa: 'RUSTSEC-2020-0071', severity: 'high', range: '1.0.0', tree: 'x' }])
    expect(out.notices).toMatchObject([{ pkg: 'basic-toml', id: 'RUSTSEC-2026-0374', kind: 'unmaintained' }])
  })

  test('a clean run is a summary with no errors, and ignored advisories are not errors', () => {
    const note = JSON.stringify({ type: 'diagnostic', fields: { severity: 'note', code: 'vulnerability' } })
    expect(parseCargoDeny(`${note}\n${deny([])}`, '.')).toEqual({ advisories: [], notices: [], yanked: [] })
  })

  test('a stale lockfile says how to fix it', () => {
    const log = JSON.stringify({ type: 'log', fields: { level: 'ERROR', message: 'cannot update the lock file because --locked was passed' } })
    expect(() => parseCargoDeny(log, 'x')).toThrow(/commit the Cargo\.lock/)
  })

  test.each([
    ['empty output', ''],
    ['a cargo error with no summary (advisory db not fetched, stale lockfile)', 'error: the lock file needs to be updated'],
    ['a truncated JSON line', '{"type":"summ'],
    ['fewer errors than the summary counts', deny([], 1)],
    ['an error that names no advisory', deny([{ severity: 'error', code: 'index-cache-load-failure', message: 'x' }])],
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

/** A scan that exits as the real tool would for this output: 1 when it reports something, else 0. */
const denyRun = (output: string, status: number | null = output.includes('"severity":"error"') ? 1 : 0) => ({ status, output })
const osvRun = (output: string, status: number | null = output.includes('"groups"') ? 1 : 0) => ({ status, output })

describe('the exit code must agree with the output (a crash is not a verdict)', () => {
  const clean = deny([])
  const found = deny([crateError('time', 'RUSTSEC-2020-0071')])
  const empty = '{"results":[]}'
  const audit = (cargo: ReturnType<typeof denyRun>, gem = osvRun(empty)) =>
    auditLocks({ cargo: ['x'], osv: ['x/Gemfile.lock'], problems: [] }, () => cargo, () => gem)

  test.each([
    ['cargo-deny panics (101) after a zero-error summary', denyRun(clean, 101)],
    ['cargo-deny exits 1 and reports no error', denyRun(clean, 1)],
    ['cargo-deny is killed by a signal', denyRun(clean, null)],
    ['cargo-deny exits 0 and reports an error', denyRun(found, 0)],
  ])('%s', (_name, cargo) => {
    expect(() => audit(cargo)).toThrow(AuditUnreadableError)
  })

  test.each([
    ['osv-scanner exits 1 with no finding', osvRun(empty, 1)],
    ['osv-scanner exits 1 with a package and no advisory group', osvRun('{"results":[{"packages":[{"package":{"name":"x","version":"1"},"vulnerabilities":[],"groups":[]}]}]}', 1)],
    ['osv-scanner fails (127) after printing an empty result', osvRun(empty, 127)],
    ['osv-scanner is killed by a signal', osvRun(empty, null)],
  ])('%s', (_name, gem) => {
    expect(() => audit(denyRun(clean), gem)).toThrow(AuditUnreadableError)
  })

  test('a yanked crate reaches the verdict once, from the run over everything locked', () => {
    expect(audit(denyRun(deny([yankedError]))).yanked).toEqual([{ tree: 'x', pkg: 'sha2', version: '0.11.2' }])
  })

  test('agreeing runs pass', () => {
    expect(audit(denyRun(clean)).all).toEqual([])
    expect(audit(denyRun(found)).all).toHaveLength(1)
    expect(audit(denyRun(clean), osvRun(osv('rubyzip', 'GHSA-47m2-wp7j-p9vc', '8.7'), 1)).all).toHaveLength(1)
  })
})

describe('the verdict', () => {
  const plan = { cargo: ['x'], osv: ['x/Gemfile.lock', 'x/Package.resolved'], problems: [] }
  const run = (full: string, prod: string, depsChanged: boolean, gem = '{"results":[]}', swift = '{"results":[]}') => {
    const a = auditLocks(plan, (_d, prodOnly) => denyRun(prodOnly ? prod : full), (f) => osvRun(f.endsWith('.resolved') ? swift : gem))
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

  test('an Android dependency is judged as shipped: the checksum list does not say which ones are', () => {
    const a = auditLocks({ cargo: [], osv: ['x/gradle/verification-metadata.xml'], problems: [] }, undefined, () =>
      osvRun(osv('com.google.guava:guava', 'GHSA-47m2-wp7j-p9vc', '8.7')),
    )
    const v = decide({ findings: classify(a.all, a.prod), allowlist: new Set(), depsChanged: false, tracking: [], now: new Date() })
    expect(v.blocks[0]?.reason).toBe('production-high')
  })

  test('a RustSec id can be tracked, so its deadline is read back', () => {
    const line = JSON.stringify({ number: 1, title: 'Dependency advisory RUSTSEC-2020-0071 (tooling-only, high): fix', created_at: '2026-01-01T00:00:00Z' })
    expect(parseTracking(line)[0]?.ghsa).toBe('RUSTSEC-2020-0071')
    expect([...parseAllowlist('RUSTSEC-2020-0071  # why [expires 2026-01-31]', new Date('2026-01-01')).ids]).toEqual(['RUSTSEC-2020-0071'])
  })
})

describe('a notice blocks only the change that introduces it', () => {
  const lock = '[[package]]\nname = "lru"\nversion = "0.16.0"\n'
  const unmaintained = { tree: 'x', pkg: 'lru', version: '0.12.5', kind: 'unmaintained' }
  const unsound = { ...unmaintained, kind: 'unsound' }

  test('unmaintained is about the crate: any version already locked is not new', () => {
    expect(introduces(unmaintained, 'git', () => lock)).toBe(false)
    expect(introduces(unmaintained, 'git', () => '')).toBe(true)
    expect(introduces(unmaintained, 'git', () => null)).toBe(true)
  })

  test('unsound is about a version: adding the affected one beside a sound one is new', () => {
    expect(introduces(unsound, 'git', () => lock)).toBe(true)
    expect(introduces(unsound, 'git', () => lock.replace('0.16.0', '0.12.5'))).toBe(false)
  })

  test('--deps-changed=false never blocks, true is the strict reading', () => {
    expect(introduces(unsound, 'false', () => null)).toBe(false)
    expect(introduces(unsound, 'true', () => lock)).toBe(true)
  })

  test('the notice carries the version cargo-deny reports', () => {
    const out = parseCargoDeny(deny([crateError('lru', 'RUSTSEC-2026-0253', 'unsound')]), 'x')
    expect(out.notices).toMatchObject([{ pkg: 'lru', version: '1.0.0', kind: 'unsound' }])
  })

  test('deny.toml makes a yanked crate an error, which is all parseCargoDeny judges', () => {
    expect(read('deny.toml')).toMatch(/^yanked = "deny"$/m)
  })

  test('deny.toml reports unsound crates at any depth, not only direct dependencies', () => {
    expect(read('deny.toml')).toMatch(/^unsound = "all"$/m)
  })
})

describe('CI wiring', () => {
  const tool = /tool: (cargo-deny@[\d.]+),(osv-scanner@[\d.]+)/
  const pins = (wf: string): string[] => tool.exec(read(`.github/workflows/${wf}`))?.slice(1) ?? []

  test('the gate and both scheduled audits install the same pinned scanners, the same cargo-deny as the daily job', () => {
    expect(pins('ci.yml')).toHaveLength(2)
    expect(pins('audit.yml')).toEqual(pins('ci.yml'))
    expect(pins('security-audit.yml')).toEqual(pins('ci.yml'))
    expect(read('.github/workflows/security-audit.yml')).toContain(`tool: ${pins('ci.yml')[0]}\n`)
  })

  test.each(['x/Cargo.lock', 'x/Cargo.toml', 'x/Gemfile.lock', 'x/Gemfile', 'x/Package.resolved', 'x/requirements.txt', 'x/gradle/verification-metadata.xml'])(
    'a change to %s is a dependency change',
    (file) => {
      expect(MANIFEST_RE.test(file)).toBe(true)
    },
  )
})
