// @suite: repo
// The scheduled audit's tracking-issue lifecycle (#3796): open one issue per tooling-only
// high advisory, keep it current, reopen it if someone closes it while the advisory is still
// there (closing must not restart the 7-day clock), and close it once the advisory is gone.
// `planSync` is pure; the `gh` calls that carry its plan out are the thin shell around it.
import { describe, expect, test } from 'bun:test'
import { classify, type Advisory } from './audit-policy'
import { planSync, renderIssueBody, trackingTitle, type SyncIssue } from './audit-tracking'

const NOW = new Date('2026-12-18T12:00:00Z')
const adv = (pkg: string, ghsa: string, severity: Advisory['severity'], tree = '.'): Advisory => ({
  tree,
  pkg,
  ghsa,
  severity,
  title: `${pkg} flaw`,
  url: `https://github.com/advisories/${ghsa}`,
  range: '<2.0.0',
})
const VITE = adv('vite', 'GHSA-aaaa-aaaa-aaaa', 'high')
const issue = (over: Partial<SyncIssue> = {}): SyncIssue => ({
  number: 40,
  ghsa: VITE.ghsa,
  state: 'open',
  createdAt: '2026-12-15T00:00:00Z',
  body: '',
  ...over,
})
const plan = (all: Advisory[], prod: Advisory[], existing: SyncIssue[], allow: string[] = []) =>
  planSync({ findings: classify(all, prod), allowlist: new Set(allow), existing, now: NOW })

describe('planSync', () => {
  test('a tooling-only high with no issue opens one, titled with the advisory id', () => {
    const actions = plan([VITE], [], [])
    expect(actions).toHaveLength(1)
    const a = actions[0]
    expect(a?.kind).toBe('create')
    if (a?.kind !== 'create') throw new Error('unreachable')
    expect(a.title).toBe(trackingTitle(VITE.ghsa))
    expect(a.title).toContain('GHSA-aaaa-aaaa-aaaa')
    expect(a.body).toContain('2026-12-25')
  })

  test('one issue per advisory even when several packages and trees carry it', () => {
    const actions = plan([VITE, adv('vite', VITE.ghsa, 'high', 'site'), adv('other', VITE.ghsa, 'high')], [], [])
    expect(actions.filter((a) => a.kind === 'create')).toHaveLength(1)
    const body = actions.find((a) => a.kind === 'create')
    expect(body?.kind === 'create' && body.body).toContain('site')
  })

  test('production and critical findings are not tracked — they block directly', () => {
    const prod = adv('lib', 'GHSA-bbbb-bbbb-bbbb', 'high')
    const crit = adv('tool', 'GHSA-cccc-cccc-cccc', 'critical')
    expect(plan([prod, crit], [prod], [])).toEqual([])
  })

  test('moderate findings and allowlisted advisories are not tracked', () => {
    expect(plan([adv('m', 'GHSA-dddd-dddd-dddd', 'moderate')], [], [])).toEqual([])
    expect(plan([VITE], [], [], [VITE.ghsa])).toEqual([])
  })

  test('an existing open issue with a current body is left alone', () => {
    const body = renderIssueBody(VITE.ghsa, [{ ...VITE, scope: 'tooling' }], new Date('2026-12-22T00:00:00Z'))
    expect(plan([VITE], [], [issue({ body })])).toEqual([])
  })

  test('an existing open issue with a stale body is updated, never recreated', () => {
    const actions = plan([VITE], [], [issue({ body: 'old' })])
    expect(actions.map((a) => a.kind)).toEqual(['update'])
  })

  test('an issue closed by hand while the advisory persists is reopened — same issue, same clock', () => {
    const actions = plan([VITE], [], [issue({ state: 'closed' })])
    expect(actions.map((a) => a.kind)).toEqual(['reopen'])
    expect(actions[0]).toMatchObject({ number: 40 })
  })

  test('an open issue whose advisory is gone is closed as fixed', () => {
    const actions = plan([], [], [issue()])
    expect(actions).toEqual([{ kind: 'close', number: 40, ghsa: VITE.ghsa, why: 'fixed' }])
  })

  test('an open issue whose advisory became production is closed as escalated, not fixed', () => {
    const actions = plan([VITE], [VITE], [issue()])
    expect(actions).toEqual([{ kind: 'close', number: 40, ghsa: VITE.ghsa, why: 'now-blocks-directly' }])
  })

  test('an already-closed issue for a gone advisory needs nothing', () => {
    expect(plan([], [], [issue({ state: 'closed' })])).toEqual([])
  })

  test('the oldest issue is the one kept when duplicates exist', () => {
    const body = renderIssueBody(VITE.ghsa, [{ ...VITE, scope: 'tooling' }], new Date('2026-12-22T00:00:00Z'))
    const actions = plan([VITE], [], [issue({ number: 50, createdAt: '2026-12-17T00:00:00Z', body }), issue({ number: 40, body })])
    expect(actions).toEqual([])
  })
})
