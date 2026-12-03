---
name: release-deployment
description: Use when deploying the application, bumping versions, cutting releases, configuring CI/CD, managing Docker/Helm/Ansible deployments, or troubleshooting deployment issues. Also use when the user mentions "deploy", "release", "version bump", "Docker Compose", "Helm", "CI/CD", "wrangler", or needs to understand the deployment topology and release process.
---

# Release & Deployment

## Deployment Topology

The backend (Bun + PostgreSQL) is self-hosted with Docker Compose, Helm or the Ansible playbooks in `deploy/ansible/`. Cloudflare Pages hosts the marketing site only; there is no Cloudflare Worker deployment.

## CRITICAL RULE
NEVER run `wrangler pages deploy` or `wrangler deploy` directly. Always use root package.json scripts:
- `bun run deploy` / `bun run deploy:site` — deploy the marketing site (Pages)

Running `wrangler pages deploy dist` from wrong directory deploys Vite app to Pages, breaking marketing site with 404s.

## Primary: Docker Compose (deploy/docker/)

| Service | Image | Purpose | Network |
|---------|-------|---------|---------|
| app | llamenos/app | Node.js server | web + internal |
| postgres | postgres:16 | Primary database (Drizzle ORM, Bun SQL) | internal |
| caddy | caddy:2 | Reverse proxy, auto-TLS | web |
| rustfs | rustfs/rustfs | Blob storage (R2 equivalent) | internal |
| websocket | (built-in) | WebSocket real-time events | internal |
| whisper | (profile) | Transcription service | internal |
| asterisk | (profile) | PBX for self-hosted telephony | internal |
| signal-cli | (profile) | Signal messaging bridge | internal |

Required env vars: PG_PASSWORD, HMAC_SECRET, ADMIN_PUBKEY, WEBSOCKET_URL

## Helm (deploy/helm/)
- Multi-replica RollingUpdate
- External PostgreSQL required
- RustFS for blob storage
- Optional Whisper sidecar

## Ansible (deploy/ansible/)
- Automated VPS provisioning
- Docker Compose deployment
- Caddy TLS setup

## Version Management
`bun run version:bump <major|minor|patch> [description]` updates:
- package.json (root)
- apps/desktop/tauri.conf.json
- packages/crypto/Cargo.toml
- apps/ios/project.yml
- apps/android/app/build.gradle.kts
- Creates git tag, updates CHANGELOG.md

CI auto-versions from conventional commits (feat: → minor, fix: → patch).

## CI/CD Pipeline
```
build → e2e-cf + e2e-docker (parallel) → version → deploy-app + deploy-site (parallel) → release
```
- Both E2E jobs must pass before version/deploy
- Tagged releases trigger tauri-release.yml for desktop builds (Linux/macOS/Windows)
- Docker images pushed to GHCR on tags

## Desktop Builds
- `bun run tauri:build` for local release build
- `tauri-release.yml` GitHub Action for CI builds
- Reproducible builds via SOURCE_DATE_EPOCH + content-hashed filenames
- CHECKSUMS.txt + SLSA provenance in GitHub Releases

## Health Check
`GET /api/health` returns `{ status: 'ok' }` (no timestamp — info leakage prevention)

## Common Mistakes
| Mistake | Consequence | Fix |
|---------|------------|-----|
| Running wrangler deploy directly | Breaks marketing site | Use bun run deploy:* scripts |
| Forgetting HMAC_SECRET | Webhook validation fails | Generate: openssl rand -hex 32 |
| Version desync across platforms | Build failures | Always use bun run version:bump |
| Missing ADMIN_PUBKEY | No bootstrap admin | Run bun run bootstrap-admin first |
| Pushing without E2E passing | Broken deploy | CI gates on both CF + Docker E2E |


## Offline Signing Workflow

For the complete offline artifact signing and release promotion workflow, use the `/release` skill.
That skill handles: fetching staging artifacts from RustFS, reproducible build verification,
minisign signing, promoting to the release bucket, generating the Tauri updater manifest,
committing to the `llamenos-releases` audit repo, and verifying the live endpoint.

See: `.claude/skills/release-signing/SKILL.md`
