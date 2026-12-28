# CLAUDE.md — packages/crypto

Shared Rust cryptographic core for the Llamenos crisis response hotline platform. Lives in-repo at `packages/crypto/` — it is **not** a separate repository.

## Overview

This crate provides a single, auditable implementation of all cryptographic operations across all platforms:

- **Desktop (Tauri v2)**: Linked as a native Rust dependency (`apps/desktop/Cargo.toml` path dep)
- **iOS (native SwiftUI)**: Exposed via UniFFI XCFramework (`build-mobile.sh ios`)
- **Android (native Kotlin/Compose)**: Exposed via UniFFI JNI `.so` files (`build-mobile.sh android`)
- **Server (Bun)**: C-ABI `cdylib` built with `--features server` (`src/ffi_server.rs`), loaded by `ffi.ts` via `bun:ffi`

There is no WASM build: the Playwright test build aliases the Tauri IPC layer to the JavaScript mock in `tests/mocks/` and never loads this crate.

## Modules

| Module | Purpose |
|--------|---------|
| `labels` | Domain separation constants. Strings: `../../packages/protocol/crypto-labels.json`. Membership and identity: `LABEL_REGISTRY`, whose index is pinned append-only by `label-registry.wire.snapshot` and is not on the wire (never read an index from the JSON; never restate the count) |
| `hpke_envelope` | HPKE key wrapping/unwrapping (RFC 9180 X25519-HKDF-SHA256-AES256-GCM) |
| `encryption` | Per-note/message/file envelope encryption (HPKE + AES-256-GCM), stored multi-reader records, drafts, hub fields |
| `readers` | The one rule for turning a hub's server-served admin reader list into HPKE recipients (normalise, drop malformed, dedupe, refuse empty). Mobile calls it as `mobileResolveAdminReaders`; no client decides who counts as a reader (#1035) |
| `envelope_aad` | The one definition of an envelope AAD (mirrors `packages/shared/envelope-aad.ts`) |
| `case_record` | Case records + case comments, sealed per purpose — no platform chooses the label or AAD |
| `audit_key` | Per-user audit key (AES-256-GCM) and its HPKE wrapping |
| `backup` | Offline key backup — the one canonical backup file format (v6: signing, X25519 and X-Wing seeds, #2140, #3053) |
| `crypto_format` | The `crypto_format` a sealed row carries; `check_crypto_format` refuses unknown formats. Values pinned to `../../packages/protocol/crypto-formats.json` (#2964) |
| `erasure` | Erasure-override and device-wipe signatures |
| `shamir` | Shamir secret sharing over GF(2^8) for recovery groups |
| `kdf_params` | Argon2id parameters and the crate's one Argon2id call (`derive_argon2id_key`: lanes on the crate's own rayon pool, never the global one; the memory matrix is wiped), shared by every PIN/passphrase KDF and the desktop shell; known answers in `tests/fixtures/argon2id-kdf-vectors.json` (#3281); `test-kdf` release-build guard |
| `device_keys` | Ed25519 signing + X25519 encryption keypair generation and PIN-protected storage |
| `sigchain` | Append-only, hash-chained, Ed25519-signed device authorization records |
| `puk` | Per-User Key hierarchy + Cascading Lazy Key Rotation (CLKR) |
| `auth` | Ed25519 auth token generation/verification |
| `blind_index` | Blind indexing for server-side E2EE search (HMAC-SHA256) |
| `ban_digest` | Ban digests — RFC 9497 OPRF (ristretto255-SHA512): clients blind a typed number, the server evaluates it blindly and matches inbound callers with `evaluate` (#2759) |
| `provisioning` | X25519 ECDH device provisioning with signed claim and 6-digit SAS (the only SAS-code implementation in the crate) |
| `sas` | 10-emoji SAS over two Ed25519 keys + nonce (`LABEL_SAS_DERIVE`) — a separate ceremony from the provisioning SAS |
| `file` | v2 file segments (#3245): STREAM-sealed 1 MiB segments (AES-256-GCM, HKDF segment key, `prefix‖index‖last` nonce, AAD binding hub/file/index/last/count), Padmé layout, Merkle root over segment hashes, uploader signature, keyring-backed `file` tier ops, and the server's key-less `server_call` (`ffi_file`); vectors in `tests/fixtures/v2/file.json` |
| `sframe` | SFrame voice E2EE key derivation |
| `padding` | Power-of-2 payload padding (traffic analysis mitigation) |
| `ffi`, `ffi_v3` | UniFFI bindings for iOS/Android (`ffi`: stateless hex-boundary wrappers; `ffi_v3`: the stateful mobile session) |
| `ffi_server` | C-ABI exports for the Bun server (`--features server`) |

## No panics on a reachable path (#4082)

A panic unwinding across UniFFI, the C-ABI `server` cdylib or desktop IPC aborts the host app, so no non-test code may panic on an RNG or KDF failure or on bytes a peer sent.

- Randomness comes from `rng.rs` only: `rng::fill` / `rng::array` return `CryptoError::EncryptionFailed`. Never `getrandom(..).expect(..)` and never `rand::rngs::OsRng.gen()` (rand 0.8 panics on failure).
- `hpke` demands an infallible RNG, so `rng::OsRng` latches a failure and `rng::with_os_rng` turns it into the error. State that must not hold a key derived from a failed draw (`Keyring::rotate_group`, `mint_thread`) is changed only after `with_os_rng` returns `Ok`.
- `lib.rs` denies `clippy::expect_used`, `unwrap_used` and `panic` outside tests; an infallible derivation carries an `#[allow(.., reason = "..")]`. `rng::tests::no_panicking_rng_calls` independently fails on any `getrandom`/`OsRng` call followed by `.expect`/`.unwrap`, whatever the `#[allow]`s say.
- A new fallible export changes the UniFFI bindings: run `scripts/generate-bindings.sh sync` and `scripts/kotlin-bindings.sh sync`.
- Not covered: slice indexing (`clippy::indexing_slicing`, ~100 sites, mostly length-checked) is not denied.

## Protocol Compatibility

The authoritative reference is `../../docs/protocol/PROTOCOL.md`. Domain separation constants are defined in `../../packages/protocol/crypto-labels.json` and must match generated constants in all clients. NEVER use raw string literals for crypto contexts.

## Development

```bash
# From repo root:
bun run crypto:test          # cargo test
bun run crypto:test:mobile   # cargo test --features mobile (UniFFI tests)
bun run crypto:clippy        # cargo clippy
bun run crypto:fmt           # cargo fmt --check

# Mobile build:
./scripts/build-mobile.sh ios      # Build iOS XCFramework
./scripts/build-mobile.sh android  # Build Android JNI .so files (debug + release variants)
# Android outputs:
#   dist/android/jniLibs-debug/   — test-kdf (x86_64 emulator)
#   dist/android/jniLibs-release/ — production (arm64-v8a + armeabi-v7a)
```

## Performance gates

`benches/README.md`. `bun packages/crypto/scripts/bench-gate.ts` is the instruction-count gate (snapshot: `benches/instructions.snapshot`); `cargo test --test payload_sizes` is the payload-size gate (snapshot: `../protocol/payload-sizes.snapshot`). Both change only by an explicit, reviewed snapshot diff. Benches run at production Argon2id cost and refuse `test-kdf`.

## Feature Flags

- `mobile` — Enable UniFFI scaffolding for iOS/Android. Required for library builds targeting mobile. Without it, the static archive has zero UniFFI symbols.
- `test-kdf` — Use minimal Argon2id params (1MB/1iter/1lane) instead of production params (64MB/3iter/4lanes). For emulator/CI testing only — MUST NEVER be in `default` features or release builds.
- `bench-seams` — Seeded thread-key mint entry points for the instruction benches (`src/bench_seams.rs`). Only `scripts/bench-gate.ts` and the clippy scripts enable it; never in a shipped build.
- `uniffi-bindgen` — Extends `mobile` with the `uniffi-bindgen` CLI tool.
- There is no `mls` feature. MLS was retired in favour of the reader-group model (#2961) and `src/mls.rs`, with its `openmls` dependencies, was removed (#3201): the only published `openmls_rust_crypto` (0.6) pins `ed25519-dalek` 2 / `x25519-dalek` 2 / `curve25519-dalek` 4.1.3, which RUSTSEC-2026-0620 flags, and the first release on dalek 3 is still a release candidate. A default-off feature still puts its optional dependencies in `Cargo.lock`.
  - **`Cargo.lock` is not the build graph.** `cargo audit` scans the lockfile, which is feature-agnostic and so lists every optional dependency in the resolved graph — including ones no feature ever enables. When an advisory lands on a lockfile-only crate, establish reachability from the **build artefacts**, not from the lockfile or the advisory count; the live allowlist entries and their reasoning are in `.cargo/audit.toml`.

## Curve backend (`curve25519-dalek`)

Which field/scalar backend a build compiles decides whether RUSTSEC-2026-0620 (an AVX-512 scalar-multiplication bug in `curve25519-dalek` 1.1.0 to 5.0.0, patched in 5.1.0) could ever apply. Nothing in this repo opts in to AVX-512: no `avx512` feature, no `RUSTFLAGS`, no `target-cpu` / `target-feature`, no `.cargo/config.toml`, no nightly toolchain (`packages/crypto/rust-toolchain.toml` is `stable`, `apps/desktop/rust-toolchain.toml` pins a stable release, CI uses `dtolnay/rust-toolchain@stable`). Two defaults are easy to get wrong:

- On `x86_64` the default is **not** `serial`: `curve25519-dalek` 4.1.x selects `simd` and chooses AVX2 at run time. Its AVX-512 path is additionally gated on a `nightly` cfg, which a stable toolchain never sets.
- `curve25519-dalek` 5.x only selects its `avx512` backend at build time, when the target statically enables `avx512ifma` and `avx512vl`. The default `x86_64` target does not.

| Artifact | Targets | Backend actually compiled |
|----------|---------|---------------------------|
| Desktop (Tauri, native) | x86_64 Linux / macOS / Windows | `simd`, AVX2 chosen at run time; AVX-512 not compiled |
| Desktop (Tauri, native) | aarch64 macOS | `serial` (64-bit limbs) |
| iOS UniFFI XCFramework | aarch64 device and simulator | `serial` (64-bit limbs) |
| Android JNI `.so` | aarch64, armv7, i686, x86_64 emulator | `serial` on ARM (`armv7`/`i686` use 32-bit limbs); `simd` / AVX2 on x86_64 |
| `server` cdylib (Bun, `bun:ffi`) | x86_64 Linux (Docker) | `simd`, AVX2 chosen at run time |

This crate itself is on `curve25519-dalek` 5.1.0 (via `ed25519-dalek` 3, `x25519-dalek` 3, `hpke` 0.15 and `x-wing` 0.1.1), so it carries the fix. Re-check the lockfile, not this table, if a dependency bump changes that: `cargo tree -i curve25519-dalek --manifest-path packages/crypto/Cargo.toml`.

## Crypto Architecture

All cryptographic operations use:
- **Signing**: Ed25519 (ed25519-dalek)
- **Key agreement**: X25519 (x25519-dalek)
- **Envelope encryption**: HPKE RFC 9180 (DHKEM(X25519) + HKDF-SHA256 + AES-256-GCM)
- **Symmetric**: AES-256-GCM (PIN storage, items_key, content encryption)
- **KDF**: HKDF-SHA256
- **PIN/passphrase key derivation**: Argon2id (64MB, 3 iterations, 4 parallelism)

Legacy secp256k1/ECIES/Schnorr/XChaCha20-Poly1305 code has been fully removed. No legacy fallbacks exist — this is a pre-production codebase.
