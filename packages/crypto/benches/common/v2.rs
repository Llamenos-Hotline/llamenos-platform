//! Format-2 reader-group fixtures (#3386): a hub chain, its members' user
//! chains, and the keyrings and grants that go with them.
//!
//! Everything is built through the crate's public API: the chain is signed with
//! `sign_hub_link`, a grant is `grants::seal_grant`, and a keyring holds an epoch
//! only by `Keyring::adopt_grants` opening a grant, the path a client takes. A
//! bench therefore measures the code a client ships, on state the crate itself
//! accepts.
//!
//! The epoch secrets are NOT random. Each `(group, epoch)` has a secret derived
//! from a fixed label and its number ([`epoch_secret`]), and the chain carries the
//! matching X-Wing public key, so the fixture is reproducible and a 470-link chain
//! costs 470 signatures instead of 470 rotations (each `Keyring::rotate_group`
//! verifies the whole chain, which is quadratic). The one bench that measures a
//! rotation uses a real one.
//!
//! Nothing here is a real key, plaintext or identifier: every byte comes from a
//! small integer, like `common::device`.
#![allow(dead_code)]

use std::collections::BTreeMap;

use llamenos_core::device_keys::{DeviceSecrets, DEVICE_SEEDS_LEN};
use llamenos_core::grants::{self, Grant, GrantRecipient, RecipientKeyKind};
use llamenos_core::group_keys::{GroupRef, Keyring};
use llamenos_core::hub_chain::{
    bundle_perms_hash, catalogue_version, sign_hub_link, verify_hub_chain, ChainHead,
    HubChainInput, HubChainLink, UnsignedHubLink,
};
use llamenos_core::hub_context::HubContext;
use llamenos_core::kem;
use llamenos_core::sealed::DocRef;
use llamenos_core::sigchain::{
    create_sigchain_link, sign_device_pop, user_init_payload, SigchainLink, DEVICE_KEM_FORMAT,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// The hub every v2 fixture is for. The id profile wants a slug or a UUID.
pub const HUB: &str = "0b7c5a1e-2d4f-4c8a-9e1b-3f6d2a7c9e0f";

/// The `format` of every epoch, grant and header here: X-Wing (wire spec D16).
pub const FORMAT: u32 = 2;

/// The reader groups of the fixture, by their purpose subject. `members` is the
/// group of everyone with a role, `admin` of the founder only, and the third is
/// the responders group of a thread rule (every member holds its permission).
pub const SUBJECT_MEMBERS: &str = "members";
pub const SUBJECT_ADMIN: &str = "admin";
pub const SUBJECT_RESPONDERS: &str = "perm:conversations:claim-sms";

const GROUP_MEMBERS: &str = "00000000000000000000000000000a01";
const GROUP_ADMIN: &str = "00000000000000000000000000000a02";
const GROUP_RESPONDERS: &str = "00000000000000000000000000000a03";

/// A device from a number, with no wrap-around: `common::device` takes a `u8`,
/// and the re-grant job is measured at hundreds of devices.
pub fn device_n(n: u32) -> DeviceSecrets {
    let mut seeds = [0u8; DEVICE_SEEDS_LEN];
    for (i, b) in seeds.iter_mut().enumerate() {
        *b = (n
            .wrapping_mul(2_654_435_761)
            .wrapping_add((i as u32).wrapping_mul(40_503))
            >> 11) as u8;
    }
    DeviceSecrets::from_seeds(&seeds)
}

/// The secret of `(group, epoch)`: fixed, so the chain's `pk` for it is too.
pub fn epoch_secret(group: &str, epoch: u64) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"bench-epoch-secret");
    h.update(group.as_bytes());
    h.update(epoch.to_be_bytes());
    h.finalize().into()
}

fn pk_hex(sk: &[u8; 32]) -> String {
    kem::pk_hex_from_sk(FORMAT, sk).expect("epoch public key")
}

fn user_hex(d: &DeviceSecrets) -> String {
    hex::encode(d.signing_pubkey().to_bytes())
}

/// A user and their devices, with the chain that authorises them: `user_init`
/// for the first device, then one `device_add` each for the others.
pub struct V2User {
    pub user: String,
    pub devices: Vec<DeviceSecrets>,
    pub chain: Vec<SigchainLink>,
}

impl V2User {
    pub fn head(&self) -> ChainHead {
        let l = self.chain.last().expect("a chain has a link");
        ChainHead {
            seq: l.seq,
            hash: l.entry_hash.clone(),
        }
    }

    pub fn first(&self) -> &DeviceSecrets {
        &self.devices[0]
    }
}

/// The user whose devices are `device_n(first_device ..)`, `devices` of them.
pub fn v2_user(first_device: u32, devices: usize) -> V2User {
    assert!(devices >= 1);
    let secrets: Vec<DeviceSecrets> = (0..devices as u32)
        .map(|i| device_n(first_device + i))
        .collect();
    let first = &secrets[0];
    let user = user_hex(first);
    let mut chain = vec![create_sigchain_link(
        first,
        "l1",
        "dev-0",
        1,
        None,
        "2026-12-01T00:00:00Z",
        &user_init_payload(first, "dev-0").expect("user_init payload"),
    )
    .expect("user_init link")];
    for (i, d) in secrets.iter().enumerate().skip(1) {
        let kem_pk = hex::encode(d.kem_pubkey());
        let payload = json!({
            "type": "device_add",
            "deviceId": format!("dev-{i}"),
            "devicePubkey": user_hex(d),
            "deviceEncryptionPubkey": hex::encode(d.encryption_pubkey().to_bytes()),
            "encryptionPubkey": kem_pk,
            "format": DEVICE_KEM_FORMAT,
            "pop": sign_device_pop(d, &user, &kem_pk, DEVICE_KEM_FORMAT).expect("device pop"),
        });
        let prev = chain.last().expect("previous link").entry_hash.clone();
        chain.push(
            create_sigchain_link(
                first,
                &format!("l{}", i + 1),
                "dev-0",
                i as u64 + 1,
                Some(prev),
                "2026-12-01T00:00:01Z",
                &payload.to_string(),
            )
            .expect("device_add link"),
        );
    }
    V2User {
        user,
        devices: secrets,
        chain,
    }
}

/// A hub, its chain and every secret needed to act on it as the admin.
pub struct V2Hub {
    pub admin: V2User,
    pub members: Vec<V2User>,
    pub escrow: DeviceSecrets,
    pub input: HubChainInput,
    /// The reason every epoch after a group's first signs: the one the verifier
    /// derives for it (`rotation_reason`), asked of the crate and never chosen.
    pub rotation_reason: String,
    /// `epochs[g]` is the number of the last epoch of group `g`.
    pub last_epoch: BTreeMap<&'static str, u64>,
    pub index_key: Option<[u8; 32]>,
}

impl V2Hub {
    pub fn group_id(subject: &str) -> &'static str {
        match subject {
            SUBJECT_MEMBERS => GROUP_MEMBERS,
            SUBJECT_ADMIN => GROUP_ADMIN,
            SUBJECT_RESPONDERS => GROUP_RESPONDERS,
            other => panic!("no fixture group for {other}"),
        }
    }

    pub fn context(&self) -> HubContext {
        HubContext::verify(&self.input).expect("verify fixture hub")
    }

    pub fn head(&self) -> ChainHead {
        let l = self.input.links.last().expect("a hub has links");
        ChainHead {
            seq: l.seq,
            hash: l.entry_hash.clone(),
        }
    }

    /// The group, named the way a writer names it.
    pub fn purpose(&self, subject: &str) -> GroupRef {
        GroupRef {
            group: None,
            kind: Some("purpose".into()),
            subject: Some(subject.into()),
        }
    }

    pub fn current_epoch(&self, subject: &str) -> u64 {
        self.last_epoch[Self::group_id(subject)]
    }

    /// The epochs a client works with: the current one of each group.
    pub fn working_set(&self) -> Vec<(&'static str, u64)> {
        [SUBJECT_ADMIN, SUBJECT_RESPONDERS, SUBJECT_MEMBERS]
            .iter()
            .map(|s| (Self::group_id(s), self.current_epoch(s)))
            .collect()
    }

    /// The last `n` epochs of the `members` group, newest last.
    pub fn newest_member_epochs(&self, n: u64) -> Vec<(&'static str, u64)> {
        let last = self.current_epoch(SUBJECT_MEMBERS);
        assert!(n >= 1 && n <= last, "{n} of {last} members epochs");
        (last - n + 1..=last).map(|e| (GROUP_MEMBERS, e)).collect()
    }

    pub fn doc(&self, id: &str) -> DocRef {
        DocRef {
            hub: HUB.into(),
            type_ref: "tags".into(),
            doc: id.into(),
            schema_version: 1,
            thread: None,
        }
    }

    pub fn message_doc(&self, thread: &str, id: &str) -> DocRef {
        DocRef {
            hub: HUB.into(),
            type_ref: "message".into(),
            doc: id.into(),
            schema_version: 1,
            thread: Some(thread.into()),
        }
    }

    /// Grants of `epochs` to `admin`'s first device, signed as the crate signs
    /// them (all of checks 1–3 hold), the way the pending-grant job writes them.
    pub fn grants_for_admin(&self, epochs: &[(&'static str, u64)]) -> Vec<Grant> {
        let ctx = self.context();
        epochs
            .iter()
            .map(|(group, epoch)| self.grant(&ctx, group, *epoch, &self.admin.first().kem_pubkey()))
            .collect()
    }

    pub fn grant(&self, ctx: &HubContext, group: &str, epoch: u64, rkey: &[u8]) -> Grant {
        grants::seal_grant(
            ctx,
            &self.admin.user,
            &self.admin.first().signing_key(),
            group,
            u32::try_from(epoch).expect("epoch"),
            &epoch_secret(group, epoch),
            &GrantRecipient {
                rkind: RecipientKeyKind::Device as u8,
                rkey: hex::encode(rkey),
                owner_user: self.admin.user.clone(),
                puk_generation: 0,
            },
        )
        .expect("seal grant")
    }

    /// A keyring with this hub loaded and `epochs` adopted from grants addressed
    /// to the admin's first device: what a client holds after it unlocks.
    pub fn keyring(&self, epochs: &[(&'static str, u64)]) -> Keyring {
        let mut kr = Keyring::new();
        kr.load_hub(&self.input).expect("load fixture hub");
        let grants = self.grants_for_admin(epochs);
        let (adopted, alerts) = kr
            .adopt_grants(self.admin.first(), HUB, &grants)
            .expect("adopt grants");
        assert_eq!(adopted.len(), epochs.len(), "{alerts:?}");
        assert!(alerts.is_empty(), "{alerts:?}");
        kr
    }

    /// The number of devices that may read the `members` group.
    pub fn member_devices(&self) -> usize {
        self.admin.devices.len() + self.members.iter().map(|m| m.devices.len()).sum::<usize>()
    }
}

/// Build the fixture hub: `members` volunteers of `devices_per_member` devices
/// each, an admin of one device, and a chain of exactly `links` links.
///
/// The chain is genesis, the two role bundles, an escrow key, one `role_grant`
/// per member, one first epoch for each of the three groups, and then `members`
/// epochs until the chain is `links` long. `index_commit` adds an index-key
/// commitment (version 1) to the `members` group's first epoch.
pub fn v2_hub(members: usize, devices_per_member: usize, links: usize, index_key: bool) -> V2Hub {
    let fixed = 4 + members + 3;
    assert!(
        links >= fixed,
        "a chain of {members} members has at least {fixed} links, not {links}"
    );
    let admin = v2_user(1, 1);
    let member_users: Vec<V2User> = (0..members)
        .map(|i| v2_user(1_000 + (i * devices_per_member) as u32, devices_per_member))
        .collect();
    let escrow = device_n(9_000);
    let escrow_pk = hex::encode(escrow.kem_pubkey());
    let escrow_hash = hex::encode(Sha256::digest(hex::decode(&escrow_pk).expect("hex")));

    let mut admin_perms: Vec<String> = [
        "calls:read-history",
        "conversations:claim-sms",
        "hubs:manage-members",
        "notes:read-all",
        "settings:manage",
        "shifts:manage-overrides",
        "shifts:read-availability",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    admin_perms.sort();
    let volunteer_perms: Vec<String> = vec![
        "calls:answer".to_string(),
        "conversations:claim-sms".to_string(),
    ];
    let bundle = |name: &str, perms: &[String]| {
        json!({
            "type": "policy", "kind": "bundle", "bundle": name,
            "permissions": perms,
            "permsHash": bundle_perms_hash(perms).expect("perms hash"),
        })
    };

    let mut bodies: Vec<Value> = vec![
        json!({
            "type": "genesis",
            "founder": admin.user,
            "catalog": catalogue_version(),
            "migration": 0,
            "members": [{"user": admin.user, "bundles": ["role-hub-admin"]}],
        }),
        bundle("role-hub-admin", &admin_perms),
        bundle("role-volunteer", &volunteer_perms),
        json!({"type": "escrow_set", "format": FORMAT, "pk": escrow_pk}),
    ];
    for m in &member_users {
        bodies.push(json!({"type": "role_grant", "user": m.user, "bundle": "role-volunteer"}));
    }

    let index = |epoch: u64, group: &str| -> Option<(Value, [u8; 32])> {
        if !(index_key && group == GROUP_MEMBERS && epoch == 1) {
            return None;
        }
        let key = [0x77u8; 32];
        let commit = llamenos_core::index_key::index_commit(&key, HUB, group, 1).expect("commit");
        Some((json!({"version": 1, "commit": commit}), key))
    };
    let mut kept_index_key = None;
    let mut epoch_body = |group: &str, subject: &str, epoch: u64, reason: &str| {
        let mut body = json!({
            "type": "group_epoch", "group": group, "kind": "purpose", "subject": subject,
            "epoch": epoch, "format": FORMAT, "pk": pk_hex(&epoch_secret(group, epoch)),
            "escrow": escrow_hash, "reason": reason,
        });
        if let Some((ix, key)) = index(epoch, group) {
            body["index"] = ix;
            kept_index_key = Some(key);
        }
        body
    };
    for (group, subject) in [
        (GROUP_ADMIN, SUBJECT_ADMIN),
        (GROUP_RESPONDERS, SUBJECT_RESPONDERS),
        (GROUP_MEMBERS, SUBJECT_MEMBERS),
    ] {
        let body = epoch_body(group, subject, 1, "create");
        bodies.push(body);
    }

    let admin_head = admin.head();
    let founder = admin.first();
    let sign_all = |bodies: &[Value]| -> Vec<HubChainLink> {
        let mut out: Vec<HubChainLink> = Vec::with_capacity(bodies.len());
        for body in bodies {
            let unsigned = UnsignedHubLink {
                hub: HUB.to_string(),
                seq: out.len() as u64 + 1,
                prev_hash: out.last().map(|l| l.entry_hash.clone()),
                signer_user: admin.user.clone(),
                signer_user_head: admin_head.clone(),
                body: body.clone(),
            };
            out.push(sign_hub_link(founder, &unsigned).expect("sign hub link"));
        }
        out
    };
    let user_chains: Vec<Vec<SigchainLink>> = std::iter::once(admin.chain.clone())
        .chain(member_users.iter().map(|m| m.chain.clone()))
        .collect();
    let input_of = |links: Vec<HubChainLink>| HubChainInput {
        links,
        user_chains: user_chains.clone(),
        hub_chains: vec![],
        anchor: None,
        hub_anchors: vec![],
    };

    // The reason a later epoch signs is the cause the verifier derives, and with
    // none, `restore` (see `common::hub_chain`).
    let rotation_reason = {
        let verified = verify_hub_chain(&input_of(sign_all(&bodies))).expect("verify prefix");
        let g = verified.group(GROUP_MEMBERS).expect("members group");
        verified.rotation_reason(g).unwrap_or("restore").to_string()
    };
    let mut last = 1u64;
    while bodies.len() < links {
        last += 1;
        bodies.push(epoch_body(
            GROUP_MEMBERS,
            SUBJECT_MEMBERS,
            last,
            &rotation_reason,
        ));
    }
    let mut last_epoch = BTreeMap::new();
    last_epoch.insert(GROUP_ADMIN, 1);
    last_epoch.insert(GROUP_RESPONDERS, 1);
    last_epoch.insert(GROUP_MEMBERS, last);

    V2Hub {
        input: input_of(sign_all(&bodies)),
        admin,
        members: member_users,
        escrow,
        rotation_reason,
        last_epoch,
        index_key: kept_index_key,
    }
}
