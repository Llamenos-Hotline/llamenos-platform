/**
 * `scripts/check-migration-safety.ts --target`: the pre-deploy migration gate,
 * run against a REAL database the way deploy/ansible/playbooks/update.yml runs
 * it, before the new image migrates anything.
 *
 * What only this mode can see, and these tests pin:
 *   - which files are pending, from the runner's own ledger;
 *   - what those files meet, from the live catalog, including objects no
 *     snapshot declares;
 *   - which release is being replaced, so a contract whose "forget" step never
 *     reached this database is rejected even though CI, judging one branch
 *     against its base, passed it;
 *   - the mandatory pre-upgrade backup, whenever the deploy migrates anything.
 *
 * The CI mode, which has no database, is covered by
 * scripts/check-migration-safety.test.ts.
 *
 * Every test gets its own database: a copy of one template migrated once by
 * the real runner. Each is dropped on teardown.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { MigrationGraph } from '../../../../scripts/lib/migration-graph'
import { requireDatabaseUrl } from '../helpers/database-url'

const REPO_ROOT = path.resolve(__dirname, '../../../..')

const DATABASE_URL = requireDatabaseUrl()

const TIMEOUT_MS = 120_000
const LEDGER = 'llamenos_schema_migrations'

const createdDatabases: string[] = []
const scratchRoots: string[] = []
let template = ''

function databaseUrlFor(name: string): string {
  const url = new URL(DATABASE_URL)
  url.pathname = `/${name}`
  return url.toString()
}

async function admin<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(DATABASE_URL, { max: 1 })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

async function newDatabase(from?: string): Promise<string> {
  const name = `migsafe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  await admin((sql) => sql.unsafe(`CREATE DATABASE ${name}${from ? ` TEMPLATE ${from}` : ''}`))
  return name
}

/** A database for one test, dropped after it. */
async function createDatabase(from?: string): Promise<string> {
  const name = await newDatabase(from)
  createdDatabases.push(name)
  return name
}

async function withDb<T>(name: string, fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(databaseUrlFor(name), { max: 1 })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

interface Run {
  status: number | null
  output: string
}

function run(args: string[], env: Record<string, string>): Run {
  const r = spawnSync('bun', ['--no-env-file', ...args], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: 'utf-8',
    timeout: TIMEOUT_MS,
  })
  return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

function migrate(name: string, migrationsDir?: string): void {
  const r = run(['scripts/run-migrations.ts'], {
    DATABASE_URL: databaseUrlFor(name),
    ...(migrationsDir ? { LLAMENOS_MIGRATIONS_DIR: migrationsDir } : {}),
  })
  if (r.status !== 0) throw new Error(`migrations failed (exit ${r.status}):\n${r.output}`)
}

/** The manifest line backup-postgres.sh writes for a backup taken at `at`. */
function backupEntry(at: Date): string {
  const s = at.toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-')
  return `postgres|${s}|llamenos-postgres-${s}.dump.age|4096|${'0'.repeat(64)}|manual`
}

function gate(name: string, opts: { root?: string; backup?: string | null; resetRelease?: boolean } = {}): Run {
  // A backup "just taken": a second ahead, so the manifest's second-resolution
  // stamp never falls before an applied_at from the same second.
  const backup = opts.backup === undefined ? backupEntry(new Date(Date.now() + 1000)) : opts.backup
  return run(
    [
      'scripts/check-migration-safety.ts',
      '--target',
      '--root',
      opts.root ?? REPO_ROOT,
      ...(backup === null ? [] : ['--backup', backup]),
      ...(opts.resetRelease ? ['--reset-release'] : []),
    ],
    { DATABASE_URL: databaseUrlFor(name) },
  )
}

/** A scratch copy of this repo's drizzle tree, to add pending migrations to. */
function scratchRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'migsafe-'))
  cpSync(path.join(REPO_ROOT, 'drizzle'), path.join(root, 'drizzle'), { recursive: true })
  scratchRoots.push(root)
  return root
}

function addMigration(root: string, file: string, sql: string): void {
  writeFileSync(path.join(root, 'drizzle', 'migrations', file), sql)
}

/** Timestamped prefixes that sort after every real migration, as db:generate's would. */
const FORGET = '99991231235958'
const CONTRACT = '99991231235959'

const DROP_TEAM_ID = 'ALTER TABLE "users" DROP COLUMN "team_id";'
const ALLOW_TEAM_ID =
  '-- migration-safety: allow column public.users.team_id because the release before stopped declaring it\n'

beforeAll(async () => {
  template = await newDatabase()
  migrate(template)
}, TIMEOUT_MS)

afterEach(async () => {
  await admin(async (sql) => {
    for (const name of createdDatabases.splice(0)) await sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  })
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true })
}, TIMEOUT_MS)

afterAll(async () => {
  if (template) await admin((sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${template} WITH (FORCE)`))
}, TIMEOUT_MS)

describe('migration safety gate --target', () => {
  it('a fresh database has nothing to protect and needs no backup', async () => {
    const db = await createDatabase()
    const r = gate(db, { backup: null })
    expect(r.output).toContain('fresh database')
    expect(r.status).toBe(0)
  })

  it('an up-to-date database with a fresh backup passes, judging nothing', async () => {
    const db = await createDatabase(template)
    const r = gate(db)
    expect(r.output).toContain('judged 0 pending migration file(s)')
    expect(r.output).toContain('[migration-safety] OK')
    expect(r.status).toBe(0)
  })

  it('a deploy that migrates nothing changes nothing, so needs no backup', async () => {
    const db = await createDatabase(template)
    const r = gate(db, { backup: null })
    expect(r.output).toContain('nothing pending')
    expect(r.status).toBe(0)
  })

  it('refuses to migrate with no pre-upgrade backup', async () => {
    const db = await createDatabase(template)
    const root = scratchRoot()
    addMigration(root, '9999_safe.sql', 'CREATE TABLE safe_addition (id text);')
    expect(gate(db, { root }).status).toBe(0)
    const r = gate(db, { root, backup: null })
    expect(r.status).toBe(1)
    expect(r.output).toContain('pre-upgrade backup: no --backup was given')
  })

  it('refuses a backup taken before the database last changed', async () => {
    const db = await createDatabase(template)
    const root = scratchRoot()
    addMigration(root, '9999_safe.sql', 'CREATE TABLE safe_addition (id text);')
    const r = gate(db, { root, backup: backupEntry(new Date(Date.now() - 10 * 60_000)) })
    expect(r.status).toBe(1)
    expect(r.output).toContain("before this database's last schema change")
  })

  it('refuses a stale backup, and one from the future', async () => {
    const db = await createDatabase(template)
    await withDb(db, (sql) => sql`UPDATE ${sql(LEDGER)} SET applied_at = now() - interval '2 days'`)
    const root = scratchRoot()
    addMigration(root, '9999_safe.sql', 'CREATE TABLE safe_addition (id text);')
    const stale = gate(db, { root, backup: backupEntry(new Date(Date.now() - 3 * 3600_000)) })
    expect(stale.status).toBe(1)
    expect(stale.output).toContain('it must be from the last 60 minutes')
    const future = gate(db, { root, backup: backupEntry(new Date(Date.now() + 3600_000)) })
    expect(future.status).toBe(1)
    expect(future.output).toContain('it must be from the last 60 minutes')
  })

  it('GATE THE GATE: a pending migration dropping a column the database holds fails', async () => {
    const db = await createDatabase(template)
    const root = scratchRoot()
    addMigration(root, '9999_gate.sql', DROP_TEAM_ID)
    const r = gate(db, { root })
    expect(r.status).toBe(1)
    expect(r.output).toContain('judged 1 pending migration file(s)')
    expect(r.output).toContain('9999_gate.sql statement 0: drop-column column public.users.team_id')
    // Nothing ran: the gate only reads.
    const kept = await withDb(
      db,
      (sql) => sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'team_id'`,
    )
    expect(kept).toHaveLength(1)
  })

  it('reads the live catalog: a table no snapshot declares is still one the running release writes', async () => {
    const db = await createDatabase(template)
    await withDb(db, (sql) => sql`CREATE TABLE hand_made (id text)`)
    const root = scratchRoot()
    addMigration(root, '9999_gate.sql', 'ALTER TABLE hand_made ADD COLUMN owner text NOT NULL;')
    const r = gate(db, { root })
    expect(r.status).toBe(1)
    expect(r.output).toContain('add-not-null-column-without-default column public.hand_made.owner')

    // The same statement on a table the pending files create is fine.
    addMigration(root, '9999_gate.sql', 'CREATE TABLE hand_made_2 (id text);\nALTER TABLE hand_made_2 ADD COLUMN owner text NOT NULL;')
    expect(gate(db, { root }).status).toBe(0)
  })

  it('judges against the release this database runs, not the branch base: a skipped forget step is caught', async () => {
    const db = await createDatabase(template)
    const root = scratchRoot()
    const migrations = path.join(root, 'drizzle', 'migrations')
    const meta = path.join(migrations, 'meta')
    // Release N's snapshot, as `bun run db:generate` writes it on this tree:
    // the schema the tree's snapshot heads build (one head, or the merge of
    // several once concurrent migrations have landed), its own id, and every
    // head as a parent. Copying "the last snapshot by filename" instead would
    // model the wrong tree as soon as main has a timestamped migration or two
    // heads (#2391).
    const { heads, schema } = MigrationGraph.load(meta).state()
    const body = structuredClone(schema) as { tables: Record<string, { columns: Record<string, unknown> }> }
    delete body.tables['public.users'].columns.team_id
    const snapshot = { id: randomUUID(), prevId: heads[0].id, prevIds: heads.map((h) => h.id), ...body }
    // Release N forgets users.team_id; release N+1 contracts it. CI judged
    // N+1 against a base that already held N, so its annotation passed there.
    writeFileSync(path.join(meta, `${FORGET}_snapshot.json`), JSON.stringify(snapshot))
    addMigration(root, `${FORGET}_forget_team_id.sql`, '-- users.team_id is no longer declared.\n')
    // N+1 declares what N declared: its snapshot is N's, under its own id.
    writeFileSync(
      path.join(meta, `${CONTRACT}_snapshot.json`),
      JSON.stringify({ ...snapshot, id: randomUUID(), prevId: snapshot.id, prevIds: [snapshot.id] }),
    )
    addMigration(root, `${CONTRACT}_drop_team_id.sql`, ALLOW_TEAM_ID + DROP_TEAM_ID)

    // This database never ran N, so the release it runs still reads team_id.
    const skipped = gate(db, { root })
    expect(skipped.status).toBe(1)
    expect(skipped.output).toContain('the annotation for column public.users.team_id is rejected')

    // Deploy N alone, as its own release, and the contract is accepted.
    const nOnly = scratchRoot()
    cpSync(
      path.join(meta, `${FORGET}_snapshot.json`),
      path.join(nOnly, 'drizzle', 'migrations', 'meta', `${FORGET}_snapshot.json`),
    )
    addMigration(nOnly, `${FORGET}_forget_team_id.sql`, '-- users.team_id is no longer declared.\n')
    migrate(db, path.join(nOnly, 'drizzle', 'migrations'))
    const contracted = gate(db, { root })
    expect(contracted.output).toContain(`against ${FORGET}_snapshot.json`)
    expect(contracted.output).toContain('1 finding(s) allowed by verified annotations')
    expect(contracted.status).toBe(0)
  })

  it('GATE THE GATE (#2468): a SET NOT NULL on a column the database holds is refused bare, admitted by constrain, and the data is still Postgres\'s to check', async () => {
    const db = await createDatabase(template)
    const root = scratchRoot()
    const meta = path.join(root, 'drizzle', 'migrations', 'meta')
    // Release N declares active_calls.hub_id NOT NULL, as db:generate would write it.
    const { heads, schema } = MigrationGraph.load(meta).state()
    const body = structuredClone(schema) as { tables: Record<string, { columns: Record<string, { notNull: boolean }> }> }
    body.tables['public.active_calls'].columns.hub_id.notNull = true
    writeFileSync(
      path.join(meta, `${CONTRACT}_snapshot.json`),
      JSON.stringify({ id: randomUUID(), prevId: heads[0].id, prevIds: heads.map((h) => h.id), ...body }),
    )
    const file = `${CONTRACT}_active_calls_hub_not_null.sql`
    const setNotNull = 'ALTER TABLE "active_calls" ALTER COLUMN "hub_id" SET NOT NULL;'
    const reason = 'CallsService refuses a call without a hub since #2467, so the running release never writes NULL'

    addMigration(root, file, setNotNull)
    const bare = gate(db, { root })
    expect(bare.status).toBe(1)
    expect(bare.output).toContain(
      `${file} statement 0: set-not-null column public.active_calls.hub_id: the previous release may still write NULL, ` +
        'or omit the column on INSERT. Use expand/contract (docs/runbooks/migrations.md).',
    )
    expect(bare.output).toContain('column public.active_calls.hub_id became NOT NULL')

    addMigration(root, file, `-- migration-safety: constrain column public.active_calls.hub_id because ${reason}\n${setNotNull}`)
    // A row the constraint rejects does not change the gate's judgement: it
    // judges the migration and the releases, never the data. The data is
    // Postgres's to check when the statement runs, and it refuses loudly.
    await withDb(db, (sql) => sql`INSERT INTO active_calls (call_id, hub_id) VALUES ('hubless-call', NULL)`)
    const annotated = gate(db, { root })
    expect(annotated.output).toContain(
      `${file} statement 0: set-not-null column public.active_calls.hub_id admitted by constrain annotation: because ${reason}`,
    )
    expect(annotated.status).toBe(0)
    expect(() => migrate(db, path.join(root, 'drizzle', 'migrations'))).toThrow(/contains null values/)
    const ledgered = await withDb(db, (sql) => sql`SELECT 1 FROM ${sql(LEDGER)} WHERE filename = ${file} AND applied_at IS NOT NULL`)
    expect(ledgered).toHaveLength(0)

    // Once the violating row is gone, the same migration applies.
    await withDb(db, (sql) => sql`DELETE FROM active_calls WHERE call_id = 'hubless-call'`)
    migrate(db, path.join(root, 'drizzle', 'migrations'))
    const [{ is_nullable }] = await withDb(
      db,
      (sql) =>
        sql<{ is_nullable: string }[]>`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'active_calls' AND column_name = 'hub_id'`,
    )
    expect(is_nullable).toBe('NO')
  })

  it('reports a ledger the runner would refuse before the deploy, not after', async () => {
    const db = await createDatabase(template)
    await withDb(db, (sql) => sql`UPDATE ${sql(LEDGER)} SET checksum = 'tampered' WHERE filename = '0024_ep03_teams_tags.sql'`)
    const r = gate(db)
    expect(r.status).toBe(1)
    expect(r.output).toContain('0024_ep03_teams_tags.sql was applied with checksum tampered')
  })

  describe('a reset release (#3263, per #3068)', () => {
    const RESET = '-- migration-safety: reset because #3068: team ids move to a sealed format\n'
    const RESET_FILE = `${CONTRACT}_reset_team_id.sql`

    /** Every application table emptied: what a deployment holds before anyone has used it. */
    async function emptyApplicationTables(db: string): Promise<void> {
      await withDb(db, async (sql) => {
        const tables = await sql<{ name: string }[]>`
          SELECT quote_ident(schemaname) || '.' || quote_ident(tablename) AS name
            FROM pg_tables WHERE schemaname = 'public' AND tablename <> ${LEDGER}`
        await sql.unsafe(`TRUNCATE ${tables.map((t) => t.name).join(', ')} CASCADE`)
      })
    }

    it('GATE THE GATE: refuses a pending reset release over a database that holds rows, without the acknowledgement', async () => {
      const db = await createDatabase(template)
      await emptyApplicationTables(db)
      await withDb(db, (sql) => sql`INSERT INTO active_calls (call_id, hub_id) VALUES ('live-call', NULL)`)
      const root = scratchRoot()
      addMigration(root, RESET_FILE, RESET + DROP_TEAM_ID)

      const refused = gate(db, { root })
      expect(refused.status).toBe(1)
      expect(refused.output).toContain(`${RESET_FILE} declares a RESET RELEASE (#3068)`)
      expect(refused.output).toContain('public.active_calls is not empty')
      expect(refused.output).toContain('--reset-release')
      expect(refused.output).not.toContain('reset-release: pending')

      // The same file, acknowledged: the gate passes and tells the deploy to reset.
      const acknowledged = gate(db, { root, resetRelease: true })
      expect(acknowledged.output).toContain(`${RESET_FILE} drop-column column public.users.team_id (statement 0) licensed by reset annotation`)
      expect(acknowledged.output).toContain(`reset-release: pending (${RESET_FILE})`)
      expect(acknowledged.status).toBe(0)

      // The gate only reads: the row is still there.
      const kept = await withDb(db, (sql) => sql`SELECT 1 FROM active_calls WHERE call_id = 'live-call'`)
      expect(kept).toHaveLength(1)
    })

    it('the acknowledgement does not waive the mandatory backup', async () => {
      const db = await createDatabase(template)
      const root = scratchRoot()
      addMigration(root, RESET_FILE, RESET + DROP_TEAM_ID)
      const r = gate(db, { root, backup: null, resetRelease: true })
      expect(r.status).toBe(1)
      expect(r.output).toContain('pre-upgrade backup: no --backup was given')
    })

    it('a database holding no application rows has nothing to reset: the release migrates as usual', async () => {
      const db = await createDatabase(template)
      await emptyApplicationTables(db)
      const root = scratchRoot()
      addMigration(root, RESET_FILE, RESET + DROP_TEAM_ID)
      const r = gate(db, { root })
      expect(r.output).toContain('licensed by reset annotation')
      expect(r.output).not.toContain('reset-release: pending')
      expect(r.status).toBe(0)

      // Acknowledged on a database with nothing to lose: said so, nothing is reset.
      const acked = gate(db, { root, resetRelease: true })
      expect(acked.output).toContain('holds no application rows')
      expect(acked.output).not.toContain('reset-release: pending')
      expect(acked.status).toBe(0)
    })

    it('the acknowledgement alone resets nothing: no pending reset release, no reset', async () => {
      const db = await createDatabase(template)
      const root = scratchRoot()
      addMigration(root, '9999_safe.sql', 'CREATE TABLE safe_addition (id text);')
      const r = gate(db, { root, resetRelease: true })
      expect(r.output).toContain('no pending migration declares a reset release')
      expect(r.output).not.toContain('reset-release: pending')
      expect(r.status).toBe(0)
    })

    it('an ordinary pending migration over a database that holds rows is not a reset release', async () => {
      const db = await createDatabase(template)
      await withDb(db, (sql) => sql`INSERT INTO active_calls (call_id, hub_id) VALUES ('live-call', NULL)`)
      const root = scratchRoot()
      addMigration(root, '9999_safe.sql', 'CREATE TABLE safe_addition (id text);')
      expect(gate(db, { root }).status).toBe(0)
    })

    it('after the drop and recreate the deploy performs, the migrations apply from empty and the gate sees a fresh database', async () => {
      const db = await createDatabase(template)
      const root = scratchRoot()
      addMigration(root, RESET_FILE, RESET + DROP_TEAM_ID)
      // Exactly what migration-gate.yml runs between the gate and the migrate.
      const reset = run(['scripts/reset-app-database.ts', '--erase-all-application-data'], { DATABASE_URL: databaseUrlFor(db) })
      expect(reset.status).toBe(0)
      expect(gate(db, { root, backup: null }).output).toContain('fresh database')
      migrate(db, path.join(root, 'drizzle', 'migrations'))
      const gone = await withDb(
        db,
        (sql) => sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'team_id'`,
      )
      expect(gone).toHaveLength(0)
      expect(gate(db, { root, backup: null }).output).toContain('nothing pending')
    })

    it('the reset script refuses without its flag, and when another schema would keep rows it was meant to erase', async () => {
      const db = await createDatabase(template)
      const url = { DATABASE_URL: databaseUrlFor(db) }
      const bare = run(['scripts/reset-app-database.ts'], url)
      expect(bare.status).toBe(2)
      expect(bare.output).toContain('--erase-all-application-data')
      const kept = await withDb(db, (sql) => sql`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)
      expect(kept[0].n).toBeGreaterThan(0)

      await withDb(db, (sql) => sql.unsafe('CREATE SCHEMA other_app; CREATE TABLE other_app.rows (id text); INSERT INTO other_app.rows VALUES (\'kept\')'))
      const blocked = run(['scripts/reset-app-database.ts', '--erase-all-application-data'], url)
      expect(blocked.status).toBe(1)
      expect(blocked.output).toContain('other_app')
      const stillThere = await withDb(db, (sql) => sql`SELECT 1 FROM public.users LIMIT 0`)
      expect(stillThere).toHaveLength(0) // the public schema is untouched: the query ran
    })
  })
})
