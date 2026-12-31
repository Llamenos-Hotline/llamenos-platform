# Contributing to Llamenos

Llamenos is a monorepo containing the backend (Bun + PostgreSQL), Tauri desktop app,
iOS and Android clients, shared Rust crypto, and protocol codegen. Pick the area you
want to work on — you don't need to set up all platforms.

---

## Prerequisites

**All contributors need:**
- [mise](https://mise.jdx.dev/) — polyglot version manager (`curl https://mise.run | sh`)
- [Docker](https://docs.docker.com/get-docker/) — for local backing services (PostgreSQL, object storage)
- Git

**Backend, Desktop (Tauri) or Crypto (Rust):**
- [Rust](https://rustup.rs/) — install rustup; toolchain version is managed per workspace by `rust-toolchain.toml`. The backend needs it because it loads the crypto crate as a native library
- A C toolchain for linking (`build-essential` on Debian/Ubuntu, the Xcode command line tools on macOS)

**Android:**
- Android SDK with NDK r27 — install via Android Studio SDK Manager

**iOS (macOS only):**
- Xcode 16+ — install from the App Store
- `xcodegen` (`brew install xcodegen`)

### mise manages: Bun, JDK 17, Ruby (Fastlane)

After installing mise, one command installs all pinned versions:

```bash
mise install     # installs Bun 1.5.0, JDK 17, Ruby 3.3
```

**Bumping Bun:** one Bun version everywhere (#3865) — `.mise.toml`, CI's installer
(`.github/actions/setup-bun/install.sh`: the version and the digests that
`scripts/ci/bun-release-digests.sh <version>` prints), every remaining `BUN_VERSION` and
every shipped image move together in ONE PR, enforced by
`scripts/ci/bun-version-pins.test.ts` (Dependabot ignores the base image for this
reason). Refresh the image digests with `scripts/update-image-digests.sh` and
paste them into every site that script names.

**Ruby / Fastlane:** both `apps/ios/fastlane` and `apps/android/fastlane` use Fastlane for
App Store / Play Store delivery. After `mise install`, install the Fastlane gems:

```bash
cd apps/ios && bundle install    # installs Fastlane into apps/ios/vendor/bundle/
```

**Rust:** mise does _not_ pin Rust — `apps/desktop/rust-toolchain.toml` and
`packages/crypto/rust-toolchain.toml` (stable) handle per-workspace pinning via rustup.

**Swift:** macOS-only; managed by Xcode. The project targets swift-tools-version 5.9 / iOS 17+.

---

## Quick Setup

```bash
git clone git@github.com:your-org/llamenos.git
cd llamenos
mise run setup        # One command: installs tools, deps, builds crypto, runs codegen
```

`mise run setup` bootstraps the entire workspace. For a faster setup that skips mobile builds:

```bash
mise run setup --quick
```

After pulling changes that affect generated code (schemas, i18n, crypto), run
`bun run worktree-setup` to bring everything back in sync:

```bash
bun run worktree-setup           # Incremental sync (timestamp-aware, skips mobile by default)
bun run worktree-setup --force   # Full rebuild
bun run worktree-setup --ios     # Include iOS crypto build
bun run worktree-setup --android # Include Android crypto build
```

Mobile builds are skipped by default for speed. Pass `--ios` or `--android` explicitly, or use branch names
like `feat/ios-*` / `feat/android-*` / `feat/mobile-*` to auto-enable them.

---

## Development Areas

### Backend

The backend is a Bun HTTP server (Hono + PostgreSQL) in `apps/worker/`.

```bash
# Build the crypto library the server loads (`mise run setup` has already done this)
bun run crypto:build:server

# Start backing services (PostgreSQL, object storage)
docker compose -f deploy/docker/docker-compose.dev.yml up -d --wait

# Create the database schema (first run, and after a pull that adds migrations)
bun run db:migrate

# Start the backend with file watching
bun run dev:server            # runs at http://localhost:3000

# Run BDD tests
bun run test:backend:bdd
```

### Desktop (Tauri)

The desktop app is a Tauri v2 shell (`apps/desktop/`) with a React frontend (`src/client/`).
`rustup` installs the Rust version pinned in `apps/desktop/rust-toolchain.toml`.

```bash
bun run tauri:dev             # starts Vite + Tauri dev app
bun run typecheck             # TypeScript check
bun run test                  # Playwright E2E (uses Tauri IPC mocks — no Rust needed)
```

### iOS

iOS requires a Mac with Xcode 16+. All `ios:*` commands SSH to a configured Mac if you're on Linux.

```bash
bun run ios:status            # Check Xcode, Rust, xcodegen status
bun run ios:setup             # First-time: install Rust targets, xcodegen
bun run ios:build             # Build the iOS app
bun run ios:test              # Run unit tests
```

See `docs/DEVELOPMENT_SETUP.md` for the Mac build-host setup.

### Android

```bash
bun run android:sdk:setup     # First-time: install Android SDK + NDK
bun run test:android          # Unit tests + lint
bun run test:android:e2e      # Cucumber BDD E2E on device/emulator
```

Changing a dependency version also means regenerating Gradle's checksum list: see
[Changing a dependency](apps/android/README.md#changing-a-dependency).

### Crypto (Rust)

The shared crypto crate lives in `packages/crypto/`. The `packages/crypto/rust-toolchain.toml`
pins `stable` with additional targets for iOS, Android, and WASM.

```bash
bun run crypto:test           # cargo test
bun run crypto:clippy         # cargo clippy
bun run crypto:fmt            # cargo fmt --check
```

---

## Protocol Codegen

Zod schemas in `packages/protocol/schemas/` are the single source of truth for all
types across TypeScript, Swift, and Kotlin. Run codegen after any schema change:

```bash
bun run codegen               # generate TS/Swift/Kotlin types
bun run codegen:check         # CI check (fails if output is stale)
```

Regenerated output in `packages/protocol/generated/` is gitignored — always run codegen
before committing schema changes.

---

## Adding a New Crypto Operation

Cryptographic operations are implemented once in Rust (`packages/crypto/`) and compiled
to native (Tauri), WASM, and UniFFI (iOS/Android).

1. **Add a domain separation label** to `packages/protocol/crypto-labels.json`
2. Run `bun run codegen` to propagate the label to TS/Swift/Kotlin constants
3. **Implement in Rust** in the appropriate module under `packages/crypto/src/`
4. **Add tests** in the Rust module (`cargo test`)
5. **Add FFI wrapper** in `packages/crypto/src/lib.rs` if needed for mobile
6. **Update `src/client/lib/platform.ts`** (desktop Tauri IPC command)
7. **Update iOS crypto service** in `apps/ios/Sources/Services/CryptoService.swift`
8. **Update Android crypto service** in `apps/android/app/src/main/java/org/llamenos/hotline/crypto/`
9. Run `bun run crypto:test:mobile` to verify FFI bindings

All crypto uses HPKE (RFC 9180 X25519-HKDF-SHA256-AES256-GCM) with Ed25519/X25519 device keys.

---

## Adding a New API Endpoint

1. **Add Zod schemas** in `packages/protocol/schemas/` — these generate types for all platforms
2. Run `bun run codegen`
3. **Add route handler** in `apps/worker/routes/`
4. **Add service method** in `apps/worker/services/`
5. **Add client method** in `src/client/lib/api.ts`
6. **Add BDD scenarios** in `packages/test-specs/features/` (see `bdd-feature-development` skill)
7. **Add iOS/Android client calls** if the feature is needed on mobile

---

## Testing

| Platform | Command | Requirements |
|----------|---------|-------------|
| Backend BDD | `bun run test:backend:bdd` | Backend running (`bun run dev:server`) |
| Desktop E2E | `bun run test` | None (uses Tauri IPC mocks) |
| Typecheck | `bun run typecheck` | None |
| Crypto | `bun run crypto:test` | Rust toolchain |
| iOS unit | `bun run ios:test` | Mac + Xcode |
| Android unit | `bun run test:android` | JDK 17 + Android SDK |

Run `bun run test:all` to orchestrate across all available platforms.

---

## Code Standards

### TypeScript

- Strict mode everywhere — no `any`, no `as` type assertions
- Use `z.infer<typeof Schema>` for types, not manual interfaces that duplicate schemas
- All user-facing strings use `t()` (i18next) — run `bun run i18n:validate:desktop` to check
- Path aliases: `@/*` → `src/client/`, `@worker/*` → `apps/worker/`, `@protocol/*` → `packages/protocol/`

### Rust

- `cargo clippy -- -D warnings` must pass before committing
- All sensitive data implements the `Zeroize` trait
- Every new crypto operation needs a domain separation label from `packages/protocol/crypto-labels.json`
- All key wrapping uses HPKE (RFC 9180 X25519-HKDF-SHA256-AES256-GCM)

### Tests

- Assertions test **behavior** (API responses, DB state) — not UI element existence
- Use `data-testid` attributes for Playwright selectors — never `getByRole('button', { name: /.../ })` for fragile matches
- Per-test DB isolation — each test creates its own hub/schema, no shared state
- No `waitForTimeout()` — use `waitFor()` with explicit conditions

---

## Commit Conventions

Commits follow [Conventional Commits](https://www.conventionalcommits.org/). We squash-merge,
so **the pull request title is the commit message**.

```
feat(worker): add ban list pagination
fix(crypto): correct HKDF label for hub key wrap
docs: update contributing guide for monorepo
test(bdd): add scenario for volunteer shift overlap
```

**The type decides what is released.** The scope only says where the change is: use any word,
or leave it out.

| Type | Use it for | Release notes | Version (before 1.0 / from 1.0) |
|------|------------|---------------|---------------------------------|
| `feat` | something new a user or self-hoster gets | yes | patch / minor |
| `fix` | a bug they could meet | yes | patch / patch |
| `perf` | faster or lighter | yes | patch / patch |
| `security`, `privacy` | a change they may need to upgrade for | yes, own section | patch / patch |
| `build`, `chore`, `ci`, `test` | build, dependencies, tooling, CI, tests | no | none |
| `docs` | documentation only | no | none |
| `refactor`, `style`, `revert` | behaviour unchanged, or put back | no | none |

A `!` after the type, or a `BREAKING CHANGE:` footer, marks a break: always in the notes, and a
minor bump before 1.0 (major after).

The types are those of
[`@commitlint/config-conventional`](https://github.com/conventional-changelog/commitlint/tree/master/%40commitlint/config-conventional#type-enum)
plus two of our own, `security` and `privacy`: for a hotline, someone deciding whether to upgrade
urgently has to see those under their own headings.

The `release-notes-scope` check compares the title with the diff and says what to change. It
refuses a `chore`, `ci`, `test`, `docs` or `build` that changes shipped code, a `feat`, `fix` or
other release-note type that changes only tests, CI or project tooling, and an unknown type.
`scripts/release/notes-scope.ts` holds the rule.

Before every push, commit first and run `bun run prepush "<the PR title>"`. It runs the cheap PR-head checks
reviewers keep finding after the fact — `i18n:untranslated` when locales change, the orchestrator audits
(`ci-tooling-inputs`, `ios-isolation`, `guards`) unless the change is docs-only, and the release-notes title
scope above — each chosen by `.github/scripts/detect-changed-platforms.sh`, the same classifier CI uses. It names
the fix for each failure and takes a few minutes.

Version bumps are managed by `knope` automatically — never manually edit `package.json`,
`Cargo.toml`, or platform version files for version bumps.

---

## Security Rules

- **Never commit secrets** — `.env` and all `.env.*` files are gitignored.
  A pre-commit hook blocks staging them. Even placeholder values look like secrets in git
  history, which is permanent.
- **No raw string literals for crypto contexts** — always use constants from
  `packages/protocol/crypto-labels.json` (generated to TS/Swift/Kotlin via codegen).
- Private keys never enter the webview — all crypto operations route through Tauri IPC
  to Rust. Always import from `src/client/lib/platform.ts`, never from `@tauri-apps/*` directly.

---

## License

AGPL-3.0-or-later. All contributions must be compatible with this license.
