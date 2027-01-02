# Llamenos Protocol: REST API: files and blasts

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 4.13 Files

Hub-only: files and uploads exist only inside a hub. There is no unscoped `/api/files` or `/api/uploads`; both routers answer `404` to any request outside `/hubs/:hubId`. The paths below are written unscoped for brevity and are served under `/api/hubs/:hubId/...`.

#### Upload Flow

**Never-orphaned write guard (#2174).** The server never holds the key of anything a client seals, so a sealed write whose envelopes leave no admin reader stores a record nobody can ever open, and nothing can repair it afterwards. It is refused at the boundary, by the same rule as notes (§4.7, `assertAdminCanRead`): every envelope set the request carries must include one addressed to a member of the record's hub's `admin` reader set (§2.4.2) or, transitionally, to `ADMIN_DECRYPTION_PUBKEY`. A set that names no admin, or an absent or empty one, is `422`; a hub with no resolvable admin recipient at all is `503`. Nothing is stored or numbered when a write is refused.

Applies to `POST /hubs/:hubId/uploads/init`: `recipientEnvelopes` must include a file-key envelope addressed to an admin reader. It is checked before the file row exists and before any chunk is accepted.

**A shredded hub stores nothing more (#3666).** Every step of a hub's upload — init, each chunk, complete — answers `409 { "code": "hub_shredded" }` once the hub is shredded, before it stores a chunk. A shred that starts while a complete is running either follows it (the shred destroys the file's wraps with the rest) or is followed by it: the last step, marking the file complete, holds the hub's lock and is refused, and the route then deletes what the upload stored. What the store will not delete is ciphertext whose key wraps went with the row. No copy of a file's key envelopes is written to the object store.

**The database refuses writes that race a shred (#3666, #4150).** A write of a format-1 envelope (a note, call record, case, contact, subscriber and so on) that reaches a shredded hub is answered `409 { "code": "hub_shredded" }`. A new row of anything a shred deletes (hub key material, provider and storage credentials, recovery paths, invite codes, call tokens, a thread's reply address) is refused the same way, and while a shred is still pending it is answered `409 { "code": "hub_shred_pending" }`; cancelling the shred lifts that. Updates of existing rows are not refused. The one exception is the record of caller audio a telephony provider still holds, which is always accepted so it can be deleted.

```
POST /api/uploads/init
Permission: files:upload
Body: {
  "totalSize": number,
  "totalChunks": number,
  "conversationId": string,
  "recipientEnvelopes": RecipientEnvelope[],
  "encryptedMetadata": [{ "pubkey": hex64, "encryptedContent": hex, "enc": hex64, "ct": hex }]
  // encryptedMetadata entries use encryptedMetadataEntrySchema — HPKE envelope fields
}
Response: { "uploadId": "uuid", "totalChunks": number }

PUT /api/uploads/:id/chunks/:chunkIndex
Permission: files:upload
Content-Type: application/octet-stream (raw encrypted chunk bytes)
Response: { "chunkIndex": number, "completedChunks": number, "totalChunks": number }

POST /api/uploads/:id/complete
Permission: files:upload
Response: { "fileId": "uuid", "status": "complete" }
Error: 400 "Not all chunks uploaded"

GET /api/uploads/:id/status
Permission: files:upload
Response: {
  "uploadId": string, "status": "uploading"|"complete"|"failed",
  "completedChunks": number, "totalChunks": number, "totalSize": number
}
```

#### File Download

```
GET /api/files/:id/content
Permission: files:download-own (if recipient) or files:download-all
Response: application/octet-stream (encrypted file bytes)
Headers: Cache-Control: private, no-cache

GET /api/files/:id/envelopes
Permission: files:download-own or files:download-all
Response: { "envelopes": RecipientEnvelope[] }
// Non-admin users receive only their own envelope

GET /api/files/:id/metadata
Permission: files:download-own or files:download-all
Response: { "metadata": [{ "pubkey", "encryptedContent", "enc", "ct" }] }
// encryptedMetadataEntrySchema — HPKE envelope fields

POST /api/files/:id/share
Permission: files:share
Body: {
  "envelope": RecipientEnvelope,
  "encryptedMetadata": { "pubkey", "encryptedContent", "enc", "ct" }
  // encryptedMetadataEntrySchema — HPKE envelope fields
}
Response: { "ok": true }
```

#### Sealed files (format 2, #3245)

A format-2 file is a sealed document of type `file` whose content is a sequence of STREAM-sealed segments in blob storage. It is served beside the format-1 upload routes above, under `/hubs/:hubId/files`. The design is the files spec (#3007); the numbers below are the crate's (`packages/crypto/src/file.rs`) and the vectors are `packages/crypto/tests/fixtures/v2/file.json`.

**Not enabled yet.** Until every client can open format 2, the server refuses `POST /files` with `400 format_not_enabled` and stores nothing, so no client ever lists a file it cannot open. One switch in the server's code (`format2Files` on `createServices`, off by default) controls it; it is not a deployment setting. The client stage of #3245 turns it on and deletes the format-1 writers in the same change. With the switch off, format-1 uploads work as before, and the routes below that act on an existing format-2 file find none.

**Sealing.** A 32-byte content key (DEK) is sealed as the document's `file` tier (tier number 8; `summary` is 1) to the parent's declared readers, and the file's metadata (name, type, true size, plaintext hash) is sealed as the `summary` tier. Segment `i` of `n` is AES-256-GCM under `HKDF-SHA256(salt = LABEL_V2_FILE_SEGMENT_KEY, ikm = DEK, info = lp(hub) ‖ lp(file))`, nonce `prefix(7) ‖ u32be(i) ‖ u8(last)`, AAD `lp(LABEL_V2_FILE_SEGMENT) ‖ u16be(format) ‖ lp(hub) ‖ lp(file) ‖ u32be(i) ‖ u8(last) ‖ u32be(n)`. Segments are 1 MiB; the plaintext is padded with zeros to a Padmé length inside the final segment(s), so the server sees only a Padmé size, never the true one. A restart is a new file (new key, prefix and id); a retry of one HTTP request re-sends the same ciphertext.

**Integrity.** The ciphertext root is a Merkle tree over `SHA-256(ciphertext)` of each segment (leaf `SHA-256(0x00 ‖ h)`, node `SHA-256(0x01 ‖ l ‖ r)`, an odd node carried up). The uploader's device key signs `utf8(LABEL_V2_FILE_SIG) ‖ 0x00 ‖ lp(hub) ‖ lp(file) ‖ root ‖ summaryHash`, where `summaryHash` is the SHA-256 of the **sealed summary blob's bytes** (not of the summary plaintext, which would be a confirmation oracle for a guessed name and which the server could not check). Closed error codes: `segment_auth_failed`, `segment_after_last`, `file_truncated`, `layout_mismatch`, `segment_length`, `root_mismatch`, `signature_invalid`, `file_too_large`, `no_segments`, `segment_out_of_range`.

**Client session (`packages/crypto/src/file_client.rs`).** No client re-implements the sealing; each drives one crate session and moves at most one segment at a time.

- *Upload.* The summary commits to the plaintext SHA-256, so a streaming source is read twice: a hash pass, then the seal pass. `begin` draws the DEK and prefix, seals the `file` and `summary` tiers to the parent's declared readers and returns the init body; each `seal_next` consumes one plaintext segment and returns its ciphertext; `finish` signs the Merkle root with the device key. It refuses with `file_truncated` when fewer bytes arrived than declared and `plaintext_changed` when the second pass does not hash to the committed value.
- *Download.* `begin` opens the summary and the layout from the served row, then `open_next` / `open_at` return one plaintext segment each; `finish` refuses a truncated stream and a plaintext whose hash is not the summary's (`plaintext_hash_mismatch`). A client must also check that the row it was served is the hub and file it asked for: the tiers bind the ids they carry, so a genuine row of another file the reader can open would otherwise open as this one.
- *Evidence verification.* Five steps run in order and a report names the first to fail: `download`, `merkle_root`, `signature`, `aead`, `plaintext_hash`. The signature step is checked against the device the sealed summary names (`uploader_device_mismatch` when the row says another), never against the row's own claim; `uploaderKind` on the row is unauthenticated, so `server` is accepted only for a row with no signature and no device (`uploader_kind_mismatch` otherwise, `uploader_kind_unknown` for an unlisted kind). Whether that device was active in the uploader's sigchain at the signing time is a question for the host, which owns the chain.
- Further closed codes: `plaintext_changed`, `plaintext_hash_mismatch`, `summary_invalid`, `uploader_device_mismatch`, `uploader_kind_mismatch`, `uploader_kind_unknown`, `signature_missing`, `root_missing`, `summary_hash_mismatch`, `uploader_is_server`.
- Handles die with the unlock: locking the device (or loading other secrets) wipes every live upload, download and verification handle, and any later call on one is refused. Vectors: `packages/crypto/tests/fixtures/v2/file-client.json` (a positive case and ten tampered ones), replayed through the crate, the UniFFI handles and the desktop commands.

**Routes.**

| Route | Permission | Behaviour |
|---|---|---|
| `POST /files` | `files:upload`, plus the parent's add right (`conversations:send-any` or assignee; `evidence:upload`) | Body: `fileId` (client-chosen, 16 random bytes hex), `parent` (`conversation`, `case_record` or `entity_field`), `segments`, `paddedSize`, `prefix`, the sealed `summary` and `file` tiers, `summaryHash`. Refused while format 2 is not enabled (`400 format_not_enabled`), by the crate's layout check, the per-file maximum (`413 file_too_large`), the hub quota (`413 quota_exceeded`), a header set that is not exactly the parent's declared readers, a summary hash that is not the blob's, an existing or still-being-collected id (`409 file_exists`). Reports (non-thread conversations) are `400 format_mismatch` until ported. |
| `PUT /files/:fileId/segments/:i` | `files:upload`, the uploader only | Raw ciphertext, body limit enforced on the stream before buffering. Idempotent: the same bytes again are a duplicate; different bytes at a held index are `409 segment_conflict`; a wrong length is `400 segment_length`. The first `PUT` of an index fixes its bytes for the life of the file, even if its write fails, so a retry must re-send the same ciphertext. An index counts as received (`received`, and what `complete` needs) only once a write of it has succeeded. |
| `POST /files/:fileId/complete` | the uploader only | Compare-and-set `pending → complete`: every segment stored, root computed by the server, signature by the request's own device key verified. A revoked device has no session. |
| `GET /files/:fileId`, `GET /files/:fileId/segments/:i` | a reader of the parent | The caller's own headers only: a group header (`hk` 1) for each group the caller is a member of per the chain, and the thread header (`hk` 2) of a thread parent; never another group's. `summary.headers` and `file.headers` are therefore empty for an uploader who may attach the file but is not one of its readers (also in the answers to `POST /files` and `complete`); a submitted tier always carries at least one. A segment is served only for a complete file. |
| `DELETE /files/:fileId` | the uploader, or `files:manage-all` | Blobs first (prefix delete, confirmed empty by listing), then the row and headers. The uploader's delete is a compare-and-set on `pending`: an upload that completed since is kept (`409 upload_not_pending`). A prefix delete whose listing shows only objects it already deleted stops with an error and leaves the row for the collector to retry. |

Blob keys are `hubs/<hub>/files/<file>/seg-<i:06>`. Deleting a file, a parent or a hub leaves nothing under its prefix: a trigger records a tombstone on every row delete, and the periodic cleanup deletes the tombstone's prefix and confirms it empty. A hub shred destroys the keys first and deletes blobs only once that has committed, so an object store that is down never stops or fails a shred, with or without the emergency override: the tombstones (and, for the format-1 envelope mirrors an older store holds, a queued `envelope_revocation_jobs` row) keep what is left until it is deleted, and `hubShredBlobsRemaining` on the platform audit chain records it. A store that accepts a request and never answers counts as down: each operation has 15 seconds to be answered, plus the object's size at 256 KiB/s (19 seconds for a segment, about 7 minutes for a 100 MiB file). A segment `PUT` that runs out of time fails and may be sent again with the same bytes. The server holds no database connection while it writes a segment, so uploads waiting on the store never hold up a shred or other requests. A `PUT` that arrives after a shred has started waits for it, then finds the file gone (`404`). A delete does not wait for segment writes in flight: the tombstone keeps the file's prefix until the last write's deadline, plus a minute, has passed, and only then is the prefix confirmed empty. A pending upload older than 24 hours is collected the same way. Per-hub policy is `hub_settings.settings.files.{maxFileBytes, hubQuotaBytes}` (defaults 100 MB and 10 GiB).

### 4.14 Blasts (Message Broadcasting)

#### Subscribers

```
GET /api/blasts/subscribers?page=&limit=&tag=&status=
Auth: Required
Response: { "subscribers": Subscriber[], "total": number }

DELETE /api/blasts/subscribers/:id
Auth: Required
Response: { "ok": true }

GET /api/blasts/subscribers/stats
Auth: Required
Response: { "total": number, "active": number, ... }

POST /api/blasts/subscribers/import
Auth: Required
Body: { "subscribers": [{ "identifier": string, "channel": "sms"|"whatsapp"|"signal",
                          "language"?: string, "tags"?: string[] }] }
Response: { "imported": number, ... }
Error: 400 if a "signal" entry's identifier is not a Signal username (§4.42); nothing is imported
```

**Signal subscribers are never phone numbers (#4281).** There are two ways to be one:

- **An admin imports a username.** Like every import, it is not consent: the row starts unverified, and no blast goes to it.
- **A person sends the hotline the subscribe keyword on Signal.** Signal does not tell us their username, so they are filed under the account id (UUID) that comes with the message, and blasts go to that. A sender for whom Signal gives only a phone number is not subscribed.

A STOP on Signal also carries the account id and not the username, so it cannot find a row filed under a username.

**A STOP counts for the person, whichever of these channels it comes by.** The server records the number a Signal sender shows beside their account id. A STOP by SMS or WhatsApp from that number also stops blasts to the Signal account, and a STOP from the account also stops the number, whichever hub recorded the pair. A sender who has never shown their number to the hotline has to send STOP on each channel. An opt-in (`START`) lifts only the identifiers its own message carries.

#### Blasts

```
GET /api/blasts
Auth: Required
Response: { "blasts": Blast[], "total", "page", "limit" }

GET /api/hubs/:hubId/blasts/audience?channels=sms,whatsapp,signal
Auth: Required (blasts:send)
Response: { "recipients": integer }

POST /api/blasts
Auth: Required
Body: { "name", "content": BlastContent, "defaultLanguage"?, "channels", "scheduledAt"? }
Response (201): { "blast": Blast }

GET /api/blasts/:id
Auth: Required
Response: Blast

PATCH /api/blasts/:id
Auth: Required
Body: { "name"?, "content"?: BlastContent, "defaultLanguage"?, "channels"? }
Response: { "blast": Blast }

DELETE /api/blasts/:id
Auth: Required
Response: { "ok": true }

POST /api/blasts/:id/send
Auth: Required
Response: { "blast": Blast }

POST /api/blasts/:id/schedule
Auth: Required
Body: { "scheduledAt": ISO8601 }
Response: { "blast": Blast }

POST /api/blasts/:id/cancel
Auth: Required
Response: { "blast": Blast }
```

**The audience** is the number of the hub's subscribers a send on those channels would
reach now: active, confirmed, and verified on at least one of them. It is what a client
shows before it asks for confirmation. It needs a hub in the path.

**Scheduling at create** stores the blast as `scheduled` in the same write, so a refused
time leaves no draft behind. A body with `scheduledAt` also needs `blasts:schedule`.

**A blast write is sent once.** No client queues one for offline replay or retries it by
itself: a second copy would message everyone it reaches again. When the answer to a send
or a scheduled create is lost, or is a 408 or 5xx, the client reads the list again, says
the outcome is unknown, and closes the form a scheduled blast was written in.

**Refusals a client can tell apart** carry a `code`: `blast_daily_limit` (429, the hub
reached `maxBlastsPerDay`) and `blast_schedule_past` (400, the time has passed).

**Blast content has one shape, in requests and in every response.** `BlastContent` is
either a single message `{ "body": string, "mediaUrl"?: string }` or a record of those
keyed by language code (`{ "en": { "body": … }, "es": { "body": … } }`). The server stores
the message text under `text` internally; that name never crosses the wire, so a client
reads back exactly the field it sent (`blastResponseSchema`, #2572).

#### Blast Settings

```
GET /api/blasts/settings
Auth: Required
Response: BlastSettings

PATCH /api/blasts/settings
Auth: Required
Body: partial BlastSettings
Response: { "ok": true }
```

Hub-scoped: `/api/hubs/:hubId/blasts/*`

