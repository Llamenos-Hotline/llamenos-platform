/**
 * Clear whole tables for the secret-gated dev reset, in an order DERIVED from
 * the Drizzle schema's foreign-key graph (#3150).
 *
 * Why this exists
 * ---------------
 * Each service's `reset()` used to delete its own tables in a hand-written
 * sequence, and the services were run one after another by `routes/dev.ts`.
 * `evidence.file_id` REFERENCES `files(id)` with no ON DELETE (it is what makes
 * an evidence entry name a file that exists, #2462, and it must stay that way),
 * `ConversationsService.reset` deleted `files`, and `CasesService.reset` — which
 * deletes `evidence` — ran after it. So the moment one evidence row existed,
 * every `/api/test-reset*` variant answered 500 and the next scenario started on
 * a half-cleared database. A hand-maintained order across services is exactly
 * what rots: the next table with a foreign key would have broken it again.
 *
 * What it does
 * ------------
 * `clearTables(db, tables)` takes the set a reset means to clear and works out,
 * from the declared foreign keys, what actually has to go first:
 *
 *   - A row that REFERENCES a cleared table with `ON DELETE NO ACTION | RESTRICT`
 *     blocks the delete, so its table is added to the set and cleared BEFORE the
 *     table it references. Dependents are included, never skipped: a reset that
 *     left the blocking rows would fail, and one that cascaded the FK in the
 *     production schema would let a file delete erase evidence.
 *   - A delete CASCADES: clearing `hubs` also removes every row that cascades
 *     from it (`files`, …), and a table that blocks THAT removal blocks the
 *     delete too, so the cascade closure is followed the same way.
 *   - `SET NULL | SET DEFAULT` never block, and a self-reference is one statement.
 *
 * The result is a topological order (referencing tables first). A cycle of
 * blocking foreign keys cannot be cleared one table at a time and is reported
 * rather than guessed at. If a delete is refused anyway, the error names the
 * table and Postgres's reason instead of a bare 500.
 */
import { is } from 'drizzle-orm'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import type { Database } from './index'
import * as schema from './schema'
import { ServiceError } from '../services/service-error'

type FkAction = 'cascade' | 'restrict' | 'no action' | 'set null' | 'set default'

interface Reference {
  /** The table that holds the foreign key. */
  child: PgTable
  /** The table the key points at. */
  parent: PgTable
  onDelete: FkAction
}

/** The tables in a module namespace, each once (the schema re-exports some under two names). */
function tablesOf(exports: Record<string, unknown>): PgTable[] {
  const byName = new Map<string, PgTable>()
  for (const value of Object.values(exports)) {
    if (is(value, PgTable)) byName.set(getTableConfig(value).name, value)
  }
  return [...byName.values()]
}

/**
 * Every table the server declares. Read on first use, not at import: a module
 * that imports this one only to hold a `reset()` must not need the whole schema
 * to load (several unit suites replace it with a partial stand-in).
 */
export function schemaTables(): readonly PgTable[] {
  return tablesOf(schema)
}

function referencesOf(universe: readonly PgTable[]): Reference[] {
  const references: Reference[] = []
  for (const child of universe) {
    for (const fk of getTableConfig(child).foreignKeys) {
      const parent = fk.reference().foreignTable as PgTable
      if (parent === child) continue
      references.push({ child, parent, onDelete: fk.onDelete ?? 'no action' })
    }
  }
  return references
}

const tableName = (table: PgTable): string => getTableConfig(table).name

/**
 * The tables `tables` must be cleared together with, in the order to clear them:
 * every table in `tables`, plus each one whose rows would block the delete, with
 * a table always after the tables that reference it.
 *
 * `universe` is the set of tables whose foreign keys are considered; the server's
 * whole schema by default. A parameter only so the derivation can be exercised on
 * a graph a test declares.
 */
export function planClear(tables: readonly PgTable[], universe: readonly PgTable[] = schemaTables()): PgTable[] {
  const references = referencesOf([...new Set([...universe, ...tables])])

  /** `table` and everything a delete of all its rows removes through ON DELETE CASCADE. */
  const reach = new Map<PgTable, Set<PgTable>>()
  const reachOf = (table: PgTable): Set<PgTable> => {
    const known = reach.get(table)
    if (known) return known
    const removed = new Set<PgTable>([table])
    const pending = [table]
    for (let next = pending.pop(); next; next = pending.pop()) {
      for (const ref of references) {
        if (ref.parent === next && ref.onDelete === 'cascade' && !removed.has(ref.child)) {
          removed.add(ref.child)
          pending.push(ref.child)
        }
      }
    }
    reach.set(table, removed)
    return removed
  }

  // Close the set over blocking dependents.
  const cleared = new Set<PgTable>(tables)
  const pending = [...tables]
  for (let next = pending.pop(); next; next = pending.pop()) {
    for (const removed of reachOf(next)) {
      for (const ref of references) {
        if (ref.parent !== removed || (ref.onDelete !== 'no action' && ref.onDelete !== 'restrict')) continue
        if (!cleared.has(ref.child)) {
          cleared.add(ref.child)
          pending.push(ref.child)
        }
      }
    }
  }

  // A blocking dependent goes before every cleared table whose delete removes what it points at.
  const before = new Map<PgTable, Set<PgTable>>([...cleared].map((table) => [table, new Set()]))
  for (const target of cleared) {
    for (const removed of reachOf(target)) {
      for (const ref of references) {
        if (ref.parent !== removed || (ref.onDelete !== 'no action' && ref.onDelete !== 'restrict')) continue
        if (ref.child !== target) before.get(target)!.add(ref.child)
      }
    }
  }

  const ordered: PgTable[] = []
  const remaining = new Set(cleared)
  while (remaining.size > 0) {
    const ready = [...remaining].find((table) => [...before.get(table)!].every((dependent) => !remaining.has(dependent)))
    if (!ready) {
      throw new Error(
        `Cannot order a reset of ${[...tables].map(tableName).join(', ')}: these tables block one another through ` +
          `foreign keys without ON DELETE CASCADE: ${[...remaining].map(tableName).join(', ')}`,
      )
    }
    ordered.push(ready)
    remaining.delete(ready)
  }
  return ordered
}

/**
 * What Postgres said about a refused statement. Drizzle wraps the driver error
 * as "Failed query: …" and keeps the database's own message (which names the
 * constraint and both tables) on `cause`, so the chain is followed to its end.
 */
function reasonOf(error: unknown): string {
  const messages: string[] = []
  for (let next: unknown = error; next instanceof Error && messages.length < 5; next = next.cause) {
    messages.push(next.message)
  }
  return messages.length > 0 ? messages.join(' — ') : String(error)
}

/**
 * Delete every row of `tables`, and of whatever must go first (see {@link planClear}).
 * A refused delete throws a 500 that names the table and the database's reason.
 */
export async function clearTables(db: Pick<Database, 'delete'>, tables: readonly PgTable[]): Promise<void> {
  for (const table of planClear(tables)) {
    try {
      await db.delete(table)
    } catch (error) {
      throw new ServiceError(500, `Reset could not clear table "${tableName(table)}": ${reasonOf(error)}`)
    }
  }
}
