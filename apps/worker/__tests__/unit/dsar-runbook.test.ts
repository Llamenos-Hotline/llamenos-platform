/**
 * dsar-runbook (#2188): the DSAR runbook is the operator's only answer to an
 * Art. 15 request, so it has to stay in step with what the server holds.
 *
 * Two things fail here:
 *   - the Operator Handbook stops linking to `docs/runbooks/dsar.md` (or the link
 *     stops resolving), so an operator following the handbook never finds it;
 *   - the runbook's table-by-table map drifts from `TABLE_LIFETIMES`: a table
 *     with no row (a new table that nobody classified), a row for a table that
 *     no longer exists, a row that states a different lifetime than the code, or
 *     a row that does not say who can read it.
 *
 * It runs in the worker unit suite. To see it bite, delete the link in
 * `docs/OPERATOR_HANDBOOK.md` section 7.10, or add a table to
 * `retention-lifetimes.ts` without a row in the runbook.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TABLE_LIFETIMES, type Lifetime } from '../../services/retention-lifetimes'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const HANDBOOK_PATH = resolve(REPO_ROOT, 'docs/OPERATOR_HANDBOOK.md')
const RUNBOOK_PATH = resolve(REPO_ROOT, 'docs/runbooks/dsar.md')
const RUNBOOK_LINK_TARGET = 'runbooks/dsar.md'

/** The relative targets of every Markdown link in a document, anchors stripped. */
export function linkTargets(markdown: string): string[] {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1].split('#')[0])
}

/** The one string the runbook uses for a lifetime, derived from the code's. */
export function lifetimeLabel(lifetime: Lifetime): string {
  switch (lifetime.kind) {
    case 'category':
      return `category:${lifetime.category}`
    case 'owned':
      return `owned:${lifetime.by}`
    default:
      return lifetime.kind
  }
}

interface MapRow {
  table: string
  lifetime: string
  person: string
  notes: string
}

/** Rows of the form: | `table` | lifetime | person | class and notes |. */
export function mapRows(runbook: string): MapRow[] {
  const rows: MapRow[] = []
  for (const line of runbook.split('\n')) {
    const m = line.match(/^\| `([a-z0-9_]+)` \| ([^|]+) \| ([^|]+) \| (.+) \|$/)
    if (m) rows.push({ table: m[1], lifetime: m[2].trim(), person: m[3].trim(), notes: m[4] })
  }
  return rows
}

const handbook = readFileSync(HANDBOOK_PATH, 'utf8')
const runbook = readFileSync(RUNBOOK_PATH, 'utf8')

describe('dsar-runbook: the handbook links to it', () => {
  it('the runbook exists', () => {
    expect(existsSync(RUNBOOK_PATH)).toBe(true)
  })

  it('the Operator Handbook links to it, and the link resolves', () => {
    const targets = linkTargets(handbook).filter((t) => t === RUNBOOK_LINK_TARGET)
    expect(targets, 'docs/OPERATOR_HANDBOOK.md must link to runbooks/dsar.md').not.toEqual([])
    expect(existsSync(resolve(dirname(HANDBOOK_PATH), RUNBOOK_LINK_TARGET))).toBe(true)
  })

  it('fails when the link is missing (the check itself is live)', () => {
    const withoutLink = handbook.replaceAll(`](${RUNBOOK_LINK_TARGET}`, '](#removed')
    expect(linkTargets(withoutLink)).not.toContain(RUNBOOK_LINK_TARGET)
  })
})

describe('dsar-runbook: the table map matches the retention lifetimes', () => {
  const rows = mapRows(runbook)

  it('every table the server holds has a row', () => {
    const mapped = new Set(rows.map((r) => r.table))
    expect(Object.keys(TABLE_LIFETIMES).filter((t) => !mapped.has(t))).toEqual([])
  })

  it('no row names a table that does not exist', () => {
    expect(rows.map((r) => r.table).filter((t) => !(t in TABLE_LIFETIMES))).toEqual([])
  })

  it('no table has two rows', () => {
    const seen = new Set<string>()
    const dupes = rows.map((r) => r.table).filter((t) => seen.size === seen.add(t).size)
    expect(dupes).toEqual([])
  })

  it('every row states the lifetime the code declares', () => {
    const wrong = rows
      .filter((r) => r.table in TABLE_LIFETIMES)
      .filter((r) => r.lifetime !== lifetimeLabel(TABLE_LIFETIMES[r.table]))
      .map((r) => `${r.table}: runbook says ${r.lifetime}, code says ${lifetimeLabel(TABLE_LIFETIMES[r.table])}`)
    expect(wrong).toEqual([])
  })

  it('every row says whether it holds data about a volunteer, a caller, or neither', () => {
    const bad = rows.filter((r) => !/^(n|V|C|V, C)$/.test(r.person)).map((r) => `${r.table}: "${r.person}"`)
    expect(bad).toEqual([])
  })

  it('every row says who can read it (a class from the runbook, in bold)', () => {
    const bad = rows.filter((r) => !/\*\*[REKDP]\*\*/.test(r.notes)).map((r) => r.table)
    expect(bad).toEqual([])
  })
})

describe('dsar-runbook: what it must not promise', () => {
  it('says there is no export feature and that caller erasure is not available', () => {
    expect(runbook).toContain('There is no data-export feature')
    expect(runbook).toContain('Caller erasure is not available')
  })
})
