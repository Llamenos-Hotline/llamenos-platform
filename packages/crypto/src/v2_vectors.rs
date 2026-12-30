//! The format-2 vectors (wire spec §6.2, D15): `sealed-document.json`,
//! `group-grant.json`, `index-key.json` and `thread-key.json`, generated here
//! from a seeded ChaCha20 RNG and never edited by hand (`vectors.rs` has the
//! regeneration command; `vectors_are_generated_by_this_crate` covers these).
//!
//! **Reading them.** Each file is a replay script for the production op
//! surfaces, so every platform runs the same bytes through the same code:
//!
//! - `device` is the reader device's seeds and `user` its user;
//! - `steps` run in order through the CLIENT surface (`group_keys::call`, as
//!   exposed over UniFFI and Tauri IPC) on one keyring holding that device;
//! - `serverSteps` run through the SERVER surface (`group_keys::server_call`,
//!   the `bun:ffi` export);
//! - a step with `expect` must return exactly that JSON; a step with
//!   `expectCode` must fail with that closed rejection code
//!   (`CryptoError::code`), never merely fail.

use rand_chacha::ChaCha20Rng;
use serde_json::{json, Value};
use sha2::Digest;

use crate::device_keys::DeviceSecrets;
use crate::grants::{self, Grant, GrantRecipient};
use crate::group_keys::{call, server_call, GroupRef, Keyring};
use crate::hub_chain::tests::{bundle_body, genesis_body, Builder, ADMIN_PERMS};
use crate::hub_chain::{ChainHead, HubChainInput};
use crate::hub_context::HubContext;
use crate::sealed::{self, DocRef, Tier};
use crate::sigchain::{create_sigchain_link, sign_device_pop, SigchainLink, DEVICE_KEM_FORMAT};
use crate::thread_key;
use crate::vectors::{bytes32, rng};

pub(crate) const SEALED_DOCUMENT_PATH: &str = "tests/fixtures/v2/sealed-document.json";
pub(crate) const GROUP_GRANT_PATH: &str = "tests/fixtures/v2/group-grant.json";
pub(crate) const INDEX_KEY_PATH: &str = "tests/fixtures/v2/index-key.json";
pub(crate) const THREAD_KEY_PATH: &str = "tests/fixtures/v2/thread-key.json";

const HUB: &str = "7d3e9a10-4b2c-4f5e-8a1d-2c3b4a5d6e7f";
/// The keyring fixtures every client replays step by step (wire spec §6.1): desktop
/// through `v2_call`, iOS and Android through `mobileV2` as the fixture's device
/// (`fixture-reader-devices.json`), the server's steps through the server cdylib.
pub(crate) const KEYRING_FIXTURES: [&str; 4] =
    ["sealed-document", "group-grant", "index-key", "thread-key"];

const GENERATOR: &str = "packages/crypto/src/v2_vectors.rs (seeded ChaCha20; never edit by hand)";

fn dev(r: &mut ChaCha20Rng) -> DeviceSecrets {
    DeviceSecrets {
        signing_seed: bytes32(r),
        encryption_seed: bytes32(r),
        kem_seed: bytes32(r),
    }
}

fn pk(d: &DeviceSecrets) -> String {
    hex::encode(d.signing_pubkey().to_bytes())
}

fn device_json(d: &DeviceSecrets) -> Value {
    json!({
        "signingSeed": hex::encode(d.signing_seed),
        "encryptionSeed": hex::encode(d.encryption_seed),
        "kemSeed": hex::encode(d.kem_seed),
    })
}

/// The device a fixture names, for replay.
pub(crate) fn device_from(v: &Value) -> DeviceSecrets {
    let s = |k: &str| -> [u8; 32] {
        hex::decode(v[k].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap()
    };
    DeviceSecrets {
        signing_seed: s("signingSeed"),
        encryption_seed: s("encryptionSeed"),
        kem_seed: s("kemSeed"),
    }
}

fn user_chain(
    d: &DeviceSecrets,
    name: &str,
    extra: &[(&DeviceSecrets, &str)],
) -> Vec<SigchainLink> {
    let payload = crate::sigchain::user_init_payload(d, name).unwrap();
    let mut chain = vec![create_sigchain_link(
        d,
        &format!("{name}-1"),
        name,
        1,
        None,
        "2026-12-01T00:00:00Z",
        &payload,
    )
    .unwrap()];
    for (i, (new, id)) in extra.iter().enumerate() {
        let user = pk(d);
        let kem = hex::encode(new.kem_pubkey());
        let p = json!({
            "type": "device_add",
            "deviceId": id,
            "devicePubkey": pk(new),
            "deviceEncryptionPubkey": hex::encode(new.encryption_pubkey().to_bytes()),
            "encryptionPubkey": kem,
            "format": DEVICE_KEM_FORMAT,
            "pop": sign_device_pop(new, &user, &kem, DEVICE_KEM_FORMAT).unwrap(),
        });
        let prev = chain.last().unwrap().entry_hash.clone();
        let seq = i as u64 + 2;
        chain.push(
            create_sigchain_link(
                d,
                &format!("{name}-{seq}"),
                name,
                seq,
                Some(prev),
                "2026-12-01T00:00:01Z",
                &p.to_string(),
            )
            .unwrap(),
        );
    }
    chain
}

fn head_of(chain: &[SigchainLink]) -> ChainHead {
    let l = chain.last().unwrap();
    ChainHead {
        seq: l.seq,
        hash: l.entry_hash.clone(),
    }
}

fn purpose(s: &str) -> GroupRef {
    GroupRef {
        group: None,
        kind: Some("purpose".into()),
        subject: Some(s.into()),
    }
}

/// A hub with an admin (two devices), a volunteer, `admin` and `members`
/// groups at epoch 1, an escrow key, and every grant made.
struct Fixture {
    admin: DeviceSecrets,
    reader: DeviceSecrets,
    vol: DeviceSecrets,
    escrow_sk: [u8; 32],
    users: Vec<Vec<SigchainLink>>,
    b: Builder,
    kr: Keyring,
    grants: Vec<Grant>,
}

impl Fixture {
    fn input(&self) -> HubChainInput {
        HubChainInput {
            links: self.b.links.clone(),
            user_chains: self.users.clone(),
            hub_chains: vec![],
            anchor: None,
            hub_anchors: vec![],
        }
    }

    fn ctx(&self) -> HubContext {
        HubContext::verify(&self.input()).unwrap()
    }

    fn new(r: &mut ChaCha20Rng) -> Self {
        let admin = dev(r);
        let reader = dev(r);
        let vol = dev(r);
        let escrow_sk = bytes32(r);
        let ca = user_chain(&admin, "admin", &[(&reader, "admin-2")]);
        let cv = user_chain(&vol, "vol", &[]);
        let (a, v) = (pk(&admin), pk(&vol));
        let mut b = Builder::new(HUB);
        // These chains are pinned to catalogue version 3, the first with a
        // `members` group, so growing the catalogue moves no vector.
        let mut perms: Vec<&str> = [ADMIN_PERMS, &["conversations:claim-sms"]].concat();
        perms.sort_unstable();
        let mut genesis = genesis_body(&a);
        genesis["catalog"] = json!(3);
        b.push(&admin, head_of(&ca), genesis)
            .push(&admin, head_of(&ca), bundle_body("role-hub-admin", &perms))
            .push(&admin, head_of(&ca), bundle_body("role-volunteer", &["calls:answer", "conversations:claim-sms"]))
            .push(&admin, head_of(&ca), json!({"type": "role_grant", "user": v, "bundle": "role-volunteer"}))
            .push(
                &admin,
                head_of(&ca),
                json!({"type": "escrow_set", "format": 2, "pk": crate::kem::pk_hex_from_sk(2, &escrow_sk).unwrap()}),
            );
        let mut f = Fixture {
            admin,
            reader,
            vol,
            escrow_sk,
            users: vec![ca, cv],
            b,
            kr: Keyring::new(),
            grants: vec![],
        };
        f.kr.load_hub(&f.input()).unwrap();
        for s in ["admin", "members", "perm:conversations:claim-sms"] {
            let link =
                f.kr.rotate_group_with_rng(
                    &f.admin,
                    &a,
                    &head_of(&f.users[0]),
                    HUB,
                    &purpose(s),
                    "create",
                    None,
                    r,
                )
                .unwrap()
                .link;
            f.b.links.push(link);
            f.kr.load_hub(&f.input()).unwrap();
        }
        let (g, unreachable) =
            f.kr.pending_grants_with_rng(&f.admin, &a, HUB, &[], r)
                .unwrap();
        assert!(unreachable.is_empty());
        f.grants = g;
        f
    }

    fn group_id(&self, subject: &str) -> String {
        self.ctx()
            .group_for("purpose", subject)
            .unwrap()
            .group
            .clone()
    }

    /// The reader device's script header: load the chain, adopt its grants.
    fn reader_prelude(&self) -> Vec<Value> {
        let mut kr = Keyring::new();
        let load = json!({"chain": "$chain"});
        let head = call(
            &mut kr,
            &self.reader,
            &pk(&self.admin),
            "loadHub",
            json!({"chain": self.input()}),
        )
        .unwrap();
        let adopt = json!({"hub": HUB, "grants": self.grants});
        let adopted = call(
            &mut kr,
            &self.reader,
            &pk(&self.admin),
            "adoptGrants",
            adopt.clone(),
        )
        .unwrap();
        vec![
            json!({"op": "loadHub", "request": load, "expect": head}),
            json!({"op": "adoptGrants", "request": adopt, "expect": adopted}),
        ]
    }

    fn header(&self) -> Value {
        json!({
            "description": "",
            "generator": GENERATOR,
            "hub": HUB,
            "user": pk(&self.admin),
            "device": device_json(&self.reader),
            "chain": self.input(),
        })
    }
}

fn doc(id: &str, ty: &str) -> DocRef {
    DocRef {
        hub: HUB.into(),
        type_ref: ty.into(),
        doc: id.into(),
        schema_version: 1,
        thread: None,
    }
}

fn open_step(format: u32, d: &DocRef, tier: Tier, blob: &str, headers: &[sealed::Header]) -> Value {
    json!({"format": format, "doc": d, "tier": tier, "blob": blob, "headers": headers})
}

fn ok(op: &str, request: Value, expect: Value) -> Value {
    json!({"name": "", "op": op, "request": request, "expect": expect})
}

fn bad(name: &str, op: &str, request: Value, code: &str) -> Value {
    json!({"name": name, "op": op, "request": request, "expectCode": code})
}

fn named(mut step: Value, name: &str) -> Value {
    step["name"] = Value::String(name.into());
    step
}

/// `sealed-document.json` (§2.2–§2.7).
pub(crate) fn generate_sealed_document() -> Value {
    let mut r = rng("llamenos v2 vectors: sealed-document");
    let f = Fixture::new(&mut r);
    let mut steps = f.reader_prelude();
    let head = f.ctx().head().clone();
    let chain1 = f.input();

    // A two-tier document sealed to `admin` and `members`, at each padding
    // bucket edge, and one tier of every kind.
    let d = doc("case-1", "case");
    let groups = [purpose("admin"), purpose("members")];
    let plaintexts: [(&str, Tier, Vec<u8>); 4] = [
        (
            "summary, smallest bucket",
            Tier::Summary,
            b"status: open".to_vec(),
        ),
        (
            "fields, at the 512-byte edge (508 B of plaintext)",
            Tier::Fields,
            vec![b'f'; 508],
        ),
        (
            "pii, one byte past the edge: the 1024-byte bucket",
            Tier::Pii,
            vec![b'p'; 509],
        ),
        (
            "hub vocabulary",
            Tier::Hub,
            br#"{"tags":["urgent"]}"#.to_vec(),
        ),
    ];
    let mut sealed_tiers = Vec::new();
    for (name, tier, pt) in &plaintexts {
        let t =
            f.kr.seal_tier_with_rng(&d, *tier, pt, &groups, &[], &mut r)
                .unwrap();
        steps.push(named(
            ok(
                "openTier",
                open_step(2, &d, *tier, &t.blob, &t.headers),
                json!({"plaintextHex": hex::encode(pt)}),
            ),
            name,
        ));
        // Opened through the second header too (the reader holds both groups).
        steps.push(named(
            ok(
                "openTier",
                open_step(2, &d, *tier, &t.blob, &t.headers[1..]),
                json!({"plaintextHex": hex::encode(pt)}),
            ),
            &format!("{name}, through the members header"),
        ));
        sealed_tiers.push((*tier, pt.clone(), t));
    }
    let (tier, pt, t) = sealed_tiers[0].clone();
    let h0 = t.headers[0].clone();

    // Each bound field swapped in turn.
    let swap_doc = |f: &dyn Fn(&mut DocRef)| {
        let mut x = d.clone();
        f(&mut x);
        x
    };
    for (name, dd) in [
        ("type swapped", swap_doc(&|x| x.type_ref = "contact".into())),
        (
            "doc swapped (a tier moved to another document)",
            swap_doc(&|x| x.doc = "case-2".into()),
        ),
        (
            "schema version swapped",
            swap_doc(&|x| x.schema_version = 2),
        ),
    ] {
        steps.push(bad(
            name,
            "openTier",
            open_step(2, &dd, tier, &t.blob, std::slice::from_ref(&h0)),
            "decryption_failed",
        ));
    }
    let mut hx = h0.clone();
    hx.tier = Tier::Fields as u8;
    steps.push(bad(
        "tier swapped",
        "openTier",
        open_step(2, &d, Tier::Fields, &t.blob, std::slice::from_ref(&hx)),
        "decryption_failed",
    ));
    let mut hx = h0.clone();
    hx.head.seq -= 1;
    hx.head.hash = f.ctx().link_hash(hx.head.seq).unwrap();
    steps.push(bad(
        "head swapped",
        "openTier",
        open_step(2, &d, tier, &t.blob, std::slice::from_ref(&hx)),
        "decryption_failed",
    ));
    let mut hx = h0.clone();
    hx.head.hash = "00".repeat(32);
    steps.push(bad(
        "head names a link not on the reader's chain",
        "openTier",
        open_step(2, &d, tier, &t.blob, std::slice::from_ref(&hx)),
        "chain_fork",
    ));
    let relabel_1 = format!("0001{}", &t.blob[4..]);
    steps.push(bad(
        "blob prefix differs from the column",
        "openTier",
        open_step(2, &d, tier, &relabel_1, std::slice::from_ref(&h0)),
        "format_mismatch",
    ));
    steps.push(bad(
        "format relabelled 2 -> 1",
        "openTier",
        open_step(1, &d, tier, &relabel_1, std::slice::from_ref(&h0)),
        "unknown_format",
    ));
    let relabel_3 = format!("0003{}", &t.blob[4..]);
    steps.push(bad(
        "format 3",
        "openTier",
        open_step(3, &d, tier, &relabel_3, std::slice::from_ref(&h0)),
        "unknown_format",
    ));
    let mut hx = h0.clone();
    hx.enc = hx.enc[..64].to_string();
    steps.push(bad(
        "an enc of the X25519 length",
        "openTier",
        open_step(2, &d, tier, &t.blob, std::slice::from_ref(&hx)),
        "invalid_format",
    ));
    let mut hx = h0.clone();
    hx.ct = hx.ct.to_uppercase();
    steps.push(bad(
        "uppercase hex",
        "openTier",
        open_step(2, &d, tier, &t.blob, std::slice::from_ref(&hx)),
        "invalid_format",
    ));
    // §1.3, §2.6 (#3370 item 1): a blob is `2 + 12 + 2^k + 16` bytes with
    // k >= 9, refused as `padding_bucket` before any key is tried.
    assert_eq!(t.blob.len(), 2 * 542);
    steps.push(named(
        ok(
            "openTier",
            open_step(2, &d, tier, &t.blob, std::slice::from_ref(&h0)),
            json!({"plaintextHex": hex::encode(&pt)}),
        ),
        "a 542-byte blob: the 512-byte bucket exactly",
    ));
    steps.push(bad(
        "a 541-byte blob: one byte short of the 512-byte bucket",
        "openTier",
        open_step(2, &d, tier, &t.blob[..2 * 541], std::slice::from_ref(&h0)),
        "padding_bucket",
    ));
    // §2.1 (#3370 item 2): the header kind is `hk`. A header naming it `rk`,
    // the grant-style name it had before, is not a header.
    let mut legacy = serde_json::to_value(&h0).unwrap();
    let kind = legacy.as_object_mut().unwrap().remove("hk").unwrap();
    legacy["rk"] = kind;
    steps.push(bad(
        "a header carrying rk instead of hk",
        "openTier",
        json!({"format": 2, "doc": d, "tier": tier, "blob": t.blob, "headers": [legacy]}),
        "invalid_format",
    ));
    steps.push(bad(
        "a 543-byte blob: one byte past the 512-byte bucket",
        "openTier",
        open_step(
            2,
            &d,
            tier,
            &format!("{}00", t.blob),
            std::slice::from_ref(&h0),
        ),
        "padding_bucket",
    ));
    // A file tier's plaintext is the file's content key (#3245, F1 of the
    // #4110 crypto review): no host route opens one, even on a device that
    // holds every reader secret, and no host chooses one. Its own seeded
    // stream, so no step after this one moves.
    let mut r_file = rng("llamenos v2 vectors: sealed-document file tier");
    let fdoc = crate::file::file_doc(HUB, "5b0e6c1a9d2f4e7a8b3c1d0e9f8a7b6c");
    let file_tier =
        f.kr.seal_tier_with_rng(&fdoc, Tier::File, &[7u8; 32], &groups, &[], &mut r_file)
            .unwrap();
    let file_groups = json!([
        {"kind": "purpose", "subject": "admin"},
        {"kind": "purpose", "subject": "members"}
    ]);
    steps.push(bad(
        "a file tier's key is not returned to the host",
        "openTier",
        open_step(2, &fdoc, Tier::File, &file_tier.blob, &file_tier.headers),
        "file_key_not_host_readable",
    ));
    steps.push(bad(
        "a host does not choose a file tier's key",
        "sealTier",
        json!({"doc": fdoc, "tier": "file", "plaintextHex": "07".repeat(32), "groups": file_groups}),
        "file_key_not_host_sealable",
    ));

    // Re-wrap: the admin moves the summary header to the next `admin` epoch
    // (the A4 job), keeping the DEK and the blob.
    let mut f2 = f;
    let a = pk(&f2.admin);
    let admin_group = f2.group_id("admin");
    let link = f2
        .kr
        .rotate_group_with_rng(
            &f2.admin,
            &a,
            &head_of(&f2.users[0]),
            HUB,
            &GroupRef {
                group: Some(admin_group.clone()),
                kind: None,
                subject: None,
            },
            "restore",
            None,
            &mut r,
        )
        .unwrap()
        .link;
    f2.b.links.push(link);
    f2.kr.load_hub(&f2.input()).unwrap();
    let existing: Vec<_> = f2
        .grants
        .iter()
        .map(|g| crate::group_keys::GrantIndex {
            group: g.group.clone(),
            epoch: g.epoch,
            rkey_id: g.rkey_id.clone(),
        })
        .collect();
    let (more, _) = f2
        .kr
        .pending_grants_with_rng(&f2.admin, &a, HUB, &existing, &mut r)
        .unwrap();
    let ctx = f2.ctx();
    let secret = f2_secret(&f2, &admin_group, 1);
    let rewrapped = sealed::rewrap_header_with_rng(
        2,
        &d,
        tier,
        &h0,
        &sealed::ReaderSecret {
            format: 2,
            sk: &secret,
        },
        &ctx.current_recipient(&admin_group).unwrap(),
        ctx.head(),
        &mut r,
    )
    .unwrap();
    let load2 = json!({"chain": "$chain2"});
    steps.push(named(
        ok("loadHub", load2, json!({"head": ctx.head()})),
        "the chain after the admin rotation",
    ));
    let mut kr_probe = Keyring::new();
    kr_probe.load_hub(&f2.input()).unwrap();
    let all: Vec<Grant> = f2.grants.iter().chain(more.iter()).cloned().collect();
    let adopted2 = call(
        &mut kr_probe,
        &f2.reader,
        &a,
        "adoptGrants",
        json!({"hub": HUB, "grants": all}),
    )
    .unwrap();
    steps.push(named(
        ok(
            "adoptGrants",
            json!({"hub": HUB, "grants": more}),
            json!({"adopted": [{"group": admin_group, "epoch": 2}], "alerts": []}),
        ),
        "adopt epoch 2",
    ));
    let _ = adopted2;
    steps.push(named(
        ok(
            "openTier",
            open_step(2, &d, tier, &t.blob, std::slice::from_ref(&rewrapped)),
            json!({"plaintextHex": hex::encode(&pt)}),
        ),
        "a header re-wrapped to epoch 2 opens the same blob (the DEK is kept)",
    ));

    steps.push(bad(
        "a header re-wrapped to another group, which would be a new reader",
        "rewrap",
        json!({"format": 2, "doc": d, "tier": tier, "header": rewrapped, "to": {"kind": "purpose", "subject": "members"}}),
        "rewrap_new_reader",
    ));
    // #3716 ruling 2 (#4035): without `via`, a re-wrap opens the tier only
    // through the header it replaces. A server-served header naming a group
    // (here `members`, at an epoch nobody holds) on a thread tier whose admin
    // header this device holds is refused. With `via`, through the admin
    // header, it is refused too: a message sealed straight to groups has no
    // signed reader set, so only `admin` is a target another header reaches.
    let message = json!({"hub": HUB, "typeRef": "message", "doc": "m-1", "schemaVersion": 1, "thread": "conv-1"});
    let mut fabricated = rewrapped.clone();
    fabricated.rid = f2.group_id("members");
    fabricated.epoch = 99;
    steps.push(bad(
        "a re-wrap of a header this device cannot open, on a thread tier whose admin header it holds",
        "rewrap",
        json!({"format": 2, "doc": message, "tier": "message", "header": fabricated, "to": {"kind": "purpose", "subject": "members"}}),
        "no_held_epoch",
    ));
    steps.push(bad(
        "a re-wrap through another header (`via`) to a group no signed reader set proves",
        "rewrap",
        json!({"format": 2, "doc": message, "tier": "message", "header": fabricated, "via": rewrapped, "to": {"kind": "purpose", "subject": "members"}}),
        "reader_not_declared",
    ));
    // #3716 ruling 3, deferred (#4034 review round 4, F1): moving a message to
    // a later thread generation would wrap its key to readers the server
    // names (the thread's channel and assignee). The op takes no `toThread`
    // until the reader set is signed (#4035).
    steps.push(bad(
        "a re-wrap moving a message to a later thread generation (`toThread`), which the op no longer takes",
        "rewrap",
        json!({"format": 2, "doc": message, "tier": "message", "header": rewrapped, "to": {"kind": "purpose", "subject": "admin"}, "toThread": {"thread": "conv-1", "gen": 3}}),
        "invalid_format",
    ));

    // A header sealed to a key of another format is refused at seal time.
    let mut wrong = ctx.current_recipient(&admin_group).unwrap();
    wrong.format = 1;
    let err = sealed::seal_tier(2, &d, Tier::Summary, b"x", &[wrong], &head).unwrap_err();
    assert_eq!(err.code(), "format_mismatch");

    // A memberless epoch (#2961 ruling on empty groups): the admin creates a
    // responders group for a channel nobody may claim, so the chain places
    // nobody in it at its link. Nothing is sealed to it — not a header of a
    // tier, not a re-wrap — on any surface.
    let chain2 = f2.input();
    let link = f2
        .kr
        .rotate_group_with_rng(
            &f2.admin,
            &a,
            &head_of(&f2.users[0]),
            HUB,
            &purpose("perm:conversations:claim-whatsapp"),
            "create",
            None,
            &mut r,
        )
        .unwrap()
        .link;
    f2.b.links.push(link);
    f2.kr.load_hub(&f2.input()).unwrap();
    let empty = f2.group_id("perm:conversations:claim-whatsapp");
    let ctx3 = f2.ctx();
    assert!(ctx3.verified.memberless(ctx3.group(&empty).unwrap()));
    steps.push(named(
        ok(
            "loadHub",
            json!({"chain": "$chain3"}),
            json!({"head": ctx3.head()}),
        ),
        "the chain after a group is created with no members",
    ));
    steps.push(named(
        ok(
            "rotationPending",
            json!({"hub": HUB}),
            json!({"pending": []}),
        ),
        "a memberless epoch nobody has joined is not rotation pending",
    ));
    let to_empty = json!({"group": empty});
    steps.push(bad(
        "a tier whose only reader is a memberless epoch",
        "sealTier",
        json!({"doc": d, "tier": "summary", "plaintextHex": "00", "groups": [to_empty]}),
        "epoch_memberless",
    ));
    steps.push(bad(
        "a header re-wrapped to a memberless epoch",
        "rewrap",
        json!({"format": 2, "doc": d, "tier": tier, "header": rewrapped, "to": to_empty}),
        "epoch_memberless",
    ));
    let mut server = vec![bad(
        "a server seal whose only reader is a memberless epoch",
        "sealFor",
        json!({"chain": "$chain3", "doc": d, "tier": "summary", "plaintextHex": "00", "groups": [to_empty]}),
        "epoch_memberless",
    )];
    server.push(bad(
        "the server does not choose a file tier's key",
        "sealFor",
        json!({"chain": "$chain", "doc": fdoc, "tier": "file", "plaintextHex": "07".repeat(32), "groups": file_groups}),
        "file_key_not_host_sealable",
    ));

    // #3729 rules 2 and 3: a restore lost the `members` epoch's grants (its
    // link came back through a replay without them). Judged against the
    // server's grant index, that epoch is unheld: its group is rotation
    // pending with reason `restore` (nothing on the chain makes it due), and
    // nothing is sealed to it — not by a client, not by the server.
    let members = f2.group_id("members");
    let user = pk(&f2.admin);
    // Every grant the admin's keyring would make: the index of a hub where
    // every epoch is held, less the lost one's. Only ids, so no randomness
    // reaches the fixture.
    let (everything, _) = f2.kr.pending_grants(&f2.admin, &user, HUB, &[]).unwrap();
    let restored: Vec<Value> = everything
        .iter()
        .filter(|g| g.group != members)
        .map(|g| json!({"group": g.group, "epoch": g.epoch, "rkeyId": g.rkey_id}))
        .collect();
    let mut replica = Keyring::new();
    call(
        &mut replica,
        &f2.reader,
        &user,
        "loadHub",
        json!({"chain": f2.input()}),
    )
    .unwrap();
    let unheld_req = json!({"hub": HUB, "existing": restored});
    let pending = call(
        &mut replica,
        &f2.reader,
        &user,
        "rotationPending",
        unheld_req.clone(),
    )
    .unwrap();
    assert_eq!(
        pending["pending"].as_array().map(Vec::len),
        Some(1),
        "{pending}"
    );
    assert_eq!(pending["pending"][0]["group"], json!(members));
    assert_eq!(pending["pending"][0]["reason"], json!("restore"));
    steps.push(named(
        ok("rotationPending", unheld_req, pending),
        "an epoch the grant index leaves unheld is rotation pending with reason restore",
    ));
    steps.push(bad(
        "a tier whose reader is an unheld epoch",
        "sealTier",
        json!({"doc": d, "tier": "summary", "plaintextHex": "00", "groups": [{"kind": "purpose", "subject": "members"}]}),
        "epoch_unheld",
    ));
    steps.push(bad(
        "a header re-wrapped to an unheld epoch",
        "rewrap",
        json!({"format": 2, "doc": d, "tier": tier, "header": rewrapped, "to": {"group": members}}),
        "epoch_unheld",
    ));
    server.push(bad(
        "a server seal to an epoch the grant index leaves unheld",
        "sealFor",
        json!({"chain": "$chain3", "doc": d, "tier": "summary", "plaintextHex": "00", "groups": [{"kind": "purpose", "subject": "members"}], "existing": restored}),
        "epoch_unheld",
    ));

    // #3725: admins read every tier, so while the `admin` group's current
    // epoch is memberless nothing is sealed in the hub, whichever groups a
    // seal names. A second hub whose admin bundle holds role management only:
    // its founder may create the `admin` group without being in it.
    let hub4 = "admin-memberless-hub";
    let (fa, fv) = (pk(&f2.admin), pk(&f2.vol));
    let mut b4 = Builder::new(hub4);
    let mut genesis4 = genesis_body(&fa);
    genesis4["catalog"] = json!(3);
    b4.push(&f2.admin, head_of(&f2.users[0]), genesis4)
        .push(
            &f2.admin,
            head_of(&f2.users[0]),
            bundle_body("role-hub-admin", &["hubs:manage-members"]),
        )
        .push(
            &f2.admin,
            head_of(&f2.users[0]),
            bundle_body("role-volunteer", &["calls:answer"]),
        )
        .push(
            &f2.admin,
            head_of(&f2.users[0]),
            json!({"type": "role_grant", "user": fv, "bundle": "role-volunteer"}),
        );
    let mut kr4 = Keyring::new();
    for subject in ["members", "admin"] {
        let input = HubChainInput {
            links: b4.links.clone(),
            user_chains: f2.users.clone(),
            hub_chains: vec![],
            anchor: None,
            hub_anchors: vec![],
        };
        kr4.load_hub(&input).unwrap();
        let link = kr4
            .rotate_group_with_rng(
                &f2.admin,
                &fa,
                &head_of(&f2.users[0]),
                hub4,
                &purpose(subject),
                "create",
                None,
                &mut r,
            )
            .unwrap()
            .link;
        b4.links.push(link);
    }
    let chain4 = HubChainInput {
        links: b4.links.clone(),
        user_chains: f2.users.clone(),
        hub_chains: vec![],
        anchor: None,
        hub_anchors: vec![],
    };
    let ctx4 = HubContext::verify(&chain4).unwrap();
    let admin4 = ctx4.group_for("purpose", "admin").unwrap();
    assert!(ctx4.verified.memberless(admin4));
    let members4 = ctx4.group_for("purpose", "members").unwrap();
    assert!(!ctx4.verified.memberless(members4));
    let d4 = DocRef {
        hub: hub4.into(),
        ..d.clone()
    };
    steps.push(named(
        ok(
            "loadHub",
            json!({"chain": "$chain4"}),
            json!({"head": ctx4.head()}),
        ),
        "a second hub whose admin group was made with no members",
    ));
    steps.push(bad(
        "a tier sealed to members while the admin group's epoch is memberless",
        "sealTier",
        json!({"doc": d4, "tier": "summary", "plaintextHex": "00", "groups": [{"kind": "purpose", "subject": "members"}]}),
        "epoch_memberless",
    ));
    server.push(bad(
        "a server seal to members while the admin group's epoch is memberless",
        "sealFor",
        json!({"chain": "$chain4", "doc": d4, "tier": "summary", "plaintextHex": "00", "groups": [{"kind": "purpose", "subject": "members"}]}),
        "epoch_memberless",
    ));

    let mut out = f2.header();
    out["chain"] = serde_json::to_value(chain1).unwrap();
    out["chain2"] = serde_json::to_value(chain2).unwrap();
    out["chain3"] = serde_json::to_value(f2.input()).unwrap();
    out["chain4"] = serde_json::to_value(chain4).unwrap();
    out["description"] = json!("Format-2 sealed documents (wire spec §2.2-§2.7): tiers padded to their buckets under a fresh DEK, headers to two groups, every AAD field bound, format_mismatch / unknown_format / invalid_format refusals, a header re-wrap that keeps the DEK and names no new reader (rewrap_new_reader), no header to a memberless epoch (epoch_memberless), no seal at all while the admin group's current epoch is memberless ($chain4, a second hub), an epoch the grant index (`existing`) leaves unheld listed rotation pending with reason restore and sealed to by nothing (epoch_unheld, #3729), a blob whose length is not 2 + 12 + 2^k + 16 with k >= 9 refused as padding_bucket, and a file tier (its plaintext is the file's content key) neither opened by a host's openTier (file_key_not_host_readable) nor sealed by a host's sealTier or the server's sealFor (file_key_not_host_sealable). Replay `steps` through the client v2 op surface with `device`, and `serverSteps` through the server surface (a `sealFor` step's `plaintextHex` is passed as server_seal_for's separate plaintext bytes, never inside the JSON); a request field \"$chain\" / \"$chain2\" / \"$chain3\" / \"$chain4\" names the fixture's top-level chain of that name. The hub binding is covered where a second hub is loaded: a client asked for a document of a hub it has not loaded answers hub_not_loaded.");
    out["steps"] = Value::Array(steps);
    out["serverSteps"] = Value::Array(server);
    out
}

/// The epoch secret the generating admin's keyring holds (generation only).
fn f2_secret(f: &Fixture, group: &str, epoch: u32) -> [u8; 32] {
    let (grants, _) = (f.grants.clone(), ());
    let g = grants
        .iter()
        .find(|g| {
            g.group == group && g.epoch == epoch && g.rkind == 1 && g.owner_user == pk(&f.admin)
        })
        .unwrap();
    let ctx = f.ctx();
    // The admin's first device opens its own grant.
    let mine = grants
        .iter()
        .find(|x| {
            x.group == g.group
                && x.epoch == g.epoch
                && x.rkey_id == grants::rkey_id(2, &hex::encode(f.admin.kem_pubkey())).unwrap()
        })
        .unwrap();
    *grants::open_grant(&ctx, mine, &f.admin.kem_seed).unwrap()
}

/// `group-grant.json` (§2.8).
pub(crate) fn generate_group_grant() -> Value {
    let mut r = rng("llamenos v2 vectors: group-grant");
    let f = Fixture::new(&mut r);
    let mut steps = f.reader_prelude();
    let ctx = f.ctx();
    let a = pk(&f.admin);
    let v = pk(&f.vol);
    let admin_group = f.group_id("admin");
    let members = f.group_id("members");
    let mine = grants::rkey_id(2, &hex::encode(f.reader.kem_pubkey())).unwrap();
    let reader_grant = f
        .grants
        .iter()
        .find(|g| g.group == admin_group && g.rkey_id == mine)
        .unwrap()
        .clone();
    let escrow_grant = f
        .grants
        .iter()
        .find(|g| g.group == admin_group && g.rkind == 3)
        .unwrap()
        .clone();

    let mut server = Vec::new();
    for g in &f.grants {
        server.push(named(
            ok(
                "verifyGrant",
                json!({"chain": "$chain", "grant": g}),
                json!({"ok": true}),
            ),
            &format!(
                "rkind {} grant of group {} epoch {}",
                g.rkind, g.group, g.epoch
            ),
        ));
    }
    let secret = f2_secret(&f, &admin_group, 1);
    // check 4: a substituted secret, validly signed.
    let forged = grants::tests_support::forge(&ctx, &reader_grant, &f.reader, &[0x42; 32], &mut r);
    let mut forged = forged;
    forged.granter_user = a.clone();
    // Re-sign as the admin's first device (a granter who may manage the group).
    let forged = resign(&ctx, &forged, &f.admin, &f.reader);
    server.push(named(
        ok(
            "verifyGrant",
            json!({"chain": "$chain", "grant": forged}),
            json!({"ok": true}),
        ),
        "a server-substituted secret passes checks 1-3 (it is properly signed)",
    ));
    steps.push(named(
        ok("adoptGrants", json!({"hub": HUB, "grants": [forged]}), json!({"adopted": [], "alerts": [{"hub": HUB, "group": admin_group, "epoch": 1, "code": "decryption_failed", "detail": ""}]})),
        "a server-substituted epoch secret is refused by check 4",
    ));
    let _ = secret;

    // Check 1: a recipient device not in its owner's chain.
    let mut x = reader_grant.clone();
    x.owner_user = v.clone();
    server.push(bad(
        "the recipient key is not an active device of its owner",
        "verifyGrant",
        json!({"chain": "$chain", "grant": x}),
        "grant_rkey_inactive",
    ));
    // Check 1, rkind 2: no format-2 PUK key is anchored yet.
    let mut x = reader_grant.clone();
    x.rkind = 2;
    server.push(bad(
        "a PUK grant to a purpose group",
        "verifyGrant",
        json!({"chain": "$chain", "grant": x}),
        "grant_rkind_kind",
    ));
    // Check 2: a forged grant of `admin` to the volunteer.
    let vol_rkey = grants::rkey_id(2, &hex::encode(f.vol.kem_pubkey())).unwrap();
    let vol_members = f
        .grants
        .iter()
        .find(|g| g.group == members && g.rkey_id == vol_rkey)
        .unwrap()
        .clone();
    let mut x = vol_members.clone();
    x.group = admin_group.clone();
    server.push(bad(
        "the owner is not in the group",
        "verifyGrant",
        json!({"chain": "$chain", "grant": x}),
        "grant_not_member",
    ));
    // Check 3: the volunteer signs a grant of `members`.
    let vol_signed = resign(&ctx, &vol_members, &f.vol, &f.vol);
    let mut vol_signed = vol_signed;
    vol_signed.granter_user = v.clone();
    let vol_signed = resign(&ctx, &vol_signed, &f.vol, &f.vol);
    server.push(bad(
        "the granter may not manage the group",
        "verifyGrant",
        json!({"chain": "$chain", "grant": vol_signed}),
        "grant_unauthorised_granter",
    ));
    let mut x = reader_grant.clone();
    x.sig = "00".repeat(64);
    server.push(bad(
        "a wrong signature",
        "verifyGrant",
        json!({"chain": "$chain", "grant": x}),
        "grant_bad_signature",
    ));
    let mut x = reader_grant.clone();
    x.format = 3;
    server.push(bad(
        "a grant format other than the epoch's",
        "verifyGrant",
        json!({"chain": "$chain", "grant": x}),
        "format_mismatch",
    ));
    let mut x = reader_grant.clone();
    x.epoch = 9;
    server.push(bad(
        "an epoch the chain does not have",
        "verifyGrant",
        json!({"chain": "$chain", "grant": x}),
        "unknown_epoch",
    ));
    // Check 3: the granter, who may manage the group at every head, names one
    // from before the epoch was made. Refused on the server and by a reader.
    let mut x = reader_grant.clone();
    x.granter_head = ChainHead {
        seq: 1,
        hash: ctx.link_hash(1).unwrap(),
    };
    let early = resign(&ctx, &x, &f.admin, &f.reader);
    server.push(bad(
        "the granter names a head before the epoch's own link",
        "verifyGrant",
        json!({"chain": "$chain", "grant": early}),
        "grant_unauthorised_granter",
    ));
    steps.push(named(
        ok("adoptGrants", json!({"hub": HUB, "grants": [early]}), json!({"adopted": [], "alerts": [{"hub": HUB, "group": admin_group, "epoch": 1, "code": "grant_unauthorised_granter", "detail": ""}]})),
        "a grant naming a head before the epoch's own link is refused by check 3",
    ));
    // Escrow grant opens with the escrow key and matches the chain.
    let opened = grants::open_grant(&ctx, &escrow_grant, &f.escrow_sk).unwrap();
    assert_eq!(
        crate::kem::pk_hex_from_sk(2, &opened).unwrap(),
        ctx.epoch(&admin_group, 1).unwrap().pk
    );
    // A grant can never be made of a secret that is not the chain's key.
    assert_eq!(
        grants::seal_grant(
            &ctx,
            &a,
            &f.admin.signing_key(),
            &admin_group,
            1,
            &[1; 32],
            &GrantRecipient {
                rkind: 1,
                rkey: hex::encode(f.reader.kem_pubkey()),
                owner_user: a.clone(),
                puk_generation: 0
            }
        )
        .unwrap_err()
        .code(),
        "grant_pk_mismatch"
    );

    let mut out = f.header();
    out["description"] = json!("Grants (wire spec §2.8): a grant per rkind (device, escrow; PUK refused until a format-2 PUK key is anchored), each check as a named code, and a server-substituted epoch secret refused by check 4. `serverSteps` run on the server op surface (checks 1-3); `steps` on the client's (all four). Alert `detail` is free text and is not compared.");
    out["escrowSecret"] = json!(hex::encode(f.escrow_sk));
    out["steps"] = Value::Array(steps);
    out["serverSteps"] = Value::Array(server);
    out
}

/// Re-sign `g` (whose fields may have been changed) as `granter`'s device;
/// `rkey_device` names the device whose key the grant is sealed to.
fn resign(
    _ctx: &HubContext,
    g: &Grant,
    granter: &DeviceSecrets,
    rkey_device: &DeviceSecrets,
) -> Grant {
    use ed25519_dalek::Signer;
    let group = sealed::id16("group", &g.group).unwrap();
    let rkind = grants::RecipientKeyKind::from_u8(g.rkind).unwrap();
    let rkey = hex::decode(hex::encode(rkey_device.kem_pubkey())).unwrap();
    let aad = grants::tests_support::aad(
        g.format,
        &g.hub,
        &group,
        g.epoch,
        rkind,
        &rkey,
        &g.owner_user,
        g.puk_generation,
    );
    let msg = grants::tests_support::message(
        &aad,
        &hex::decode(&g.enc).unwrap(),
        &hex::decode(&g.ct).unwrap(),
        &g.granter_head,
        &g.granter_user_head,
    );
    Grant {
        granter_device: hex::encode(granter.signing_pubkey().to_bytes()),
        sig: hex::encode(granter.signing_key().sign(&msg).to_bytes()),
        ..g.clone()
    }
}

/// `index-key.json` (§2.9).
pub(crate) fn generate_index_key() -> Value {
    let mut r = rng("llamenos v2 vectors: index-key");
    let mut f = Fixture::new(&mut r);
    let a = pk(&f.admin);
    let admin_group = f.group_id("admin");
    let index_key = bytes32(&mut r);
    let commit = crate::index_key::index_commit(&index_key, HUB, &admin_group, 1).unwrap();
    let link =
        f.kr.rotate_group_with_rng(
            &f.admin,
            &a,
            &head_of(&f.users[0]),
            HUB,
            &GroupRef {
                group: Some(admin_group.clone()),
                kind: None,
                subject: None,
            },
            "restore",
            Some(crate::hub_chain::IndexCommit {
                version: 1,
                commit: commit.clone(),
            }),
            &mut r,
        )
        .unwrap()
        .link;
    f.b.links.push(link);
    f.kr.load_hub(&f.input()).unwrap();
    let existing: Vec<_> = f
        .grants
        .iter()
        .map(|g| crate::group_keys::GrantIndex {
            group: g.group.clone(),
            epoch: g.epoch,
            rkey_id: g.rkey_id.clone(),
        })
        .collect();
    let (more, _) =
        f.kr.pending_grants_with_rng(&f.admin, &a, HUB, &existing, &mut r)
            .unwrap();
    f.grants.extend(more);
    let ctx = f.ctx();
    let wrap =
        crate::index_key::wrap_index_key_with_rng(&ctx, &admin_group, 2, 1, &index_key, &mut r)
            .unwrap();
    let wrong_key =
        crate::index_key::wrap_index_key_with_rng(&ctx, &admin_group, 2, 1, &[7u8; 32], &mut r)
            .unwrap();
    let mut steps = f.reader_prelude();
    steps.push(named(
        ok(
            "openIndexKey",
            json!({"wrap": wrap}),
            json!({"commitVerified": true, "version": 1}),
        ),
        "an index key that matches its commitment",
    ));
    steps.push(bad(
        "an index key that does not match its commitment",
        "openIndexKey",
        json!({"wrap": wrong_key}),
        "decryption_failed",
    ));
    let mut v2 = wrap.clone();
    v2.version = 2;
    steps.push(bad(
        "a version the chain commits nowhere",
        "openIndexKey",
        json!({"wrap": v2}),
        "decryption_failed",
    ));
    let mut out = f.header();
    out["description"] = json!("Index keys (wire spec §2.9, D7): the commitment in a group_epoch link, the wrap to the epoch pk, and a key that does not match its commitment. The key itself never leaves the crate; openIndexKey answers whether it verified.");
    out["indexKey"] = json!(hex::encode(index_key));
    out["commit"] = json!(commit);
    out["steps"] = Value::Array(steps);
    out
}

/// `thread-key.json` (§2.7).
pub(crate) fn generate_thread_key() -> Value {
    let mut r = rng("llamenos v2 vectors: thread-key");
    let mut f = Fixture::new(&mut r);
    let a = pk(&f.admin);
    let ctx = f.ctx();
    let thread = "3c2b1a09-8f7e-4d6c-9b5a-0e1f2a3b4c5d";
    let readers = [purpose("perm:conversations:claim-sms"), purpose("admin")];
    let recips: Vec<_> = readers
        .iter()
        .map(|g| {
            ctx.current_recipient(
                &ctx.group_for("purpose", g.subject.as_deref().unwrap())
                    .unwrap()
                    .group,
            )
            .unwrap()
        })
        .collect();
    let g1 = thread_key::mint_generation_1_with_rng(&ctx, thread, 2, &recips, &mut r).unwrap();
    let gen1 = thread_key::Generation {
        record: g1.record.clone(),
        sealed: g1.sealed.clone(),
    };
    let mdoc = |id: &str| DocRef {
        thread: Some(thread.into()),
        ..doc(id, "message")
    };
    let inbound = sealed::seal_tier_with_rng(
        2,
        &mdoc("msg-1"),
        Tier::Message,
        b"inbound sms",
        &[thread_key::server_thread_recipient(&ctx, &g1.record, 2).unwrap()],
        ctx.head(),
        &mut r,
    )
    .unwrap();
    f.kr.adopt_thread(HUB, &gen1).unwrap();
    let gen2 =
        f.kr.mint_thread_with_rng(&f.admin, &a, HUB, thread, 2, &readers, &mut r)
            .unwrap();
    let reply =
        f.kr.seal_tier_with_rng(
            &mdoc("msg-2"),
            Tier::Message,
            b"reply",
            &[],
            std::slice::from_ref(&gen2.record),
            &mut r,
        )
        .unwrap();
    // A claim by the admin: generation 3 to the claimant's user group + admins.
    let link =
        f.kr.rotate_group_with_rng(
            &f.admin,
            &a,
            &head_of(&f.users[0]),
            HUB,
            &GroupRef {
                group: None,
                kind: Some("user".into()),
                subject: Some(a.clone()),
            },
            "create",
            None,
            &mut r,
        )
        .unwrap()
        .link;
    f.b.links.push(link);
    f.kr.load_hub(&f.input()).unwrap();
    let existing: Vec<_> = f
        .grants
        .iter()
        .map(|g| crate::group_keys::GrantIndex {
            group: g.group.clone(),
            epoch: g.epoch,
            rkey_id: g.rkey_id.clone(),
        })
        .collect();
    let (more, _) =
        f.kr.pending_grants_with_rng(&f.admin, &a, HUB, &existing, &mut r)
            .unwrap();
    f.grants.extend(more);
    let claim = [
        GroupRef {
            group: None,
            kind: Some("user".into()),
            subject: Some(a.clone()),
        },
        purpose("admin"),
    ];
    let gen3 =
        f.kr.mint_thread_with_rng(&f.admin, &a, HUB, thread, 3, &claim, &mut r)
            .unwrap();
    let after =
        f.kr.seal_tier_with_rng(
            &mdoc("msg-3"),
            Tier::Message,
            b"after claim",
            &[],
            std::slice::from_ref(&gen3.record),
            &mut r,
        )
        .unwrap();

    let mut steps = f.reader_prelude();
    for (name, g) in [
        ("server-minted generation 1", &gen1),
        ("generation 2, minted on first open", &gen2),
        ("generation 3, minted on claim", &gen3),
    ] {
        steps.push(named(
            ok(
                "adoptThread",
                json!({"hub": HUB, "generation": g}),
                json!({"gen": g.record.gen}),
            ),
            name,
        ));
    }
    for (name, id, t, pt) in [
        (
            "an inbound message under generation 1",
            "msg-1",
            &inbound,
            &b"inbound sms"[..],
        ),
        ("a reply under generation 2", "msg-2", &reply, b"reply"),
        (
            "a message under generation 3",
            "msg-3",
            &after,
            b"after claim",
        ),
    ] {
        steps.push(named(
            ok(
                "openTier",
                open_step(2, &mdoc(id), Tier::Message, &t.blob, &t.headers),
                json!({"plaintextHex": hex::encode(pt)}),
            ),
            name,
        ));
    }
    // A held generation's secret is never returned to the host.
    for (name, g) in [
        ("generation 1's secret is not returned to the host", &gen1),
        ("generation 2's secret is not returned to the host", &gen2),
        ("generation 3's secret is not returned to the host", &gen3),
    ] {
        steps.push(bad(
            name,
            "openTier",
            open_step(
                g.record.format,
                &thread_key::generation_doc(HUB, &g.record),
                Tier::ThreadKey,
                &g.sealed.blob,
                &g.sealed.headers,
            ),
            "thread_key_not_host_readable",
        ));
    }
    steps.push(bad(
        "a message of this thread re-filed under another thread",
        "openTier",
        open_step(
            2,
            &DocRef {
                thread: Some("7d6c5b4a-3928-4170-8e6f-5a4b3c2d1e0f".into()),
                ..mdoc("msg-2")
            },
            Tier::Message,
            &reply.blob,
            &reply.headers,
        ),
        "thread_mismatch",
    ));
    steps.push(bad("a client seal to the unsigned generation 1", "sealTier", json!({"doc": mdoc("msg-9"), "tier": "message", "plaintextHex": "00", "threads": [g1.record]}), "thread_unsigned_seal"));
    let mut unsigned = gen2.clone();
    unsigned.record.signer = None;
    unsigned.record.signer_user = None;
    unsigned.record.readers = None;
    unsigned.record.sig = None;
    steps.push(bad(
        "an unsigned generation 2",
        "adoptThread",
        json!({"hub": HUB, "generation": unsigned}),
        "thread_unsigned_generation",
    ));
    let mut tampered = gen3.clone();
    tampered.record.gen = 4;
    steps.push(bad(
        "a wrong signature at generation 4",
        "adoptThread",
        json!({"hub": HUB, "generation": tampered}),
        "thread_bad_signature",
    ));
    let mut wf = gen2.clone();
    wf.record.format = 1;
    steps.push(bad(
        "a record whose format differs from the row's",
        "adoptThread",
        json!({"hub": HUB, "generation": wf}),
        "format_mismatch",
    ));
    // A generation's plaintext (#4035): a signed generation seals its key and
    // its record commitment, `sk ‖ SHA-256(signing message ‖ signer ‖
    // lp(signerUser))`, 64 bytes, and every open checks both. A thread of its
    // own and a seeded stream of its own, so no other step or value moves.
    let mut r_pt = rng("llamenos v2 vectors: thread-key plaintext");
    let pt_thread = "5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c";
    let pt_ctx = f.ctx();
    let pt_recips: Vec<_> = readers
        .iter()
        .map(|g| {
            pt_ctx
                .current_recipient(
                    &pt_ctx
                        .group_for("purpose", g.subject.as_deref().unwrap())
                        .unwrap()
                        .group,
                )
                .unwrap()
        })
        .collect();
    let pt_set: Vec<String> = pt_recips.iter().map(|rc| rc.rid.clone()).collect();
    let (pt_sk, pt_gen) = thread_key::mint_generation(
        &pt_ctx,
        &a,
        &f.admin.signing_key(),
        pt_thread,
        2,
        2,
        &pt_recips,
        &pt_set,
        &mut r_pt,
    )
    .unwrap();
    let (pt_msg, pt_commitment) = thread_key::commitment_parts(HUB, &pt_gen.record);
    // The formula, computed here apart from the crate's own code.
    let pt_user = pt_gen.record.signer_user.clone().unwrap();
    let mut commit_input = pt_msg.clone();
    commit_input.extend_from_slice(&hex::decode(pt_gen.record.signer.as_ref().unwrap()).unwrap());
    commit_input.extend_from_slice(&u16::try_from(pt_user.len()).unwrap().to_be_bytes());
    commit_input.extend_from_slice(pt_user.as_bytes());
    let digest: [u8; 32] = sha2::Sha256::digest(&commit_input).into();
    assert_eq!(digest, pt_commitment);
    let pt_plaintext = [&pt_sk[..], &pt_commitment[..]].concat();
    let reseal = |pt: &[u8], r: &mut ChaCha20Rng| thread_key::Generation {
        record: pt_gen.record.clone(),
        sealed: sealed::seal_tier_with_rng(
            2,
            &thread_key::generation_doc(HUB, &pt_gen.record),
            Tier::ThreadKey,
            pt,
            &pt_recips,
            pt_ctx.head(),
            r,
        )
        .unwrap(),
    };
    let key_alone = reseal(&pt_sk[..], &mut r_pt);
    let mut other_commitment = pt_plaintext.clone();
    other_commitment[63] ^= 1;
    let mismatched = reseal(&other_commitment, &mut r_pt);
    // The volunteer, a responder and so a reader, signs a record over the
    // generation's PUBLIC key at the same head: it verifies and its headers
    // sit inside its set, but the secret commits to the minter's record.
    let over_public_pk = thread_key::Generation {
        record: thread_key::sign_record(
            HUB,
            &pt_gen.record,
            &f.vol.signing_key(),
            &pk(&f.vol),
            pt_gen.record.head.as_ref().unwrap(),
            &head_of(&f.users[1]),
        ),
        sealed: pt_gen.sealed.clone(),
    };
    let pt_refusals = [
        (
            "a signed generation whose secret is its 32-byte key alone",
            key_alone,
        ),
        (
            "a signed generation whose secret commits to another record",
            mismatched,
        ),
        (
            "a generation's secret under a record another member signed over its public key",
            over_public_pk,
        ),
    ];
    for (name, g) in &pt_refusals {
        steps.push(bad(
            name,
            "adoptThread",
            json!({"hub": HUB, "generation": g}),
            "decryption_failed",
        ));
    }
    // #4035 item 8: a provisional `admin` header — added by a device without
    // `hubs:manage-members`, on the claimant's generation 3 — is checked by an
    // admin re-wrapping it through itself under the generation. A junk one (a
    // ciphertext to another group, under the admin group's name) is refused:
    // the secret it opens does not commit to the record.
    let admin_group = ctx
        .group_for(crate::hub_context::KIND_PURPOSE, "admin")
        .unwrap()
        .group
        .clone();
    let genuine_admin = gen3
        .sealed
        .headers
        .iter()
        .find(|h| h.rid == admin_group)
        .unwrap()
        .clone();
    let other = gen3
        .sealed
        .headers
        .iter()
        .find(|h| h.rid != admin_group)
        .unwrap()
        .clone();
    let mut junk_admin = genuine_admin.clone();
    junk_admin.ct = other.ct.clone();
    let mut with_junk = gen3.clone();
    with_junk.sealed.headers = vec![other, junk_admin.clone()];
    steps.push(bad(
        "a provisional admin header that does not wrap the generation's secret, re-wrapped through itself under the generation",
        "rewrap",
        json!({"format": 2, "doc": thread_key::generation_doc(HUB, &gen3.record), "tier": "thread-key", "header": junk_admin, "to": {"kind": "purpose", "subject": "admin"}, "generation": with_junk}),
        "decryption_failed",
    ));
    steps.push(named(
        ok(
            "adoptThread",
            json!({"hub": HUB, "generation": pt_gen}),
            json!({"gen": 2}),
        ),
        "a signed generation whose secret is its key and its record commitment",
    ));
    let plaintext_vector = json!({
        "thread": pt_thread,
        "gen": 2,
        "signingMessageHex": hex::encode(&pt_msg),
        "signer": pt_gen.record.signer,
        "signerUser": pt_user,
        "commitmentHex": hex::encode(pt_commitment),
        "plaintextHex": hex::encode(&pt_plaintext),
        "refusals": pt_refusals.iter().map(|(n, _)| *n).collect::<Vec<_>>(),
    });
    // Rule 5 for a reader (#3345): the volunteer holds a hub permission but
    // reads neither of the claim generation's groups (the admin's user group
    // and admins), so a generation they sign over it is refused on adoption.
    let by_non_reader = thread_key::Generation {
        record: thread_key::sign_record(
            HUB,
            &gen3.record,
            &f.vol.signing_key(),
            &pk(&f.vol),
            gen3.record.head.as_ref().unwrap(),
            &head_of(&f.users[1]),
        ),
        sealed: gen3.sealed.clone(),
    };
    // #4035: the reader set is signed. A header the server adds to
    // generation 2 (the responders and admins) for the admin's user group is
    // outside the set its signer signed, so it is refused, not adopted.
    let mut widened = gen2.clone();
    widened.sealed.headers.extend(
        gen3.sealed
            .headers
            .iter()
            .filter(|h| h.rid != f.group_id("admin"))
            .cloned(),
    );
    steps.push(bad(
        "a generation whose headers name a group its signed reader set does not",
        "adoptThread",
        json!({"hub": HUB, "generation": widened}),
        "thread_readers_mismatch",
    ));
    let mut swapped = gen2.clone();
    swapped.record.readers = gen3.record.readers.clone();
    steps.push(bad(
        "a generation whose signed reader set is swapped after signing",
        "adoptThread",
        json!({"hub": HUB, "generation": swapped}),
        "thread_bad_signature",
    ));
    // The reader set's shape (§2.7), judged on the SIGNED set: admins and at
    // most one other group, a channel's responders or a user group.
    let gen2_head = gen2.record.head.clone().unwrap();
    let admin_user_head = gen2.record.signer_user_head.clone().unwrap();
    let user_a = gen3
        .record
        .readers
        .as_ref()
        .unwrap()
        .iter()
        .find(|g| **g != f.group_id("admin"))
        .unwrap()
        .clone();
    let three_groups = thread_key::Generation {
        record: thread_key::sign_record_with_readers(
            HUB,
            &gen2.record,
            &f.admin.signing_key(),
            &a,
            &gen2_head,
            &admin_user_head,
            &thread_key::canonical_readers([
                f.group_id("admin").as_str(),
                f.group_id("perm:conversations:claim-sms").as_str(),
                user_a.as_str(),
            ]),
        ),
        sealed: gen2.sealed.clone(),
    };
    steps.push(bad(
        "a generation whose signed reader set names admins and two other groups",
        "adoptThread",
        json!({"hub": HUB, "generation": three_groups}),
        "thread_unauthorised_signer",
    ));
    // A purpose group other than a channel's responders is no thread reader:
    // a generation signed to `members` and admins, its headers to the same.
    // Its own seeded stream, so no step after this one moves.
    let mut r_members = rng("llamenos v2 vectors: thread-key members reader");
    let now = f.ctx();
    let members_recipients: Vec<_> = ["members", "admin"]
        .iter()
        .map(|s| {
            now.current_recipient(&now.group_for("purpose", s).unwrap().group)
                .unwrap()
        })
        .collect();
    let members_reader = sealed::seal_tier_with_rng(
        2,
        &thread_key::generation_doc(HUB, &gen2.record),
        Tier::ThreadKey,
        &[0; 32],
        &members_recipients,
        now.head(),
        &mut r_members,
    )
    .unwrap();
    let members_gen = thread_key::Generation {
        record: thread_key::sign_record_with_readers(
            HUB,
            &gen2.record,
            &f.admin.signing_key(),
            &a,
            &gen2_head,
            &admin_user_head,
            &thread_key::canonical_readers([
                f.group_id("admin").as_str(),
                f.group_id("members").as_str(),
            ]),
        ),
        sealed: members_reader,
    };
    steps.push(bad(
        "a generation signed to admins and a purpose group other than a channel's responders",
        "adoptThread",
        json!({"hub": HUB, "generation": members_gen}),
        "thread_unauthorised_signer",
    ));
    steps.push(bad(
        "a generation signed by a hub member who reads none of its groups",
        "adoptThread",
        json!({"hub": HUB, "generation": by_non_reader}),
        "thread_unauthorised_signer",
    ));
    // #4035: the signer is judged against the CURRENT chain too.
    // `chainResponderLeft`: this file's chain, then the volunteer's bundle
    // loses `conversations:claim-sms`, so they leave the responders group but
    // still hold a hub permission (`calls:answer`). A generation the
    // volunteer signed at generation 2's head, where they read the thread —
    // minted then, or signed now and backdated to it, which no verifier can
    // tell apart — stays adoptable (its history), but nothing new is sealed
    // to it, by a client or the server, and the server stores no upload of it.
    let mut left = Builder::new(HUB);
    left.links = f.b.links.clone();
    left.push(
        &f.admin,
        head_of(&f.users[0]),
        bundle_body("role-volunteer", &["calls:answer"]),
    );
    let left_input = HubChainInput {
        links: left.links.clone(),
        ..f.input()
    };
    // Its own keypair and its own secret, sealed with ITS record's commitment
    // (#4035): generation 2's secret under a re-signed record would not open.
    // A seeded stream of its own, so no other value moves.
    let mut r_dep = rng("llamenos v2 vectors: thread-key departed responder");
    let (dep_sk, dep_pk) = crate::kem::generate_with(2, &mut r_dep).unwrap();
    let dep_record = thread_key::sign_record(
        HUB,
        &thread_key::GenerationRecord {
            pk: dep_pk,
            ..gen2.record.clone()
        },
        &f.vol.signing_key(),
        &pk(&f.vol),
        &gen2_head,
        &head_of(&f.users[1]),
    );
    let by_departed = thread_key::Generation {
        sealed: thread_key::seal_for_record(
            HUB,
            &dep_record,
            &dep_sk,
            &recips,
            &gen2_head,
            &mut r_dep,
        ),
        record: dep_record,
    };
    let mut left_kr = Keyring::new();
    let left_head = call(
        &mut left_kr,
        &f.reader,
        &a,
        "loadHub",
        json!({"chain": left_input}),
    )
    .unwrap();
    steps.push(named(
        ok(
            "adoptThread",
            json!({"hub": HUB, "generation": by_departed}),
            json!({"gen": 2}),
        ),
        "a responder's generation, while they still read the thread",
    ));
    steps.push(named(
        ok(
            "loadHub",
            json!({"chain": "$chainResponderLeft"}),
            left_head,
        ),
        "the chain after the responder leaves the responders group",
    ));
    steps.push(named(
        ok(
            "adoptThread",
            json!({"hub": HUB, "generation": by_departed}),
            json!({"gen": 2}),
        ),
        "the departed responder's generation stays adoptable for its history",
    ));
    steps.push(bad(
        "a seal to a generation whose signer is no longer a reader at the current state",
        "sealTier",
        json!({"doc": mdoc("msg-10"), "tier": "message", "plaintextHex": "00", "threads": [by_departed.record]}),
        "thread_signer_revoked",
    ));
    let rid = thread_key::thread_rid(HUB, thread).unwrap();
    let mut server = vec![
        named(
            ok(
                "threadRid",
                json!({"hub": HUB, "thread": thread}),
                json!({"rid": rid}),
            ),
            "the thread rid",
        ),
        named(
            ok(
                "verifyGeneration",
                json!({"chain": "$chain", "generation": gen2, "readers": readers}),
                json!({"ok": true}),
            ),
            "a signed generation",
        ),
        bad(
            "an unsigned generation 2",
            "verifyGeneration",
            json!({"chain": "$chain", "generation": unsigned, "readers": readers}),
            "thread_unsigned_generation",
        ),
        bad(
            "a generation whose headers name a group its signed reader set does not",
            "verifyGeneration",
            json!({"chain": "$chain", "generation": widened, "readers": readers}),
            "thread_readers_mismatch",
        ),
        bad(
            "a generation whose signed reader set is not the thread rule's groups",
            "verifyGeneration",
            json!({"chain": "$chain", "generation": gen2, "readers": claim}),
            "thread_readers_mismatch",
        ),
        named(
            ok(
                "threadSignerCurrent",
                json!({"chain": "$chain", "record": by_departed.record}),
                json!({"current": true}),
            ),
            "a responder's generation, while they still read the thread",
        ),
        named(
            ok(
                "threadSignerCurrent",
                json!({"chain": "$chainResponderLeft", "record": by_departed.record}),
                json!({"current": false}),
            ),
            "a generation whose signer is no longer a reader at the current state is not current",
        ),
        bad(
            "a server seal to a generation whose signer is no longer a reader at the current state",
            "sealFor",
            json!({"chain": "$chainResponderLeft", "doc": mdoc("msg-11"), "tier": "message", "plaintextHex": "00", "threads": [by_departed.record]}),
            "thread_signer_revoked",
        ),
        bad(
            "an upload of a generation whose signer is no longer a reader at the current state",
            "verifyGeneration",
            json!({"chain": "$chainResponderLeft", "generation": by_departed, "readers": readers}),
            "thread_mint_not_reader",
        ),
    ];
    // A responder may not publish a generation that locks admins out.
    let mut no_admins = gen2.clone();
    let admins = ctx.group_for("purpose", "admin").unwrap().group.clone();
    no_admins.sealed.headers.retain(|h| h.rid != admins);
    assert!(no_admins.sealed.headers.len() < gen2.sealed.headers.len());
    server.push(bad(
        "a generation whose readers omit admins",
        "verifyGeneration",
        json!({"chain": "$chain", "generation": no_admins, "readers": readers}),
        "thread_admins_omitted",
    ));
    // Membership is the signer's permissions at the head it signed at, the
    // founder's too. `chainBootstrap`: the genesis and the admins group, where
    // the founder's grant names a bundle no policy defines yet and so confers
    // every permission.
    let mut boot = Builder::new(HUB);
    boot.links.push(f.b.links[0].clone());
    let mut boot_kr = Keyring::new();
    boot_kr
        .load_hub(&HubChainInput {
            links: boot.links.clone(),
            ..f.input()
        })
        .unwrap();
    let link = boot_kr
        .rotate_group_with_rng(
            &f.admin,
            &a,
            &head_of(&f.users[0]),
            HUB,
            &purpose("admin"),
            "create",
            None,
            &mut r,
        )
        .unwrap()
        .link;
    boot.links.push(link);
    let boot_input = HubChainInput {
        links: boot.links.clone(),
        ..f.input()
    };
    boot_kr.load_hub(&boot_input).unwrap();
    assert_eq!(
        HubContext::verify(&boot_input).unwrap().state().bootstrap,
        1
    );
    let at_genesis = boot_kr
        .mint_thread_with_rng(&f.admin, &a, HUB, thread, 2, &[purpose("admin")], &mut r)
        .unwrap();
    // `chainFounderRevoked`: this file's chain, then a second admin who
    // revokes the founder's role. The founder is a genesis fact that never
    // changes; their membership does.
    let mut revoked = Builder::new(HUB);
    revoked.links = f.b.links.clone();
    revoked
        .push(
            &f.admin,
            head_of(&f.users[0]),
            json!({"type": "role_grant", "user": pk(&f.vol), "bundle": "role-hub-admin"}),
        )
        .push(
            &f.vol,
            head_of(&f.users[1]),
            json!({"type": "role_revoke", "user": a, "bundle": "role-hub-admin"}),
        );
    let revoked_input = HubChainInput {
        links: revoked.links.clone(),
        ..f.input()
    };
    // A generation the founder signs AFTER the revocation, pinning that head.
    let revoked_head = HubContext::verify(&revoked_input).unwrap().head().clone();
    let after_revocation = thread_key::Generation {
        record: thread_key::sign_record(
            HUB,
            &gen3.record,
            &f.admin.signing_key(),
            &a,
            &revoked_head,
            &head_of(&f.users[0]),
        ),
        sealed: gen3.sealed.clone(),
    };
    server.extend([
        named(
            ok(
                "verifyGeneration",
                json!({"chain": "$chainBootstrap", "generation": at_genesis, "readers": [purpose("admin")]}),
                json!({"ok": true}),
            ),
            "the founder's generation in the bootstrap",
        ),
        bad(
            "a new upload of the founder's generation after their role is revoked",
            "verifyGeneration",
            json!({"chain": "$chainFounderRevoked", "generation": gen2, "readers": readers}),
            "thread_signer_revoked",
        ),
        bad(
            "a new upload of a generation signed by a hub member who reads none of its groups",
            "verifyGeneration",
            json!({"chain": "$chain", "generation": by_non_reader, "readers": claim}),
            "thread_mint_not_reader",
        ),
        bad(
            "a generation the founder signed after their role was revoked",
            "verifyGeneration",
            json!({"chain": "$chainFounderRevoked", "generation": after_revocation, "readers": claim}),
            "thread_unauthorised_signer",
        ),
    ]);
    let mut out = f.header();
    out["description"] = json!("Thread keys (wire spec §2.7): a server-minted generation 1 (no signer, no secret returned), the client-minted generation 2 on first open, generation 3 on claim to the claimant's user group and admins, messages under each, and the unsigned-seal, unsigned-generation, bad-signature and format refusals. A signed generation is judged at the heads it pins: its signer's device active at `signerUserHead`, its user holding a hub permission at `head` — the founder's in the bootstrap (`chainBootstrap`, the genesis and the admins group). The server's write guard (`verifyGeneration`) also refuses a signer no longer entitled now (`thread_signer_revoked`: the founder once a second admin revokes their role, `chainFounderRevoked`), a generation signed after the revocation (`thread_unauthorised_signer`), a generation whose signer reads none of its groups (`thread_mint_not_reader`), and one whose readers omit admins (`thread_admins_omitted`). A reader refuses, on adoption, a generation whose signer read none of its groups at the head it pins (`thread_unauthorised_signer`, rule 5). Each signed generation signs its reader set (`readers`, #4035): a reader refuses a header to a group outside it and the server a set other than the thread rule's (`thread_readers_mismatch`), the shape is judged on the signed set, and a generation whose signer is no longer a member of any of its groups at the current state (`chainResponderLeft`) stays adoptable for its history but is sealed to by no client or server (`thread_signer_revoked`) and stored by no server (`thread_mint_not_reader`). A generation's plaintext (`plaintext`, #4035): generation 1 seals its 32-byte KEM secret alone; a signed generation seals `sk ‖ commitment`, 64 bytes, `commitment = SHA-256(signing message ‖ signer ‖ u16be(len(signerUser)) ‖ signerUser)`; `plaintext` records one such generation's signing message, commitment and plaintext, and names its refusals — its key alone, a commitment to another record, and its secret under a record another member signed over its public key — each `decryption_failed` on adoption.");
    out["chainBootstrap"] = serde_json::to_value(boot_input).unwrap();
    out["chainFounderRevoked"] = serde_json::to_value(revoked_input).unwrap();
    out["chainResponderLeft"] = serde_json::to_value(left_input).unwrap();
    out["thread"] = json!(thread);
    out["plaintext"] = plaintext_vector;
    out["steps"] = Value::Array(steps);
    out["serverSteps"] = Value::Array(server);
    let _ = server_call;
    out
}

/// Replace a request's `"$name"` references (`"$chain"`, `"$chainFounderRevoked"`, …) with the fixture's top-level value of that name.
fn resolve(f: &Value, mut request: Value) -> Value {
    if let Some(obj) = request.as_object_mut() {
        for v in obj.values_mut() {
            if let Some(name) = v.as_str().and_then(|s| s.strip_prefix('$')) {
                *v = f[name].clone();
            }
        }
    }
    request
}

/// One op surface a fixture step runs through: `(op, request) -> answer`.
type OpExec<'a> = Box<dyn FnMut(&str, Value) -> Result<Value, crate::CryptoError> + 'a>;

/// Replay a fixture's steps through the client and server op surfaces.
pub(crate) fn replay(f: &Value) {
    let device = device_from(&f["device"]);
    let user = f["user"].as_str().unwrap();
    let mut kr = Keyring::new();
    let run = |steps: &Value, mut exec: OpExec<'_>| {
        for s in steps.as_array().into_iter().flatten() {
            let op = s["op"].as_str().unwrap();
            let got = exec(op, resolve(f, s["request"].clone()));
            match (&s.get("expect"), &s.get("expectCode")) {
                (Some(want), None) => {
                    let mut got = got.unwrap_or_else(|e| panic!("{}: {e}", s["name"]));
                    strip_detail(&mut got);
                    let mut want = (*want).clone();
                    strip_detail(&mut want);
                    assert_eq!(got, want, "{}", s["name"]);
                }
                (None, Some(code)) => {
                    let e = got.expect_err(&format!("{} must fail", s["name"]));
                    assert_eq!(e.code(), code.as_str().unwrap(), "{}: {e}", s["name"]);
                }
                _ => panic!("a step has expect or expectCode"),
            }
        }
    };
    run(
        &f["steps"],
        Box::new(|op, req| call(&mut kr, &device, user, op, req)),
    );
    run(&f["serverSteps"], Box::new(crate::group_keys::server_step));
}

fn strip_detail(v: &mut Value) {
    if let Some(alerts) = v.get_mut("alerts").and_then(Value::as_array_mut) {
        for a in alerts {
            a["detail"] = json!("");
        }
    }
}

/// #3725 / #3247: while the `admin` group's current epoch is memberless the
/// crate seals nothing in the hub — except a caller's inbound message, which
/// its carrier has already read: `sealFor` with `inbound` seals it to the
/// named readers that have members. Only a `message` tier is inbound, and
/// every other seal stays refused.
#[test]
fn inbound_message_is_sealed_to_members_while_admin_is_memberless() {
    let f = generate_sealed_document();
    let chain4 = f["chain4"].clone();
    let ctx = HubContext::verify(&serde_json::from_value(chain4.clone()).unwrap()).unwrap();
    let members = ctx.group_for("purpose", "members").unwrap().group.clone();
    let admin = ctx.group_for("purpose", "admin").unwrap();
    assert!(ctx.verified.memberless(admin));
    let hub = ctx.hub().to_string();
    let message = DocRef {
        hub: hub.clone(),
        type_ref: "messages".into(),
        doc: "m1".into(),
        schema_version: 1,
        thread: Some("t1".into()),
    };
    let readers = json!([
        {"kind": "purpose", "subject": "members"},
        {"kind": "purpose", "subject": "admin"},
    ]);
    let seal = |doc: &DocRef, tier: &str, groups: &Value, inbound: Option<bool>| {
        let mut req = json!({"chain": chain4, "doc": doc, "tier": tier, "groups": groups});
        if let Some(i) = inbound {
            req["inbound"] = json!(i);
        }
        crate::group_keys::server_seal_for(req, b"hola")
    };

    let sealed = seal(&message, "message", &readers, Some(true)).unwrap();
    assert_eq!(
        sealed
            .headers
            .iter()
            .map(|h| h.rid.clone())
            .collect::<Vec<_>>(),
        std::slice::from_ref(&members),
        "an inbound message is sealed to the readers that have members"
    );
    let admin_only = json!([{"kind": "purpose", "subject": "admin"}]);
    assert_eq!(
        seal(&message, "message", &admin_only, Some(true))
            .unwrap_err()
            .code(),
        "epoch_memberless",
        "an inbound message with no reader that has members is still refused"
    );
    for inbound in [None, Some(false)] {
        assert_eq!(
            seal(&message, "message", &readers, inbound)
                .unwrap_err()
                .code(),
            "epoch_memberless",
            "a server seal that is not a caller's message stays refused"
        );
    }
    let summary = DocRef {
        thread: None,
        ..message.clone()
    };
    assert_eq!(
        seal(&summary, "summary", &readers, Some(true))
            .unwrap_err()
            .code(),
        "tier_mismatch",
        "only a message tier is inbound"
    );
    assert_eq!(
        server_call(
            "mintThreadGen1",
            json!({"chain": chain4, "thread": "t2", "readers": readers}),
        )
        .unwrap_err()
        .code(),
        "epoch_memberless",
        "a new thread's generation 1 is never minted without an admin reader"
    );
}

// The bench seam (`bench_seams.rs`) exists so a seeded RNG gives a mint that is the
// same every time; show it does, for both mints, and that the seed is what decides it.
#[test]
fn seeded_bench_mints_are_reproducible() {
    let mint = |seed: &str| {
        let mut r = rng(seed);
        let mut f = Fixture::new(&mut r);
        let a = pk(&f.admin);
        let ctx = f.ctx();
        let readers = [purpose("perm:conversations:claim-sms"), purpose("admin")];
        let recips: Vec<_> = readers
            .iter()
            .map(|g| {
                ctx.current_recipient(
                    &ctx.group_for("purpose", g.subject.as_deref().unwrap())
                        .unwrap()
                        .group,
                )
                .unwrap()
            })
            .collect();
        let mut m = rng(&format!("{seed} mint"));
        let g1 = crate::bench_seams::mint_generation_1(&ctx, "conv-1", 2, &recips, &mut m).unwrap();
        let g2 = crate::bench_seams::mint_thread(
            &mut f.kr, &f.admin, &a, HUB, "conv-1", 2, &readers, &mut m,
        )
        .unwrap();
        (g1.pk, g1.sealed.blob, g2.record.pk, g2.sealed.blob)
    };
    assert_eq!(mint("bench seam a"), mint("bench seam a"));
    assert_ne!(mint("bench seam a").0, mint("bench seam b").0);
}

// ── file-client.json: a file a CLIENT sealed, opened through each client's reader ──

pub(crate) const FILE_CLIENT_PATH: &str = "tests/fixtures/v2/file-client.json";

/// `file-client.json` (files spec #3007 §9, #3245): a file sealed by an admin
/// device through [`crate::file_client::UploadSession`] — the production sealer
/// every client calls — to the `admin` and `members` groups, and the same file
/// with each §5 / §9 negative applied to its row or its segments. The reader is
/// the admin's SECOND device, so opening it is the cross-device, cross-client
/// check: each client replays `steps` on its keyring (as in the keyring
/// fixtures), then every case through its production file reader (desktop
/// `file_download_*` / `file_verify_*`, mobile `FileDownload` / `FileVerify`).
///
/// A case's `open` is what an in-order read does, `verify` what evidence
/// verification reports; each is computed here by the crate and pinned, and the
/// literal `plaintextHex` and `summary` of the positive case anchor them.
pub(crate) fn generate_file_client() -> Value {
    use crate::file_client::{
        OpenSession, ServedFile, UploadBeginReq, UploadSession, VerifySession,
    };
    let mut r = rng("llamenos v2 vectors: file-client");
    let f = Fixture::new(&mut r);
    let file_id = "c0ffee00d15ea5e0a11ce00decade001";
    let plaintext = b"evidence photo: front door, 21:40".to_vec();
    let req = UploadBeginReq {
        hub: HUB.into(),
        file_id: file_id.into(),
        name: "front-door.jpg".into(),
        mime: "image/jpeg".into(),
        caption: Some("21:40".into()),
        plaintext_size: plaintext.len() as u64,
        plaintext_sha256: hex::encode(sha2::Sha256::digest(&plaintext)),
        groups: vec![purpose("admin"), purpose("members")],
        threads: vec![],
    };
    let dek = bytes32(&mut r);
    let prefix: [u8; 7] = bytes32(&mut r)[..7].try_into().unwrap();
    let (mut up, init) =
        UploadSession::begin_with(&f.kr, &f.admin.signing_seed, req, &dek, prefix, &mut r).unwrap();
    let mut segments = Vec::new();
    let mut off = 0usize;
    while up.next_index() < up.layout().segments {
        let n = up.next_data_len() as usize;
        segments.push(up.seal_next(&plaintext[off..off + n]).unwrap());
        off += n;
    }
    let done = up.finish(&f.admin.signing_seed).unwrap();
    let served = json!({
        "id": file_id, "hubId": HUB, "prefix": init.prefix, "paddedSize": init.padded_size,
        "segments": init.segments, "summary": init.summary, "file": init.file,
        "summaryHash": init.summary_hash, "uploaderKind": "device", "uploaderDevice": pk(&f.admin),
        "merkleRoot": done.merkle_root, "signature": done.signature,
    });

    let mut reader = Keyring::new();
    for step in f.reader_prelude() {
        let op = step["op"].as_str().unwrap();
        let mut req = step["request"].clone();
        if req.get("chain").is_some() {
            req["chain"] = json!(f.input());
        }
        call(&mut reader, &f.reader, &pk(&f.admin), op, req).unwrap();
    }
    let outcome = |row: &Value, segs: &[Vec<u8>]| -> Value {
        let served: ServedFile = serde_json::from_value(row.clone()).unwrap();
        let verify = match VerifySession::begin(&reader, served.clone()) {
            Ok(mut v) => {
                for s in segs {
                    v.feed(s);
                }
                serde_json::to_value(v.finish()).unwrap()
            }
            Err(e) => json!({"beginCode": e.code()}),
        };
        let open = match OpenSession::begin(&reader, served) {
            Err(e) => json!({"code": e.code(), "at": "begin"}),
            Ok(mut o) => {
                let mut got = Vec::new();
                let mut failed = None;
                for (i, s) in segs.iter().enumerate() {
                    match o.open_next(s) {
                        Ok(d) => got.extend_from_slice(&d),
                        Err(e) => {
                            failed = Some(json!({"code": e.code(), "at": format!("segment {i}")}));
                            break;
                        }
                    }
                }
                match failed {
                    Some(f) => f,
                    None => match o.finish() {
                        Ok(()) => json!({"code": null, "plaintextHex": hex::encode(got)}),
                        Err(e) => json!({"code": e.code(), "at": "finish"}),
                    },
                }
            }
        };
        json!({"open": open, "verify": verify})
    };
    let case = |name: &str, row: &Value, segs: &[Vec<u8>]| -> Value {
        json!({
            "name": name,
            "served": row,
            "segments": segs.iter().map(hex::encode).collect::<Vec<_>>(),
            "expect": outcome(row, segs),
        })
    };
    let with = |k: &str, v: Value| {
        let mut row = served.clone();
        row[k] = v;
        row
    };
    let mut flipped = segments.clone();
    flipped[0][3] ^= 1;
    let positive = case(
        "a file sealed by the admin's first device",
        &served,
        &segments,
    );
    let negatives = vec![
        case("a stored segment with one bit flipped", &served, &flipped),
        case("the final segment dropped", &served, &[]),
        case(
            "an extra segment after the last one",
            &served,
            &[segments[0].clone(), segments[0].clone()],
        ),
        case(
            "the row moved to another hub",
            &with("hubId", json!("1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f")),
            &segments,
        ),
        case(
            "the row served under another file id",
            &with("id", json!("ffffffffffffffffffffffffffffffff")),
            &segments,
        ),
        case(
            "a padded size that is not the sealed layout",
            &with("paddedSize", json!(4096)),
            &segments,
        ),
        case(
            "the row re-pointed at another uploader device",
            &with("uploaderDevice", json!(pk(&f.vol))),
            &segments,
        ),
        case(
            "the signature removed",
            &with("signature", Value::Null),
            &segments,
        ),
        case(
            "the stored root replaced",
            &with("merkleRoot", json!("00".repeat(32))),
            &segments,
        ),
        case(
            "the summary hash replaced",
            &with("summaryHash", json!("11".repeat(32))),
            &segments,
        ),
    ];
    let mut header = f.header();
    header["description"] = json!(
        "A file sealed through the production client sealer (UploadSession) by the admin's first \
         device, read by the admin's second. Replay `steps` on the reader device's keyring, then \
         every case through the client's file reader: `expect.open` is an in-order read (`code` is \
         the first refusal, null on success) and `expect.verify` the evidence report."
    );
    header["steps"] = json!(f.reader_prelude());
    header["file"] = json!({
        "plaintextHex": hex::encode(&plaintext),
        "summary": {
            "name": "front-door.jpg", "mime": "image/jpeg", "caption": "21:40",
            "plaintext_size": plaintext.len(),
            "plaintext_sha256": hex::encode(sha2::Sha256::digest(&plaintext)),
            "uploader_device": pk(&f.admin),
        },
    });
    header["positive"] = positive;
    header["negatives"] = json!(negatives);
    header
}
