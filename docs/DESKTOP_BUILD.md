# Desktop Build Guide

## Prerequisites

| Tool | Version | Install |
|------|---------|---------|
| Rust | pinned in `apps/desktop/rust-toolchain.toml` | [rustup.rs](https://rustup.rs) |
| Bun | latest | [bun.sh](https://bun.sh) |
| Tauri CLI | 2.x | `bun install` (included as devDep) |

### Linux (Debian/Ubuntu)

```bash
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev \
  libayatana-appindicator3-dev librsvg2-dev
```

### macOS

```bash
xcode-select --install
```

### Windows

Install [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-studio-build-tools/) with "Desktop development with C++".

## Setup

```bash
# Clone the monorepo
git clone git@github.com:Llamenos-Hotline/llamenos-platform.git

# Install dependencies
cd llamenos-platform
bun install

# Or use the setup script
./scripts/dev-setup.sh
```

The shared crypto crate lives in-repo at `packages/crypto/`. `apps/desktop/Cargo.toml` references it as a path dependency (`../../packages/crypto`) — no separate repo clone needed.

## Development

```bash
bun run tauri:dev
```

This starts:
1. Vite dev server (port 5173)
2. Rust compilation + Tauri window

Hot reloading works for the frontend. Rust changes require a restart.

## Release Build

```bash
bun run tauri:build
```

Outputs platform-specific installers to `apps/desktop/target/release/bundle/`.

## Type Checking

```bash
bun run typecheck
```

Always run before committing.

## Running E2E Tests

### Playwright (Web Mock)

Tests run against a mock IPC layer (no Rust backend):

```bash
bun run test              # Run all tests
bun run test:ui           # Playwright UI mode
bun run test -- --grep "smoke"  # Run specific tests
```

### Real Tauri app

To run the full desktop E2E suite against the real Tauri app:

```bash
bun run test:desktop
```

## Device-key storage

The desktop keeps the records it persists — the passphrase-encrypted device key and the
chain heads it has verified — in `vault.json` in the app data directory
(`apps/desktop/src/vault.rs`). Every write goes to a fresh temporary file created with mode
0600 on Unix, is flushed to disk, and is renamed over the old file, so a crash leaves the
old file or the new one and no other local user can read either.

**What protects the device key at rest is the passphrase envelope:** the key is encrypted
under a key derived from the passphrase with Argon2id at production cost (64 MiB, t=3,
p=4). Someone holding a copy of the disk faces one Argon2id run per guess, with no other
secret involved — which is why the strength of the passphrase matters. There is no OS
keychain dependency and no second wrap (#3207).

The failed-unlock counter lives beside the vault in `unlock-lockout.json`, so restarting the
app does not reset it (#2145). Each attempt is counted before the passphrase is checked.
5-6 failures lock unlocking for 30 s, 7-8 for 2 min, 9 for 10 min, and the tenth deletes the
vault and the counter. The `wipe_keys` and panic-wipe paths delete them too.

## Clipboard

Every copy button goes through `useSensitiveCopy` (`src/client/lib/use-sensitive-copy.ts`)
to the Rust `clipboard_copy_sensitive` command (`apps/desktop/src/clipboard.rs`); the webview
never writes the clipboard itself, and `clipboard-boundary.test.ts` fails on a direct write.
The clip expires after 60 seconds (cleared only if it still holds our text, and on quit), and
the toast states that. What the OS is asked to do:

| OS | Marker | Reported to the user |
|----|--------|----------------------|
| Windows | `ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory = 0`, `CanUploadToCloudClipboard = 0` (via `arboard`) | expires in 60 s |
| macOS | `NSPasteboardContentsCurrentHostOnly` (no Universal Clipboard) plus `org.nspasteboard.ConcealedType` (NSPasteboard directly) | expires in 60 s |
| Linux | none portable (the KDE password-manager hint is set, nothing more) | expires in 60 s, and "cannot keep it out of clipboard history or other apps" |

## Flatpak Build

```bash
flatpak-builder --user --install build-dir flatpak/org.llamenos.Hotline.yml
```

Requires `flatpak-builder` and GNOME Platform 47 runtime.

## Version Management

Versions are managed by **knope** — never edit `package.json`, `apps/desktop/tauri.conf.json`, or `Cargo.toml` version fields manually. knope keeps them in sync and maintains `CHANGELOG.md`.

```bash
# Bump version (updates package.json, tauri.conf.json, and CHANGELOG.md)
bun run version:bump patch "Bug fix release"
bun run version:bump minor "New feature"
bun run version:bump major "Breaking change"
```

The release PR (branch `release`) is created by the `knope-release-pr.yml` workflow, which each fully green main canary dispatches (it can also be run by hand). Review and squash-merge it to `main`, then manually run `release.yml` on `main` at the resulting squash commit. The release gate requires that commit to be current `main`, its parent to carry green full-regression evidence, and the associated release PR to have a current-head approval and the same reviewed tree. The workflow then tags that exact commit and runs the full release pipeline; merging the PR alone never publishes a release. Squash-merging before tagging keeps the release tag reachable from `main` for subsequent release notes and trust checks.

## Troubleshooting

### Rust crypto crate not found

`packages/crypto/` is part of the monorepo — it is not a separate repo. If you see path dependency errors, ensure you are inside the `llamenos-platform` repo root and have run `bun install`.

### Rust compilation slow

First build compiles all dependencies (~5 min). Subsequent builds are incremental (~10s).

### WebKit not found (Linux)

Install the dev package for your distro. On Ubuntu: `sudo apt install libwebkit2gtk-4.1-dev`.

## Screen-capture protection

Every window declared in `apps/desktop/tauri.conf.json` must set `contentProtected: true`
(guarded by tests in `apps/desktop/src/capture_protection.rs` and
`src/client/components/__tests__/capture-policy-notice.test.tsx`). The OS then excludes the
window from screenshots, recording and screen sharing on Windows and macOS. Linux has no such
primitive, so Linux builds show a persistent notice instead; see `docs/security/SCREEN_CAPTURE.md`.
