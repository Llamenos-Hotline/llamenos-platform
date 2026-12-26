# Llamenos Protocol: REST API: sigchain, PUK and MLS

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 4.37 Sigchain

Per-device key authorization sigchain (Phase 6).

```
GET  /api/users/:targetPubkey/sigchain
Auth: Required — self; a super-admin ('*'); or a member (or pending member) of a hub whose
      authority chain names targetPubkey as a link signer or recovery holder — the user chains
      that member's device needs to verify the hub chain before it seals there (wire spec §5.7)
Error: 403 for any other chain
Response: { "links": SigchainLinkRecord[], "integrityBreak": { "seqNo": number, "reason": string } | null }
  integrityBreak is non-null when the stored chain forks or has a gap; readers MUST check it before trusting links

POST /api/users/:targetPubkey/sigchain
Auth: Required (self only)
Body: { "seqNo": number (≥ 1), "linkType": "genesis"|"device_add"|"device_remove"|"key_rotate"|"puk_epoch", "payload": object, "signature": hex128, "prevHash": hex64|null, "hash": hex64, "signerDeviceId": string, "signerPubkey": hex64, "timestamp": ISO8601 }
Response: SigchainLinkRecord (201) — includes "timestamp" (part of the hashed form)
Error: 400 on invalid link semantics (genesis only at seq 1, payload.type must match linkType,
       payload shape per §2.11, signerPubkey must be the user's identity key, genesis must name
       its signing device), non-canonical payload numbers, or entry-hash mismatch
Error: 409 on hash-chain continuity violation (seqNo / prevHash, incl. a concurrent append)
Error: 409 { "code": "puk_envelope_seed_mismatch" } on a puk_epoch link whose generation has a
       stored envelope naming a different dhPubkey (§4.38): the claim would strand a PUK no
       device can open. Nothing is appended; re-post the envelope for the seed being claimed.
```

Canonical rules (binding — the crate verifier in `packages/crypto` is the
client-side wire contract):

- **Genesis**: the first link has `seqNo = 1` and `prevHash = null` (JSON
  null, never `""`). Subsequent links have `seqNo = previous + 1` and
  `prevHash` = the previous link's hash. (`""` is accepted as a legacy alias
  for `null` and normalized; the canonical wire form is `null`.)
- **Entry hash**: `SHA-256` of the compact UTF-8 JSON object
  `{payload, prevHash, seq, signerDeviceId, signerPubkey, timestamp}` with
  keys sorted lexicographically at every nesting level (recursive sort; the
  top-level sort order is as listed). See `compute_entry_hash` in
  `packages/crypto/src/sigchain.rs` for the full cross-platform
  canonicalization algorithm and test vectors.
- **Numbers**: all payload numbers must be plain integers ≤ 2^53. Integers
  serialize without decimal points or exponents (`"seq":1`, never `"1.0"` or
  `"1e0"`); anything else is rejected with 400 rather than hashed, because
  platforms disagree on non-integer number formatting.

### 4.38 PUK (Per-User Key)

PUK envelope distribution and retrieval (Phase 6).

```
POST /api/puk/envelopes
Auth: Required
Body: { "envelopes": [{ "deviceId": string, "generation": number (≥ 1), "dhPubkey": hex64, "envelope": HpkeEnvelope }] }
  deviceId: sigchain device ID (§2.11); must be authorised by the caller's sigchain
  dhPubkey: the generation's PUK DH public key the sealed seed derives (lowercase hex) — the
            value the generation's puk_epoch link claims, or will claim (#4083)
  envelope: { "enc": hex (64 chars), "ct": hex (96 chars) }   // §2.2, shape puk-seed
Response: { "distributed": number, "envelopes": PukEnvelope[] } (201)
Error: 400 if any envelope is addressed to a device the sigchain does not authorise, or one request
       names two dhPubkeys for one generation (nothing stored)
Error: 409 { "code": "puk_seed_not_claimed" } at a generation the chain has claimed, for a dhPubkey
       other than the claimed one (nothing stored)
Error: 409 at a claimed generation, replacing a stored envelope with different bytes
At a generation the chain has not claimed yet, an envelope for a new dhPubkey supersedes the
caller's stored envelopes of any other dhPubkey at that generation: a setup that stopped before
its claim and restarts with a fresh seed replaces what it left behind, and the claim is then
checked against what is stored.

GET  /api/puk/envelopes/:deviceId
Auth: Required (own device only)
Response: PukEnvelope
Error: 404 if no envelope found
```

`deviceId` is always the device's address in its verified chain (`hub_chain::call` `pukAddresses`; the `deviceId` a PUK create returns), never a client's local device ID. They differ on a device restored from a backup, which mints a new local ID (#4036; `docs/protocol/crypto/hmac-and-device-keys.md`, "The verified head"). A client builds every envelope it posts in the crate, from a served chain that extends the head it holds (#4042). No binding hands the PUK seed itself to the host (#4041).

**Every client checks the envelope it is served (#4086).** On every identity verification a client asks the crate which envelope the chain's current `puk_epoch` claim owes this device (`hub_chain::owed_puk_envelope_in`: generation 1 is owed to the device that signed its claim, a later generation to every device the chain added before its claim; none before any claim). It fetches that envelope here (a 404 is "none served") and the crate checks it (`hub_chain::check_puk_envelope_in`): the envelope must be the user's, stored at the device's chain address, at the claimed generation, and must open with the device's key (shape `puk-seed`, AAD bound to that address) to a seed whose generation subkeys are the claim's `signPubkey` and `dhPubkey`. Any difference, a missing envelope included, is refused as `puk_envelope_mismatch`; two claims of one generation with different keys as `puk_claim_conflict`. The check holds no state, so a device restored from a backup, or restarted between its claim and the check, runs it like the device that sealed the envelope. The seed is opened and dropped inside the crate. Bindings: desktop `puk_owed_envelope_from_state` / `puk_check_envelope_from_state`, mobile `mobile_puk_owed_envelope` / `mobile_puk_check_envelope`.

### 4.39 MLS (Message Layer Security)

Hub-scoped MLS handshake message routing (Phase 6). Only available under `/api/hubs/:hubId/mls/*`.

```
POST /api/hubs/:hubId/mls/commit
Auth: Required (hub member)
Body: { "recipientDeviceIds": string[], "payload": base64url }
Response: 204 No Content

POST /api/hubs/:hubId/mls/welcome
Auth: Required (hub member)
Body: { "recipientDeviceId": string, "payload": base64url }
Response: 204 No Content

GET  /api/hubs/:hubId/mls/messages
Auth: Required (hub member)
Query: ?deviceId=<deviceId>
Response: { "messages": MlsMessage[] }
Note: Fetch-and-clear semantics

POST /api/hubs/:hubId/mls/key-packages
Auth: Required (hub member)
Query: ?deviceId=<deviceId>
Body: { "keyPackages": base64url[] }
Response: 204 No Content
```

