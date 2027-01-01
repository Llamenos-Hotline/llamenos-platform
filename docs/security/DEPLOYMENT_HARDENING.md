# Deployment Hardening Guide

**Version:** 2.2
**Date:** 2026-05-18

Security-focused deployment recommendations for Llamenos operators. Since Llamenos is self-hosted open-source software, the operator is responsible for infrastructure security. This document covers two deployment architectures.

**Related documents**:
- [Crypto Architecture](CRYPTO_ARCHITECTURE.md) — Cryptographic primitives and key hierarchy
- [Threat Model](THREAT_MODEL.md) — Adversary profiles, trust boundaries, and cryptographic guarantees
- [Key Revocation Runbook](KEY_REVOCATION_RUNBOOK.md) — Emergency key management procedures
- [Incident Response](INCIDENT_RESPONSE.md) — Incident response runbook

## Architecture Overview

| Architecture | Best For | Complexity | Security Surface |
|---|---|---|---|
| **Docker Compose on VPS** | Small orgs (1–10 volunteers) | Low | Single server, all services co-located |
| **Kubernetes (Helm)** | Medium-large orgs (10–100+ volunteers) | High | Multi-node, network policies, pod isolation |

Both architectures provide E2EE for call notes, messages, and transcriptions. The security of the cryptographic layer is independent of the deployment model — the server never has access to plaintext note content regardless of where it runs.

**Note**: Cloudflare Workers is NOT a deployment target for the Llamenos backend. The backend runs on Bun + PostgreSQL (self-hosted). Cloudflare Pages hosts only the marketing site at `site/wrangler.jsonc`.

---

## 1. Docker Compose on VPS (Recommended for Small Deployments)

### VPS Selection

**Recommended providers** (privacy-focused, GDPR-compliant):
- Hetzner (Germany/Finland) — good privacy track record, EU jurisdiction
- OVH (France) — EU jurisdiction, dedicated servers available
- Greenhost (Netherlands) — privacy-focused nonprofit hosting

**Avoid**:
- US-based providers subject to NSLs/FISA (unless operating under US jurisdiction)
- Providers without full-disk encryption at the hypervisor level
- Shared hosting / VPS with known noisy-neighbor attacks

**Minimum specifications**:
- 2 vCPU, 4GB RAM, 40GB SSD
- Dedicated IP (not shared)
- KVM or dedicated hardware (avoid OpenVZ — no kernel isolation)

### VPS Hardening with Ansible

Ansible playbooks at `deploy/ansible/` automate VPS hardening and deployment. The hardening playbook (`playbooks/harden.yml`) applies roles in sequence:

```bash
cd deploy/ansible
cp inventory.example.yml inventory.yml
# Edit inventory.yml with VPS IP, SSH key, domain name

ansible-playbook -i inventory.yml playbooks/harden.yml
ansible-playbook -i inventory.yml playbooks/deploy.yml
```

The hardening playbook is idempotent and applies:

#### OS-Level Hardening (role: `common`, `ssh-hardening`, `kernel-hardening`)
- **Unattended security updates** (security-only sources)
- **SSH hardening**: Keys-only auth (no passwords), custom port, `MaxAuthTries 3`, `MaxSessions 3`, `AllowUsers` whitelist, curve25519 KEX, chacha20-poly1305 ciphers
- **Kernel hardening** (sysctl):
  ```
  net.ipv4.tcp_syncookies = 1                  # SYN flood protection
  net.ipv4.conf.all.rp_filter = 1              # Strict reverse path filtering
  net.ipv4.conf.all.accept_redirects = 0        # Ignore ICMP redirects
  net.ipv4.conf.all.send_redirects = 0
  net.ipv6.conf.all.accept_redirects = 0
  net.ipv4.conf.all.log_martians = 1
  kernel.kptr_restrict = 2                      # Hide kernel pointers
  kernel.dmesg_restrict = 1
  kernel.perf_event_paranoid = 3
  kernel.unprivileged_bpf_disabled = 1          # Prevent eBPF container escape
  fs.protected_hardlinks = 1
  fs.protected_symlinks = 1
  fs.suid_dumpable = 0                          # Core dumps disabled
  ```
- **Core dump disable**: `* hard core 0` in limits.d

#### Firewall (role: `firewall`)
- UFW default deny incoming
- Allow: SSH (custom port, restricted CIDRs), 80/tcp (ACME), 443/tcp+udp (HTTPS + HTTP/3 QUIC)

#### Fail2ban (role: `fail2ban`)
- SSH jail: 3 attempts, 1-hour ban
- Aggressive jail: 3 attempts in 30 min, 24-hour ban
- UFW integration for blocking

#### Docker Hardening (role: `docker`)
- Official Docker CE from signed repository
- `userns-remap: dockremap` (user namespace isolation)
- `no-new-privileges` default security option
- JSON log driver with rotation
- Docker socket not exposed to containers

#### Security Scanning (role: `security-scan`)
- Trivy container vulnerability scanning (CRITICAL/HIGH)
- CycloneDX SBOM generation
- Automated security update timer

### Docker Compose Services

The base compose (`deploy/docker/docker-compose.yml`) runs:

| Service | Image | Network | Security |
|---------|-------|---------|----------|
| **app** | Bun (port 3000) | internal + web | Read-only rootfs, 64MB tmpfs |
| **postgres** | PostgreSQL 17-alpine (SHA256-pinned) | internal | Health checks, internal-only |
| **caddy** | Caddy 2.11-alpine | web | TLS termination, security headers |
| **rustfs** | S3-compatible storage | internal | Console API on 9001 (disable in prod) |
| **app** | Bun (port 3000) | internal + web | Built-in WebSocket endpoint at `/ws` |

Optional profiles: `--profile signal`, `--profile telephony`, `--profile monitoring`, `--profile transcription`.

The production overlay (`deploy/docker/docker-compose.production.yml`) adds:
- `security_opt: no-new-privileges:true` on all containers
- Resource limits (app: 1GB/1CPU, postgres: 512MB/1CPU, caddy: 256MB/0.5CPU)
- Watchtower for automatic image updates

### Network Isolation

```mermaid
flowchart TB
    Internet["Internet"] -->|443/tcp+udp| Caddy["Caddy (TLS termination)"]

    subgraph Public["Public Network (web)"]
        Caddy
    end

    subgraph Internal["Internal Network (172.17.0.0)"]
        direction LR
        App["app (Bun, :3000)"]
        Postgres["postgres (:5432)"]
        RustFS["rustfs (:9000)"]
    end

    Caddy -->|proxy| App
    App -->|internal| Postgres
    App -->|internal| RustFS

    style Internal fill:#e1f5e1,stroke:#2e7d32,stroke-width:2px
    style Public fill:#fff3e0,stroke:#ef6c00,stroke-width:2px
```

### Secrets Management

```bash
# Generate secrets (NEVER commit .env to version control)
openssl rand -hex 32  # PG_PASSWORD
openssl rand -hex 32  # SERVER_SECRET (must be exactly 64 hex chars)
openssl rand -hex 32  # HMAC_SECRET (64 hex chars)

# Required in .env:
# PG_PASSWORD, ADMIN_PUBKEY, SERVER_SECRET, HMAC_SECRET
# STORAGE_ACCESS_KEY, STORAGE_SECRET_KEY, ARI_PASSWORD, BRIDGE_SECRET

chmod 600 .env
chown root:root .env
```

### Backup Strategy

The Ansible backup role (`playbooks/backup.yml`) provides automated encrypted backups:

```bash
# Database backup (encrypted with age)
docker compose exec -T postgres pg_dump -U llamenos llamenos \
  | gzip \
  | age -r "age1..." \
  > "$BACKUP_DIR/llamenos_$(date +%Y%m%d_%H%M%S).sql.gz.age"

# Rotate: keep 30 days
find "$BACKUP_DIR" -name "*.age" -mtime +30 -delete
```

Additional backup roles: `backup-postgres/`, `backup-rustfs/`, `backup-config/`, `backup-monitor/`.

### Monitoring

- **Health probes**: `/api/health/ready` and `/api/health/live` (Docker health checks at 15s intervals)
- **Lightweight monitoring**: `llamenos-healthcheck` role — polls `/api/health/ready`, sends failure alerts via ntfy
- **Full observability stack** (optional roles): Prometheus + Grafana + Loki + Alertmanager
- **Metrics endpoint**: `/api/metrics/prometheus` (bearer token protected)

---

## 2. Kubernetes Deployment (Helm Chart)

The Helm chart at `deploy/helm/llamenos/` provides production-grade Kubernetes deployment.

### Prerequisites

- Kubernetes 1.28+ with a CNI that enforces NetworkPolicy (Calico or Cilium recommended)
- Ingress controller (Caddy-ingress or Traefik recommended; nginx is NOT recommended)
- cert-manager for TLS certificate management
- External Secrets Operator or Vault for secret injection (recommended)

### Security Defaults in the Helm Chart

```yaml
# Pod security (all pods)
runAsNonRoot: true
runAsUser: 999   # the image's own pinned uid/gid (deploy/docker/Dockerfile)
runAsGroup: 999
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
automountServiceAccountToken: false
```

### NetworkPolicy (Enabled by Default)

```
App pod:
  Ingress: from ingress controller on 3000/tcp
  Egress: DNS (53/udp+tcp), RustFS (9000, if enabled), Whisper (8080, if enabled),
          PostgreSQL (external, configurable port), External HTTPS (443)

RustFS pod:
  Ingress: from app pod only (9000/tcp)
  Egress: none
```

> **Note:** The Strfry/Nostr relay pod was removed. The WebSocket event relay is now built into the app server at `/ws`. There is no separate relay service or pod. The Helm chart's `networkpolicy.yaml` reflects this — no Strfry rules exist.

### Health Probes

- **Liveness**: `/api/health/live` (15s interval, 3 retries)
- **Readiness**: `/api/health/ready` (10s interval, 3 retries)
- **Startup**: `/api/health/live` (5s interval, 30 retries = 150s grace period)

### Required Values

```yaml
# values.yaml — minimum for production
app:
  replicas: 2
  # Forwarded headers are believed only from these peers: your ingress controller's pod
  # addresses or CIDR. Set trustProxyHeaders: false if the app port is reachable without
  # passing through that ingress.
  trustedProxyAddresses: ["10.42.0.0/16"]
  env:
    ENVIRONMENT: production
    WEBHOOK_BASE_URL: "https://hotline.yourdomain.org"
    CORS_ALLOWED_ORIGINS: "https://hotline.yourdomain.org"
    # Explicit signature-only posture for this minimal example. For source-IP
    # enforcement, leave this empty and configure app.webhookIps instead.
    WEBHOOK_IP_ALLOWLIST: "disabled"

postgres:
  host: "your-rds-instance.region.rds.amazonaws.com"

ingress:
  enabled: true
  className: ""  # Caddy-ingress or Traefik; nginx NOT recommended
  hosts:
    - host: hotline.yourdomain.org
  tls:
    - secretName: llamenos-tls
      hosts: [hotline.yourdomain.org]

networkPolicy:
  enabled: true
  # Required while enabled: your ingress controller's pod labels. The chart refuses to
  # render an empty selector, which would admit every pod in the cluster to the app.
  ingressControllerLabels:
    app.kubernetes.io/name: traefik

autoscaling:
  enabled: false
  minReplicas: 2
  maxReplicas: 10
  targetCPU: 70
  targetMem: 80
```

### Hardening Checklist

- [ ] Enable etcd encryption at rest (for Kubernetes Secrets)
- [ ] Use External Secrets Operator or Vault — never store secrets in plaintext `values.yaml`
- [ ] PodDisruptionBudget configured (Helm template: `pdb.yaml`)
- [ ] HPA configured if running multiple replicas (Helm template: `hpa.yaml`)
- [ ] Enable audit logging on the Kubernetes API server
- [ ] `helm lint` passes
- [ ] `kubectl` access restricted with RBAC

---

## Secure Ingress (Caddy)

Caddy is the reverse proxy and TLS termination layer for all deployments.

### Why Caddy (Not nginx)

| Feature | Caddy | nginx |
|---------|-------|-------|
| Automatic ACME/Let's Encrypt | Built-in, zero-config | Requires certbot |
| OCSP stapling | Automatic | Manual configuration |
| HTTP/2 + HTTP/3 | Default | HTTP/3 requires rebuild |
| Memory safety | Go | C (memory-unsafe) |
| WebSocket proxy | Automatic detection | Requires explicit headers |

### Development Caddyfile (`deploy/docker/Caddyfile`)

Single-origin setup with security headers:
```
Strict-Transport-Security: max-age=63072000; includeSubDomains; preload
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: strict-origin-when-cross-origin
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://{domain}/WebSocket
Permissions-Policy: camera=(), microphone=(self), geolocation=(), payment=(), usb=()
Server: (removed)
```

### Production Caddyfile (`deploy/docker/Caddyfile.production`)

**Tier 4 split-origin architecture** with 5 distinct domains:

| Domain | Purpose | Key CSP |
|--------|---------|---------|
| `app.{domain}` | SPA static files | `script-src 'self'`; COEP: require-corp |
| `api.{domain}` | Backend API + WebSocket | Rate limiting: 10r/m auth, 5r/m register |
| `crypto.{domain}` | Sandboxed crypto iframe | **`connect-src 'none'`** (HARD INVARIANT — zero network access) |
| `downloads.{domain}` | Desktop release artifacts | `script-src 'none'` |
| `updates.{domain}` | Tauri updater metadata | CORS for app.* only |

The `crypto.{domain}` origin enforces `connect-src 'none'` — the crypto iframe cannot make any network requests. This is a defense-in-depth measure ensuring that even if the crypto code is compromised, it cannot exfiltrate keys.

---

## WebSocket Operations

The API server provides a built-in WebSocket endpoint at `/ws` for real-time event delivery (call notifications, presence, typing indicators). No separate relay service is required.

### Configuration

The WebSocket endpoint is configured via environment variables:
- `SERVER_SECRET`: 64-hex-char root secret from which the server derives its event signing key
- Max message size is fixed at 64 KB (`MAX_MESSAGE_SIZE`, `apps/worker/routes/ws.ts`) and the event-key epoch at 24 hours (`EVENT_EPOCH_SECONDS`, `apps/worker/lib/ws-events.ts`); neither is configurable

### Authentication

Clients authenticate to the WebSocket using the same session token or signed auth token used for REST API requests:

1. Client opens WebSocket connection to `wss://api.example.com/ws`
2. Client sends auth message with session token or signed challenge
3. Server verifies auth and associates connection with user identity
4. Server pushes hub-scoped events to which the user has access

### Security Properties

- **Server-only publishing**: Only the server publishes events — clients receive only
- **Content encryption**: All event content encrypted with epoch-rotating server event key (AES-256-GCM + HKDF, 24h epoch rotation) with per-hub key scoping
- **Auth verification**: All connections must authenticate before receiving events
- **Hub scoping**: Events are filtered server-side — clients only receive events for hubs they are members of

### Blast/Broadcast Rate Limiting

The blast system sends bulk messages to subscriber lists. Rate limiting is configured per-hub via the admin UI (stored in `blast_settings` table) with the following defaults:

| Setting | Default | Description |
|---------|---------|-------------|
| `maxBlastsPerDay` | 10 | Maximum blast sends per hub per calendar day |
| `rateLimitPerSecond` | 10 | Global message send rate (across all channels) |
| `rateLimits.sms` | 10/s | Per-channel send rate |
| `rateLimits.whatsapp` | 25/s | Per-channel send rate |
| `rateLimits.signal` | 15/s | Per-channel send rate |
| `rateLimits.rcs` | 10/s | Per-channel send rate |
| `rateLimits.telegram` | 20/s | Per-channel send rate |

**Security guidance**:
- Keep `maxBlastsPerDay` at the minimum necessary for your operational needs. Lower values reduce the blast radius if an admin account is compromised.
- Ensure telephony provider accounts have sending limits configured independently (Twilio messaging limits, etc.) as a defense-in-depth measure.
- `doubleOptIn: false` is the default but **enable double opt-in** for subscriber lists containing sensitive demographics to reduce spoofed subscriptions.
- Monitor `blast_deliveries` table for unexpected delivery spikes — anomalous patterns indicate possible abuse.

### Signal-First Delivery Configuration

The messaging delivery router (`apps/worker/messaging/delivery-router.ts`) supports two configuration keys in hub messaging config:

| Key | Default | Purpose |
|-----|---------|---------|
| `preferSignalDelivery` | `true` | Route to Signal when recipient is registered; fallback to SMS/other on failure |
| `smsContentMode` | `'notification-only'` | When `'notification-only'`, SMS body is replaced with a generic "new message" notification; full content sent only via Signal or WhatsApp |

`smsContentMode: 'notification-only'` is the default. This means SMS recipients see "You have a new message" instead of the message body, preventing message content from appearing in SMS provider logs. Set to `'full'` only if you accept provider-side plaintext exposure.

### Signal-Notifier Hardening

The signal-notifier sidecar (`--profile signal`) has been hardened with:

| Feature | Configuration |
|---------|--------------|
| **Database** | PostgreSQL (migrated from SQLite) — auto-creates `signal_contacts` and `signal_audit_log` tables, in its own schema under its own role |
| **Rate limiting** | Sliding window per-IP: `/register-client` 20 req/60s (a registration makes two; requests without a valid token are counted apart, also 20 req/60s), `/notify` 120 req/60s, `/confirm`, `/unregister` and `/check` 100 req/60s. `/match` 60 req/60s in total |
| **Audit logging** | All actions (register, unregister, match, notify, notify_failed, rate_limited) logged to `signal_audit_log` with indexed `created_at` and `identifier_hash` |
| **Auth** | Timing-safe bearer token comparison; supports token rotation (current + previous key for zero-downtime rotation) |
| **Registration** | HMAC-verified registration tokens with expiry check |
| **Request size** | Bodies over 32 KB are refused (1 MB for `/match`), and identifiers over 256 characters |

**What is reachable from outside.** One path: `/notifier/register-client` on your domain, where clients register a Signal username, by GET and POST. Caddy sends it straight to the sidecar, past the app, and answers 404 for any other method and anything else under `/notifier`.

- **Docker Compose** does this for you. Caddy and the sidecar share a network of their own, `notifier-edge`. Caddy overwrites the client's `X-Forwarded-For` and `X-Real-IP` there, and the sidecar believes the one it reads only from that network. Never attach the app to it. Set `NOTIFIER_EDGE_SUBNET` if its default, `172.30.253.0/28`, is already used on the host.
- **Ansible and Helm** deploy no sidecar. The Ansible Caddy answers 404 under `/notifier`. The Helm ingress sends `/notifier` to a port nothing listens on, so your ingress controller answers 502 and the app is sent nothing.
- **With your own proxy, or a sidecar you run yourself:** send GET and POST of exactly that path to the sidecar as `/api/register-client`, and refuse every other method and the rest of `/notifier` (the sidecar answers other methods with its app-server credential check, which is not rate limited). With Helm, add your own `Exact` rule for that path, with your controller's rewrite; it outranks the chart's `/notifier` rule. With the Ansible Caddy, replace the `handle /notifier*` block in its `caddy.j2`. In Caddy:

  ```caddyfile
  @register-client {
      path /notifier/register-client
      method GET POST
  }
  handle @register-client {
      rewrite * /api/register-client
      reverse_proxy <sidecar>:3100 {
          header_up X-Real-IP {remote_host}
      }
  }
  handle /notifier* {
      respond 404
  }
  ```

  Never let the path fall through to the app: that would hand it the usernames this design keeps from it. Put the proxy and the sidecar on a network the app is not on. Then set `SIGNAL_NOTIFIER_TRUSTED_PROXIES` to your proxy's address and `SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER` to the header it overwrites. Without them every client shares one rate limit. Overwrite that header on every request: a proxy that passes a client's own value on lets the client choose its limit.
- **Never publish the sidecar's port.**

To check a throwaway Compose stack, run `deploy/docker/tests/notifier-route/run.sh <project>`; its header says what it needs.

Users' Signal usernames are encrypted at rest, and hashed for the app, under keys derived from `SIGNAL_NOTIFIER_AT_REST_SECRET`. Never give that secret to the app: it is what keeps the usernames from being recovered from what the app stores. The sidecar checks at startup that it can open its stored contacts, and refuses to start with the wrong secret. To change the secret, set the old value as `SIGNAL_NOTIFIER_AT_REST_SECRET_PREVIOUS`.

The sidecar and the app use the same Signal bridge (`signal-cli`), but only the sidecar reaches it directly. The bridge's API has no authentication, so:

- The app goes through `signal-bridge-filter`, which allows only the calls the app makes, and passes on only the fields each side needs. The list is in `deploy/docker/signal-bridge-filter.ts`.
- The bridge is on the `signal-bridge` network. Never attach the app to it, and never put the bridge on a network the app is on (`internal` and `web` in Compose, `llamenos-internal` with Ansible).
- Never publish the bridge's port.
- Point the bridge's webhook at the filter, never at the app's public address: the filter is what removes phone numbers from delivery receipts. Compose and Ansible refuse any other address.
- Set a [registration PIN](../../site/src/content/docs/en/deploy/providers/signal.md#2-register-a-phone-number), above all if the app also receives the number's texts or calls.
- Ansible does not deploy the sidecar. If you run it yourself, attach it to the `llamenos-signal-bridge` network.
- `SIGNAL_WEBHOOK_IPS`, if you set it, must list the filter's address: received messages now arrive from it.

To check a Compose checkout, run `deploy/docker/tests/signal-bridge/run.sh`. It starts the filter with stand-ins for the app and the bridge, and needs only Docker. What a compromised app server can still learn is in the [threat model](THREAT_MODEL.md#boundary-rules), boundary 8.

The sidecar connects to the same PostgreSQL instance as the main app. Ensure `SIGNAL_NOTIFIER_BEARER_TOKEN` matches between the app and sidecar configurations.

### Internal TLS

The `internal-tls` Ansible role generates a self-signed CA and per-host certificates for cross-host service communication (PostgreSQL, RustFS). Certificates include DNS SAN + IP SAN, valid for 1 year.

---

## Key Management

1. **Admin device keys**: Generated via `bun run bootstrap-admin` on a trusted device. Store securely (HSM or hardened device). Admin has separate Ed25519 signing and X25519 encryption keys.

2. **Server secret**: `openssl rand -hex 32`. Set as `SERVER_SECRET`. Must be exactly 64 hex chars. Server derives its event signing keypair via HKDF.

3. **Hub key**: Random 32 bytes, generated by admin client during hub setup. HPKE-wrapped per member (label: `LABEL_HUB_KEY_WRAP`). Rotation handled via admin UI — see [Key Revocation Runbook, Section 4](KEY_REVOCATION_RUNBOOK.md#4-hub-key-rotation-ceremony).

4. **User onboarding**: Invite system. Each user generates their own Ed25519/X25519 device keys during onboarding. Device authorized via sigchain entry signed by an existing authorized device.

5. **Device decommissioning**: Deactivate user → revoke sessions → deauthorize device via sigchain → rotate hub key → rotate PUK (exclude departed user). See [Key Revocation Runbook](KEY_REVOCATION_RUNBOOK.md).

---

## Reproducible Build Verification

```bash
scripts/verify-build.sh [version]

# Manual:
git checkout v1.0.0
docker build -f Dockerfile.build -t llamenos-verify .
docker run --rm llamenos-verify cat /app/CHECKSUMS.txt
# Compare against CHECKSUMS.txt in GitHub Release
```

Trust anchor is the **GitHub Release** (not the running application). CI generates `CHECKSUMS.txt` (SHA-256), SLSA provenance attestation, and SBOM.

---

## Regular Maintenance

| Task | Frequency | How |
|------|-----------|-----|
| OS security updates | Daily (automated) | `unattended-upgrades` or Ansible |
| Container vulnerability scan | Weekly | Trivy via `security-scan` role |
| Dependency audit | Weekly | `bun audit` / `cargo audit` |
| TLS certificate renewal | Automatic | Caddy / cert-manager |
| Database backups | Daily | Ansible backup roles (encrypted with age) |
| Audit log review | Weekly | Admin panel or database query |
| Key rotation (telephony) | Quarterly | Regenerate provider API keys |
| Docker image updates | Monthly | Pull latest pinned images, rebuild |
| Penetration testing | Annually | Engage external security firm |
| Hub key rotation | On departure + quarterly | Admin UI or CLI |

---

## Compliance Notes

### GDPR (EU)

- **Data controller**: The organization operating the hotline
- **Data processor**: VPS hosting provider
- **Data processing agreement**: Required with the hosting provider
- **Right to erasure**: Admin can delete user accounts and notes. Sigchain deauthorization is permanent, and a user's sigchain is never deleted in either erasure mode (#3278): it holds public keys and signatures only, and hub-chain verification takes it as input, so removing it would make every hub link the user's devices signed unverifiable for every member. A deleted user who has a chain keeps a pubkey-only identity row; everything else is removed. A pending member's signed invite keeps naming its inviter for the same reason.
- **Data minimization**: Phone numbers hashed, caller numbers not stored in plaintext, blind indexes for CMS search
- **Encryption**: E2EE for notes satisfies Article 32 (security of processing)
- **Breach notification**: 72-hour window — monitor audit logs for unauthorized access

### HIPAA (US, if applicable)

- Llamenos does NOT claim HIPAA compliance out of the box
- E2EE notes satisfy encryption at-rest and in-transit requirements
- Audit logging satisfies some HIPAA requirements
- Additional BAAs with hosting providers required if used in healthcare context

---

## Revision History

| Date | Version | Changes |
|------|---------|---------|
| 2026-12-31 | 2.3 | The app reaches the Signal bridge only through `signal-bridge-filter` (#4281) |
| 2026-05-18 | 2.2 | EP01–EP09 update: removed stale Strfry/Nostr relay pod from Kubernetes NetworkPolicy section (relay is now built-in WebSocket at /ws, no separate pod); added blast/broadcast rate limiting configuration guidance (maxBlastsPerDay, per-channel limits, security recommendations) |
| 2026-05-03 | 2.1 | Post-hardening: updated WebSocket section for built-in endpoint (no separate relay); corrected event age limits (300s, not 24h); Signal-first delivery and SMS notification-only mode config; updated hub event encryption cipher (XChaCha20-Poly1305 + epoch rotation) |
| 2026-05-02 | 2.0 | Complete rewrite: removed Cloudflare Workers section (backend is Bun+PostgreSQL, not CF Workers), updated to match actual deploy/ configs (Ansible roles, Docker Compose overlays, Helm templates, Caddyfile.production), HPKE replaces ECIES, device keys replace nsec, added sigchain/PUK references, added split-origin production Caddyfile, added internal TLS, added security scanning role |
| 2026-02-25 | 1.2 | Added Caddy section, WebSocket operations, reproducible builds |
| 2026-02-23 | 1.0 | Initial deployment hardening guide |
