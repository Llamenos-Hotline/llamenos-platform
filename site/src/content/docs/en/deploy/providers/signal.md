---
title: "Setup: Signal"
description: Set up the Signal messaging channel via the signal-cli bridge for privacy-focused messaging.
nav:
  section: messaging
  order: 3
  label: "Signal"
---

Llamenos supports Signal messaging via a self-hosted [signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api) bridge. Signal offers the strongest privacy guarantees of any messaging channel, making it ideal for sensitive crisis response scenarios.

## Prerequisites

- A Linux server or VM for the bridge (can be the same server as Asterisk, or separate)
- Docker installed on the bridge server
- A dedicated phone number for Signal registration
- Network access from the bridge to your Llamenos server

## Architecture

![Signal Bridge Architecture](/diagrams/signal-bridge.svg)

The signal-cli bridge runs on your infrastructure and forwards messages to your server via HTTP webhooks. This means you control the entire message path from Signal to your application.

The app and the bridge do not talk to each other directly. The bridge's API has no authentication and can list your contacts or link a new device to your account, so the Compose and Ansible setups put `signal-bridge-filter` between them. It passes on only the calls the app makes, and refuses the rest.

## How a delivery is authenticated

The bridge posts each message it receives to the URL in its `RECEIVE_WEBHOOK_URL` setting. It cannot add a header or sign the request, so the shared secret goes in the URL as a password:

```
http://signal:<secret>@signal-bridge-filter:8081/api/messaging/signal/webhook?hub=<hubId>
```

The bridge sends a password in a URL as an HTTP `Authorization: Basic` header, so the secret is not part of the address the server logs. The app compares it with the **Webhook Secret** of its Signal channel and answers `403` to a delivery without it. The user name before the colon is ignored.

Use a secret made for this deployment and nothing else:

```bash
openssl rand -hex 32
```

A secret sent this way is only as private as the connection. Keep the bridge and the app on one private network, as the Compose and Ansible setups do, or use an `https://` URL if the bridge is on another host.

## 1. Run the signal-cli bridge

The bridge needs signal-cli-rest-api **0.94 or later** (earlier versions have no `RECEIVE_WEBHOOK_URL`), in `json-rpc` mode.

**Docker Compose** — set the URL in `deploy/docker/.env`, then start the `signal` profile:

```env
SIGNAL_RECEIVE_WEBHOOK_URL=http://signal:<secret>@signal-bridge-filter:8081/api/messaging/signal/webhook?hub=<hubId>
```

```bash
docker compose -f docker-compose.yml -f docker-compose.production.yml --profile signal up -d
```

**Ansible** — set `llamenos_signal_enabled: true`, put the same URL in your vault as `llamenos_signal_receive_webhook_url`, and run the deploy playbook.

**Anywhere else** (including Kubernetes: the Helm chart does not run the bridge):

```bash
docker run -d \
  --name signal-cli \
  --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  --tmpfs /run:exec,uid=1000,gid=1000 \
  -v signal-cli-data:/home/.local/share/signal-cli \
  -e MODE=json-rpc \
  -e RECEIVE_WEBHOOK_URL='https://signal:<secret>@your-domain.com/api/messaging/signal/webhook?hub=<hubId>' \
  bbernhard/signal-cli-rest-api:0.102
```

The bridge's own API has no authentication: whoever can reach port 8080 can send as your number and read your contacts. Do not publish it to the internet, and do not let the app reach it directly: run Caddy with [`Caddyfile.signal-bridge`](https://github.com/Llamenos-Hotline/llamenos-platform/blob/main/deploy/docker/Caddyfile.signal-bridge) in front of it, and give the app that address.

Do not set `AUTO_RECEIVE_SCHEDULE`: the bridge refuses to start with it in `json-rpc` mode.

## 2. Register a phone number

Register the bridge with a dedicated phone number. With Docker Compose, run these inside the container (`docker compose exec signal-cli curl ...`):

```bash
# Request a verification code via SMS
curl -X POST http://localhost:8080/v1/register/+1234567890

# Verify with the code you received
curl -X POST http://localhost:8080/v1/register/+1234567890/verify/123456
```

Restart the bridge afterwards, so that it starts receiving for the new number.

## 3. Enable Signal in admin settings

Navigate to **Admin Settings > Messaging Channels** (or use the setup wizard) and toggle **Signal** on.

Enter the following:
- **Bridge URL** — the URL of your signal-cli bridge (`http://signal-bridge-filter:8080` for the bundled one, which goes through the filter)
- **Bridge API Key** — the bearer token the app sends to the bridge. The bridge itself checks none; enter the one your proxy expects, or any value if nothing sits in front of it
- **Webhook Secret** — the secret from the webhook URL above
- **Registered Number** — the phone number registered with Signal

If you have more than one hub, also [give the Signal number to its hub](/docs/deploy/#which-hub-a-message-belongs-to). Until you do, messages are refused.

## 4. Test

Send a Signal message to your registered phone number. The conversation should appear in the **Conversations** tab.

The bridge sends each message once and does not retry. A message it delivers while the app is down, or while the secret or the hub in the URL is wrong, is not delivered again.

## Health monitoring

Llamenos monitors the signal-cli bridge health:
- Periodic health checks to the bridge's `/v1/about` endpoint
- Graceful degradation if the bridge is unreachable — other channels continue working
- Admin alerts when the bridge goes down

## Voice message transcription

Signal voice messages can be transcribed directly in the volunteer's browser using client-side Whisper (WASM via `@huggingface/transformers`). Audio never leaves the device — the transcript is encrypted and stored alongside the voice message in the conversation view. Volunteers can enable or disable transcription in their personal settings.

## Security notes

- Signal provides end-to-end encryption between the user and the signal-cli bridge
- The bridge decrypts messages to forward them as webhooks — the bridge server has plaintext access
- A webhook delivery is authenticated by the per-deployment secret in `RECEIVE_WEBHOOK_URL`, compared in constant time
- Keep the bridge on the same network as your Asterisk server (if applicable) for minimal exposure
- The bridge stores message history locally in its Docker volume — consider encryption at rest
- For maximum privacy: self-host both Asterisk (voice) and signal-cli (messaging) on your own infrastructure

## Troubleshooting

- **Bridge not receiving messages**: Check that the phone number is correctly registered with `GET /v1/about`
- **Webhook delivery failures**: `docker compose logs signal-cli` shows the status the app answered. A `403` means the password in `RECEIVE_WEBHOOK_URL` differs from the channel's Webhook Secret; a connection error means the bridge cannot reach the URL. The bundled bridge can reach only `signal-bridge-filter:8081`, not `app:3000`
- **The app reports `404` from the bridge**: the filter refused the call. Check that the number is in international format (`+` and digits)
- **Webhook answered with `403` or `503` when you have several hubs**: See [which hub a message belongs to](/docs/deploy/#which-hub-a-message-belongs-to)
- **Registration issues**: Some phone numbers may need to be unlinked from an existing Signal account first
