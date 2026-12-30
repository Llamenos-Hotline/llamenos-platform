# Llamenos Protocol: Cryptographic operations: reader sets and the report assignee re-wrap

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 2.4.1 Assignee Re-wrap (format-1 reports only)

**A conversation thread is never re-wrapped to a new reader.** Who reads a conversation is
decided by its **thread key** (§2.7, "Thread keys"). Each message is the
`message` tier of its own document, sealed to the thread key's current
generation. Each generation's secret is itself sealed to a fixed rule
(`threadReadersFor`): the channel's responders group and `admins` while the
conversation waits, and the assignee's own user group and `admins` once it is
claimed or transferred. A channel with no claim permission (Telegram) has no
responders group, so its waiting conversations are sealed to `admins` alone, and
only a member of `admins` may be assigned one: by a claim, by auto-assignment or
by a transfer. A claim or transfer does not touch earlier messages.
The next client to touch the thread mints a new generation, sealed to the new
rule's groups at their current epochs, and later messages are sealed to that
generation. The server refuses any other reader set. So what a new assignee
reads of a thread's history is fixed when it was written: messages sealed under
a waiting generation are readable by anyone holding an epoch of that channel's
responders group, which a member holding the channel's claim permission is
granted. A generation sealed to a previous assignee's user group stays readable
only by that user and `admins`. No client and no server re-wraps a thread key to
someone else.

What the re-wrap pass does to a thread (#3716; `POST /keys/header-work` and
`POST /keys/headers/rewrap`, in the REST hubs reference) is keep each existing
reader group reading after that group rotates.
It never adds a different one:

- Every header the pass writes wraps the tier's own key: the blob carries a
  commitment to its DEK, each work item carries that commitment, and the crate
  refuses to re-wrap or add from a header that opens to any other key
  (`header_key_mismatch`, #3674, wire spec §2.2). A stale header that fails
  this is repaired through another header of a thread tier (`via`, below).
- A device re-wraps a stale group header, on a message or on a non-current
  generation's secret, to the **same group's** current epoch. It opens the
  tier through that header (`rewrap`), or (#3716 ruling 2, #4035) through
  another header of a thread tier (`via`) when no current member of the
  group holds its epoch. The target must then be `admin`, or a group the
  signed reader set of the generation whose secret this is names. The
  device's crate checks the record, checks that the served headers sit inside
  the set, and checks that the secret it opens commits to that record. Any
  hub member can sign a record over a generation's public key; only the
  key's holders can make the secret commit to one. A signed generation's
  secret is the key and that commitment (64 bytes; generation 1's is the
  32-byte key alone, wire spec §2.7), and every open checks it: adoption
  refuses a record its secret does not commit to (`decryption_failed`), as
  every proof does.
- A device adds the `admin` group's header to a thread tier that lacks it
  (`addReader`). Every thread's reader rule names `admin`. On a signed
  generation's secret it also adds a group the signed reader set names, such
  as a responders group memberless at the mint (ruling 4), proven the same
  way.
- A thread's current generation is never changed in place. The next one is
  minted instead.
- A message is never moved from one generation to another (#3716 ruling 3:
  it needs a signed or chain-derived pending window, #4035). A message
  sealed straight to groups, and the unsigned generation 1, have no signed
  statement of their thread's readers, so on them only `admin` is reached
  through another header.
- A signed generation loses a stale header only when nobody can move it (its
  group's current epoch is memberless), while a header that a current reader
  opens stays, and only once the crate confirms the generation still adopts
  without it (`generationReaders`). A generation's adoption judges its signed
  reader set, not the served headers, so the deletion leaves it adoptable,
  and the ruling 4 add restores the header once the group has members again.
- Headers naming a lapsed group (the user group of someone who left, a
  revoked connector's) are reported in `/header-work`'s `lapsed`, apart from
  `waiting`: nobody can act on them.

The `/conversations/:id/assignee-envelopes` routes, the
`conversation:envelopes-added` event and the conversation re-wrapper were
removed with the format-1 conversation messages they repaired (#2961).

**Reports are still format 1** (`metadata.type = "report"`; §4.10). A report
message's content key is wrapped for the readers known when it was written —
the reporter's devices and the hub's `admin` reader set (§2.4.2) — and the
server discards it. Assigning a report (`POST /reports/:id/assign`) therefore
gives the assignee no envelope on anything already written, and the server
holds no secret that could add one. Until reports are ported to format 2 (and
their messages migrated, at which point this section and its routes are
deleted), the assignee is added by a client-mediated re-wrap: an admin client
whose device holds an envelope on the message opens the content key and seals
it to the assignee's devices. Plaintext and content keys never reach the server
on this path. The server only ever **appends** envelopes, so no existing reader
loses access, and the ciphertext is not touched. It is the one re-wrap of a
stored record to a new reader the protocol has.

The one header re-wrap format 2 has (#2961 A4, the `rewrap-stale-headers`
admin job) is a different operation. It moves a header that is below its
group's current epoch up to that epoch, keeping the DEK and the blob. It never
names a reader group the document was not already sealed to.

#### Exchange

```
Trigger (on the re-wrapping client):
  - a `conversation:assigned` event (POST /reports/:id/assign) or a
    `message:new` event (POST /reports/:id/messages) carrying `report: true`,
    from ANY member hub (§3.2) — never gated on the active hub; and
  - every relay (re)connect: sweep each member hub's active reports
    (GET /reports?status=active), so an assignment made while no admin client
    was online is closed by the first one to come online.

Loop, per report:
  1. gaps = GET /hubs/:hubId/reports/:id/assignee-envelopes
       → { assignedTo,
           recipients: [{ pubkey: x25519_hex, keySetAt: iso8601, confirmed: bool }],
           messages: [{ id, createdAt: iso8601, readerEnvelopes: RecipientEnvelope[],
                        missingRecipients: x25519_hex[] }] }
     At most 200 format-1 messages, oldest first. Messages with NO envelopes are
     never listed: nobody holds a key that could re-wrap them. Neither is a
     message whose every missing key is withheld by the gate in step 3.
     If gaps.messages is empty → done.

  2. Refuse an incoherent answer: assignedTo must be set, and every
     missingRecipients key must appear in recipients and be 64 hex chars.

  3. For each listed message:
       own = readerEnvelopes.find(e => e.pubkey is this device's key)
       if none → skip (this device is not a reader; another reader must do it)
       message_key = HPKE.Open(own, info = UTF-8("llamenos:message"), aad = empty)
       for each pk in missingRecipients that mayRewrapHistoryTo(recipients[pk], message.createdAt):
         (a key withheld by the gate is skipped and logged, never an error)
         sealed = HPKE.Seal(pk, message_key, info = UTF-8("llamenos:message"), aad = empty)
         entry  = { messageId: id,
                    envelope: { pubkey: pk, enc: hex(sealed[0..32]), ct: hex(sealed[32..]) } }
     The envelope is byte-for-byte the §2.4 stored-record format; a reader
     cannot tell a re-wrapped envelope from one sealed at write time.

  4. POST /hubs/:hubId/reports/:id/assignee-envelopes
       { envelopes: entry[] }        // 1..1000 per request
       → { added: number }
     All-or-nothing. 400 if any envelope names a key that is not a registered
     X25519 device key of the CURRENT assignee, or one for which
     mayRewrapHistoryTo is false (see Trust); 404 if the id is not a report of
     this hub or a message is not in it; 409 if the report has no assignee, a
     message has no readers, or a message is not format 1. An envelope for a
     recipient that already has one on that message is skipped — first write
     wins, because the server cannot tell a correct re-wrap from a wrong one.

  5. If no entry was produced, or added == 0 (another re-wrapper got there
     first), stop. Otherwise go to 1.
```

Both routes require `reports:read-all` and `reports:assign`: the re-wrapper
must already read every report, and adding a reader is the same authority as
choosing the assignee. Any id that is not a report of the caller's hub —
another hub's report, or a conversation thread — answers 404. A successful
POST writes a `reportAssigneeEnvelopesAdded` audit entry (ids and a count,
never key material). No event is published: the assignee reads the new
envelopes the next time their client fetches the report's messages.

Request/response schemas: `assigneeEnvelopeGapsResponseSchema`,
`addAssigneeEnvelopesBodySchema` and `addAssigneeEnvelopesResponseSchema` in
`packages/protocol/schemas/reports.ts`. Desktop implementation:
`src/client/lib/report-assignee-rewrap.ts` + `platform.ts` `rewrapMessageKey`.

#### Availability (known dependency, not a defect)

If no admin client is online, the gap stays open until one is: the assignee
sees the report's existing messages as `[Encrypted]` until then. This is
inherent to a zero-knowledge re-wrap: the only parties able to produce the
envelope are clients that can already read the message. Messages written
*after* the assignment are sealed by their writer to the author and the hub's
admins; the assignee gains them by the same re-wrap, which the report's
`message:new` event triggers. iOS and Android have no report re-wrapper, so a hub whose admins use
only those platforms gets no re-wrap until a desktop admin client runs; the
desktop is the one platform that implements it today.

#### Trust

The keys sealed to come from the server's device registry (`devices.x25519_pubkey`
of the assignee). That is the same registry every format-1 write path trusts to
name a user's readers. A malicious server could list a key of its own as the
assignee's device and receive content keys for the messages this exchange
covers. The client refuses answers that are internally inconsistent (step 2),
but it does not verify a format-1 device key against the assignee's user
sigchain; format-2 grants are the path that does (§2.7). **Until reports are
ported to format 2 this is an accepted risk** (docs/security/THREAT_MODEL.md,
"Recipient Keys Are Server-Listed").

What the exchange does enforce is a narrower rule, aimed at a stolen session
rather than the server. A record is never re-wrapped to a key that was set
after it was written unless that key is confirmed:

```
mayRewrapHistoryTo(recipient, recordCreatedAt) =
    recipient.confirmed  OR  recipient.keySetAt <= recordCreatedAt
```

- `keySetAt` is `devices.x25519_set_at`: when the X25519 value last changed
  (set on insert; moved by a registration that changes the value; untouched by
  a re-registration of the same key). `registered_at` is not used — it does not
  move when a session overwrites an existing device's key.
- `confirmed` is true when a device verification (SAS) of that device exists
  from the key's owner or from an admin of the report's hub, recorded at or
  after `keySetAt`, against the device's current signing key.
- A key that predates the record (the ordinary assignment path) is unaffected.

The client applies the rule before sealing; the server repeats it when
envelopes are POSTed. The client is the primary gate — the server's refusal is
defence in depth. Every input is server-asserted, so a server that backdates
`keySetAt` or inserts a verification defeats it; it raises the bar for a holder
of a stolen session, not for a malicious server (`mayRewrapHistoryTo`,
`packages/shared/history-rewrap-gate.ts`).

### 2.4.2 Reader Sets

Every envelope set in §2.3–§2.5 seals one content key to a list of readers.
Which keys belong on that list is defined once, here, as a function of a hub
and a **purpose**:

```
readersFor(hub, purpose) =
    { d.x25519_pubkey : d a registered device of u,
                        u an active member of hub with no erasure in flight
                          and an unrevoked signing key,
                        u's roles IN hub (users.hub_roles for hub, never the
                          global users.roles) together declare every permission
                          in READER_PURPOSE_PERMISSIONS[purpose] }
    = {}  when hub's chain has not adopted the catalogue version that
          introduced purpose
```

| Purpose        | Since catalogue | Permissions held in the hub                | Operator decision |
|----------------|-----------------|--------------------------------------------|-------------------|
| `admin`        | 1 | `settings:manage` + `notes:read-all` (the admin minimum) | D1 |
| `members`      | 3 | none: every member of the hub              | #2961 |
| `call-history` | 1 | `calls:read-history`                       | D2 |
| `shift-overrides` | 1 | `shifts:manage-overrides`              | #2778 |
| `shift-availability` | 2 | `shifts:read-availability`          | #2821 |

**Subject readers.** Some records are additionally sealed to the one member
they are *about*. A subject reader purpose maps to permissions in
`SUBJECT_READER_PURPOSE_PERMISSIONS` (`packages/shared/permissions.ts`), and its
reader set is the subject's own registered X25519 device keys, present only
when the subject holds those permissions through their roles in the record's
hub (same candidate filter as above). It is never a set of all holders, so it
is not a value of `GET /api/hubs/:hubId/readers?purpose=`. It only ever ADDS to a hub-wide set; it does not
replace one.

| Subject purpose    | Subject                          | Permissions held in the hub | Operator decision |
|--------------------|----------------------------------|-----------------------------|-------------------|
| `call-history-own` | the volunteer who answered a call | `calls:read-own-history`   | D3 (#1342) |

Rules:

- **Permissions, never roles.** A hub's role catalogue is user-definable, so
  membership is decided by the permissions a member's roles grant, resolved
  against the live role definitions (`READER_PURPOSE_PERMISSIONS` in
  `packages/shared/permissions.ts`, evaluated by `holdsInHub` in
  `apps/worker/lib/hub-admin.ts`). No role id or name appears in the rule.
- **A purpose has readers only where the hub's chain has adopted it, and only
  through a signed declaration** (#3949). Below the catalogue version that
  introduced a purpose, the set is empty and no purpose group exists: the crate
  refuses one (`chain_purpose_after_catalog`), and `maintain-groups` does not
  ask for it. At or above it, a member counts by the permission ids their signed
  bundles declare (`declaredInHub`). A version-1 `shifts:*` still passes the
  guard for `shifts:read-availability` without declaring it (permissions.md
  §7.8), so its holder can list availability blocks but is no reader of their
  reasons until the bundle is signed again. The server's set and the crate's
  group membership therefore name the same members.
- **The `admin` set is the admin invariant.** Its holders are exactly the
  admins the hub last-admin invariant (§4.15) refuses to let reach zero, so a
  hub that keeps an admin keeps an admin reader as soon as that admin registers
  a device.
- **Super-admins are not readers** (D1: "Global super-admins are NOT readers of
  any hub's notes, records, messages or PII by default. A super-admin reads a hub
  only by being given a role in that hub, like anyone else."). The global
  `users.roles` is never consulted, so a super-admin's `*` reaches no hub.
- **The instance-wide `ADMIN_DECRYPTION_PUBKEY` is in no reader set** (D1: "the
  global `ADMIN_DECRYPTION_PUBKEY` ... [is] removed. A platform-wide decryption
  key contradicts zero knowledge."). Desktop, iOS and Android
  now all seal to the reader set; the write guard (§4.7) still *accepts* an
  envelope addressed to it, as a separately named transitional recipient, only
  until that guard is removed. It is never returned by `readersFor`.
- **The escrow key is not a format-1 reader.** A hub's escrow (recovery) key
  is named only by its chain: an `escrow_set` link, and an `rkind` 3 grant of
  every format-2 group epoch to that key (§2.7, #2961 Model 7). The
  `hubs.escrow_pubkey` column and the `/api/hubs/:hubId/escrow-key` routes are
  gone, so a format-1 reader set never contains it.
- **Only X25519 keys.** Every entry is a device encryption key, never an Ed25519 `users.pubkey` (#1021, #1283).
- **Zero readers is an invariant violation, never a fallback** (A8: "a write
  with zero readers must never be possible ... refuse, alert the operator, and
  log loudly. Do NOT add a quarantine or 'store unreadable' fallback."). A
  writer that finds an empty `admin` set refuses the write. An empty set for a
  second purpose adds no reader: the record is sealed to the `admin` set.
- **A format-1 record's readers are fixed at write time.** A reader added later
  (a new admin, a new device) does not gain earlier records. The one exception
  is a format-1 report's assignee, whom an admin client adds to the report's
  existing messages (§2.4.1).
- **A format-2 record's readers are its groups, so a later member reads the
  group's history, on purpose.** Its headers name groups and epochs, not
  devices, and no header is ever re-wrapped to a group the record was not
  already sealed to. A member or device added later is granted every epoch of its groups that the granting device
  holds (`pendingGrants`, §2.7): a new volunteer needs the tags, teams and
  waiting conversations their role reads, and a user's new device needs what
  their other device reads. Who that is depends on two decisions a server
  cannot make: an admin approves every new member (#3247), and a user's own
  device adds each of their devices to their user chain. Leaving is the
  opposite: the next epoch is not granted to whoever left.

Clients obtain a hub's set from `GET /api/hubs/:hubId/readers?purpose=<purpose>`
(§4.15), for the record's own hub — never the active hub, if they differ — and
seal the author's own device in addition. The purpose is a closed enum: a
client never names a permission.

What a client does with the answer is decided once, in `packages/crypto`
(`readers::resolve_admin_readers`, exported to iOS and Android as
`mobileResolveAdminReaders`; desktop applies the same rule in `hubAdminReaders`):
each entry is trimmed and lowercased, an entry that is not 64 lowercase hex
characters is dropped and never repaired, duplicates are removed (first wins,
server order kept), and an empty result is the error `NoAdminReader` — the write
is refused and the user's input kept, never sealed to the author alone and never
to a substitute key (the author's own key and `ADMIN_DECRYPTION_PUBKEY`
included). The mobile clients no longer read `adminDecryptionPubkey` from
`/api/auth/me` for any hub content: notes, note replies, reports, conversation
replies, case summaries and comments, events, contacts and entity file fields are
sealed to the full `admin` set of the hub they are written in.

Clients take this list as the server serves it. A malicious server could list a
key of its own; verifying each device key against its owner's sigchain (§2.11)
before sealing is the M2 gate, and until then this is the accepted risk recorded
in docs/security/THREAT_MODEL.md ("Recipient Keys Are Server-Listed") — the same
trust every server-resolved recipient list carries.

