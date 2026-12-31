---
title: Self-Hosting Overview
description: Deploy Llamenos on your own infrastructure with Docker Compose, Kubernetes, or Co-op Cloud.
nav:
  section: setup
  order: 3
  label: "Self-Hosting"
---

Llamenos is designed to run on your own infrastructure. Self-hosting gives you full control over data residency, network isolation, and infrastructure choices — critical for organizations protecting against well-funded adversaries.

## Deployment options

| Option | Best for | Complexity | Scaling |
|--------|----------|------------|---------|
| [Docker Compose](/docs/deploy/docker) | Single-server, recommended start | Low | Single node |
| [Kubernetes (Helm)](/docs/deploy/kubernetes) | Multi-service orchestration | Medium | Single replica (the chart enforces `replicas: 1`) |
| [Co-op Cloud](/docs/deploy/coopcloud) | Co-op hosting collectives | Low | Single node (Swarm) |

## Docker Compose files

Docker Compose uses a layered approach:

| File | Purpose |
|------|---------|
| `deploy/docker/docker-compose.yml` | Base configuration — all services, networks, volumes |
| `deploy/docker/docker-compose.production.yml` | Production overlay — TLS via Let's Encrypt, log rotation, resource limits, strict CSP |
| `deploy/docker/docker-compose.dev.yml` | Development overlay — file watching, exposed ports |
| `deploy/docker/docker-compose.ci.yml` | CI overlay — deterministic test environment |

For **local development**, use the dev overlay. For **production**, stack the production overlay:

```bash
# Local (backing services only + bun run dev:server)
docker compose -f deploy/docker/docker-compose.dev.yml up -d

# Production
docker compose -f deploy/docker/docker-compose.yml -f deploy/docker/docker-compose.production.yml up -d
```

Or use the setup script:

```bash
cd deploy/docker
bash first-run.sh                  # generate secrets and start the base stack
bash first-run.sh --secrets-only   # generate secrets only, then start with the production overlay
```

## Core services

All deployment targets run these core services:

| Component | Purpose |
|-----------|---------|
| **Bun application** | Hono API server + static file serving |
| **PostgreSQL** | Primary database |
| **RustFS** | S3-compatible blob storage (voicemail, attachments, exports) |
| **Caddy** | Reverse proxy + automatic TLS (Docker Compose) |

## Optional services

| Component | Profile | Purpose |
|-----------|---------|---------|
| **signal-notifier** | `signal` | Zero-knowledge Signal notification sidecar (port 3100) |
| **asterisk + sip-bridge** | `asterisk` | Self-hosted PBX and the SIP bridge (PBX_TYPE selects backend) |
| **kamailio + coturn** | `telephony` | SIP edge and TURN relay |
| **ntfy** | `push` | Self-hosted UnifiedPush broker for Android |
| **whisper** | `transcription` | Server-side transcription |
| **GlitchTip** | `monitoring` | Error tracking |

## What you need

### Minimum requirements

- A Linux server (2 CPU cores, 2 GB RAM minimum)
- Docker and Docker Compose v2 (or a Kubernetes cluster for Helm)
- A domain name pointing to your server
- `openssl` (for generating secrets)
- At least one communication channel configured

### Optional components

- **Transcription** — client-side WASM Whisper; no additional server component needed
- **SIP bridge** — for self-hosted PBX (Asterisk/FreeSWITCH/Kamailio)
- **Signal bridge** — for Signal messaging

## Ingress: no CDN or proxy in front

Caddy on your own host terminates TLS with its own Let's Encrypt certificate. Do not put Cloudflare (or any CDN, tunnel or TLS-terminating proxy) in front of the app host: the Android app only accepts certificate chains that lead to the Let's Encrypt ISRG roots, so a proxy's certificate would leave the web working and every Android client unable to connect.

## Security considerations

Self-hosting gives you more control but also more responsibility:

- **Data at rest**: PostgreSQL data is stored unencrypted by default. Use full-disk encryption (LUKS, dm-crypt) on your server. Call notes, transcriptions, and messages are E2EE — the server never sees plaintext.
- **Network security**: Use a firewall. Only ports 80/443 should be publicly accessible.
- **Secrets**: Never put secrets in Docker Compose files or version control. Use `.env` files (gitignored) or Docker/Kubernetes secrets.
- **Updates**: Pull new images regularly. Watch the changelog for security fixes.
- **Backups**: Back up the PostgreSQL database and RustFS storage regularly. Read [Restoring from a backup](#restoring-from-a-backup) before you need it.

## Restoring from a backup

A restore puts your server back to the moment the backup was taken. Everything written after that moment is **lost from the server**:

- **Content is gone for good.** Notes, call records, messages, reports, files and audit entries written after the backup cannot be recovered. The server only ever held them encrypted, so nothing on it can rebuild them.
- **Membership and role changes can mostly be put back.** Each hub's authority record is a signed chain of who belongs to the hub and what roles they hold. Every member device keeps the copy it last checked. A device that saw changes made after the backup finds that the server's copy stops short of its own. It checks that the server is only *behind* (the server's chain is exactly the start of its own, link for link). If so, it shows "The server has lost recent changes to this hub's authority record". It stops encrypting new data in that hub until the server has those changes again, and it offers **Restore them on the server**. The server accepts each re-submitted change only if it extends its chain and verifies. Once one member has done this, every device resumes. **Group-key changes are the exception** (see below). Devices that had seen nothing newer than the backup simply follow the restored chain.

**A restore past a group-key change cannot be repaired from members' devices yet.** Each hub's chain also records its group-key changes, and the server only stores one together with the key grants that make it readable, and only from the member who signed it. A change re-submitted after a restore is refused: with `epoch_unheld` when its signer sends it, and with `403` when anyone else does. The app writes group-key changes when a hub is founded, when each member first launches it, weekly, and whenever a member is removed, so almost every restore of a hub that has been in use since the backup crosses one. On this version, do not put such an instance back into service. Keep it off traffic until a fix release.

To see what your backup holds, query the restored database for each hub's newest group-key change. Anything newer is lost, and the server cannot list it.

```sql
SELECT hub_id,
       max(appended_at) FILTER (WHERE link_json->'body'->>'type' = 'group_epoch')
         AS newest_group_epoch
FROM hub_chain_links
GROUP BY hub_id;
```

If you do not have the pre-incident database to compare against, assume a backup older than a week, or from before any hub founding, member first launch or removal, predates a group-key change.

A device that finds a **different** change where it already checked one still raises the fork alert. A restore cannot cause that, but a server rewriting history can, and the app never treats the two the same.

**After a restore, let members' devices reconnect before anyone changes a role, invites someone or removes a member.** A change made on the restored server first takes a place in the chain that devices have already seen holding a different change, and those devices then see a fork they cannot recover from. Ask an admin who was active since the backup to open the app, restore the lost role and membership changes and check that the banner has cleared. Then resume normal administration.

## Outage fallback

When your server cannot answer (a restart, a database outage, a flood), your phone provider plays its own generic error and hangs up. The outage fallback points the provider at a second host that plays your hotline's unavailable message instead.

**Check your release first.** These settings do something only from the release whose [changelog](/changelog) lists the outage fallback. An earlier release ignores them, even though the deployment files already pass them to the app.

### The two settings

| Setting | What it does | While it is empty (the default) |
|---|---|---|
| `FALLBACK_BASE_URL` | The `https://` address of your second host. The app gives each provider a fallback URL under it. | **The fallback is off.** No provider gets a fallback URL. |
| `OUTAGE_EXPORT_DIR` | The directory the app writes the files for that host into, one per hub. | Nothing is written. |

You need both. Set them where your deployment keeps its settings:

| Deployment | Where to set them | Value for `OUTAGE_EXPORT_DIR` | Where the files end up |
|---|---|---|---|
| Docker Compose | `FALLBACK_BASE_URL` and `OUTAGE_EXPORT_DIR` in `.env` | `/var/lib/llamenos/outage-export`, or a directory under it (the rest of the container is read-only) | The `outage-export` volume |
| Ansible | `fallback_base_url` and `outage_export_dir` in your vars file | An absolute path ending in `/outage-export`, for example `/opt/llamenos/outage-export`. Other names are refused | That same directory, owned by the app user |
| Kubernetes (Helm) | `app.env.FALLBACK_BASE_URL` and `app.env.OUTAGE_EXPORT_DIR` | `/var/lib/llamenos/outage-export` | A volume mounted at that path |

With Helm, the volume is temporary unless you set `app.outageExport.persistence.enabled: true`, which creates a persistent volume claim that your copy job can mount. With a `ReadWriteOnce` claim, the app is stopped before its replacement starts on each upgrade.

### Point it at a second host

1. **Get a second host** with its own hostname and a valid TLS certificate. It must not be your app server, and it is best with a different provider: a fallback that goes down with your server answers nobody.
2. **Serve the files, and answer `POST`.** Providers request the fallback with `POST`, which a plain static file server refuses with `405 Method Not Allowed`. With Caddy:

   ```caddyfile
   fallback.example.org {
       root * /srv/fallback
       method GET
       file_server
   }
   ```

3. **Copy the exported `outage/` directory** into that web root, keeping its layout. Nothing copies it for you, so schedule it. From an Ansible host:

   ```bash
   rsync -a --delete /opt/llamenos/outage-export/outage/ you@fallback.example.org:/srv/fallback/outage/
   ```

   With Docker Compose or Kubernetes, copy the files out of the container first, then run `rsync` on that copy:

   ```bash
   # Docker Compose
   docker compose cp app:/var/lib/llamenos/outage-export/outage/. ./outage/
   # Kubernetes
   kubectl cp <app pod>:/var/lib/llamenos/outage-export/outage ./outage
   ```

4. **Set both settings** (`FALLBACK_BASE_URL=https://fallback.example.org`) and redeploy.
5. **Configure each phone number again** in the admin settings. A number gets the fallback URL when it is configured, so numbers set up earlier have none. If you set a number up by hand in your provider's console, add the fallback URL there, with method `POST`.
6. **Test it** before you rely on it: `curl -X POST https://fallback.example.org/outage/<hub id>/answer.xml` should return the document (`answer.json` for Vonage).

The exported files hold no secrets and no caller data. The provider's request to your second host does carry the caller's number in its body, so do not log request bodies there.

The fallback covers new calls from hosted phone providers. A caller already waiting in the queue may still be dropped, and self-hosted PBXes (Asterisk, FreeSWITCH) are not covered.

## Ansible playbooks

The `deploy/ansible/` directory contains preflight and smoke-check playbooks:

```bash
# Pre-deployment system verification
ansible-playbook deploy/ansible/playbooks/preflight.yml -i your_inventory

# Post-deployment smoke check
ansible-playbook deploy/ansible/playbooks/smoke-check.yml -i your_inventory
```

## Upgrading

Before you update to a new release, read its **Breaking Changes** in the [changelog](/changelog). A breaking change can rename or retire a setting in your `.env`; make that change first, then pull the new images.

Settings renamed so far (the old names are no longer read):

| Old name | Rename to |
|---|---|
| `NOTIFIER_API_KEY` | `SIGNAL_NOTIFIER_BEARER_TOKEN` |
| `NOTIFIER_URL` | `SIGNAL_NOTIFIER_URL` |
| `NOTIFIER_API_KEY_PREVIOUS` | `SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS` |
| `GHCR_USERNAME` | `REGISTRY_USERNAME` |
| `GHCR_TOKEN` | `REGISTRY_TOKEN` |

If `NOTIFIER_API_KEY` or `NOTIFIER_URL` is still set, Signal notifications stop until you rename it. In the middle of a token rotation, check `NOTIFIER_API_KEY_PREVIOUS` too: with only the old name set, the Signal notifier sidecar starts but no longer accepts the previous token.

`GHCR_USERNAME` and `GHCR_TOKEN` matter only if you run the optional Watchtower service against a **private** image registry. With only the old names set, Watchtower starts without a login and stops updating from that registry.

Nothing in the stack will tell you. Docker Compose gives each container an explicit list of variables that names only the new settings, so an old name in `.env` never reaches the server, the sidecar or Watchtower, and none of them can log a warning about it. Check `.env` yourself before you pull the new images, from `deploy/docker/`:

```bash
bash check-legacy-env.sh
```

It names every old setting that still has a value (it never prints the value), says what to rename it to and what stops working until you do, and exits non-zero if it finds any. `first-run.sh` runs the same check and stops before starting the stack.

**Upgrading a deployment that uses Signal to the release that adds the bridge filter needs changes by hand.** The app and the Signal bridge no longer reach each other directly, only through `signal-bridge-filter`. Until every step is done, Signal messages are not all sent and received. Do them in this order:

1. **Change the webhook address.** In `SIGNAL_RECEIVE_WEBHOOK_URL` (Ansible: `llamenos_signal_receive_webhook_url`), change `app:3000` to `signal-bridge-filter:8081`. With any other host the Compose `signal` profile does not start the bridge, and the Ansible preflight and Signal role stop.
2. **Change the sidecar list, if you set one.** If you set `SSRF_SIDECAR_HOSTS` (Ansible: `ssrf_sidecar_hosts`), your list replaces the default: change `signal-cli` in it to `signal-bridge-filter`.
3. **Update the app and install the filter.** An app from an earlier release refuses to connect to the filter, so both must be done before step 5.
   - Docker Compose: update the checkout, pull or build the new app image as you usually do, then run your usual `docker compose ... --profile signal up -d`.
   - Ansible: run `just deploy` (`playbooks/deploy.yml`). If the host pulls `llamenos_app_image` from a registry and its tag is the same as before (`latest`, for example), then run `just update` too: `just deploy` keeps an image the host already has. **`just update` alone is not enough.** It pulls images for the files already on the host, so it neither installs the filter nor moves the bridge off the app's network.
4. **Reconnect a notifier you run yourself.** Ansible does not deploy `signal-notifier`. If you run it beside the Ansible stack, add the `llamenos-signal-bridge` network to its Compose file as an external network and keep `llamenos-internal`, which the app reaches it on. Without it, Signal notifications stop. The notifier in the Compose `signal` profile needs nothing.
5. **Change the bridge address, once the filter runs and the app is on this release.** In the app's Signal channel settings, set **Bridge URL** to `http://signal-bridge-filter:8080`. Doing this before step 3 stops outgoing Signal messages.

Settings that are newly required:

| Setting | Required when | Generate with |
|---|---|---|
| `SIGNAL_NOTIFIER_AT_REST_SECRET` | you run the `signal` profile | `openssl rand -hex 32` |

This affects only deployments that run the `signal` profile. Its secrets preflight refuses to pass while the value is empty, short or a placeholder, and the profile's services wait for it, so the stack does not come up until you set it in `.env`. Give it its own value; do not reuse `SIGNAL_NOTIFIER_BEARER_TOKEN` or `NOTIFIER_TOKEN_SECRET`.

Certificates that are no longer trusted:

A private CA installed **only** into a container's distro certificate store (`/etc/ssl`) is no longer trusted by `app`, `signal-notifier` or `sip-bridge`. If a server that one of them connects to (a database, object store, bridge or model endpoint, for example) has a certificate from your internal CA, that outbound connection now fails. The error may not point at the certificate store, so it can look like a network, DNS or application fault.

Instead, mount the CA certificate into the container and set `NODE_EXTRA_CA_CERTS` to its path there, in each of those three services that needs it. The shipped Compose, Ansible and Helm files have no setting for this, so add it as your own override before you pull. A deployment with no private CA needs nothing.

## Next steps

- [Docker Compose Deployment](/docs/deploy/docker) — single-server guide
- [Kubernetes Deployment](/docs/deploy/kubernetes) — Helm chart
- [Co-op Cloud Deployment](/docs/deploy/coopcloud) — cooperative hosting
- [Telephony Providers](/docs/deploy/providers/) — configure voice providers
