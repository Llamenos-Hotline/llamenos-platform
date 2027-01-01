# Disaster Recovery

## Purpose

Recover the Llamenos platform from a complete server loss.

## Recovery Targets

| Metric | Target |
|---|---|
| RTO (Recovery Time Objective) | 2 hours |
| RPO (Recovery Point Objective) | 24 hours (daily backups; there is no WAL archiving, so there is no finer-grained recovery) |

## Prerequisites

- Access to backup storage (rclone remote configured)
- An account with your VPS provider
- Ansible vault password
- SSH key for deployment

## Full Recovery Procedure

### 1. Provision new VPS

Follow the OpenTofu module docs under `deploy/opentofu/modules/` for
your provider:
- Order a VPS (Debian 13, 4GB+ RAM) with full-disk encryption — the
  backup and restore plays refuse to write data at rest on a host that
  declares `llamenos_disk_encrypted: false`
- Add the deploy SSH key
- Note the public IPv4/IPv6

### 2. Update DNS

Update A/AAAA records for `api`, `updates`, `releases` subdomains to new VPS IP.

### 3. Restore backups

```bash
# List available backups
rclone ls <remote>:llamenos-backups/

# Download latest backup
rclone copy <remote>:llamenos-backups/<latest_date>/ /tmp/restore/
```

### 4. Run deployment

```bash
./deploy/scripts/deploy-official.sh
```

### 5. Restore database, object store and config

Do not hand-roll this. `restore.yml` decrypts the archives, drops and
recreates the database, runs `pg_restore`, writes the object store back
into its Docker volume, restores every service's config, and brings the
stack up again — and it brings the stack up even if a step fails.

```bash
# Put the backups where the new host can read them
rsync -av /tmp/restore/ deploy@<new_ip>:/tmp/llamenos-backups/

cd deploy/ansible
ansible-playbook playbooks/restore.yml --ask-vault-pass \
  -e restore_source_dir=/tmp/llamenos-backups \
  -e backup_age_private_key_path=/path/to/backup-key.txt
```

The private key must be reachable for the decrypt step; remove it from
the host again afterwards.

> **The previous version of this runbook was wrong and would have failed
> during an incident.** It told you to `gunzip | psql` a file called
> `postgres-backup.sql.gz` — a name no script has ever produced, in a
> format `psql` cannot read. Backups are `pg_dump --format=custom`,
> age-encrypted, named `llamenos-postgres-<ts>.dump.age`.

### 7. Verify

```bash
curl https://api.llamenos-hotline.org/api/health/ready
curl https://updates.llamenos-hotline.org/health

# Run smoke check
cd deploy/ansible
ansible-playbook playbooks/smoke-check.yml -i inventory-production.yml -e "@vars-production.yml" --ask-vault-pass
```

## Backup Verification

`setup.yml` installs the backup scripts and a daily 03:00 UTC cron on
every deploy, and encryption is mandatory (the scripts refuse to run
without an age recipient; preflight fails the deploy without one).

Offsite copies are **not** automatic: they happen only if
`backup_rclone_remote` is set. Until it is, every backup sits on the
same disk as the database it protects. Check which state you are in:

```bash
ssh deploy@<server>

# Latest artifacts (all must end in .age)
find /opt/llamenos/backups -type f -name 'llamenos-*' -printf '%T@ %p\n' \
  | sort -rn | head -5 | cut -d' ' -f2-

# Backup monitor verdict
tail -20 /opt/llamenos/backups/monitor.log
```

```bash
cd deploy/ansible
just backup-status
```

## Restore Testing

Three different tests. Run them all; they prove different things.

**Monthly — does *this host's actual backup* restore?** Restores the
latest real backup into a throwaway container on the host and asserts it
yields a non-empty schema. Non-destructive; production is untouched.

```bash
cd deploy/ansible
just test-restore
```

**Quarterly — could this host's backups *recover the service*?** Restores the
latest database and object store into a scratch project, checks that the
backed-up secrets are the ones the database was made under, boots the deployed app
image on it, and times it. Non-destructive.

```bash
cd deploy/ansible
just dr-test
```

A backup whose secrets do not match its data restores without an error and is
still useless: the names, numbers and provider credentials in it never open. So
the drill takes each secret from where a recovery would take it, and fails on
any that does not match:

| Secret | Taken from | Checked against |
|---|---|---|
| `HMAC_SECRET` | newest config backup | the fingerprint the server recorded at its first boot |
| `SERVER_SECRET`, `SERVER_KEK` | newest config backup | the fingerprint, and every value in the database sealed under it |
| `ban_hash_key`, `messaging_hash_key` | `vars.yml` (they are in no backup) | the fingerprint the server recorded at its first boot |
| `FIREHOSE_AGENT_SEAL_KEY`, `SIGNAL_NOTIFIER_AT_REST_SECRET` | newest config backup | every value sealed under it; not needed if there is none |

If it says **"The secrets do not match the data"**, a `FAIL` line names each one:

- **"is not the secret the data was made under"** — the backup, or `vars.yml`, holds
  another value. After a rotation you have acknowledged, take a new backup
  (`just backup`) and run the drill again. Otherwise find the original value now,
  while a server or an older backup may still have it.
- **"the server has run with a changed value that nobody has acknowledged"** — the
  running server was given another value than its data was made under: a rotation not
  yet acknowledged, or a key that was lost and generated again. In the second case
  people who opted out can be messaged again, or erased accounts are not recognised.
  See [KEK_ROTATION.md](../security/KEK_ROTATION.md#if-you-did-not-change-anything).
- **"does not open N of M in …"** — those rows were sealed under another secret,
  usually an unfinished rotation: see
  [KEK_ROTATION.md](../security/KEK_ROTATION.md).

If it says **"The secrets check did not finish"**, no secret was found to be wrong, and
none was proved right. The line under it says why:

- **"NOT RUN: … server_secret_checks … does not exist"** — the dump is from before the
  server recorded fingerprints. Update, let the app start once, take a new backup. Read
  [what that first boot cannot prove](../security/KEK_ROTATION.md#what-the-first-boot-after-upgrading-cannot-prove)
  first.
- **"NOT RUN: the .env files could not be read from the config backup"** — the archive
  does not decrypt with this age key, is damaged, or holds no `.env`.
- **"UNPROVEN"** — the database has no fingerprint of that one secret. Let the app
  start once and take a new backup.

The check runs in a one-shot container and gets the secrets on stdin. They are
never written to disk, put in an environment or logged. What the drill cannot show:

- that people's own devices can read the end-to-end encrypted data: the server never
  holds those keys;
- that call recordings open. They are in the object store, and the drill counts its
  files without opening any.

**On every change — does the *mechanism* still work?** Backs up known
content, destroys it, runs the real `restore.yml`, asserts the content
came back, and asserts no artifact leaks a secret. Runs entirely against
throwaway containers; touches no host. CI runs it on every change under
`deploy/ansible/`.

```bash
cd deploy/ansible
just verify-backup-restore
```

`just verify-dr-drill <app-image>` does the same for the drill: it must pass on good
backups and fail for each secret when that one is wrong, or was regenerated and backed
up again. CI runs it on pull requests that change the app image or the drill. That is an
early signal: it is not a required check, and it runs neither in the merge queue nor at
release.

The local tests exist because every defect found in the 2026-09-27 audit
of this area — a justfile that did not parse, a restore that validated
against a table dropped years earlier, backups that no deploy installed —
was found by running the playbooks, and none of them by reading the
playbooks. Read-only review of this area has a poor track record. Run them.
