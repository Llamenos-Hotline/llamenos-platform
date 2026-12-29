//! The v2 bench fixtures (`benches/common/v2.rs`, #3386) succeed on the path the
//! bench measures. A bench that timed an error path would report a cheap refusal
//! as a fast operation, so every operation the instruction and wall-clock targets
//! run is run here once and its result asserted.
//!
//! The last test fails one grant check on purpose (an epoch key that is not the
//! chain's) to show the success assertions are not vacuous.

#[path = "../benches/common/mod.rs"]
mod common;

use common::v2::{
    device_n, epoch_secret, v2_hub, V2Hub, FORMAT, HUB, SUBJECT_ADMIN, SUBJECT_MEMBERS,
    SUBJECT_RESPONDERS,
};
use llamenos_core::grants::{self, GrantRecipient, RecipientKeyKind};
use llamenos_core::group_keys::{GroupRef, Keyring};
use llamenos_core::index_key;
use llamenos_core::sealed::{self, ReaderSecret, Tier};
use llamenos_core::thread_key;

fn small() -> V2Hub {
    v2_hub(10, 2, 40, false)
}

fn working(hub: &V2Hub) -> Keyring {
    hub.keyring(&hub.working_set())
}

#[test]
fn the_hub_has_the_chain_length_and_epochs_asked_for() {
    for links in [40usize, 100] {
        let hub = v2_hub(10, 2, links, false);
        assert_eq!(hub.input.links.len(), links);
        let head = hub.context().head().clone();
        assert_eq!(head, hub.head());
        assert_eq!(head.seq as usize, links);
    }
    let hub = v2_hub(10, 2, 100, false);
    // genesis, 2 bundles, escrow, 10 roles, 3 first epochs, the rest `members` epochs.
    assert_eq!(hub.current_epoch(SUBJECT_MEMBERS), 100 - 4 - 10 - 2);
    assert_eq!(hub.members.len(), 10);
    assert_eq!(hub.member_devices(), 1 + 10 * 2);
}

#[test]
fn seal_and_open_tier_round_trip() {
    let hub = small();
    let kr = working(&hub);
    let doc = hub.doc("doc-1");
    let groups = [hub.purpose(SUBJECT_ADMIN), hub.purpose(SUBJECT_MEMBERS)];
    let pt = vec![7u8; 180];
    let sealed = kr
        .seal_tier(&doc, Tier::Summary, &pt, &groups, &[])
        .unwrap();
    assert_eq!(sealed.headers.len(), 2);
    let opened = kr
        .open_tier(FORMAT, &doc, Tier::Summary, &sealed.blob, &sealed.headers)
        .unwrap();
    assert_eq!(&*opened, &pt);
    // The primitive row: one header, opened with the chain-independent secret.
    let sk = epoch_secret(&sealed.headers[0].rid, u64::from(sealed.headers[0].epoch));
    let direct = sealed::open_tier(
        FORMAT,
        &doc,
        Tier::Summary,
        &sealed.blob,
        &sealed.headers[0],
        &ReaderSecret {
            format: FORMAT,
            sk: &sk,
        },
    )
    .unwrap();
    assert_eq!(&*direct, &pt);
}

#[test]
fn grants_pass_all_four_checks_and_the_secret_is_the_chains() {
    let hub = small();
    let ctx = hub.context();
    let group = V2Hub::group_id(SUBJECT_MEMBERS);
    let epoch = hub.current_epoch(SUBJECT_MEMBERS);
    let grant = hub.grant(&ctx, group, epoch, &hub.admin.first().kem_pubkey());
    grants::verify_grant(&hub.context(), &grant).unwrap();
    let sk = grants::open_grant(&hub.context(), &grant, &device_n(1).kem_seed).unwrap();
    assert_eq!(*sk, epoch_secret(group, epoch));
}

#[test]
fn adopt_grants_adopts_every_grant_with_no_alert() {
    let hub = v2_hub(10, 2, 100, false);
    for n in [1u64, 50] {
        let mut kr = Keyring::new();
        kr.load_hub(&hub.input).unwrap();
        let grants = hub.grants_for_admin(&hub.newest_member_epochs(n));
        let (adopted, alerts) = kr.adopt_grants(&device_n(1), HUB, &grants).unwrap();
        assert_eq!(adopted.len() as u64, n);
        assert!(alerts.is_empty(), "{alerts:?}");
        assert_eq!(kr.held_epochs(HUB).len() as u64, n);
    }
}

#[test]
fn a_rotation_lands_with_grants_for_every_member_device_and_the_escrow_key() {
    let hub = small();
    let mut kr = working(&hub);
    let rotation = kr
        .rotate_group(
            hub.admin.first(),
            &hub.admin.user,
            &hub.admin.head(),
            HUB,
            &hub.purpose(SUBJECT_MEMBERS),
            &hub.rotation_reason,
            None,
        )
        .unwrap();
    assert!(
        rotation.unreachable.is_empty(),
        "{:?}",
        rotation.unreachable
    );
    assert_eq!(rotation.grants.len(), hub.member_devices() + 1);
    assert_eq!(
        rotation.link.body["epoch"],
        hub.current_epoch(SUBJECT_MEMBERS) + 1
    );
}

#[test]
fn pending_grants_returns_every_member_device_and_the_escrow_key_and_no_unreachable() {
    for members in [10usize, 50] {
        let hub = v2_hub(members, 2, 4 + members + 3, false);
        let kr = working(&hub);
        let (granted, unreachable) = kr
            .pending_grants(hub.admin.first(), &hub.admin.user, HUB, &[])
            .unwrap();
        assert!(unreachable.is_empty(), "{unreachable:?}");
        // `members` and the responders group hold everyone; `admin` holds the admin only.
        let everyone = hub.member_devices();
        assert_eq!(granted.len(), 2 * (everyone + 1) + (1 + 1));
        assert!(granted
            .iter()
            .any(|g| g.rkind == RecipientKeyKind::Escrow as u8));
    }
}

#[test]
fn a_header_is_re_wrapped_to_its_own_groups_current_epoch() {
    let hub = small();
    let kr = working(&hub);
    let doc = hub.doc("doc-1");
    let admin = hub.purpose(SUBJECT_ADMIN);
    let sealed = kr
        .seal_tier(
            &doc,
            Tier::Summary,
            &[1u8; 180],
            std::slice::from_ref(&admin),
            &[],
        )
        .unwrap();
    let moved = kr
        .rewrap(
            FORMAT,
            &doc,
            Tier::Summary,
            &llamenos_core::sealed::blob_commit(FORMAT, &sealed.blob).unwrap(),
            &sealed.headers[0],
            &admin,
            None,
            None,
        )
        .unwrap();
    assert_eq!(moved.rid, sealed.headers[0].rid);
    let mut again = sealed.clone();
    again.headers = vec![moved];
    kr.open_tier(FORMAT, &doc, Tier::Summary, &again.blob, &again.headers)
        .unwrap();
}

#[test]
fn thread_generations_mint_verify_check_and_adopt() {
    let hub = small();
    let ctx = hub.context();
    let recipients: Vec<_> = [SUBJECT_RESPONDERS, SUBJECT_ADMIN]
        .iter()
        .map(|s| ctx.current_recipient(V2Hub::group_id(s)).unwrap())
        .collect();
    let g1 = thread_key::mint_generation_1(&ctx, "conv-1", FORMAT, &recipients).unwrap();
    assert_eq!(g1.sealed.headers.len(), 2);

    let readers = vec![hub.purpose(SUBJECT_RESPONDERS), hub.purpose(SUBJECT_ADMIN)];
    let mut minter = working(&hub);
    let generation = minter
        .mint_thread(
            hub.admin.first(),
            &hub.admin.user,
            HUB,
            "conv-1",
            2,
            &readers,
        )
        .unwrap();
    assert_eq!(generation.sealed.headers.len(), 2);
    thread_key::verify_record(&ctx, &generation.record, FORMAT).unwrap();
    thread_key::check_reader_set(&generation).unwrap();
    thread_key::check_signer_reads(&ctx, &generation).unwrap();
    let mut adopter = working(&hub);
    assert_eq!(adopter.adopt_thread(HUB, &generation).unwrap(), 2);
}

#[test]
fn the_index_key_wraps_and_opens_against_the_chains_commitment() {
    let hub = v2_hub(10, 2, 40, true);
    let ctx = hub.context();
    let group = V2Hub::group_id(SUBJECT_MEMBERS);
    let key = hub.index_key.expect("a hub with an index commitment");
    let wrap = index_key::wrap_index_key(&ctx, group, 1, 1, &key).unwrap();
    let opened = index_key::open_index_key(&ctx, &wrap, &epoch_secret(group, 1)).unwrap();
    assert_eq!(*opened, key);
}

#[test]
fn load_hub_returns_the_head_and_keeps_the_held_epochs() {
    let hub = v2_hub(10, 2, 470, false);
    for held in [1u64, 30] {
        let mut kr = hub.keyring(&hub.newest_member_epochs(held));
        assert_eq!(kr.held_epochs(HUB).len() as u64, held);
        let head = kr.load_hub(&hub.input).unwrap();
        assert_eq!(head, hub.head());
        // Every held epoch is chain-signed, so none is dropped by the reload.
        assert_eq!(kr.held_epochs(HUB).len() as u64, held);
    }
}

/// The success assertions above are not vacuous: a grant whose secret is not the
/// chain's key for its epoch is refused, so a bench that timed that path would
/// fail these tests.
#[test]
fn a_grant_of_the_wrong_epoch_key_is_refused() {
    let hub = small();
    let ctx = hub.context();
    let group = V2Hub::group_id(SUBJECT_MEMBERS);
    let epoch = hub.current_epoch(SUBJECT_MEMBERS);
    let to = GrantRecipient {
        rkind: RecipientKeyKind::Device as u8,
        rkey: hex::encode(hub.admin.first().kem_pubkey()),
        owner_user: hub.admin.user.clone(),
        puk_generation: 0,
    };
    let wrong = epoch_secret(group, epoch + 1);
    let err = grants::seal_grant(
        &ctx,
        &hub.admin.user,
        &hub.admin.first().signing_key(),
        group,
        epoch as u32,
        &wrong,
        &to,
    )
    .unwrap_err();
    assert_eq!(err.code(), "grant_pk_mismatch");
    let _ = GroupRef {
        group: None,
        kind: None,
        subject: None,
    };
}
