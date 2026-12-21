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
| Signal | Forward to `https://your-domain/api/messaging/signal/webhook?hub=<hubId>` |

### Which hub a message belongs to

Replace `<hubId>` with the hub that should receive the channel's messages. The messaging settings are shared by the whole deployment, so the server also checks that each message really is for the hub in the URL:

| Channel | How the hub is confirmed |
|---------|--------------------------|
| SMS through Twilio or SignalWire, WhatsApp through Twilio | The provider's signature covers the whole URL. Nothing to set up. |
| SMS through Vonage or Plivo, WhatsApp through Meta, Signal | The number the message was sent to is one of the hub's phone numbers. |
| Telegram, RCS | The hub is the only one that has the channel switched on. |

With a single hub there is nothing to do. With several hubs:

- Give each messaging number to its hub. An instance administrator sets a hub's main number under **Phone Number** when editing the hub, and can set several with `phoneNumbers` on `PATCH /api/hubs/:hubId`.
- If a number belongs to no hub, the rule for Telegram and RCS applies to it.
- Switch Telegram and RCS on in one hub only.

A message for another hub is refused with `403`. If more than one hub could be meant, the message is refused with `503` and the server logs the reason. Fix the setup, and the message is stored if the provider is still retrying.

For provider-specific setup: [Twilio](/docs/deploy/providers/twilio), [SignalWire](/docs/deploy/providers/signalwire), [Vonage](/docs/deploy/providers/vonage), [Plivo](/docs/deploy/providers/plivo), [Asterisk](/docs/deploy/providers/asterisk), [SMS](/docs/deploy/providers/sms), [WhatsApp](/docs/deploy/providers/whatsapp), [Signal](/docs/deploy/providers/signal).

## Next steps

- [Docker Compose Deployment](/docs/deploy/docker) — full production deployment guide with backups and monitoring
- [Kubernetes Deployment](/docs/deploy/kubernetes) — deploy with Helm
- [Co-op Cloud Deployment](/docs/deploy/coopcloud) — deploy for cooperative hosting collectives
- [Telephony Providers](/docs/deploy/providers/) — compare voice providers
- [Self-Hosting Overview](/docs/deploy/self-hosting) — compare all deployment options
