# Llamenos Protocol: Cryptographic operations: group keys and WebSocket encryption

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 2.7 Group Keys (format 2)

The per-hub symmetric hub key, its wraps, the `/api/hubs/:hubId/key` routes and its rotation `proof`/`check` are retired (#2961). The section number is kept so citations still resolve. The byte-level formats are in the format-2 wire spec (`docs/superpowers/specs/2026-11-24-encryption-v2-wire-format.md`, §2.7 headers and thread keys, §2.8 grants); this section is the model.

#### Groups and epochs

A hub's readers are **groups**. A group is a purpose group (`members`, `admins`, a channel's `responders`), one user's user group, or a `perm:<permission>` group derived from the roles the hub chain grants. Each group has a sequence of **epochs**. An epoch is a KEM keypair of the row's suite (X-Wing under format 2), drawn at random on an admin's device, never derived from an identity key. Its public key is published in a signed `group_epoch` link on the hub chain (§5.6 of the wire spec). Membership is read from the chain, never from a server listing.

A device holds epoch secrets only in the crate's keyring (desktop `CryptoState`, the mobile FFI state), per hub, for every hub it belongs to. Lock drops them. They never cross IPC, UniFFI or JNI: the apps call one JSON entry point per platform (`v2_call`, `mobileV2`, `v2Call`), whose answers carry public records and ciphertext, never a secret. A tier's record content crosses separately, as bytes and never as hex inside the JSON (#3247): it goes into a seal as its own argument (`v2_seal_tier`, `mobileV2SealTier`) and comes back from an open as bytes (`v2_open_tier`, `mobileV2OpenTier`). The JSON entry point refuses `sealTier` and `openTier`.

#### Grants

A **grant** is one epoch secret HPKE-sealed to one recipient key: a member's device key or the hub's escrow key (`group_grants`, `/api/hubs/:hubId/keys/grants`). An admin's device makes the grants a new epoch or a new member is owed (`pendingGrants`) and uploads them. The escrow key is granted only the epochs whose `group_epoch` names the key in force: an epoch naming a key since replaced or removed is reported as `escrow_rotated`. Whatever the job does not grant is reported with its reason, and one refused grant does not end the job. The server stores a grant only if it passes checks 1–3 against the chain, and only from a granter who manages the group, from an active device, when it is uploaded: a stored grant takes its recipient's one place for that epoch. Check 3 also refuses a grant naming a chain head from before the epoch's own link. Every client runs all four checks before it adopts one, and check 4 (the opened secret's public key equals the chain's `pk` for that epoch) is what stops a server from substituting a key it chose. A grant that fails a check is a visible alert with its code, never a silent skip. The grant format also names the owner's PUK as a recipient of a user group's epochs; no such grant is made, and one is refused, until #3606.

An epoch nobody holds cannot be on the chain. A `group_epoch` link is appended together with its epoch's grants, and the server stores both in one transaction. It refuses the link (`epoch_unheld`, naming the missing part) unless those grants reach an active device of the link's signer and, whenever the epoch names an escrow key, that escrow key. One case differs: an admin creating a channel's responders, whose claim permission they do not hold, is not in the group, so no grant to their devices can exist. There the grants must reach an active device of any member who has one. The crate applies the same rule in three places: the server's check (`verifyRotationGrants`); `rotateGroup`, which refuses to build such a rotation; and the pending-grant job, which audits every current epoch against the server's grant index and reports a violation as `epoch_unheld`.

#### Headers and the write guard

Every sealed document has a fresh random DEK per write. Each tier's content is sealed under that DEK, and the DEK is sealed once per reader in a **header**: to a group's epoch (header kind `hk = 1`) or to a thread key's generation (`hk = 2`; the header's `epoch` is then the generation). `hk` is not the grant field `rkind`. The content AAD binds the document as `(hub, typeRef, doc, schemaVersion)` and the tier, so a header or blob moved to another document does not open.

Headers are stored in `sealed_document_headers`, keyed by `(hub_id, type_ref, doc_id, tier, hk, rid)`. A document id is unique only within its type in its hub (tag, team and role ids are client-chosen), so every read, write and delete of a document's headers names all three. No header outlives its document. A tier's blob is always one padding bucket long, `2 + 12 + 2^k + 16` bytes with `k ≥ 9`: the write routes and the crate's open refuse any other length (`padding_bucket`), so a stored length says nothing finer than the bucket.

The server cannot open a header, but it guards writes using only clear columns: for each declared tier there must be a header for every declared group at that group's **current epoch per the chain**. A write that misses a group, or names a stale epoch, is refused (`stale_epoch`).

**Nothing is sealed to a memberless epoch.** An epoch is memberless when the chain placed nobody in its group at the epoch's own `group_epoch` link — an admin creating a channel's responders before anyone may claim it, say. Every device and the server compute this from the verified chain. The crate refuses a header to a memberless epoch (`epoch_memberless`), so a re-wrap to one waits. A tier that names such a group among its readers is sealed to its other groups only; `admins` is a reader of every tier, so the record stays readable. A tier whose every reader is memberless is refused (`epoch_memberless`). The write guard requires no header for a memberless group and refuses one that names it. This applies to client writes and to what the server seals (`sealFor`, a thread's generation 1) alike. Admins are not made members of the groups they create: that would hand every admin device every group's secrets.

Hub vocabulary (tag and team names, the names of a hub's own roles) is one `hub` tier sealed to `members`. Inbound carrier content is sealed by the server through `sealFor` to chain-signed public keys only; the server holds no secret that opens what it seals.

#### Thread keys

A conversation's messages are sealed to its **thread key** rather than to groups directly. Each generation is a KEM keypair whose secret is itself a `thread_key` tier, sealed to a fixed rule (`threadReadersFor`): the channel's responders group and `admins` while the conversation waits (`admins` alone on a channel with no claim permission, which is Telegram), the assignee's user group and `admins` once it is claimed or transferred. Nobody else can open a waiting Telegram conversation, so only a member of the hub's `admins` group may claim one, be auto-assigned it or have it transferred to them; the server refuses anyone else (`assignee_cannot_read_channel`). The server mints generation 1 so inbound messages can be sealed before any client has seen the thread; it returns no secret, and clients seal nothing of their own to it. Every later generation is minted and signed by a client device; an unsigned later generation is refused. A claim or transfer does not touch earlier messages: the next client to touch the thread mints a new generation sealed to the new rule (see §2.4.1).

#### Rotation

A group is **rotation pending** while someone who could hold its current epoch is no longer entitled to it. Who could hold it: everyone in the group at any link from the epoch's own `group_epoch` to the head, so a member who joined after the epoch was made counts like one who was there for it; whoever signed the epoch, because their device made its secret, even if they were never in the group; and the escrow key the epoch names. A signer who was never in the group is entitled while they manage roles, and a group member while they are a member. The escrow key is a member of every group, so replacing or removing it is a removal from each. A group is also rotation pending when its current epoch is memberless and the chain has since given the group a member (`rotationPending`'s `firstMembers`): nothing was sealed to that epoch, and the rotation that follows is what grants the new member. Every device and the server compute both from the verified chain; neither is announced by a client.

A pending epoch refuses `sensitive` writes until it is rotated: a new epoch, keypair fresh from the CSPRNG, published in a signed link, granted to the current members and escrow key only. Nothing sealed after it opens with what the departed party held. Rotation cannot take back what they already read, and until it is signed the old epoch stays current for other writes. The stall covers only content that exists nowhere but the app. **Content a carrier already sees in clear is never refused**: a caller's inbound message, and a user's reply on a channel a carrier transmits (SMS, WhatsApp, Signal, RCS, Telegram), are sealed to the current epoch and stored while a group they reach is pending. Refusing to seal what the carrier can read buys no confidentiality and costs a caller their reply; a message keeps the headers it was sealed with, because the re-wrap job covers documents' headers and not a message's. A client whose keyring refuses to seal or mint for such a reply (the keyring refuses every seal to a pending group) sends the plaintext the carrier transmits without a sealed copy, and the server seals it, as it seals inbound. App-only content is refused (`rotation_pending`) while any group it would reach is pending — directly, or through the thread key whose secret is sealed to that group, which still looks fresh because its epochs are current. The server enforces this on every hub-vocabulary value (a tag, team or role sealed to `members`) and on every path a message on a thread no carrier transmits (the `web` channel) takes — a client seal to the groups, a client seal to the thread key, and a copy it seals for the sender — from the chain alone (`currentEpochs`' `pendingRotation`, the same verification the write guard reads its epochs from). An admin's device rotates purpose and connector groups. Only its subject's device can sign a user group's epoch: after an escrow change that waits for the member's app, and the user group of someone who has left is rotated by nobody and refuses `sensitive` writes.

A removal re-keys in the same action: removing someone is the admin's authorisation to rotate. The removing admin's client appends the `role_revoke`s and then, without waiting for any job, a rotation for every purpose group that member could still hold, and grants those epochs.

**Every rotation names its cause, and the crate checks it.** A `group_epoch`'s `reason` is the cause the hub chain derives for the rotation, and the verifier refuses any other (`chain_invalid_body`): `device` when a holder's device removal has been pinned into the hub chain (or this link is the first to pin its signer's own, and its signer could hold the epoch it replaces — such a link is itself a cause, so `restore` and `schedule` are refused there), `removal` when a departed member or a replaced escrow key could hold the epoch, `first_member` when a memberless epoch has gained members, and, when nothing on the chain makes it due, `schedule` (only when a rotation policy names the group) or `restore` (an epoch the server reports unheld after a restore — the one reason the chain cannot check). The crate's rotation-pending answer carries the reason, and every client signs it. While the `admin` group's current epoch is memberless the crate seals nothing in the hub and the server's write guard refuses every sealed write (`epoch_memberless`): admins read every tier. Hubs founded before this rule must be reset: their chains hold rotations it refuses. In the normal case no window remains. Desktop, Android and iOS all do this. If an epoch cannot be appended, the removal still stands and the group stays rotation pending. The admin job `maintain-groups` then signs it on any admin's device: desktop, Android or iOS. Or any member of the group signs it (#3609): the member job `rotate-after-removal` runs on every member's device, desktop, Android and iOS, so nothing waits for an admin device to come online. The crate lists the removal rotations that are the signed-in user's to sign as a member (`memberSignable`) and adds the `trigger` the link cites — the seq of the link at which someone who could hold the epoch left the group. The verifier accepts a member's `group_epoch` only if the signer is a member of the group at the link's position, the epoch is rotation-only with reason `removal` and carries the group's index commitment unchanged, the trigger names a departure in the epoch's window (each is cited once), the signer's user chain has rotated its PUK since any device removal (DL-2), and the epoch's grants reach every member in the same request. A member-signed `schedule`, `device` or `restore` rotation, a member-created group and a rotation signed by someone who is not in the group are refused. A grant that does not open to the secret the link's `pk` names raises the recipient's alert as for any epoch, and a role manager rotates again. That job also creates each purpose group the hub is missing, but only for the purposes the chain's own catalogue version knows: `shift-availability` waits for version 2 and `members` for version 3 (§2.4.2). The same job rotates after an erasure or a deactivation, once `revoke-erased-members` has signed the member off the chain, and after an escrow change. Neither an erasure nor a deactivation signs a link, so until that revoke lands the chain lists the member and every epoch they hold stays current; the server stores no new grant for their account meanwhile. Deactivating a member is therefore a rotation trigger, as removing one is: nothing sealed after the rotation opens with what they held. A reactivated member is a member again only once an admin grants them a role. Who was erased or deactivated is the server's word: the removal's audit entry is marked erasure- or deactivation-driven, and the admin device that signed the revoke shows it in its banner, the half a server cannot suppress. Each member's own device rotates its user group when it is due (`maintain-own-user-group`). A join rotates nothing, except a group's first member after a memberless epoch (above): a new member is granted the existing epochs on purpose, because they need the history their role reads. A group gets its first member through a `role_grant` an admin client signs, so that admin is online at that moment: the client that signs the grant rotates the group in the same pass, before anything else appends to the hub, whether the grant is a role change or an admin's approval of a pending member. This adds no dependency on an admin being online. A person who redeemed an invite holds no grant until an admin approves them; no job signs one in, because every member reads the `members` group and which key redeemed an invite is the server's answer (#3247). That is the existing "waiting for an admin to finish setup" state (Model 5), so there are no writes of theirs to stall. If the rotation cannot be appended, the grant stands, the group stays rotation pending, and `maintain-groups` signs it. The rotation is signed with the reason the crate derives, so the audit trail records the join as `first_member` (#3725).

Until its grants are stored, a new epoch's secret exists only in the memory of the device that made it, and a lock or a restart would lose it. Each client therefore writes its own user's grants of a new epoch to a durable outbox before it uploads anything: the desktop vault, the Android Keystore-backed store, or the iOS Keychain. These grants are HPKE-sealed to device keys, which is what the server stores anyway. Every chain verification re-adopts the outbox. A grant leaves the outbox once the server's index lists it. A failed upload is shown as "grants pending", and the pending-grant job retries it; it is never logged and dropped.

When a member leaves the hub, the server also deletes the grants addressed to them, so an epoch their devices had not adopted cannot be fetched, and releases the conversations assigned to them, so nothing more is sealed to their user group. A member who returns needs a new user-group epoch before a thread can be assigned to them.

Revoking one device of a member who stays (`POST /api/devices/:id/revoke`) deletes that device's grants in each of the member's hubs, in the revoke's own transaction, once the member's user chain carries the `device_remove`. The device cannot fetch an epoch it had not adopted; deleting the grants takes back none it had. The rotation does that for later writes, and it follows from the user chain, not from the server. The member's own device sees a `device_remove` their links in the hub have not yet acknowledged, and signs a new user-group epoch with reason `device` (`maintain-own-user-group`). That link names the user-chain head with the removal in it, which makes every other group whose current epoch the member could hold rotation pending, and `maintain-groups` rotates those. Any other hub link the member signs at such a head acknowledges the removal the same way, and leaves their user group pending too. Until one of these links lands, the epochs the device held stay current.

Existing headers stay at the epoch they were sealed to. The A4 re-wrap job (`/api/hubs/:hubId/keys/stale-headers`, `POST /keys/headers/rewrap`, `hubs:manage-members`) moves a header below its group's current epoch up to that epoch, keeping the DEK and the blob. It is a compare-and-set on the old epoch, and it never names a reader the document was not already sealed to.

#### Doorbell

`KIND_HUB_KEYS` relay events carry exactly `{ change }` and nothing else. A client that receives one re-verifies the hub chain and re-reads its grants; it never takes a group, epoch or key from the event.

### 2.8 WebSocket Event Encryption

> **Note:** "Events" in this section refers to real-time WebSocket messages (call rings, presence updates, settings pushes). This is distinct from the deprecated `/api/hubs/:hubId/events` REST endpoint group (Section 4.32), which was a calendar/scheduling data type now superseded by entity types with `category:"event"` in the Records API.

#### Hub-Wide Broadcasts (retired)

Hub-wide events were once to be sealed under a key derived from the hub key (`LABEL_HUB_EVENT`). The hub key is gone (§2.7). Every relay frame is sealed as below.

#### Server-Published Relay Events

The frames the server's relay publishes (`apps/worker/lib/ws-events.ts` `publishEvent`) are what clients actually receive: call rings, call updates, new messages. They are sealed under an account-wide, epoch-scoped server key:

```
epoch      = floor(unix_seconds / 86400)                      // UTC day; also the frame's `epoch` field
event_key  = HKDF(SHA-256, ikm = SERVER_SECRET,
                  salt = UTF-8(LABEL_SERVER_EVENT_ENCRYPTION_KEY),
                  info = UTF-8("{LABEL_HUB_EVENT_EPOCH}:{epoch}"), length = 32)
padded     = [4-byte LE length][UTF-8(json)][random padding]  // total a power of two, minimum 512
payload    = hex(nonce(12) || AES-256-GCM(event_key, nonce, aad = UTF-8("{LABEL_HUB_EVENT_EPOCH}:{epoch}")).encrypt(padded))
```

A client reads `serverEventKeys` (`{hubId, epoch, keyHex}` for each member hub, this epoch and the previous one) from `GET /api/auth/me`, and MUST open a frame with **the frame's own `epoch`** in the AAD and strip the padding. A frame whose epoch neither stored key covers (a socket that outlives UTC midnight) is retried once after re-reading `/api/auth/me`. A reader that uses the epoch-less `LABEL_HUB_EVENT` AAD opens nothing.

`packages/crypto/tests/fixtures/v2/server-event.json` holds frames generated by `packages/crypto/src/vectors.rs` (`LLAMENOS_WRITE_VECTORS=1 cargo test --lib vectors`), with the keys a member of one hub receives; the worker's sealer is pinned to them by `apps/worker/__tests__/unit/v2-vectors-mock.test.ts`. Every client's production reader MUST open each recorded `payload` to its `plaintext` given the recorded `epoch`, and MUST NOT open it without the epoch.

A relay lists a user's hubs once, in its `authenticated` reply, and never announces a later membership. A client that learns of a new membership (from `GET /api/hubs`) re-authenticates the socket to subscribe to it.

#### Targeted Messages (Single Recipient)

For events intended for a single recipient (e.g., direct provisioning messages), use HPKE encryption targeted to the recipient's X25519 pubkey.

### 2.9 Server WebSocket Keypair Derivation

The server derives its event signing keypair deterministically from a 64-hex-char secret (`SERVER_SECRET`):

```
deriveServerKeypair(server_secret_hex):

  secret_bytes = hex_to_bytes(server_secret_hex)  // 32 bytes

  // Use registered domain separation labels (LABEL_SERVER_SIGNING_KEY, LABEL_SERVER_SIGNING_INFO)
  signing_seed = HKDF(
    hash = SHA-256,
    ikm  = secret_bytes,
    salt = UTF-8(LABEL_SERVER_SIGNING_KEY),   // "llamenos:server-signing-key:v1"
    info = UTF-8(LABEL_SERVER_SIGNING_INFO),  // "llamenos:server-signing-key-info:v1"
    length = 32
  )

  pubkey = Ed25519.pubkeyFromSeed(signing_seed)  // 32-byte Ed25519 public key, hex-encoded

  Return { secretKey: signing_seed, pubkeyHex }
```

See `apps/worker/lib/server-identity.ts` `deriveServerKeypair()` for the implementation.

The server's pubkey is distributed to clients via `GET /api/config` in the `serverWebSocketPubkey` field. Clients verify server-published WebSocket events against this pubkey.

