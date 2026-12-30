import { sql } from 'drizzle-orm'
import type { Database } from '../../db'

/**
 * Every table holding `needle` anywhere in any column: as text (a `to_jsonb` of the
 * row renders every column, arrays and jsonb included), and as the `\x…` hex a
 * `bytea` column renders the same bytes in.
 */
export async function tablesHolding(db: Database, needle: string, tables: readonly string[]): Promise<string[]> {
  const asHex = Buffer.from(needle, 'utf8').toString('hex')
  const hits: string[] = []
  for (const table of tables) {
    const rows = (await db.execute(sql`
      SELECT count(*)::int AS n FROM ${sql.raw(table)} r
      WHERE strpos(to_jsonb(r)::text, ${needle}) > 0 OR strpos(lower(to_jsonb(r)::text), ${asHex}) > 0
    `)) as unknown as { n: number }[]
    if (rows[0]!.n > 0) hits.push(table)
  }
  return hits
}

/** Every base table in every non-system schema, quoted for a query. */
export async function allTables(db: Database): Promise<string[]> {
  const rows = (await db.execute(sql`
    SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS t
    FROM information_schema.tables
    WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
  `)) as unknown as { t: string }[]
  return rows.map(r => r.t)
}
