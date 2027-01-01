# Server secrets: one role each, and rotating `SERVER_KEK`

Decision D6 (#2171). Every server secret has exactly one job. A secret that does
two jobs couples their rotations and their blast radius: rotating a hashing key
used to break telephony, because the same value also encrypted the stored
provider credentials.

| Secret | Only job | Where it lives | If it leaks | Rotating it |
|---|---|---|---|---|
| `HMAC_SECRET` | Hashing: phone/IP hashes, signed IVR media URLs, preference tokens | `.env` | An attacker with the database can test guessed phone numbers against stored hashes | Nothing becomes unreadable, but **erased accounts are no longer recognised as erased**, and other stored hashes stop matching ([details](#if-you-did-not-change-anything)). Must be acknowledged |
| `SERVER_KEK` | Encrypts data the server must read back (table below) | `.env` | An attacker with the database reads provider credentials and reply addresses | Needs a re-encrypt (below). **Not** a restart-and-go change |
| `SERVER_SECRET` | HKDF root for the relay and server identity keys | `.env` | Forged relay events | Re-derives the server identity; clients re-pin |
| `BAN_HASH_KEY` | Keys the ban-list hash | Secret **file** `/run/secrets/ban-hash-key`; never `.env`, never a config backup | Same as `HMAC_SECRET` but for the ban list | Empties the ban list: the numbers are not stored, so nothing can be re-hashed |
| `MESSAGING_HASH_KEY` | Keys the per-hub messaging-thread hash | Secret **file** `/run/secrets/messaging-hash-key`; never `.env`, never a config backup | An attacker with the database can test guessed numbers against thread hashes, hub by hub | **No recorded opt-out (STOP) is recognised** ([details](#if-you-did-not-change-anything)). Every returning contact opens a new thread: the identifiers behind the hashes are sealed, and re-hashing them all would put every contact in memory at once. Messages and reply addresses are untouched. Must be acknowledged |
| `NOTIFIER_TOKEN_SECRET` | Signs/verifies Signal-notifier registration tokens | Compose env (`signal` profile) | Forged registration tokens | Safe; re-issue tokens |
| `SIP_REGISTRAR_SECRET` | Master secret for every volunteer's PJSIP endpoint password | `.env` (asterisk only) | Anyone can derive SIP passwords | Rotates every volunteer's SIP credential at once |

None of these falls back to another. The app refuses to start when `HMAC_SECRET`,
`SERVER_SECRET`, `SERVER_KEK`, the ban key or the messaging key share a value, when
`SERVER_KEK`, the ban key file or the messaging key file is missing, and when
`BAN_HASH_KEY` or `MESSAGING_HASH_KEY` is set as an environment variable. In-app SIP is refused while `SIP_REGISTRAR_SECRET` is unset, and
Signal registration tokens are refused while `NOTIFIER_TOKEN_SECRET` is unset.

## What `SERVER_KEK` seals

Each value is AES-256-GCM under a key derived from `SERVER_KEK` with HKDF and a
domain-separation label. A value sealed under the old KEK cannot be opened under
the new one, and nothing in the schema records which KEK sealed a row.

| Table.column | Purpose (label) | Record id | Content |
|---|---|---|---|
| `provider_configs.credentials` | `provider-credential` (`LABEL_PROVIDER_CREDENTIAL_SEAL`) | the row's hub id, or `platform` | Telephony provider credentials (hex) |
| `system_settings.messaging_config` (`sealedSecrets`) | `messaging-secrets` (`LABEL_MESSAGING_SECRETS_SEAL`) | `deployment` | Messaging channel credentials (hex) |
| `signal_registrations.phone_number` | `provider-registration` (`LABEL_PROVIDER_REGISTRATION_SEAL`) | the registration id | The hub's Signal number (hex) |
| `a2p_registrations.brand_sid`, `.campaign_sid` | `provider-registration` (`LABEL_PROVIDER_REGISTRATION_SEAL`) | `{hub id}:brand`, `{hub id}:campaign` | A2P registration SIDs (hex) |
| `hub_storage_credentials.encrypted_secret_key` | `storage-credential` (`LABEL_STORAGE_CREDENTIAL_WRAP`) | the hub id | Hub object-store secret key (hex) |
| `contact_identifiers.encrypted_identifier` | `conversation-contact` (`LABEL_CONVERSATION_CONTACT_SEAL`) | the conversation id | Conversation reply address (`enc:` + hex) |
| `subscribers.encrypted_identifier` | `blast-subscriber` (`LABEL_BLAST_SUBSCRIBER_SEAL`) | the subscriber id | Blast subscriber address (`enc:` + hex) |
| `signal_message_queue.recipient_identifier_ciphertext` | `signal-queue-recipient` (`LABEL_SIGNAL_QUEUE_RECIPIENT_SEAL`) | the queue row id | Queued Signal recipient (hex) |
| `signal_message_queue.encrypted_body` | `signal-queue-body` (`LABEL_SIGNAL_QUEUE_BODY_SEAL`) | the queue row id | Queued Signal body (hex) |
| `users.name_sealed` | `user-name` (`LABEL_USER_NAME_SEAL`) | the user's pubkey | Volunteer or admin name (hex) |
| `users.phone_sealed` | `user-phone` (`LABEL_USER_PHONE_SEAL`) | the user's pubkey | Volunteer or admin phone (hex) |
| `devices.push_token_sealed`, `.voip_token_sealed` | `device-push-token` (`LABEL_DEVICE_PUSH_TOKEN_SEAL`) | the device row id | Push tokens (hex) |
| `devices.device_name_sealed` | `device-name` (`LABEL_DEVICE_NAME_SEAL`) | the device row id | Device name (hex) |
| `invite_codes.contact_sealed` | `invite-contact` (`LABEL_INVITE_CONTACT_SEAL`) | the invite code | Invitee's name and phone (hex) |
| `active_calls.caller_number_sealed` | `caller-number` (`LABEL_CALLER_NUMBER_SEAL`) | the call id | A live caller's number (hex) |
| Call recordings, in the **object store** | `call-recording` (`LABEL_CALL_RECORDING_SEAL`) | `{hub id}:{call id}` | Recording audio (bytes) |

The database columns are the ones `just dr-test` opens (`SEALED_COLUMNS` in
`apps/worker/services/backup-key-verification.ts`, which does not compile with a kind of
seal missing). **It does not open call recordings**: a passing drill says nothing about them.

Everything else the server stores is either E2EE to readers' devices (notes,
messages, call records) or sealed under `SERVER_SECRET`-derived keys (the per-user
audit key copy).

## How the server knows which secrets its data was made under

At its first boot the server records a fingerprint of `HMAC_SECRET`, `SERVER_SECRET`,
`SERVER_KEK` and `MESSAGING_HASH_KEY` in `server_secret_checks`, and of the ban key in
`ban_key_check`, and compares them at every later one. A fingerprint is an HMAC under the
secret itself: it reveals nothing about a random 32-byte key. The recovery drill
(`just dr-test`) compares the backed-up secrets with them.

A recorded fingerprint is never replaced without your say-so. For `HMAC_SECRET` and
`MESSAGING_HASH_KEY` it is the only evidence there is: a stored hash cannot be recomputed, so
if the new value were simply recorded, a backup of the wrong key would match itself.

**When one of the four changes, the server still boots.** Rotating them is supported, and a
hotline that does not answer is worse than one that tells you what no longer matches. (The ban
key is different: a changed one stops the boot until it is acknowledged.) Instead:

- every boot logs `SECURITY: <name> is not the value this database's data was made under`,
  what that breaks, and the new value's fingerprint;
- `just dr-test` fails, whichever of the two values the backups hold.

### If you did not change anything

The secret was lost and generated again. **Restore the original value and restart.** The next
boot logs that the original is back, and the drill passes again. Anything hashed or sealed
while the server ran with the other value stays unmatched: people who sent STOP in that time,
for example, are not recognised under the original key.

If the original is gone for good, read what is lost first, then acknowledge the change as below:

| Changed | What no longer works | What to do before acknowledging |
|---|---|---|
| `MESSAGING_HASH_KEY` | **No recorded opt-out is recognised.** People who sent STOP can be messaged again: replies are no longer blocked, and blasts reach them from any other hub they are still subscribed to, because STOP marks them unsubscribed only in the hub that received it. An import files them as active again, though an import alone sends them no blast. Returning contacts open new threads. Retention no longer sees which Signal accounts are subscribed, so once the numbers they have shown expire it deletes them, and a STOP by SMS or WhatsApp then no longer stops those people's Signal blasts | Do not send a blast, or import subscribers, until you have rebuilt the list from another record, such as your provider's own opt-out list |
| `HMAC_SECRET` | **Erased accounts are no longer recognised as erased.** An account can be created again for an erased person's key, and a hub no longer sees that a departed member was erased. IP hashes in the audit log no longer match new ones | Check your own record of erasure requests before you invite or restore anyone |
| `SERVER_KEK` | Nothing listed under [What `SERVER_KEK` seals](#what-server_kek-seals) opens | See [Rotating `SERVER_KEK`](#rotating-server_kek) |
| `SERVER_SECRET` | Stored audit log details do not open, and clients see a new server identity | Nothing brings the old details back |

### If you replaced it on purpose

Copy the fingerprint from the log line and boot **once** with it, then remove it:

- Docker Compose: `SERVER_SECRETS_CHANGED_ACK=<fingerprint>` in `.env`;
- Ansible: `server_secrets_changed_ack` in `vars.yml`, then deploy;
- Helm: `app.env.SERVER_SECRETS_CHANGED_ACK`.

Separate several with commas. It covers only the values it names, so one left in place does
not hide a later change. **Then take a new backup** (`just backup`), so that the newest database
dump and the newest config backup hold the same secret.

### What the first boot after upgrading cannot prove

The first boot of a release that has this check records whatever secrets it is started with. If
`HMAC_SECRET` or `MESSAGING_HASH_KEY` had **already** been lost and regenerated by then, the
regenerated value is recorded as the original: the server says nothing, the drill passes, and
the older opt-outs and erasure markers still match nothing. Nothing stored can show it. Before that
first boot, compare both with your oldest copy (an earlier config backup for `HMAC_SECRET`, an
earlier vault or offline copy for `MESSAGING_HASH_KEY`). The same holds for the first boot on a
database restored from a dump older than this check. `SERVER_KEK` and `SERVER_SECRET` do not
depend on it: the drill also opens the values sealed under them.

## Rotating `SERVER_KEK`

There is no migration tool and none is planned before production: the app is
pre-production and holds no data that needs one. This is the procedure for the day
it does. It is a re-encrypt, run with the app stopped, from a host that holds both
KEKs.

1. **Back up first.** Take a `pg_dump` and verify it restores (`verify-backup-restore.yml`).
   A re-encrypt that fails halfway leaves a mix of old- and new-sealed rows.
2. **Generate the new KEK**: `openssl rand -hex 32`. It must differ from every
   other server secret.
3. **Stop the app** (`docker compose stop app`). Workers and the Signal queue
   drain must not run while rows are mid-rewrite.
4. **Re-seal every row in the table above**, in one database transaction:
   open each value with the old KEK, the purpose and the record id shown, seal the
   plaintext with the new KEK and the same purpose and record id, write it back. Use
   the crate's server seal the app uses (`serverOpen` / `serverSeal` in
   `packages/crypto/ffi.ts`); the host has no raw HKDF or AEAD, so the format, label
   and AAD cannot drift. Preserve the `enc:` prefix on contact identifiers.
   Count the rows rewritten per column and compare against `SELECT count(*)`
   of the non-null rows; the counts must match exactly. Rewrite each recording in the
   object store the same way.
5. **Change `SERVER_KEK`** in `vars.yml` (Ansible: `server_kek`) or `.env`, redeploy, and
   [acknowledge the change](#if-you-replaced-it-on-purpose) with the fingerprint the app logs.
6. **Verify on the new KEK before reopening**: start the app, then check a hub's
   telephony provider status in the admin UI (credentials decrypt) and send a test
   reply on an existing conversation (reply address decrypts). A swallowed
   decrypt failure shows as a provider that "has no credentials", so do not skip this.
7. **Destroy the old KEK** everywhere it was copied, including the old `.env`
   in rollback snapshots (`.rollback/services`) and any config backup older than
   the rotation. A backup still containing the old KEK plus a database dump from
   before the rotation reads everything the rotation was meant to protect.

If the KEK is lost without a rotation, every row above is unrecoverable. Provider
credentials can be re-entered by an admin; conversation reply addresses and queued
sends cannot be reconstructed.

## `BAN_HASH_KEY` and `MESSAGING_HASH_KEY` are deliberately not in the backups

The ban key and the messaging key must stay out of the database *and* out of anything that is backed up
with it, or the database plus its backup read the ban list. So it is a file
(`<app_dir>/secrets/<name>` on Ansible hosts, `deploy/docker/secrets/<name>`
for Compose, a separate Secret each for Helm; `<name>` is `ban-hash-key` and
`messaging-hash-key`), outside the services directory that
`backup-config` archives and that `update.yml` snapshots. `backup-config` refuses to
run if a backup path would collect either, and `verify-backup-restore.yml` decrypts the
config archive and asserts both keys are absent.

The consequence is accepted (A16): a full rebuild without your own copy loses every
ban (`ban-hash-key`), and loses every recorded opt-out and splits every returning
contact into a new thread (`messaging-hash-key`). Keep an offline copy of each: the
vault-encrypted `vars.yml` on the control node (`ban_hash_key`, `messaging_hash_key`) is
that copy for Ansible deployments; for Compose, copy `secrets/ban-hash-key` and `secrets/messaging-hash-key`
somewhere offline when `first-run.sh` creates them.
