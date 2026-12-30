---
title: Getting Started
description: Deploy your own Llamenos hotline in minutes.
nav:
  section: setup
  order: 2
---

Get a Llamenos hotline running locally or on a server. Only Docker is required — no Node.js, Bun, or other runtimes needed on the host.

## How it works

When someone calls your hotline number, Llamenos routes the call to all on-shift users simultaneously. The first user to answer gets connected, and the others stop ringing. After the call ends, the user can save encrypted notes about the conversation.

![Call Routing](/diagrams/call-routing.svg)

The same routing applies to SMS, WhatsApp, Signal, and other messaging channels — they appear in a unified **Conversations** view.

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) with Docker Compose v2
- `openssl` (pre-installed on most Linux and macOS systems)
- Git

## Quick start

```bash
git clone https://github.com/Llamenos-Hotline/llamenos-platform.git
cd llamenos-platform/deploy/docker
bash first-run.sh
```

This generates all required secrets, builds the application, and starts the services. Once complete, visit **http://localhost:8000** and follow the setup wizard:

1. **Create your admin account** — set a display name and your PIN
2. **Name your hotline** — set the display name shown in the app
3. **Choose channels** — enable Voice, SMS, WhatsApp, Signal, and/or Reports
4. **Configure providers** — enter credentials for each enabled channel
5. **Review and finish**

## Production deployment

For a server with a real domain and automatic TLS:

```bash
cd llamenos-platform/deploy/docker
bash first-run.sh --secrets-only
# Edit .env: set DOMAIN, ACME_EMAIL, WEBHOOK_BASE_URL, ADMIN_PUBKEY and ADMIN_DECRYPTION_PUBKEY
docker compose -f docker-compose.yml -f docker-compose.production.yml up -d
```

Caddy automatically provisions Let's Encrypt TLS certificates. Make sure ports 80 and 443 are open. The production Docker Compose overlay adds TLS, log rotation, and resource limits.

See the [Docker Compose deployment guide](/docs/deploy/docker) for full details on server hardening, backups, monitoring, and optional services.

## Core services

The Docker setup starts these core services:

| Service | Purpose | Port |
|---------|---------|------|
| **app** | Llamenos application (Bun) | 3000 (internal) |
| **postgres** | PostgreSQL database | 5432 (internal) |
| **caddy** | Reverse proxy + automatic TLS | 8000 (local), 80/443 (production) |
| **RustFS** | S3-compatible file storage | 9000 (internal) |

Optional profiles add: the signal-notifier sidecar (`signal`), Asterisk with the sip-bridge (`asterisk`), the Kamailio SIP edge and CoTURN (`telephony`), the ntfy push broker (`push`), server-side Whisper (`transcription`) and GlitchTip error tracking (`monitoring`).

## Health probes

The app exposes two health endpoints used by Docker health checks and Kubernetes probes:

- `GET /api/health/ready` — returns 200 when the app is ready to serve traffic (DB connected, migrations applied)
- `GET /api/health/live` — returns 200 when the app process is alive

## Configure webhooks

After deploying, point your telephony provider's webhooks to your deployment URL:

| Webhook | URL |
|---------|-----|
| Voice (incoming) | `https://your-domain/api/telephony/incoming` |
| Voice (status) | `https://your-domain/api/telephony/call-status` |
| SMS | `https://your-domain/api/messaging/sms/webhook?hub=<hubId>` |
| WhatsApp | `https://your-domain/api/messaging/whatsapp/webhook?hub=<hubId>` |
| Signal | Set on the signal-cli bridge, with the channel's secret — see [Signal setup](/docs/deploy/providers/signal) |

### Which hub a message belongs to

> **Upgrading a server with two or more hubs: do this right after you upgrade.** Until you do, an inbound message on a channel, or to a number, that no hub has been given is refused with `503`. This now includes SMS through Twilio or SignalWire and WhatsApp through Twilio: the hub in their webhook URL no longer decides. A message is lost if the provider stops retrying before you finish.

The messaging settings are shared by the whole deployment, so only an **instance administrator** (a hub's own administrator cannot) says which hub each channel's messages are for. The `?hub=` in a webhook URL is not read for this: it says where the provider was told to send, not whose the message is now. The server picks the hub in this order:

1. The hub given the number the message was sent to (SMS, WhatsApp and Signal).
2. Otherwise the hub given the channel. Telegram and RCS have no number, so they always need this when you have several hubs.
3. Otherwise, if there is exactly one active hub, that hub.

With a single hub there is nothing to do. With several, give each channel or number to its hub in the app under **Platform → Channels and numbers** on desktop, iOS or Android. It lists every configured channel and every number with its hub. If nobody has given one to a hub, it is marked **Unassigned**. If its hub is archived, it is marked **Archived hub**. In both cases its messages are refused. You can also use the API:

1. Find the hub's ID: `GET /api/hubs`.
2. Give a channel to a hub, or move it from another one:

   ```
   PUT /api/provider-setup/channel-assignments
   { "channel": "telegram", "hubId": "<hubId>" }
   ```

3. Give a receiving number to a hub, or move it from another one:

   ```
   PUT /api/provider-setup/number-assignments
   { "number": "+15551234567", "hubId": "<hubId>" }
   ```

   A number bought through a provider for one hub cannot be moved (`409`).
4. Send a test message on each channel and check that it appears in the hub.

Leave out `hubId` (or send `null`) to take a channel or a number away from every hub. The audit log records `channelAssigned` and `numberAssigned`. If a number cannot be entered (a short code, for example), give the whole channel instead.

**Adding, archiving or reactivating a hub never stops messages without the list saying so.**

- **Creating a second hub:** while exactly one hub is active, every configured channel delivers to it. Creating another hub gives each channel nobody had assigned to the first hub, in the same step, so its messages keep arriving. The response to `POST /api/hubs` names them under `assignments.kept` (shown only to an instance administrator), and the audit log records `channelsKeptForFirstHub`. Move a channel to the new hub afterwards if that is where it belongs.
- **Archiving a hub** (`PATCH /api/hubs/<hubId>` with `{ "status": "archived" }`): nothing moves. The hub keeps its channels and numbers, including numbers bought through a provider. They are listed as **Archived hub**, and their messages are refused with `503` until you give them to an active hub or reactivate the hub. They are never handed to whichever hub is left. A hub that is not active cannot be given a number or a channel (`409`).
- **Reactivating a hub** while exactly one other hub is active: that hub keeps the channels nobody had assigned, as when a second hub is created. The response names them under `assignments.kept`, and the audit log records `channelsKeptForFirstHub`. Whatever the reactivated hub held before it was archived delivers to it again.

A refused message gets `503` with `Retry-After`, and the server logs the reason. Once the setup is fixed, the message is stored if the provider is still retrying.

For provider-specific setup: [Twilio](/docs/deploy/providers/twilio), [SignalWire](/docs/deploy/providers/signalwire), [Vonage](/docs/deploy/providers/vonage), [Plivo](/docs/deploy/providers/plivo), [Asterisk](/docs/deploy/providers/asterisk), [SMS](/docs/deploy/providers/sms), [WhatsApp](/docs/deploy/providers/whatsapp), [Signal](/docs/deploy/providers/signal).

## Next steps

- [Docker Compose Deployment](/docs/deploy/docker) — full production deployment guide with backups and monitoring
- [Kubernetes Deployment](/docs/deploy/kubernetes) — deploy with Helm
- [Co-op Cloud Deployment](/docs/deploy/coopcloud) — deploy for cooperative hosting collectives
- [Telephony Providers](/docs/deploy/providers/) — compare voice providers
- [Self-Hosting Overview](/docs/deploy/self-hosting) — compare all deployment options
