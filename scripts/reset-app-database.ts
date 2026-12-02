#!/usr/bin/env bun
/**
 * reset-app-database.ts: erase the application schema so a RESET RELEASE
 * migrates from empty (#3263, per the decision in #3068: no real data until
 * 2027, so a release that changes a data shape resets the deployment and seeds
 * it again instead of migrating it).
 *
 * It is the destructive half of the deploy-time enforcement of a reset release,
 * and nothing else may call it: deploy/ansible/roles/llamenos-app/tasks/migration-gate.yml
 * runs it only after `scripts/check-migration-safety.ts --target --reset-release`
 * has printed `reset-release: pending` (a pending migration declares a reset
 * release, the database holds rows, the operator acknowledged it, and the
 * mandatory pre-upgrade backup is verified), and after it has stopped the app.
 *
 * What it does, in one transaction: drops the `public` schema with everything
 * in it (tables, enums, the migration ledger) and creates it again, so
 * scripts/run-migrations.ts then applies every migration from empty. The seed is
 * the app's own: on boot it fills the default settings and roles and the
 * configured platform admin (src/server/index.ts, ensureInit +
 * ensurePlatformAdmin), which is why a reset needs no separate seed step.
 *
 * It refuses, loudly, to run:
 *   - without --erase-all-application-data (it is not something to run by habit);
 *   - when any other user schema holds tables: those rows would survive a
 *     "reset" the operator believes erased everything. Nothing else is deleted.
 *
 * Usage (inside the app image, against the app's own DATABASE_URL):
 *   bun scripts/reset-app-database.ts --erase-all-application-data
 */
import { SQL } from 'bun'

export const ERASE_FLAG = '--erase-all-application-data'

/** The one schema the application owns. */
export const APP_SCHEMA = 'public'

/** User schemas other than the app's that hold at least one table. */
export async function otherSchemasWithTables(sql: SQL): Promise<string[]> {
  const rows = (await sql.unsafe(
    `SELECT DISTINCT n.nspname AS schema
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'f')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema', '${APP_SCHEMA}') AND n.nspname NOT LIKE 'pg\\_%'
      ORDER BY 1`,
  )) as { schema: string }[]
  return rows.map((r) => r.schema)
}

/** Drop and recreate the app schema, atomically. Returns the schemas that stopped it, or [] on success. */
export async function resetAppSchema(databaseUrl: string): Promise<string[]> {
  const sql = new SQL({ url: databaseUrl, max: 1, connectionTimeout: 30 })
  try {
    const others = await otherSchemasWithTables(sql)
    if (others.length > 0) return others
    await sql.begin(async (tx) => {
      await tx.unsafe(`DROP SCHEMA ${APP_SCHEMA} CASCADE`)
      await tx.unsafe(`CREATE SCHEMA ${APP_SCHEMA}`)
    })
    return []
  } finally {
    await sql.close()
  }
}

if (import.meta.main) {
  if (!process.argv.includes(ERASE_FLAG)) {
    console.error(`[reset] refusing: this erases every row of the application database. Pass ${ERASE_FLAG} to mean it.`)
    process.exit(2)
  }
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) {
    console.error('[reset] DATABASE_URL is required: the database whose application schema is erased')
    process.exit(2)
  }
  const blocking = await resetAppSchema(databaseUrl)
  if (blocking.length > 0) {
    console.error(
      `[reset] refusing: schema(s) ${blocking.join(', ')} hold tables, and a reset of "${APP_SCHEMA}" would leave their rows behind. ` +
        'Nothing was changed.',
    )
    process.exit(1)
  }
  console.log(`[reset] dropped and recreated schema ${APP_SCHEMA}: the database is empty, ready to migrate from scratch`)
}
