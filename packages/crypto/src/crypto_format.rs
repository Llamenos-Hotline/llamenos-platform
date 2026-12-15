//! Crypto format of a sealed row (#2964), and the KEM suite each format means
//! (wire spec D16, §3.1).
//!
//! Every table that stores ciphertext carries a `crypto_format` column:
//!
//! - [`CRYPTO_FORMAT_V1`]: the pilot layout. Content AAD is the label alone
//!   ([`crate::envelope_aad`]); recipients are individual X25519 device keys.
//! - [`CRYPTO_FORMAT_V2`]: the v2 DEK header (#2961, wire spec §2). Content and
//!   header AADs are length-prefixed tuples built in [`crate::sealed`];
//!   recipients are group epochs and thread keys; the KEM is X-Wing.
//!
//! The rule for every reader on every platform: **refuse a format you do not
//! know, and never guess.** [`check_crypto_format`] is that rule, and
//! [`suite`] is the closed table from a format to its KEM suite. Every value it
//! does not list is `unknown_format` (§6.3 `suite-table-closed`).
//!
//! The values are pinned to `packages/protocol/crypto-formats.json`, which the
//! worker's database CHECK constraints are generated from, by
//! `crypto_formats_match_protocol_json` below.

use crate::errors::CryptoError;

/// Format 1: the pilot layout — content AAD is the label alone
/// ([`crate::envelope_aad`]), recipients are individual device keys.
pub const CRYPTO_FORMAT_V1: u32 = 1;

/// Format 2: the v2 DEK header under X-Wing (wire spec §2, D16).
pub const CRYPTO_FORMAT_V2: u32 = 2;

/// The format a writer of a ported type produces. Types not yet ported
/// (D-A, F-A, #1597) still write [`CRYPTO_FORMAT_V1`] and say so explicitly.
pub const CRYPTO_FORMAT_CURRENT: u32 = CRYPTO_FORMAT_V2;

/// Every format a reader in this build accepts.
pub const CRYPTO_FORMATS_KNOWN: &[u32] = &[CRYPTO_FORMAT_V1, CRYPTO_FORMAT_V2];

/// Accept a row's `crypto_format` only if this build can read it.
///
/// Call before opening any sealed row. An unknown value is
/// [`CryptoError::InvalidFormat`]; there is no fallback to a known layout.
#[cfg_attr(feature = "mobile", uniffi::export)]
pub fn check_crypto_format(format: u32) -> Result<(), CryptoError> {
    if CRYPTO_FORMATS_KNOWN.contains(&format) {
        Ok(())
    } else {
        Err(CryptoError::InvalidFormat(format!(
            "Unknown crypto format {format}: this build reads {CRYPTO_FORMATS_KNOWN:?} and does not guess"
        )))
    }
}

/// The KEM suite of a format-2-or-later object (D16). The HPKE KDF and AEAD
/// are the same for every suite (HKDF-SHA256, AES-256-GCM); only the KEM moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Suite {
    /// X-Wing (ML-KEM-768 + X25519), HPKE KEM id `0x647a` (draft-ietf-hpke-pq).
    XWing,
}

/// The suite `format` means. Closed: format 1 has no suite here (its envelopes
/// are the format-1 shapes in [`crate::shape`]), and every value but 2 is
/// `unknown_format`.
pub fn suite(format: u32) -> Result<Suite, CryptoError> {
    match format {
        CRYPTO_FORMAT_V2 => Ok(Suite::XWing),
        other => Err(CryptoError::V2Rejected {
            code: "unknown_format",
            detail: format!("crypto_format {other} has no v2 suite"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_every_known_format() {
        for &format in CRYPTO_FORMATS_KNOWN {
            assert!(check_crypto_format(format).is_ok(), "format {format}");
        }
        assert!(CRYPTO_FORMATS_KNOWN.contains(&CRYPTO_FORMAT_CURRENT));
    }

    #[test]
    fn refuses_unknown_formats() {
        // 0 is what a missing value defaults to in most decoders; 3 is the next
        // format, which this build must not read before it is defined; 257
        // would alias 1 under a u8 truncation.
        for format in [0, 3, 257, 258, u32::MAX] {
            let err = check_crypto_format(format).expect_err("unknown format must be refused");
            assert!(
                matches!(err, CryptoError::InvalidFormat(_)),
                "{format}: {err}"
            );
        }
    }

    /// §6.3 `suite-table-closed`: `suite` is defined for exactly the v2
    /// formats the CHECK admits, and every other value is `unknown_format`.
    #[test]
    fn suite_table_closed() {
        assert_eq!(suite(CRYPTO_FORMAT_V2).unwrap(), Suite::XWing);
        for format in [0, CRYPTO_FORMAT_V1, 3, 4, 258, u32::MAX] {
            assert_eq!(
                suite(format).unwrap_err().code(),
                "unknown_format",
                "{format}"
            );
        }
        for &format in CRYPTO_FORMATS_KNOWN {
            if format != CRYPTO_FORMAT_V1 {
                assert!(suite(format).is_ok(), "known format {format} has no suite");
            }
        }
    }

    /// CI GUARD: the crate and the worker's CHECK constraints agree on which
    /// formats exist. Both read `packages/protocol/crypto-formats.json`.
    #[test]
    fn crypto_formats_match_protocol_json() {
        let json: serde_json::Value =
            serde_json::from_str(include_str!("../../protocol/crypto-formats.json"))
                .expect("crypto-formats.json parses");
        let current = json["current"].as_u64().expect("current is an integer");
        let known: Vec<u64> = json["known"]
            .as_array()
            .expect("known is an array")
            .iter()
            .map(|v| v.as_u64().expect("known holds integers"))
            .collect();
        assert_eq!(current, u64::from(CRYPTO_FORMAT_CURRENT));
        assert_eq!(
            known,
            CRYPTO_FORMATS_KNOWN
                .iter()
                .map(|&f| u64::from(f))
                .collect::<Vec<_>>()
        );
    }
}
