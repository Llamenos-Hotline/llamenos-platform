//! Index keys (wire spec §2.9, D7; #2961 A5).
//!
//! Index keys are symmetric, so they have no public half to sign into the
//! chain. A `group_epoch` link that introduces or carries index version `v`
//! commits to the key:
//!
//! ```text
//! commit = HMAC-SHA256(index_key, lp(L_V2_INDEX_COMMIT) ‖ lp(hub) ‖ group(16) ‖ u32be(v))
//! ```
//!
//! and the key is wrapped once per epoch to that epoch's `pk`:
//!
//! ```text
//! aad = lp(L_V2_INDEX_WRAP) ‖ u16be(format) ‖ lp(hub) ‖ group(16) ‖ u32be(v) ‖ u32be(epoch)
//! ct  = HPKE.Seal(suite(format), epoch pk, info = L_V2_INDEX_WRAP, aad, index_key)
//! ```
//!
//! A client opens the wrap with the epoch secret it holds and **verifies the
//! commitment before computing a single token** ([`open_index_key`] refuses a
//! key that does not match, `index_commit_mismatch`). Tokens and
//! `document_index_tokens` are D-A's.

use hmac::{Hmac, Mac};
use hpke::rand_core::CryptoRng;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::errors::CryptoError;
use crate::hpke_envelope::{HpkeEnvelope, OsRng};
use crate::hub_context::HubContext;
use crate::kem;
use crate::labels::{LABEL_V2_INDEX_COMMIT, LABEL_V2_INDEX_WRAP};
use crate::sealed::{format_u16, id16, lp, rej};

/// An index-key wrap row: `index_key_wraps(hub, group, version, epoch, enc, ct)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexKeyWrap {
    pub hub: String,
    pub group: String,
    pub version: u32,
    pub epoch: u32,
    pub enc: String,
    pub ct: String,
}

/// The commitment a `group_epoch` link carries for `index_key` version `v`.
pub fn index_commit(
    index_key: &[u8; 32],
    hub: &str,
    group: &str,
    version: u32,
) -> Result<String, CryptoError> {
    crate::id_profile::check_id("hub", hub)?;
    let g = id16("group", group)?;
    let mut m = Vec::with_capacity(96);
    lp(&mut m, LABEL_V2_INDEX_COMMIT.as_bytes())?;
    lp(&mut m, hub.as_bytes())?;
    m.extend_from_slice(&g);
    m.extend_from_slice(&version.to_be_bytes());
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(index_key)
        .map_err(|_| CryptoError::InvalidSecretKey)?;
    mac.update(&m);
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn wrap_aad(
    format: u32,
    hub: &str,
    group: &[u8; 16],
    version: u32,
    epoch: u32,
) -> Result<Vec<u8>, CryptoError> {
    crate::id_profile::check_id("hub", hub)?;
    let mut a = Vec::with_capacity(96);
    lp(&mut a, LABEL_V2_INDEX_WRAP.as_bytes())?;
    a.extend_from_slice(&format_u16(format)?.to_be_bytes());
    lp(&mut a, hub.as_bytes())?;
    a.extend_from_slice(group);
    a.extend_from_slice(&version.to_be_bytes());
    a.extend_from_slice(&epoch.to_be_bytes());
    Ok(a)
}

/// Wrap `index_key` version `version` to `(group, epoch)`'s chain-signed `pk`.
pub fn wrap_index_key(
    ctx: &HubContext,
    group: &str,
    epoch: u32,
    version: u32,
    index_key: &[u8; 32],
) -> Result<IndexKeyWrap, CryptoError> {
    wrap_index_key_with_rng(ctx, group, epoch, version, index_key, &mut OsRng)
}

pub(crate) fn wrap_index_key_with_rng<R: CryptoRng>(
    ctx: &HubContext,
    group: &str,
    epoch: u32,
    version: u32,
    index_key: &[u8; 32],
    rng: &mut R,
) -> Result<IndexKeyWrap, CryptoError> {
    let e = ctx.epoch(group, u64::from(epoch))?;
    let format = u32::try_from(e.format).map_err(|_| rej("unknown_format", "format > u32"))?;
    let aad = wrap_aad(format, ctx.hub(), &id16("group", group)?, version, epoch)?;
    let env = kem::seal_with_rng(format, &e.pk, LABEL_V2_INDEX_WRAP, &aad, index_key, rng)?;
    Ok(IndexKeyWrap {
        hub: ctx.hub().to_string(),
        group: group.to_string(),
        version,
        epoch,
        enc: env.enc,
        ct: env.ct,
    })
}

/// Open an index-key wrap with the epoch secret, and verify the key against
/// the commitment the chain carries for its version. A version the chain
/// commits nowhere is `index_commit_missing`; a key that does not match is
/// `index_commit_mismatch`.
pub fn open_index_key(
    ctx: &HubContext,
    wrap: &IndexKeyWrap,
    epoch_sk: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, CryptoError> {
    if wrap.hub != ctx.hub() {
        return Err(rej("index_wrong_hub", "the wrap names another hub"));
    }
    let e = ctx.epoch(&wrap.group, u64::from(wrap.epoch))?;
    let format = u32::try_from(e.format).map_err(|_| rej("unknown_format", "format > u32"))?;
    let aad = wrap_aad(
        format,
        &wrap.hub,
        &id16("group", &wrap.group)?,
        wrap.version,
        wrap.epoch,
    )?;
    let env = HpkeEnvelope {
        enc: wrap.enc.clone(),
        ct: wrap.ct.clone(),
    };
    let key = kem::open_key(format, epoch_sk, LABEL_V2_INDEX_WRAP, &aad, &env)?;
    // The commitment is carried by the link that introduced the version (or
    // any later epoch of the group that carries it again).
    let commit = ctx
        .verified
        .epochs
        .iter()
        .filter(|r| r.group == wrap.group)
        .filter_map(|r| r.index.as_ref())
        .find(|ix| ix.version == u64::from(wrap.version))
        .map(|ix| ix.commit.clone())
        .ok_or_else(|| {
            rej(
                "index_commit_missing",
                format!(
                    "the chain commits no index version {} for group {}",
                    wrap.version, wrap.group
                ),
            )
        })?;
    let actual = index_commit(&key, &wrap.hub, &wrap.group, wrap.version)?;
    if !crate::ct_hex_eq(&actual, &commit) {
        return Err(rej(
            "index_commit_mismatch",
            "the index key does not match its chain commitment",
        ));
    }
    Ok(key)
}
