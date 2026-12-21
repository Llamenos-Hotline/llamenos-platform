# Schema Migrations: Expand / Contract

## Purpose

Write a migration the previous release can run against, get it past the
migration safety gate, and know what the gate does again before a deploy.

The gate is one program, `scripts/check-migration-safety.ts`, run in two
places:

| Where | Mode | Judges | Against | Backup |
|-------|------|--------|---------|--------|
| CI, the `migration-drift` job | `--ci` | the migrations this change **adds** (git diff against the base) | no database: every object the change does not create is presumed to exist and be read by N-1 | — |
| Every deploy, before the new image starts (`deploy/ansible`) | `--target` | the migrations the database's **ledger has not applied** | the live catalog of the database about to be migrated, and the release it is actually running | required whenever anything is pending |

A release that resets the deployment instead of migrating it (#3068) declares
that and is judged differently: see [Reset releases](#reset-releases-3068).

Both modes run the same `judge()`. They differ only in where its inputs come
from, so CI and the deploy can never disagree about what a rule means. CI is
the early, conservative read; the deploy check is the authoritative one,
because only it can see the real schema.

## Why every migration must be backward compatible

The previous release (N-1) always runs against the schema the new release (N)
migrates:

- **Helm upgrades.** `RollingUpdate` with `maxSurge: 1, maxUnavailable: 0`
  (`deploy/helm/llamenos/templates/deployment-app.yaml`) keeps the old pod
  serving while the new pod runs its migrations. For the length of the rollout,
  N-1's code reads and writes N's schema.
- **Rollbacks.** Rolling back the image does not roll back the schema. N-1
  boots on N's schema, and its runner skips N's migrations: it looks up only
  its own filenames in `llamenos_schema_migrations` (`scripts/run-migrations.ts`).

So a migration may only **add**. Removing, renaming, retyping or tightening
anything N-1 uses is split across two releases.

## The pattern

| Phase | Release | What ships |
|-------|---------|------------|
| **Expand** | N | Add the new shape next to the old one: a new column, table or enum value that is nullable or has a default. The code writes both shapes and reads the new one, falling back to the old. |
| **Backfill** | N | An `UPDATE … WHERE` (or a batched job) copies old into new. The dual write covers rows the old code writes during the rollout. |
| **Forget** | N+1 | The code stops using the old shape, and the drizzle schema stops declaring it. `bun run db:generate` writes a `DROP`. Delete that statement and keep the generated snapshot. The database keeps the old shape, so N, still running beside the new pod, finds it. |
| **Contract** | N+2 | The migration drops the old shape, annotated `-- migration-safety: allow …`. N+1 no longer declares it, so the gate verifies the annotation and accepts the drop. |

Expand and forget can share a release when nothing in the previous release
still needs the old shape. Contract always comes at least one release after
forget. The gate accepts a drop only once the release being replaced no longer
declares the object. At deploy time that is the release the database actually
runs, read from its ledger, so a deploy that skips the forget release is
refused even though CI passed the contract against its own base.

### Rename a column (`users.team_id` → `users.group_id`)

1. **N, expand + backfill:** `ALTER TABLE users ADD COLUMN group_id text;`
   then `UPDATE users SET group_id = team_id WHERE group_id IS NULL;`. The code
   writes both columns and reads `group_id`, falling back to `team_id`.
2. **N+1, forget:** the code and the drizzle schema drop `team_id`. Keep the
   generated snapshot and remove the generated `DROP COLUMN` from the `.sql`
   file, leaving a comment that says why.
3. **N+2, contract:**

   ```sql
   -- migration-safety: allow column public.users.team_id because group_id replaced it in 0.21.0 (#1234)
   ALTER TABLE "users" DROP COLUMN "team_id";
   ```

Never `RENAME COLUMN`: the previous release still names the old column.

### Make a column NOT NULL (`notes.author`)

The gate refuses an unannotated `SET NOT NULL` on a column that already exists.
It cannot prove that the previous release never writes NULL. There are two
ways through.

**Tighten in place**, when the previous release already guarantees the
column is never NULL (the code that refuses a NULL write shipped in an earlier
release) and every existing row has a value. Declare the column `.notNull()`
in the drizzle schema, run `bun run db:generate`, and annotate the generated
statement with the argument a reviewer checks (see "Tightening: `constrain`"
below):

```sql
-- migration-safety: constrain column public.active_calls.hub_id because CallsService has refused a call without a hub since the release that shipped #2467
ALTER TABLE "active_calls" ALTER COLUMN "hub_id" SET NOT NULL;
```

Postgres checks the existing rows when the statement runs, and fails the
migration if one is NULL. Backfill (`UPDATE … WHERE hub_id IS NULL`) in an
earlier statement or release if any can be.

**Replace the column**, when the previous release can still write NULL:

1. **N, expand + backfill:** add `author_v2 text NOT NULL DEFAULT ''`. A
   NOT NULL column with a default accepts the previous release's INSERTs,
   which do not name it. Backfill it from `author` and write both.
2. **N+1, forget** `author` (it is nullable, so INSERTs that omit it succeed).
3. **N+2, contract:** drop `author`. If the default on `author_v2` is now
   unwanted, `DROP DEFAULT` on it is accepted only once the release being
   replaced no longer omits it on INSERT: it has to be a release after N.

### Change a column's type (`integer` → `bigint`)

Add a new column of the new type, dual-write, backfill and switch reads. Then
forget and drop the old column, as for a rename. The only in-place changes the
schema contract accepts are the widenings `varchar(n)` → `text` and
`NOT NULL` → nullable.

### Array columns: never `integer[]` (#3225)

Bun 1.3.5 — the pin before #3865 moved dev, CI and every shipped image to 1.5.0 —
throws `ERR_POSTGRES_INVALID_BINARY_DATA`
decoding an **empty** `int4[]` in a parameterised result, `INSERT … RETURNING`
included. The error is raised inside Bun's native driver, before Drizzle or
`apps/worker/db/pg-array-patch.ts` see a value, so it cannot be caught and
repaired in the application, and an undecodable result must never read as an
empty array. `smallint[]`, `bigint[]`, `text[]` and the rest decode empty arrays
correctly.

So an array column of small integers is declared `smallint('name').array()`,
never `integer('name').array()`. `apps/worker/__tests__/unit/integer-array-columns.test.ts`
walks every table in the schema and fails on an `int4[]` column.

Changing an existing `integer[]` column is a retype, so it follows "Change a
column's type" above: add the `smallint[]` column under a new name, backfill it
with `UPDATE … SET new = old::smallint[] WHERE cardinality(old) > 0`, stop
declaring the old column in the same release, and drop it one release later
(`shifts.days` → `shifts.days_of_week`, `20261130210313_shifts_days_of_week_smallint.sql`).
The pinned Bun is now 1.5.0 (#3865), past the affected versions — Bun 1.3.11 no
longer throws. Lifting the rule (and the schema guard that enforces it) is a
backend-lane change with its own verification, not part of the version bump.

### Add a NOT NULL column to an existing table

Give it a `DEFAULT`, or an identity, generated or serial type. N-1's INSERTs
do not name the column. Without a default they fail. A NOT NULL column on a
table **created in this release** needs no default: N-1 never writes that table.

### Add UNIQUE, CHECK or FOREIGN KEY constraints, or a unique index

On columns N-1 already writes, the constraint rejects rows N-1 still produces.
Constraints on columns or tables that do not exist yet are fine. N-1
leaves those NULL, and UNIQUE, FK and CHECK all accept NULL. On an existing
column, enforce it in the release **after** the code that guarantees it ships,
with a `constrain` annotation on the statement that adds it.

## What the gate checks

Both modes, in three parts.

1. **Order.** Every pending file sorts after every settled one (applied, at
   deploy time; on the base branch, in CI). The runner applies by filename, so
   an upgraded database would run an out-of-order file last but a fresh one in
   the middle. The exception is a timestamped migration **concurrent** with
   every settled file it sorts before: written on another branch, so neither
   descends from the other in the snapshot graph. `migration:order` proves in
   Postgres that each such upgrade order builds the schema a fresh install
   does (see "Naming and order" below).
2. **Destructive-DDL lint.** Each pending file is split with the runner's own
   splitter (`scripts/lib/migration-statements.ts`, on
   `--> statement-breakpoint`). Each statement is then parsed with the real
   Postgres 17 grammar (libpg_query, via `@libpg-query/parser`, WASM). It
   rejects:
   - `DROP` of a table, view, materialized view, type, domain, sequence or schema;
   - `DROP COLUMN`;
   - `RENAME` of a table, column, view, sequence, type or enum value, and `SET SCHEMA`;
   - any column type change, and `SET NOT NULL`;
   - `DROP DEFAULT` on an existing NOT NULL column;
   - `ADD COLUMN … NOT NULL` with no default, on an existing table;
   - `ADD CONSTRAINT` UNIQUE, PRIMARY KEY, CHECK, FOREIGN KEY or EXCLUDE, and
     `CREATE UNIQUE INDEX`, on an existing column;
   - `TRUNCATE`, and `DELETE` without `WHERE`, at any depth (a CTE included).

   "Existing" is the difference between the modes. `--target` reads it off
   the database's catalog, including objects no snapshot declares. `--ci`
   cannot look, so it presumes every table and column exists unless a pending
   statement creates it, and presumes an unknown column NOT NULL.

   A `DO` block runs now, so its body is parsed with the plpgsql grammar and
   every SQL statement inside it is judged the same way. `EXECUTE` of a string
   built at run time is rejected: nothing can see what it runs. A function
   body (`CREATE FUNCTION … AS $$ … $$`) is a definition and is not judged.
   Comments, string literals and `COMMENT ON` text are never mistaken for
   statements.
3. **Schema contract.** Every column the replaced release's snapshot declares
   keeps its type (or a listed widening) and its nullability (or NOT NULL →
   nullable) in the newest snapshot. Enums keep their values. Every NOT NULL
   column a known table gained has a default. An object may be **forgotten**
   (absent from the newest snapshot) because part 2 still blocks physically
   dropping it. A forgotten column must not be NOT NULL without a default, or
   this release's INSERTs, which omit it, fail.

**The release being replaced** is the schema the settled files build: the
merge of the snapshot heads among them (`drizzle/migrations/meta/`; one head is
simply the newest snapshot). Snapshots are immutable, so both modes read it from
the tree: CI takes the files on the base branch, the deploy takes the files the
database's ledger applied. **The newest snapshot** is the same merge over every
snapshot in the tree.

CI additionally rejects any edit to, or deletion of, a migration or snapshot
that exists on the base branch: the runner refuses a file whose checksum
changed. The deploy check reports the same thing from the ledger before the
new container starts, instead of after.

### Limits

- The gate judges SQL that runs at migration time. It cannot see a function
  that a migration creates and then calls. Call the function from a `DO` block
  and inline its statements instead.
- Part 3 compares drizzle snapshots. A hand-written migration must also update
  the drizzle schema, or `migration:check` (the drift check in the same job)
  fails first.
- CI's presumptions are conservative: a statement touching a table an earlier,
  not-yet-deployed change created is judged as if that table were live. Annotate
  it, or (when the table has never been deployed) fold the change into a new
  migration that creates it right.

## Naming and order

Migrations are written by `bun run db:generate --name <what>` (`--custom` for a
hand-written one) as `drizzle/migrations/YYYYMMDDHHMMSS_<what>.sql` plus
`meta/YYYYMMDDHHMMSS_snapshot.json`. `bunx drizzle-kit generate` is not used:
drizzle-kit 0.31 numbers files from `_journal.json` (now deleted; nothing read
it at run time) and aborts as soon as two snapshots share a parent, so every
migration PR had to be regenerated after the one before it landed (#2391).
`0000`–`0070` keep their numbered names, and sort before every timestamped one.

Each snapshot is the full schema its branch declared, and its `prevIds` name
every head the tree had when it was generated (`scripts/lib/migration-graph.ts`).
Two PRs that each add a migration are two heads; nothing is renumbered when the
first lands. The schema the tree's migrations build is the 3-way merge of the
heads over their nearest common ancestor, which `migration:check` compares with
the declared schema. Two heads that changed one object differently do not merge,
and the check fails: regenerate the later one on top.

A migration written first can land second, and so sort before a file a deployed
database has already applied. That database applies the two in the opposite
order to a fresh install. `migration:order` (`scripts/check-migration-order.ts`,
in the `migration-drift` job) takes every main tip a deployment can sit on — the
base, and each merge-group entry ahead — builds a real database from it and
upgrades it, builds a fresh install twice (the second run must be a no-op), and
compares catalog fingerprints: tables, columns, constraints, indexes, triggers,
functions, enums, sequences, views, policies. It trusts no `prevIds`: the orders
come from git. The runner logs every such out-of-order application.

`migration:claims` (`scripts/check-migration-claims.ts`, CI and pre-push) fails a
PR whose migration cannot land as named — for the numbered PRs from before the
cutover, a number already taken or claimed by an older open PR, or a stale
`prevId` — and prints the regeneration command. The procedure, and why a
hand-edited `prevId` is never the fix, is in
`.claude/agents/fragments/_worker-rules.md` ("Migrations").

## Contracting: annotations

A rejected statement may be allowed by a comment **inside that statement** (the
chunk between `--> statement-breakpoint` markers that the runner executes):

```sql
-- migration-safety: allow column public.users.team_id because group_id replaced it in 0.21.0 (#1234)
ALTER TABLE "users" DROP COLUMN "team_id";
```

- `<object>` is the finding's object exactly as the failure message prints it
  (`table public.x`, `column public.t.c`, `type public.e`, `enum-value public.e.v`,
  `sequence public.s`, `schema s`). The `because` reason is required.
- The annotation is **verified, never trusted**. If the release being replaced
  still declares the object, it fails the gate: in CI against the base branch,
  and again at deploy time against the release the database actually runs.
  An annotation that matches no finding in its statement, or a line that starts
  `-- migration-safety:` but does not parse, also fails.
- Dynamic SQL and unparseable statements cannot be allowed.
- The annotation ships inside the file and the image, so the deploy check sees
  exactly what CI saw.
- `allow` never covers a tightening (below): the column it tightens is still
  declared, so the verification always fails, and the message points at
  `constrain`.

## Tightening: `constrain`

`SET NOT NULL`, `ADD CONSTRAINT` (UNIQUE, PRIMARY KEY, FOREIGN KEY, CHECK) and
`CREATE UNIQUE INDEX` on a column the previous release still writes make the
database reject a write that release may still make. Unannotated, the gate
refuses them. An author who intends one says so, inside that statement:

```sql
-- migration-safety: constrain column public.active_calls.hub_id because CallsService has refused a call without a hub since the release that shipped #2467
ALTER TABLE "active_calls" ADD CONSTRAINT "active_calls_hub_id_hubs_id_fk" FOREIGN KEY ("hub_id") REFERENCES "public"."hubs"("id");
```

Unlike `allow`, this cannot be verified against the release being replaced,
because that release declares the column by design. It is a **reviewed
assertion**, and the gate holds it to these rules:

- It covers only the tightening findings on `<object>` in the statement that
  carries it. Another statement, another file, another column, or a drop or
  retype of the same column in the same statement, is still refused. There is
  no file-wide, repo-wide, environment-variable or command-line form, so a
  licence is always one line in the diff, next to the statement it licenses.
- The reason must be at least five words. It is the argument that the previous
  release never writes a row the constraint rejects: name the change that
  guarantees it.
- It must agree with the release being deployed. The newest snapshot has to
  still declare the object, and for a `SET NOT NULL`, declare the column NOT
  NULL. The schema contract accepts a column becoming NOT NULL only where a
  `constrain` annotation admitted that column's `SET NOT NULL`.
- The gate prints every admission with its reason, and in CI it is a notice
  on the file, so the reviewer reads the claim, not just a green check.
- It judges the migration, not the data, so it behaves the same on an empty
  database and a production one. Existing rows are Postgres's to check when
  the statement runs. A row that violates the constraint fails the migration,
  which leaves the file unapplied in the ledger and the previous release
  serving. Use `NOT VALID` plus a later `VALIDATE CONSTRAINT` to separate
  enforcement on new writes from the check of old rows.

## Reset releases (#3068)

Everything above assumes a deployment holds data that must survive an upgrade.
Until 2027 it does not: #3068 (operator, 2026-11-26) says a stage that changes a
data shape **does not migrate**. The deployment is reset and seeded again, and
each type's format-1 reader and writer are deleted in that type's own port PR,
with no dual-format period. Rewriting such a change as expand/contract would
build the dual-format period #3068 removed. So a release can declare itself a
**reset release**, and then the deploy has to reset.

**Declaring it** goes in the migration file, reviewed with it, in the file's
leading comment block (above the first statement), naming what changes shape:

```sql
-- migration-safety: reset because #3068: hub keys move from format 1 to sealed envelopes
ALTER TABLE "hubs" DROP COLUMN "hub_key_wrapped";
```

- It is **file-level**: no object, and no statement it is attached to. A line
  anywhere but the leading comment block, a second one in the same file, a
  reason under three words, or one that does not read exactly
  `reset because #3068: <reason>` fails the gate.
- It licenses the previous-release compatibility findings (parts 2 and 3
  above) for **that file**: drops, renames, retypes, `SET NOT NULL`, new
  constraints, unique indexes, the schema contract. The part 3 contract is a
  comparison of snapshots, which hold every pending file's changes together, so
  it is licensed whenever any pending file declares a reset; the statements of a
  file without the annotation are still judged on their own in part 2.
- It **never** licenses ordering (part 1), a statement the gate cannot parse
  (a parse error, `EXECUTE`, a non-plpgsql `DO`), or an edit to or deletion of
  a settled migration or snapshot. It does not weaken `allow` or `constrain`:
  an annotation of those that is rejected is still rejected inside a reset file.
- The gate prints every finding it licensed, with the file's reason, and in CI
  as a notice on the file, so the reviewer reads what the release resets.
- There is no CLI, environment-variable, branch-name or blanket form.

**Enforcement at deploy (fail closed).** `--target` refuses a pending reset
release against a database that holds application rows (any row in any table
but the migration ledger, counted exactly), unless the deploy is a reset
deploy. The acknowledgement is `--reset-release` on the gate, and for the
Ansible deploy path the operator variable:

```bash
ansible-playbook playbooks/update.yml --ask-vault-pass -e llamenos_reset_release=true
```

Without it, the deploy stops before the new image starts and the refusal names
the reset release and the table that holds rows. With it, and only when the
gate then reports a pending reset release
(`[migration-safety] reset-release: pending`),
`roles/llamenos-app/tasks/migration-gate.yml`:

1. relies on the **mandatory backup** the gate has already verified (the
   acknowledgement does not waive it: no backup, no reset) as the only copy of
   the data;
2. stops the app container;
3. drops and recreates the app schema (`scripts/reset-app-database.ts`, shipped
   in the image, refuses without `--erase-all-application-data` and refuses when
   any other schema holds tables);
4. applies every migration from empty (`scripts/run-migrations.ts`);
5. lets the app start, whose own boot seeds the default settings and roles and
   the configured platform admin (`src/server/index.ts`, `ensureInit` and
   `ensurePlatformAdmin`). There is no separate seed script.

Setting the variable for a deploy that holds no reset release resets nothing,
and a database with no application rows migrates as usual. **A reset cannot be
rolled back by starting the previous image**: the previous release's data is
gone from the database. Roll back by restoring the pre-upgrade backup
(`playbooks/restore.yml`).

**Sunset: one switch.** `RESET_RELEASES_ENABLED` in
`scripts/check-migration-safety.ts` is the only thing that turns reset releases
on. It is tied to #3068, not to a milestone or a date: nothing reads either. The
PR that takes a deployment live with data worth keeping flips it to `false` in a
reviewed diff. From then on a reset annotation is itself a gate failure in both
modes (the message says reset releases are switched off), every migration is
judged as expand/contract only, and an annotation left over in a not-yet-shipped
migration has to be rewritten as one. Flip it before the first real data exists,
not after.

## Deploying: the pre-deploy check and the mandatory backup

Migrations run from the image entrypoint on every container start
(`deploy/docker/docker-entrypoint.sh`); there is no separate migration job. So
the check runs **before** the new image's container exists, from that image:

- `deploy/ansible/roles/llamenos-app/tasks/migration-gate.yml` runs
  `docker compose run --rm --no-deps app` with the entrypoint replaced by
  `bun scripts/check-migration-safety.ts --target`. It uses the app's own
  rendered `.env.app` for `DATABASE_URL` (from the vault-encrypted `vars.yml`),
  so the image judges exactly the files it would apply, against the database
  it would apply them to. Nothing about the target is known to GitHub.
- `playbooks/update.yml` takes the pre-update backup, pulls the new app image,
  runs the gate, and only then enters the recreate-with-rollback block. A
  refusal changes nothing, so there is nothing to roll back.
- `roles/llamenos-app` (and so `playbooks/deploy.yml`) runs the same gate
  between pulling the image and starting the container, because `just deploy`
  with a new `llamenos_app_image` also migrates.

**The backup gate (operator decision C1).** When anything is pending,
`--target` requires `--backup <entry>`: the newest line
`roles/backup-postgres/templates/backup-postgres.sh.j2` appended to
`{{ backup_base_dir }}/manifest.log`
(`postgres|<YYYYMMDD-HHMMSS>|<file>.dump.age|<bytes>|<sha256>|<type>`). The
task reads it on the database's backup host and checks the file it names
exists at that size. The gate then refuses unless the backup was taken
**after the database's last schema change** (so it can restore the schema
being replaced) and within `--backup-max-age-minutes` (default 60) by the
database's clock. A deploy that migrates nothing, or a fresh database, needs
no backup. `just update-quick` skips the backup step, so it only works when
nothing is pending or `just backup` ran within the hour.

**Helm.** The chart has no pre-upgrade hook for this yet, and provisions no
database of its own. Before `helm upgrade`, run the same check from the new
image against the external database, with the manifest entry of the backup you
just took:

```bash
kubectl run llamenos-migration-gate --rm -i --restart=Never --image=<new image> \
  --env DATABASE_URL="$DATABASE_URL" --command -- \
  bun scripts/check-migration-safety.ts --target --backup '<manifest entry>'
```

## Running it

```bash
bun run migration:safety --ci                    # diff-only, against origin/main's merge-base; no database
bun run migration:safety --ci --base <rev>       # against an explicit base
DATABASE_URL=… bun scripts/check-migration-safety.ts --target --backup '<entry>'   # against a real database
DATABASE_URL=… bun scripts/check-migration-safety.ts --target --backup '<entry>' --reset-release   # …acknowledging a reset release
bun test scripts/check-migration-safety.test.ts  # rails for both modes' logic (bun:test, no database)
bunx vitest run --config vitest.integration.config.ts \
  apps/worker/__tests__/integration/migration-safety-target.test.ts   # --target against a real Postgres
```
