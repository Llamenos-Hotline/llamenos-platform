# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Llámenos is a secure crisis response hotline app. Callers dial a phone number; calls are routed to on-shift volunteers via parallel ringing. Volunteers log notes in the app. Admins manage shifts, volunteers, and ban lists. The app must protect volunteer and caller identity against well-funded adversaries (nation states, right-wing groups, private hacking firms).

**Status: Pre-production.** No legacy fallbacks or data migrations needed. No production SDLC yet.

## Multi-Platform Architecture

Monorepo containing all platforms, shared crypto, and protocol definitions:

| Directory | Purpose |
|-----------|---------|
| `apps/desktop/` | Tauri v2 desktop shell (Rust) |
| `apps/worker/` | Bun HTTP server (Hono + PostgreSQL; directory name retained — rename is separate epic) |
| `apps/ios/` | Native SwiftUI iOS client |
| `apps/android/` | Native Kotlin/Compose Android client |
| `packages/crypto/` | Shared Rust crypto crate (native + UniFFI + C-ABI `server` cdylib; no WASM) |
| `packages/shared/` | Cross-boundary TypeScript types and config |
| `packages/protocol/` | JSON Schema definitions + codegen (TS/Swift/Kotlin) |
| `packages/i18n/` | Localization files + iOS/Android string codegen |

All platforms implement the same protocol: `docs/protocol/PROTOCOL.md`

## Tech Stack

- **Runtime/Package Manager**: Bun (monorepo with `workspaces`)
- **Tooling**: [mise](https://mise.jdx.dev/) — polyglot version manager; pins Bun 1.3.5, JDK 17, Ruby 3.3. Rust/Swift are NOT mise-managed (handled by `rust-toolchain.toml` / Xcode). Run `mise install` once after cloning.
- **Desktop**: Tauri v2 + Vite + TanStack Router + shadcn/ui — native Rust backend with webview frontend
- **iOS**: Native SwiftUI (iOS 17+, `@Observable`, SPM)
- **Android**: Native Kotlin 2.5/Compose (minSdk 26, Material 3, Hilt DI + KSP, AGP 9.5.3, Gradle 9.9.4)
- **Backend**: Bun HTTP server (Hono + PostgreSQL, self-hosted), Cloudflare Workers (marketing site only)
- **SIP Bridge**: Protocol-agnostic SIP bridge (`sip-bridge/`), PBX_TYPE selects the PBX: asterisk/freeswitch/kamailio; the bridge speaks ARI/ESL/JSONRPC to it
- **Shared Crypto**: `packages/crypto/` Rust crate — single auditable implementation for all platforms (native for Tauri, UniFFI for iOS/Android, a C-ABI `server` cdylib for the Bun backend via `bun:ffi`; there is no WASM build)
- **Protocol**: `packages/protocol/` JSON Schema → codegen (TypeScript, Swift, Kotlin via quicktype-core)
- **Telephony**: 8 providers via `TelephonyAdapter` interface (Twilio, SignalWire, Vonage, Plivo, Telnyx, Bandwidth, Asterisk, FreeSWITCH). `SipBridgeAdapter` base class for Asterisk and FreeSWITCH. `PBX_TYPE` env var selects the PBX (asterisk/freeswitch/kamailio) for `sip-bridge/`; the bridge speaks ARI/ESL/JSONRPC to it.
- **Auth**: Ed25519/X25519 per-device keys for E2EE + WebAuthn session tokens for multi-device support
- **i18n**: `packages/i18n/` — 22 locales (source of truth: `packages/i18n/languages.ts`; never hardcode a count/list elsewhere — `bun run i18n:validate` fails loudly if one drifts from `packages/i18n/locales/`) + codegen for iOS `.strings` and Android `strings.xml`
- **Deployment**: Docker Compose / Helm (VPS self-hosted), provisioned by the Ansible playbooks in `deploy/ansible/`. **Ingress is Caddy on the origin host** — it terminates TLS itself with a Let's Encrypt certificate (`deploy/ansible/roles/llamenos-caddy/templates/caddy.j2`). There is no Cloudflare Tunnel and no CDN in front of it. EU/GDPR-compatible. **Publishing (site, apps, ISOs, Docker images) is local-only; CI builds and gates but never ships** — see "Publishing vs deploying" under Development Commands.
- **Testing**: E2E via Playwright (desktop), XCUITest (iOS), Compose UI tests (Android), Cucumber BDD (Android E2E), backend BDD; Rust tests via `cargo test`
- **Desktop Security**: Tauri Stronghold (encrypted vault), isolation pattern, CSP, single-instance
- **Load Testing**: k6-based load tests for calls, messages, and mixed traffic (`bun run load:*`)

## Architecture Roles

| Role | Can See | Can Do |
|------|---------|--------|
| **Caller** | Nothing (GSM phone) | Call the hotline number |
| **User with Volunteer role** | Own notes only | Answer calls, write notes during shift |
| **Admin** | All notes, audit logs, active calls, billing data | Manage volunteers, shifts, ban lists, spam mitigation settings |

## Security Requirements

These are non-negotiable architectural constraints, not guidelines:

- **E2EE / zero-knowledge**: The server should not be able to read call notes, transcripts, or PII. Encrypt at rest minimum; E2EE where feasible.
- **User identity protection**: Personal info (name, phone) visible only to admins, never to other users or callers.
- **Call spam mitigation**: Real-time ban lists, optional CAPTCHA-like voice bot detection (randomized digit input), network-level rate limiting. Admins toggle these in real-time.
- **Audit logging**: Every call answered, every note created — visible to admins only.
- **GDPR compliance**: EU parent org, data handling must comply.

## Directory Structure

```
apps/
  desktop/            # Tauri v2 desktop shell (Rust)
    src/lib.rs        # Tauri setup (plugins, tray, IPC handlers)
    src/crypto.rs     # IPC command wrappers delegating to packages/crypto
    Cargo.toml        # Dependencies including packages/crypto path dep
    tauri.conf.json   # Tauri config (CSP, window, bundle, plugins)
    capabilities/     # Tauri capability permissions
  worker/             # Bun HTTP server (Hono + PostgreSQL; directory name retained — rename is separate epic)
    routes/           # Hono route handlers
    db/               # Drizzle ORM schemas + migrations (bun-jsonb custom type)
    services/         # Business logic service classes
    telephony/        # TelephonyAdapter interface + 8 adapters (incl. SipBridgeAdapter base)
    messaging/        # MessagingAdapter interface + SMS, WhatsApp, Signal, Telegram, RCS adapters
    lib/              # Auth, crypto, webauthn utilities
    # (no wrangler.jsonc — see site/wrangler.jsonc for marketing site)
  ios/                # Native SwiftUI iOS client
    Sources/          # Swift source (App/, Services/, Views/, ViewModels/)
    Tests/            # XCTest + XCUITest
    Package.swift     # SPM config
  android/            # Native Kotlin/Compose Android client
    app/src/main/     # Kotlin source (crypto/, api/, ui/, di/, service/)
    gradle/           # Version catalog (libs.versions.toml)
sip-bridge/           # Protocol-agnostic SIP bridge (replaces asterisk-bridge/); PBX_TYPE selects the PBX: asterisk/freeswitch/kamailio
signal-notifier/      # Zero-knowledge Signal notification sidecar (port 3100; HMAC-hashed contact resolution)
packages/
  crypto/             # Shared Rust crypto crate (native + UniFFI + C-ABI server cdylib)
    src/              # Rust source (HPKE/X25519-HKDF-SHA256-AES256-GCM, Ed25519, Argon2id, HKDF, AES-256-GCM, Shamir, SFrame)
    scripts/          # Build scripts (build-mobile.sh for iOS/Android)
    Cargo.toml        # Crate config
  shared/             # Cross-boundary TypeScript types and config
    types.ts          # Shared types (CustomFieldDefinition, NotePayload, etc.)
    crypto-labels.ts  # Domain separation constants (re-exported from protocol)
  protocol/           # Cross-platform type codegen (Zod → quicktype)
    schemas/          # 80+ Zod schema files (source of truth for all types)
    tools/codegen.ts  # Zod → toJSONSchema() → quicktype → TS/Swift/Kotlin (with Kotlin default injection + Swift renaming)
    tools/schema-registry.ts  # Maps 85+ Zod schemas to named JSON Schemas
    openapi-snapshot.json     # OpenAPI spec snapshot (written by dev server on startup)
    generated/        # Auto-generated types — GITIGNORED (typescript/, swift/, kotlin/)
    crypto-labels.json # Domain separation constants (source of truth; see file for current count)
  i18n/               # Localization package
    locales/          # 22 locale JSON files — see packages/i18n/languages.ts for the current list
    languages.ts      # Language config (codes, labels, Twilio voice IDs)
    tools/            # i18n-codegen.ts → iOS .strings + Android strings.xml + Kotlin I18n.kt
                      # validate-strings.ts → cross-platform string ref validator
  test-specs/         # Cross-platform BDD Gherkin specs (129 .feature files tagged @backend/@desktop/@ios/@android)
    features/         # Gherkin feature files (core/, admin/, security/, shifts/, platform/{desktop,mobile}/)
    tools/validate-coverage.ts  # Cross-platform scenario-to-implementation coverage checker
src/
  client/             # Frontend SPA (Vite + React)
    routes/           # TanStack file-based routes
    components/       # App components + ui/ (shadcn primitives)
    lib/              # Client utilities (auth, platform, ws, i18n, hooks)
      platform.ts     # Platform abstraction — Tauri IPC to Rust CryptoState
tests/
  mocks/              # Tauri IPC mock layer for Playwright test builds
  steps/              # BDD step definitions organized by domain (backend-owned)
docs/
  protocol/PROTOCOL.md  # Cross-platform wire format, crypto, API, permission spec
  epics/              # Feature epic documents
```

**Path aliases** (tsconfig.json + vite.config.ts):
- `@/*` → `./src/client/*`
- `@worker/*` → `./apps/worker/*`
- `@shared/*` → `./packages/shared/*`
- `@protocol/*` → `./packages/protocol/*`
- `@llamenos/i18n` → `./packages/i18n/index.ts`

## Key Technical Patterns

- **Multi-hub routing axiom**: Any authenticated user — regardless of role — can be a member of multiple hubs simultaneously. The app must receive calls, push notifications, and relay events from ALL member hubs regardless of which hub is currently active in the UI. The active hub controls browsing context only. **Never gate incoming call or notification handling on active hub state.** Background push handlers must never call `setActiveHub` — only explicit user tap actions or the app-unlocked call answer path may switch the active hub.
- **TelephonyAdapter**: Abstract interface for 8 voice providers (Twilio, SignalWire, Vonage, Plivo, Telnyx, Bandwidth, Asterisk, FreeSWITCH). `SipBridgeAdapter` is a shared base class for Asterisk and FreeSWITCH. `PBX_TYPE` env var selects the PBX (asterisk/freeswitch/kamailio) for `sip-bridge/`; the bridge speaks ARI/ESL/JSONRPC to it. All telephony logic goes through this adapter — never call provider APIs directly from business logic.
- **MessagingAdapter**: Abstract interface for text messaging channels (SMS, WhatsApp, Signal, Telegram, RCS/Google RBM). Signal adapter is complete (receipts, reactions, typing, registration, retry queue, identity trust, failover). Inbound webhooks route to the conversation service.
- **Parallel ringing**: All on-shift, non-busy volunteers ring simultaneously. First pickup terminates other calls.
- **Shift routing**: Automated, recurring schedule with ring groups. Fallback group if no schedule is defined.
- **E2EE notes**: Per-note forward secrecy — a unique random 32-byte key per note; the payload is encrypted with AES-256-GCM and the key is HPKE-wrapped directly for each reader's device encryption pubkey (`encrypt_note` / `seal_multi_reader` in `packages/crypto/src/encryption.rs`). Dual-encrypted: one envelope for the author, one for each admin (multi-admin envelopes). **Planned, not built:** a PUK → items_key → per-note-key cascade with cascading lazy key rotation. Today only the PUK level exists (`packages/crypto/src/puk.rs`: subkey derivation and CLKR chain links, exposed over UniFFI/IPC and the `/api/puk/envelopes` routes) and note encryption does not use it. `LABEL_ITEMS_KEY_EXPORT` and `LABEL_NOTE_EPOCH_KEY` are reserved in the registry but have no code behind them.
- **E2EE messaging**: Per-message envelope encryption — random symmetric key, HPKE-wrapped for assigned volunteer + each admin. Server encrypts inbound on webhook receipt, discards plaintext immediately.
- **HPKE crypto**: RFC 9180 X25519-HKDF-SHA256-AES256-GCM replaces secp256k1 ECIES everywhere. Ed25519/X25519 per-device keys (no more single nsec per user). Label enforcement at decrypt (Albrecht defense — domain separation labels defined in `packages/protocol/crypto-labels.json`).
- **User sigchain**: Append-only hash-chained, Ed25519-signed device authorization records. PUK (Per-User Key) with Cascading Lazy Key Rotation. MLS was retired in favour of the reader-group model (#2961) and removed with the `mls` feature (#3203).
- **SFrame voice E2EE (planned, not shipped)**: `packages/crypto/src/sframe.rs` has the frame format and a key schedule, but no client encrypts frames. SFrame is planned for app-to-app calls only (volunteer↔volunteer, volunteer↔admin), keyed per call with a call key sealed to participants. Hotline calls are hop-by-hop DTLS-SRTP, because the PBX has to decrypt. Part of #2973.
- **Platform abstraction**: `src/client/lib/platform.ts` is Tauri-only — all crypto calls route through Rust via IPC. Device private keys NEVER enter the webview. Always import from `platform.ts`, never from `@tauri-apps/*` directly.
- **packages/crypto**: Shared Rust crypto crate (formerly separate `llamenos-core` repo). All crypto operations (HPKE, Ed25519, Argon2id, HKDF, AES-256-GCM, Shamir, SFrame) implemented once in Rust, compiled to native (Tauri), UniFFI (iOS/Android) and a C-ABI `server` cdylib loaded by `packages/crypto/ffi.ts` via `bun:ffi` (Bun backend). **There is no WASM build** (no `wasm-bindgen` dependency, no build script; `packages/crypto/rust-toolchain.toml` still lists the `wasm32-unknown-unknown` target, which nothing builds). XChaCha20-Poly1305 and Schnorr were removed from the crate — see `packages/crypto/CLAUDE.md` for the current module list. Desktop links via `apps/desktop/Cargo.toml` path dep to `../../packages/crypto`.
- **Signal notification sidecar**: `signal-notifier/` at port 3100. Zero-knowledge: resolves contacts via HMAC-hashed identifiers, never stores plaintext phone numbers. Shared `SIGNAL_NOTIFIER_BEARER_TOKEN` between app and sidecar.
- **Firehose inference agent**: LLM-powered message extraction using OpenAI-compatible SDK. Processes incoming message streams for structured data extraction.
- **Blast/Broadcast service**: PostgreSQL-backed delivery queue with per-channel rate limiting. Manages batched delivery of bulk messages (SMS/WhatsApp/Signal/Telegram/RCS) with per-recipient status tracking and retry logic.
- **Kubernetes health probes**: `/api/health/ready` and `/api/health/live` endpoints (the app mounts under `/api` — see `apps/worker/app.ts`). Prometheus ServiceMonitor configured. Caddyfile.production with security headers. Ansible preflight + smoke-check playbooks.
- **Protocol codegen**: `packages/protocol/tools/codegen.ts` generates Swift Codable structs and Kotlin @Serializable data classes from Zod schemas (via `toJSONSchema()` + quicktype). Also generates crypto label constants from `crypto-labels.json`. Zod schemas in `packages/protocol/schemas/` are the single source of truth (moved from `apps/worker/schemas/`). Schema registry in `packages/protocol/tools/schema-registry.ts` maps 85+ Zod schemas to named types. Kotlin post-processor injects `@Serializable` defaults for `.optional().default()` fields. Swift post-processor strips convenience extensions, adds `Sendable`, renames 15 types that shadow builtins. Run `bun run codegen` after schema changes. Generated output is gitignored — codegen runs as a build prerequisite.
- **Key management**: PIN-encrypted per-device Ed25519/X25519 keys stored in Tauri Store (desktop), iOS Keychain, or Android Keystore (EncryptedSharedPreferences). Rust CryptoState holds device private key; UI only sees pubkey. Device linking via ephemeral ECDH provisioning rooms. User sigchain authorizes new devices.
- **Tauri IPC mock for tests**: Playwright tests run in a regular browser. `PLAYWRIGHT_TEST=true` triggers Vite aliases that route `@tauri-apps/api/core` and `@tauri-apps/plugin-store` to JS mock implementations in `tests/mocks/`. The mock maintains a CryptoState that mirrors the Rust side.
- **Mobile crypto**: iOS uses UniFFI XCFramework from `packages/crypto/`, Android uses JNI `.so` files. Both wrap CryptoService as a singleton — device private key is private and never leaves the service layer.
- **Hub key distribution**: Random 32 bytes (`crypto.getRandomValues`), HPKE-wrapped individually per member via `LABEL_HUB_KEY_WRAP`. Rotation on member departure excludes departed member.
- **Client-side transcription**: WASM Whisper via `@huggingface/transformers` ONNX runtime. AudioWorklet ring buffer → Web Worker isolation. Audio never leaves the browser.
- **Reproducible builds**: `Dockerfile.build` with `SOURCE_DATE_EPOCH`, content-hashed filenames. `CHECKSUMS.txt` in GitHub Releases. SLSA provenance + SBOM + cosign. knope manages release PRs automatically — never manually bump versions. Verification via `scripts/verify-build.sh`.
- **Hash-chained audit log**: SHA-256 chain with `previousEntryHash` + `entryHash` for tamper detection (Epic 77).
- **Domain separation**: All crypto context constants defined in `packages/protocol/crypto-labels.json` (source of truth for the label **strings**; see file for current count), generated to TS/Swift/Kotlin via codegen. NEVER use raw string literals for crypto contexts. Label enforced at decrypt (Albrecht defense). Each label also has a pinned index in `LABEL_REGISTRY` (`packages/crypto/src/labels.rs`), whose order the JSON does not follow; the index is used for membership and is **not** on the wire (see Gotchas).

## Gotchas

- **`MISROUTED` is a routing fact, not a failure**: an issue whose lane owns none of the paths it cites is re-labelled to the owning lane before any worker launches, and costs no attempt. `needs-human` means a human must act; never use it to park work that is only in the wrong lane.
- `@noble/ciphers` and `@noble/hashes` require `.js` extension in imports (e.g., `@noble/ciphers/chacha.js`)
- `schnorr` is a separate named export: `import { schnorr } from '@noble/curves/secp256k1.js'`
- Hub key is random bytes, NOT derived from any identity key — see `hub-key-manager.ts`
- **`asterisk-bridge/` no longer exists** — replaced by `sip-bridge/`. Use `PBX_TYPE` env var to select the PBX (asterisk/freeswitch/kamailio); the bridge speaks ARI/ESL/JSONRPC to it.
- **HPKE replaces ECIES**: All new key-wrapping code must use HPKE (RFC 9180 X25519-HKDF-SHA256-AES256-GCM). No secp256k1 ECIES for new features.
- **Per-device keys, not nsec**: Users have Ed25519/X25519 device keys authorized via sigchain. `nsec` is no longer the identity primitive.
- **The label registry index is a pinned identity, NOT a wire field**: an HPKE envelope is `{enc, ct}`, both lowercase hex, with no version and no label identifier; the label and AAD come from the shape being sealed or opened (`packages/crypto/src/shape.rs`; `docs/protocol/PROTOCOL.md` §2.2). `LABEL_REGISTRY` (`packages/crypto/src/labels.rs`) is used for **membership** — sealing under an unregistered label is refused. `packages/protocol/crypto-labels.json` is the source of truth for the label **strings**, and feeds codegen to TS/Swift/Kotlin. Its `labels` member is a JSON **object** whose key order is incidental and does NOT match the registry (key position 52 is `LABEL_NOTE_EPOCH_KEY`; `LABEL_REGISTRY[52]` is `LABEL_MLS_PROVISION`) — its `description` says so. **Never read a registry index out of the JSON.** CI pins the indices: `label_registry_matches_json` / `label_count_matches_json` check membership and count, and `label_registry_indices_are_append_only` (#1646) checks every index against `packages/crypto/label-registry.wire.snapshot`, failing on insertion, reordering, removal or tombstone reuse (index 53 is a permanent `""` TOMBSTONE for a removed label). Appending a label: add it to the registry END (never reorder, never reuse a tombstone), regenerate the snapshot (the diff must be additions at the end only). A label append is a contract change, so it is ONE PR authored by `shared` covering the crate, protocol, bindings and consumers together (#2979) — never one PR per platform.
- **The SIP edge authenticates the carrier; the PBX never identifies it by source IP** (#3232): behind Kamailio every request reaches Asterisk from Kamailio's address, so an `identify` on the edge would make everything that can reach published UDP/TCP 5060 the carrier. Kamailio strips `X-Llamenos-Trunk` from every request, answers a 5060 source that is neither the PBX nor on the carrier list the app serves it (`GET /internal/sip-edge/carrier-sources`, written by the same `create-sip-trunk` call that writes the `identify`; there is no `SIP_CARRIER_SOURCES` / `kamailio_carrier_sources` any more, #3240) with `403`, and stamps the header only on a carrier source; Asterisk identifies relayed carrier traffic as the trunk by it (`endpoint_identifier_order = username,header`, `match_header`), and by nothing else (#3249): the trunk endpoint says `identify_by: header` and its registration sets no `line`, because `username` would otherwise match a From user of `trunk` and a `line` parameter is writable in any Request-URI. An endpoint without inbound digest `auth` must never be identifiable by `username`/`auth_username`, there is no `anonymous` endpoint or identifier, and a registration trunk's calls are identified like any carrier's (the edge stamps the header on the carrier's source address) — `pbx-endpoint-identification.test.ts` walks every endpoint definition. Never add another identifier to make a carrier work. A request inside a dialog is relayed to the request-URI its sender chose, so the edge relays one only for a dialog it recorded itself (the `dialog` module, `dlg_manage()` on every INVITE; the PBX is the one source believed without it) and never honours a Route's `received` for it (#3239) — a source-address check on the proxy's own second pass over the PBX's BYE broke teardown, because the PBX's Record-Route is rewritten to the proxy's raw interface address. `inboundMatch` on `create-sip-trunk` is the CARRIER's addresses (the edge's allowlist) — never document or accept naming the edge. The header is believable because its VALUE is `<trunk id>.<SIP_TRUNK_HEADER_SECRET>`, a per-deployment secret held only by the edge and the trunk's `identify` (#3579), so a sender that reaches Asterisk without it is not the trunk; where addresses are pinned (Ansible) a pjsip ACL also refuses every internal address but the edge's, and Asterisk publishes no SIP port (a guard test enforces it) — never publish one, never weaken the secret to a literal. Keep `deploy/docker/kamailio/kamailio.cfg` and the Ansible `kamailio.cfg.j2` in step — `sip-carrier-auth.test.ts` compares them.
- **Signal notifier auth**: `SIGNAL_NOTIFIER_BEARER_TOKEN` must match between app config and `signal-notifier/` sidecar config.
- **knope manages versions**: Never manually bump `package.json`, `Cargo.toml`, or platform version files. knope auto-maintains release PRs with changelogs.
- **Tauri-only desktop**: No browser/PWA fallback. `platform.ts` always routes through Tauri IPC. Use `PLAYWRIGHT_TEST=true` for test builds that mock the IPC layer.
- **packages/crypto path dep**: `apps/desktop/Cargo.toml` references `../../packages/crypto`. No external repo needed.
- **TLS terminates on the origin host — never behind a CDN**: Caddy on the app host issues its own Let's Encrypt certificate, and `acme_ca` is pinned to Let's Encrypt with **no fallback issuer**. The Android client hard-fails on any chain that does not lead to ISRG Root X1/X2 (`apps/android/app/src/main/res/xml/network_security_config.xml`, plus an OkHttp `CertificatePinner` in `ApiService.kt`). Putting Cloudflare or any other proxy in front presents *its* chain, so the web would look healthy while every Android client is dead — the same reason the ZeroSSL fallback is disabled. Every Caddy config under `deploy/` pins it and says so, and `deploy/ansible/scripts/check-caddy-adapt.py` runs `caddy adapt` over each to prove it (a second issuer, a per-site `tls <email>` or a missing `acme_ca` fails CI); do not re-introduce a CDN. (`scripts/dev-tunnel.sh` runs `cloudflared` for **local dev webhooks only** — it is not part of any deploy path.)
- **The marketing site's docs navigation is the content collection** (#3434): a page joins the sidebar, docs menu, breadcrumbs, prev/next and overview by carrying a `nav` block (`section`, `order`, optional `label`/`parent`/`hidden`) in its `site/src/content/docs/en/` frontmatter; other locales inherit it by slug. `site/src/utils/docs-nav.ts` builds the tree and THROWS (naming the page) on a missing parent, a cycle, two siblings with one `order`, or an English page with no `nav` — there is no fallback list. Two catch-all routes (`pages/docs/[...slug].astro`, `pages/[lang]/docs/[...slug].astro`) serve every page. Run `bun run build && bun run test:built` in `site/` (needs Node ≥ 22.23.4, or `bun --bun x astro build`).
- **wrangler.jsonc**: Only exists at `site/wrangler.jsonc` (Cloudflare Pages, marketing site). No wrangler config in `apps/worker/` — the backend is Bun+PostgreSQL, not a Cloudflare Worker.
- **iOS UniFFI**: Build with `packages/crypto/scripts/build-mobile.sh ios`, copy XCFramework to `apps/ios/`. **Mobile crypto is real — there is no mock fallback on either platform.** The `#if !canImport(LlamenosCore)` stand-in types this file used to describe no longer exist anywhere under `apps/ios/`.
- **Android JNI**: Build with `packages/crypto/scripts/build-mobile.sh android`, which produces debug (test-kdf, x86_64) and release (production, ARM) variants in `dist/android/jniLibs-{debug,release}/`. Copy to `apps/android/app/src/{debug,release}/jniLibs/`. `CryptoService` calls `System.loadLibrary("llamenos_core")` and then guards every operation with `check(nativeLibLoaded)` at 31 sites — it hard-fails without the native library rather than falling back to placeholder crypto.
- **Zod `.optional().default()` pattern**: Always use `.optional().default(value)` for fields with defaults in `packages/protocol/schemas/`. Never use bare `.default(value)` — it produces wrong JSON Schema output in Zod 4, breaking Kotlin/Swift codegen defaults. The Kotlin post-processor in `codegen.ts` reads `"default"` values from JSON Schema and injects them into generated `@Serializable` data classes.
- **…and it collides with `.partial()` (#1643)**: `.partial()` makes a field optional but does NOT strip its inner `.default()`, so a PATCH body derived as `createXBodySchema.partial()` MATERIALISES a default for every key the client omitted. `update.parse({})` on a create schema carrying `assignedTo: z.array(...).optional().default([])` returns `{"assignedTo":[]}` — and a service that writes a column only `if (input.field !== undefined)` cannot tell that apart from an explicit clear. Live consequences: `records.ts` clears assignees and wipes `blindIndexes` (client-computed HMACs the server cannot rebuild), `events.ts` wipes `blindIndexes` and resets `locationPrecision` — a privacy control — and the `platform-settings.ts` sub-schemas reset `sessionPolicy` to its default session and inactivity ceilings, silently weakening session security. `contacts-v2.ts` is the only `.partial()` schema in the repo that is safe, because its create schema declares no defaults. **Deriving a PATCH schema from a create schema requires stripping the defaults** — never `create.partial()` on a schema that has any.
- **Schemas moved to protocol**: All Zod schemas live in `packages/protocol/schemas/` (moved from `apps/worker/schemas/`). Worker routes import from `@protocol/schemas`. Old epic docs may reference the old path — the new path is canonical.
- **mise version management**: `.mise.toml` pins Bun 1.3.5, JDK 17, Ruby 3.3. Rust is NOT pinned in mise — `rust-toolchain.toml` files handle it via rustup. Swift is NOT pinned — managed by Xcode. Use `.mise.local.toml` for personal overrides; never edit `.mise.toml` for local preferences.
- **Run `mise install` after pulling**: Tool versions in `.mise.toml` may change between commits.
- **Load testing**: k6-based load tests available via `bun run load:*` scripts for performance validation

## Development Commands

### First-Time Setup

```bash
mise install          # Install pinned Bun, JDK 17, Ruby — run once after cloning or pulling
mise run --list       # Discover all available mise tasks (discovery helpers for new contributors)
                      # All `bun run` scripts continue to work unchanged; mise tasks are wrappers
```

After `mise install`, install Ruby gems for Fastlane: `cd apps/ios && bundle install`

### Workspace Bootstrap

```bash
mise run setup              # First-time full setup (installs tools, deps, builds crypto, runs codegen)
mise run setup --quick      # Skip mobile builds (desktop/backend only)
bun run worktree-setup      # Incremental sync (codegen + crypto artifacts) — run by hand in a new worktree
bun run worktree-setup --force   # Full rebuild without timestamp checks
bun run worktree-setup --ios     # Include iOS crypto build
bun run worktree-setup --android # Include Android crypto build
```

Mobile builds are skipped by default for speed. Pass `--ios` or `--android` explicitly, or use branch names like `feat/ios-*` / `feat/android-*` / `feat/mobile-*` to auto-enable them.

### Local Backend Setup (REQUIRED for backend development and testing)

**Always use dev compose (backing services) + `bun run dev:server` (app with file watching):**

```bash
# 1. Start backing services (PostgreSQL, RustFS)
docker compose -f deploy/docker/docker-compose.dev.yml up -d

# Optional profiles: --profile signal  --profile telephony  --profile inference  --profile monitoring
# telephony profile adds Kamailio + CoTURN; signal adds signal-notifier sidecar

# 2. Start app locally (auto-reloads on code changes via --watch)
bun run dev:server

# 3. Run backend BDD tests
bun run test:backend:bdd

# 4. Full sidecar integration tests (signal-notifier, inference agent, etc.)
scripts/test-integration-full.sh
```

**NEVER use the production compose** (`deploy/docker/docker-compose.yml`) for local development or testing. It bundles the app into a Docker image that won't reflect code changes until rebuilt. The `docker-compose.ci.yml` overlay is for CI; `docker-compose.production.yml` overlay is for production.

```bash
# iOS (runs on a Mac)
bun run ios:status                       # Check Xcode, Rust, xcodegen status
bun run ios:setup                        # First-time: install Rust targets, xcodegen, xcbeautify
bun run ios:build                        # Build iOS app (auto-generates .xcodeproj)
bun run ios:test                         # Run unit tests (LlamenosTests)
bun run ios:uitest                       # Run XCUITests on simulator
bun run ios:xcframework                  # Build LlamenosCoreFFI XCFramework from Rust
bun run ios:all                          # xcframework + build + test + uitest
bun run crypto:test:mobile               # Rust crypto tests with mobile FFI

# Desktop (runs on Linux machine)
bun install                              # Install dependencies
bun run tauri:dev                        # Tauri desktop dev (Vite + Rust backend)
bun run tauri:build                      # Tauri desktop release build
bun run dev                              # Vite dev server (test builds only — no Rust backend)

# Backend (runs on Linux machine)
bun run dev:server                       # Bun HTTP server with file watching

# Build & Test (runs on Linux machine)
bun run build                            # Vite build → dist/client/
bun run typecheck                        # Type check (tsc --noEmit)
bun run test                             # Run all Playwright E2E tests (auto-builds with mocks)
bun run test:ui                          # Playwright UI mode
bun run test:build                       # Vite build with Tauri IPC mocks (for Playwright)

# Crypto (Rust — runs on either machine)
bun run crypto:test                      # cargo test on packages/crypto
bun run crypto:test:mobile               # cargo test with --features mobile (FFI tests)
bun run crypto:clippy                    # cargo clippy on packages/crypto
bun run crypto:fmt                       # cargo fmt --check on packages/crypto

# Codegen (runs on either machine)
bun run codegen                          # Generate TS/Swift/Kotlin types from Zod schemas (via quicktype)
bun run i18n:codegen                     # Generate iOS .strings + Android strings.xml + Kotlin I18n.kt
bun run i18n:validate                    # Check locale completeness
bun run i18n:validate:android            # Validate R.string.* refs match codegen output
bun run i18n:validate:ios                # Validate localized string refs in Swift
bun run i18n:validate:desktop            # Validate t('key') calls match en.json
bun run i18n:validate:all                # Run all three validators

# Unified Test Orchestration (runs on either machine)
bun run test:all                         # Codegen + build + test ALL available platforms
bun run test:changed                     # Only test platforms affected by git changes
bun run test:feature <name>              # Run tests matching a feature name across platforms
bun run test:desktop                     # Desktop: codegen → typecheck → playwright
bun run test:ios                         # iOS: codegen → xcodebuild → unit + UI tests
bun run test:android                     # Android: codegen → gradle unit + lint + androidTest
bun run test:worker                      # Worker: codegen → typecheck → integration tests
bun run test:crypto                      # Crypto: cargo test + clippy
bun run test:backend:bdd                 # Backend BDD against local backend (API-level)

# Marketing site (Cloudflare Pages), run locally — see "What this repo holds" below.
# `deploy` is an alias for `deploy:site`. A self-hosted server is deployed with the Ansible
# playbooks in `deploy/ansible/` (`deploy/scripts/deploy-self-hosted.sh`); it has no `bun run`
# script and no workflow.
bun run deploy                           # Marketing site (alias for deploy:site)
bun run deploy:site                      # Marketing site

# Android (runs on Linux machine)
bun run test:android                     # Unit tests + lint + build androidTest APK
bun run test:android:e2e                 # Cucumber BDD E2E on connected device/emulator

# Version Management (managed by knope — do NOT manually edit version files)
bun run version:bump <major|minor|patch> [description]     # Bump version across ALL platforms via knope

# Utilities
bun run bootstrap-admin                  # Generate admin keypair
```

**What this repo holds: apply the self-hoster test.** This repo is the complete, self-hostable product. Before writing a file, issue, PR, comment, commit message or release note, ask: **does someone running their own instance, or someone verifying our releases, need this?** If yes, write it here, in the generic form a self-hoster uses.

- **Write here:**
  - source, protocol, specs and tests;
  - the CI that builds, tests and gates;
  - self-hosting infra: Ansible roles and playbooks, compose, Helm, `*.example` configs with placeholders, `deploy/scripts/deploy-self-hosted.sh` and the self-hosting docs;
  - monitoring and alerts with generic defaults;
  - what verification needs: public signing keys, certificate pins, reproducible-build steps, and release checksums, SBOM and provenance;
  - the client-facing service names the apps ship with (`api.`, `push.`, `updates.`);
  - self-hoster upgrade notes.
- **Committed files and workflow inputs carry generic values:** placeholders where an instance's hosts, users, ports, paths, inventory and vault go. Real values belong to whoever runs the instance, on their own machine.
- **The project's own instance is operator-side.** How it's hosted, deployed, signed and published lives in the operator's private notes. In public text, call it "operator-side" (for example "operator-side steps outstanding") and hand the specifics to the supervisor.
- **CI builds, tests and gates.** The release workflows assemble the GitHub Release: the tag, installers, checksums, SBOM and provenance. Leave those existing publish steps as they are. Every other publish or deploy (the marketing site, stores, images, servers) runs on the operator's machine, so a new workflow builds and verifies.
- The marketing site is the only thing that may sit on a CDN (Cloudflare Pages, published locally). That is separate from the app-host rule in Gotchas: the app host terminates TLS on the origin and must never be behind a CDN or proxy.

**Deployment rules — NEVER run `wrangler pages deploy` or `wrangler deploy` directly.** Always use `bun run deploy` or `bun run deploy:site` from the root. Running wrangler from the wrong directory will deploy the wrong artifact. Wrangler only ever touches the marketing site; the server never goes near it.

**Key config files**: `site/wrangler.jsonc` (Cloudflare Pages, marketing site only), `playwright.config.ts`, `.env` (Twilio creds + ADMIN_PUBKEY, gitignored)

## Claude Code Working Style

### Development Workflow

- **New feature**: `superpowers:brainstorming` → spec → `superpowers:writing-plans` → plan → `superpowers:executing-plans`
- **Bug fix**: `superpowers:systematic-debugging`
- **Code complete**: `superpowers:verification-before-completion` + `superpowers:requesting-code-review`

Domain skills (e.g. `bdd-feature-development`, `protocol-schema-change`) are **reference material** used during plan execution — not primary workflow entry points.

`docs/epics/` contains historical planning documents for reference. New planning uses superpowers specs (`docs/superpowers/specs/`) and plans (`docs/superpowers/plans/`).

**Fleet/CI determinism rules** (checkable invariants, each from a live failure — the count
grows, so it is deliberately not restated here) are
canonical at `docs/superpowers/specs/2026-09-11-llamenos-fleet-orchestrator-design.md#determinism-invariants`
and folded into every worker via `.claude/agents/fragments/_worker-rules.md` — read them
there, do not re-paste them here.

### Test Philosophy

1. Tests assert **behavior** (state changes, API responses, data persistence) — never assert UI element existence
2. Every test is **isolated** — per-test PostgreSQL schema, no shared state between tests
3. Tests must **pass immediately** — no `waitForTimeout()`, use DOM-native or Playwright `waitFor` only

### Parallel Agent Execution

- **One issue, one PR, one authoring lane** (#2979): dispatch a whole child issue or epic stage to ONE worker, never one per platform. The worker takes every file the fix needs; the orchestrator grants other lanes' paths at PR open and those lanes review. Independent issues for different platforms still run in parallel. A contract change (crate / protocol / vectors / bindings + consumers) is one PR authored by `shared`.
- **Test-first on changes**: Before running any suite, update tests/test infra to match the change. Never run to see what breaks.
- **After every major iteration**: Run all e2e and test suites (iOS unit, Android unit, Desktop E2E, backend BDD) to confirm green before moving on
- **Fully complete plans**: Never mark a spec/plan done before all tasks are complete. No quiet deferral. If something is incomplete, say so and keep going.

### General Rules

- Implement features completely — no stubs, no shortcuts, no TODOs
- Edit files in place; never create copies. Git history is the backup
- Keep the file tree lean. Commit frequently
- No legacy fallbacks until the app is in production
- Use context7 MCP for library documentation lookups
- Clean up unused files when pivoting. Refactor proactively
- NEVER delete or regress functionality to fix type issues or get tests passing
