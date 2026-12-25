//! HPKE under a format's KEM suite (wire spec D16): the one place a format-2
//! object is sealed to, or opened with, a KEM key.
//!
//! `suite(crypto_format)` ([`crate::crypto_format::suite`]) picks the KEM; the
//! KDF (HKDF-SHA256) and AEAD (AES-256-GCM) never change. Every function here
//! takes the format, never a suite, so no caller can name a suite the row does
//! not carry. Crate-internal: hosts reach it only through [`crate::sealed`],
//! [`crate::grants`], [`crate::index_key`] and [`crate::thread_key`], which
//! decide the label and AAD.
//!
//! Key shapes under X-Wing: the secret is the 32-byte seed (what a grant or a
//! thread-key tier carries); the public key is 1216 bytes; `enc` is 1120 bytes.

use hpke::aead::AesGcm256;
use hpke::kdf::HkdfSha256;
use hpke::kem::XWing;
use hpke::{Deserializable, Kem as KemTrait, OpModeR, OpModeS, Serializable};
use zeroize::Zeroizing;

use crate::crypto_format::{suite, Suite};
use crate::errors::CryptoError;
use crate::hpke_envelope::{decode_hex_exact, decode_hex_min, HpkeEnvelope, TAG_LEN};

/// The secret length of every suite (X-Wing's secret key is a seed).
pub const SECRET_LEN: usize = 32;

/// The suite's registered HPKE KEM id.
pub fn kem_id(format: u32) -> Result<u16, CryptoError> {
    Ok(match suite(format)? {
        Suite::XWing => <XWing as KemTrait>::KEM_ID,
    })
}

/// The suite's public-key length in bytes.
pub fn pk_len(format: u32) -> Result<usize, CryptoError> {
    Ok(match suite(format)? {
        Suite::XWing => crate::device_keys::XWING_PUBLIC_KEY_LEN,
    })
}

/// The suite's `enc` length in bytes.
pub fn enc_len(format: u32) -> Result<usize, CryptoError> {
    Ok(match suite(format)? {
        Suite::XWing => 1120,
    })
}

/// `suite.pk_from_sk(sk)`: the public key of a 32-byte secret (check 4, §2.8).
pub fn pk_from_sk(format: u32, sk: &[u8; SECRET_LEN]) -> Result<Vec<u8>, CryptoError> {
    Ok(match suite(format)? {
        Suite::XWing => crate::device_keys::xwing_public_key(sk),
    })
}

/// Lowercase-hex form of [`pk_from_sk`].
pub fn pk_hex_from_sk(format: u32, sk: &[u8; SECRET_LEN]) -> Result<String, CryptoError> {
    Ok(hex::encode(pk_from_sk(format, sk)?))
}

/// A fresh keypair of the suite: `sk` is 32 random bytes, never derived from
/// anything (an epoch is never derived from a previous one, #2961 A3).
pub fn generate(format: u32) -> Result<(Zeroizing<[u8; SECRET_LEN]>, String), CryptoError> {
    let sk = Zeroizing::new(crate::encryption::random_bytes_32()?);
    let pk = pk_hex_from_sk(format, &sk)?;
    Ok((sk, pk))
}

/// [`generate`] from an explicit RNG (vectors only).
pub(crate) fn generate_with<R: hpke::rand_core::CryptoRng>(
    format: u32,
    rng: &mut R,
) -> Result<(Zeroizing<[u8; SECRET_LEN]>, String), CryptoError> {
    let mut sk = Zeroizing::new([0u8; SECRET_LEN]);
    hpke::rand_core::Rng::fill_bytes(rng, &mut sk[..]);
    let pk = pk_hex_from_sk(format, &sk)?;
    Ok((sk, pk))
}

/// Decode a public key of `format`'s suite. Wrong length or encoding is
/// `invalid_format` at the boundary (D2).
pub fn decode_pk(format: u32, pk_hex: &str) -> Result<Vec<u8>, CryptoError> {
    decode_hex_exact("public key", pk_hex, pk_len(format)?)
}

/// Seal `plaintext` to `pk_hex` under `format`'s suite, drawing the KEM
/// randomness from `rng` (production: [`crate::rng::with_os_rng`]; vectors: a seeded one).
pub(crate) fn seal_with_rng<R: hpke::rand_core::CryptoRng>(
    format: u32,
    pk_hex: &str,
    info: &str,
    aad: &[u8],
    plaintext: &[u8],
    rng: &mut R,
) -> Result<HpkeEnvelope, CryptoError> {
    // The format-1 seal's rule (`hpke_seal_with_rng`): no HPKE `info` outside the
    // registry, so no caller can seal under a context no opener checks for.
    if crate::labels::label_to_id(info).is_none() {
        return Err(CryptoError::InvalidInput(format!(
            "unknown crypto label: {info}"
        )));
    }
    let pk_bytes = decode_pk(format, pk_hex)?;
    match suite(format)? {
        Suite::XWing => {
            let pk = <XWing as KemTrait>::PublicKey::from_bytes(&pk_bytes)
                .map_err(|_| CryptoError::InvalidPublicKey)?;
            let (enc, ct) = hpke::single_shot_seal_with_rng::<AesGcm256, HkdfSha256, XWing>(
                &OpModeS::Base,
                &pk,
                info.as_bytes(),
                plaintext,
                aad,
                rng,
            )
            .map_err(|e| CryptoError::EncryptionFailed(format!("HPKE seal failed: {e:?}")))?;
            Ok(HpkeEnvelope {
                enc: hex::encode(enc.to_bytes()),
                ct: hex::encode(ct),
            })
        }
    }
}

/// Open `env` with the 32-byte secret under `format`'s suite. Encoding faults
/// are `invalid_format`; everything past decoding is `decryption_failed`.
pub(crate) fn open(
    format: u32,
    sk: &[u8; SECRET_LEN],
    info: &str,
    aad: &[u8],
    env: &HpkeEnvelope,
) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let enc = decode_hex_exact("enc", &env.enc, enc_len(format)?)?;
    let ct = decode_hex_min("ct", &env.ct, TAG_LEN)?;
    match suite(format)? {
        Suite::XWing => {
            let sk = <XWing as KemTrait>::PrivateKey::from_bytes(sk)
                .map_err(|_| CryptoError::DecryptionFailed)?;
            let enc = <XWing as KemTrait>::EncappedKey::from_bytes(&enc).map_err(|_| {
                CryptoError::InvalidFormat("enc is not an X-Wing ciphertext".into())
            })?;
            let pt = hpke::single_shot_open::<AesGcm256, HkdfSha256, XWing>(
                &OpModeR::Base,
                &sk,
                &enc,
                info.as_bytes(),
                &ct,
                aad,
            )
            .map_err(|_| CryptoError::DecryptionFailed)?;
            Ok(Zeroizing::new(pt))
        }
    }
}

/// [`open`] for a 32-byte key wrap: `ct` must be exactly 48 bytes.
pub(crate) fn open_key(
    format: u32,
    sk: &[u8; SECRET_LEN],
    info: &str,
    aad: &[u8],
    env: &HpkeEnvelope,
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    decode_hex_exact("ct", &env.ct, crate::hpke_envelope::KEY_WRAP_CT_LEN)?;
    let pt = open(format, sk, info, aad, env)?;
    // Past the AEAD every fault is the one opaque `decryption_failed`, as `open` says.
    crate::hpke_envelope::to_key(&pt).map_err(|_| CryptoError::DecryptionFailed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto_format::{CRYPTO_FORMAT_V1, CRYPTO_FORMAT_V2};
    use crate::labels::LABEL_V2_DEK_WRAP;
    use crate::rng::with_os_rng;

    #[test]
    fn xwing_roundtrip_and_sizes() {
        let (sk, pk) = generate(CRYPTO_FORMAT_V2).unwrap();
        assert_eq!(pk.len(), 2 * 1216);
        assert_eq!(kem_id(CRYPTO_FORMAT_V2).unwrap(), 0x647a);
        let env = with_os_rng(|rng| {
            seal_with_rng(
                CRYPTO_FORMAT_V2,
                &pk,
                LABEL_V2_DEK_WRAP,
                b"aad",
                &[7u8; 32],
                rng,
            )
        })
        .unwrap();
        assert_eq!(env.enc.len(), 2 * 1120);
        assert_eq!(env.ct.len(), 2 * 48);
        let key = open_key(CRYPTO_FORMAT_V2, &sk, LABEL_V2_DEK_WRAP, b"aad", &env).unwrap();
        assert_eq!(*key, [7u8; 32]);
        assert!(matches!(
            open_key(CRYPTO_FORMAT_V2, &sk, LABEL_V2_DEK_WRAP, b"aaX", &env),
            Err(CryptoError::DecryptionFailed)
        ));
    }

    #[test]
    fn seal_refuses_an_unregistered_or_empty_label() {
        let (_, pk) = generate(CRYPTO_FORMAT_V2).unwrap();
        // A near miss of a registered label, derived rather than spelled out, so
        // the check is exercised on a string one suffix away from a real label.
        let near_miss = format!("{LABEL_V2_DEK_WRAP}-unregistered");
        assert!(crate::labels::label_to_id(&near_miss).is_none());
        for info in [near_miss.as_str(), ""] {
            assert!(
                matches!(
                    with_os_rng(|rng| seal_with_rng(
                        CRYPTO_FORMAT_V2,
                        &pk,
                        info,
                        b"aad",
                        &[7u8; 32],
                        rng
                    )),
                    Err(CryptoError::InvalidInput(_))
                ),
                "sealed under {info:?}"
            );
        }
    }

    #[test]
    fn device_seed_is_a_suite_secret() {
        // A device's X-Wing seed and an epoch secret are the same kind of key.
        let seed = [9u8; 32];
        assert_eq!(
            pk_from_sk(CRYPTO_FORMAT_V2, &seed).unwrap(),
            crate::device_keys::xwing_public_key(&seed)
        );
    }

    #[test]
    fn format_1_has_no_suite() {
        assert_eq!(
            generate(CRYPTO_FORMAT_V1).unwrap_err().code(),
            "unknown_format"
        );
    }

    #[test]
    fn an_x25519_length_enc_is_invalid_format() {
        let (sk, _) = generate(CRYPTO_FORMAT_V2).unwrap();
        let env = HpkeEnvelope {
            enc: "00".repeat(32),
            ct: "00".repeat(48),
        };
        assert_eq!(
            open_key(CRYPTO_FORMAT_V2, &sk, LABEL_V2_DEK_WRAP, b"", &env)
                .unwrap_err()
                .code(),
            "invalid_format"
        );
    }
}
