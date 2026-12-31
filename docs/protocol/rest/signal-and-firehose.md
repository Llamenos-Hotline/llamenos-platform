# Llamenos Protocol: REST API: Signal and firehose

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 4.40 Signal Admin

Signal-specific admin routes for identity trust and queue monitoring.

```
GET /api/messaging/signal/identities
Permission: settings:manage-messaging
Query: ?hub=<hubId>
Response: { "identities": SignalIdentityRecord[] }

GET /api/messaging/signal/identities/untrusted
Permission: settings:manage-messaging
Query: ?hub=<hubId>
Response: { "identities": SignalIdentityRecord[] }

POST /api/messaging/signal/identities/trust
Permission: settings:manage-messaging
Body: { "uuid": string, "trustLevel": "trusted"|"untrusted"|"verified", "hubId"?: string }
Response: { "success": boolean }

GET /api/messaging/signal/queue/stats
Permission: settings:manage-messaging
Query: ?hub=<hubId>
Response: SignalQueueStats

GET /api/messaging/signal/queue/dead-letters
Permission: settings:manage-messaging
Query: ?hub=<hubId>
Response: { "deadLetters": unknown[] }

POST /api/messaging/signal/queue/retry/:id
Permission: settings:manage-messaging
Response: { "success": boolean }
```

### 4.41 Firehose

Firehose connection management for inference agents. Hub-scoped and global.

```
GET    /api/firehose
Permission: firehose:read
Response: { "connections": FirehoseConnection[] }

POST   /api/firehose
Permission: firehose:manage
Body: CreateFirehoseConnectionBody
Response: { "connection": FirehoseConnection } (201)

GET    /api/firehose/status
Permission: firehose:read
Response: { "statuses": FirehoseConnectionStatus[] }

GET    /api/firehose/:id
Permission: firehose:read
Response: { "connection": FirehoseConnection }

PATCH  /api/firehose/:id
Permission: firehose:manage
Body: UpdateFirehoseConnectionBody
Response: { "connection": FirehoseConnection }

DELETE /api/firehose/:id
Permission: firehose:manage
Response: { "ok": true }

POST   /api/firehose/:id/activate
Permission: firehose:manage
Response: { "connection": FirehoseConnection }

POST   /api/firehose/:id/pause
Permission: firehose:manage
Response: { "connection": FirehoseConnection }

GET    /api/firehose/:id/buffer
Permission: firehose:read
Response: { "connectionId": string, "bufferSize": number, "agentRunning": boolean, "extractionIntervalSec": number, "bufferTtlDays": number }

DELETE /api/firehose/:id/buffer
Permission: firehose:manage
Response: { "purged": number }

POST   /api/firehose/:id/optout
Permission: firehose:read
Response: { "id": string, "connectionId": string, "userId": string, "optedOutAt": ISO8601 }

DELETE /api/firehose/:id/optout
Permission: firehose:read
Response: { "ok": true }
```

Hub-scoped: `/api/hubs/:hubId/firehose/*`

### 4.42 Signal Notifications

A user registers their Signal **username** (`name.01`), never a phone number (#4281). It is stored by the signal-notifier sidecar, encrypted at rest under a key the app server does not hold. The app server holds an opaque `identifierHash` the sidecar issued under a key only the sidecar has: the app server cannot compute one, and there is no route that hands out a hashing key (#2137).

**Registering a contact** takes three steps, in this order:

1. `POST /api/signal-notification/contact/sidecar-token` returns a token valid for one registration window, and the sidecar's URL.
2. The client sends the username to `POST {sidecarUrl}/api/register-client`, never to the app server, and receives `identifierHash`. Registering the same username twice gives two different hashes.
3. The client sends that hash and the encrypted identifier to `PUT /api/signal-notification/contact`. The app server confirms the hash with the sidecar before storing it, and has the sidecar delete the contact it replaces.

A registration the app server never confirms expires after 15 minutes. The sidecar deletes expired ones every 15 minutes, so one is gone within 30.

**Removing one.** Whenever a contact is replaced or removed, or its owner's account is erased, the app server queues its hash in the same transaction. It asks the sidecar to delete the identifier at once, and if that fails, again until the sidecar has: every few minutes at first, then hourly. A hash is queued before the sidecar is asked to confirm it, too, so a registration that fails half way is cleaned up the same way.

```
GET    /api/signal-notification/contact
Auth: Required
Response: { "identifierHash": hex, "identifierCiphertext": hex, "identifierEnvelope": hex, "verifiedAt"?: ISO8601, "updatedAt": ISO8601 }
Error: 404 if not registered

PUT    /api/signal-notification/contact
Auth: Required
Body: { "identifierHash": hex, "identifierCiphertext": hex, "identifierEnvelope": hex }
Response: { "ok": true }
Error: 409 if the sidecar did not issue the hash, or its registration expired
Error: 502 if the sidecar could not be asked to confirm the hash (the old contact is kept)

POST   /api/signal-notification/contact/sidecar-token
Auth: Required
Response: { "token": string, "sidecarUrl": string }

DELETE /api/signal-notification/contact
Auth: Required
Response: 204 No Content

GET    /api/signal-notification/security-prefs
Auth: Required
Response: SecurityPrefs

PATCH  /api/signal-notification/security-prefs
Auth: Required
Body: SecurityPrefsPatch
Response: SecurityPrefs

POST   /api/signal-notification/digest/run
Permission: system:admin
Body: { "cadence"?: "daily"|"weekly" }
Response: DigestResult
```

**Sidecar routes** (`signal-notifier/`, not the app server). `register-client` is authorised by the token above; the others take the bearer token the app server shares with the sidecar.

```
POST   {sidecar}/api/register-client
Body: { "token": string, "plaintextIdentifier": username }
Response: { "ok": true, "identifierHash": hex }
Error: 400 if it is not a Signal username

POST   {sidecar}/api/confirm/:hash
Response: { "ok": true }
Error: 404 if the hash is unknown

POST   {sidecar}/api/match
Body: { "identifier": username, "candidates": identifierHash[] }
Response: { "identifierHash": hex | null }
Rate limit: 60/min in total, whoever asks. Every answer is audited, without the identifier.
```

`match` exists for account recovery (§4.50), which starts from a username somebody typed.

**What a username is.** 3 to 32 ASCII letters, digits and underscores, not starting with a digit; a dot; then at least two digits, with a leading zero only in `01` to `09`. Signal compares usernames without regard to case, so the sidecar stores and compares them in lower case. It also drops a leading `@`. The rule is `SIGNAL_USERNAME_PATTERN` in `packages/protocol/schemas/signal-username.ts`, and `signal-notifier/src/username.ts` holds the same one. It applies wherever a user gives us someone to message on Signal: here, in account recovery (§4.50), in a subscriber import (§4.14) and in `notify-contacts`. People who message or call the hotline are not affected.

