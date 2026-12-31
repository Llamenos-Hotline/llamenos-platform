# Llamenos Protocol: REST API: conversations, reports and bans

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 4.9 Conversations

Conversations are served **only** under `/api/hubs/:hubId/conversations` (#2381). There is no unscoped `/api/conversations`: a conversation belongs to one hub, and every read and write below is bounded by the caller's permissions in that hub. The waiting queue in the list is limited to the channels the caller may claim there (`conversations:claim-<channel>` / `claim-any`); a caller who may claim no channel sees no waiting conversation.

```
GET /api/hubs/:hubId/conversations?status=&channel=&assignedTo=&contactHash=&page=1&limit=50
Auth: Required (hub member). conversations:read-all sees all; otherwise own + the claimable waiting queue
Response: { "conversations": Conversation[], "total": number, "page": number, "limit": number }
// Reports are never listed here (§4.10).

GET /api/hubs/:hubId/conversations/stats
Permission: conversations:read-assigned
Response: { "total": number, "active": number, "waiting": number, "closed": number, "today": number }

GET /api/hubs/:hubId/conversations/load
Permission: conversations:read-all
Response: { "loads": { [pubkey: string]: number } }

GET /api/hubs/:hubId/conversations/:id
Auth: Required: a thread reader (below)
Response: Conversation

GET /api/hubs/:hubId/conversations/:id/messages?page=1&limit=50
Auth: Required: a thread reader (below)
Response: { "messages": ConversationMessage[], "total": number, "page": number, "limit": number }  // newest first

// A thread reader: conversations:read-all, the assignee, or -- while the conversation waits -- a member
// who may claim its channel (the claim gates below). Anyone else is 403. The same rule gates
// GET /:id, /messages and /thread-keys, and the list shows exactly the conversations it admits.
// A report (§4.10) that is addressed here is gated by the report permissions instead: reports:read-all,
// reports:read-assigned when assigned, or its author. A channel permission never admits one.

GET /api/hubs/:hubId/conversations/:id/thread-keys
Auth: Required: a thread reader
Response: { "generations": ThreadGeneration[] }  // every generation, in order

POST /api/hubs/:hubId/conversations/:id/thread-keys
Auth: Required: a thread reader
Body: { "generation": ThreadGeneration }  // the next one, minted and signed by this device
Response: { "ok": true } (201)
Error: 400 { "error", "code" } -- the record or its readers are refused; nothing is stored:
           thread_mismatch (it names another thread) | thread_admins_omitted (the readers, or the
           thread-key tier's headers, leave out admins) | the crate's closed rejection code (the record
           does not verify, e.g. thread_unauthorised_signer, or its signer is no longer entitled:
           thread_signer_revoked) | reader_not_declared (a header for anyone but the reader groups, or two
           for one of them) | stale_epoch (not one header per reader group at its current epoch) |
           unknown_group (the chain declares no such reader group)
       403 record.signerUser is not the caller
       409 { "code": "thread_generation_conflict" } -- not the next generation: re-read, then adopt or re-mint
       409 { "code": "no_hub_chain" | "hub_shredded" }
       409 the conversation is a report (it has no thread key)
// The reader groups (§2.7): the assignee's user group and `admins` once assigned, otherwise the
// channel's responders group and `admins`. Publishes `conversation:thread-key` { conversationId, gen }.

POST /api/hubs/:hubId/conversations/:id/messages
Permission: conversations:send or conversations:send-any
Body: {
  "id"?: uuid,                    // required with `sealed`: the content AAD binds it
  "sealed"?: SealedTier,          // the `message` tier (6); required on the web channel
  "plaintextForSending"?: string, // required on external channels; sent via the adapter, then discarded
  "body"?: string,                // alias for plaintextForSending
  "externalId"?: string           // provider message id; simulation and test flows
}
Response: ConversationMessage (201)
Error: 422 { "code": "plaintext_for_sending_required" } -- external channel without plaintext
       400 { "code": "sealed_required" } -- web channel without `sealed`
       400 { "code": "id_required" } -- `sealed` without `id`
       400 { "error", "code" } -- `sealed` does not reach exactly the thread's readers: it carries neither
           the one header of the thread's current generation, while that generation still serves them,
           nor exactly one header per reader group at that group's current epoch. The code is
           thread_stale | reader_not_declared | stale_epoch | unknown_group | tier_mismatch
       400 { "error", "code" } -- without `sealed`, the server cannot seal to those readers (the crate's
           closed rejection code)
       409 { "code": "no_hub_chain" | "hub_shredded" }
// Nothing is sent or stored on a refusal. Without `sealed` (external channels) the server seals the
// plaintext to the same readers (§2.7) and discards it. A send the provider does not accept is still
// 201, stored with `status: "failed"` and `failureReason`.
// `failureReason` is never a provider's error text (it can quote the recipient or the message). It is
// a fixed code, optionally followed by `:` and the provider's error number (else the HTTP status of
// its answer): provider-rejected | provider-unreachable | delivery-failed | media-unavailable |
// invalid-recipient | recipient-unresolved | recipient-suppressed | opt-out-unknown | rate-limited | not-configured |
// send-failed. Blast deliveries and the Signal retry queue store the same codes.
// `sealed` is checked before the carrier is handed anything and again when the message is stored. If a
// claim, transfer or rotation stales it in between, an external-channel reply has already gone to the
// carrier, so it is stored under the server's seal of `plaintextForSending` instead (201): the contact
// never holds a reply the thread does not record. A web reply is never transmitted, so its refusal
// stands and nothing is stored.

PATCH /api/hubs/:hubId/conversations/:id
Permission: conversations:update or assigned volunteer
Body: { "status"?: "waiting" | "active" | "closed", "assignedTo"?: pubkey | null, "metadata"?: ConversationMetadata }
Response: Conversation
Error: 400 { "code": "conversation_type_immutable" } -- `metadata.type` is fixed at creation
       409 assignee_erased | assignee_not_member | assignee_has_no_user_group |
           assignee_cannot_read_channel (see claim)
// `metadata` is merged. Assigning a waiting conversation without naming a `status` makes it active.

POST /api/hubs/:hubId/conversations/:id/claim
Permission: conversations:claim-<channel> or conversations:claim-any, with messaging enabled for the
            caller and the channel among their supported channels, when they have set any. A channel with no
            claim permission (Telegram) takes claim-any and the admin minimum (§7.7)
Response: Conversation
Error: 403 "No permission to claim this channel type"
       409 "Conversation is not in waiting state"
       409 { "code" }: the claimant cannot read a claimed thread (§2.7):
           assignee_erased | assignee_not_member |
           assignee_has_no_user_group -- their app has made no user-group epoch, or none since they
           last left the hub; it does when they next open it
           assignee_cannot_read_channel -- the channel has no responders group (Telegram), so only a
           member of the hub's `admins` group can read what arrived before the claim
```

Message and thread-key shapes (`packages/protocol/schemas/conversations.ts`, `sealed.ts`). Every byte string is lowercase hex; sizes below are in bytes. The AADs, labels and checks are in §2.7 and the wire spec it names.

```
ConversationMessage = {
  "id", "conversationId", "createdAt": string,
  "cryptoFormat": int,            // 2: a conversation's message; 1: a report's (§4.10)
  "encryptedContent": hex,        // format 2: the `message` tier's blob
  "headers": SealedHeader[],      // format 2: what opens the blob; empty for format 1
  "readerEnvelopes": RecipientEnvelope[],  // format 1 only; empty for format 2
  "direction"?: "inbound" | "outbound", "authorPubkey"?, "status"?, "failureReason"?, "externalId"?,
  "hasAttachments"?: bool, "attachmentIds"?: string[], "deliveredAt"?, "readAt"?, "retryCount"?: int
}

SealedTier = {
  "tier": 1..7,                   // 5 thread-key, 6 message
  "blob": hex,                    // u16be(format) ‖ nonce ‖ ct ‖ tag; exactly 2 + 12 + 2^k + 16 bytes (k ≥ 9), else 400 with a `padding_bucket` detail
  "headers": SealedHeader[]       // at least one
}

SealedHeader = {
  "tier": 1..7,
  "hk": 1 | 2,                    // header kind: 1 a group epoch; 2 a thread key (epoch = its generation)
  "rid": hex (16), "epoch": int,  // the group id and epoch, or the thread's rid and generation
  "head": { "seq": int, "hash": hex (32) },  // hub chain head it was sealed against
  "enc": hex (1120), "ct": hex (48)
}

ThreadGeneration = {
  "record": { "thread": string, "gen": int, "format": 2, "pk": hex (1216),
              "signer": hex (32) | null, "signerUser": hex (32) | null,
              "head": { "seq": int, "hash": hex (32) } | null,           // hub head it was minted at
              "signerUserHead": { "seq": int, "hash": hex (32) } | null, // signer's user head then
              "readers": hex (16)[] | null,  // signed reader set: the groups the tier is sealed to, sorted (#4035)
              "sig": hex (64) | null },
              // the last six are null only at generation 1, which the server mints
  "sealed": SealedTier            // the generation's secret, the `thread-key` tier (5)
}
```

Hub-scoped: `/api/hubs/:hubId/conversations/*`

### 4.10 Reports

Reports are a specialized type of conversation with `metadata.type = "report"`.

```
GET /api/hubs/:hubId/reports?status=&category=&conversionEnabled=&conversionStatus=&page=1&limit=50
Permission: reports:read-all, reports:read-assigned, or reports:read-own
Response: { "conversations": Conversation[], "total": number }  // limit is capped at 100
// `conversionEnabled` (the triage queue) needs reports:read-all.

POST /api/hubs/:hubId/reports
Permission: reports:create
Body: {
  "title": string,
  "category"?: string,
  "reportTypeId"?: string,
  "encryptedContent": hex,
  "readerEnvelopes": RecipientEnvelope[]  // at least one, including an admin reader (§4.15)
}
Response: Conversation (201)

GET /api/hubs/:hubId/reports/:id
Permission: reports:read-all, reports:read-assigned (if assigned), or own report
Response: Conversation (with metadata.type = "report")

GET /api/hubs/:hubId/reports/:id/messages?page=1&limit=50
Auth: Required (access-checked)
Response: { "messages": ConversationMessage[], "total": number }  // cryptoFormat 1; limit up to 200

POST /api/hubs/:hubId/reports/:id/messages
Permission: reports:send-message, reports:send-message-own (own report), or assigned
Body: {
  "encryptedContent": hex,
  "readerEnvelopes": RecipientEnvelope[],  // at least one, including an admin reader (§4.15)
  "attachmentIds"?: uuid[]                 // up to 32 completed files of this report
}
Response: ConversationMessage (cryptoFormat 1)
// Reports are not ported to format 2: their messages are still opened through `readerEnvelopes`.
// Publishes {"type": "message:new", "conversationId", "report": true}: an admin client re-wraps
// the message for the report's assignee (§2.4.1).

POST /api/hubs/:hubId/reports/:id/assign
Permission: reports:assign
Body: { "assignedTo": "pubkey_hex" }
Response: Conversation
// Publishes {"type": "conversation:assigned", "conversationId", "assignedTo", "report": true}.
// The report's existing messages are not yet readable by the assignee: an admin client
// re-wraps them (below, and §2.4.1).

GET /api/hubs/:hubId/reports/:id/assignee-envelopes
Permission: reports:read-all AND reports:assign
Response: { "assignedTo": pubkey | null,
            "recipients": [{ "pubkey", "keySetAt", "confirmed" }],
            "messages": [{ "id", "createdAt", "readerEnvelopes", "missingRecipients" }] }
// Format-1 messages the assignee's devices hold no envelope for; at most 200, oldest first.
// 404 if the id is not a report of this hub (a conversation thread is never re-wrapped).

POST /api/hubs/:hubId/reports/:id/assignee-envelopes
Permission: reports:read-all AND reports:assign
Body: { "envelopes": [{ "messageId", "envelope": RecipientEnvelope }] }   // 1..1000
Response: { "added": number }
// Append-only, all-or-nothing. 400: an envelope names a key that is not a registered device
// key of the CURRENT assignee, or one the history gate withholds (§2.4.1 "Trust"). 404: not a
// report of this hub, or a message not in it. 409: no assignee, a message with no readers, or a
// message that is not format 1. First write wins for a recipient that already has an envelope.

PATCH /api/hubs/:hubId/reports/:id
Permission: reports:update
Body: { "status"?: "waiting" | "active" | "closed", "conversionStatus"?: "pending" | "in_progress" | "completed" }
Response: Conversation

GET /api/hubs/:hubId/reports/categories      // deprecated: use /types
Permission: reports:create
Response: { "categories": string[] }

GET /api/hubs/:hubId/reports/types
Auth: Required (hub member)
Response: { "reportTypes": ReportType[] }    // archived types only with settings:manage-fields

GET /api/hubs/:hubId/reports/:id/files
Auth: Required (access-checked)
Response: { "files": FileRecord[] }

GET /api/hubs/:hubId/reports/:id/records
Permission: cases:read-all, cases:read-assigned, or cases:read-own
Response: { "records": [{ "reportId", "caseId", "linkedAt", "linkedBy", "encryptedNotes"? }], "total": number }

POST /api/hubs/:hubId/reports/:id/records
Permission: cases:link
Body: { "caseId": string }
Response: { "ok": true } (201; 409 if already linked)

DELETE /api/hubs/:hubId/reports/:id/records/:caseId
Permission: cases:link
Response: { "ok": true }
```

Hub-only: there is no unscoped `/api/reports` (#2395). `metadata.reportTitle` and `metadata.reportCategory` are stored as the client sends them, so the server can read them.

### 4.11 Bans

```
POST /api/hubs/:hubId/bans
Permission: bans:create
Body: { "phone": string (E.164), "encryptedReason"?: SealedShiftField }   // §2.20; a plaintext "reason" is refused (400)
Response: { "ban": BanEntry }

GET /api/hubs/:hubId/bans
Permission: bans:read
Response: { "bans": BanEntry[], "reentries": BanReentry[] }  // reentries: §2.10

// BanEntry = { "phoneHash": string, "encryptedReason": SealedShiftField | null, "bannedBy": string, "bannedAt": string }
// phoneHash is the §2.10 banHash for the hub: an opaque unban handle. No number, masked or not.

POST /api/hubs/:hubId/bans/bulk
Permission: bans:bulk-create
Body: { "phones": string[] (E.164, 1..500), "encryptedReason"?: SealedShiftField }   // one sealed reason for the whole batch (§2.20)
Response: { "count": number }

DELETE /api/hubs/:hubId/bans/reentries/:id
Permission: bans:delete
Response: { "ok": true } (404 if unknown)

DELETE /api/hubs/:hubId/bans/:phoneHash
Permission: bans:delete
Response: { "ok": true }
// :phoneHash is the 128-hex handle from GET /api/hubs/:hubId/bans. Anything else, a number included,
// is refused (400); a handle that names no ban is 404.
```

Hub-only: there is no unscoped `/api/bans` (#2463). It used to serve the platform list behind the hub permissions, so a missing hub meant "every hub". The platform list is §4.47, `/api/admin/bans`.

