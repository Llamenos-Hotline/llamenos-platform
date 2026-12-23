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
cd llamenos-platform
./scripts/docker-setup.sh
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
./scripts/docker-setup.sh --domain hotline.yourorg.com --email admin@yourorg.com
```

Caddy automatically provisions Let's Encrypt TLS certificates. Make sure ports 80 and 443 are open. The `--domain` flag activates the production Docker Compose overlay, which adds TLS, log rotation, and resource limits.

See the [Docker Compose deployment guide](/docs/deploy/docker) for full details on server hardening, backups, monitoring, and optional services.

## Core services

The Docker setup starts these core services:

| Service | Purpose | Port |
|---------|---------|------|
| **app** | Llamenos application (Bun) | 3000 (internal) |
| **postgres** | PostgreSQL database | 5432 (internal) |
| **caddy** | Reverse proxy + automatic TLS | 8000 (local), 80/443 (production) |
| **RustFS** | S3-compatible file storage | 9000 (internal) |

Optional profiles add: signal-notifier sidecar, sip-bridge (Asterisk/FreeSWITCH/Kamailio), Ollama/vLLM inference, Prometheus monitoring.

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

> **Upgrading a server with two or more hubs: do this right after you upgrade.** Until you do, inbound Telegram, RCS and Signal messages, and SMS or WhatsApp messages from Vonage, Plivo or Meta to a number you have not given to a hub, are refused with `503`. A message is lost if the provider stops retrying before you finish. Twilio, SignalWire and WhatsApp through Twilio are not affected.

Replace `<hubId>` with the hub that should receive the channel's messages. The messaging settings are shared by the whole deployment, so the server also checks that each message really is for the hub in the URL:

| Channel | How the hub is confirmed |
|---------|--------------------------|
| SMS through Twilio or SignalWire, WhatsApp through Twilio | The provider's signature covers the whole URL. Nothing to set up. |
| SMS through Vonage or Plivo, WhatsApp through Meta, Signal | The number the message was sent to is one of the hub's phone numbers. |
| Telegram, RCS | The channel is assigned to the hub. |

With a single hub there is nothing to do. With several hubs, an **instance administrator** (a hub's own administrator cannot) assigns each channel you use. Do it in the app under **Settings → Messaging → Channels and numbers** on desktop, iOS or Android. It lists every configured channel with its hub and marks one that no hub has been given as **Unassigned**, because its messages are refused. Or use the API:

1. Find the hub's ID: `GET /api/hubs`.
2. **Telegram and RCS:** assign the channel to its hub.

   ```
   PUT /api/provider-setup/numbers
   { "hubId": "<hubId>", "channels": ["telegram", "rcs"] }
   ```

3. **Signal, Vonage, Plivo and WhatsApp through Meta:** add the number that receives the messages to its hub's phone numbers. Use **Phone Number** when editing the hub, or:

   ```
   PATCH /api/hubs/<hubId>
   { "phoneNumbers": ["+15551234567"] }
   ```

   `phoneNumbers` replaces the hub's list, so include the numbers the hub already has.
4. Check that each provider's webhook URL ends in `?hub=` with that same hub ID.
5. Send a test message on each channel and check that it appears in the hub.

`channels` replaces the hub's assigned channels; send `[]` to remove them all. A channel or a number belongs to one hub, so remove it from the old hub before giving it to another. If a number cannot be entered (a short code, for example), assign the whole channel instead, with `"channels": ["sms"]`.

**Adding or archiving a hub never changes this silently.**

- **Creating a second hub:** while exactly one hub is active, every configured channel delivers to it. Creating another hub assigns each channel nobody had assigned to the first hub, in the same step, so its messages keep arriving. The response to `POST /api/hubs` names them under `assignments.kept`, and the audit log records `channelsKeptForFirstHub`. Move a channel to the new hub afterwards if that is where it belongs.
- **Archiving a hub** (`PATCH /api/hubs/<hubId>` with `{ "status": "archived" }`): the phone numbers and channels it held are released, so they cannot block the hub that takes over. The response lists them under `assignments.released`, and the audit log records `hubAssignmentsReleased`. With one active hub left they deliver to it; with several they are refused with `503` and show as **Unassigned** until you assign them. A hub that is not active cannot be given a number or a channel.

A message for another hub is refused with `403`. If nothing says which hub a message is for, it is refused with `503` and the server logs the reason. Fix the setup, and the message is stored if the provider is still retrying.

For provider-specific setup: [Twilio](/docs/deploy/providers/twilio), [SignalWire](/docs/deploy/providers/signalwire), [Vonage](/docs/deploy/providers/vonage), [Plivo](/docs/deploy/providers/plivo), [Asterisk](/docs/deploy/providers/asterisk), [SMS](/docs/deploy/providers/sms), [WhatsApp](/docs/deploy/providers/whatsapp), [Signal](/docs/deploy/providers/signal).

## Next steps

- [Docker Compose Deployment](/docs/deploy/docker) — full production deployment guide with backups and monitoring
- [Kubernetes Deployment](/docs/deploy/kubernetes) — deploy with Helm
- [Co-op Cloud Deployment](/docs/deploy/coopcloud) — deploy for cooperative hosting collectives
- [Telephony Providers](/docs/deploy/providers/) — compare voice providers
- [Self-Hosting Overview](/docs/deploy/self-hosting) — compare all deployment options
