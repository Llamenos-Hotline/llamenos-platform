/**
 * Rails for scripts/check-migration-safety.ts, the gate that rejects a
 * migration the previous release cannot run against.
 *
 *   bun test scripts/check-migration-safety.test.ts
 *
 * No database: `--target` is exercised against a real Postgres by
 * apps/worker/__tests__/integration/migration-safety-target.test.ts.
 *
 * Three tiers:
 *   - every rule, judged on SQL text against a hand-built catalog;
 *   - the CI source's presumptions, with no database to read;
 *   - `--ci` end to end: real `.sql` files in a scratch git repo holding a copy
 *     of this repo's drizzle tree, run through the CLI, so they are split by
 *     the runner's own splitter and scoped by a real git diff. This is where
 *     the gate is shown to reject the defect it exists for (a DROP COLUMN the
 *     previous release still reads) and to reject an annotation claimed for it.
 */
import { beforeAll, describe, expect, test, afterAll } from 'bun:test'
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { loadModule } from '@libpg-query/parser'
import {
  type DrizzleSnapshot,
  type Rule,
  type SnapshotColumn,
  CatalogSchema,
  PresumedSchema,
  RelaxedSchema,
  SchemaView,
  compareSchemas,
  describeObject,
  lintContext,
  lintSql,
  parseAnnotations,
  parseResetAnnotation,
  RESET_RELEASES_ENABLED,
  builtSchema,
  parseBackupEntry,
  judge,
} from './check-migration-safety'
import { MigrationGraph, prefixOf, TIMESTAMP_PREFIX } from './lib/migration-graph'
import { listMigrationFiles } from './lib/migration-statements'
import { tmpDir, cleanupTmpDirs } from '../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const ROOT = join(import.meta.dir, '..')

beforeAll(async () => {
  await loadModule()
})

// ── A hand-built previous release ────────────────────────────────────────────

function col(name: string, type: string, notNull = false, extra: Partial<SnapshotColumn> = {}): SnapshotColumn {
  return { name, type, primaryKey: false, notNull, ...extra }
}

function table(name: string, columns: SnapshotColumn[]) {
  return { name, schema: '', columns: Object.fromEntries(columns.map((c) => [c.name, c])) }
}

function snapshot(tables: ReturnType<typeof table>[], enums: Record<string, string[]> = {}): DrizzleSnapshot {
  return {
    tables: Object.fromEntries(tables.map((t) => [`public.${t.name}`, t])),
    enums: Object.fromEntries(
      Object.entries(enums).map(([name, values]) => [`public.${name}`, { name, schema: 'public', values }]),
    ),
    views: {},
    sequences: {},
  }
}

const PREVIOUS = snapshot(
  [
    table('users', [
      col('pubkey', 'text', true, { primaryKey: true }),
      col('team_id', 'text'),
      col('status', 'text', true, { default: "'active'" }),
      col('display_name', 'varchar(64)'),
    ]),
    table('notes', [col('id', 'serial', true), col('body', 'text', true), col('author', 'text')]),
  ],
  { role: ['admin', 'member'] },
)
/** The database the previous release runs on, as the catalog would report it. */
function catalogOf(s: DrizzleSnapshot): CatalogSchema {
  const tables = Object.values(s.tables)
  return new CatalogSchema(
    tables.map((t) => ({ schema: t.schema || 'public', name: t.name })),
    tables.flatMap((t) =>
      Object.values(t.columns).map((c) => ({ schema: t.schema || 'public', table: t.name, column: c.name, not_null: c.notNull })),
    ),
  )
}

const CTX = lintContext(catalogOf(PREVIOUS), PREVIOUS)

function rules(sql: string): Rule[] {
  return lintSql(sql, CTX).map((f) => f.rule)
}

function objects(sql: string): string[] {
  return lintSql(sql, CTX).flatMap((f) => (f.object ? [describeObject(f.object)] : []))
}

// ── Tier 1: every rule ───────────────────────────────────────────────────────

describe('rejects every statement the previous release cannot run against', () => {
  test.each([
    ['DROP TABLE notes', 'drop', 'table public.notes'],
    ['DROP VIEW v', 'drop', 'table public.v'],
    ['DROP MATERIALIZED VIEW mv', 'drop', 'table public.mv'],
    ['DROP TYPE public.role', 'drop', 'type public.role'],
    ['DROP SEQUENCE notes_id_seq', 'drop', 'sequence public.notes_id_seq'],
    ['DROP SCHEMA audit CASCADE', 'drop', 'schema audit'],
    ['ALTER TABLE users DROP COLUMN team_id', 'drop-column', 'column public.users.team_id'],
    ['ALTER TABLE users RENAME COLUMN team_id TO team', 'rename', 'column public.users.team_id'],
    ['ALTER TABLE users RENAME TO members', 'rename', 'table public.users'],
    ['ALTER TYPE role RENAME TO member_role', 'rename', 'type public.role'],
    ["ALTER TYPE role RENAME VALUE 'member' TO 'volunteer'", 'rename', 'enum-value public.role.member'],
    ['ALTER TABLE users SET SCHEMA archive', 'set-schema', 'table public.users'],
    ['ALTER TABLE users ALTER COLUMN team_id SET DATA TYPE uuid USING team_id::uuid', 'alter-column-type', 'column public.users.team_id'],
    ['ALTER TABLE users ALTER COLUMN team_id SET NOT NULL', 'set-not-null', 'column public.users.team_id'],
    ['ALTER TABLE users ALTER COLUMN status DROP DEFAULT', 'drop-default-not-null', 'column public.users.status'],
    ['ALTER TABLE users ADD COLUMN locale text NOT NULL', 'add-not-null-column-without-default', 'column public.users.locale'],
    ['ALTER TABLE users ADD CONSTRAINT users_team_uq UNIQUE (team_id)', 'add-constraint-existing', 'column public.users.team_id'],
    ['ALTER TABLE users ADD CONSTRAINT users_pk PRIMARY KEY (pubkey)', 'add-constraint-existing', 'column public.users.pubkey'],
    ['ALTER TABLE notes ADD CONSTRAINT notes_author_fk FOREIGN KEY (author) REFERENCES users(pubkey)', 'add-constraint-existing', 'column public.notes.author'],
    ["ALTER TABLE users ADD CONSTRAINT users_status_ck CHECK (status <> '') NOT VALID", 'add-constraint-existing', 'column public.users.status'],
    ['ALTER TABLE users ADD CONSTRAINT users_uq UNIQUE USING INDEX users_team_idx', 'add-constraint-existing', 'table public.users'],
    ['CREATE UNIQUE INDEX users_team_uq ON users USING btree (team_id)', 'unique-index-existing', 'column public.users.team_id'],
    ['CREATE UNIQUE INDEX users_name_uq ON users (lower(display_name))', 'unique-index-existing', 'column public.users.display_name'],
    ['TRUNCATE notes', 'truncate', 'table public.notes'],
    ['DELETE FROM notes', 'delete-without-where', 'table public.notes'],
    ['WITH gone AS (DELETE FROM notes RETURNING id) SELECT count(*) FROM gone', 'delete-without-where', 'table public.notes'],
  ] as const)('%s', (sql, rule, object) => {
    expect(rules(sql)).toEqual([rule])
    expect(objects(sql)).toEqual([object])
  })

  test('a DO block is judged by what its body executes', () => {
    expect(objects('DO $$ BEGIN DROP TABLE notes; END $$')).toEqual(['table public.notes'])
    expect(
      objects(`DO $body$
        DECLARE n integer;
        BEGIN
          IF (SELECT count(*) FROM notes) > 0 THEN
            ALTER TABLE users DROP COLUMN team_id;
          END IF;
        END
      $body$`),
    ).toEqual(['column public.users.team_id'])
    expect(lintSql('DO $$ BEGIN DROP TABLE notes; END $$', CTX)[0].context).toBe('inside DO block')
  })

  test('dynamic SQL and non-plpgsql DO blocks fail, because no parser can see what they run', () => {
    expect(rules("DO $$ BEGIN EXECUTE 'DROP TABLE ' || 'notes'; END $$")).toEqual(['dynamic-sql'])
    expect(rules("DO $$ DECLARE r record; BEGIN FOR r IN EXECUTE 'SELECT 1' LOOP END LOOP; END $$")).toEqual([
      'dynamic-sql',
    ])
    expect(rules('DO LANGUAGE plperl $$ 1 $$')).toEqual(['unjudgeable-do'])
  })

  test('SQL Postgres would reject fails as a parse error, not a pass', () => {
    expect(rules('ALTER TABL users DROP COLUMN team_id')).toEqual(['parse-error'])
  })

  test('several commands in one ALTER TABLE are each judged', () => {
    expect(objects('ALTER TABLE users DROP COLUMN team_id, ALTER COLUMN display_name SET NOT NULL')).toEqual([
      'column public.users.team_id',
      'column public.users.display_name',
    ])
  })
})

describe('passes what the previous release can run against', () => {
  test.each([
    'CREATE TABLE things (id text PRIMARY KEY NOT NULL, label text NOT NULL)',
    'ALTER TABLE users ADD COLUMN locale text',
    "ALTER TABLE users ADD COLUMN locale text NOT NULL DEFAULT 'en'",
    'ALTER TABLE users ADD COLUMN seq serial NOT NULL',
    'ALTER TABLE users ADD COLUMN n integer GENERATED ALWAYS AS IDENTITY',
    // Constraints on columns or tables the previous release does not know:
    // it leaves those columns NULL, which UNIQUE, FK and CHECK all accept.
    'ALTER TABLE users ADD CONSTRAINT users_locale_uq UNIQUE (locale)',
    'ALTER TABLE things ADD CONSTRAINT things_fk FOREIGN KEY (owner) REFERENCES users(pubkey)',
    "ALTER TABLE users ADD CONSTRAINT users_locale_ck CHECK (locale <> '')",
    'CREATE UNIQUE INDEX things_label_uq ON things (label)',
    'CREATE INDEX users_team_idx ON users (team_id)',
    'ALTER TABLE users ALTER COLUMN team_id DROP NOT NULL',
    "ALTER TABLE users ALTER COLUMN team_id SET DEFAULT 'none'",
    'ALTER TABLE users ALTER COLUMN team_id DROP DEFAULT',
    'ALTER TABLE users DROP CONSTRAINT users_team_fk',
    'DROP INDEX users_team_idx',
    "ALTER TYPE role ADD VALUE 'observer'",
    "DELETE FROM notes WHERE author IS NULL",
    "UPDATE users SET status = 'active' WHERE status IS NULL",
    'DO $$ BEGIN UPDATE notes SET body = body; END $$',
    // The four break-it cases: each holds destructive text that is not a
    // destructive statement. A scanner fails them; the parser must not.
    '-- DROP TABLE users\nCREATE INDEX notes_author_idx ON notes (author)',
    "INSERT INTO notes_templates VALUES ('drop table x; DROP COLUMN y')",
    "COMMENT ON TABLE t IS 'RENAME TO'",
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DROP TABLE users; END $$',
    'CREATE FUNCTION g() RETURNS void LANGUAGE sql BEGIN ATOMIC DELETE FROM notes; END',
  ])('%s', (sql) => {
    expect(lintSql(sql, CTX)).toEqual([])
  })
})

/**
 * A unique index whose predicate matches no row the table holds is safe: the
 * set it constrains is empty. The gate proves that for one shape only, `col IS
 * NULL` on a column that is NOT NULL before the migration, alone or as a
 * conjunct. It is a proof, not a trust in partial indexes: a predicate that
 * might match an existing row fails like an unconditional index does.
 *
 * `status` is NOT NULL and `team_id` is nullable in PREVIOUS.
 */
describe('a unique index over a provably empty predicate', () => {
  const index = (where?: string) => `CREATE UNIQUE INDEX users_uq ON users USING btree (team_id)${where ? ` WHERE ${where}` : ''}`

  test.each([
    ['status IS NULL'],
    ['users.status IS NULL'],
    ['public.users.status IS NULL'],
    // drizzle's own rendering, and #2361's statement 4 shape.
    ['"users"."status" IS NULL'],
    ['display_name IS NULL AND status IS NULL'],
    ['status IS NULL AND display_name IS NULL AND team_id IS NULL'],
  ])('passes WHERE %s, a NOT NULL column that cannot be NULL', (where) => {
    expect(lintSql(index(where), CTX)).toEqual([])
  })

  test.each([
    ['no predicate', undefined],
    ['a nullable column, which existing rows can satisfy', 'team_id IS NULL'],
    ['a nullable conjunct only', 'display_name IS NULL AND team_id IS NULL'],
    ['IS NOT NULL on a NOT NULL column, which every row satisfies', 'status IS NOT NULL'],
    ['an OR, which the nullable side can satisfy', 'status IS NULL OR team_id IS NULL'],
    ['a negation', 'NOT (status IS NULL)'],
    ['a comparison, which the gate does not read', "status = 'active'"],
    ['a NOT NULL column of another table', 'notes.body IS NULL'],
    ['a column the snapshot does not declare', 'mystery IS NULL'],
  ] as const)('still fails with %s', (_why, where) => {
    expect(lintSql(index(where), CTX).map((f) => f.rule)).toEqual(['unique-index-existing'])
  })

  test('judges the predicate against the schema before the migration, not after it', () => {
    // The migration is what makes the column nullable; the gate reads the
    // database it meets, where the column is still NOT NULL.
    const ctx = lintContext(catalogOf(PREVIOUS), snapshot([table('users', [col('team_id', 'text', false), col('status', 'text', false)])]))
    expect(lintSql(index('status IS NULL'), ctx)).toEqual([])
  })

  test('--ci proves NOT NULL from the replaced release snapshot, and presumes nothing for an undeclared column', () => {
    const ctx = lintContext(new PresumedSchema([], new SchemaView(PREVIOUS)), PREVIOUS)
    expect(lintSql(index('status IS NULL'), ctx)).toEqual([])
    // Declared nullable: existing rows may match.
    expect(lintSql(index('team_id IS NULL'), ctx).map((f) => f.rule)).toEqual(['unique-index-existing'])
    // Undeclared: presumed NOT NULL for the other rules, but a presumption is not a proof.
    expect(lintSql(index('mystery IS NULL'), ctx).map((f) => f.rule)).toEqual(['unique-index-existing'])
  })

  test('#2361 statement 4: hub_id was NOT NULL until that migration, so the index constrains no row', () => {
    const incidents = (hubIdNotNull: boolean) =>
      snapshot([table('hub_incidents', [col('category', 'text', true), col('closed_at', 'timestamp'), col('hub_id', 'text', hubIdNotNull)])])
    const statement =
      'CREATE UNIQUE INDEX "hub_incidents_open_platform_unique" ON "hub_incidents" USING btree ("category") WHERE "hub_incidents"."closed_at" IS NULL AND "hub_incidents"."hub_id" IS NULL'
    const judged = (prev: DrizzleSnapshot) =>
      lintSql(statement, lintContext(new PresumedSchema([], new SchemaView(prev)), prev)).map((f) => f.rule)
    expect(judged(incidents(true))).toEqual([])
    expect(judged(incidents(false))).toEqual(['unique-index-existing'])
  })
})

/**
 * The exemption's premise is that N-1 cannot write a NULL where the index
 * looks for one. A pending `DROP NOT NULL` on that column falsifies it, so the
 * column loses the exemption wherever in the pending set the drop is: before
 * the index, after it, or in another file. The drop alone disqualifies; no
 * UPDATE is read.
 */
describe('a pending DROP NOT NULL takes the column out of the exemption', () => {
  const DROP_STATUS = 'ALTER TABLE users ALTER COLUMN status DROP NOT NULL'
  const BACKFILL = 'UPDATE users SET status = NULL WHERE team_id IS NULL'
  const INDEX = 'CREATE UNIQUE INDEX users_uq ON users USING btree (team_id) WHERE team_id IS NULL AND status IS NULL'
  // `--target` judges against the catalog, `--ci` against the presumed schema.
  const modes = {
    '--target': () => catalogOf(PREVIOUS),
    '--ci': () => new PresumedSchema([], new SchemaView(PREVIOUS)),
  }
  const judged = (live: () => CatalogSchema | PresumedSchema, pending: string[], judge: string) =>
    lintSql(judge, lintContext(new RelaxedSchema(live(), pending), PREVIOUS)).map((f) => f.rule)

  describe.each(Object.entries(modes))('%s', (_mode, live) => {
    test('the reviewer’s sequence fails: DROP NOT NULL, backfill NULLs, then the index', () => {
      const pending = [DROP_STATUS, BACKFILL, INDEX]
      expect(judged(live, pending, INDEX)).toEqual(['unique-index-existing'])
    })

    test('reordered, the index first, it still fails', () => {
      const pending = [INDEX, BACKFILL, DROP_STATUS]
      expect(judged(live, pending, INDEX)).toEqual(['unique-index-existing'])
    })

    test('the drop alone disqualifies: no UPDATE needs to appear', () => {
      expect(judged(live, [DROP_STATUS, INDEX], INDEX)).toEqual(['unique-index-existing'])
    })

    test('the drop is column-scoped: another column dropped, a still-NOT NULL column in the predicate, passes', () => {
      const dropOther = 'ALTER TABLE users ALTER COLUMN team_id DROP NOT NULL'
      expect(judged(live, [dropOther, INDEX], INDEX)).toEqual([])
    })

    test('the drop is table-scoped: the same column name on another table does not disqualify', () => {
      const dropNotesStatus = 'ALTER TABLE notes ALTER COLUMN status DROP NOT NULL'
      expect(judged(live, [dropNotesStatus, INDEX], INDEX)).toEqual([])
    })

    test('a schema-qualified and a multi-command drop are both seen', () => {
      expect(judged(live, ['ALTER TABLE public.users ALTER COLUMN status DROP NOT NULL'], INDEX)).toEqual(['unique-index-existing'])
      expect(
        judged(live, ['ALTER TABLE users ADD COLUMN scratch text, ALTER COLUMN status DROP NOT NULL, DROP COLUMN scratch'], INDEX),
      ).toEqual(['unique-index-existing'])
    })

    test('a DO block that drops NOT NULL cannot be attributed to a column, so it disqualifies them all', () => {
      const doBlock = 'DO $$ BEGIN ALTER TABLE users ALTER COLUMN status DROP NOT NULL; END $$'
      expect(judged(live, [doBlock], INDEX)).toEqual(['unique-index-existing'])
    })

    test('with no drop in the pending set the exemption stands', () => {
      expect(judged(live, ['ALTER TABLE users ADD COLUMN scratch text'], INDEX)).toEqual([])
    })

    test('only provenNotNull is withdrawn: the other rules still read the column as NOT NULL', () => {
      const ctx = lintContext(new RelaxedSchema(live(), [DROP_STATUS]), PREVIOUS)
      expect(ctx.live.column('public', 'users', 'status')).toMatchObject({ notNull: true, provenNotNull: false })
    })
  })

  test('#2361 statement 4 where hub_id’s NOT NULL is dropped by the same migration fails; without that drop it passes', () => {
    const incidents = snapshot([
      table('hub_incidents', [col('category', 'text', true), col('closed_at', 'timestamp'), col('hub_id', 'text', true)]),
    ])
    const statement =
      'CREATE UNIQUE INDEX "hub_incidents_open_platform_unique" ON "hub_incidents" USING btree ("category") WHERE "hub_incidents"."closed_at" IS NULL AND "hub_incidents"."hub_id" IS NULL'
    const drop = 'ALTER TABLE "hub_incidents" ALTER COLUMN "hub_id" DROP NOT NULL'
    const ctx = (pending: string[]) => lintContext(new RelaxedSchema(new PresumedSchema(pending, new SchemaView(incidents)), pending), incidents)
    expect(lintSql(statement, ctx([drop, statement])).map((f) => f.rule)).toEqual(['unique-index-existing'])
    expect(lintSql(statement, ctx([statement])).map((f) => f.rule)).toEqual([])
  })
})

describe('schema contract', () => {
  const withUsers = (columns: SnapshotColumn[], enums?: Record<string, string[]>) =>
    snapshot([table('users', columns), PREVIOUS.tables['public.notes'] as ReturnType<typeof table>], enums ?? { role: ['admin', 'member'] })
  const previousUsers = Object.values(PREVIOUS.tables['public.users'].columns)

  test('the previous snapshot against itself holds', () => {
    expect(compareSchemas(PREVIOUS, PREVIOUS)).toEqual([])
  })

  test('widening is allowed: varchar(n) → text, NOT NULL → nullable', () => {
    const cur = withUsers(
      previousUsers.map((c) =>
        c.name === 'display_name' ? { ...c, type: 'text' } : c.name === 'status' ? { ...c, notNull: false } : c,
      ),
    )
    expect(compareSchemas(PREVIOUS, cur)).toEqual([])
  })

  test('a column the previous release declares may not change type or become NOT NULL', () => {
    expect(compareSchemas(PREVIOUS, withUsers(previousUsers.map((c) => (c.name === 'team_id' ? { ...c, type: 'uuid' } : c))))).toEqual([
      'column public.users.team_id changed type text → uuid',
    ])
    expect(compareSchemas(PREVIOUS, withUsers(previousUsers.map((c) => (c.name === 'team_id' ? { ...c, notNull: true } : c))))).toEqual([
      'column public.users.team_id became NOT NULL',
    ])
  })

  test('a column becomes NOT NULL only where a constrain annotation admitted its SET NOT NULL, and only that column', () => {
    const tightened = withUsers(
      previousUsers.map((c) => (c.name === 'team_id' || c.name === 'display_name' ? { ...c, notNull: true } : c)),
    )
    expect(compareSchemas(PREVIOUS, tightened, new Set(['public.users.team_id']))).toEqual([
      'column public.users.display_name became NOT NULL',
    ])
    // A licence for a column on another table, or of the same name elsewhere, licenses nothing here.
    expect(compareSchemas(PREVIOUS, tightened, new Set(['public.notes.team_id', 'public.users.team']))).toHaveLength(2)
    // It licenses nullability only: a type change on the same column is still refused.
    const retyped = withUsers(previousUsers.map((c) => (c.name === 'team_id' ? { ...c, notNull: true, type: 'uuid' } : c)))
    expect(compareSchemas(PREVIOUS, retyped, new Set(['public.users.team_id']))).toEqual([
      'column public.users.team_id changed type text → uuid',
    ])
  })

  test('a column or table the previous release declares may be forgotten, unless INSERTs that omit it would fail', () => {
    // Forgetting is the step before contracting: the code stops declaring
    // it, the database keeps it, and the previous release still finds it.
    expect(compareSchemas(PREVIOUS, withUsers(previousUsers.filter((c) => c.name !== 'team_id')))).toEqual([])
    expect(compareSchemas(PREVIOUS, snapshot([table('users', previousUsers)], { role: ['admin', 'member'] }))).toEqual([])
    // status has a default, so omitting it is fine; body is NOT NULL with none.
    expect(compareSchemas(PREVIOUS, withUsers(previousUsers.filter((c) => c.name !== 'status')))).toEqual([])
    const notes = PREVIOUS.tables['public.notes']
    const forgotBody = withUsers(previousUsers)
    forgotBody.tables['public.notes'] = { ...notes, columns: { id: notes.columns.id, author: notes.columns.author } }
    expect(compareSchemas(PREVIOUS, forgotBody)).toEqual([
      expect.stringContaining('column public.notes.body is no longer declared but is NOT NULL with no default'),
    ])
  })

  test('an enum may gain values but never lose one', () => {
    expect(compareSchemas(PREVIOUS, withUsers(previousUsers, { role: ['admin', 'member', 'observer'] }))).toEqual([])
    expect(compareSchemas(PREVIOUS, withUsers(previousUsers, { role: ['admin'] }))).toEqual(["enum public.role lost value 'member'"])
  })

  test('a NOT NULL column added to a known table needs a default; one on a new table does not', () => {
    expect(compareSchemas(PREVIOUS, withUsers([...previousUsers, col('locale', 'text', true)]))).toHaveLength(1)
    expect(compareSchemas(PREVIOUS, withUsers([...previousUsers, col('locale', 'text', true, { default: "'en'" })]))).toEqual([])
    const withNewTable = withUsers(previousUsers)
    withNewTable.tables['public.things'] = table('things', [col('label', 'text', true)])
    expect(compareSchemas(PREVIOUS, withNewTable)).toEqual([])
  })
})


// ── Tier 2: --ci presumes, because it cannot look ───────────────────────────

describe('the CI source presumes every object it does not create exists', () => {
  const presumed = (...sql: string[]) => lintContext(new PresumedSchema(sql, new SchemaView(PREVIOUS)), PREVIOUS)

  test('a table the diff creates is new; every other table is presumed read by N-1', () => {
    const ctx = presumed('CREATE TABLE things (id text PRIMARY KEY, label text)')
    expect(lintSql('ALTER TABLE things ADD COLUMN owner text NOT NULL', ctx)).toEqual([])
    expect(lintSql('CREATE UNIQUE INDEX things_label_uq ON things (label)', ctx)).toEqual([])
    // `ledger` is in no snapshot, but CI cannot see the database, so it is presumed to exist.
    expect(lintSql('ALTER TABLE ledger ADD COLUMN owner text NOT NULL', ctx).map((f) => f.rule)).toEqual([
      'add-not-null-column-without-default',
    ])
  })

  test('a column the diff adds is new; an unknown column of an existing table is presumed NOT NULL', () => {
    const ctx = presumed('ALTER TABLE users ADD COLUMN locale text')
    expect(lintSql('ALTER TABLE users ADD CONSTRAINT users_locale_uq UNIQUE (locale)', ctx)).toEqual([])
    expect(lintSql('ALTER TABLE users ALTER COLUMN mystery DROP DEFAULT', ctx).map((f) => f.rule)).toEqual([
      'drop-default-not-null',
    ])
    // A column the previous snapshot declares nullable keeps that nullability.
    expect(lintSql('ALTER TABLE users ALTER COLUMN team_id DROP DEFAULT', ctx)).toEqual([])
  })
})

describe('annotations', () => {
  test('parse the documented form, and report a line that only looks like one', () => {
    expect(
      parseAnnotations(
        '-- migration-safety: allow column public.users.team_id because 1.4 stopped reading it (#1)\nALTER TABLE users DROP COLUMN team_id',
      ),
    ).toEqual({
      annotations: [{ verb: 'allow', object: 'column public.users.team_id', reason: '1.4 stopped reading it (#1)' }],
      malformed: [],
    })
    expect(parseAnnotations('-- migration-safety: allow column public.users.team_id').malformed).toHaveLength(1)
    expect(parseAnnotations('-- migration-safety allow nothing\nSELECT 1')).toEqual({ annotations: [], malformed: [] })
  })

  test('constrain is its own verb, needs a reason, and no other verb parses', () => {
    expect(
      parseAnnotations(
        '-- migration-safety: constrain column public.t.c because 1.4 refuses to write a row without c (#1)\nALTER TABLE t ALTER COLUMN c SET NOT NULL',
      ).annotations,
    ).toEqual([{ verb: 'constrain', object: 'column public.t.c', reason: '1.4 refuses to write a row without c (#1)' }])
    expect(parseAnnotations('-- migration-safety: constrain column public.t.c').malformed).toHaveLength(1)
    // A blanket form is not a form: it is reported, and fails the gate.
    expect(parseAnnotations('-- migration-safety: constrain all because the whole repo is reviewed anyway').malformed).toHaveLength(1)
    expect(parseAnnotations('-- migration-safety: permit column public.t.c because it is fine really').malformed).toHaveLength(1)
  })
})

describe('the backup manifest entry --target requires', () => {
  const entry = `postgres|20261029-101500|llamenos-postgres-20261029-101500.dump.age|4096|${'a'.repeat(64)}|daily`

  test('is the line backup-postgres.sh appends', () => {
    expect(parseBackupEntry(entry)).toEqual({
      takenAt: new Date('2026-10-29T10:15:00Z'),
      file: 'llamenos-postgres-20261029-101500.dump.age',
      bytes: 4096,
    })
    const script = readFileSync(
      join(ROOT, 'deploy', 'ansible', 'roles', 'backup-postgres', 'templates', 'backup-postgres.sh.j2'),
      'utf-8',
    )
    expect(script).toContain('MANIFEST_ENTRY="postgres|${TIMESTAMP}|${FILENAME}|${FINAL_SIZE}|${DUMP_SHA256}|${BACKUP_TYPE}"')
    expect(script).toContain('TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"')
    expect(script).toContain('FILENAME="llamenos-postgres-${TIMESTAMP}.dump.age"')
  })

  test.each([
    ['', 'not a backup-postgres.sh manifest entry'],
    ['rustfs|20261029-101500|x|1|y|daily', 'not a backup-postgres.sh manifest entry'],
    [entry.replace('|4096|', '|0|'), 'empty file'],
    [entry.replace('20261029-101500|', '20261399-101500|'), 'impossible timestamp'],
  ])('rejects %p', (bad, why) => {
    expect(parseBackupEntry(bad)).toEqual(expect.stringContaining(why))
  })
})

// ── Tier 3: --ci end to end ──────────────────────────────────────────────────

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

/**
 * A scratch git repo holding a copy of this repo's drizzle tree up to the
 * cutover (the numbered line), committed: the base. The scenarios below add
 * numbered files after it and timestamped ones named as if generated at the
 * cutover; a timestamped migration main has landed since would be one more
 * head they do not model, and would sort after them.
 */
function scratchRepo(): { root: string; base: string } {
  const root = tmpDir('migration-safety-')
  cpSync(join(ROOT, 'drizzle'), join(root, 'drizzle'), {
    recursive: true,
    filter: (src) => !TIMESTAMP_PREFIX.test(prefixOf(basename(src)) ?? ''),
  })
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'base')
  return { root, base: git(root, 'rev-parse', 'HEAD') }
}

function migrationsOf(root: string): string {
  return join(root, 'drizzle', 'migrations')
}

function newestSnapshotFile(metaDir: string): string {
  return readdirSync(metaDir).filter((f) => f.endsWith('_snapshot.json')).sort().at(-1) as string
}

/**
 * A timestamped migration as `bun run db:generate` writes it: its SQL, and a
 * snapshot whose `prevIds` name `parents` (default: the tree's newest).
 */
function addGenerated(root: string, prefix: string, name: string, sql: string, parents?: string[]): string {
  const meta = join(migrationsOf(root), 'meta')
  const parentFiles = parents ?? [newestSnapshotFile(meta)]
  const parentSnaps = parentFiles.map((f) => JSON.parse(readFileSync(join(meta, f), 'utf-8')) as { id: string })
  const id = randomUUID()
  const body = { ...parentSnaps[0], id, prevId: parentSnaps[0].id, prevIds: parentSnaps.map((p) => p.id) }
  writeFileSync(join(meta, `${prefix}_snapshot.json`), JSON.stringify(body))
  writeFileSync(join(migrationsOf(root), `${prefix}_${name}.sql`), sql)
  return `${prefix}_snapshot.json`
}

/** A new migration. Left untracked: the gate judges uncommitted files too. */
function addMigration(root: string, name: string, sql: string): void {
  writeFileSync(join(migrationsOf(root), name), sql)
}

/** No database is reachable: DATABASE_URL names a port nothing listens on. */
function runCi(root: string, base: string): { code: number; out: string } {
  const r = Bun.spawnSync(
    [process.execPath, join(ROOT, 'scripts', 'check-migration-safety.ts'), '--ci', '--base', base, '--root', root],
    { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' } },
  )
  return { code: r.exitCode, out: `${r.stdout.toString()}${r.stderr.toString()}` }
}

function withRepo(fn: (root: string, base: string) => void): void {
  const { root, base } = scratchRepo()
  try {
    fn(root, base)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const DROP_TEAM_ID = 'ALTER TABLE "users" DROP COLUMN "team_id";'
const allow = (object: string) => `-- migration-safety: allow ${object} because the previous release no longer reads it\n`

describe('--ci end to end, with no database', () => {
  test('a tree that adds no migration passes', () => {
    withRepo((root, base) => {
      const r = runCi(root, base)
      expect(r.out).toContain('judged 0 pending migration file(s)')
      expect(r.code).toBe(0)
    })
  })

  test('the replaced release is what the settled files build: the newest legacy snapshot at or before the last one', () => {
    const graph = MigrationGraph.load(join(ROOT, 'drizzle', 'migrations', 'meta'))
    const files = listMigrationFiles(join(ROOT, 'drizzle', 'migrations'))
    expect(builtSchema(graph, files).label).toBe(builtSchema(graph).label as string)
    // 0030-0032 are hand-written and have no snapshot of their own.
    expect(builtSchema(graph, ['0031_remove_phone_plain.sql']).label).toMatch(/^00(2\d|3[01])_snapshot\.json$/)
    expect(builtSchema(graph, ['0000_a.sql']).label).toBe('0000_snapshot.json')
    expect(builtSchema(graph, []).label).toBeUndefined()
  })

  test('GATE THE GATE: a new migration dropping a column the previous release declares fails', () => {
    withRepo((root, base) => {
      addMigration(root, '9999_gate.sql', DROP_TEAM_ID)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('9999_gate.sql statement 0: drop-column column public.users.team_id')
    })
  })

  test('GATE THE GATE: an annotation for a column the previous release still declares fails', () => {
    withRepo((root, base) => {
      addMigration(root, '9999_gate.sql', allow('column public.users.team_id') + DROP_TEAM_ID)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('the annotation for column public.users.team_id is rejected')
    })
  })

  test('a committed migration is judged as well as an untracked one', () => {
    withRepo((root, base) => {
      addMigration(root, '9999_gate.sql', DROP_TEAM_ID)
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'branch')
      expect(runCi(root, base).out).toContain('drop-column column public.users.team_id')
      expect(runCi(root, 'HEAD').out).toContain('judged 0 pending migration file(s)')
    })
  })

  test('an annotation for an object the previous release does not declare is honoured', () => {
    withRepo((root, base) => {
      addMigration(root, '9998_expand.sql', 'ALTER TABLE users ADD COLUMN scratch_note text;')
      addMigration(root, '9999_contract.sql', 'ALTER TABLE users DROP COLUMN scratch_note;')
      expect(runCi(root, base).code).toBe(1)
      addMigration(root, '9999_contract.sql', allow('column public.users.scratch_note') + 'ALTER TABLE users DROP COLUMN scratch_note;')
      const r = runCi(root, base)
      expect(r.out).toContain('1 finding(s) allowed by verified annotations')
      expect(r.code).toBe(0)
    })
  })

  test('expand/contract lifecycle: forget a column, ship it, then drop it with an annotation', () => {
    withRepo((root, base) => {
      const meta = join(migrationsOf(root), 'meta')
      const latest = JSON.parse(readFileSync(join(meta, newestSnapshotFile(meta)), 'utf-8')) as DrizzleSnapshot & { id: string }
      latest.id = randomUUID()
      delete latest.tables['public.users'].columns.team_id
      // Release N forgets users.team_id: the drizzle schema stops declaring
      // it and the migration drizzle-kit generated has its DROP removed.
      writeFileSync(join(meta, '9990_snapshot.json'), JSON.stringify(latest))
      addMigration(root, '9990_forget_team_id.sql', '-- users.team_id is no longer declared; dropped a release later.\n')
      expect(runCi(root, base).code).toBe(0)

      // Dropping it in the same change is rejected even with an annotation:
      // the release being replaced still reads it.
      addMigration(root, '9991_drop_team_id.sql', allow('column public.users.team_id') + DROP_TEAM_ID)
      expect(runCi(root, base).out).toContain('the annotation for column public.users.team_id is rejected')
      rmSync(join(migrationsOf(root), '9991_drop_team_id.sql'))

      // N ships: its files are on the base the next change is judged against.
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'release N')
      const n = git(root, 'rev-parse', 'HEAD')

      // N+1 drops it: rejected without the annotation, accepted with it.
      addMigration(root, '9991_drop_team_id.sql', DROP_TEAM_ID)
      expect(runCi(root, n).out).toContain('drop-column column public.users.team_id')
      addMigration(root, '9991_drop_team_id.sql', allow('column public.users.team_id') + DROP_TEAM_ID)
      const r = runCi(root, n)
      expect(r.out).toContain('against 9990_snapshot.json')
      expect(r.out).toContain('1 finding(s) allowed by verified annotations')
      expect(r.code).toBe(0)
    })
  })

  test('GATE THE GATE: a DROP NOT NULL in one pending file takes the column out of the exemption in a later one', () => {
    withRepo((root, base) => {
      const index =
        'CREATE UNIQUE INDEX "users_open_uq" ON "users" USING btree ("team_id") WHERE "users"."team_id" IS NULL AND "users"."status" IS NULL;'
      addMigration(root, '9999_index.sql', index)
      expect(runCi(root, base).code).toBe(0)

      addMigration(root, '9998_relax.sql', 'ALTER TABLE "users" ALTER COLUMN "status" DROP NOT NULL;')
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('9999_index.sql statement 0: unique-index-existing column public.users.team_id')
    })
  })

  test('break-it fixtures pass as real files; the real DROP COLUMN in every spelling fails', () => {
    withRepo((root, base) => {
      addMigration(
        root,
        '9990_break_it.sql',
        [
          '-- DROP TABLE users\nCREATE TABLE notes_templates (body text);',
          "INSERT INTO notes_templates VALUES ('drop table x; DROP COLUMN y');",
          "COMMENT ON TABLE notes_templates IS 'RENAME TO';",
          'CREATE FUNCTION scratch_fn() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DROP TABLE users; END $$;',
        ].join('\n--> statement-breakpoint\n'),
      )
      expect(runCi(root, base)).toMatchObject({ code: 0 })

      for (const spelling of [DROP_TEAM_ID, 'alter table users drop column team_id;', 'alter table\n users\n drop\n column team_id;']) {
        addMigration(root, '9999_real.sql', spelling)
        const r = runCi(root, base)
        expect(r.code).toBe(1)
        expect(r.out).toContain('9999_real.sql statement 0: drop-column column public.users.team_id')
      }
    })
  })

  test('statement indexes are the runner’s: chunks between breakpoints', () => {
    withRepo((root, base) => {
      addMigration(
        root,
        '9999_multi.sql',
        'CREATE TABLE a (x text);--> statement-breakpoint\nCREATE TABLE b (y text);\n--> statement-breakpoint\nTRUNCATE users;',
      )
      expect(runCi(root, base).out).toContain('9999_multi.sql statement 2: truncate table public.users')
    })
  })

  test('a concurrent migration may land after one that sorts later (#2391)', () => {
    withRepo((root) => {
      // Two branches each generate a migration on 0069. The later-named one
      // lands first; the earlier-named one is then judged against it.
      const fork = newestSnapshotFile(join(migrationsOf(root), 'meta'))
      addGenerated(root, '20261030120000', 'branch_b', 'CREATE TABLE branch_b (x text);', [fork])
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'B lands')
      const afterB = git(root, 'rev-parse', 'HEAD')
      addGenerated(root, '20261030110000', 'branch_a', 'CREATE TABLE branch_a (x text);', [fork])
      const r = runCi(root, afterB)
      expect(r.out).toContain('20261030110000_branch_a.sql (before 20261030120000_branch_b.sql): concurrent migrations')
      expect(r.code).toBe(0)
    })
  })

  test('a migration that sorts before one it descends from is rejected', () => {
    withRepo((root) => {
      const b = addGenerated(root, '20261030120000', 'parent', 'CREATE TABLE parent_t (x text);')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'parent lands')
      const base = git(root, 'rev-parse', 'HEAD')
      // A child of 20261030120000 named to sort before it.
      addGenerated(root, '20261030110000', 'child', 'CREATE TABLE child_t (x text);', [b])
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('sorts before its own parent 20261030120000_snapshot.json')
    })
  })

  test('a numbered file landing after a timestamped one is not concurrent with it, and is rejected', () => {
    withRepo((root) => {
      addGenerated(root, '20261030120000', 'ts', 'CREATE TABLE ts_t (x text);')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'timestamped lands')
      const base = git(root, 'rev-parse', 'HEAD')
      addMigration(root, '0070_numbered.sql', 'CREATE TABLE numbered_t (x text);')
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('0070_numbered.sql sorts before 20261030120000_ts.sql')
    })
  })

  test('history cannot be rewritten: edited or deleted files, out-of-order names, stray annotations', () => {
    const cases: [string, (root: string) => void, string][] = [
      ['an existing migration edited', (root) => writeFileSync(join(migrationsOf(root), '0024_ep03_teams_tags.sql'), 'SELECT 1;'), 'is edited here'],
      ['an existing migration deleted', (root) => rmSync(join(migrationsOf(root), '0024_ep03_teams_tags.sql')), 'is deleted here'],
      [
        'an existing snapshot edited to forget a column',
        (root) => {
          const p = join(migrationsOf(root), 'meta', newestSnapshotFile(join(migrationsOf(root), 'meta')))
          const s = JSON.parse(readFileSync(p, 'utf-8')) as DrizzleSnapshot
          delete s.tables['public.users'].columns.team_id
          writeFileSync(p, JSON.stringify(s))
        },
        'is edited here',
      ],
      ['a new file named to sort among existing ones', (root) => addMigration(root, '0000_aaa_early.sql', 'CREATE TABLE early (x text);'), 'sorts before'],
      ['an annotation that matches no finding', (root) => addMigration(root, '9999_x.sql', `${allow('table public.x')}SELECT 1;`), 'matches no finding'],
      ['an annotation without a reason', (root) => addMigration(root, '9999_x.sql', '-- migration-safety: allow table public.x\nSELECT 1;'), 'unreadable annotation'],
    ]
    for (const [name, mutate, expected] of cases) {
      withRepo((root, base) => {
        mutate(root)
        const r = runCi(root, base)
        expect(r.code, name).toBe(1)
        expect(r.out, name).toContain(expected)
      })
    }
  })

  test('meta files other than snapshots are not migrations: the retired journal is migration:claims\' business', () => {
    withRepo((root, base) => {
      writeFileSync(join(migrationsOf(root), 'meta', '_journal.json'), '{"entries":[]}\n')
      addMigration(root, '9999_ok.sql', 'CREATE TABLE ok (x text);')
      expect(runCi(root, base).code).toBe(0)
    })
  })

  test('BREAK IT: --base with no value exits 2 instead of being read as a base (#3023)', () => {
    for (const argv of [['--ci', '--base', ''], ['--ci', '--base']]) {
      const r = Bun.spawnSync([process.execPath, join(ROOT, 'scripts', 'check-migration-safety.ts'), ...argv], { stderr: 'pipe' })
      expect(r.exitCode).toBe(2)
      expect(r.stderr.toString()).toContain('--base needs a value')
    }
  })

  test('the mode is mandatory and singular', () => {
    for (const argv of [[], ['--ci', '--target']]) {
      const r = Bun.spawnSync([process.execPath, join(ROOT, 'scripts', 'check-migration-safety.ts'), ...argv])
      expect(r.exitCode).toBe(2)
    }
  })
})

// ── Tightening a column the previous release still uses (#2468) ─────────────

/**
 * The defect class #2468 is about: `active_calls.hub_id` is nullable in the
 * base tree, and the application refuses hubless calls since #2467, but the
 * schema only enforces that once a migration may SET NOT NULL / add the FK.
 * The gate must still refuse that migration unannotated, admit it with a
 * reviewed `constrain` annotation, and let the annotation license nothing
 * beyond its own statement.
 */
describe('constrain: a reviewed tightening of a column the previous release still uses', () => {
  const SET_HUB_NOT_NULL = 'ALTER TABLE "active_calls" ALTER COLUMN "hub_id" SET NOT NULL;'
  const SET_RECORD_HUB_NOT_NULL = 'ALTER TABLE "call_records" ALTER COLUMN "hub_id" SET NOT NULL;'
  const HUB_FK =
    'ALTER TABLE "active_calls" ADD CONSTRAINT "active_calls_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id") ON DELETE cascade ON UPDATE no action;'
  const HUB_CHECK = `ALTER TABLE "active_calls" ADD CONSTRAINT "active_calls_hub_id_not_blank" CHECK ("hub_id" <> '');`
  const REASON = 'CallsService refuses a call without a hub since #2467, so the previous release never writes NULL'
  const constrain = (object: string, reason = REASON) => `-- migration-safety: constrain ${object} because ${reason}\n`
  const HUB = 'column public.active_calls.hub_id'
  const RECORD_HUB = 'column public.call_records.hub_id'

  /** Release N's drizzle schema: the newest snapshot, with `columns` declared NOT NULL. */
  function declareNotNull(root: string, ...columns: [table: string, column: string][]): void {
    const meta = join(migrationsOf(root), 'meta')
    const s = JSON.parse(readFileSync(join(meta, newestSnapshotFile(meta)), 'utf-8')) as DrizzleSnapshot & { id: string }
    s.id = randomUUID()
    for (const [t, c] of columns) s.tables[`public.${t}`].columns[c].notNull = true
    writeFileSync(join(meta, '9990_snapshot.json'), JSON.stringify(s))
  }

  test('GATE THE GATE: an unannotated SET NOT NULL on an existing column is refused with the message it always had', () => {
    withRepo((root, base) => {
      declareNotNull(root, ['active_calls', 'hub_id'])
      addMigration(root, '9990_hub_not_null.sql', SET_HUB_NOT_NULL)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain(
        '9990_hub_not_null.sql statement 0: set-not-null column public.active_calls.hub_id: the previous release ' +
          'may still write NULL, or omit the column on INSERT. Use expand/contract (docs/runbooks/migrations.md).',
      )
      expect(r.out).toMatch(/schema contract vs \S+: column public\.active_calls\.hub_id became NOT NULL/)
      expect(r.out).toContain('FAILED: 2 violation(s)')
    })
  })

  test('GATE THE GATE: an unannotated FK or CHECK on an existing column is refused with the message it always had', () => {
    for (const [sql, contype] of [
      [HUB_FK, 'CONSTR_FOREIGN'],
      [HUB_CHECK, 'CONSTR_CHECK'],
    ] as const) {
      withRepo((root, base) => {
        addMigration(root, '9990_hub_fk.sql', sql)
        const r = runCi(root, base)
        expect(r.code).toBe(1)
        expect(r.out).toContain(
          `9990_hub_fk.sql statement 0: add-constraint-existing column public.active_calls.hub_id [${contype}]: ` +
            'the previous release writes rows the new constraint rejects. Use expand/contract (docs/runbooks/migrations.md).',
        )
      })
    }
  })

  test('an annotated SET NOT NULL is admitted, part 3 accepts that column becoming NOT NULL, and the reason is printed', () => {
    withRepo((root, base) => {
      declareNotNull(root, ['active_calls', 'hub_id'])
      addMigration(root, '9990_hub_not_null.sql', constrain(HUB) + SET_HUB_NOT_NULL)
      const r = runCi(root, base)
      expect(r.out).toContain('1 tightening(s) admitted by constrain annotations')
      expect(r.out).toContain(`9990_hub_not_null.sql statement 0: set-not-null ${HUB} admitted by constrain annotation: because ${REASON}`)
      expect(r.out).not.toContain('became NOT NULL')
      expect(r.code).toBe(0)
    })
  })

  test('annotated FK and CHECK additions are admitted, including the DO block drizzle wraps an FK in', () => {
    withRepo((root, base) => {
      addMigration(
        root,
        '9990_hub_constraints.sql',
        [
          constrain(HUB) + HUB_FK,
          constrain(HUB) + HUB_CHECK,
          constrain(HUB) + `DO $$ BEGIN\n ${HUB_FK}\nEXCEPTION\n WHEN duplicate_object THEN null;\nEND $$;`,
        ].join('\n--> statement-breakpoint\n'),
      )
      const r = runCi(root, base)
      expect(r.out).toContain('3 tightening(s) admitted by constrain annotations')
      expect(r.code).toBe(0)
    })
  })

  test('GATE THE GATE: an annotation on migration A does not license an unannotated tightening in migration B', () => {
    withRepo((root, base) => {
      declareNotNull(root, ['active_calls', 'hub_id'], ['call_records', 'hub_id'])
      addMigration(root, '9990_a.sql', constrain(HUB) + SET_HUB_NOT_NULL)
      addMigration(root, '9991_b.sql', SET_RECORD_HUB_NOT_NULL)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`9991_b.sql statement 0: set-not-null ${RECORD_HUB}: the previous release may still write NULL`)
      expect(r.out).toMatch(/schema contract vs \S+: column public\.call_records\.hub_id became NOT NULL/)
      // A's own tightening stays admitted, and its column is not reported.
      expect(r.out).toContain(`9990_a.sql statement 0: set-not-null ${HUB} admitted by constrain annotation`)
      expect(r.out).not.toContain('column public.active_calls.hub_id became NOT NULL')
      expect(r.out).toContain('FAILED: 2 violation(s)')
    })
  })

  test('GATE THE GATE: the same column in migration B is still refused, though A annotated it', () => {
    withRepo((root, base) => {
      declareNotNull(root, ['active_calls', 'hub_id'])
      addMigration(root, '9990_a.sql', constrain(HUB) + SET_HUB_NOT_NULL)
      addMigration(root, '9991_b.sql', HUB_FK)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`9991_b.sql statement 0: add-constraint-existing ${HUB} [CONSTR_FOREIGN]`)
      expect(r.out).toContain('FAILED: 1 violation(s)')
    })
  })

  test('GATE THE GATE: an annotation licenses its own statement only, not the next one in the same file', () => {
    withRepo((root, base) => {
      declareNotNull(root, ['active_calls', 'hub_id'])
      addMigration(root, '9990_a.sql', `${constrain(HUB)}${SET_HUB_NOT_NULL}\n--> statement-breakpoint\n${HUB_FK}`)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`9990_a.sql statement 1: add-constraint-existing ${HUB} [CONSTR_FOREIGN]`)
    })
  })

  test('GATE THE GATE: an annotation placed in another migration matches nothing there, and licenses nothing here', () => {
    withRepo((root, base) => {
      declareNotNull(root, ['active_calls', 'hub_id'])
      addMigration(root, '9990_a.sql', `${constrain(HUB)}CREATE TABLE scratch_t (x text);`)
      addMigration(root, '9991_b.sql', SET_HUB_NOT_NULL)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`9990_a.sql statement 0: the annotation for ${HUB} matches no finding in this statement`)
      expect(r.out).toContain(`9991_b.sql statement 0: set-not-null ${HUB}: the previous release may still write NULL`)
      expect(r.out).toMatch(/column public\.active_calls\.hub_id became NOT NULL/)
    })
  })

  test('a constrain annotation is refused when it is a token, disagrees with the schema, or covers a contraction', () => {
    const cases: [string, (root: string) => void, string][] = [
      [
        'a reason that is a token',
        (root) => {
          declareNotNull(root, ['active_calls', 'hub_id'])
          addMigration(root, '9990_x.sql', constrain(HUB, 'reviewed') + SET_HUB_NOT_NULL)
        },
        `the constrain annotation for ${HUB} is rejected: its reason "reviewed" is 1 word(s)`,
      ],
      [
        'a SET NOT NULL the drizzle schema does not declare',
        (root) => addMigration(root, '9990_x.sql', constrain(HUB) + SET_HUB_NOT_NULL),
        `the constrain annotation for ${HUB} is rejected: the release being deployed declares it nullable`,
      ],
      [
        'a column the release being deployed no longer declares',
        (root) => {
          const meta = join(migrationsOf(root), 'meta')
          const s = JSON.parse(readFileSync(join(meta, newestSnapshotFile(meta)), 'utf-8')) as DrizzleSnapshot & { id: string }
          s.id = randomUUID()
          delete s.tables['public.active_calls'].columns.hub_id
          writeFileSync(join(meta, '9990_snapshot.json'), JSON.stringify(s))
          addMigration(root, '9990_x.sql', constrain(HUB) + HUB_FK)
        },
        `the constrain annotation for ${HUB} is rejected: the release being deployed does not declare it`,
      ],
      [
        'a drop',
        (root) => addMigration(root, '9990_x.sql', constrain('column public.users.team_id') + DROP_TEAM_ID),
        'constrain admits only set-not-null, add-constraint-existing, unique-index-existing, and this statement\'s findings on it are drop-column',
      ],
    ]
    for (const [name, mutate, expected] of cases) {
      withRepo((root, base) => {
        mutate(root)
        const r = runCi(root, base)
        expect(r.code, name).toBe(1)
        expect(r.out, name).toContain(expected)
        expect(r.out, name).not.toContain('admitted by constrain annotation')
      })
    }
  })

  test('constrain admits the tightening only: a retype of the same column in the same statement is still refused', () => {
    withRepo((root, base) => {
      declareNotNull(root, ['active_calls', 'hub_id'])
      addMigration(
        root,
        '9990_x.sql',
        `${constrain(HUB)}ALTER TABLE "active_calls" ALTER COLUMN "hub_id" SET NOT NULL, ALTER COLUMN "hub_id" SET DATA TYPE varchar(64);`,
      )
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`9990_x.sql statement 0: alter-column-type ${HUB}`)
      expect(r.out).toContain(`9990_x.sql statement 0: set-not-null ${HUB} admitted by constrain annotation`)
      expect(r.out).toContain('FAILED: 1 violation(s)')
    })
  })

  test('allow is not a way around it: allow on a tightening is refused, and points at constrain', () => {
    withRepo((root, base) => {
      declareNotNull(root, ['active_calls', 'hub_id'])
      addMigration(root, '9990_x.sql', allow(HUB) + SET_HUB_NOT_NULL)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain(`the annotation for ${HUB} is rejected: the release being replaced`)
      expect(r.out).toContain(`annotate \`-- migration-safety: constrain ${HUB} because`)
      expect(r.out).toContain(`9990_x.sql statement 0: set-not-null ${HUB}: the previous release may still write NULL`)
    })
  })

  test('judged against a real catalog (the --target input) the outcome is the same: refused bare, admitted annotated', async () => {
    const { root } = scratchRepo()
    try {
      const migrations = migrationsOf(root)
      const settled = listMigrationFiles(migrations)
      const shipped = builtSchema(MigrationGraph.load(join(migrations, 'meta')), settled).snapshot
      declareNotNull(root, ['active_calls', 'hub_id'])
      const input = (sql: string) => {
        addMigration(root, '9990_hub_not_null.sql', sql)
        return { root, settled, pending: ['9990_hub_not_null.sql'], live: catalogOf(shipped), preflight: [] }
      }

      const bare = await judge(input(SET_HUB_NOT_NULL))
      expect(bare.violations.map((v) => v.message)).toEqual([
        expect.stringContaining(`9990_hub_not_null.sql statement 0: set-not-null ${HUB}: the previous release may still write NULL`),
        expect.stringMatching(/column public\.active_calls\.hub_id became NOT NULL$/),
      ])
      expect(bare.constrained).toEqual([])

      const annotated = await judge(input(constrain(HUB) + SET_HUB_NOT_NULL))
      expect(annotated.violations).toEqual([])
      expect(annotated.constrained).toEqual([
        { file: '9990_hub_not_null.sql', statementIndex: 0, finding: `set-not-null ${HUB}`, reason: REASON },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ── Reset releases (#3263, the decision in #3068) ───────────────────────────

/**
 * #3068: no real data until 2027, so a release that changes a data shape resets
 * the deployment instead of migrating it. A file declares that with a reset
 * annotation; the gate then stops asking whether the previous release can run
 * against it, and nothing else. Each check below is shown to fail: the same
 * file without the annotation, an ordering or history violation the annotation
 * is held not to excuse, and the sunset switch.
 */
describe('reset releases', () => {
  const RESET = '-- migration-safety: reset because #3068: hub keys move from format 1 to sealed envelopes\n'

  test('the annotation parses, takes no object, and is read from the leading comment block only', () => {
    expect(parseResetAnnotation(`${RESET}ALTER TABLE t DROP COLUMN c;`)).toEqual({
      reasons: ['hub keys move from format 1 to sealed envelopes'],
      problems: [],
    })
    // Blank lines and other comments may precede it.
    expect(parseResetAnnotation(`-- header\n\n${RESET}SELECT 1;`).reasons).toHaveLength(1)
    // Inside a statement it is not a licence, it is a failure.
    const inBody = parseResetAnnotation(`SELECT 1;\n--> statement-breakpoint\n${RESET}SELECT 2;`)
    expect(inBody.reasons).toEqual([])
    expect(inBody.problems).toEqual([expect.stringContaining('not in the file\'s leading comment block')])
    // A reason of a word or two, and a repeated declaration, are failures.
    expect(parseResetAnnotation('-- migration-safety: reset because #3068: ok\nSELECT 1;').problems).toEqual([
      expect.stringContaining('under 3 words'),
    ])
    expect(parseResetAnnotation(`${RESET}${RESET}SELECT 1;`).problems).toEqual([expect.stringContaining('more than once')])
  })

  test('a reset line is not an object annotation, and a malformed one is still reported', () => {
    expect(parseAnnotations(`${RESET}SELECT 1`)).toEqual({ annotations: [], malformed: [] })
    // Not the documented form: no `#3068:`, so it is neither reset nor an allow/constrain.
    expect(parseAnnotations('-- migration-safety: reset because the schema changes\nSELECT 1').malformed).toHaveLength(1)
    expect(parseAnnotations('-- migration-safety: reset\nSELECT 1').malformed).toHaveLength(1)
    expect(parseResetAnnotation('-- migration-safety: reset because the schema changes\nSELECT 1').reasons).toEqual([])
  })

  test('GATE THE GATE: a DROP TABLE in a reset-annotated file passes --ci, and the same file without the annotation fails', () => {
    withRepo((root, base) => {
      addMigration(root, '9999_reset.sql', 'DROP TABLE "notes";')
      const bare = runCi(root, base)
      expect(bare.code).toBe(1)
      expect(bare.out).toContain('9999_reset.sql statement 0: drop table public.notes')

      addMigration(root, '9999_reset.sql', `${RESET}DROP TABLE "notes";`)
      const reset = runCi(root, base)
      expect(reset.out).toContain('9999_reset.sql drop table public.notes (statement 0) licensed by reset annotation: because #3068: hub keys move')
      expect(reset.out).toContain('1 finding(s) licensed by reset annotations')
      expect(reset.code).toBe(0)
    })
  })

  test('it licenses every N-1 compatibility finding of its own file: drops, NOT NULL, constraints, retypes', () => {
    withRepo((root, base) => {
      addMigration(
        root,
        '9999_reset.sql',
        RESET +
          [
            DROP_TEAM_ID,
            'ALTER TABLE "active_calls" ALTER COLUMN "hub_id" SET NOT NULL;',
            'ALTER TABLE "users" ADD CONSTRAINT "users_status_ck" CHECK ("status" <> \'\');',
            'ALTER TABLE "users" ALTER COLUMN "display_name" SET DATA TYPE uuid USING display_name::uuid;',
          ].join('\n--> statement-breakpoint\n'),
      )
      const r = runCi(root, base)
      for (const f of ['drop-column column public.users.team_id', 'set-not-null column public.active_calls.hub_id', 'add-constraint-existing', 'alter-column-type column public.users.display_name']) {
        expect(r.out).toContain(f)
      }
      expect(r.code).toBe(0)
    })
  })

  test('it covers its own file and no other: a sibling file without the annotation still fails', () => {
    withRepo((root, base) => {
      addMigration(root, '9998_reset.sql', `${RESET}DROP TABLE "notes";`)
      addMigration(root, '9999_plain.sql', DROP_TEAM_ID)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('9999_plain.sql statement 0: drop-column column public.users.team_id')
      expect(r.out).not.toContain('9998_reset.sql statement 0: drop table')
    })
  })

  test('a reset annotation does not excuse a file that sorts before one it descends from', () => {
    withRepo((root) => {
      const b = addGenerated(root, '20261030120000', 'parent', 'CREATE TABLE parent_t (x text);')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'parent lands')
      const base = git(root, 'rev-parse', 'HEAD')
      addGenerated(root, '20261030110000', 'child', `${RESET}CREATE TABLE child_t (x text);`, [b])
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('sorts before its own parent 20261030120000_snapshot.json')
    })
  })

  test('a reset annotation does not excuse a numbered file named to sort among settled ones', () => {
    withRepo((root, base) => {
      addMigration(root, '0000_aaa_early.sql', `${RESET}CREATE TABLE early (x text);`)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('sorts before')
    })
  })

  test('a reset annotation does not excuse an edited or a deleted settled migration', () => {
    const settled = '0024_ep03_teams_tags.sql'
    withRepo((root, base) => {
      writeFileSync(join(migrationsOf(root), settled), `${RESET}SELECT 1;`)
      const edited = runCi(root, base)
      expect(edited.code).toBe(1)
      expect(edited.out).toContain('is edited here')
    })
    withRepo((root, base) => {
      addMigration(root, '9999_reset.sql', `${RESET}DROP TABLE "notes";`)
      rmSync(join(migrationsOf(root), settled))
      const deleted = runCi(root, base)
      expect(deleted.code).toBe(1)
      expect(deleted.out).toContain('is deleted here')
    })
  })

  test('a reset annotation does not excuse SQL the gate cannot parse or judge', () => {
    withRepo((root, base) => {
      for (const [sql, expected] of [
        ['ALTER TABL users DROP COLUMN team_id;', 'parse-error'],
        ["DO $$ BEGIN EXECUTE 'DROP TABLE notes'; END $$;", 'dynamic-sql'],
        ["DO $$ BEGIN PERFORM 1; END $$ LANGUAGE plpython3u;", 'unjudgeable-do'],
      ]) {
        addMigration(root, '9999_reset.sql', RESET + sql)
        const r = runCi(root, base)
        expect(r.code, sql).toBe(1)
        expect(r.out, sql).toContain(expected)
      }
    })
  })

  test('it does not weaken allow or constrain: a rejected allow in a reset file is still rejected', () => {
    withRepo((root, base) => {
      addMigration(root, '9999_reset.sql', RESET + allow('column public.users.team_id') + DROP_TEAM_ID)
      const r = runCi(root, base)
      expect(r.code).toBe(1)
      expect(r.out).toContain('the annotation for column public.users.team_id is rejected')
    })
  })

  test('a misplaced, repeated or malformed reset annotation fails', () => {
    withRepo((root, base) => {
      const cases: [string, string][] = [
        [`SELECT 1;\n--> statement-breakpoint\n${RESET}DROP TABLE "notes";`, "not in the file's leading comment block"],
        [`${RESET}${RESET}DROP TABLE "notes";`, 'more than once'],
        ['-- migration-safety: reset because #3068: ok\nDROP TABLE "notes";', 'under 3 words'],
        ['-- migration-safety: reset because the data shape changes\nDROP TABLE "notes";', 'unreadable annotation'],
      ]
      for (const [sql, expected] of cases) {
        addMigration(root, '9999_reset.sql', sql)
        const r = runCi(root, base)
        expect(r.code, sql).toBe(1)
        expect(r.out, sql).toContain(expected)
      }
    })
  })

  test('the schema contract (part 3) is licensed by a reset file too, and refuses without one', () => {
    withRepo((root, base) => {
      const meta = join(migrationsOf(root), 'meta')
      const latest = JSON.parse(readFileSync(join(meta, newestSnapshotFile(meta)), 'utf-8')) as DrizzleSnapshot & { id: string }
      // The newest snapshot declares users.team_id as a type the replaced release does not.
      latest.id = randomUUID()
      latest.tables['public.users'].columns.team_id.type = 'uuid'
      writeFileSync(join(meta, '9990_snapshot.json'), JSON.stringify(latest))
      addMigration(root, '9990_retype.sql', '-- type changed in the drizzle schema only\nSELECT 1;')
      const bare = runCi(root, base)
      expect(bare.code).toBe(1)
      expect(bare.out).toContain('column public.users.team_id changed type text → uuid')

      addMigration(root, '9990_retype.sql', `${RESET}SELECT 1;`)
      const reset = runCi(root, base)
      expect(reset.out).toContain('schema contract: column public.users.team_id changed type text → uuid licensed by reset annotation')
      expect(reset.code).toBe(0)
    })
  })

  describe('the sunset switch', () => {
    const input = (root: string, files: string[], extra: { resetReleasesEnabled?: boolean } = {}) => {
      const migrations = migrationsOf(root)
      const all = listMigrationFiles(migrations)
      const settled = all.filter((f) => !files.includes(f))
      const shipped = builtSchema(MigrationGraph.load(join(migrations, 'meta')), settled).snapshot
      return { root, settled, pending: files, live: catalogOf(shipped), preflight: [], ...extra }
    }

    test('it is on while no deployment holds data that must survive an upgrade, and exported so one reviewed edit ends it', () => {
      expect(RESET_RELEASES_ENABLED).toBe(true)
    })

    test('GATE THE GATE: with the switch off, a reset annotation is itself a failure, and licenses nothing', async () => {
      const { root } = scratchRepo()
      try {
        addMigration(root, '9990_reset.sql', `${RESET}DROP TABLE "notes";`)
        const on = await judge(input(root, ['9990_reset.sql']))
        expect(on.violations).toEqual([])
        expect(on.resetFiles).toEqual([{ file: '9990_reset.sql', reason: 'hub keys move from format 1 to sealed envelopes' }])

        const off = await judge(input(root, ['9990_reset.sql'], { resetReleasesEnabled: false }))
        expect(off.resetFiles).toEqual([])
        expect(off.violations.map((v) => v.message)).toEqual([
          expect.stringContaining('carries a reset annotation, but reset releases are switched off'),
          expect.stringContaining('9990_reset.sql statement 0: drop table public.notes'),
        ])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  describe('--target: a reset release over a database that holds rows', () => {
    const inputOver = (root: string, holdsRows: string | undefined, acknowledged: boolean) => {
      addMigration(root, '9990_reset.sql', `${RESET}DROP TABLE "notes";`)
      const migrations = migrationsOf(root)
      const settled = listMigrationFiles(migrations).filter((f) => f !== '9990_reset.sql')
      const shipped = builtSchema(MigrationGraph.load(join(migrations, 'meta')), settled).snapshot
      return { root, settled, pending: ['9990_reset.sql'], live: catalogOf(shipped), preflight: [], resetDeploy: { holdsRows, acknowledged } }
    }

    test('is refused unacknowledged, names the release, and is acknowledged only by the explicit flag', async () => {
      const { root } = scratchRepo()
      try {
        const refused = await judge(inputOver(root, 'public.users', false))
        expect(refused.resetRequired).toBe(false)
        expect(refused.violations.map((v) => v.message)).toEqual([
          expect.stringMatching(/9990_reset\.sql declares a RESET RELEASE \(#3068\).*public\.users is not empty.*--reset-release/),
        ])

        const acknowledged = await judge(inputOver(root, 'public.users', true))
        expect(acknowledged.violations).toEqual([])
        expect(acknowledged.resetRequired).toBe(true)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    test('a database with no application rows has nothing to lose: it migrates as usual, no acknowledgement needed', async () => {
      const { root } = scratchRepo()
      try {
        const r = await judge(inputOver(root, undefined, false))
        expect(r.violations).toEqual([])
        expect(r.resetRequired).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    test('an ordinary pending migration is never refused for holding rows', async () => {
      const { root } = scratchRepo()
      try {
        addMigration(root, '9990_plain.sql', 'CREATE TABLE plain_addition (x text);')
        const migrations = migrationsOf(root)
        const settled = listMigrationFiles(migrations).filter((f) => f !== '9990_plain.sql')
        const shipped = builtSchema(MigrationGraph.load(join(migrations, 'meta')), settled).snapshot
        const r = await judge({
          root, settled, pending: ['9990_plain.sql'], live: catalogOf(shipped), preflight: [],
          resetDeploy: { holdsRows: 'public.users', acknowledged: false },
        })
        expect(r.violations).toEqual([])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  test('--reset-release belongs to --target: --ci rejects it', () => {
    const r = Bun.spawnSync([process.execPath, join(ROOT, 'scripts', 'check-migration-safety.ts'), '--ci', '--reset-release'], { stderr: 'pipe' })
    expect(r.exitCode).toBe(2)
    expect(r.stderr.toString()).toContain('belongs to --target')
  })
})
