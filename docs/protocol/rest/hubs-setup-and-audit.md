# Llamenos Protocol: REST API: hubs, setup wizard and audit log

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 4.15 Hubs

```
GET /api/hubs
Auth: Required (filtered by membership; super admin sees all)
Response: { "hubs": Hub[] }

POST /api/hubs
Permission: system:manage-hubs OR system:create-hub
Body: { "id": hubId, "genesis": HubChainLink, "name": string, "slug"?: string, "description"?: string,
        "phoneNumber"?: string, "phoneNumbers"?: string[], "timezone"?: string }
Response: { "hub": Hub } (201)
// The creating client mints `id` (a lowercase UUID) and its device signs the new hub's genesis through
// the crate, naming that id and the founder bundles of GET /api/hubs/founding (#2963, wire spec §5.6).
// The founder's membership is the genesis; no hub is created without one.

GET /api/hubs/founding
Permission: system:manage-hubs OR system:create-hub OR settings:manage-setup
Response: { "bundles": [{ "bundle": string, "permissions": string[] }], "catalogVersion": int }
// What a founder signs into a genesis, and the concrete permissions each founder bundle's policy commits.

GET /api/hubs/:hubId
Permission: hubs:read (in the hub)
Response: { "hub": Hub }

GET /api/hubs/:hubId/permissions/me
Auth: Required (membership checked; 404 unknown hub, 403 no role in it)
Response: { "hubId": string, "permissions": string[] }
// The caller's own permissions IN this hub: exactly the set `hubContext` authorises the request with
// (that hub's role assignment, plus a super-admin's globals). `/auth/me` returns only the account-wide
// union, which describes no single hub, and `/settings/users/:id/effective-permissions` needs a GLOBAL
// `users:read` that a member whose roles are all hub-scoped does not hold. Clients gate what they RENDER
// for the hub being browsed on this; it is browsing context only and never gates call, relay or
// notification handling, which span every member hub (#1101).

PATCH /api/hubs/:hubId
Permission: system:manage-hubs
Body: { "name"?, "slug"?, "description"?, "phoneNumber"?, "phoneNumbers"?: string[], "timezone"?,
        "status"?: "active" | "archived" }
Response: { "hub": Hub }

DELETE /api/hubs/:hubId
Permission: system:manage-hubs
Response: { "ok": true }
// Permanent: destroys the hub and all its data. A call recording that cannot be deleted refuses the
// whole deletion and leaves the hub intact.

GET /api/hubs/:hubId/chain?from=1&limit=200
Auth: Required (hub member)
Response: { "hubId": string, "links": HubChainLink[], "head": { "seq", "hash" } | null, "hasMore": bool }
// The hub's authority chain forward from `from`, in seq order (wire spec §5.1). Fetch again from the
// last seq + 1 while `hasMore`.

POST /api/hubs/:hubId/chain
Auth: Required (hub member) -- authority is the chain's, decided by the crate, never a server role check
Body: { "link": HubChainLink }
Response: { "head": { "seq", "hash" } } (201)
Error: 400 { "error", "code" } -- the crate refused the link (its closed rejection code)
       409 { "code": "chain_head_moved", "head" } -- re-read, re-evaluate authority, re-sign, retry
       409 { "code": "chain_last_admin" } -- after the link no member could manage roles
// Membership is written ONLY here (#3133): a signed role_grant adds a member, a signed role_revoke
// removes one, and the server writes users.hub_roles from the crate-verified state, never from a request
// field. There is no unsigned member write: POST/DELETE /api/hubs/:hubId/members are gone, and a hub-
// scoped POST /users with roleIds or PATCH /users/:pubkey with roles is refused (400 role_write_unsigned).
// For every user a link stops listing, in the append's transaction, the server deletes their group grants in
// this hub, releases the conversations assigned to them here, and queues the strip of their envelope copies;
// after commit it drops their relay subscription for the hub and, if they now hold no hub role anywhere,
// revokes their SIP identity on our PBX. A group they could read is then "rotation pending" until an admin
// device signs its next group_epoch (wire spec §2.7).

GET /api/hubs/:hubId/bundles
Auth: Required (hub member)
Response: { "bundles": [{ "bundle": string, "permissions": string[] }] }
// The bundles a role link in this hub may name, with the permissions its policy link must declare.

GET /api/hubs/:hubId/erased-members
Permission: hubs:manage-members
Response: { "members": string[] }
// Members the chain still lists whose account has been erased or deactivated. Neither erasure nor
// deactivation signs a link, so until a role_revoke lands no group they read is rotation pending and every
// epoch they hold stays current: a deactivated member would keep a usable key. An admin device's
// `revoke-erased-members` job revokes every bundle they hold, then `maintain-groups` rotates every group they
// could hold. Meanwhile the server stores no grant owned by an erased or deactivated account. For an erased
// account it also releases the conversations they had claimed and refuses to assign one to them
// (409 assignee_erased). That job runs on desktop, Android and iOS. A deactivated member who is reactivated is
// not a member again until an admin grants them a role: the revoke stands. (The path predates deactivation
// joining this queue.)
// Who left is this server's word, so a lying server could have an admin device revoke a real member.
// Two records make that noticeable. When the chain append that removes a member lands and their account is
// erased, the `userRemoved` audit entry carries `trigger: "[erased]"` (the audit log's account-erasure
// marker) with `signerUser` and `signerDevice`; for a deactivated account it carries
// `trigger: "[deactivated]"` with the same two. An admin's own removal of a member whose account is neither
// carries none of them. And the admin device that signed the revoke shows "signed out N member(s) because the
// server reported them erased or deactivated" in its group-keys banner, which a server cannot suppress the way
// it can skip its own audit entry.

GET /api/hubs/:hubId/pending-members
Permission: hubs:manage-members
Response: { "members": [{ "pubkey", "bundles": string[], "invitedBy": string | null, "createdAt",
                          "invites": SignedHubInvite[] }] }
// Users who redeemed an invite and wait for an admin to approve them; the approving device then signs
// their role_grants. No admin client signs one in on its own (#3247). `invites` holds
// one inviter-signed record per invite they redeemed (#3142); an admin device signs only the bundles of
// records it verified in the crate. `bundles` is the server's own union and is advisory.

DELETE /api/hubs/:hubId/pending-members/:pubkey
Permission: hubs:manage-members
Response: { "ok": true } (404 if not pending)
// Voids the invite; the user was never a member, so nothing else changes.

GET /api/hubs/pending
Auth: Required
Response: { "pending": [{ "hubId", "hubName", "bundles": string[], "anchor", "createdAt" }] }
// The hubs the caller redeemed an invite into and waits in. `anchor` is the server's copy, untrusted:
// the invite link's copy is the one a client verifies the chain against.

GET /api/hubs/pending/:hubId/chain?from=1&limit=200
Auth: Required (pending member of the hub; 404 otherwise)
Response: as GET /api/hubs/:hubId/chain
// Admin invariant: a hub always has at least one admin. ONE definition of "an admin of hub H"
// (apps/worker/lib/hub-admin.ts `administersHub`) serves both this invariant and the POST /notes
// envelope guard (below): an active, un-erased user, with no erasure request in flight and no revoked
// signing key, who HOLDS IN H (users.hub_roles) roles granting both settings:manage and notes:read-all.
// Super-admins are zero-knowledge and are NEVER readers of any hub's data (operator decision D1): the
// global role-super-admin confers no admin authority here, is not counted, and is not a recipient. A
// super-admin counts only for a hub in which it also holds an admin role in hub_roles, like any member.
// A hub whose only "admin" is a super-admin therefore has no admin, and its real hub admin cannot leave.
// The admin readers of a hub are its admins' devices (§2.4.2).
// POST /hubs creates the hub and its creator's admin assignment atomically, and every change that would
// leave a hub with none of those -- PATCH/DELETE /api/users/:pubkey (deactivate, delete), editing or
// deleting the role that confers admin, and account erasure -- is refused with 409 and leaves nothing
// changed. On the chain, a role link that would leave no member able to manage roles is refused with 409
// chain_last_admin (above). Erasure of a hub's only
// admin is deferred, not denied: it succeeds once another admin exists.
// Envelope guard, same set: POST /notes (and note edit, note replies, reports and report messages)
// require at least one envelope addressed to a member of the RECORD'S hub's admin reader set
// (readersFor(hub, admin), §2.4.2: its admins' device keys), or, TRANSITIONALLY, to
// ADMIN_DECRYPTION_PUBKEY, which every shipped client still seals to and which is in no reader set
// (422 otherwise). A record with no hub has no reader set, so only the transitional key is accepted.
// If none exists, the write is REFUSED with 503 and an operator-visible error is logged; it is not stored.
// What this still does NOT guarantee (tracked in #2190): that a hub admin can open a given note.
// Clients seal only to ADMIN_DECRYPTION_PUBKEY until they seal to GET /api/hubs/:hubId/readers, so a hub
// admin reads a note only if its sealer addressed one of their devices. Deleting ADMIN_DECRYPTION_PUBKEY
// from the guard and from every server seal follows the client change.
// The check is race-free: guards take advisory locks (the role catalog shared, then each affected hub)
// BEFORE reading role definitions and counting, and a role-definition edit takes the catalog lock exclusively.

// Group keys (format 2, §2.7; wire spec §2.7-§2.8). The routes are under /api/hubs/:hubId/keys and admit
// hub members. The hub key and its /api/hubs/:hubId/key routes are retired. The routes that read the chain
// (epochs, grant upload, stale headers, re-wrap) answer 409 { "code": "hub_shredded" } for a shredded hub
// and 409 { "code": "no_hub_chain" } for one with no authority chain. Byte strings are lowercase hex;
// sizes are in bytes.

GET /api/hubs/:hubId/keys/epochs
Auth: Required (hub member)
Response: { "head": { "seq": int, "hash": hex (32) },
            "groups": [{ "group": hex (16), "kind": "purpose" | "user" | "connector", "subject": string,
                         "epoch": int, "format": int, "members": string[] }] }
// Every group's current epoch, per the chain.

GET /api/hubs/:hubId/keys/grants
Auth: Required (hub member)
Response: { "grants": GroupGrant[] }  // those owned by the caller, every device of theirs

GET /api/hubs/:hubId/keys/grants/index
Auth: Required (hub member)
Response: { "existing": [{ "group": hex (16), "epoch": int, "rkeyId": hex (32) }] }
// Every grant of the hub, with no key material: what the pending-grant job diffs against.

POST /api/hubs/:hubId/keys/grants
Auth: Required (hub member) -- authority over a grant is the chain's, checked by the crate
Body: { "grants": GroupGrant[] }  // 1..500
Response: { "stored": int } (201)  // how many were new; storing one again changes nothing
Error: 400 { "error", "code" } -- the crate's closed rejection code, or grant_wrong_hub; nothing is stored
       403 a grant's granterUser is not the caller
// The server runs grant checks 1-3 and clients run all four. A grant owned by an erased account is
// checked and not stored. Storing any publishes the `grants` doorbell (§2.7).

GroupGrant = {
  "hub": string, "group": hex (16), "epoch": int, "format": 2,
  "rkind": 1..3,                     // 3: the hub's escrow key
  "rkeyId": hex (32),
  "ownerUser": hex (32) | "",        // "" for an escrow grant
  "pukGeneration": int,
  "enc": hex (1120), "ct": hex (48),
  "granterUser": hex (32), "granterDevice": hex (32),
  "granterHead": { "seq": int, "hash": hex (32) },
  "granterUserHead": { "seq": int, "hash": hex (32) },  // the granter's user-chain head at signing
  "sig": hex (64)
}

GET /api/hubs/:hubId/keys/stale-headers
Permission: hubs:manage-members
Response: { "stale": [{ "doc": DocRef, "header": SealedHeader, "commit": hex (32) }] }  // at most 200
// Group headers below their group's current epoch: the re-wrap job's queue.
// DocRef = { "hub", "typeRef", "doc": string, "schemaVersion": int }; SealedHeader is in §4.9.
// `commit`: the blob's commitment to its DEK, which the re-wrap checks the header against (#3674).

POST /api/hubs/:hubId/keys/header-work
Permission: hubs:manage-members | conversations:read-assigned | conversations:read-all
Body: { "cursor"?: string }  // absent: the start of the pass; otherwise the previous page's `cursor`
Response: { "items": HeaderWorkItem[], "cursor": string | null, "deleted": int, "waiting": int, "lapsed": int }  // HeaderWorkResponse
Error: 400 { "code": "invalid_cursor" } -- a cursor this pass did not issue
       429 { "code": "rate_limited" } + Retry-After -- more pages this minute than a device user may ask for
// One page of the re-wrap pass (#3716) over every header source: the generic table, each thread's
// generations and its messages. A page is at most 100 documents or threads and at most 500 messages; a
// long thread resumes at its next message. The cursor, not the work done, advances the pass. Every item
// carries `commit`, the commitment of its tier's blob: the device's crate re-wraps or adds a header only
// from one that opens to that key (`header_key_mismatch` otherwise, #3674). Items are
// filtered to what the caller can do: `rewrap` (the caller holds the header's epoch), `add` (the
// `admin` header a thread tier lacks; with `replaces`, in place of a provisional one) and `mint` (the
// next generation of a thread whose current one needs work). A caller without hubs:manage-members is
// served only the `admin` add, and the pass deletes nothing for it. Ruling 1: a stale header no current
// member of its group holds is deleted while the tier keeps a header a current reader opens (not
// provisional, and its epoch held by a current member of its group); a generic document's `admin` header
// is never deleted, and a signed thread generation loses a header only when its group's current epoch is
// memberless and the crate confirms the generation still adopts without it (#4035). `waiting` counts the stale
// headers the page leaves standing that this caller is not served (held only by members without
// hubs:manage-members, waiting on a rotation or on a mint the caller cannot make, or kept by ruling 1), and
// any signed reader a generation lacks that this caller cannot add; `lapsed` counts, apart, every header
// naming a lapsed group (the user group of someone who left, a revoked connector's group), which nobody can
// act on. Both are always 0 for any other caller. A message sealed to a generation a removed member held is
// not counted: the server cannot tell it from the rest (#4035). On a non-current signed generation an item
// may carry `generation` ({record, sealed}): a `rewrap` with `via` (#3716 ruling 2: a stale header no current
// member of its group holds, opened through another header the caller holds) or an `add` of a group its
// signed reader set names (ruling 4). The device's crate proves the target from that generation alone (its
// signed set, and its secret's commitment to the record); the server serves and accepts only targets in the
// set its crate verified (`generationReaders`). No message is moved to a later thread generation (#3716
// ruling 3).

POST /api/hubs/:hubId/keys/headers/rewrap
Permission: hubs:manage-members, except adding the `admin` header to thread content
Body: { "source"?: "document" | "message" | "generation", "doc": DocRef, "from": { "tier": int, "hk": int, "rid": hex (16), "epoch": int } | null, "via"?: { "tier": int, "hk": int, "rid": hex (16), "epoch": int }, "to": SealedHeader }
Response: { "replaced": bool }  // false: no header matched `from` (already moved)
Error: 400 { "code": "invalid_rewrap" } -- `doc` names another hub; `to` changes tier, hk or rid, or does
           not move to a later epoch (the same epoch only to replace a provisional admin header); `to` is
           a thread-key header (a message moved to a later generation waits for #4035)
       400 { "code": "stale_epoch" } -- `to` is not at its group's current epoch
       400 { "code": "epoch_memberless" } -- the group's current epoch was made while it had no members
       400 { "code": "rotation_pending" } -- the group awaits a rotation after a removal
       400 { "code": "reader_not_declared" } -- an add (`from` null) of any group but `admin` (or, by a role
           manager, a group the generation's crate-verified signed reader set names), or to a tier that
           already has a header for it or is not thread content sealed to groups; a re-wrap through `via`
           to a group neither `admin` nor in that set
       400 { "code": "thread_generation_current" } -- a thread's current generation is minted past, never changed
       403 { "code": "rewrap_not_a_reader" } -- the caller does not hold the epoch of the header it replaces
           (or, for an add, of any header of the tier), as the chain derives membership; a platform
           wildcard `*` is not a membership
       409 { "code": "no_hub_chain" | "hub_shredded" }
// Compare-and-set on `from`, judged under the hub's key-write lock. The server cannot open either
// header, so it cannot check that `to` wraps the same DEK as the header it replaces: the re-wrapping
// device's crate does, against the blob's commitment, and every reader checks it again on open
// (`header_key_mismatch`, #3674). A wrap of another key forges nothing (the blob's AEAD binds the DEK)
// but leaves the tier unreadable to that group, so only a reader of the tier may write its header. An `admin` header added by a caller without
// hubs:manage-members is provisional: a role manager who reads the tier through another header is
// served an add that replaces it. Each write is audited as `sealedHeaderRewrapped` (actor, document,
// tier, group, both epochs).

GET /api/hubs/:hubId/readers?purpose=admin|call-history|shift-overrides|members|shift-availability
Auth: Required (hub member)
Response: { "hubId": string, "purpose": "admin" | "call-history" | "shift-overrides" | "members" | "shift-availability", "recipients": hex64[] }  // HubReadersResponse
// The hub's reader set for the purpose (§2.4.2): X25519 device keys of every member holding the
// purpose's permissions in this hub's own role assignments (`members` needs none), counting only
// ids their signed bundles declare. Empty for a purpose the hub's chain has not adopted (§2.4.2). Never an Ed25519
// identity key, never ADMIN_DECRYPTION_PUBKEY, never a super-admin's device unless it holds the
// permissions through a role in this hub. `purpose` outside the enum is 400. The hub's escrow key is
// not in it: escrow is an rkind 3 grant of every format-2 group epoch to the chain's `escrow_set` key
// (§2.7), and there is no escrow-key route.
```

### 4.16 Setup Wizard

```
GET /api/setup/state
Permission: settings:manage-setup
Response: { "setupCompleted": boolean, "draft"?: SetupDraft, "completedSteps": SetupStepId[], "nextStep": SetupStepId }
// Progress is PER ADMIN (#3522): this returns the calling admin's own saved answers and where they are, never
// another admin's. SetupStepId is "identity" | "channels" | "providers" | "settings". `completedSteps` and
// `nextStep` are DERIVED on every read from the admin's answers and from the settings the deployment holds:
// identity once the answers name the hotline (and any hub URL is HTTPS), channels once at least one is chosen,
// providers once every provider the chosen channels need is configured (by anyone, in or out of the wizard).
// `settings` is never complete; `nextStep` never goes past it, because launching is the admin's own act.
// No step is stored, so none can go stale. Once setup is complete and has founded a hub, every step is
// reported done and there is no `draft`.

PUT /api/setup/state
Permission: settings:manage-setup
Body: { "draft": SetupDraft }
Response: same as GET
// Replaces the calling admin's own answers (`setup_progress`, one row per user); no other admin's row is
// touched. SetupDraft = { hotlineName, organization, hubUrl, language, selectedChannels, voiceSettings,
// messagingSettings, reportCategories } — answers only, never a step and never provider credentials.
// 409 once setup is complete and has founded a hub. Audited (setupStateUpdated).

POST /api/setup/complete
Permission: settings:manage-setup
Body: { "timezone"?: string, "hotlineName"?: string, "settings"?: QuickSettings, "channels"?: ChannelType[], "hub"?: { "id": hubId, "genesis": HubChainLink } }
Response: the same shape as GET /api/setup/state, with every step done
// Also creates a default hub if none exists. That hub is founded like any other (#2963): `hub` carries
// the client-minted id and the setup admin's signed genesis, and completing setup without it when a hub
// must be created is refused with 400 chain_genesis. Founding it also needs the setup admin's device
// registered with its encryption key (POST /api/devices/register): otherwise 409.
// `hotlineName` is what the admin named the hotline (#2195): it names the default hub (so it is what that
// hub's callers hear in the greeting) and the instance on the sign-in screen (`GET /api/config`). Absent,
// the deployment's HOTLINE_NAME is the default. A hub's callers always hear that hub's own name.
// `settings` are the wizard's quick settings, put in force by completing: { queueTimeoutSeconds 30-300 and
// voicemailMaxSeconds 30-300 (the founded hub's), inactivityTimeout 5-1440 and maxConcurrentPerUser 1-20
// (instance-wide messaging), autoResponse (every channel already configured), reportCategories }.
// The founded hub is the one setup created, recorded on the deployment (`system_settings.founding_hub_id`) as it is founded. A
// completion that founded it and then failed is retried against that hub whatever `hub.id` the retry
// carries (a client that reloaded mints a fresh one), so the call settings are applied, not dropped. When
// the hubs predate setup (it founded none), the call settings belong to no hub and are left to each hub.
// A value outside its range is refused with 400, never clamped. `channels` are the channels the admin
// chose: choosing `reports` turns the reports channel on for the deployment (absent, it is left as it is).
// Once setup is complete, a body carrying `hotlineName`, `settings` or `channels` is refused with 409
// (those change where they live); a bare re-completion stays a harmless 200. Completing clears every
// admin's saved answers.

POST /api/setup/test/signal
Permission: settings:manage-messaging
Body: { "bridgeUrl": string, "bridgeApiKey"?: string }
Response: { "ok": true }, or 400 { "ok": false, "error": "..." }

POST /api/setup/test/whatsapp
Permission: settings:manage-messaging
Body: { "phoneNumberId": string, "accessToken": string }
Response: { "ok": true }, or 400 { "ok": false, "error": "..." }

POST /api/setup/signal/register
Permission: settings:manage-messaging
Body: { "bridgeUrl": string, "bridgeApiKey": string, "phoneNumber": string, "useVoice"?: bool, "captcha"?: string }
Response: SignalRegistrationState

POST /api/setup/signal/verify
Permission: settings:manage-messaging
Body: { "bridgeUrl": string, "bridgeApiKey": string, "phoneNumber": string, "verificationCode": string }
Response: SignalRegistrationState

POST /api/setup/signal/unregister
Permission: settings:manage-messaging
Body: { "bridgeUrl": string, "bridgeApiKey": string, "registeredNumber": string }
Response: { "ok": bool, "error"?: string }

GET /api/setup/signal/account
Permission: settings:manage-messaging
Response: { "registered": bool, "number": string, "uuid"?: string, "devices"?: [{ "id": int, "name"?: string }], "error"?: string }

// SignalRegistrationState = { "step": "idle" | "pending_verification" | "verified" | "failed",
//   "number"?, "error"?, "bridgeUrl"?, "startedAt"?: string }
```

### 4.17 Audit Log

There are two kinds of chain: one per hub, and the platform chain (`hub_id IS NULL`) for deployment-level actions. Each has its own route and permission. A missing hub id never means "every hub's log" (#2395).

```
GET /api/hubs/:hubId/audit?page=1&limit=50&actorPubkey=&eventType=&dateFrom=&dateTo=&search=
Permission: audit:read (in the hub)
Response: {
  "entries": AuditLogEntry[],
  "total": number,
  "page": number,
  "limit": number
}

GET /api/hubs/:hubId/audit/verify?limit=500&offset=0
Permission: audit:read (in the hub)
Response: ChainVerificationResult

GET /api/admin/audit?page=1&limit=50&actorPubkey=&eventType=&dateFrom=&dateTo=&search=
GET /api/admin/audit/verify?limit=500&offset=0
Permission: system:view-audit
The platform chain only. It holds no hub's entries.
```

