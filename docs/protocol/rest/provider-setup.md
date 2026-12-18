# Llamenos Protocol: REST API: provider setup and templates

> Part of the [Llamenos Interoperability Protocol](../PROTOCOL.md). Section numbers are stable identifiers; the index maps each one to its file.

### 4.43 Provider Setup

Telephony provider OAuth, configuration, and number management.

```
POST /api/provider-setup/oauth/start
Permission: telephony:manage-providers
Body: { "provider": string, "redirectUrl": string }
Response: { "authUrl": string, "stateId": string, "expiresAt": ISO8601 }

POST /api/provider-setup/oauth/callback
Auth: None (state token is proof)
Body: { "code"?: string, "state"?: string, "error"?: string }
Response: 302 Redirect or JSON { "redirectUrl": string }

GET  /api/provider-setup/oauth/callback
Auth: None
Query: ?code=&state=&error=
Response: 302 Redirect or JSON { "redirectUrl": string }

GET  /api/provider-setup/oauth/status/:state
Permission: telephony:manage-providers
Response: OAuthFlowState

POST /api/provider-setup/configure
Permission: telephony:manage-providers
Body: { "provider": string, "credentials"?: object, "phoneNumber"?: string, "hubId"?: string }
Response: { "ok": true }

POST /api/provider-setup/test
Permission: telephony:manage-providers
Body: { "provider": string, "hubId"?: string }
Response: { "connected": boolean, "latencyMs": number, "accountName"?: string, "error"?: string }

GET  /api/provider-setup/status/:provider
Permission: telephony:view-providers
Response: ProviderStatus

GET  /api/provider-setup/phone-numbers
Permission: telephony:view-numbers
Query: ?provider=&hubId=
Response: { "numbers": OwnedNumber[] }

POST /api/provider-setup/phone-numbers/search
Permission: telephony:manage-numbers
Body: NumberSearchQuery
Response: { "numbers": AvailableNumber[] }
Rate limit: 5/min

POST /api/provider-setup/phone-numbers/provision
Permission: telephony:manage-numbers
Body: NumberProvisionRequest
Response: { ...OwnedNumber, "webhookWarning"?: string }
Rate limit: 1/min

POST /api/provider-setup/configure-webhooks
Permission: telephony:manage-providers
Body: { "provider": string, "numberId": string, "enableSms"?: boolean, "hubId"?: string }
Response: { "ok": true }

POST /api/provider-setup/create-sip-trunk
Permission: telephony:manage-providers (a hosted provider's trunk — the hub's own account);
            system:manage-instance, held globally, for provider "asterisk" (below)
Body: { "provider": string, "domain": string, "username"?: string, "password"?: string, "inboundMatch"?: string[], "hubId"?: string }
Response: { "sipProvider": string, "sipUsername"?: string, "trunkSid"?: string, "connectionId"?: string }
```

The server generates no SIP credentials and returns no password: the carrier issues them and
the operator supplies them, to the self-hosted PBX only.

**Hosted providers** (`twilio`, `telnyx`) take `domain` as the operator's **PBX** — a host name
or IPv4 address with an optional `:port` — and point the provider's calls at it: a Twilio
Elastic SIP trunk with that origination URI (`trunkSid`), or a Telnyx FQDN connection (host
name) or IP connection (IPv4) holding that address (`connectionId`). `username`, `password` and
`inboundMatch` are refused (`400`). Assigning phone numbers to the trunk, and setting up calls
from the PBX back out through the provider, are done in the provider's own console.

**FreeSWITCH** has no `sipTrunks` capability: its gateway is a file on the FreeSWITCH host
(`docs/QUICKSTART.md`).

The self-hosted PBX has ONE trunk (fixed ids `trunk` / `trunk-auth`) for every hub, and it
routes volunteer ringing (`PJSIP/<volunteer phone>@trunk`), so whoever sets its carrier host
decides where every volunteer's number is sent. It is therefore a platform control: a request
for `"provider": "asterisk"` needs `system:manage-instance` as a **global** permission, is
refused (`403`) for a hub provider administrator, is refused (`400`) under a hub path or with a
`hubId`, and is written to the PBX **the deployment declared** — `ARI_REST_URL`, `ARI_USERNAME`
and `ARI_PASSWORD` on the server's environment, the same three the sip-bridge reads — never to an
endpoint a request names. A deployment that declares none answers `503`. Each success is audited
as `sipTrunkProvisioned` (carrier host only, never its credentials).
`POST /api/provider-setup/configure` for `asterisk` likewise refuses `ariUrl`, `ariUsername` and
`ariPassword` (`400`): the ARI endpoint is no longer provider configuration.

For a self-hosted Asterisk, `domain` is the carrier's SIP host and `username` + `password`
(both or neither) make it a registration trunk. `inboundMatch` lists the **carrier's own
source addresses** (IPv4, IPv4 CIDR with a prefix of `/8` or longer, or hostnames) and
is **the SIP edge's allowlist**: the edge (Kamailio) is where the carrier is
authenticated. The same call that writes the trunk on the PBX stores the list in
the app, and the edge pulls it from `GET /internal/sip-edge/carrier-sources`
(bearer `SIP_EDGE_TOKEN`; the reverse proxy answers `404` for `/internal` from
outside); there is no second list to configure. The PBX does not use the addresses —
it identifies the trunk by the `X-Llamenos-Trunk` header the edge stamps on a request
from a listed address, whose value is `<trunk id>.<SIP_TRUNK_HEADER_SECRET>`, and by
nothing else — not by source address, not by a From user, and not by a registration's
`line` (a registration trunk sets none; its calls are identified like any carrier's, so
the edge must list the carrier's addresses for a registration trunk too). The server
refuses an entry that names the edge or the PBX, a loopback or unspecified address, or
a network wider than `/8`: listing any of them would make everything that reaches the
edge the carrier.

```
GET  /api/provider-setup/sip-trunk
Permission: telephony:view-providers (a hosted provider's trunk — the hub's own account);
            system:manage-instance, held globally, for provider "asterisk"
Query: ?provider=&hubId=
Response: { "provisioned": boolean, "domain"?: string, "authentication"?: "ip"|"registration", "username"?: string, "carrier"?: "reachable"|"unreachable"|"unknown" }
```

Reading the PBX's trunk back names the operator's carrier host and account username, so
`provider=asterisk` is held to the same rule as writing it: `403` without a global
`system:manage-instance`, `400` under a hub path or with a `hubId`. It is read from the PBX the
deployment declared, whether or not any provider configuration has been saved. The password is
never returned.

```

// Signal Bridge Registration
POST /api/provider-setup/signal/register
Permission: messaging:manage-signal
Body: { "bridgeUrl": string, "phoneNumber": string, "method"?: "sms"|"voice", "hubId"?: string }
Response: SignalRegistration

GET  /api/provider-setup/signal/status
Permission: messaging:manage-signal
Query: ?hubId=&registrationId=
Response: SignalRegistration

POST /api/provider-setup/signal/verify
Permission: messaging:manage-signal
Body: { "registrationId": string, "code": string }
Response: SignalRegistration  // a rejected code is a 200 with status "verifying" (or "failed" on the third miss)
Rate limit: 5/min

// SignalRegistration: { id, hubId, method: "sms"|"voice",
//   status: "idle"|"pending"|"verifying"|"complete"|"failed",
//   phoneNumberMasked: string  // "****" + last 4 digits — the raw number never leaves the server
//   attempts: number, error: string|null, expiresAt: string|null, createdAt, updatedAt }
// State machine: idle -> pending -> verifying -> complete; pending -> complete (SMS auto-confirmed);
// pending|verifying -> failed (10-minute expiry, or the third wrong code). complete/failed are terminal.
// Clients poll only while "pending"; "verifying" waits on the admin's code.

DELETE /api/provider-setup/signal/unregister
Permission: messaging:manage-signal
Query: ?registrationId=
Response: { "ok": true }

GET  /api/provider-setup/signal/account
Permission: messaging:manage-signal
Query: ?registrationId=
Response: SignalAccountInfo

// A2P Registration
POST /api/provider-setup/a2p/brand
Permission: telephony:manage-a2p
Body: { "providerType"?: string, "brandInfo": object, "hubId"?: string }
Response: A2pRegistration

POST /api/provider-setup/a2p/campaign
Permission: telephony:manage-a2p
Body: { "registrationId": string, "campaignInfo": object }
Response: A2pRegistration

GET  /api/provider-setup/a2p/status
Permission: telephony:manage-a2p
Query: ?hubId=&registrationId=
Response: A2pRegistrationStatus

POST /api/provider-setup/a2p/skip
Permission: telephony:manage-a2p
Body: { "providerType"?: string, "hubId"?: string }
Response: A2pRegistrationStatus
```

Hub-scoped: `/api/hubs/:hubId/provider-setup/*`

### 4.44 Provider Templates

Reusable provider configuration templates. Super-admin only for writes.

```
GET    /api/provider-templates
Permission: telephony:view-providers
Response: { "templates": ProviderTemplate[] }

GET    /api/provider-templates/:id
Permission: telephony:view-providers
Response: { "template": ProviderTemplate }

POST   /api/provider-templates
Permission: system:manage-instance
Body: CreateProviderTemplateBody
Response: { "template": ProviderTemplate } (201)
Rate limit: 5/min

PUT    /api/provider-templates/:id
Permission: system:manage-instance
Body: UpdateProviderTemplateBody
Response: { "template": ProviderTemplate }

DELETE /api/provider-templates/:id
Permission: system:manage-instance
Response: { "ok": true }
```

