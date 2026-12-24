//! Fixtures shared by both bench targets (`wall_clock`, `instructions`).
//!
//! Everything here is built through the crate's public API, so a bench measures
//! the code a client ships and not a re-implementation of it.
//!
//! Fixtures are deterministic where the crate lets them be (fixed seeds, fixed
//! plaintext lengths). The HPKE ephemerals and AES nonces are fresh randomness
//! on every call, exactly as in production, and do not change an instruction
//! count: every operation here is constant-length in them.
//!
//! Not every bench target uses every helper.
#![allow(dead_code)]

pub mod v2;

use llamenos_core::case_record::{self, CasePurpose, EncryptedCaseCiphertext};
use llamenos_core::device_keys::{
    generate_device_keys, DeviceSecrets, EncryptedDeviceKeys, DEVICE_SEEDS_LEN,
};
use llamenos_core::hub_chain::{
    sign_hub_link, verify_hub_chain, ChainHead, HubChainInput, HubChainLink, UnsignedHubLink,
};
use llamenos_core::kdf_params::{ARGON2_M_COST_KIB, ARGON2_P_COST, ARGON2_T_COST};
use llamenos_core::sigchain::{create_sigchain_link, user_init_payload, SigchainLink};
use serde_json::{json, Value};

/// The PIN every Argon2id fixture is protected with.
pub const BENCH_PIN: &str = "12345678";

/// Refuse to run unless Argon2id is at the PRODUCTION parameters
/// (m = 64 MiB, t = 3, p = 4; spec §1 constraint 1, §2 rule 2).
///
/// A benchmark under `test-kdf` reports an unlock that is ~100× cheaper than the
/// one users pay, which is how a performance claim comes to be false. `cargo
/// bench` builds the library with release settings, where `kdf_params.rs`
/// already fails to compile with `test-kdf`; this assert covers every other way
/// of reaching the bench with the wrong constants (a `--profile` that keeps
/// `debug_assertions`, a changed constant). It panics, so the process exits
/// non-zero before it measures anything.
// The constants are fixed per build, so clippy sees a constant condition; the check
// is the point, and it is evaluated against whichever feature set built the bench.
#[allow(clippy::assertions_on_constants)]
pub fn assert_production_kdf() {
    assert!(
        ARGON2_M_COST_KIB == 65_536 && ARGON2_T_COST == 3 && ARGON2_P_COST == 4,
        "refusing to benchmark: Argon2id is m={ARGON2_M_COST_KIB} KiB, t={ARGON2_T_COST}, \
         p={ARGON2_P_COST}, not the production m=65536 KiB, t=3, p=4. The `test-kdf` \
         feature must never be enabled for a benchmark."
    );
}

/// A device's secrets from a fixed seed byte. No KDF, so building one is cheap
/// even under callgrind.
pub fn device(n: u8) -> DeviceSecrets {
    let mut seeds = [0u8; DEVICE_SEEDS_LEN];
    for (i, b) in seeds.iter_mut().enumerate() {
        *b = n.wrapping_mul(31).wrapping_add(i as u8).wrapping_add(7);
    }
    DeviceSecrets::from_seeds(&seeds)
}

pub fn signing_pubkey_hex(d: &DeviceSecrets) -> String {
    hex::encode(d.signing_pubkey().to_bytes())
}

pub fn x25519_pubkey_hex(d: &DeviceSecrets) -> String {
    hex::encode(d.encryption_pubkey().to_bytes())
}

pub fn x25519_secret_hex(d: &DeviceSecrets) -> String {
    hex::encode(d.encryption_seed)
}

/// A PIN-protected device blob, produced at the production Argon2id cost.
pub fn encrypted_device() -> EncryptedDeviceKeys {
    assert_production_kdf();
    generate_device_keys("bench-device", BENCH_PIN).expect("generate device keys")
}

/// `len` bytes of valid UTF-8 (the case API seals `&str`).
pub fn text(len: usize) -> String {
    "a".repeat(len)
}

/// `len` bytes of non-trivial binary.
pub fn bytes(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i.wrapping_mul(131) >> 3) as u8).collect()
}

/// A user sigchain of exactly `n` links, all valid: the `user_init` genesis
/// (which binds the device's X-Wing key with its possession signature), then
/// `n - 1` hub-membership links.
pub fn sigchain(n: usize) -> Vec<SigchainLink> {
    assert!(n >= 1);
    let d = device(1);
    let mut links: Vec<SigchainLink> = Vec::with_capacity(n);
    links.push(
        create_sigchain_link(
            &d,
            "link-1",
            "bench-device",
            1,
            None,
            "2026-12-01T00:00:00Z",
            &user_init_payload(&d, "bench-device").expect("user_init payload"),
        )
        .expect("genesis link"),
    );
    for seq in 2..=n as u64 {
        let prev = links.last().expect("previous link").entry_hash.clone();
        let payload = json!({
            "type": "hub_membership_change",
            "hubId": format!("hub-{}", seq % 7),
            "action": if seq % 2 == 0 { "join" } else { "leave" },
        })
        .to_string();
        links.push(
            create_sigchain_link(
                &d,
                &format!("link-{seq}"),
                "bench-device",
                seq,
                Some(prev),
                "2026-12-01T00:01:00Z",
                &payload,
            )
            .expect("chain link"),
        );
    }
    links
}

/// A hub chain of exactly `n` links, every one valid under `verify_hub_chain`
/// (genesis, the admin bundle, an escrow key, then `group_epoch` links carrying
/// X-Wing public keys: the link the spec's 1-year / 470-link budget is about).
/// Returns the verifier input with the founder's user chain.
pub fn hub_chain(n: usize) -> HubChainInput {
    assert!(n >= 4, "genesis + bundle + escrow + one epoch");
    // `sigchain(1)` is signed by `device(1)`, and the hub's founder is that user.
    let founder = device(1);
    let founder_pk = signing_pubkey_hex(&founder);
    let user_chain = sigchain(1);
    let head = ChainHead {
        seq: user_chain[0].seq,
        hash: user_chain[0].entry_hash.clone(),
    };

    let hub = "bench-hub".to_string();
    let escrow_pk = hex::encode(llamenos_core::device_keys::xwing_public_key(&[0x42; 32]));
    let escrow_hash = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(hex::decode(&escrow_pk).expect("hex")))
    };
    let group = "00112233445566778899aabbccddeeff".to_string();
    let perms: Vec<String> = [
        "calls:read-history",
        "hubs:manage-members",
        "notes:read-all",
        "settings:manage",
        "shifts:manage-overrides",
        "shifts:read-availability",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();

    let mut bodies: Vec<Value> = vec![
        json!({
            "type": "genesis",
            "founder": founder_pk,
            "catalog": llamenos_core::hub_chain::catalogue_version(),
            "migration": 0,
            "members": [{"user": founder_pk, "bundles": ["role-hub-admin"]}],
        }),
        json!({
            "type": "policy",
            "kind": "bundle",
            "bundle": "role-hub-admin",
            "permissions": perms,
            "permsHash": llamenos_core::hub_chain::bundle_perms_hash(&perms).expect("perms hash"),
        }),
        json!({"type": "escrow_set", "format": 2, "pk": escrow_pk}),
    ];
    let epoch_body = |epoch: u64, reason: &str| {
        // Every epoch is a new key: the verifier refuses an epoch `pk` any
        // earlier epoch named (`chain_key_reused`). The seed carries the whole
        // `u64` epoch, so no two epochs share one however long the chain is, and
        // its `epoch-pk` prefix keeps it apart from the escrow seed above.
        let mut seed = [0u8; 32];
        seed[..8].copy_from_slice(b"epoch-pk");
        seed[8..16].copy_from_slice(&epoch.to_be_bytes());
        let pk = llamenos_core::device_keys::xwing_public_key(&seed);
        json!({
            "type": "group_epoch", "group": group, "kind": "purpose", "subject": "admin",
            "epoch": epoch, "format": 2, "pk": hex::encode(pk), "escrow": escrow_hash,
            "reason": reason,
        })
    };
    let sign_all = |bodies: &[Value]| -> Vec<HubChainLink> {
        let mut links: Vec<HubChainLink> = Vec::with_capacity(bodies.len());
        for body in bodies {
            let unsigned = UnsignedHubLink {
                hub: hub.clone(),
                seq: links.len() as u64 + 1,
                prev_hash: links.last().map(|l| l.entry_hash.clone()),
                signer_user: founder_pk.clone(),
                signer_user_head: head.clone(),
                body: body.clone(),
            };
            links.push(sign_hub_link(&founder, &unsigned).expect("sign hub link"));
        }
        links
    };
    let input = |links: Vec<HubChainLink>| HubChainInput {
        links,
        user_chains: vec![user_chain.clone()],
        hub_chains: vec![],
        anchor: None,
        hub_anchors: vec![],
    };

    bodies.push(epoch_body(1, "create"));
    // Every later epoch signs the reason the verifier derives for it (#3725):
    // asked of the crate, never chosen here. Nothing after epoch 1 changes the
    // group's membership or policy, so the cause is the same at every later
    // link. The crate derives none for this chain, and with no cause `restore`
    // is the one reason that fits (`HubChainVerified::rotation_reason`).
    let reason = {
        let verified =
            verify_hub_chain(&input(sign_all(&bodies))).expect("verify hub chain prefix");
        let g = verified.group(&group).expect("admin group");
        verified.rotation_reason(g).unwrap_or("restore")
    };
    for epoch in 2..=(n - 3) as u64 {
        bodies.push(epoch_body(epoch, reason));
    }
    input(sign_all(&bodies))
}

/// Two readers (author and one admin), the shape the spec's tables assume.
pub struct Readers {
    pub pubkeys: Vec<String>,
    pub secret_hex: String,
}

pub fn readers() -> Readers {
    let a = device(10);
    let b = device(11);
    Readers {
        pubkeys: vec![x25519_pubkey_hex(&a), x25519_pubkey_hex(&b)],
        secret_hex: x25519_secret_hex(&a),
    }
}

/// `count` sealed case summaries of `len` bytes each, for two readers, plus the
/// reader that can open them: the "open N records" list-view fixture.
pub fn sealed_summaries(count: usize, len: usize) -> (Readers, Vec<EncryptedCaseCiphertext>) {
    let r = readers();
    let pt = text(len);
    let sealed = (0..count)
        .map(|_| case_record::seal(CasePurpose::Summary, &pt, &r.pubkeys).expect("seal summary"))
        .collect();
    (r, sealed)
}
