# Backup and Restore

Backups are installed and run by the Ansible playbooks in
`deploy/ansible/playbooks/`. This document describes the procedures as
they were **actually executed and verified**, not as designed — every
command below is one the round-trip test runs.

> **Verified round trip.** `deploy/ansible/scripts/verify-backup-restore.sh`
> backs up a database with known content, destroys it, runs the real
> `playbooks/restore.yml`, and asserts the content came back. It runs in
> CI on every change under `deploy/ansible/`. Run it yourself with
> `just verify-backup-restore`. If you change anything in this document's
> subject matter, change that test first.

## What Gets Backed Up

| Service | Data | Criticality |
|---------|------|-------------|
| **PostgreSQL** | All application data (calls, notes, volunteers, shifts, audit logs, key material) | Critical |
| **RustFS** | File attachments (the `/data` Docker volume, archived directly) | Medium |
| **Config** | `{{ app_dir }}/services/` — every service's Compose file and `.env` — plus the Caddyfile | Critical |

The config archive contains **every service secret**: the database
password, the server identity secret, and every provider credential.
That is why encryption is mandatory (below) and why the archive must
never be handled as an ordinary file.

### What is *not* backed up

- **The Ansible vault.** It lives on your control node, not on the
  server, so no server-side role can reach it. Back it up where it lives.
- **Write-ahead logs.** There is no WAL archiving and therefore no
  point-in-time recovery. RPO is the backup interval — 24 hours by
  default. (A `backup_postgres_wal_enabled` flag used to exist and only
  ever created an empty directory; it was removed rather than left to
  imply a capability that did not exist.)

## Prerequisites

- Ansible installed on the control node
- Inventory configured at `deploy/ansible/inventory.yml`
- **An age keypair.** This is required, not optional — see below.
- (Optional but strongly recommended) `rclone` configured for offsite copies

`age` itself is installed on the server by the backup roles.

## Encryption is mandatory

There is no unencrypted backup path. The backup scripts refuse to run
without a recipient key, and `playbooks/preflight.yml` fails the deploy
if `backup_enabled` is true and `backup_age_public_key` is unset.

Generate the keypair **on your admin machine, never on the server**:

```bash
age-keygen -o backup-key.txt
# public key: age1...
```

Put the `age1...` public half in `backup_age_public_key` in
`deploy/ansible/vars.yml`. Store `backup-key.txt` somewhere safe and off
the server — a private key sitting next to the backups it decrypts
protects nothing, and both the database dump and the archive holding
every `.env` go to the same offsite remote.

Every artifact is written as `*.age`. The round-trip test asserts this,
and additionally greps every artifact (and its gunzipped form) for the
database password to prove nothing readable escapes.

## Backup Procedure

### Automated — part of every deploy

`setup.yml` imports `playbooks/backup.yml`, so a deployed host always has
the backup scripts and the daily cron. Nothing extra to remember.

```bash
cd deploy/ansible
just setup-all           # or: ansible-playbook setup.yml --ask-vault-pass
```

To install or refresh only the backup layer:

```bash
just backup              # ansible-playbook playbooks/backup.yml --ask-vault-pass
```

This installs scripts under `{{ app_dir }}/scripts/` and schedules a
daily run at 03:00 UTC. The cron runs `backup-all.sh`, which calls each
service script in dependency order and writes a manifest with SHA-256
checksums.

### Manual / on-demand

```bash
ssh deploy@YOUR_SERVER
/opt/llamenos/scripts/backup-all.sh
```

Single service:

```bash
/opt/llamenos/scripts/backup-postgres.sh   # PostgreSQL only
/opt/llamenos/scripts/backup-rustfs.sh     # RustFS objects only
/opt/llamenos/scripts/backup-config.sh     # Service configs only
```

Or via Ansible tags:

```bash
just backup-service postgres
just backup-service rustfs
just backup-service config
```

### Layout and retention

```
{{ app_dir }}/backups/
  postgres/{daily,weekly,monthly}/llamenos-postgres-<ts>.dump.age
  rustfs/{daily,weekly,monthly}/llamenos-rustfs-<ts>.tar.gz.age
  config/{daily,weekly,monthly}/llamenos-config-<ts>.tar.gz.age
  manifest-YYYYMMDD-HHMMSS.txt    # checksums, last 30 runs
  manifest.log
  backup.log
```

PostgreSQL is dumped with `pg_dump --format=custom` from inside the
container — a consistent logical snapshot, restored with `pg_restore`.
It is **not** a `.sql.gz` and `psql` cannot read it.

RustFS is archived by streaming a tarball of the Docker volume behind the
container's `/data` mount. This needs no S3 client and no credentials.

### Offsite copies

Set `backup_rclone_remote` in `vars.yml`. Without it, every copy sits on
the same disk as the database it protects, so host loss is total data
loss. Preflight warns when it is empty.

Note: retention pruning currently applies to the local directories only.
An offsite remote needs its own lifecycle policy.

### Monitoring

Set `backup_monitor_webhook_url` in `vars.yml`. Without it the daily
health check still runs, but writes only to
`{{ app_dir }}/backups/monitor.log`, which nobody reads — a missed backup
is then discovered during the incident that needs it. Preflight warns
when it is empty.

---

## Restore Procedure

**Restore is destructive**: it drops and recreates the database. Do a dry
run first.

Restoring brings the stack back up **even if the restore fails part
way**. The start-the-stack step lives in the playbook's `always` block
precisely so that a failed recovery cannot also leave the application
down.

### Dry run

```bash
cd deploy/ansible
just restore-dry-run
```

### Full restore from the latest backup

```bash
cd deploy/ansible
just restore
# equivalently:
# ansible-playbook playbooks/restore.yml --ask-vault-pass \
#   -e backup_age_private_key_path=/path/to/backup-key.txt
```

Order:

1. Stop every service Compose project under `{{ app_dir }}/services/*/`
2. Decrypt and restore the config archive (the whole `services/` tree, plus the Caddyfile)
3. Start PostgreSQL only; `pg_restore` into a side database and check it holds every table the dump lists
4. Put every hub in the side database on a **restore hold** (see [The restore hold](#the-restore-hold)); if that fails, the play stops and the live database is not replaced
5. Swap the side database in, then validate: count tables in the `public` schema; **fail loudly if zero**
6. Stop RustFS, write the restored objects back into its data volume, start it
7. Start every service Compose project and wait for `/api/health`

### Point-in-time (from a specific backup)

```bash
ansible-playbook playbooks/restore.yml --ask-vault-pass \
  -e restore_timestamp=20260308-030000
```

### A single service

```bash
ansible-playbook playbooks/restore.yml --ask-vault-pass --tags postgres
ansible-playbook playbooks/restore.yml --ask-vault-pass --tags rustfs
ansible-playbook playbooks/restore.yml --ask-vault-pass --tags config
```

### Cross-host restore

```bash
rsync -av deploy@OLD_SERVER:/opt/llamenos/backups/ /tmp/llamenos-backups/

ansible-playbook playbooks/restore.yml --ask-vault-pass \
  -e restore_source_dir=/tmp/llamenos-backups \
  -e backup_age_private_key_path=/path/to/backup-key.txt
```

The private key must be reachable from the target host for the decrypt
step. Remove it again when the restore finishes.

### What a restore loses, and what happens to each hub's authority chain

A restore puts the server back to the moment the backup was taken. Treat
everything written after that moment as **lost from the server**:

- **Content written after the backup is gone.** That covers notes, call
  records, messages, reports, files, audit entries and shift changes. The
  server only ever held it encrypted, so it cannot be rebuilt from anything
  on the server, and a client that has merely read it does not put it back.
- **Membership and role changes made after the backup are gone from the
  server's copy** of each hub's authority chain. The chain is the signed,
  hash-chained record of who belongs to a hub and what roles they hold, and
  it is the only source of hub roles. Unlike content, most of these changes
  can be put back from members' devices, as described below. A group-key
  change (a `group_epoch` link) goes back too, but its keys do not: see next.

#### A restore past a group-key change rotates the keys it lost

The chain also carries each hub's group-key changes: a `group_epoch` link
records every new key epoch of a group. The server normally stores such a
link only together with the key grants that make the epoch readable. A
restore loses both the link and its grants, and nobody can make those grants
again: the epoch's key exists only on the devices that held it.

Group-key links are written at hub founding, at each member's first launch,
weekly, and at every member removal, so almost every restore of a hub that
was in use since the backup crosses at least one. The repair works like
this:

- The link goes back like any other: a member device re-submits it as a
  replay, without grants.
- No member's device holds that epoch's key any more, so the epoch is
  *unheld*. Nothing is encrypted to it: the server and every app refuse it
  (`epoch_unheld`). Inbound messages to a group in this state wait, and the
  refusal names the fix.
- The next time a hub admin opens the app, it rotates each unheld group to
  a new epoch (recorded with the reason `restore`) and grants it to the
  members. A member's own user group is rotated by that member's app. From
  then on the hub encrypts normally. That rotation is a new chain link, so
  the [restore hold](#the-restore-hold) refuses it: inbound messages wait on
  `epoch_unheld` until the hold is lifted. Lift it as soon as the lost links
  are back.

What was encrypted to the lost epoch before the backup is still readable by
the devices that hold it. What was encrypted to it after the backup is gone
with the rest of the backup's newer data.

**How to tell whether your backup predates a group-key change.** The server
cannot list what it lost. The restored database does show what the backup
holds: for each hub, when its newest group-key link was appended.

```sql
SELECT hub_id, max(seq) AS head_seq,
       max(appended_at) FILTER (WHERE link_json->'body'->>'type' = 'group_epoch')
         AS newest_group_epoch
FROM hub_chain_links
GROUP BY hub_id;
```

Anything newer than that is lost. If you still have the pre-incident
database or its logs, run the same query there and compare. Without that, use
the schedule above: a backup older than a week, or from before any founding,
first launch of a member or removal, predates a group-key change.

Membership and role changes work as follows.

Each member device keeps the chain it last verified for every hub it
belongs to. After a restore, a device that saw changes made after the
backup finds that the server's chain **stops short** of what it verified:

1. **The device checks that the server is only behind.** The server's
   chain must be exactly the start of the chain the device holds, link for
   link, and the device's own copy must still verify. If so, the device
   shows *"The server has lost recent changes to this hub's authority
   record"* and stops encrypting anything new in that hub until the server
   has them again. This is not a fork alert.
2. **A member re-submits the lost links.** The banner offers *"Restore them
   on the server"*. The device sends the links it holds. The server accepts
   each one only if it extends the server's current chain and verifies, the
   same check every new link gets. Any member who saw the changes can do
   this, whoever signed them. If a link pins a change to a member's own
   device list that the restore also lost (a device added or removed), the
   device first puts that change back to the member's chain too, so it does
   not depend on that member's own device still existing. A re-submission
   never overwrites a link the server already has.
3. **Every device resumes.** Once the server has the links again, every
   device verifies the chain and seals again. That includes devices that
   showed the banner without re-submitting. A device that had seen nothing
   newer than the backup never notices the restore: it just follows the
   restored chain.

**Anything else is still a fork.** A device that finds a *different* link
at a position it has already verified raises the fork alert and keeps
encryption stopped in that hub. A restore cannot produce that state, but a
server rewriting history can, and the two are never treated the same.

**Put back the removal of an admin first, before anything else.** An admin
removed after the backup is listed as an admin again on the restored
server, with every power an admin has, until the link that removed them is
back. Ask a hub admin who saw that removal to open the app and restore the
lost links before anyone else does anything in the hub.

**After a restore, let members' devices reconnect before anyone changes a
role, invites someone or removes a member.** A change written to the
restored server first takes a position in the chain that devices have
already seen holding a different link. For those devices the hub is then
forked, and there is no route back from that. The restore hold below makes
the server refuse such a change until a hub admin lifts it.

#### The restore hold

The restore playbook puts every hub on a restore hold in the restored
database before it replaces the live one, so the app never serves a restored
database without the hold. With the hold it records each hub's restored
head: the last link the backup holds. The hold lasts `restore_hold_hours`
(72 by default; set it with `-e restore_hold_hours=N`) unless a hub admin
lifts it first. `N` must be a whole number, at least 1: the playbook refuses
0 before it touches anything, because a restored database without the hold
must never go live. While a hub is held:

- **Only lost links go back on its chain.** The server takes a hub link
  only as a re-submission of one a device already verified. Any new change
  (a role change, an invite approval, a removal, a key rotation) is refused
  with `restore_hold`. Every app also stops running its automatic admin work
  in the hub. Without the hold, an admin device that was offline since the
  backup would see the restored chain as current and sign its work onto it,
  which forks the hub for everyone who saw the lost links.
- **Sign-ins are paused for members who cannot lift it.** A user whose every
  hub is held, and who is an admin (manages roles) in none of them, is told
  that sign-in is paused, whether they sign in with a key, unlock with their
  PIN or use a passkey. A member removed after the backup is listed in the
  hub again until their removal is put back, and this keeps their app out
  meanwhile. Members who are already signed in carry on working.
- **Calls, messages and replies to callers continue.** Inbound calls and
  messages are received as usual. A reply a responder sends on an SMS,
  WhatsApp or Signal thread goes out even while their app shows the server
  as behind: the server encrypts it for the hub, as it does the caller's own
  message.
- **The header clean-up pass does not run.** It decides from the chain
  which encrypted copies nobody can still open, and its deletions cannot be
  undone, so it waits for the hold to be lifted.

**Lifting the hold.** Put back the removal of any admin first (see above).
Then ask a hub admin who was using the app since the backup to open it.
Their banner offers to restore the lost links. Once that has worked and the
banner reads *"This hub is on a restore hold"*, the admin can choose **Lift
the hold**. Do it promptly: until it is lifted, the `restore` rotation of
every group whose key the restore lost is refused, and inbound messages to
those groups wait on `epoch_unheld`.

The server lifts the hold only when all of these hold:

- the device verified the hub's chain at exactly the head the server holds;
- the device's own record of the chain, from before it read the server's
  chain to lift, ends at a link *past the restored head*, and the server
  now holds that very link;
- no device has re-submitted a link the server still lacks (see below).

The second check is weaker than it reads. Every time an app reads the
hub's chain, its record moves up to the server's head, and the desktop app
reads every hub an admin belongs to in the background, held or not. So as soon as
**any** device has put back one link past the restored head, an admin
whose device was offline since the backup holds a record that passes once
their app has read the result. What the check does guarantee is that no
lift happens before at least one lost link is back, and that the lifting
device has seen it. Before that, the server refuses the lift
(`restore_anchor_not_past`).

The real guard is the third check, and it covers only devices that have
already re-submitted. A device that saw newer changes but has not been
opened since the restore is protected by nothing but the hold's time. So
before you lift, wait until the admins and members who were using the app
since the backup have opened it and their banners no longer show the hub
as behind. The checks are made against what an honest app reports: the
hold protects the hub's availability and the members whose apps follow the
rules, not against an admin set on lifting it early.

If nobody's device saw a change after the backup, nobody can lift the hold,
and it lapses at its time.

**Admins who use only the mobile apps cannot lift the hold yet.** The
Android and iOS apps put the lost links back, but they have no **Lift the
hold** action (it is planned). An admin with only a phone can either let
the hold lapse at its time, or ask you, the operator, to end it as below
once the banners show the links are back.

**When the hold does not lapse.** Each re-submission names the newest link
the device holds. Once the server has checked the re-submitted link and
found it valid, it records that name, even if it then refuses the link for
another reason. A re-submitted link that does not check out records
nothing. While the server's chain is short of a link a device said it
holds, the hold stays past its time, and no lift is accepted
(`restore_chain_behind`). That covers a re-submission that stopped part-way,
including one that stopped at a link the server can no longer take (see
the next section), as long as the device put back a valid link first. The hub then
stays held until the links are back, or until you decide to end it. Ending
it is a deliberate operator action on the host, for a hub you have decided
to let go on from a short chain, knowing that the devices holding the
missing links will see a fork:

```bash
docker compose -f /opt/llamenos/services/postgres/docker-compose.yml \
  exec -T postgres psql -U llamenos -d llamenos -c \
  "UPDATE hubs SET restore_hold_until = NULL, restore_head_seq = NULL, restore_behind_seq = NULL WHERE id = '<hub id>'"
```

What the hold does not do:

- A member removed after the backup who **does not sign in**, but has an app
  that is still open, or sends signed requests directly, can still reach the
  hub until their removal is put back. Restore the lost links first thing.
- A re-submission is the device's word. The server cannot tell a lost link
  from a new one its own signer sends the same way. The hold stops honest
  devices from forking the hub. It does not stop a member set on doing it,
  who could sign changes anyway. The same goes for the newest link a
  re-submission names: a member who holds a real lost link could re-submit
  it naming a newer one that does not exist, and keep the hold from
  lapsing. A link that does not check out names nothing. That costs only
  availability, and you end it as above.
- The hold is the server's word too. A server that lied about it could only
  refuse things, which it can do anyway.

#### An account registered after the backup

The server's copy of such an account is gone: its profile, its devices, its
passkeys and its own signed device list (user chain). Its app finds that the
server no longer knows its keys and cannot sign in. The person needs a new
invite from a hub admin.

The hub links that gave the account its membership were signed by an admin.
They go back like any other lost link, and every other member's device keeps
verifying the hub (a member whose user chain the server does not hold is
read as *behind*, never as a fork). One part does not go back yet. Each
member's app signs one hub link of its own at first launch, so an account
that opened the app after the backup has signed at least one. Putting that
link back needs the account's user chain on the server. Other members can
re-submit a user chain only for an account the server still has, and this
one is gone. Until a release fixes this (tracked in #3729), the chain cannot
be brought past that member's first link of their own. Devices that saw it
stay *behind* and seal nothing in that hub. Once one of them has
re-submitted the admin-signed links before it (each re-submission names the
newest link the device holds), the server knows it is behind: the hold no longer
lapses and no admin can lift it (`restore_chain_behind`), so the hub stays
held until you end the hold as above. Do not re-invite that member or end
the hold while devices still show the hub as behind: the new member's
approval is a new link, and it would take a position those devices hold a
different link for, which forks the hub for them.

A device that only ever held an invite for the hub, and had never verified
its chain, holds no links it could re-submit. If the restore removed the
part of the chain that invite pointed at, that device sees a fork and needs
a new invite.

**A backup taken before the release that checks rotation reasons cannot be
restored into it.** That release (#3725) refuses a key rotation whose stated
reason is not the cause the chain records, and earlier clients signed
rotations it now refuses: a new member's first rotation labelled as a
removal, or a scheduled rotation with no rotation policy. Every append
re-verifies the hub's whole chain, so a restored hub holding such a link can
never take another change. The project is pre-production, and such hubs are
reset and founded again rather than migrated (see the release's Breaking
Changes and the [Operator Handbook, §4.1](../OPERATOR_HANDBOOK.md#41-update-docker-images)).

---

## Verification

### After a restore

```bash
# Tables actually present (the restore playbook asserts this is non-zero)
docker compose -f /opt/llamenos/services/postgres/docker-compose.yml \
  exec -T postgres psql -U llamenos -d llamenos -tAc \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'"

# Spot-check a table you expect to have rows
docker compose -f /opt/llamenos/services/postgres/docker-compose.yml \
  exec -T postgres psql -U llamenos -d llamenos -tAc \
  "SELECT count(*) FROM hubs"

# Application health
curl -sf http://localhost:3000/api/health
curl -sf http://localhost:3000/health/ready

# Every service Compose project
for f in /opt/llamenos/services/*/docker-compose.yml; do
  echo "== $f"; docker compose -f "$f" ps
done
```

### Ongoing

```bash
just backup-status          # is the backup monitor healthy?
just test-restore           # monthly: restore the host's latest REAL backup
                            # into a scratch container and assert a schema
just dr-test                # quarterly: restore into a scratch project, check the
                            # backed-up secrets match the database, boot the app on it
just verify-backup-restore  # local: full round trip, no host involved
```

`just verify-backup-restore` is the one that proves the *mechanism*;
`just test-restore` is the one that proves *this host's actual backups*
are restorable, and `just dr-test` that the backed-up secrets belong to the
backed-up database and the app runs on it. Do all three.

---

## See Also

- `deploy/ansible/scripts/verify-backup-restore.sh` — the verified round trip (CI runs this)
- `deploy/ansible/playbooks/backup.yml` — backup orchestration, imported by `setup.yml`
- `deploy/ansible/playbooks/restore.yml` — restore
- `deploy/ansible/playbooks/test-restore.yml` — on-host restore drill
- `deploy/ansible/playbooks/dr-test.yml` — on-host recovery drill, including the secrets
- `deploy/ansible/playbooks/group_vars/all/compose.yml` — canonical per-service Compose paths
- `docs/runbooks/disaster-recovery.md` — full server-loss recovery
