//! `hub-chain.json` and `recovery.json` (wire spec §6.2, D15): generated here
//! from a seeded ChaCha20 RNG, never edited by hand. See `vectors.rs` for the
//! regeneration command; `vectors_are_generated_by_this_crate` covers these too.
//!
//! **Reading them.** Every case is opened through a platform's production
//! reader. A `hub-chain.json` case is a `HubChainInput` made of the case's
//! `links` (and `anchor`, if any) plus the file's shared `userChains`; a
//! positive expects `head`, `stateHash` and `alerts`, a negative its closed
//! rejection code. A `recovery.json` case verifies `chain` (the recovering
//! user's sigchain) with the file's `userChains`, `hubChains` and the case's
//! `hubAnchors`.

use rand_chacha::ChaCha20Rng;
use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::device_keys::DeviceSecrets;
use crate::hub_chain::tests::{
    bundle_body, genesis_body, Builder, ADMIN_PERMS, PRE_GROWTH_ADMIN_PERMS,
};
use crate::hub_chain::{
    self, sign_hub_link, sign_recovery_approval, ChainHead, HubAnchor, HubChainInput, HubChainLink,
    UnsignedRecoveryApproval,
};
use crate::sigchain::{create_sigchain_link, sign_device_pop, SigchainLink, DEVICE_KEM_FORMAT};
use crate::vectors::{bytes32, load, rng};

pub(crate) const HUB_CHAIN_PATH: &str = "tests/fixtures/v2/hub-chain.json";
pub(crate) const RECOVERY_PATH: &str = "tests/fixtures/v2/recovery.json";
pub(crate) const INVITE_PATH: &str = "tests/fixtures/v2/hub-invite.json";

const HUB: &str = "4f1c2b8e-6a3d-4e5f-9b7a-1c2d3e4f5a6b";

fn dev(r: &mut ChaCha20Rng) -> DeviceSecrets {
    DeviceSecrets {
        signing_seed: bytes32(r),
        encryption_seed: bytes32(r),
        kem_seed: bytes32(r),
    }
}

fn pk(s: &DeviceSecrets) -> String {
    hex::encode(s.signing_pubkey().to_bytes())
}

fn xwing_pk(r: &mut ChaCha20Rng) -> String {
    hex::encode(crate::device_keys::xwing_public_key(&bytes32(r)))
}

fn hex16(r: &mut ChaCha20Rng) -> String {
    hex::encode(&bytes32(r)[..16])
}

fn hex32(r: &mut ChaCha20Rng) -> String {
    hex::encode(bytes32(r))
}

/// One user's sigchain, signed link by link.
struct UserChain(Vec<SigchainLink>);

impl UserChain {
    fn init(s: &DeviceSecrets, name: &str) -> Self {
        let payload = crate::sigchain::user_init_payload(s, name).unwrap();
        UserChain(vec![create_sigchain_link(
            s,
            &format!("{name}-1"),
            name,
            1,
            None,
            "2026-11-28T00:00:00Z",
            &payload,
        )
        .unwrap()])
    }

    fn then(&mut self, signer: &DeviceSecrets, device_id: &str, payload: &Value) -> &mut Self {
        let prev = self.0.last().unwrap();
        let seq = prev.seq + 1;
        let link = create_sigchain_link(
            signer,
            &format!("{device_id}-{seq}"),
            device_id,
            seq,
            Some(prev.entry_hash.clone()),
            &format!("2026-11-28T00:{seq:02}:00Z"),
            &payload.to_string(),
        )
        .unwrap();
        self.0.push(link);
        self
    }

    fn head(&self) -> ChainHead {
        self.head_at(self.0.len() as u64)
    }

    fn head_at(&self, seq: u64) -> ChainHead {
        let l = &self.0[seq as usize - 1];
        ChainHead {
            seq: l.seq,
            hash: l.entry_hash.clone(),
        }
    }
}

fn device_add(user: &str, new: &DeviceSecrets, device_id: &str) -> Value {
    let kem = hex::encode(new.kem_pubkey());
    json!({
        "type": "device_add",
        "deviceId": device_id,
        "devicePubkey": pk(new),
        "deviceEncryptionPubkey": hex::encode(new.encryption_pubkey().to_bytes()),
        "encryptionPubkey": kem,
        "format": DEVICE_KEM_FORMAT,
        "pop": sign_device_pop(new, user, &kem, DEVICE_KEM_FORMAT).unwrap(),
    })
}

fn verify(
    links: &[HubChainLink],
    users: &[Vec<SigchainLink>],
    anchor: Option<ChainHead>,
) -> Result<hub_chain::HubChainVerified, crate::CryptoError> {
    hub_chain::verify_hub_chain(&HubChainInput {
        links: links.to_vec(),
        user_chains: users.to_vec(),
        hub_chains: vec![],
        anchor,
        hub_anchors: vec![],
    })
}

/// The catalogue version the chains here were generated under. Pinned, so
/// growing the catalogue moves none of their bytes.
const VECTOR_CATALOG: u64 = 2;

/// A version no catalogue reaches: the largest integer a link may carry.
const UNKNOWN_CATALOG: u64 = (1 << 53) - 1;

fn pinned_genesis(founder: &str) -> Value {
    let mut body = genesis_body(founder);
    body["catalog"] = json!(VECTOR_CATALOG);
    body
}

/// Re-sign `link` in place with `signer` after editing its body (its entry
/// hash and signature are recomputed, so only the edit is wrong).
fn resign(link: &HubChainLink, signer: &DeviceSecrets, body: Value) -> HubChainLink {
    let u = hub_chain::UnsignedHubLink {
        hub: link.hub.clone(),
        seq: link.seq,
        prev_hash: link.prev_hash.clone(),
        signer_user: link.signer_user.clone(),
        signer_user_head: link.signer_user_head.clone(),
        body,
    };
    sign_hub_link(signer, &u).unwrap()
}

pub(crate) fn generate_hub_chain() -> Value {
    let mut r = rng("llamenos v2 vectors: hub-chain");
    let (alice, bob, carol, carol2) = (dev(&mut r), dev(&mut r), dev(&mut r), dev(&mut r));
    let mallory = dev(&mut r); // a key in no user chain: the server's own
    let ca = UserChain::init(&alice, "alice-1");
    let cb = UserChain::init(&bob, "bob-1");
    // Carol links a second device, then removes the first (user seq 3).
    let mut cc = UserChain::init(&carol, "carol-1");
    cc.then(
        &carol,
        "carol-1",
        &device_add(&pk(&carol), &carol2, "carol-2"),
    );
    let carol_head_before_removal = cc.head();
    cc.then(
        &carol2,
        "carol-2",
        &json!({"type": "device_remove", "deviceId": "carol-1", "devicePubkey": pk(&carol)}),
    );
    let users: Vec<Vec<SigchainLink>> = vec![ca.0.clone(), cb.0.clone(), cc.0.clone()];

    let escrow_pk = xwing_pk(&mut r);
    let escrow_hash = {
        let b = hex::decode(&escrow_pk).unwrap();
        hex::encode(<sha2::Sha256 as sha2::Digest>::digest(&b))
    };
    let admins_group = hex16(&mut r);
    let carol_group = hex16(&mut r);
    let epoch1_pk = xwing_pk(&mut r);
    let epoch2_pk = xwing_pk(&mut r);
    let carol_epoch_pk = xwing_pk(&mut r);
    let connector_signing = pk(&dev(&mut r));
    let connector_kem = xwing_pk(&mut r);
    let manifest = hex32(&mut r);
    let recovery_pk = xwing_pk(&mut r);
    let commitments = hex32(&mut r);

    let mut holders = vec![pk(&alice), pk(&bob)];
    holders.sort();

    let mut c = Builder::new(HUB);
    c.push(&alice, ca.head(), pinned_genesis(&pk(&alice)))
        .push(&alice, ca.head(), bundle_body("role-hub-admin", ADMIN_PERMS))
        .push(&alice, ca.head(), bundle_body("role-volunteer", &["calls:answer"]))
        .push(
            &alice,
            ca.head(),
            json!({"type": "role_grant", "user": pk(&bob), "bundle": "role-hub-admin"}),
        )
        .push(
            &bob,
            cb.head(),
            json!({"type": "role_grant", "user": pk(&carol), "bundle": "role-volunteer"}),
        )
        .push(
            &alice,
            ca.head(),
            json!({"type": "escrow_set", "format": 2, "pk": escrow_pk}),
        )
        .push(
            &alice,
            ca.head(),
            json!({"type": "group_epoch", "group": admins_group, "kind": "purpose", "subject": "admin",
                   "epoch": 1, "format": 2, "pk": epoch1_pk, "escrow": escrow_hash, "reason": "create"}),
        );
    // Carol's user group, signed by her FIRST device under a head where it was
    // still active: valid, and the stale-signer alert fires (D13).
    c.push(
        &carol,
        carol_head_before_removal.clone(),
        json!({"type": "group_epoch", "group": carol_group, "kind": "user", "subject": pk(&carol),
               "epoch": 1, "format": 2, "pk": carol_epoch_pk, "escrow": escrow_hash, "reason": "create"}),
    )
    .push(
        &bob,
        cb.head(),
        json!({"type": "connector_enroll", "connector": "intake-1", "signingPk": connector_signing,
               "format": 2, "encryptionPk": connector_kem, "manifestHash": manifest}),
    )
    .push(
        &alice,
        ca.head(),
        json!({"type": "recovery_group", "format": 2, "groupPk": recovery_pk, "threshold": 2,
               "holders": holders, "commitments": commitments, "delayHours": 24, "emergencyFloorHours": 4}),
    )
    .push(
        &bob,
        cb.head(),
        json!({"type": "policy", "kind": "rotation", "group": admins_group, "periodDays": 90}),
    );
    let checkpoint = verify(&c.links, &users, None).unwrap().state_hash;
    c.push(&bob, cb.head(), json!({"type": "checkpoint", "state": checkpoint}))
        .push(
            &bob,
            cb.head(),
            json!({"type": "group_epoch", "group": admins_group, "kind": "purpose", "subject": "admin",
                   "epoch": 2, "format": 2, "pk": epoch2_pk, "escrow": escrow_hash, "reason": "schedule"}),
        );
    let valid = c.links.clone();
    let valid_for_cases = valid.clone();

    // Positives: every prefix, with its derived state.
    let mut positives = Vec::new();
    for n in 1..=valid.len() {
        let v = verify(&valid[..n], &users, None).unwrap();
        positives.push(json!({
            "name": format!("prefix-{n}-{}", valid[n - 1].body["type"].as_str().unwrap()),
            "prefix": n,
            "append": [],
            "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
        }));
    }
    let full = verify(&valid, &users, None).unwrap();
    positives.push(json!({
        "name": "anchored-at-own-head",
        "prefix": valid.len(),
        "append": [],
        "anchor": full.head,
        "expect": {"head": full.head, "stateHash": full.state_hash, "state": full.state, "alerts": full.alerts},
    }));
    // #3648: a version-1 genesis with the pre-growth admin bundle. Version 1
    // adds no key to the state, so it is the same state a pre-versioning
    // genesis makes.
    let mut pinned = Builder::new(HUB);
    let mut g = genesis_body(&pk(&alice));
    g["catalog"] = json!(1);
    pinned.push(&alice, ca.head(), g).push(
        &alice,
        ca.head(),
        bundle_body("role-hub-admin", PRE_GROWTH_ADMIN_PERMS),
    );
    let v = verify(&pinned.links, &users, None).unwrap();
    positives.push(json!({
        "name": "genesis-pins-catalog-1",
        "prefix": 0,
        "append": pinned.links,
        "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
    }));

    // Before these ids were catalogued, a version-1 bundle could commit either
    // one as an opaque permission id. Those signed bytes remain valid history.
    let mut legacy_admin = PRE_GROWTH_ADMIN_PERMS.to_vec();
    legacy_admin.extend(["shifts:manage", "shifts:read-availability"]);
    legacy_admin.sort_unstable();
    let mut legacy = Builder::new(HUB);
    legacy
        .push(&alice, ca.head(), genesis_body(&pk(&alice)))
        .push(
            &alice,
            ca.head(),
            bundle_body("role-hub-admin", &legacy_admin),
        );
    let v = verify(&legacy.links, &users, None).unwrap();
    positives.push(json!({
        "name": "pre-versioning-formerly-opaque-shift-permissions",
        "prefix": 0,
        "append": legacy.links,
        "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
    }));

    // #2821: the version-1 rules for the links a later catalogue changes. The
    // signer's bundle has no `shifts:read-availability`, which `escrow_set`
    // needs from version 2 on: at version 1 it is not asked for, and the
    // checkpoint over that state still matches. New cases reuse the keys drawn
    // above, so no existing vector's bytes move.
    let mut v1 = Builder::new(HUB);
    v1.push(&alice, ca.head(), genesis_body(&pk(&alice)))
        .push(
            &alice,
            ca.head(),
            bundle_body("role-hub-admin", PRE_GROWTH_ADMIN_PERMS),
        )
        .push(
            &alice,
            ca.head(),
            json!({"type": "escrow_set", "format": 2, "pk": escrow_pk}),
        );
    let v1_with_escrow = Builder {
        hub: HUB.into(),
        links: v1.links.clone(),
    };
    v1.push(
        &alice,
        ca.head(),
        json!({"type": "group_epoch", "group": admins_group, "kind": "purpose", "subject": "admin",
               "epoch": 1, "format": 2, "pk": epoch1_pk, "escrow": escrow_hash, "reason": "create"}),
    );
    let v1_state = verify(&v1.links, &users, None).unwrap().state_hash;
    v1.push(
        &alice,
        ca.head(),
        json!({"type": "checkpoint", "state": v1_state}),
    );
    for n in 3..=v1.links.len() {
        let v = verify(&v1.links[..n], &users, None).unwrap();
        assert_eq!(v.state.catalog_version, 1);
        positives.push(json!({
            "name": format!("catalog-1-{}", v1.links[n - 1].body["type"].as_str().unwrap()),
            "prefix": 0,
            "append": v1.links[..n],
            "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
        }));
    }

    let mut negatives: Vec<Value> = Vec::new();
    let mut neg = |name: &str, links: Vec<HubChainLink>, anchor: Option<ChainHead>, code: &str| {
        let got = verify(&links, &users, anchor.clone())
            .map(|_| "ok".to_string())
            .unwrap_or_else(|e| e.code().to_string());
        assert_eq!(got, code, "{name}");
        // Stored as the longest prefix of the valid chain it shares, plus the rest.
        let prefix = links
            .iter()
            .zip(valid_for_cases.iter())
            .take_while(|(a, b)| a == b)
            .count();
        let append = links[prefix..].to_vec();
        let mut v = json!({"name": name, "prefix": prefix, "append": append, "expect": code});
        if let Some(a) = anchor {
            v["anchor"] = serde_json::to_value(a).unwrap();
        }
        negatives.push(v);
    };

    let prefix = |n: usize| valid[..n].to_vec();
    let with_last = |n: usize, l: HubChainLink| {
        let mut v = valid[..n].to_vec();
        v.push(l);
        v
    };

    // Unsigned and wrongly signed links.
    let mut unsigned = valid[3].clone();
    unsigned.sig = String::new();
    neg(
        "unsigned-link",
        with_last(3, unsigned),
        None,
        "chain_bad_signature",
    );
    let mut wrong = valid[3].clone();
    let mut sig = hex::decode(&wrong.sig).unwrap();
    sig[0] ^= 1;
    wrong.sig = hex::encode(sig);
    neg(
        "wrongly-signed-link",
        with_last(3, wrong),
        None,
        "chain_bad_signature",
    );

    // A signer without permission: the volunteer grants herself admin.
    let b = Builder {
        hub: HUB.into(),
        links: prefix(5),
    };
    let u = b.unsigned(
        &carol2,
        cc.head(),
        json!({"type": "role_grant", "user": pk(&carol), "bundle": "role-hub-admin"}),
    );
    let mut u = u;
    u.signer_user = pk(&carol);
    neg(
        "signer-without-permission",
        with_last(5, sign_hub_link(&carol2, &u).unwrap()),
        None,
        "chain_unauthorised_signer",
    );

    // An unsigned role grant inserted by the server: signed by a key in no
    // user chain, claiming to be the founder.
    let mut u = b.unsigned(
        &mallory,
        ca.head(),
        json!({"type": "role_grant", "user": pk(&mallory), "bundle": "role-hub-admin"}),
    );
    u.signer_user = pk(&alice);
    neg(
        "server-inserted-role-grant",
        with_last(5, sign_hub_link(&mallory, &u).unwrap()),
        None,
        "chain_unauthorised_signer",
    );

    // A user-group epoch signed by someone other than its subject.
    neg(
        "user-group-epoch-signed-by-admin",
        with_last(7, valid[7].clone().tap_signer(&bob, cb.head())),
        None,
        "chain_unauthorised_signer",
    );

    // prevHash and seq gaps.
    let mut bad_prev = valid[4].clone();
    bad_prev.prev_hash = Some("00".repeat(32));
    neg(
        "prev-hash-gap",
        with_last(4, bad_prev),
        None,
        "chain_prev_hash",
    );
    let mut gap = prefix(3);
    gap.push(valid[4].clone());
    neg("seq-gap", gap, None, "chain_seq");

    // The revoked-admin race: Alice revokes Bob at seq 6; Bob's grant, re-signed
    // on top of the revocation, lands after it.
    let mut race = Builder {
        hub: HUB.into(),
        links: prefix(5),
    };
    race.push(
        &alice,
        ca.head(),
        json!({"type": "role_revoke", "user": pk(&bob), "bundle": "role-hub-admin"}),
    );
    race.push(
        &bob,
        cb.head(),
        json!({"type": "role_grant", "user": pk(&mallory), "bundle": "role-hub-admin"}),
    );
    neg(
        "revoked-admin-race",
        race.links.clone(),
        None,
        "chain_unauthorised_signer",
    );

    // An unsorted set, and out-of-profile strings.
    let mut g = genesis_body(&pk(&alice));
    g["members"][0]["bundles"] = json!(["role-z", "role-a"]);
    let gb = Builder::new(HUB);
    neg(
        "unsorted-set",
        vec![sign_out_of_profile(
            &alice,
            &gb.unsigned(&alice, ca.head(), g),
        )],
        None,
        "chain_unsorted_set",
    );
    let mut g = genesis_body(&pk(&alice));
    g["members"][0]["bundles"] = json!(["Hub Admin"]);
    neg(
        "out-of-profile-string",
        vec![sign_out_of_profile(
            &alice,
            &gb.unsigned(&alice, ca.head(), g),
        )],
        None,
        "chain_profile",
    );

    // A forked pair served to two clients. The chains agree to seq 5 and
    // diverge at 6; each client holds an anchor at its own fork's seq 6, and
    // the server serves each the other's.
    let mut fork_a = Builder {
        hub: HUB.into(),
        links: prefix(5),
    };
    fork_a.push(
        &alice,
        ca.head(),
        json!({"type": "role_revoke", "user": pk(&carol), "bundle": "role-volunteer"}),
    );
    let mut fork_b = Builder {
        hub: HUB.into(),
        links: prefix(5),
    };
    fork_b.push(
        &bob,
        cb.head(),
        json!({"type": "role_grant", "user": pk(&carol), "bundle": "role-hub-admin"}),
    );
    let head6 = |l: &[HubChainLink]| ChainHead {
        seq: 6,
        hash: l[5].entry_hash.clone(),
    };
    assert!(verify(&fork_a.links, &users, None).is_ok());
    assert!(verify(&fork_b.links, &users, None).is_ok());
    neg(
        "fork-client-a-served-b",
        fork_b.links.clone(),
        Some(head6(&fork_a.links)),
        "chain_fork",
    );
    neg(
        "fork-client-b-served-a",
        fork_a.links.clone(),
        Some(head6(&fork_b.links)),
        "chain_fork",
    );
    neg(
        "served-chain-shorter-than-anchor",
        prefix(4),
        Some(head6(&fork_a.links)),
        "chain_fork",
    );

    // A server-substituted epoch pk: the signed link's pk swapped.
    let mut swapped = valid[6].clone();
    swapped.body["pk"] = Value::String(xwing_pk(&mut r));
    neg(
        "server-substituted-epoch-pk",
        with_last(6, swapped),
        None,
        "chain_entry_hash",
    );

    // A migration genesis.
    let mut g = genesis_body(&pk(&alice));
    g["migration"] = json!(1);
    neg(
        "genesis-migration-1",
        vec![sign_hub_link(&alice, &gb.unsigned(&alice, ca.head(), g)).unwrap()],
        None,
        "chain_migration_unsupported",
    );

    // Epoch rules, escrow, checkpoint, D13 stale head.
    let mut skip = valid[12].body.clone();
    skip["epoch"] = json!(3);
    neg(
        "epoch-skips",
        with_last(12, resign(&valid[12], &bob, skip)),
        None,
        "chain_epoch",
    );
    let mut no_escrow = valid[6].body.clone();
    no_escrow.as_object_mut().unwrap().remove("escrow");
    neg(
        "epoch-omits-escrow-in-force",
        with_last(6, resign(&valid[6], &alice, no_escrow)),
        None,
        "chain_escrow_mismatch",
    );
    neg(
        "checkpoint-mismatch",
        with_last(
            11,
            resign(
                &valid[11],
                &bob,
                json!({"type": "checkpoint", "state": "00".repeat(32)}),
            ),
        ),
        None,
        "chain_checkpoint_mismatch",
    );
    let mut stale = Builder {
        hub: HUB.into(),
        links: prefix(8),
    };
    stale.push(
        &carol,
        cc.head_at(1),
        json!({"type": "group_epoch", "group": carol_group, "kind": "user", "subject": pk(&carol),
               "epoch": 2, "format": 2, "pk": epoch2_pk, "escrow": escrow_hash, "reason": "device"}),
    );
    neg(
        "stale-user-head",
        stale.links.clone(),
        None,
        "chain_stale_head",
    );

    // F7: a "rotation" that rotates nothing. The removal epoch re-publishes
    // epoch 1's key, which the departed member still holds; and a different
    // group's epoch names a key another group already named.
    let mut same_key = valid[12].body.clone();
    same_key["pk"] = Value::String(epoch1_pk.clone());
    neg(
        "removal-epoch-reuses-previous-pk",
        with_last(12, resign(&valid[12], &bob, same_key)),
        None,
        "chain_key_reused",
    );
    let mut other_group_key = valid[7].body.clone();
    other_group_key["pk"] = Value::String(epoch1_pk.clone());
    neg(
        "epoch-reuses-another-groups-pk",
        with_last(7, resign(&valid[7], &carol, other_group_key)),
        None,
        "chain_key_reused",
    );

    // F6: holding an epoch's secret is no authority to rotate it. Bob held
    // the admin group's epoch 1; once his role is revoked he may not sign
    // the rotation that is meant to exclude him.
    let mut revoked = Builder {
        hub: HUB.into(),
        links: prefix(12),
    };
    revoked.push(
        &alice,
        ca.head(),
        json!({"type": "role_revoke", "user": pk(&bob), "bundle": "role-hub-admin"}),
    );
    revoked.push(
        &bob,
        cb.head(),
        json!({"type": "group_epoch", "group": admins_group, "kind": "purpose", "subject": "admin",
               "epoch": 2, "format": 2, "pk": epoch2_pk, "escrow": escrow_hash, "reason": "removal"}),
    );
    neg(
        "rotation-signed-by-revoked-epoch-holder",
        revoked.links.clone(),
        None,
        "chain_unauthorised_signer",
    );

    // #3648: catalogue versions. The valid chain pins version 2.
    // Only a role manager may advance the version, only upward, and never past
    // what the verifier knows.
    let catalog = |version: u64| json!({"type": "policy", "kind": "catalog", "version": version});
    let b = Builder {
        hub: HUB.into(),
        links: prefix(5),
    };
    let mut u = b.unsigned(&carol2, cc.head(), catalog(3));
    u.signer_user = pk(&carol);
    neg(
        "catalog-upgrade-by-non-admin",
        with_last(5, sign_hub_link(&carol2, &u).unwrap()),
        None,
        "chain_unauthorised_signer",
    );
    neg(
        "catalog-upgrade-to-an-unknown-version",
        with_last(
            5,
            sign_hub_link(
                &alice,
                &b.unsigned(&alice, ca.head(), catalog(UNKNOWN_CATALOG)),
            )
            .unwrap(),
        ),
        None,
        "chain_catalog_unknown",
    );
    neg(
        "catalog-upgrade-not-advancing",
        with_last(
            5,
            sign_hub_link(&alice, &b.unsigned(&alice, ca.head(), catalog(2))).unwrap(),
        ),
        None,
        "chain_catalog_not_advancing",
    );
    let mut g = genesis_body(&pk(&alice));
    g["catalog"] = json!(UNKNOWN_CATALOG);
    neg(
        "genesis-catalog-unknown",
        vec![sign_hub_link(&alice, &gb.unsigned(&alice, ca.head(), g)).unwrap()],
        None,
        "chain_catalog_unknown",
    );
    // #2821: `shift-availability` is a version-2 purpose, and this chain is at
    // version 1.
    let mut early = v1_with_escrow;
    early.push(
        &alice,
        ca.head(),
        json!({"type": "group_epoch", "group": admins_group, "kind": "purpose", "subject": "shift-availability",
               "epoch": 1, "format": 2, "pk": epoch1_pk, "escrow": escrow_hash, "reason": "create"}),
    );
    neg(
        "purpose-group-before-its-catalog",
        early.links,
        None,
        "chain_purpose_after_catalog",
    );
    // #3247: `members` and `recovery:*` are version 3, and the valid chain is
    // at version 2. The upgraded chain that has them is a positive.
    let members_epoch = json!({"type": "group_epoch", "group": carol_group, "kind": "purpose", "subject": "members",
        "epoch": 1, "format": 2, "pk": epoch2_pk, "escrow": escrow_hash, "reason": "create"});
    let recovery_bundle = bundle_body("role-recovery", &["recovery:manage", "recovery:view"]);
    for (name, body, code) in [
        (
            "members-group-before-its-catalog",
            &members_epoch,
            "chain_purpose_after_catalog",
        ),
        (
            "recovery-permission-before-its-catalog",
            &recovery_bundle,
            "chain_permission_after_catalog",
        ),
    ] {
        let mut early = Builder {
            hub: HUB.into(),
            links: prefix(7),
        };
        early.push(&alice, ca.head(), body.clone());
        neg(name, early.links, None, code);
    }
    // #3247: one group per kind and subject. The valid chain has its `admin`
    // group from seq 7.
    let mut second = Builder {
        hub: HUB.into(),
        links: prefix(7),
    };
    let mut second_admins = members_epoch.clone();
    second_admins["subject"] = json!("admin");
    second.push(&alice, ca.head(), second_admins);
    neg(
        "second-group-for-the-same-purpose",
        second.links,
        None,
        "chain_group_exists",
    );
    let mut upgraded = Builder {
        hub: HUB.into(),
        links: prefix(7),
    };
    upgraded
        .push(&alice, ca.head(), catalog(3))
        .push(&alice, ca.head(), recovery_bundle)
        .push(&alice, ca.head(), members_epoch.clone());
    let v = verify(&upgraded.links, &users, None).unwrap();
    assert_eq!(v.state.catalog_version, 3);
    positives.push(json!({
        "name": "catalog-3-members-and-recovery",
        "prefix": 7,
        "append": upgraded.links[7..],
        "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
    }));

    // #3725: every rotation reason names the cause the chain derives at its
    // link. Each reason has a positive, and each wrong reason a refusal.
    let positive = |positives: &mut Vec<Value>,
                    name: &str,
                    links: &[HubChainLink],
                    prefix: usize| {
        let v = verify(links, &users, None).unwrap();
        positives.push(json!({
            "name": name,
            "prefix": prefix,
            "append": links[prefix..],
            "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
        }));
    };
    let admin_epoch2 = |reason: &str| {
        json!({"type": "group_epoch", "group": admins_group, "kind": "purpose", "subject": "admin",
               "epoch": 2, "format": 2, "pk": epoch2_pk, "escrow": escrow_hash, "reason": reason})
    };
    // Nothing makes the admin group's epoch due: `schedule` (the valid chain's
    // last link) and `restore` fit, and no reason naming a cause does.
    let mut restore = Builder {
        hub: HUB.into(),
        links: prefix(12),
    };
    restore.push(&bob, cb.head(), admin_epoch2("restore"));
    positive(
        &mut positives,
        "reason-restore-without-a-cause",
        &restore.links,
        12,
    );
    for reason in ["removal", "first_member", "device"] {
        neg(
            &format!("reason-{reason}-without-its-cause"),
            with_last(12, resign(&valid[12], &bob, admin_epoch2(reason))),
            None,
            "chain_invalid_body",
        );
    }
    // A departure: bob's admin role is revoked, so the epoch he holds is due
    // a `removal`, never a first member or a schedule that hides it.
    let mut removal = Builder {
        hub: HUB.into(),
        links: prefix(12),
    };
    removal.push(
        &alice,
        ca.head(),
        json!({"type": "role_revoke", "user": pk(&bob), "bundle": "role-hub-admin"}),
    );
    let revoked_at = removal.links.len();
    for reason in ["first_member", "schedule"] {
        let mut wrong = Builder {
            hub: HUB.into(),
            links: removal.links.clone(),
        };
        wrong.push(&alice, ca.head(), admin_epoch2(reason));
        neg(
            &format!("reason-{reason}-for-a-departure"),
            wrong.links,
            None,
            "chain_invalid_body",
        );
    }
    removal.push(&alice, ca.head(), admin_epoch2("removal"));
    positive(
        &mut positives,
        "reason-removal-after-a-departure",
        &removal.links,
        revoked_at - 1,
    );
    // A first member: a permission group made while nobody held the
    // permission, then the volunteer role that holds it granted.
    let answer_group = hex16(&mut r);
    let answer_epoch1 = xwing_pk(&mut r);
    let answer_epoch2 = xwing_pk(&mut r);
    let answer_epoch = |epoch: u64, pk: &str, reason: &str| {
        json!({"type": "group_epoch", "group": answer_group, "kind": "purpose", "subject": "perm:calls:answer",
               "epoch": epoch, "format": 2, "pk": pk, "reason": reason})
    };
    let mut first = Builder {
        hub: HUB.into(),
        links: prefix(4),
    };
    first
        .push(&alice, ca.head(), answer_epoch(1, &answer_epoch1, "create"))
        .push(
            &alice,
            ca.head(),
            json!({"type": "role_grant", "user": pk(&carol), "bundle": "role-volunteer"}),
        );
    for reason in ["removal", "schedule", "restore"] {
        let mut wrong = Builder {
            hub: HUB.into(),
            links: first.links.clone(),
        };
        wrong.push(&alice, ca.head(), answer_epoch(2, &answer_epoch2, reason));
        neg(
            &format!("reason-{reason}-for-a-first-member"),
            wrong.links,
            None,
            "chain_invalid_body",
        );
    }
    first.push(
        &alice,
        ca.head(),
        answer_epoch(2, &answer_epoch2, "first_member"),
    );
    positive(
        &mut positives,
        "reason-first-member-after-a-grant",
        &first.links,
        4,
    );
    // A device removal: carol's surviving device rotates her own user group
    // under the head that carries the removal, which this link is the first
    // to pin. `device` fits; `removal` names a departure the chain has not.
    let carol_epoch2 = |reason: &str| {
        let b = Builder {
            hub: HUB.into(),
            links: prefix(12),
        };
        let mut u = b.unsigned(
            &carol2,
            cc.head(),
            json!({"type": "group_epoch", "group": carol_group, "kind": "user", "subject": pk(&carol),
                   "epoch": 2, "format": 2, "pk": answer_epoch2, "escrow": escrow_hash, "reason": reason}),
        );
        u.signer_user = pk(&carol);
        with_last(12, sign_hub_link(&carol2, &u).unwrap())
    };
    positive(
        &mut positives,
        "reason-device-acknowledging-a-removal",
        &carol_epoch2("device"),
        12,
    );
    neg(
        "reason-removal-for-a-device-removal",
        carol_epoch2("removal"),
        None,
        "chain_invalid_body",
    );
    // #3729 F1: the link is itself a `device` cause, so `restore` — the
    // reason that says nothing on the chain made the rotation due — may not
    // stand for it, even though no earlier link pinned the removal.
    neg(
        "reason-restore-acknowledging-a-removal",
        carol_epoch2("restore"),
        None,
        "chain_invalid_body",
    );

    // #3725 round 2: one rotation answers several causes, and the reason it
    // signs is the first that applies (device, then removal, then
    // first_member). Each combination on the calls:answer group, which no
    // admin bundle holds: carol is its first member when granted after its
    // memberless epoch 1; bob, granted then revoked the volunteer role, is a
    // departure; carol's surviving device creating her user group pins her
    // device removal after epoch 1 (a device cause). Each has a positive and a
    // refusal of every lower-precedence reason.
    let carol_user_group = hex16(&mut r);
    let carol_user_pk = xwing_pk(&mut r);
    let grant = |user: &DeviceSecrets, bundle: &str| json!({"type": "role_grant", "user": pk(user), "bundle": bundle});
    let revoke = |user: &DeviceSecrets, bundle: &str| json!({"type": "role_revoke", "user": pk(user), "bundle": bundle});
    // Carol's second device signs as carol, under the head that carries the
    // removal of her first: the link is the first to pin it.
    let push_carol2 = |b: &mut Builder, body: Value| {
        let mut u = b.unsigned(&carol2, cc.head(), body);
        u.signer_user = pk(&carol);
        b.links.push(sign_hub_link(&carol2, &u).unwrap());
    };
    let carol_user_create = json!({"type": "group_epoch", "group": carol_user_group, "kind": "user",
        "subject": pk(&carol), "epoch": 1, "format": 2, "pk": carol_user_pk, "reason": "create"});
    /// One multi-cause rotation of the calls:answer group.
    struct Combo {
        name: &'static str,
        /// Carol holds the volunteer role before epoch 1 (no first member).
        granted_first: bool,
        departure: bool,
        device: bool,
        reason: &'static str,
        lower: &'static [&'static str],
    }
    let combos = [
        Combo {
            name: "removal-and-first-member",
            granted_first: false,
            departure: true,
            device: false,
            reason: "removal",
            lower: &["first_member"],
        },
        Combo {
            name: "device-and-removal",
            granted_first: true,
            departure: true,
            device: true,
            reason: "device",
            lower: &["removal"],
        },
        Combo {
            name: "device-and-first-member",
            granted_first: false,
            departure: false,
            device: true,
            reason: "device",
            lower: &["first_member"],
        },
        Combo {
            name: "device-removal-and-first-member",
            granted_first: false,
            departure: true,
            device: true,
            reason: "device",
            lower: &["removal", "first_member"],
        },
    ];
    for Combo {
        name,
        granted_first,
        departure,
        device,
        reason,
        lower,
    } in combos
    {
        let mut b = Builder {
            hub: HUB.into(),
            links: prefix(4),
        };
        if granted_first {
            b.push(&alice, ca.head(), grant(&carol, "role-volunteer"));
        }
        b.push(&alice, ca.head(), answer_epoch(1, &answer_epoch1, "create"));
        if !granted_first {
            b.push(&alice, ca.head(), grant(&carol, "role-volunteer"));
        }
        if departure {
            b.push(&alice, ca.head(), grant(&bob, "role-volunteer"))
                .push(&alice, ca.head(), revoke(&bob, "role-volunteer"));
        }
        if device {
            push_carol2(&mut b, carol_user_create.clone());
        }
        for wrong_reason in lower {
            let mut wrong = Builder {
                hub: HUB.into(),
                links: b.links.clone(),
            };
            wrong.push(
                &alice,
                ca.head(),
                answer_epoch(2, &answer_epoch2, wrong_reason),
            );
            neg(
                &format!("reason-{wrong_reason}-for-{name}"),
                wrong.links,
                None,
                "chain_invalid_body",
            );
        }
        b.push(&alice, ca.head(), answer_epoch(2, &answer_epoch2, reason));
        positive(
            &mut positives,
            &format!("reason-{reason}-for-{name}"),
            &b.links,
            4,
        );
    }

    // `device` is a cause at a link that first pins its signer's own device
    // removal only when the signer could hold the epoch it replaces. Carol,
    // made an admin, never held the memberless calls:answer epoch: her
    // `device` is refused, and `restore` — the cause the chain derives
    // (none, and no rotation policy names the group) — lands.
    let mut not_held = Builder {
        hub: HUB.into(),
        links: prefix(4),
    };
    not_held
        .push(&alice, ca.head(), answer_epoch(1, &answer_epoch1, "create"))
        .push(&alice, ca.head(), grant(&carol, "role-hub-admin"));
    for reason in ["device", "restore"] {
        let mut b = Builder {
            hub: HUB.into(),
            links: not_held.links.clone(),
        };
        push_carol2(&mut b, answer_epoch(2, &answer_epoch2, reason));
        if reason == "device" {
            neg(
                "reason-device-from-a-signer-who-never-held-the-epoch",
                b.links,
                None,
                "chain_invalid_body",
            );
        } else {
            positive(
                &mut positives,
                "reason-restore-from-a-signer-acknowledging-a-removal-it-never-held",
                &b.links,
                4,
            );
        }
    }

    // `schedule` needs a rotation policy naming the group: the valid chain's
    // admin rotation has one; the calls:answer group has none.
    let mut unscheduled = Builder {
        hub: HUB.into(),
        links: prefix(4),
    };
    unscheduled
        .push(&alice, ca.head(), answer_epoch(1, &answer_epoch1, "create"))
        .push(
            &alice,
            ca.head(),
            answer_epoch(2, &answer_epoch2, "schedule"),
        );
    neg(
        "reason-schedule-without-a-rotation-policy",
        unscheduled.links,
        None,
        "chain_invalid_body",
    );

    // #3949: from version 2 on, `escrow_set` needs `shifts:read-availability`
    // too (the `shift-availability` purpose). Carol is granted the version-1
    // admin set, which lacks it, so her escrow_set is refused at version 2 —
    // the same bundle's escrow_set is a positive at version 1 (`catalog-1-escrow_set`).
    let mut no_availability = Builder {
        hub: HUB.into(),
        links: prefix(5),
    };
    no_availability
        .push(
            &alice,
            ca.head(),
            bundle_body("role-keys", PRE_GROWTH_ADMIN_PERMS),
        )
        .push(
            &alice,
            ca.head(),
            json!({"type": "role_grant", "user": pk(&carol), "bundle": "role-keys"}),
        );
    let mut u = no_availability.unsigned(
        &carol2,
        cc.head(),
        json!({"type": "escrow_set", "format": 2, "pk": escrow_pk}),
    );
    u.signer_user = pk(&carol);
    let mut links = no_availability.links.clone();
    links.push(sign_hub_link(&carol2, &u).unwrap());
    neg(
        "escrow-set-without-availability-permission",
        links,
        None,
        "chain_unauthorised_signer",
    );

    // #3949: a chain at version 2 has the `shift-availability` purpose group;
    // its members are the holders of `shifts:read-availability`.
    let mut availability = Builder {
        hub: HUB.into(),
        links: prefix(7),
    };
    let mut availability_epoch = members_epoch.clone();
    availability_epoch["subject"] = json!("shift-availability");
    availability.push(&alice, ca.head(), availability_epoch);
    let v = verify(&availability.links, &users, None).unwrap();
    assert_eq!(v.state.catalog_version, VECTOR_CATALOG);
    positives.push(json!({
        "name": "shift-availability-purpose-group",
        "prefix": 7,
        "append": availability.links[7..],
        "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
    }));

    // #3949: the mixed state a catalogue upgrade leaves. The version-1 chain
    // adopts version 2 with a signed `policy {kind: catalog}`; its admin bundle
    // is still the version-1 one until an admin re-signs it.
    let mut mixed = Builder {
        hub: HUB.into(),
        links: v1.links.clone(),
    };
    mixed.push(&alice, ca.head(), catalog(2));
    let v = verify(&mixed.links, &users, None).unwrap();
    assert_eq!(v.state.catalog_version, 2);
    assert!(v.state.bundles.iter().all(|b| b.catalog_version == 1));
    positives.push(json!({
        "name": "catalog-1-upgraded-to-2-bundle-still-at-1",
        "prefix": 0,
        "append": mixed.links,
        "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
    }));

    // #3609: the admin removes carol and the rotation the removal calls for
    // is withheld; bob, a plain member of the group, signs it, citing the
    // removal (seq 7) as its trigger. Fresh keys are drawn after every other
    // draw, so no existing vector's bytes move.
    let answer_group = "0b".repeat(16);
    let (answer_pk1, answer_pk2, answer_pk3) =
        (xwing_pk(&mut r), xwing_pk(&mut r), xwing_pk(&mut r));
    let answer_epoch = |epoch: u64, pk: &str, reason: &str, trigger: Option<u64>| {
        let mut body = json!({"type": "group_epoch", "group": answer_group, "kind": "purpose",
            "subject": "perm:calls:answer", "epoch": epoch, "format": 2, "pk": pk, "reason": reason});
        if let Some(t) = trigger {
            body["trigger"] = json!(t);
        }
        body
    };
    let mut removal = Builder::new(HUB);
    removal
        .push(&alice, ca.head(), pinned_genesis(&pk(&alice)))
        .push(
            &alice,
            ca.head(),
            bundle_body("role-hub-admin", ADMIN_PERMS),
        )
        .push(
            &alice,
            ca.head(),
            bundle_body("role-volunteer", &["calls:answer"]),
        );
    for member in [&bob, &carol] {
        removal.push(
            &alice,
            ca.head(),
            json!({"type": "role_grant", "user": pk(member), "bundle": "role-volunteer"}),
        );
    }
    removal
        .push(
            &alice,
            ca.head(),
            answer_epoch(1, &answer_pk1, "create", None),
        )
        .push(
            &alice,
            ca.head(),
            json!({"type": "role_revoke", "user": pk(&carol), "bundle": "role-volunteer"}),
        );
    let removed_at = removal.links.len() as u64;
    let withheld = Builder {
        hub: HUB.into(),
        links: removal.links.clone(),
    };
    let rotated = |signer: &DeviceSecrets, head: ChainHead, signer_user: &str, body: Value| {
        let mut b = Builder {
            hub: HUB.into(),
            links: withheld.links.clone(),
        };
        let mut u = b.unsigned(signer, head, body);
        u.signer_user = signer_user.to_string();
        b.links.push(sign_hub_link(signer, &u).unwrap());
        b.links
    };
    let member_rotation = rotated(
        &bob,
        cb.head(),
        &pk(&bob),
        answer_epoch(2, &answer_pk2, "removal", Some(removed_at)),
    );
    let v = verify(&member_rotation, &users, None).unwrap();
    assert_eq!(v.group(&answer_group).unwrap().epoch, 2);
    assert!(v.signed_as_member(&answer_group, 2, &pk(&bob)));
    positives.push(json!({
        "name": "member-signed-removal-rotation",
        "prefix": 0,
        "append": member_rotation,
        "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
    }));
    neg(
        "member-rotation-signed-by-the-removed-member",
        rotated(
            &carol2,
            cc.head(),
            &pk(&carol),
            answer_epoch(2, &answer_pk2, "removal", Some(removed_at)),
        ),
        None,
        "chain_unauthorised_signer",
    );
    neg(
        "member-rotation-with-schedule-reason",
        rotated(
            &bob,
            cb.head(),
            &pk(&bob),
            answer_epoch(2, &answer_pk2, "schedule", Some(removed_at)),
        ),
        None,
        "chain_unauthorised_signer",
    );
    neg(
        "member-rotation-without-trigger",
        rotated(
            &bob,
            cb.head(),
            &pk(&bob),
            answer_epoch(2, &answer_pk2, "removal", None),
        ),
        None,
        "chain_invalid_body",
    );
    let mut again = Builder {
        hub: HUB.into(),
        links: member_rotation,
    };
    again.push(
        &bob,
        cb.head(),
        answer_epoch(3, &answer_pk3, "removal", Some(removed_at)),
    );
    neg(
        "member-rotation-citing-a-trigger-already-answered",
        again.links,
        None,
        "chain_trigger_reused",
    );
    // A trigger past the epoch that names no departure.
    neg(
        "member-rotation-citing-no-departure",
        rotated(
            &bob,
            cb.head(),
            &pk(&bob),
            answer_epoch(2, &answer_pk2, "removal", Some(removed_at + 1)),
        ),
        None,
        "chain_trigger_unknown",
    );
    // A member may not change the index commitment search is keyed to.
    let mut with_index = answer_epoch(2, &answer_pk2, "removal", Some(removed_at));
    with_index["index"] = json!({"version": 1, "commit": "cc".repeat(32)});
    neg(
        "member-rotation-changing-the-index",
        rotated(&bob, cb.head(), &pk(&bob), with_index),
        None,
        "chain_unauthorised_signer",
    );
    // A role manager's rotation cites no trigger.
    neg(
        "manager-rotation-citing-a-trigger",
        rotated(
            &alice,
            ca.head(),
            &pk(&alice),
            answer_epoch(2, &answer_pk2, "removal", Some(removed_at)),
        ),
        None,
        "chain_invalid_body",
    );
    // DL-2: carol's user chain removed a device (user seq 3) and has not
    // rotated its PUK since, so carol signs no member rotation. The admin
    // removes bob here, and carol, still in the group, signs the rotation.
    // Same keys as above: this is another chain, and draws nothing new.
    let mut dl2 = Builder::new(HUB);
    dl2.links = withheld.links[..removed_at as usize - 1].to_vec();
    dl2.push(
        &alice,
        ca.head(),
        json!({"type": "role_revoke", "user": pk(&bob), "bundle": "role-volunteer"}),
    );
    let mut u = dl2.unsigned(
        &carol2,
        cc.head(),
        answer_epoch(2, &answer_pk2, "removal", Some(removed_at)),
    );
    u.signer_user = pk(&carol);
    dl2.links.push(sign_hub_link(&carol2, &u).unwrap());
    neg(
        "member-rotation-before-rotating-the-puk",
        dl2.links,
        None,
        "chain_puk_not_rotated",
    );

    // #3609 ruling: a member whose grant of a member-signed epoch does not
    // open reports it with a `grant_report` link. Dave, a third volunteer, is
    // drawn after every other draw and his user chain is appended to the
    // file's, so no existing byte moves.
    let dave = dev(&mut r);
    let cd = UserChain::init(&dave, "dave-1");
    let mut users_all = users.clone();
    users_all.push(cd.0.clone());
    let mut rep = Builder::new(HUB);
    rep.push(&alice, ca.head(), pinned_genesis(&pk(&alice)))
        .push(
            &alice,
            ca.head(),
            bundle_body("role-hub-admin", ADMIN_PERMS),
        )
        .push(
            &alice,
            ca.head(),
            bundle_body("role-volunteer", &["calls:answer"]),
        );
    for member in [&bob, &carol, &dave] {
        rep.push(
            &alice,
            ca.head(),
            json!({"type": "role_grant", "user": pk(member), "bundle": "role-volunteer"}),
        );
    }
    rep.push(
        &alice,
        ca.head(),
        answer_epoch(1, &answer_pk1, "create", None),
    )
    .push(
        &alice,
        ca.head(),
        json!({"type": "role_revoke", "user": pk(&carol), "bundle": "role-volunteer"}),
    );
    let carol_left = rep.links.len() as u64;
    let before_rotation = rep.links.clone();
    rep.push(
        &bob,
        cb.head(),
        answer_epoch(2, &answer_pk2, "removal", Some(carol_left)),
    );
    let rotated_by_bob = rep.links.clone();
    let report =
        |epoch: u64| json!({"type": "grant_report", "group": answer_group, "epoch": epoch});
    let then = |links: &[HubChainLink],
                signer: &DeviceSecrets,
                head: ChainHead,
                user: &str,
                body: Value| {
        let mut b = Builder {
            hub: HUB.into(),
            links: links.to_vec(),
        };
        let mut u = b.unsigned(signer, head, body);
        u.signer_user = user.to_string();
        b.links.push(sign_hub_link(signer, &u).unwrap());
        b.links
    };
    let reported = then(&rotated_by_bob, &dave, cd.head(), &pk(&dave), report(2));
    let v = verify(&reported, &users_all, None).unwrap();
    assert!(v.reported(v.group(&answer_group).unwrap()));
    positives.push(json!({
        "name": "member-reports-a-grant-that-does-not-open",
        "prefix": 0,
        "append": reported,
        "expect": {"head": v.head, "stateHash": v.state_hash, "state": v.state, "alerts": v.alerts},
    }));
    let mut report_neg = |name: &str, links: Vec<HubChainLink>, code: &str| {
        let got = verify(&links, &users_all, None)
            .map(|_| "ok".to_string())
            .unwrap_or_else(|e| e.code().to_string());
        assert_eq!(got, code, "{name}");
        let prefix = links
            .iter()
            .zip(valid_for_cases.iter())
            .take_while(|(a, b)| a == b)
            .count();
        negatives.push(json!({"name": name, "prefix": prefix, "append": links[prefix..].to_vec(), "expect": code}));
    };
    report_neg(
        "grant-report-by-the-epochs-signer",
        then(&rotated_by_bob, &bob, cb.head(), &pk(&bob), report(2)),
        "chain_unauthorised_signer",
    );
    report_neg(
        "grant-report-by-a-removed-member",
        then(&rotated_by_bob, &carol2, cc.head(), &pk(&carol), report(2)),
        "chain_unauthorised_signer",
    );
    report_neg(
        "grant-report-of-a-managers-epoch",
        then(&before_rotation, &dave, cd.head(), &pk(&dave), report(1)),
        "chain_invalid_body",
    );
    report_neg(
        "grant-report-of-an-earlier-epoch",
        then(&rotated_by_bob, &dave, cd.head(), &pk(&dave), report(1)),
        "chain_epoch",
    );
    report_neg(
        "grant-report-made-twice",
        then(&reported, &dave, cd.head(), &pk(&dave), report(2)),
        "chain_invalid_body",
    );

    json!({
        "description": "Hub authority chain (#2963; wire spec 2026-11-24-encryption-v2-wire-format §5, §6.2). Each case is a HubChainInput: links = the first `prefix` links of this file's valid `chain` followed by the case's `append`, its anchor if any, and this file's userChains. A positive expects the head, the derived state, stateHash = SHA-256(canonical(state)) and the advisory alerts; a negative names the closed rejection code. entryHash = SHA-256(canonical(link without entryHash and sig)) under the D10 profile; sig = Ed25519(signerDevice, utf8(L_HUB_CHAIN_SIG) || 0x00 || entryHash); permsHash = SHA-256(lp(L_HUB_BUNDLE_PERMS) || lp(p_1) || ... || lp(p_k)). Until the first bundle policy the founder holds every permission (bootstrap). Format 2 = X-Wing.",
        "format": 2,
        "generator": "packages/crypto/src/hub_chain_vectors.rs (seeded ChaCha20; LLAMENOS_WRITE_VECTORS=1 cargo test --lib vectors)",
        "hub": HUB,
        "userChains": users_all,
        "chain": valid_for_cases,
        "positives": positives,
        "negatives": negatives,
    })
}

/// Sign `u` WITHOUT the profile check, as a non-conforming writer would: the
/// hash is SHA-256 of serde_json's sorted compact form. Only for negative vectors.
fn sign_out_of_profile(signer: &DeviceSecrets, u: &hub_chain::UnsignedHubLink) -> HubChainLink {
    use ed25519_dalek::Signer;
    let mut v = serde_json::to_value(u).unwrap();
    v["signerDevice"] = Value::String(pk(signer));
    let hash =
        <sha2::Sha256 as sha2::Digest>::digest(serde_json::to_string(&v).unwrap().as_bytes());
    let mut msg = crate::labels::LABEL_HUB_CHAIN_SIG.as_bytes().to_vec();
    msg.push(0);
    msg.extend_from_slice(&hash);
    hub_chain::assemble_hub_link_unchecked(
        u,
        &pk(signer),
        &hex::encode(hash),
        &hex::encode(signer.signing_key().sign(&msg).to_bytes()),
    )
}

trait TapSigner {
    fn tap_signer(self, signer: &DeviceSecrets, head: ChainHead) -> HubChainLink;
}

impl TapSigner for HubChainLink {
    /// Re-sign this link as `signer` (signerUser = signer's user), keeping its body.
    fn tap_signer(self, signer: &DeviceSecrets, head: ChainHead) -> HubChainLink {
        let u = hub_chain::UnsignedHubLink {
            hub: self.hub.clone(),
            seq: self.seq,
            prev_hash: self.prev_hash.clone(),
            signer_user: pk(signer),
            signer_user_head: head,
            body: self.body.clone(),
        };
        sign_hub_link(signer, &u).unwrap()
    }
}

pub(crate) fn generate_recovery() -> Value {
    let mut r = rng("llamenos v2 vectors: recovery");
    let (alice, bob, dave, erin, erin2) = (
        dev(&mut r),
        dev(&mut r),
        dev(&mut r),
        dev(&mut r),
        dev(&mut r),
    );
    let ca = UserChain::init(&alice, "alice-1");
    let cb = UserChain::init(&bob, "bob-1");
    let cd = UserChain::init(&dave, "dave-1");
    let ce = UserChain::init(&erin, "erin-1");
    let mut holders = vec![pk(&bob), pk(&dave)];
    holders.sort();

    let mut c = Builder::new(HUB);
    c.push(&alice, ca.head(), pinned_genesis(&pk(&alice)))
        .push(
            &alice,
            ca.head(),
            bundle_body("role-hub-admin", ADMIN_PERMS),
        )
        .push(
            &alice,
            ca.head(),
            bundle_body("role-volunteer", &["calls:answer"]),
        );
    for u in [&bob, &dave, &erin] {
        c.push(
            &alice,
            ca.head(),
            json!({"type": "role_grant", "user": pk(u), "bundle": "role-volunteer"}),
        );
    }
    c.push(
        &alice,
        ca.head(),
        json!({"type": "recovery_group", "format": 2, "groupPk": xwing_pk(&mut r), "threshold": 2,
               "holders": holders, "commitments": hex32(&mut r), "delayHours": 24, "emergencyFloorHours": 4}),
    );
    let hub_links = c.links.clone();
    let hub_head = ChainHead {
        seq: hub_links.len() as u64,
        hash: hub_links.last().unwrap().entry_hash.clone(),
    };
    let session = "0d9f6c2a-7b1e-4a3c-8d5f-2e6b9a1c4d7e";
    let approval =
        |holder: &DeviceSecrets, session: &str, new: &DeviceSecrets| UnsignedRecoveryApproval {
            hub: HUB.into(),
            hub_head: hub_head.clone(),
            subject_user: pk(&erin),
            new_signing_pk: pk(new),
            new_encryption_pk: hex::encode(new.kem_pubkey()),
            session: session.into(),
            holder_user: pk(holder),
        };
    let signed = |holder: &DeviceSecrets, a: UnsignedRecoveryApproval| {
        sign_recovery_approval(holder, &a).unwrap()
    };
    let sorted = |mut v: Vec<Value>| {
        v.sort_by(|a, b| a["holderUser"].as_str().cmp(&b["holderUser"].as_str()));
        v
    };
    let good = sorted(vec![
        signed(&bob, approval(&bob, session, &erin2)),
        signed(&dave, approval(&dave, session, &erin2)),
    ]);
    let link_payload = |approvals: Vec<Value>, emergency: Option<Value>| {
        let mut p = json!({
            "type": "recovery_device_add",
            "devicePubkey": pk(&erin2),
            "encryptionPubkey": hex::encode(erin2.kem_pubkey()),
            "format": DEVICE_KEM_FORMAT,
            "hub": HUB,
            "hubHead": hub_head,
            "session": session,
            "approvals": approvals,
        });
        if let Some(e) = emergency {
            p["emergency"] = e;
        }
        p
    };
    let chain_with = |payload: Value| {
        let mut e = UserChain(ce.0.clone());
        e.then(&erin2, "erin-2", &payload);
        e.0
    };
    let users: Vec<Vec<SigchainLink>> = vec![ca.0.clone(), cb.0.clone(), cd.0.clone()];
    let anchors = vec![HubAnchor {
        hub: HUB.into(),
        head: hub_head.clone(),
    }];
    let run = |chain: &[SigchainLink], anchors: &[HubAnchor]| {
        hub_chain::verify_sigchain_in_context(
            chain,
            &users,
            std::slice::from_ref(&hub_links),
            anchors,
        )
    };

    let mut positives = Vec::new();
    let ok_chain = chain_with(link_payload(good.clone(), None));
    let st = run(&ok_chain, &anchors).unwrap();
    positives.push(
        json!({"name": "threshold-approvals", "chain": ok_chain, "hubAnchors": anchors,
                          "expect": {"activeDevicePubkeys": st.active_device_pubkeys}}),
    );
    let emergency = signed(&alice, approval(&alice, session, &erin2));
    let em_chain = chain_with(link_payload(good.clone(), Some(emergency.clone())));
    let st = run(&em_chain, &anchors).unwrap();
    positives.push(json!({"name": "threshold-approvals-with-emergency", "chain": em_chain, "hubAnchors": anchors,
                          "expect": {"activeDevicePubkeys": st.active_device_pubkeys}}));

    let mut negatives = Vec::new();
    let mut neg = |name: &str, chain: Vec<SigchainLink>, anchors: &[HubAnchor], code: &str| {
        let got = run(&chain, anchors)
            .map(|_| "ok".to_string())
            .unwrap_or_else(|e| e.code().to_string());
        assert_eq!(got, code, "{name}");
        negatives
            .push(json!({"name": name, "chain": chain, "hubAnchors": anchors, "expect": code}));
    };
    neg(
        "k-minus-1-approvals",
        chain_with(link_payload(good[..1].to_vec(), None)),
        &anchors,
        "recovery_threshold",
    );
    neg(
        "duplicate-holders",
        chain_with(link_payload(vec![good[0].clone(), good[0].clone()], None)),
        &anchors,
        "recovery_duplicate_holder",
    );
    let other = dev(&mut r);
    neg(
        "approval-over-other-device-keys",
        chain_with(link_payload(
            sorted(vec![
                signed(&bob, approval(&bob, session, &other)),
                signed(&dave, approval(&dave, session, &erin2)),
            ]),
            None,
        )),
        &anchors,
        "recovery_approval_mismatch",
    );
    neg(
        "approval-over-other-session",
        chain_with(link_payload(
            sorted(vec![
                signed(&bob, approval(&bob, "other-session", &erin2)),
                signed(&dave, approval(&dave, session, &erin2)),
            ]),
            None,
        )),
        &anchors,
        "recovery_approval_mismatch",
    );
    neg(
        "holder-outside-the-set",
        chain_with(link_payload(
            sorted(vec![
                signed(&alice, approval(&alice, session, &erin2)),
                signed(&dave, approval(&dave, session, &erin2)),
            ]),
            None,
        )),
        &anchors,
        "recovery_not_holder",
    );
    neg(
        "emergency-standing-in-for-threshold",
        chain_with(link_payload(good[..1].to_vec(), Some(emergency))),
        &anchors,
        "recovery_threshold",
    );
    let mut forged = good.clone();
    let mut sig = hex::decode(forged[0]["sig"].as_str().unwrap()).unwrap();
    sig[0] ^= 1;
    forged[0]["sig"] = Value::String(hex::encode(sig));
    neg(
        "approval-bad-signature",
        chain_with(link_payload(forged, None)),
        &anchors,
        "recovery_bad_signature",
    );
    neg(
        "hub-chain-without-anchor",
        ok_chain_clone(&positives),
        &[],
        "recovery_unverifiable",
    );

    // The approval signing message, pinned.
    let a = approval(&bob, session, &erin2);
    let msg = hub_chain::recovery_approval_signing_message(&a, &pk(&bob)).unwrap();

    json!({
        "description": "Recovery approvals and recovery_device_add (#2963; wire spec §5.8, D14). Each case verifies `chain` (the recovering user's sigchain) with this file's userChains (holders and the hub's signers), hubChains and the case's hubAnchors. sig = Ed25519(holderDevice, utf8(L_RECOVERY_APPROVAL) || 0x00 || SHA-256(canonical(approval without sig))). The link is valid only with >= threshold approvals from distinct holders as of hubHead; an emergency approval never counts toward the threshold.",
        "format": 2,
        "generator": "packages/crypto/src/hub_chain_vectors.rs (seeded ChaCha20; LLAMENOS_WRITE_VECTORS=1 cargo test --lib vectors)",
        "hub": HUB,
        "userChains": users,
        "hubChains": [hub_links],
        "approvalMessage": {"approval": a, "holderDevice": pk(&bob), "messageHex": hex::encode(msg)},
        "positives": positives,
        "negatives": negatives,
    })
}

/// `hub-invite.json` (#3142): signed invite records over a small hub, every
/// positive with the exact message its signer signed (so a host that signs
/// elsewhere, like the test mock, can be pinned to the crate), every negative
/// with its closed rejection code. A case is a `HubInviteInput` made of the
/// case's `invite` (and `code`, `anchor`) plus the file's `chain` and `userChains`.
pub(crate) fn generate_hub_invite() -> Value {
    use crate::hub_chain::{HubInviteIntent, SignedHubInvite};
    let mut r = rng("llamenos v2 vectors: hub-invite");
    let (alice, bob) = (dev(&mut r), dev(&mut r));
    let ca = UserChain::init(&alice, "alice-1");
    let cb = UserChain::init(&bob, "bob-1");
    let mut admin_perms: Vec<&str> = ADMIN_PERMS.to_vec();
    admin_perms.push("invites:create");
    admin_perms.push("calls:answer");
    admin_perms.sort_unstable();
    let mut c = Builder::new(HUB);
    c.push(&alice, ca.head(), pinned_genesis(&pk(&alice)))
        .push(
            &alice,
            ca.head(),
            bundle_body("role-hub-admin", &admin_perms),
        )
        .push(
            &alice,
            ca.head(),
            bundle_body("role-volunteer", &["calls:answer"]),
        )
        .push(
            &alice,
            ca.head(),
            json!({"type": "role_grant", "user": pk(&bob), "bundle": "role-volunteer"}),
        );
    let anchor_at = |seq: u64| ChainHead {
        seq,
        hash: c.links[seq as usize - 1].entry_hash.clone(),
    };
    let code = "5c1f8e0a-3b7d-4a9e-8f21-6d4b0c7e9a35";
    let intent =
        |who: &DeviceSecrets, head: ChainHead, bundles: &[&str], seq: u64| HubInviteIntent {
            hub: HUB.into(),
            code: code.into(),
            bundles: bundles.iter().map(|b| b.to_string()).collect(),
            anchor: anchor_at(seq),
            inviter: pk(who),
            inviter_user_head: head,
        };
    let sign = |who: &DeviceSecrets, i: &HubInviteIntent| -> (SignedHubInvite, String) {
        let signed = hub_chain::sign_hub_invite(who, i).unwrap();
        let msg = hex::encode(hub_chain::hub_invite_signing_message(i, &pk(who)).unwrap());
        (signed, msg)
    };
    let positive =
        |name: &str, who: &DeviceSecrets, head: ChainHead, bundles: &[&str], seq: u64| {
            let i = intent(who, head, bundles, seq);
            let (signed, msg) = sign(who, &i);
            json!({
                "name": name,
                "intent": i,
                "inviterDevice": pk(who),
                "messageHex": msg,
                "invite": signed,
                "code": code,
                "expect": {
                    "inviter": pk(who),
                    "bundles": signed.bundles,
                    "inviteCodeHash": signed.invite_code_hash,
                },
            })
        };
    let negative = |name: &str, invite: SignedHubInvite, expect: &str, code_arg: Option<&str>| json!({"name": name, "invite": invite, "code": code_arg, "expect": expect});

    let ok = hub_chain::sign_hub_invite(&alice, &intent(&alice, ca.head(), &["role-volunteer"], 4))
        .unwrap();
    let mut widened = ok.clone();
    widened.bundles = vec!["role-hub-admin".into(), "role-volunteer".into()];
    let mut re_anchored = ok.clone();
    re_anchored.anchor = anchor_at(3);
    let by_bob =
        hub_chain::sign_hub_invite(&bob, &intent(&bob, cb.head(), &["role-volunteer"], 4)).unwrap();
    let before_defined =
        hub_chain::sign_hub_invite(&alice, &intent(&alice, ca.head(), &["role-volunteer"], 2))
            .unwrap();
    let mut forked = ok.clone();
    forked.anchor.hash = "0".repeat(64);
    let mut other_hub = ok.clone();
    other_hub.hub = "other-hub".into();

    let positives =
        vec![
        positive("alice invites a volunteer", &alice, ca.head(), &["role-volunteer"], 4),
        positive(
            "alice invites an admin and a volunteer (an unsorted, repeated set is signed sorted)",
            &alice,
            ca.head(),
            &["role-volunteer", "role-hub-admin", "role-volunteer"],
            4,
        ),
    ];
    let negatives = vec![
        negative(
            "the server widens the bundles",
            widened,
            "invite_bad_signature",
            None,
        ),
        negative(
            "the server re-points the anchor",
            re_anchored,
            "invite_bad_signature",
            None,
        ),
        negative(
            "the record names another hub",
            other_hub,
            "invite_hub_mismatch",
            None,
        ),
        negative(
            "a record for another code",
            ok.clone(),
            "invite_code_mismatch",
            Some("another-code"),
        ),
        negative(
            "a member without invites:create",
            by_bob,
            "invite_unauthorised_inviter",
            None,
        ),
        negative(
            "a bundle not yet defined at the anchor",
            before_defined,
            "invite_unknown_bundle",
            None,
        ),
        negative(
            "the server edits the anchor hash",
            forked,
            "invite_bad_signature",
            None,
        ),
    ];
    json!({
        "description": "Signed hub invite records (#3142, wire spec §5.7). A case is a HubInviteInput: the case's `invite` (with `code`, if given) over the file's `chain` and `userChains`. A positive expects `expect`; a negative its closed rejection code. A positive's `messageHex` is the exact message `inviterDevice` signed under L_HUB_INVITE_SIG, and `signingSeed` is the inviter's Ed25519 seed (a test key) so a host that signs outside the crate can be pinned to it.",
        "format": 2,
        "generator": "packages/crypto/src/hub_chain_vectors.rs (seeded ChaCha20; LLAMENOS_WRITE_VECTORS=1 cargo test --lib vectors)",
        "hub": HUB,
        "signingSeed": hex::encode(alice.signing_seed),
        "userChains": vec![ca.0.clone(), cb.0.clone()],
        "chain": c.links,
        "positives": positives,
        "negatives": negatives,
    })
}

fn ok_chain_clone(positives: &[Value]) -> Vec<SigchainLink> {
    serde_json::from_value(positives[0]["chain"].clone()).unwrap()
}

fn hub_case_input(f: &Value, case: &Value) -> HubChainInput {
    let chain: Vec<HubChainLink> = serde_json::from_value(f["chain"].clone()).unwrap();
    let append: Vec<HubChainLink> = serde_json::from_value(case["append"].clone()).unwrap();
    let n = case["prefix"].as_u64().unwrap() as usize;
    let links = chain[..n].iter().cloned().chain(append).collect();
    HubChainInput {
        links,
        user_chains: serde_json::from_value(f["userChains"].clone()).unwrap(),
        hub_chains: vec![],
        anchor: case
            .get("anchor")
            .map(|a| serde_json::from_value(a.clone()).unwrap()),
        hub_anchors: vec![],
    }
}

#[test]
fn hub_chain_vectors_open_through_verify_hub_chain() {
    let f = load(HUB_CHAIN_PATH);
    let positives = f["positives"].as_array().unwrap();
    assert_eq!(positives.len(), 33);
    for p in positives {
        let v = hub_chain::verify_hub_chain(&hub_case_input(&f, p)).unwrap();
        assert_eq!(
            serde_json::to_value(&v.head).unwrap(),
            p["expect"]["head"],
            "{}",
            p["name"]
        );
        assert_eq!(
            v.state_hash,
            p["expect"]["stateHash"].as_str().unwrap(),
            "{}",
            p["name"]
        );
        assert_eq!(
            serde_json::to_value(&v.state).unwrap(),
            p["expect"]["state"],
            "{}",
            p["name"]
        );
        assert_eq!(
            serde_json::to_value(&v.alerts).unwrap(),
            p["expect"]["alerts"],
            "{}",
            p["name"]
        );
    }
    let negatives = f["negatives"].as_array().unwrap();
    assert_eq!(negatives.len(), 61);
    for n in negatives {
        let err = hub_chain::verify_hub_chain(&hub_case_input(&f, n))
            .expect_err(n["name"].as_str().unwrap());
        assert_eq!(
            err.code(),
            n["expect"].as_str().unwrap(),
            "{}: {err}",
            n["name"]
        );
    }
}

/// #3634: the reused-epoch-key check is keyed on the decoded key bytes.
/// A key that differs from an already-named one in a single byte is a new key,
/// and is accepted; the same key is still refused. (The last byte is in the
/// X25519 half of an X-Wing key, where any 32 bytes are a valid key.)
#[test]
fn an_epoch_key_one_byte_from_a_named_one_is_a_new_key() {
    let f = load(HUB_CHAIN_PATH);
    let mut r = rng("llamenos v2 vectors: hub-chain");
    let devices: Vec<DeviceSecrets> = (0..4).map(|_| dev(&mut r)).collect();
    for name in [
        "removal-epoch-reuses-previous-pk",
        "epoch-reuses-another-groups-pk",
    ] {
        let case = f["negatives"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["name"] == name)
            .unwrap_or_else(|| panic!("{name} is not a negative vector"));
        let input = hub_case_input(&f, case);
        let err = hub_chain::verify_hub_chain(&input).expect_err(name);
        assert_eq!(err.code(), "chain_key_reused", "{name}");

        let last = input.links.last().unwrap();
        let signer = devices
            .iter()
            .find(|d| pk(d) == last.signer_device)
            .expect("signed by a generator device");
        let mut pk_hex = last.body["pk"].as_str().unwrap().to_string();
        let tail = pk_hex.pop().unwrap();
        pk_hex.push(if tail == '0' { '1' } else { '0' });
        let mut body = last.body.clone();
        body["pk"] = json!(pk_hex);
        let mut links = input.links[..input.links.len() - 1].to_vec();
        links.push(resign(last, signer, body));
        hub_chain::verify_hub_chain(&HubChainInput { links, ..input })
            .unwrap_or_else(|e| panic!("{name}: a key one byte apart was refused: {e}"));
    }
}

/// #3725: the reason the crate's rotation-pending list tells a client to sign
/// is the verifier's derived reason, and the verifier accepts it and nothing
/// else — but `device` from a signer whose link first pins their own removal
/// of an epoch they could hold, and, with no cause, `restore` (and `schedule`
/// when a rotation policy names the group). Over every rotation among the
/// `reason-*` cases: the chain before it is loaded into a keyring, its pending
/// answer read, and the rotation re-signed under every reason.
#[test]
fn rotation_pending_reason_is_the_reason_the_verifier_accepts() {
    let f = load(HUB_CHAIN_PATH);
    // The generator's devices, drawn first and in this order.
    let mut r = rng("llamenos v2 vectors: hub-chain");
    let devices: Vec<DeviceSecrets> = (0..4).map(|_| dev(&mut r)).collect();
    let mut checked = 0;
    let cases = f["positives"]
        .as_array()
        .unwrap()
        .iter()
        .chain(f["negatives"].as_array().unwrap());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let input = hub_case_input(&f, case);
        let last = input.links.last().unwrap();
        if !name.starts_with("reason-")
            || last.body["type"] != "group_epoch"
            || last.body["epoch"] == 1
        {
            continue;
        }
        let before = HubChainInput {
            links: input.links[..input.links.len() - 1].to_vec(),
            ..input.clone()
        };
        let verified = hub_chain::verify_hub_chain(&before).unwrap();
        let group = last.body["group"].as_str().unwrap();
        let g = verified
            .state
            .groups
            .iter()
            .find(|g| g.group == group)
            .unwrap_or_else(|| panic!("{name}: group {group} is not in the chain before"));
        let derived = verified.rotation_reason(g);
        let mut kr = crate::group_keys::Keyring::new();
        kr.load_hub(&before).unwrap();
        let pending = kr.rotation_pending(HUB).unwrap();
        assert_eq!(
            pending
                .iter()
                .find(|p| p.group == group)
                .map(|p| p.reason.as_str()),
            derived,
            "{name}: the pending list and the verifier disagree"
        );
        let signer = devices
            .iter()
            .find(|d| pk(d) == last.signer_device)
            .expect("signed by a generator device");
        let accepted: BTreeSet<&str> = hub_chain::EPOCH_REASONS
            .iter()
            .copied()
            .filter(|reason| *reason != "create")
            .filter(|reason| {
                let mut body = last.body.clone();
                body["reason"] = json!(reason);
                let mut links = before.links.clone();
                links.push(resign(last, signer, body));
                hub_chain::verify_hub_chain(&HubChainInput {
                    links,
                    ..before.clone()
                })
                .is_ok()
            })
            .collect();
        let scheduled = verified.state.rotations.iter().any(|p| p.group == group);
        // The verifier takes `device` beyond the derived cause only at a link
        // that is the first to pin its signer's own device removal, by a
        // signer who could hold the epoch: such a link is itself a `device`
        // cause, so a reason that says no cause applies — `restore`,
        // `schedule` — is refused there (#3729 F1).
        let acknowledges = accepted.contains("device") && derived != Some("device");
        let mut allowed: BTreeSet<&str> = match derived {
            Some(reason) => [reason].into(),
            None if acknowledges => ["device"].into(),
            None if scheduled => ["restore", "schedule"].into(),
            None => ["restore"].into(),
        };
        assert!(
            accepted.is_superset(&allowed),
            "{name}: derived {derived:?}, accepted {accepted:?}"
        );
        if acknowledges {
            assert!(
                !accepted.contains("restore") && !accepted.contains("schedule"),
                "{name}: a link pinning its signer's device removal accepted a no-cause reason: {accepted:?}"
            );
        }
        allowed.insert("device");
        assert!(
            accepted.is_subset(&allowed),
            "{name}: derived {derived:?}, accepted {accepted:?}"
        );
        checked += 1;
    }
    // Every reason-* rotation case above: if a case stops being found, this
    // count says so.
    assert_eq!(checked, 26, "rotations checked");
}

/// #3725: an epoch made at the very link that first pins its signer's device
/// removal is fresh against that removal, whatever its reason — its signer's
/// device made the secret under a head that already carries the removal — and
/// an epoch from before that link is not.
#[test]
fn an_epoch_made_at_its_signers_removal_acknowledgement_is_fresh() {
    let f = load(HUB_CHAIN_PATH);
    let case = |name: &str| {
        f["positives"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == name)
            .unwrap_or_else(|| panic!("{name}"))
            .clone()
    };
    for name in [
        "reason-restore-from-a-signer-acknowledging-a-removal-it-never-held",
        "reason-device-acknowledging-a-removal",
    ] {
        let input = hub_case_input(&f, &case(name));
        let v = hub_chain::verify_hub_chain(&input).unwrap();
        let group = input.links.last().unwrap().body["group"].as_str().unwrap();
        let g = v.state.groups.iter().find(|g| g.group == group).unwrap();
        assert!(v.device_departed(g).is_empty(), "{name}");
        assert_eq!(v.rotation_reason(g), None, "{name}");
    }
    // Carol's device removal, pinned by her user group's creation after the
    // calls:answer epoch she holds: that epoch is device pending.
    let mut input = hub_case_input(&f, &case("reason-device-for-device-and-first-member"));
    input.links.pop();
    let v = hub_chain::verify_hub_chain(&input).unwrap();
    let answer = v
        .state
        .groups
        .iter()
        .find(|g| g.subject == "perm:calls:answer")
        .unwrap();
    assert_eq!(v.device_departed(answer).len(), 1);
    assert_eq!(v.rotation_reason(answer), Some("device"));
}

#[test]
fn recovery_vectors_open_through_verify_sigchain_in_context() {
    let f = load(RECOVERY_PATH);
    let users: Vec<Vec<SigchainLink>> = serde_json::from_value(f["userChains"].clone()).unwrap();
    let hubs: Vec<Vec<HubChainLink>> = serde_json::from_value(f["hubChains"].clone()).unwrap();
    let am = &f["approvalMessage"];
    let a: UnsignedRecoveryApproval = serde_json::from_value(am["approval"].clone()).unwrap();
    let msg =
        hub_chain::recovery_approval_signing_message(&a, am["holderDevice"].as_str().unwrap())
            .unwrap();
    assert_eq!(hex::encode(msg), am["messageHex"].as_str().unwrap());
    let case = |c: &Value| {
        let chain: Vec<SigchainLink> = serde_json::from_value(c["chain"].clone()).unwrap();
        let anchors: Vec<HubAnchor> = serde_json::from_value(c["hubAnchors"].clone()).unwrap();
        hub_chain::verify_sigchain_in_context(&chain, &users, &hubs, &anchors)
    };
    for p in f["positives"].as_array().unwrap() {
        let st = case(p).unwrap();
        assert_eq!(
            serde_json::to_value(&st.active_device_pubkeys).unwrap(),
            p["expect"]["activeDevicePubkeys"],
            "{}",
            p["name"]
        );
    }
    let negatives = f["negatives"].as_array().unwrap();
    assert_eq!(negatives.len(), 8);
    for n in negatives {
        let err = case(n).expect_err(n["name"].as_str().unwrap());
        assert_eq!(
            err.code(),
            n["expect"].as_str().unwrap(),
            "{}: {err}",
            n["name"]
        );
    }
    // Without any hub context a recovered user's chain is never accepted on trust.
    let chain: Vec<SigchainLink> =
        serde_json::from_value(f["positives"][0]["chain"].clone()).unwrap();
    assert_eq!(
        crate::sigchain::verify_sigchain(&chain).unwrap_err().code(),
        "recovery_unverifiable"
    );
}

#[test]
fn hub_invite_vectors_open_through_verify_hub_invite() {
    use crate::hub_chain::{HubInviteInput, SignedHubInvite};
    let f = load(INVITE_PATH);
    let case = |c: &Value| HubInviteInput {
        invite: serde_json::from_value::<SignedHubInvite>(c["invite"].clone()).unwrap(),
        links: serde_json::from_value(f["chain"].clone()).unwrap(),
        user_chains: serde_json::from_value(f["userChains"].clone()).unwrap(),
        code: c["code"].as_str().map(str::to_string),
        anchor: None,
    };
    let positives = f["positives"].as_array().unwrap();
    assert_eq!(positives.len(), 2);
    for p in positives {
        let v = hub_chain::verify_hub_invite(&case(p)).unwrap();
        assert_eq!(
            serde_json::to_value(&v.bundles).unwrap(),
            p["expect"]["bundles"],
            "{}",
            p["name"]
        );
        assert_eq!(
            v.inviter,
            p["expect"]["inviter"].as_str().unwrap(),
            "{}",
            p["name"]
        );
        assert_eq!(
            v.invite_code_hash,
            p["expect"]["inviteCodeHash"].as_str().unwrap(),
            "{}",
            p["name"]
        );
        let i: hub_chain::HubInviteIntent = serde_json::from_value(p["intent"].clone()).unwrap();
        let msg = hub_chain::hub_invite_signing_message(&i, p["inviterDevice"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            hex::encode(msg),
            p["messageHex"].as_str().unwrap(),
            "{}",
            p["name"]
        );
    }
    let negatives = f["negatives"].as_array().unwrap();
    assert_eq!(negatives.len(), 7);
    for n in negatives {
        let err = hub_chain::verify_hub_invite(&case(n)).expect_err(n["name"].as_str().unwrap());
        assert_eq!(
            err.code(),
            n["expect"].as_str().unwrap(),
            "{}: {err}",
            n["name"]
        );
    }
}
