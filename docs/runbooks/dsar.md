# Runbook: answering a data-subject access request (DSAR)

**Audience**: the operator of a Llámenos instance, and the hub admin who forwards a request to them.
**Covers**: an Art. 15 (access) request from a **volunteer** (a user of the app) and from a **caller or texter**.
**Linked from**: [Operator Handbook](../OPERATOR_HANDBOOK.md#710-data-subject-access-request).
**Issue**: #2188.

This runbook says what the instance holds about a person, where it sits, and what the operator
can and cannot read. It is a procedure for a human to follow. It is **not** a feature.

## What this runbook does not promise

- **There is no data-export feature.** No route or tool produces "everything about person X".
  An access request is answered by a person, from the places below, with the access that person has.
- **Caller erasure is not available.** Nothing takes a phone number or a contact and removes its
  traces (Art. 17 for a caller). It is planned for M3. Until it ships, step 6 of section 4 says what to tell a caller
  who asks. Do not tell anyone that their data has been, or will be, erased on request.
- **There is no automated DSAR pipeline.** `docs/COMPLETED_BACKLOG.md` marks one as done; no such code exists.
- Volunteer erasure **does** exist (`DELETE /api/users/:pubkey`, the user-scope erasure cascade in
  `apps/worker/services/erasure.ts`, with its undo window and audit entry). It is an erasure,
  not an access answer.

## 1. Who can read what

Every table is in exactly one row of the map in [section 6](#6-table-by-table-map). The columns of one table can fall in more than
one class, so the map names the class per column group. The five classes:

| Class | Meaning | Can the operator read it? |
|---|---|---|
| **R** (readable) | Plain column. The server reads it to do its job. | **Yes**, with database access. |
| **K** (server-sealed) | Ciphertext at rest, sealed under `SERVER_KEK` (and bound to its row). The server opens it to operate, for example to send a reply. | **Yes**: whoever holds `SERVER_KEK` (a file-only secret on the app host) can open it. Ciphertext in a backup alone cannot be opened. |
| **E** (sealed to readers) | Encrypted on the client, or sealed on webhook receipt, to the device keys of the people allowed to read it (the author and the hub's admins). The server stores ciphertext and envelopes. | **No.** The server and the operator hold no key. Only a reader's unlocked device opens it. |
| **D** (digest) | A one-way digest. The server holds the key for some (ban digests under `BAN_HASH_KEY`, messaging-thread digests under `MESSAGING_HASH_KEY`) and for others the client computed it and the server cannot recompute it. | The digest is readable and not reversible. With the key, the operator can **test** a number someone gives them. They cannot list whose numbers are in a column. For client-computed digests (`notes.contact_hash`, `contacts.identifier_hashes`, `blind_indexes`) the operator cannot even test. |
| **P** (provider-held) | Outside our database, at a telephony or messaging provider, or in a Signal bridge. | **Not through us.** Only the provider account holder, through the provider's console or API. See [section 7](#7-held-outside-the-database). |

Three consequences the operator has to keep straight:

1. "Encrypted" is not one thing. A caller's reply address is **K**: the operator can open it. A note is **E**: the operator cannot.
2. A hub admin **can** read **E** data of their own hub in the app, because the data is sealed to the admins' device keys. The operator does not get that ability by running the server.
3. The retention clock still runs. A row past its window is gone; do not search for it and do not promise it.
   The windows are in [docs/api/retention.md](../api/retention.md). The per-table lifetimes are in
   `apps/worker/services/retention-lifetimes.ts`, which the map below mirrors.

## 2. Steps for any request

1. **Record it.** Date received, who sent it, how, and what they asked for. The statutory
   reply period (Art. 12(3) GDPR: one month, extendable) starts at receipt. Keep this record outside the app.
2. **Establish who is asking.** For a volunteer, the hub admin who knows them confirms it is them. For a
   caller there is rarely a way to confirm identity beyond control of the number. Never release anything about a
   person to someone who has not been matched to them.
3. **Decide the subject class**: volunteer (section 3) or caller (section 4).
4. **Gather what each class permits.** Collect what the operator can read (**R**, **K**) themselves. For **E**,
   ask a hub admin to look in the app. For **P**, ask the provider.
5. **Say what cannot be given, and why**, from the table in section 1. A truthful "we hold this, sealed, and the operator
   cannot open it; the hub's admins can" is a complete answer for that item.
6. **Do not mix hubs.** A person's data in one hub is answered from that hub. Pass the request to each hub's admin.
7. **Write down what you released.** Add it to the record from step 1.

## 3. A volunteer's request

A volunteer is a row in `users`, and the tables keyed by their public key. What exists, where:

| What | Where | Class | Who gets it out |
|---|---|---|---|
| Name, phone, roles, hub roles, languages, availability, status | `users` | **R** | Operator (database read) |
| Name and phone of a volunteer invited but not yet joined | `invite_codes` | **R** | Operator; deleted after use or expiry |
| Passkeys (credential id, public key, label, last used) | `webauthn_credentials` | **R** | Operator |
| Devices: model, OS, app version, push tokens, last seen, IP **digest** | `devices` | **R** / **D** | Operator. Raw IPs are not stored. |
| Sessions | `sessions` | **R** | Operator; short-lived |
| Security events: logins, device changes (IP digest) | `security_events` | **R** / **D** | Operator |
| Authorised device chain, per-user key envelopes and group key grants | `sigchain_links`, `puk_envelopes`, `user_role_envelopes`, `group_grants` | **R** (public keys, signatures) / **E** (envelopes and grants) | Operator reads the public part |
| Shift membership, availability blocks, join requests | `shifts`, `shift_overrides`, `shift_join_requests`, `user_availability_blocks`, `ring_group_members` | **R**, plus **E** for the reason and note text | Operator for the plain part; the volunteer or a hub admin for the sealed text |
| Their Signal username for notifications | `user_signal_contacts` | **D** (digest) / **E** (identifier, sealed to the volunteer) | The volunteer, in the app. The operator has the digest only. |
| Calls they answered | `call_records.answered_by`, `active_calls.answered_by` | **R** (who answered, when, duration) | Operator |
| Notes and replies they wrote | `notes`, `note_replies` (`author_pubkey` is **R**, the text is **E**) | **E** | The volunteer, in the app. The operator can count them, not read them. |
| Messages they sent as the assigned volunteer | `messages.author_pubkey` (**R**), text (**E**) | **E** | The volunteer or a hub admin, in the app |
| Audit entries naming them as actor | `audit_log.actor_pubkey` | **R** | Operator or a hub admin. After an erasure, the actor is replaced by a placeholder (`erased_at`). |
| Anything the volunteer entered on a case, contact or event | see section 6 | mostly **E** | Hub admin, in the app |

The volunteer's own notes are **their** work product about callers. An access request from a volunteer covers
their account and activity. It does not entitle them to other readers' copies, and the operator cannot hand
over note text in any case.

If the volunteer also asks for erasure, that is the existing user-scope erasure (`DELETE /api/users/:pubkey`, or their
self-service request). Follow `docs/api/retention.md` ("Deletion") for its order of deletion. Make sure the access answer
is written **before** the erasure runs, because afterwards there is nothing left to answer from.

## 4. A caller's or texter's request

A caller is a phone number. The instance deliberately keeps little that names one, and most of it is sealed or
digested. What can exist, where, and what the operator can do with each:

| What | Where | Class | What the operator can do |
|---|---|---|---|
| The number of a call **in progress** | `active_calls.caller_number_sealed` | **K** | Open it with `SERVER_KEK`. Gone when the call ends. |
| A **ban** on the number (and the admin's free-text reason) | `bans` (`phone_hash`, `reason`), `ban_reentries` (note only) | **D** + **R** (reason) | Test a number with `BAN_HASH_KEY`: the digest scheme is `banHash` in `apps/worker/lib/crypto.ts`. The reason text is readable. |
| A **text thread** (SMS, WhatsApp, Signal, Telegram, RCS) | `conversations` (`contact_identifier_hash` **D**, channel, timestamps), `messages` (**E** body, **R** metadata), `contact_identifiers` (**K** reply address) | **D** / **K** / **E** | Test a number against the hub-scoped digest with `MESSAGING_HASH_KEY` (`messagingContactHash`), open the reply address with `SERVER_KEK`. Message bodies: no. |
| A **Signal** identity the bridge has seen | `signal_identities` (`number`, `uuid`, trust level, first and last seen) | **R** | Read the number directly. |
| Undelivered Signal messages | `signal_message_queue` | **K** (destination, body) / **D** (recipient digest) | Open with `SERVER_KEK`. Expires on its own. |
| A **broadcast subscriber** | `subscribers` (`identifier_hash` **D**, `encrypted_identifier` **K**, channels, language, status), `blast_deliveries` (per-send status) | **D** / **K** / **R** | Open the identifier with `SERVER_KEK`. |
| **Notes** a volunteer wrote about the caller | `notes` (`contact_hash` **D**, client-computed), `contact_metadata` (counts, first and last seen) | **E** / **D** | Count only. The operator cannot find a caller's notes from a number. A hub admin can, in the app, because the client computes the digest. |
| A **contact record** or **case** naming the caller | `contacts`, `case_records`, `case_contacts`, `case_interactions`, `events`, `evidence` | **E** (summary, PII, fields) plus client-computed **D** indexes | Hub admin, in the app. |
| A **voicemail** | at the provider until fetched, then deleted there | **P** | See section 7. |
| A **call recording** (only for a hub that has turned `recordCalls` on) | our object storage (sealed under `SERVER_KEK`, bound to hub and call); the provider's copy is deleted after copying | **K** | Operator can open the copy. Past its retention window it is deleted. |
| **Call detail records** (the caller's number and every ring leg) | the telephony provider | **P** | Provider console. |
| **Message bodies** as sent and received through the provider | the messaging provider | **P** | Provider console. |

Note on call records: `call_records` itself carries timing, status and who answered in plain columns, and its
content sealed (**E**). No part of the caller's number is stored there.

**Transcripts.** The server never starts a transcription at a provider (see `readTranscriptionInventory` in
`apps/worker/telephony/telnyx.ts` and the recording-posture probe); transcription is done on the volunteer's
device and the transcript is stored sealed (**E**, `docs/security/DATA_CLASSIFICATION.md`). Issue #2188 states that
every answered call is recorded and transcribed server-side. The code does not show that. Check the hub's `recordCalls`
setting and the live recording-posture reading before telling a caller whether a recording exists.

### How to answer a caller

1. **Ask which number and which hub** (a hotline number maps to one hub in `hub_numbers`).
2. **Look for what the operator can find** by number: a ban (`banHash`), a text thread (`messagingContactHash`),
   a Signal identity (`signal_identities.number`), a subscriber. These are the only per-number lookups that exist,
   and they are done by hand against the database; there is no tool for it.
3. **Ask the hub's admins** to search the in-app contacts, cases and notes for that number. This is the only way to
   reach **E** data about a caller.
4. **Ask the telephony and messaging providers' account holder** for what they hold (section 7).
5. **Answer** with: what exists (by table class, not row contents unless the requester is entitled to them), where it
   is held, how long each part is kept (`docs/api/retention.md`), and what could not be searched or opened and why.
6. **If they also ask for erasure:** say that deleting data about one caller on request is not yet available on this
   instance, and that the data is deleted when its retention window ends. Say nothing more specific. Raise it with
   the operator's data-protection contact; this is the M3 gap tracked in #2188.

## 5. What a caller is told today

The IVR greeting (`packages/i18n/locales/en.json`: `voice.greeting`, `voice.waitMessage`, `voice.voicemailPrompt`)
does not mention recording or data handling. The privacy policy page on the marketing site is the only notice. Do not
describe the greeting as a notice.

## 6. Table by table map

Every table in the schema is listed once, with its retention lifetime kind from
`apps/worker/services/retention-lifetimes.ts` (`category:<id>`, `child`, `ttl`, `owned`) and its class
from section 1. The docs test `apps/worker/__tests__/unit/dsar-runbook.test.ts` fails when a table is
missing from this section, so a new table cannot ship without being classified here.

"Person data" says whether the table can hold something about a volunteer (V), a caller or texter (C), or neither (n).

### Calls

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `call_records` | category:call_records | V, C | **R** timing, status, who answered, flags; **E** content. No part of the caller's number. |
| `call_tokens` | category:call_records | V | **R** single-use callback token, call sid, volunteer pubkey |
| `provider_recordings` | child | C | **R** bookkeeping of what the provider still holds (sid, kind, attempts). The media itself is **P**. |
| `active_calls` | ttl | V, C | **R** status, who answered; **K** caller number while ringing; ring-leg sids. Deleted when the call ends. |

### Notes

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `notes` | category:notes | V, C | **R** author pubkey, call/conversation ids, timestamps; **D** `contact_hash` (client-computed); **E** text and fields |
| `note_replies` | child | V | **R** author pubkey; **E** text |
| `contact_metadata` | owned:hub | C | **D** contact hash, **R** first/last seen and note count |

### Messaging

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `conversations` | category:messages | C | **D** `contact_identifier_hash`; **R** channel, status, assigned volunteer, timestamps, counts |
| `messages` | child | V, C | **R** direction, author pubkey, status, timestamps; **E** body |
| `contact_identifiers` | child | C | **K** the reply address (the caller's number or handle) |
| `files` | child | V, C | **R** sizes, status, uploader; **E** metadata and key envelopes; blobs in object storage are **E** |
| `sealed_files` | child | V, C | **R** layout (segment count, padded size, status, nonce prefix), uploader pubkey and device, `summary_hash` and Merkle root; **E** the two sealed tiers, and the segment blobs in object storage |
| `sealed_file_segments` | child | n | **R** which segment of which file, its size and the SHA-256 of its ciphertext. No person, no plaintext |
| `sealed_file_tombstones` | ttl | n | **R** the id and hub of a deleted file, kept until the collector has deleted its object-storage prefix and listed it empty. No person, no content |
| `signal_message_queue` | ttl | C | **K** destination and body; **D** recipient digest; **R** status |
| `thread_key_generations` | child | V | **E** a conversation's thread key, sealed to its readers; **R** public key and the signing member's public key |
| `provisional_admin_headers` | child | n | **R** which thread tier's `admin` header was added without `hubs:manage-members`: message or thread id, generation, group id, epoch. No person, no content |

### Audit

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `audit_log` | category:audit_log | V | **R** action, actor pubkey, `details` (plain JSON), hash chain |
| `audit_chain_heads` | child | n | **R** one row per chain: its key (hub id or `:platform`), last seq and tip hash (#3363). The purge never deletes the tip, so the head stays true. No person, no content |
| `audit_user_keys` | owned:user | V | **E** per-user audit key, sealed |
| `erased_actors` | owned:platform | V | **D** keyed digest (`HMAC_SECRET`) of the pubkey of an identity whose account was erased or removed (#3672, #4185). Kept so the erased check still answers "erased" and the key is never given a new audit key, a new user row or a new audit chain: every path that creates a user refuses it with "this identity was erased; enrol with a new key". Written in the transaction that ends the account, whichever path ends it (see "Paths that end or begin a user row"). Not reversible, and it holds no name or content |

#### Paths that end or begin a user row

Erasure is final for a key (#4185). Whatever ends a `users` row leaves the `erased_actors` marker in the same
transaction, and whatever creates one refuses a key that carries it. `apps/worker/__tests__/unit/user-lifecycle-guard.test.ts`
fails when a path deletes a `users` row outside `removeUserRow` (which writes the marker), or inserts one without
refusing an erased key first.

| Path | Ends or begins | Marker |
|---|---|---|
| `ErasureService.executeErasure`, delete mode | ends: row deleted (kept and shredded when the user has a sigchain) | written by `removeUserRow` |
| `ErasureService.executeErasure`, anonymise mode | ends: row shredded in place | written by `markErasedActor` |
| `HubService.purgeHub` | ends: deletes the users that belonged only to the purged hub | written by `removeUserRow`, in the purge's transaction |
| `IdentityService.deleteUser` (the dev surface only) | ends: row deleted | written by `removeUserRow` |
| `IdentityService.reset`, `IdentityService.testSkipAdminSeed` (the secret-gated dev resets only) | ends: all rows bulk-cleared | deliberately unmarked: a fixture reset is not an account erasure; the reset surface clears its fixture markers separately |
| `createUser` (admin add), `redeemInvite`, `bootstrapAdmin` | begins | refused |
| `ensureInit`, `ensurePlatformAdmin`, `ensureSampleAccounts` (the reset, startup and sample seeder) | begins | refused; a startup `ADMIN_PUBKEY` that was erased is logged and not created |

A person who comes back enrols through a normal invite, which generates a new identity key. The secret-gated dev
surface forgets the markers of its own fixture accounts (the reset's admin, the sample cast) when it tears them down;
no route a user reaches does.

### Records (cases, events, contacts)

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `case_records` | category:records | C | **R** type, number, assignee, counts, timestamps; **E** summary, fields, PII; client-computed **D** indexes |
| `events` | category:records | C | **R** dates, approximate location, type; **E** details; **D** indexes |
| `contacts` | category:records | C | **E** summary and PII; client-computed **D** identifier, name and tag indexes; **R** counts and timestamps |
| `case_contacts` | child | C | **R** links a case to a contact, role |
| `case_events` | child | n | **R** links |
| `case_interactions` | child | V, C | **R** type, author pubkey; **E** content |
| `evidence` | child | C | **R** filename, type, size, uploader; **E** description |
| `custody_entries` | child | V | **R** actor, action, IP **D**, user agent, notes |
| `report_cases` | child | C | **R** links; **E** notes |
| `report_events` | child | n | **R** links |
| `contact_relationships` | child | C | **R** which two contacts and the relationship type; **E** notes |
| `contact_team_assignments` | child | C | **R** links a contact to a team |
| `group_members` | child | C | **R** links a contact to a group |
| `affinity_groups` | owned:hub | C | **E** details; **R** member count |

### Identities and broadcasts

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `signal_identities` | category:identities | C | **R** the number, Signal uuid, trust level, first/last seen |
| `subscribers` | category:identities | C | **D** identifier digest; **K** identifier; **R** channels, language, status, tags |
| `blast_deliveries` | child | C | **R** per-send status and errors; no number |
| `user_signal_contacts` | owned:user | V | **D** digest; **E** identifier |
| `signal_contact_unregistrations` | ttl | V | **D** a hash only the notifier can compute, with no link to the volunteer; kept until the notifier has deleted the identifier |
| `messaging_suppressions` | owned:platform | C | **R** channel, source hub, counts (an opt-out record; see the next row) |
| `messaging_suppression_identifiers` | child | C | **D** identifier digest of an opted-out contact |
| `blasts` | category:broadcasts | V | **R** the message content (plaintext until purged after delivery), targeting, creator pubkey, stats |
| `blast_settings` | owned:hub | n | **R** configuration |

### Bans

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `bans` | category:bans | C | **D** ban digest (`banHash`); **R** the admin's free-text reason, who banned, when |
| `ban_reentries` | child | C | **R** reason, who banned, when. Carries no digest. |
| `ban_key_check` | owned:platform | n | **R** key fingerprint |
| `server_secret_checks` | owned:platform | n | **R** fingerprint of each server secret |

### Security and devices

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `security_events` | category:security | V | **R** event type, user pubkey, device id, metadata; **D** IP digest |
| `push_reminders_sent` | category:security | V | **R** which reminder went to whom |
| `devices` | category:devices | V | **R** model, OS, app version, push/VoIP tokens, wake key; **D** last IP digest |
| `device_verifications` | owned:user | V | **R** who verified which device |
| `device_key_claims` | owned:user | V | **R** key claims |

### Scheduling

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `shift_join_requests` | category:scheduling | V | **R** who asked to join which shift, status |
| `user_availability_blocks` | category:scheduling | V | **R** dates; **E** reason |
| `shift_overrides` | category:scheduling | V | **R** date, who is on; **E** note |
| `shifts` | owned:hub | V | **R** times, days, volunteer pubkeys; **E** name |
| `active_shifts` | ttl | n | **R** heartbeat |
| `ring_groups` | owned:hub | n | **E** name |
| `ring_group_members` | child | V | **R** which volunteer is in which group |

### Accounts and sessions

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `users` | owned:user | V | **R** display name, phone, roles, languages, availability, status, team |
| `webauthn_credentials` | owned:user | V | **R** passkey id, public key, label |
| `puk_envelopes` | owned:user | V | **E** per-user key envelopes |
| `sigchain_links` | owned:user | V | **R** signed device-authorisation records (public) |
| `user_security_prefs` | owned:user | V | **R** notification and alert preferences |
| `setup_progress` | owned:user | V | **R** the setup-wizard answers one admin saved (hotline name, organisation, chosen channels, quick settings); deleted when setup completes |
| `user_role_envelopes` | owned:user | V | **E** wrapped role permissions |
| `sessions` | ttl | V | **R** token, pubkey, device info |
| `webauthn_challenges` | ttl | V | **R** single-use challenge |
| `provision_rooms` | ttl | V | **E** device-linking payload |
| `invite_codes` | ttl | V | **R** the invitee's name and phone |
| `auth_nonces` | ttl | V | **D** nonce digest, pubkey |

### Short-lived operational state

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `webhook_nonces` | ttl | n | **R** replay guard |
| `oauth_states` | ttl | n | **R** provider setup state |
| `rate_limits` | ttl | n | **R** rate-limit windows |
| `api_rate_limits` | ttl | n | **R** rate-limit windows |
| `captchas` | ttl | n | **R** voice-bot challenge |
| `call_hubs` | ttl | n | **R** the hub an inbound call was accepted for, keyed by the provider's call id; deleted within about an hour |
| `firehose_message_buffer` | ttl | C | **E** buffered inbound group messages and sender info, sealed under a window key; deleted after `buffer_ttl_days` |
| `event_outbox` | ttl | n | **R** relay events awaiting publication |
| `mls_pending_messages` | ttl | n | **E** pending relay payloads |
| `recovery_liveness_challenges` | ttl | V | **R** recovery-group challenge |

### Hub configuration, key material and recovery

| Table | Lifetime | Person | Class and notes |
|---|---|---|---|
| `hubs` | owned:hub | n | **R** name, slug, description, status, timezone |
| `hub_settings` | owned:hub | n | **R** settings |
| `group_grants` | owned:hub | V | **E** a group's epoch key, wrapped to one member device or to the escrow key; **R** recipient and granter public keys. A removed member's own rows are deleted with the removal |
| `sealed_document_headers` | owned:hub | n | **E** a document's content key, wrapped to a reader group or thread key; **R** document id and type |
| `index_key_wraps` | owned:hub | n | **E** a search-index key, wrapped to a group epoch |
| `hub_chain_links` | owned:hub | V | **R** signed membership chain |
| `hub_incidents` | owned:hub | n | **R** counts and timings |
| `hub_numbers` | owned:platform | n | **R** the hub's own phone numbers |
| `channel_assignments` | owned:platform | n | **R** which messaging channels are the hub's |
| `hub_onboarding_state` | owned:hub | n | **R** setup progress |
| `hub_pending_members` | owned:hub | V | **R** invited pubkey, inviter, anchor; key bundles **E** |
| `hub_pending_invites` | child | V | **R** the signed invite record |
| `hub_recovery_groups` | owned:hub | V | **R** group public key, threshold, commitments |
| `hub_recovery_group_shares` | child | V | **E** a holder's share |
| `recovery_sessions` | owned:hub | V | **R** who is recovering, status |
| `recovery_session_contributions` | child | V | **E** a contributed share |
| `user_recovery_envelopes` | owned:hub | V | **E** a user's recovery envelope |
| `roles` | owned:hub | n | **R** permissions; a custom role's name is **E** |
| `tags` | owned:hub | n | **E** label and category |
| `teams` | owned:hub | n | **E** name and description |
| `team_members` | child | V | **R** which volunteer is on which team |
| `a2p_registrations` | owned:hub | n | **R** carrier registration state |
| `provider_configs` | owned:hub | n | provider credentials, sealed at rest by the server (**K**) |
| `signal_registrations` | owned:hub | n | **R** the hub's own Signal number and bridge |
| `firehose_connections` | owned:hub | V | **R** connection settings; agent key and display name sealed (**E**/**K**) |
| `firehose_notification_optouts` | child | V | **R** which volunteer opted out |
| `firehose_window_keys` | child | n | **E** sealed window keys |
| `ivr_audio` | owned:hub | n | **R** the hub's IVR prompt recordings |
| `case_number_sequences` | owned:hub | n | **R** counters |
| `custom_field_definitions` | owned:hub | n | **R** form definitions |
| `entity_type_definitions` | owned:hub | n | **R** record-type definitions |
| `relationship_type_definitions` | owned:hub | n | **R** relationship-type definitions |
| `report_type_definitions` | owned:hub | n | **R** report-type definitions |
| `erasure_config` | owned:hub | n | **R** erasure delay settings |
| `erasure_requests` | owned:hub | V | **R** who asked to be erased, when, status, justification |
| `envelope_revocation_jobs` | owned:hub | V | **R** progress of revoking a user's envelopes |
| `retention_settings` | owned:hub | n | **R** a hub's retention windows |
| `hub_storage_settings` | owned:hub | n | **R** object-storage namespace |
| `hub_storage_credentials` | owned:hub | n | **K** storage credentials, sealed |
| `entity_type_templates` | owned:platform | n | **R** built-in templates |
| `system_settings` | owned:platform | n | **R** platform settings |
| `retention_platform_floors` | owned:platform | n | **R** platform retention limits |
| `provider_templates` | owned:platform | n | **R** provider templates |
| `deletion_pending` | owned:platform | n | **R** counts of subjects a deletion step could not remove |
| `scheduled_tasks` | owned:platform | n | **R** scheduled jobs |

## 7. Held outside the database

These are not reachable through the app and are not deleted by the retention purge unless noted:

- **Telephony provider**: call detail records (the caller's number and each ring leg), usage and debugger logs, and any
  recording not yet fetched. The server deletes a call's detail record after the call on Twilio and SignalWire; every other
  provider retains it on its own schedule. The per-provider list is in `docs/protocol/rest/settings.md`
  ("Provider-held media and logs") and is returned live by
  `GET /api/hubs/:hubId/settings/telephony-provider/recording-posture` (the `retention` field).
- **Messaging provider** (SMS, WhatsApp, Telegram, RCS): message records and bodies. This server does not delete them on any provider.
- **Signal bridge**: the bridge's own account data lives with the bridge, and includes the recipients it has sent to. It has
  no route that removes one, so erasing an account here leaves that volunteer's Signal username on the bridge. The notifier
  sidecar holds the username encrypted, and deletes it with the account.
- **Backups**: a backup holds whatever the database held when it was taken, until the backup itself is deleted
  (`docs/operations/backup-restore.md`). Answer for them as well.

Provider-held data is answered by whoever holds the provider account, not by this instance.

## See also

- [Retention API](../api/retention.md): per-category windows and the order of deletion
- [Data classification](../security/DATA_CLASSIFICATION.md): column-level classification (parts predate the retention lifetimes)
- [Threat model](../security/THREAT_MODEL.md)
- [Backup and restore](../operations/backup-restore.md)
