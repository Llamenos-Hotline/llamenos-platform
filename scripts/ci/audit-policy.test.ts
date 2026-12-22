// @suite: repo
// The dependency-audit scope policy (#3796). `bun audit` output is stubbed; nothing here
// touches the network. The rules under test:
//
//   1. shipped code (everything `bun audit --prod` reaches — the server runtime AND the
//      client runtime libraries bundled into the apps) blocks every merge at high+;
//   2. tooling-only: critical blocks every merge; high blocks only a PR that changes a
//      manifest or lockfile; otherwise it is tracked with a 7-day deadline and blocks
//      every merge once that deadline has passed;
//   3. the dated allowlist applies to both scopes;
//   4. anything unreadable fails CLOSED, and never downgrades a production finding.
import { describe, expect, test } from 'bun:test'
import {
  AuditUnreadableError,
  DEADLINE_DAYS,
  classify,
  decide,
  deadlineOf,
  parseAllowlist,
  parseAuditJson,
  parseTracking,
  renderVerdict,
  type Advisory,
  type TrackingRecord,
} from './audit-policy'

const NOW = new Date('2026-12-18T12:00:00Z')
const day = (n: number): string => new Date(NOW.getTime() + n * 86_400_000).toISOString()

const adv = (pkg: string, ghsa: string, severity: Advisory['severity'], tree = '.'): Advisory => ({
  tree,
  pkg,
  ghsa,
  severity,
  title: `${pkg} advisory`,
  url: `https://github.com/advisories/${ghsa}`,
  range: '<9.9.9',
})

const json = (entries: Record<string, { ghsa: string; severity: string }[]>): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(entries).map(([pkg, list]) => [
        pkg,
        list.map((a, i) => ({
          id: 1000 + i,
          url: `https://github.com/advisories/${a.ghsa}`,
          title: `${pkg} issue`,
          severity: a.severity,
          vulnerable_versions: '<1.0.0',
          cwe: [],
          cvss: { score: 7.5, vectorString: 'x' },
        })),
      ]),
    ),
  )

const track = (ghsa: string, createdAt: string, state: 'open' | 'closed' = 'open'): TrackingRecord => ({
  ghsa,
  createdAt,
  state,
  number: 4000,
})

const run = (
  all: Advisory[],
  prod: Advisory[],
  opts: { depsChanged?: boolean; tracking?: readonly TrackingRecord[] | null; allow?: string[] } = {},
) =>
  decide({
    findings: classify(all, prod),
    allowlist: new Set(opts.allow ?? []),
    depsChanged: opts.depsChanged ?? false,
    tracking: opts.tracking === undefined ? [] : opts.tracking,
    now: NOW,
  })

const VITE = adv('vite', 'GHSA-aaaa-aaaa-aaaa', 'high')
const REACT_LIB = adv('some-client-lib', 'GHSA-bbbb-bbbb-bbbb', 'high')

describe('parseAuditJson — unreadable evidence fails closed', () => {
  test('an empty object is a real "no advisories" answer', () => {
    expect(parseAuditJson('{}', '.')).toEqual([])
  })

  test('advisories are flattened with their GHSA id taken from the advisory URL', () => {
    const out = parseAuditJson(json({ vite: [{ ghsa: 'GHSA-aaaa-aaaa-aaaa', severity: 'high' }] }), 'site')
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ tree: 'site', pkg: 'vite', ghsa: 'GHSA-aaaa-aaaa-aaaa', severity: 'high' })
  })

  test.each([
    ['empty output (bun audit could not reach the registry)', ''],
    ['whitespace only', '  \n'],
    ['bun audit error text', 'error: ConnectionRefused fetching advisories'],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['a package whose advisories are not a list', '{"vite":{"id":1}}'],
    ['an advisory with no GHSA id in its URL', json({ vite: [{ ghsa: 'CVE-2026-1', severity: 'high' }] })],
    ['an unknown severity', json({ vite: [{ ghsa: 'GHSA-aaaa-aaaa-aaaa', severity: 'severe' }] })],
    ['a missing severity', '{"vite":[{"url":"https://github.com/advisories/GHSA-aaaa-aaaa-aaaa","title":"t"}]}'],
  ])('%s throws', (_name, text) => {
    expect(() => parseAuditJson(text, '.')).toThrow(AuditUnreadableError)
  })

  test('the error names the tree so a reviewer can see which audit was unreadable', () => {
    expect(() => parseAuditJson('', 'signal-notifier')).toThrow(/signal-notifier/)
  })
})

describe('classify — scope comes from `bun audit --prod`', () => {
  test('an advisory the production audit also reports is production', () => {
    const [f] = classify([REACT_LIB], [REACT_LIB])
    expect(f?.scope).toBe('production')
  })

  test('an advisory only the full audit reports is tooling', () => {
    const [f] = classify([VITE], [])
    expect(f?.scope).toBe('tooling')
  })

  test('a client runtime library is classed production even though a tooling copy exists too', () => {
    // the same advisory against the same package reached by both closures: the
    // conservative reading wins, so tooling can never launder a shipped library.
    const out = classify([REACT_LIB, { ...REACT_LIB, tree: 'site' }], [REACT_LIB])
    expect(out.map((f) => f.scope)).toEqual(['production', 'production'])
  })

  test('a production finding the full audit somehow omitted is still reported, never dropped', () => {
    const out = classify([], [REACT_LIB])
    expect(out).toHaveLength(1)
    expect(out[0]?.scope).toBe('production')
  })

  test('the same advisory in another tree does not inherit production scope from a different package', () => {
    const out = classify([VITE, adv('other', 'GHSA-aaaa-aaaa-aaaa', 'high')], [adv('other', 'GHSA-aaaa-aaaa-aaaa', 'high')])
    expect(out.find((f) => f.pkg === 'vite')?.scope).toBe('tooling')
    expect(out.find((f) => f.pkg === 'other')?.scope).toBe('production')
  })
})

describe('decide — production scope', () => {
  test.each(['high', 'critical'] as const)('a production %s blocks an unrelated PR', (severity) => {
    const v = run([{ ...REACT_LIB, severity }], [{ ...REACT_LIB, severity }])
    expect(v.blocked).toBe(true)
    expect(v.blocks[0]?.reason).toBe(severity === 'high' ? 'production-high' : 'production-critical')
  })

  test('a production high blocks a PR that changes dependencies too', () => {
    expect(run([REACT_LIB], [REACT_LIB], { depsChanged: true }).blocked).toBe(true)
  })

  test('moderate and low never block', () => {
    const m = adv('x', 'GHSA-cccc-cccc-cccc', 'moderate')
    const l = adv('y', 'GHSA-dddd-dddd-dddd', 'low')
    expect(run([m, l], [m, l]).blocked).toBe(false)
  })

  test('a production high is not softened by a tracking issue with time left', () => {
    const v = run([REACT_LIB], [REACT_LIB], { tracking: [track(REACT_LIB.ghsa, day(-1))] })
    expect(v.blocked).toBe(true)
  })
})

describe('decide — tooling-only scope', () => {
  test('a tooling high passes a PR that changes no dependency', () => {
    const v = run([VITE], [], { depsChanged: false })
    expect(v.blocked).toBe(false)
    expect(v.warnings.map((w) => w.reason)).toContain('tooling-high-untracked')
  })

  test('a tooling high blocks a PR that changes a manifest or lockfile', () => {
    const v = run([VITE], [], { depsChanged: true })
    expect(v.blocked).toBe(true)
    expect(v.blocks[0]?.reason).toBe('tooling-high-dependency-change')
  })

  test('a tooling critical blocks even an unrelated PR', () => {
    const crit = { ...VITE, severity: 'critical' as const }
    const v = run([crit], [], { depsChanged: false })
    expect(v.blocked).toBe(true)
    expect(v.blocks[0]?.reason).toBe('tooling-critical')
  })

  test('a tooling high inside its deadline passes and says how long is left', () => {
    const v = run([VITE], [], { tracking: [track(VITE.ghsa, day(-2))] })
    expect(v.blocked).toBe(false)
    const w = v.warnings.find((x) => x.reason === 'tooling-high-tracked')
    expect(w?.detail).toContain('5 day(s)')
  })

  test('an overdue tooling advisory blocks every merge, unrelated or not', () => {
    const v = run([VITE], [], { tracking: [track(VITE.ghsa, day(-(DEADLINE_DAYS + 1)))] })
    expect(v.blocked).toBe(true)
    expect(v.blocks[0]?.reason).toBe('tooling-high-overdue')
  })

  test('the deadline is exactly seven days after the tracking issue was opened', () => {
    expect(DEADLINE_DAYS).toBe(7)
    const opened = '2026-12-01T00:00:00Z'
    expect(deadlineOf(track('GHSA-aaaa-aaaa-aaaa', opened)).toISOString()).toBe('2026-12-08T00:00:00.000Z')
    const at = (iso: string) =>
      decide({
        findings: classify([VITE], []),
        allowlist: new Set(),
        depsChanged: false,
        tracking: [track(VITE.ghsa, opened)],
        now: new Date(iso),
      })
    expect(at('2026-12-08T00:00:00Z').blocked).toBe(false)
    expect(at('2026-12-08T00:00:01Z').blocked).toBe(true)
  })

  test('a manually closed tracking issue does not stop the clock', () => {
    const v = run([VITE], [], { tracking: [track(VITE.ghsa, day(-10), 'closed')] })
    expect(v.blocks[0]?.reason).toBe('tooling-high-overdue')
  })

  test('a tracking issue for a different advisory does not cover this one', () => {
    const v = run([VITE], [], { tracking: [track('GHSA-zzzz-zzzz-zzzz', day(-30))] })
    expect(v.blocked).toBe(false)
    expect(v.warnings.map((w) => w.reason)).toContain('tooling-high-untracked')
  })

  test('unreadable tracking blocks when a tooling high needs it (fail closed)', () => {
    const v = run([VITE], [], { tracking: null })
    expect(v.blocked).toBe(true)
    expect(v.blocks[0]?.reason).toBe('tracking-unreadable')
  })

  test('unreadable tracking is irrelevant when nothing needs it', () => {
    expect(run([], [], { tracking: null }).blocked).toBe(false)
    expect(run([VITE], [], { tracking: null, depsChanged: true }).blocks[0]?.reason).toBe('tooling-high-dependency-change')
  })
})

describe('decide — the allowlist applies to both scopes', () => {
  test('an allowlisted production high does not block', () => {
    expect(run([REACT_LIB], [REACT_LIB], { allow: [REACT_LIB.ghsa] }).blocked).toBe(false)
  })

  test('an allowlisted tooling high neither blocks a dependency PR nor needs tracking', () => {
    const v = run([VITE], [], { allow: [VITE.ghsa], depsChanged: true })
    expect(v.blocked).toBe(false)
    expect(v.allowlisted).toHaveLength(1)
    expect(v.warnings).toEqual([])
  })

  test('an allowlisted tooling critical does not block', () => {
    expect(run([{ ...VITE, severity: 'critical' }], [], { allow: [VITE.ghsa] }).blocked).toBe(false)
  })

  test('the allowlist matches the GHSA id case-insensitively but never a package name', () => {
    expect(run([VITE], [], { allow: ['ghsa-aaaa-aaaa-aaaa'], depsChanged: true }).blocked).toBe(false)
    expect(run([VITE], [], { allow: ['vite'], depsChanged: true }).blocked).toBe(true)
  })
})

describe('parseAllowlist — an entry mutes only while its date holds', () => {
  const entry = (id: string, tail: string) => `${id}  ${tail}`
  const ID = 'GHSA-aaaa-aaaa-aaaa'

  test('a dated, justified entry mutes through its last day', () => {
    const { ids, problems } = parseAllowlist(`# comment\n\n${entry(ID, '# added by x — why [expires 2026-12-18]')}\n`, NOW)
    expect([...ids]).toEqual([ID])
    expect(problems).toEqual([])
  })

  test.each([
    ['expired the day before', '# why [expires 2026-12-17]', 'expired on 2026-12-17'],
    ['no expiry', '# why', 'expires YYYY-MM-DD'],
    ['no reason', '# [expires 2027-01-01]', 'expires YYYY-MM-DD'],
    ['no comment at all', '', 'expires YYYY-MM-DD'],
    ['a date that does not exist', '# why [expires 2027-02-30]', 'not a real date'],
    ['text after the marker', '# why [expires 2027-01-01] later', 'expires YYYY-MM-DD'],
  ])('%s: mutes nothing and is a problem', (_name, tail, message) => {
    const { ids, problems } = parseAllowlist(entry(ID, tail), NOW)
    expect([...ids]).toEqual([])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain(ID)
    expect(problems[0]).toContain(message)
  })

  test('an entry may run at most 30 days out', () => {
    expect(parseAllowlist(entry(ID, '# why [expires 2027-01-17]'), NOW).problems).toEqual([])
    const { ids, problems } = parseAllowlist(entry(ID, '# why [expires 2027-01-18]'), NOW)
    expect([...ids]).toEqual([])
    expect(problems[0]).toContain('more than 30 days out')
  })

  test('one lapsed entry does not take a live one with it', () => {
    const text = `${entry(ID, '# why [expires 2026-01-01]')}\n${entry('RUSTSEC-2026-0001', '# why [expires 2027-01-01]')}`
    expect([...parseAllowlist(text, NOW).ids]).toEqual(['RUSTSEC-2026-0001'])
  })
})

describe('parseTracking', () => {
  const issue = (title: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ number: 5, title, state: 'open', created_at: '2026-12-10T00:00:00Z', ...extra })

  test('reads newline-delimited issue objects and takes the advisory from the title', () => {
    const text = [
      issue('Dependency advisory GHSA-aaaa-aaaa-aaaa (tooling-only, high)'),
      issue('Dependency advisory GHSA-bbbb-bbbb-bbbb (tooling-only, high)', { state: 'closed', number: 6 }),
    ].join('\n')
    expect(parseTracking(text).map((r) => [r.ghsa, r.state, r.number])).toEqual([
      ['GHSA-aaaa-aaaa-aaaa', 'open', 5],
      ['GHSA-bbbb-bbbb-bbbb', 'closed', 6],
    ])
  })

  test('an empty answer is zero issues, not an error', () => {
    expect(parseTracking('')).toEqual([])
  })

  test('a pull request carrying the label is not a tracking issue', () => {
    const text = issue('Dependency advisory GHSA-aaaa-aaaa-aaaa', { pull_request: {} })
    expect(parseTracking(text)).toEqual([])
  })

  test('an issue with the label but no advisory id fails closed', () => {
    expect(() => parseTracking(issue('some other title'))).toThrow(AuditUnreadableError)
  })

  test('garbage and a missing creation date fail closed', () => {
    expect(() => parseTracking('<html>502</html>')).toThrow(AuditUnreadableError)
    expect(() => parseTracking(issue('Dependency advisory GHSA-aaaa-aaaa-aaaa', { created_at: 'soon' }))).toThrow(AuditUnreadableError)
  })

  test('when two issues name one advisory the OLDEST decides the deadline', () => {
    const text = [
      issue('Dependency advisory GHSA-aaaa-aaaa-aaaa', { created_at: '2026-12-15T00:00:00Z', number: 9 }),
      issue('Dependency advisory GHSA-aaaa-aaaa-aaaa', { created_at: '2026-12-01T00:00:00Z', number: 3 }),
    ].join('\n')
    const v = decide({
      findings: classify([VITE], []),
      allowlist: new Set(),
      depsChanged: false,
      tracking: parseTracking(text),
      now: NOW,
    })
    expect(v.blocks[0]?.reason).toBe('tooling-high-overdue')
  })
})

describe('provenance — a reviewer can tell WHY a check blocked or only tracked', () => {
  test('every block names reason, scope, severity, package, tree and advisory', () => {
    const out = renderVerdict(run([REACT_LIB], [REACT_LIB])).join('\n')
    expect(out).toContain('::error')
    for (const part of ['production-high', 'production', 'high', 'some-client-lib', 'GHSA-bbbb-bbbb-bbbb']) expect(out).toContain(part)
  })

  test('a tracked pass is a warning, not an error, and names the deadline', () => {
    const out = renderVerdict(run([VITE], [], { tracking: [track(VITE.ghsa, day(-1))] })).join('\n')
    expect(out).toContain('::warning')
    expect(out).not.toContain('::error')
    expect(out).toContain('deadline')
  })

  test('allowlisted advisories are listed, so a suppression is visible in the log', () => {
    const out = renderVerdict(run([VITE], [], { allow: [VITE.ghsa] })).join('\n')
    expect(out).toContain('allowlisted')
    expect(out).toContain('GHSA-aaaa-aaaa-aaaa')
  })
})

describe('below the blocking level', () => {
  test('a low or moderate advisory never blocks and is listed for the reviewer', () => {
    const findings = classify([adv('a', 'GHSA-aaaa-aaaa-aaaa', 'low'), adv('b', 'GHSA-bbbb-bbbb-bbbb', 'moderate')], [])
    const v = decide({ findings, allowlist: new Set(), depsChanged: true, tracking: [], now: NOW })
    expect(v.blocked).toBe(false)
    const lines = renderVerdict(v)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('below the blocking level')
    expect(lines[0]).toContain('GHSA-aaaa-aaaa-aaaa')
    expect(lines[1]).toContain('GHSA-bbbb-bbbb-bbbb')
  })
})
