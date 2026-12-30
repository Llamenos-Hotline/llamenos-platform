#!/usr/bin/env bun
/**
 * check-migration-drift.ts — Detect Drizzle schema changes without corresponding migrations.
 *
 * Serialises the schema the source declares with drizzle-kit's programmatic API
 * and compares it with the schema the committed migrations record that they
 * build. Every structural key of the two snapshots is compared, CHECK
 * constraints, policies, row-level security, views, roles and schemas included.
 *
 * WHICH snapshot: the 3-way merge of the snapshot heads over their common
 * ancestor (scripts/lib/migration-graph.ts; one head is just the newest
 * snapshot), not any single migration's own file. A database runs the SQL of
 * every migration, so it ends up with what each branch changed since the two
 * diverged, which is that merge. After two migration PRs land independently,
 * neither one's snapshot describes the database: each lacks the other's work,
 * and that is not drift. What a head DROPPED since the ancestor is merged as a
 * removal, so it is reported. migration:order separately proves in Postgres
 * that the apply order does not matter. Snapshots that do not merge — two
 * branches changing one object differently — fail too.
 *
 * The migration SQL itself is not read here.
 *
 * Usage:
 *   bun scripts/check-migration-drift.ts          # run drift check
 *   bun scripts/check-migration-drift.ts --ci     # CI mode (also name the heads compared)
 */

import { join } from 'node:path'
import { declaredSchemaSnapshot } from './lib/drizzle-schema'
import { MigrationGraph, deepEqual, schemaBody } from './lib/migration-graph'

const CI_MODE = process.argv.includes('--ci')
const META_DIR = join('drizzle', 'migrations', 'meta')

/** drizzle-kit's record of renames for its own prompts; no part of the schema. */
const RENAME_LOG = '_meta'

/** How a diff line names a member of each map. A key missing here is still compared, under its own name. */
const LABELS: Record<string, string> = {
  tables: 'Table',
  columns: 'Column',
  indexes: 'Index',
  foreignKeys: 'Foreign key',
  compositePrimaryKeys: 'Composite primary key',
  uniqueConstraints: 'Unique constraint',
  checkConstraints: 'Check constraint',
  policies: 'Policy',
  enums: 'Enum',
  sequences: 'Sequence',
  schemas: 'Schema',
  views: 'View',
  roles: 'Role',
}

type Bag = Record<string, unknown>

const isBag = (v: unknown): v is Bag => typeof v === 'object' && v !== null && !Array.isArray(v)

const names = (a: Bag, b: Bag): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()

/** One line per difference in what two snapshots hold under `key`; `on` prefixes the object's name. */
function diffKey(key: string, built: unknown, declared: unknown, on = ''): string[] {
  if (deepEqual(built, declared)) return []
  const a = built ?? {}
  const b = declared ?? {}
  if (!isBag(a) || !isBag(b)) {
    return [`~ ${on}${key} changed: ${JSON.stringify(built)} -> ${JSON.stringify(declared)}`]
  }
  return names(a, b).flatMap((name) => {
    if (deepEqual(a[name], b[name])) return []
    const before = a[name]
    const after = b[name]
    // A table on both sides is named by what differs inside it.
    if (key === 'tables' && isBag(before) && isBag(after)) {
      return names(before, after).flatMap((k) => diffKey(k, before[k], after[k], `${name}.`))
    }
    const [sign, verb] =
      before === undefined ? ['+', 'added'] : after === undefined ? ['-', 'removed'] : ['~', 'modified']
    return [`${sign} ${LABELS[key] ?? key} ${verb}: ${on}${name}`]
  })
}

/**
 * Every difference between the schema the migrations build and the one the tree
 * declares: `+` is declared but not built, `-` built but no longer declared.
 * Every key of a snapshot is compared except its identity and the rename log,
 * so nothing drizzle records can be left out by not being listed (#3593).
 */
export function schemaDrift(built: Bag, declared: Bag): string[] {
  // As written to disk: drizzle-kit's in-memory snapshot holds `key: undefined`
  // entries that a snapshot file does not.
  const asWritten = (snapshot: Bag): Bag => schemaBody(JSON.parse(JSON.stringify(snapshot)) as Bag)
  const a = asWritten(built)
  const b = asWritten(declared)
  return names(a, b)
    .filter((key) => key !== RENAME_LOG)
    .flatMap((key) => diffKey(key, a[key], b[key]))
}

async function main() {
  // 1. The schema the source code declares
  const declared = await declaredSchemaSnapshot()

  // 2. The schema the committed migrations build (see the file header)
  const graph = MigrationGraph.load(META_DIR)
  if (graph.nodes.length === 0) {
    console.error('No existing migration snapshot found in drizzle/migrations/meta/')
    console.error('Run `bun run db:generate --name initial` to create the initial migration.')
    process.exit(1)
  }
  const { heads, schema, conflicts } = graph.state()
  if (graph.problems.length > 0 || conflicts.length > 0) {
    console.error('')
    console.error('MIGRATION SNAPSHOTS DO NOT FORM ONE SCHEMA')
    for (const p of graph.problems) console.error(`  ${p}`)
    for (const c of conflicts) console.error(`  conflict: ${c}`)
    console.error('')
    console.error('A conflict means two migrations written on different branches changed the same')
    console.error('object differently, so the order they apply in decides the result. Rebase onto')
    console.error('origin/main, delete THIS branch\'s migration + snapshot, and regenerate it on top:')
    console.error('  bun run db:generate --name <description>')
    process.exit(1)
  }
  if (CI_MODE) console.log(`Migrations build: ${heads.map((h) => h.file).join(' + ')}`)

  // 3. Compare them
  const diffs = schemaDrift(schema, declared)
  if (diffs.length === 0) {
    if (CI_MODE) {
      console.log('✓ Schema and migrations are in sync — no drift detected.')
    }
    process.exit(0)
  }

  console.error('')
  console.error('╔══════════════════════════════════════════════════════════════╗')
  console.error('║  MIGRATION DRIFT DETECTED                                  ║')
  console.error('╠══════════════════════════════════════════════════════════════╣')
  console.error('║  Your Drizzle schema has changes not captured in a          ║')
  console.error('║  migration file. This will break CI and production.        ║')
  console.error('║                                                            ║')
  console.error("║  Fix: run 'bun run db:generate --name <description>'       ║")
  console.error('║  and commit the resulting SQL file and snapshot.           ║')
  console.error('╚══════════════════════════════════════════════════════════════╝')
  console.error('')

  console.error('Changes detected:')
  for (const d of diffs) {
    console.error(`  ${d}`)
  }

  process.exit(1)
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('Migration drift check failed:', err)
    process.exit(2)
  })
}
