//! The member key fingerprint (#3971): what an admin compares with a member,
//! in person or over a call they trust, before signing that member's role grants.
//!
//! Approving a pending member, or setting a member's role bundles, signs grants
//! for whichever key the server listed. A short hex prefix and suffix gives the
//! admin nothing to check that key against. The fingerprint is a number both
//! people can read aloud: the admin's device derives it from the key it is about
//! to sign for, and the member's device derives it from its own signing key. The
//! keys are the same exactly when the numbers are.
//!
//! **Derivation.** `digest = SHA-256(LABEL_MEMBER_KEY_FINGERPRINT || pubkey)`,
//! where `pubkey` is the 32-byte Ed25519 signing key. The first 30 bytes of the
//! digest make six groups of five bytes; each group, read as a big-endian 40-bit
//! integer, is reduced mod 100000 and written as five decimal digits. The groups
//! are joined with single spaces: `"12345 67890 12345 67890 12345 67890"`.
//!
//! **Strength.** Six five-digit groups carry log2(10^30) ≈ 99.7 bits. A forger
//! must find an Ed25519 key whose digest matches a given member's in all 30
//! digits — a second preimage, about 2^99 work — which is well past the 80-bit
//! floor the SAS uses. The reduction bias is under 2^-23 per group (2^40 is not a
//! multiple of 10^5), which costs nothing measurable.
//!
//! Digits rather than words or emoji: the clients ship 22 locales and a number
//! reads the same in each, and over a phone call.
//!
//! **Not on the wire.** The fingerprint is shown, never sent or stored; the label
//! is registered only so it stays domain-separated from every other use of the
//! same key. Every platform calls this one function — desktop over Tauri IPC,
//! iOS and Android over UniFFI — and `tests/fixtures/member-fingerprint.json`
//! pins its output on each.

use sha2::{Digest, Sha256};

use crate::errors::CryptoError;
use crate::labels::LABEL_MEMBER_KEY_FINGERPRINT;

/// Number of five-digit groups in a fingerprint.
pub const MEMBER_FINGERPRINT_GROUPS: usize = 6;

/// Bytes of digest each group is read from.
const GROUP_BYTES: usize = 5;

/// The fingerprint of the Ed25519 signing key `signing_pubkey_hex` (64 hex
/// characters, either case). Refuses with `InvalidPublicKey` anything that is
/// not 32 bytes encoding a point on the curve: a fingerprint of a non-key would
/// give an admin a number to compare for a member that cannot exist.
#[cfg_attr(feature = "mobile", uniffi::export)]
pub fn member_key_fingerprint(signing_pubkey_hex: &str) -> Result<String, CryptoError> {
    let bytes = hex::decode(signing_pubkey_hex)?;
    let pubkey: [u8; 32] = bytes
        .as_slice()
        .try_into()
        .map_err(|_| CryptoError::InvalidPublicKey)?;
    ed25519_dalek::VerifyingKey::from_bytes(&pubkey).map_err(|_| CryptoError::InvalidPublicKey)?;
    Ok(fingerprint_of(&pubkey))
}

fn fingerprint_of(pubkey: &[u8; 32]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(LABEL_MEMBER_KEY_FINGERPRINT.as_bytes());
    hasher.update(pubkey);
    let digest = hasher.finalize();
    digest[..MEMBER_FINGERPRINT_GROUPS * GROUP_BYTES]
        .chunks_exact(GROUP_BYTES)
        .map(|group| {
            let value = group.iter().fold(0u64, |acc, &b| (acc << 8) | u64::from(b));
            format!("{:05}", value % 100_000)
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::SigningKey;
    use serde_json::{json, Value};

    const FIXTURE_PATH: &str = "tests/fixtures/member-fingerprint.json";

    /// A signing key seeded from `name`, so the fixture never holds a key a test
    /// could not rebuild.
    fn seeded_pubkey(name: &str) -> String {
        let seed: [u8; 32] = Sha256::digest(format!("member-fingerprint-vector:{name}")).into();
        hex::encode(SigningKey::from_bytes(&seed).verifying_key().to_bytes())
    }

    fn fixture() -> Value {
        let positives: Vec<Value> = ["alice", "bob", "carol", "dana"]
            .iter()
            .map(|name| {
                let pubkey = seeded_pubkey(name);
                let fingerprint = member_key_fingerprint(&pubkey).unwrap();
                json!({ "name": name, "signingPubkey": pubkey, "fingerprint": fingerprint })
            })
            .collect();
        // Upper-case hex names the same key, so it must give the same number.
        let alice = seeded_pubkey("alice");
        let upper = json!({
            "name": "alice-upper-case-hex",
            "signingPubkey": alice.to_uppercase(),
            "fingerprint": member_key_fingerprint(&alice).unwrap(),
        });
        // The smallest y-coordinate with no point on edwards25519.
        let not_on_curve = (2u8..=255)
            .map(|y| {
                let mut b = [0u8; 32];
                b[0] = y;
                b
            })
            .find(|b| ed25519_dalek::VerifyingKey::from_bytes(b).is_err())
            .expect("some small y is off the curve");
        let negatives = [
            ("short-key", alice[..62].to_string()),
            ("long-key", format!("{alice}00")),
            ("not-hex", format!("zz{}", &alice[2..])),
            ("empty", String::new()),
            ("not-on-curve", hex::encode(not_on_curve)),
        ]
        .iter()
        .map(|(name, input)| {
            let code = member_key_fingerprint(input).unwrap_err().code();
            json!({ "name": name, "signingPubkey": input, "expect": code })
        })
        .collect::<Vec<_>>();
        json!({
            "description": "Member key fingerprints (#3971). Every platform passes each signingPubkey through its production binding and asserts the fingerprint, or the closed rejection code for a negative.",
            "generator": "packages/crypto/src/member_fingerprint.rs (LLAMENOS_WRITE_VECTORS=1 cargo test --lib member_fingerprint)",
            "label": LABEL_MEMBER_KEY_FINGERPRINT,
            "positives": positives.into_iter().chain([upper]).collect::<Vec<_>>(),
            "negatives": negatives,
        })
    }

    #[test]
    fn committed_fixture_matches_the_crate() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(FIXTURE_PATH);
        let generated = serde_json::to_string_pretty(&fixture()).unwrap() + "\n";
        if std::env::var_os("LLAMENOS_WRITE_VECTORS").is_some() {
            std::fs::write(&path, &generated).unwrap();
        }
        let committed = std::fs::read_to_string(&path).unwrap_or_default();
        assert_eq!(
            committed, generated,
            "{FIXTURE_PATH} is stale: LLAMENOS_WRITE_VECTORS=1 cargo test --lib member_fingerprint"
        );
    }

    /// The derivation as the module doc states it, recomputed by hand for one key.
    #[test]
    fn derivation_matches_the_documented_construction() {
        let pubkey = seeded_pubkey("alice");
        let bytes: [u8; 32] = hex::decode(&pubkey).unwrap().try_into().unwrap();
        let mut input = b"llamenos:member-key-fingerprint:v1".to_vec();
        input.extend_from_slice(&bytes);
        let d = Sha256::digest(&input);
        let groups: Vec<String> = (0..6)
            .map(|i| {
                let mut v = 0u64;
                for b in &d[i * 5..i * 5 + 5] {
                    v = v * 256 + u64::from(*b);
                }
                format!("{:05}", v % 100_000)
            })
            .collect();
        assert_eq!(member_key_fingerprint(&pubkey).unwrap(), groups.join(" "));
    }

    #[test]
    fn shape_is_six_groups_of_five_digits() {
        let fp = member_key_fingerprint(&seeded_pubkey("bob")).unwrap();
        let groups: Vec<&str> = fp.split(' ').collect();
        assert_eq!(groups.len(), MEMBER_FINGERPRINT_GROUPS);
        assert!(groups
            .iter()
            .all(|g| g.len() == 5 && g.chars().all(|c| c.is_ascii_digit())));
    }

    #[test]
    fn different_keys_give_different_fingerprints() {
        assert_ne!(
            member_key_fingerprint(&seeded_pubkey("alice")).unwrap(),
            member_key_fingerprint(&seeded_pubkey("bob")).unwrap()
        );
    }

    #[test]
    fn non_keys_are_refused_with_invalid_format() {
        let alice = seeded_pubkey("alice");
        for bad in [&alice[..62], "", "zz", &format!("{alice}00")] {
            assert_eq!(
                member_key_fingerprint(bad).unwrap_err().code(),
                "invalid_format"
            );
        }
    }
}
