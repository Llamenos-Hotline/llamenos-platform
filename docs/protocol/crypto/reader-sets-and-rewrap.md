# Llamenos Protocol: Cryptographic operations: reader sets (and the retired assignee re-wrap)

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 2.4.1 Assignee Re-wrap (retired)

This section number is kept so citations still resolve. The client-mediated
assignee re-wrap it described is gone (#2961): the
`/hubs/:hubId/conversations/:id/assignee-envelopes` routes, the
`conversation:envelopes-added` event, the desktop re-wrapper and the
`mayRewrapHistoryTo` gate were removed with the format-1 message envelopes they
repaired. Nothing appends a reader to a stored message any more.

Who reads a conversation is now decided by its **thread key** (§2.7, "Thread
keys"). Each message is the `message` tier of its own document, sealed to the
thread key's current generation. Each generation's secret is itself sealed to a
fixed rule (`threadReadersFor`): the channel's responders group and `admins`
while the conversation waits, and the assignee's own user group and `admins`
once it is claimed or transferred. A claim or transfer does not touch earlier
messages. The next client to touch the thread mints a new generation, sealed to
the new rule's groups at their current epochs, and later messages are sealed to
that generation. The server refuses any other reader set.

So what a new assignee reads of the history is fixed when it was written, as
for every other record (§2.4.2, "Readers are fixed at write time"). Messages
sealed under a waiting generation are readable by anyone holding an epoch of
that channel's responders group, which a member holding the channel's claim
permission is granted. A generation sealed to a previous assignee's user group
stays readable only by that user and `admins`. No client and no server re-wraps
a thread key to someone else.

The one header re-wrap format 2 has (#2961 A4, the `rewrap-stale-headers`
admin job) is narrower. It moves a header that is below its group's current
epoch up to that epoch, keeping the DEK and the blob. It never names a reader
group the document was not already sealed to.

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
                          global users.roles) together grant every permission
                          in READER_PURPOSE_PERMISSIONS[purpose] }
```

| Purpose        | Permissions held in the hub                | Operator decision |
|----------------|--------------------------------------------|-------------------|
| `admin`        | `settings:manage` + `notes:read-all` (the admin minimum) | D1 |
| `call-history` | `calls:read-history`                       | D2 |
| `shift-overrides` | `shifts:manage-overrides`              | #2778 |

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
  writer that finds an empty set refuses the write.
- **Readers are fixed at write time.** A reader added later (a new admin, a new
  device) does not gain earlier records. No format-1 record is ever re-wrapped
  (§2.4.1 records the retired assignee re-wrap).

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

