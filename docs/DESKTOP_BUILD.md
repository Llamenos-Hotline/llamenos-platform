# Desktop Build Guide

## Prerequisites

| Tool | Version | Install |
|------|---------|---------|
| Rust | 1.85+ | [rustup.rs](https://rustup.rs) |
| Bun | latest | [bun.sh](https://bun.sh) |
| Tauri CLI | 2.x | `bun install` (included as devDep) |

### Linux (Debian/Ubuntu)

```bash
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev \
  libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev
```

`libdbus-1-dev` is for the OS keystore (see [OS keystore required](#os-keystore-required)).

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

## OS keystore required

The desktop seals everything it keeps on disk — the passphrase-encrypted device key and
the chain heads it has verified — with a random 32-byte key that lives **only in the
operating system's keystore**: macOS Keychain, Windows Credential Manager, or the Linux
Secret Service (GNOME Keyring, KWallet, KeePassXC). The key never crosses IPC to the
webview. A copy of the disk without the keystore holds ciphertext that no passphrase guess
can open, which the passphrase alone could not promise (#2145).

The failed-unlock counter lives in a second keystore entry, so restarting the app does not
reset it. The tenth failure crypto-shreds the vault: the keystore key, the file
(`vault.sealed` in the app data directory) and the counter are all deleted.

**There is no fallback.** With no keystore the app shows a blocking notice and refuses to
enrol or unlock; a passphrase-only mode would be the offline-guessable state this exists to
remove. On Linux, start a Secret Service provider in your session and unlock its default
collection:

- GNOME / most desktops: `gnome-keyring-daemon --start --components=secrets` (it is usually
  already running; install `gnome-keyring` if it is not).
- KDE: enable KWallet's Secret Service interface (System Settings → KDE Wallet).
- Minimal window managers: run `gnome-keyring-daemon` from your session start-up and make
  sure a D-Bus session bus is available (`dbus-run-session`).
- Flatpak: the manifest grants `--talk-name=org.freedesktop.secrets`; the host still needs a
  provider.

Then choose **Try again** on the notice. Building needs `libdbus-1-dev` on Linux.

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

The release PR (branch `release`) is created automatically by the `knope-release-pr.yml` workflow. Merging it to `main` triggers the full release pipeline.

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
