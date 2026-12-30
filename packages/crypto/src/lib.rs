//! # llamenos-core
//!
//! Shared cryptographic core for the Llamenos project.
//!
//! This crate provides all cryptographic operations used across all platforms:
//! - **Desktop (Tauri v2)**: native Rust dependency
//! - **Mobile (iOS/Android)**: UniFFI-generated Swift/Kotlin bindings
//! - **Server (Bun)**: loaded via bun:ffi as cdylib (feature = "server")
//!
//! ## Crypto Architecture (v3)
//!
//! - **Signing**: Ed25519 (ed25519-dalek)
//! - **Key agreement**: X25519 (x25519-dalek)
//! - **Envelope encryption**: HPKE RFC 9180 (DHKEM(X25519) + HKDF-SHA256 + AES-256-GCM)
//! - **Symmetric**: AES-256-GCM (PIN storage, items_key)
//! - **KDF**: HKDF-SHA256
//! - **Subkey derivation**: HMAC-SHA256
//! - **PIN/passphrase key derivation**: Argon2id (64MB, 3 iterations, 4 parallelism)
//!
//! ## Security Design
//!
//! - All key material uses `Zeroize` on drop — no GC unpredictability
//! - Domain separation via label registry prevents cross-context key reuse
//! - HPKE provides authenticated encryption with label binding
//! - Label enforcement at decrypt (Albrecht defense) rejects mismatched envelopes

// No production path of this crate may panic: a panic unwinding across a UniFFI,
// C-ABI or Tauri IPC boundary aborts the host app, and the inputs here are an
// RNG, a KDF and bytes a server or a peer sent (#4082). Return a `CryptoError`.
// Test code keeps its `unwrap`s. `rng::tests::no_panicking_rng_calls` pins the
// RNG half of this independently of any `#[allow]`.
#![cfg_attr(
    not(test),
    deny(clippy::expect_used, clippy::unwrap_used, clippy::panic)
)]

#[cfg(feature = "mobile")]
uniffi::setup_scaffolding!();

// === Core modules (Ed25519/X25519 + HPKE) ===
pub mod auth;
pub mod device_keys;
pub mod hpke_envelope;
pub mod labels;
pub mod puk;
pub mod readers;
pub mod recovery_liveness;
pub mod rng;
pub mod shamir;
pub mod sigchain;

// Hub authority chain (#2963; wire spec §5): link format, verification, chain-derived state, recovery approvals
pub mod hub_chain;

pub mod sframe;

// === KDF parameters (shared across device_keys + encryption) ===
pub mod kdf_params;

// === Ban digest: RFC 9497 OPRF over ristretto255 (#2759) ===
pub mod ban_digest;

// === Stable modules (curve-independent) ===
pub mod blind_index;
pub mod errors;
pub mod padding;

// === Encryption module (HPKE + AES-256-GCM) ===
pub mod encryption;

pub mod events;

// === Server at-rest seals: closed purpose + required record id (#3620) ===
pub mod server_seal;

pub mod id_profile;

pub mod shape;

#[cfg(test)]
mod file_vectors;
#[cfg(test)]
mod hub_chain_vectors;
#[cfg(test)]
mod v2_vectors;
#[cfg(test)]
mod vectors;

// === The one definition of an envelope AAD (mirrors packages/shared/envelope-aad.ts) ===
pub mod envelope_aad;

// === Audit key management (AES-256-GCM + HPKE wrapping) ===
pub mod audit_key;

// === Case records + case comments, sealed per purpose (#2499) ===
pub mod case_record;

// === Free-text shift fields (availability reason, override note), sealed per purpose (#2777, #2778) ===
pub mod shift_record;

// === A hub ban's free-text reason, sealed per reader (#2191) ===
pub mod ban_reason;

// === Offline key backup — the one canonical backup file format (v6) ===
pub mod backup;

// === crypto_format of a sealed row: readers refuse unknown formats (#2964) ===
pub mod crypto_format;

pub mod kem;

pub mod file;
pub mod file_client;
pub mod sealed;

pub mod hub_context;

pub mod grants;

pub mod index_key;

pub mod thread_key;

// `bench-seams` exposes seeded (deterministic) key minting. It exists for the
// instruction benches and must never be linked into a shipped artifact: the server
// cdylib (`server`) and the UniFFI libraries (`mobile`) refuse to build with it.
// The desktop app depends on this crate with no features at all, so there is no
// feature to key a check on there; it depends on the crate featureless, and that
// stays safe only while nothing under `apps/desktop/` enables `bench-seams`.
#[cfg(all(feature = "bench-seams", any(feature = "server", feature = "mobile")))]
compile_error!(
    "feature `bench-seams` (seeded key minting) must not be combined with `server` or `mobile`: \
     it is for the instruction benches only and may not reach a shipped build"
);

// Seeded mint entry points for the instruction benches only (see the module).
#[cfg(any(test, feature = "bench-seams"))]
pub mod bench_seams;

pub mod group_keys;

// === Erasure override + device wipe signatures ===
pub mod erasure;

// === Device provisioning (X25519 ECDH + HKDF + AES-256-GCM) ===
pub mod provisioning;

// === SAS emoji verification (HKDF-SHA256) ===
pub mod sas;

// === Member key fingerprint an admin compares before approving (#3971) ===
pub mod member_fingerprint;

#[cfg(feature = "mobile")]
mod ffi;
#[cfg(feature = "mobile")]
mod ffi_v3;

#[cfg(feature = "server")]
#[allow(clippy::not_unsafe_ptr_arg_deref)]
pub mod ffi_server;

// Re-export core types
pub use auth::AuthToken;
pub use device_keys::{DeviceKeyState, EncryptedDeviceKeys};
pub use envelope_aad::{
    content_aad, content_aad_hex, key_wrap_aad, key_wrap_aad_hex, KEY_WRAP_AAD_SUFFIX,
};
pub use errors::CryptoError;
pub use events::ServerEventKey;
pub use hpke_envelope::HpkeEnvelope;
pub use labels::*;
pub use puk::PukState;
pub use shape::Shape;
pub use sigchain::{SigchainLink, SigchainVerifiedState};

// Re-export encryption types
pub use encryption::{EncryptedKeyData, EncryptedMessage, EncryptedNote, RecipientKeyEnvelope};

// Re-export audit key types
pub use audit_key::AuditKeyAdminEnvelope;

// Re-export Shamir types
pub use shamir::Share;

/// Constant-time comparison of two hex-encoded strings.
/// Returns false if either string is not valid hex or lengths differ.
pub fn ct_hex_eq(a: &str, b: &str) -> bool {
    use subtle::ConstantTimeEq;
    let Ok(a_bytes) = hex::decode(a) else {
        return false;
    };
    let Ok(b_bytes) = hex::decode(b) else {
        return false;
    };
    if a_bytes.len() != b_bytes.len() {
        return false;
    }
    a_bytes.ct_eq(&b_bytes).into()
}
