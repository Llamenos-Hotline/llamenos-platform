# Llamenos Protocol: REST API: WebRTC, device provisioning, webhooks and health

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 4.18 In-app audio

In-app audio is carried by the hub's own SIP edge, not by a provider browser
SDK. There is no provider-WebRTC path: the `GET /api/telephony/webrtc-token` and
`GET /api/telephony/webrtc-status` routes, and the `webrtcEnabled`, `apiKeySid`,
`apiKeySecret` and `twimlAppSid` provider settings they read, were removed
(#3441). They answer `404`, and a provider config or `provider-setup/configure`
request naming one of those settings is refused with `400`. A server strips them
from any stored provider config at startup.

#### SIP identity for in-app calling (self-hosted Asterisk)

The per-volunteer SIP identity the desktop, iOS and Android clients register
with to receive in-app calls through the hub's SIP edge. Issued only when the
hub's provider is the self-hosted Asterisk; every other provider is refused.
Schema: `sipTokenResponseSchema` (`packages/protocol/schemas/webrtc.ts`).

```
GET /api/telephony/sip-status
Auth: Required
Response: { "available": boolean, "provider": "asterisk"|null }

GET /api/telephony/sip-token
Auth: Required (device session token)
Response 200:
{
  "provider": "asterisk",
  "sip": {
    "domain": "<SIP edge domain>",
    "transport": "tls" | "tcp" | "udp",
    "username": "vol_<pubkey16>",
    "password": "<per-endpoint derived secret>",
    "iceServers": [ { "url": "stun:<host>:3478" },
                    { "url": "turn:<host>:3478?transport=udp", "username": "<expiry>:vol_<pubkey16>", "credential": "<base64>" } ],
    "mediaEncryption": "dtls-srtp" | "srtp" | "zrtp" | "none",
    "tlsTrustAnchorPem": "-----BEGIN CERTIFICATE-----…"   // optional
  }
}
Errors: 400 call preference is phone-only
        403 no hub membership, or the identity was revoked
        503 the registrar is unreachable (the server refuses to issue a credential that cannot register)
```

Semantics:

- The identity is **per volunteer, not per hub**: one registration carries
  calls for every hub the volunteer is on shift for. Which hub a call belongs to
  travels on the relay channel (`call:ring`), never in SIP.
- `iceServers[].url` is singular, in the RFC 7064/7065 `scheme:host:port[?transport=…]`
  form. TURN entries carry RFC 8489 time-limited credentials (TTL 3600 s);
  clients re-fetch at about 80% of the TTL. Re-issuance is idempotent: the same
  identity and secret until revoked.
- Clients follow **only** `transport: "tls"` and `mediaEncryption: "dtls-srtp"`.
  The schema still admits the other values; a client treats them as a server
  misconfiguration to surface, never as something to follow.
- `tlsTrustAnchorPem` absent means "verify against the client's trust store". It
  never means "do not verify". When present it replaces, rather than extends,
  the client's trust store for the SIP edge.
- The credential is a secret on the client: the desktop shell fetches and holds
  it in its Rust process and never passes it to the webview (the in-app audio
  spec §1.4); no client writes it to disk.
- Registration expiry: the endpoint is meant to bound a binding to 600 s
  (`REGISTRATION_MAX_EXPIRY_SECONDS`), and the desktop client never asks for more.

### 4.19 Device Provisioning

These are the endpoints the deployed server implements today (`apps/worker/routes/provisioning.ts`). Section 6 specifies the full linking ceremony and marks, per subsection, which parts are in force and which are specified but not yet implemented; §6.14 is the authoritative conformance matrix.

```
POST /api/provision/rooms
Auth: None (new device has no auth)
Body: { "ephemeralPubkey": string }   // hex(ePK), 32-byte X25519 pubkey (64 hex chars)
                                      // server-side validation is min-length 60 only
Response: { "roomId": "uuid", "token": "random_string" }   // token = 16 random bytes, 128 bits

GET /api/provision/rooms/:id?token=<token>
Auth: None (token is the room's access control)
Response, 200, one of:
  { "status": "waiting", "ephemeralPubkey": hex64 }
  { "status": "ready",   "ephemeralPubkey": hex64,
    "encryptedNsec": string,          // §6.7.2 bundle payload, hex186
    "primaryPubkey": hex64 }          // primary Ed25519 signing pubkey
  { "status": "expired" }             // status only; the row is deleted
Room not found: 404.  Wrong token: 403.
Per-room cap: 3 token presentations per room per 10 minutes → 429 + Retry-After.
A "ready" read consumes the room (atomic DELETE … RETURNING); it is single-use.

POST /api/provision/rooms/:id/payload
Auth: Required (primary device must be authenticated)
Body: {
  "token": string,
  "encryptedNsec": string,   // hex(nonce||ct||tag), §6.7.2 — hex186
  "primaryPubkey": string    // primary Ed25519 signing pubkey, hex64
}
Response: { "ok": true }
Room not found: 404.  Wrong token: 403.  Room expired: 410.
```

Field-length validation: the Zod schemas in `packages/protocol/schemas/provisioning.ts`
(`createRoomBodySchema`, `roomPayloadBodySchema`, `provisionRoomResponseSchema`,
`provisionRoomStatusResponseSchema`) enforce only minimum lengths today
(`ephemeralPubkey` ≥ 60 chars; `token`, `encryptedNsec`, `primaryPubkey` ≥ 1).
The exact-length rules in §6.8 are a client-side obligation, not a server guarantee.

The server relays ciphertext only: it cannot decrypt the payload or compute the SAS,
and it stores `encryptedNsec` as an opaque column.

> **Not implemented.** §6.3/§6.8 specify a `POST /api/provision/rooms/:id/claim` step and
> a `primaryClaim` field on the GET response — the primary's signed, per-room ephemeral
> X25519 key (§6.3.1). Neither exists in the server, the database schema, or any client —
> see §6.14. Do not build against them until they land.

### 4.20 Telephony Webhooks

These endpoints are called by telephony providers (Twilio, SignalWire, etc.), not by clients. Each request is validated by the provider's webhook signature, not Llamenos auth. Hub routing is via `?hub=<hubId>` query parameter — except `/call-recording`, whose callback carries none: its hub is resolved from the call (`active_calls`, then `call_records`), and its signature is validated with THAT hub's adapter, the one its recording is then fetched and deleted through (#2309). `/call-status` and `/user-answer` carry none either, and their hub is resolved from the leg's opaque `callToken` ONLY: a status callback with no usable token is answered `200` and acted on not at all — the call SID is never taken from the query, because Plivo's signature leaves the query out and Bandwidth's Basic auth binds no part of the request (#2627). Query values other than an allowlist (`hub`, `lang`, `forceLang`, `auto`, `round`) are never written to the log.

```
POST /api/telephony/incoming
POST /api/telephony/language-selected
POST /api/telephony/captcha
POST /api/telephony/user-answer
POST /api/telephony/call-status
POST /api/telephony/wait-music  (also GET)
POST /api/telephony/queue-exit
POST /api/telephony/voicemail-complete
POST /api/telephony/call-recording
POST /api/telephony/voicemail-recording
```

### 4.21 Messaging Webhooks

These endpoints are called by messaging providers. Each adapter validates its own webhook signature.

```
GET  /api/messaging/whatsapp/webhook    (Meta webhook verification)
GET  /api/messaging/rcs/webhook         (Google RBM webhook verification)
POST /api/messaging/:channel/webhook?hub=<hubId>
// channel: sms | whatsapp | signal | telegram | rcs
```

`?hub=` is required on the inbound messaging webhook. After the signature check, a message whose URL names no hub gets `400`, and one that names a hub that does not exist gets `404`. Neither is stored (#2395).

The messaging settings are deployment-wide, and most providers do not sign the URL, so the hub it names is confirmed before anything is stored (#3938). Only instance authority (`system:manage-hubs`) settles it; a hub's channel switches turn its channel off and are not read for this. The first rule that applies decides:

1. **The signature covers the URL** (Twilio, SignalWire, and WhatsApp through Twilio): the URL's hub stands.
2. **The receiving number is a hub's** (Vonage and Plivo `To`, WhatsApp `display_phone_number`, Signal `account`): that hub. Only a number an instance administrator declared counts, not one a hub's own administrator declared or provisioned.
3. **The channel is assigned to a hub** (`PUT /api/provider-setup/numbers` with `channels`): that hub.
4. **The deployment has one active hub:** that hub.

A message for another hub gets `403`. If no rule names an active hub, it gets `503` with `Retry-After`; a STOP is still recorded, because opt-outs apply to the deployment-wide sender.

The delivery's replay slot is claimed in the transaction that stores the message. Any answer other than `200` therefore leaves the provider's retry to be processed in full, and simultaneous copies of one delivery store one message.

### 4.22 Development / Test (Development Environment Only)

```
POST /api/test-reset            (full reset, requires X-Test-Secret header)
POST /api/test-reset-no-admin   (reset without admin)
POST /api/test-reset-records    (light reset, preserves identity/settings)
```

### 4.23 Health Probes

Kubernetes health probes. No auth required.

```
GET /api/health
Response: { "status": "ok" | "degraded", "checks": { postgres, storage, relay, sipBridge }, "version": string }

GET /api/health/live
Response: { "status": "ok", "eventLoopLagMs": number, "heapUsedMb": number }

GET /api/health/ready
Response: { "status": "ok" | "degraded", "checks": { postgres, storage, relay, sipBridge }, "version": string }
```

