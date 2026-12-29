//! Instruction counts under callgrind (gungraun): the PR GATE of the
//! performance measurement (#3014 stage 2, spec §3.1, §4.2).
//!
//! An instruction count is deterministic where wall clock is not (two runs of
//! the same bench differed by up to 7%), so it is the only crate metric that can
//! fail a pull request. `scripts/bench-gate.ts` runs this target and compares
//! every count with `benches/instructions.snapshot`.
//!
//! Every row of spec §3.1 is here except Argon2id, which spec §4.2 leaves to the
//! `test-kdf` release guard in `kdf_params.rs` plus this target's production
//! assert: under callgrind a single unlock takes minutes. Argon2id is measured
//! in `wall_clock.rs`.
//!
//! Each benchmark's fixture is built in its `setup`, which callgrind does not
//! count; only the function body is measured.
//!
//! Spec §3.1 rows with no crate code to measure yet (so no row here, and no
//! snapshot line): file STREAM seal/open per segment (F2) and the ciphertext
//! Merkle root (F6) — #3007 is a draft and nothing in `src/` implements them.
//! The bare X-Wing rows are the KEM operations under a format-2 seal and open
//! (`xwing_encapsulate`, `xwing_decapsulate`), measured through the crate's own
//! `device_keys::xwing_decapsulation_key`; group `v2` measures the format-2 seal,
//! open, grant, re-wrap and thread-key operations themselves (#3386).

mod common;

use std::hint::black_box;

use gungraun::{library_benchmark, library_benchmark_group, main};
use llamenos_core::bench_seams;
use llamenos_core::case_record::{self, CasePurpose, EncryptedCaseCiphertext};
use llamenos_core::device_keys::{
    sign_bytes, verify_signature, xwing_decapsulation_key, xwing_public_key,
};
use llamenos_core::grants::{self, Grant};
use llamenos_core::group_keys::{GroupRef, Keyring};
use llamenos_core::hpke_envelope::HpkeEnvelope;
use llamenos_core::hub_chain::{verify_hub_chain, ChainHead, HubChainInput};
use llamenos_core::hub_context::HubContext;
use llamenos_core::index_key::{self, IndexKeyWrap};
use llamenos_core::sealed::{self, DocRef, Header, ReaderSecret, Recipient, SealedTier, Tier};
use llamenos_core::shape::{self, Shape};
use llamenos_core::sigchain::{verify_sigchain, SigchainLink};
use llamenos_core::thread_key::{self, Generation};
use llamenos_core::{padding, sframe};
use rand_chacha::rand_core::SeedableRng;
use rand_chacha::ChaCha20Rng;
use sha2::{Digest, Sha256};
use x_wing::{Ciphertext, Decapsulate, DecapsulationKey, EncapsulationKey};

use common::v2::{
    device_n, epoch_secret, v2_hub, V2Hub, FORMAT, HUB, SUBJECT_ADMIN, SUBJECT_MEMBERS,
    SUBJECT_RESPONDERS,
};
use common::{
    assert_production_kdf, bytes, device, hub_chain, sealed_summaries, sigchain,
    signing_pubkey_hex, text, x25519_pubkey_hex, Readers,
};

/// A fixed 64 bytes of encapsulation randomness: the X-Wing benches measure the
/// operation, not the RNG, and callgrind needs the same work on every run.
const ENCAPSULATION_RANDOMNESS: [u8; 64] = [0x5a; 64];

// ── HPKE, X25519: seal / open a 32-byte DEK ──────────────────────────

fn hpke_seal_setup() -> (String, [u8; 32]) {
    assert_production_kdf();
    (x25519_pubkey_hex(&device(3)), [7u8; 32])
}

fn hpke_open_setup() -> ([u8; 32], HpkeEnvelope) {
    assert_production_kdf();
    let d = device(3);
    let env = shape::seal_to(&x25519_pubkey_hex(&d), Shape::NoteKey, &[], &[7u8; 32])
        .expect("seal fixture");
    (d.encryption_seed, env)
}

#[library_benchmark]
#[bench::dek(setup = hpke_seal_setup)]
fn hpke_x25519_seal_dek(input: (String, [u8; 32])) -> HpkeEnvelope {
    let (pk, key) = input;
    black_box(shape::seal_to(&pk, Shape::NoteKey, &[], &key).expect("seal"))
}

#[library_benchmark]
#[bench::dek(setup = hpke_open_setup)]
fn hpke_x25519_open_dek(input: ([u8; 32], HpkeEnvelope)) {
    let (sk, env) = input;
    black_box(shape::open_key_from(&sk, Shape::NoteKey, &[], &env).expect("open"));
}

// ── X-Wing (the KEM under crypto_format 2) ───────────────────────────

fn xwing_seed_setup() -> [u8; 32] {
    assert_production_kdf();
    [0x11; 32]
}

fn xwing_encapsulate_setup() -> EncapsulationKey {
    assert_production_kdf();
    EncapsulationKey::try_from(xwing_public_key(&[0x11; 32]).as_slice()).expect("encapsulation key")
}

fn xwing_decapsulate_setup() -> (DecapsulationKey, Ciphertext) {
    assert_production_kdf();
    let dk = xwing_decapsulation_key(&[0x11; 32]);
    let (ct, _) =
        xwing_encapsulate_setup().encapsulate_deterministic(&ENCAPSULATION_RANDOMNESS.into());
    (dk, ct)
}

// D16 check 4: the public key a grant's secret must reproduce, derived on every
// grant open.
#[library_benchmark]
#[bench::seed(setup = xwing_seed_setup)]
fn xwing_keygen_from_seed(seed: [u8; 32]) -> Vec<u8> {
    black_box(xwing_public_key(&seed))
}

#[library_benchmark]
#[bench::dek(setup = xwing_encapsulate_setup)]
fn xwing_encapsulate(ek: EncapsulationKey) {
    black_box(ek.encapsulate_deterministic(&ENCAPSULATION_RANDOMNESS.into()));
}

#[library_benchmark]
#[bench::dek(setup = xwing_decapsulate_setup)]
fn xwing_decapsulate(input: (DecapsulationKey, Ciphertext)) {
    let (dk, ct) = input;
    black_box(dk.decapsulate(&ct));
}

// ── AES-256-GCM, per KiB: 1 KiB, 64 KiB, 1 MiB ───────────────────────

fn aead_seal_setup(len: usize) -> Vec<u8> {
    assert_production_kdf();
    bytes(len)
}

fn aead_open_setup(len: usize) -> (Vec<u8>, [u8; 32]) {
    assert_production_kdf();
    let sealed = shape::content_seal(Shape::NoteKey, &bytes(len)).expect("seal fixture");
    (sealed.packed, *sealed.key)
}

#[library_benchmark]
#[bench::kib_1(args = (1024), setup = aead_seal_setup)]
#[bench::kib_64(args = (64 * 1024), setup = aead_seal_setup)]
#[bench::mib_1(args = (1024 * 1024), setup = aead_seal_setup)]
fn aes256gcm_seal(plaintext: Vec<u8>) {
    black_box(shape::content_seal(Shape::NoteKey, &plaintext).expect("seal"));
}

#[library_benchmark]
#[bench::kib_1(args = (1024), setup = aead_open_setup)]
#[bench::kib_64(args = (64 * 1024), setup = aead_open_setup)]
#[bench::mib_1(args = (1024 * 1024), setup = aead_open_setup)]
fn aes256gcm_open(input: (Vec<u8>, [u8; 32])) {
    let (packed, key) = input;
    black_box(shape::content_open(Shape::NoteKey, &packed, &key).expect("open"));
}

// ── Ed25519 ──────────────────────────────────────────────────────────

fn sign_setup() -> llamenos_core::device_keys::DeviceSecrets {
    assert_production_kdf();
    device(4)
}

fn verify_setup() -> (Vec<u8>, Vec<u8>, String) {
    assert_production_kdf();
    let d = device(4);
    let msg = bytes(32);
    (sign_bytes(&d, &msg), msg, signing_pubkey_hex(&d))
}

#[library_benchmark]
#[bench::msg32(setup = sign_setup)]
fn ed25519_sign(d: llamenos_core::device_keys::DeviceSecrets) {
    black_box(sign_bytes(&d, &[0x33; 32]));
}

#[library_benchmark]
#[bench::msg32(setup = verify_setup)]
fn ed25519_verify(input: (Vec<u8>, Vec<u8>, String)) {
    let (sig, msg, pk) = input;
    black_box(verify_signature(&msg, &sig, &pk).expect("verify"));
}

// ── HKDF-SHA256, SHA-256 per MiB, padding ────────────────────────────

fn hkdf_setup() -> [u8; 32] {
    assert_production_kdf();
    [0x21; 32]
}

// `derive_sframe_send_key` is one HKDF-SHA256 extract and expand to 32 bytes.
#[library_benchmark]
#[bench::expand32(setup = hkdf_setup)]
fn hkdf_sha256_expand32(base: [u8; 32]) {
    black_box(sframe::derive_sframe_send_key(&base, 3));
}

fn sha256_setup() -> Vec<u8> {
    assert_production_kdf();
    bytes(1024 * 1024)
}

#[library_benchmark]
#[bench::mib_1(setup = sha256_setup)]
fn sha256_1mib(data: Vec<u8>) {
    black_box(Sha256::digest(&data));
}

fn padding_setup() -> Vec<u8> {
    assert_production_kdf();
    bytes(1400)
}

#[library_benchmark]
#[bench::bytes_1400(setup = padding_setup)]
fn pad_to_bucket(plaintext: Vec<u8>) {
    black_box(padding::pad_to_bucket(&plaintext).unwrap());
}

// ── Chains ───────────────────────────────────────────────────────────

fn sigchain_setup(n: usize) -> Vec<SigchainLink> {
    assert_production_kdf();
    sigchain(n)
}

// User sigchain verify: every link's hash, signature and linkage, plus the
// genesis device's X-Wing possession signature.
#[library_benchmark]
#[bench::links_10(args = (10), setup = sigchain_setup)]
#[bench::links_100(args = (100), setup = sigchain_setup)]
#[bench::links_1000(args = (1000), setup = sigchain_setup)]
fn sigchain_verify(links: Vec<SigchainLink>) {
    black_box(verify_sigchain(&links).expect("verify sigchain"));
}

fn hub_chain_setup(n: usize) -> HubChainInput {
    assert_production_kdf();
    hub_chain(n)
}

// Hub chain verify from genesis. 470 links is the spec's "1 year" figure.
#[library_benchmark]
#[bench::links_100(args = (100), setup = hub_chain_setup)]
#[bench::links_470(args = (470), setup = hub_chain_setup)]
#[bench::links_1000(args = (1000), setup = hub_chain_setup)]
fn hub_chain_verify(input: HubChainInput) {
    black_box(verify_hub_chain(&input).expect("verify hub chain"));
}

// ── Open N sealed records (a list view) ──────────────────────────────

fn open_list_setup(n: usize) -> (Readers, Vec<EncryptedCaseCiphertext>) {
    assert_production_kdf();
    sealed_summaries(n, 180)
}

// A list of case summaries opened one after another, as a client does today.
#[library_benchmark]
#[bench::records_50(args = (50), setup = open_list_setup)]
#[bench::records_500(args = (500), setup = open_list_setup)]
fn open_case_summaries(input: (Readers, Vec<EncryptedCaseCiphertext>)) {
    let (readers, sealed) = input;
    for s in &sealed {
        black_box(
            case_record::open(
                CasePurpose::Summary,
                &s.encrypted_content,
                &s.reader_envelopes,
                &readers.pubkeys[0],
                &readers.secret_hex,
            )
            .expect("open summary"),
        );
    }
}

fn seal_case_setup() -> (Readers, String) {
    assert_production_kdf();
    (common::readers(), text(1400))
}

#[library_benchmark]
#[bench::fields_1400_two_readers(setup = seal_case_setup)]
fn seal_case_fields(input: (Readers, String)) {
    let (readers, pt) = input;
    black_box(case_record::seal(CasePurpose::Fields, &pt, &readers.pubkeys).expect("seal"));
}

library_benchmark_group!(
    name = primitives;
    benchmarks =
        hpke_x25519_seal_dek,
        hpke_x25519_open_dek,
        xwing_keygen_from_seed,
        xwing_encapsulate,
        xwing_decapsulate,
        aes256gcm_seal,
        aes256gcm_open,
        ed25519_sign,
        ed25519_verify,
        hkdf_sha256_expand32,
        sha256_1mib,
        pad_to_bucket
);

library_benchmark_group!(
    name = chains;
    benchmarks = sigchain_verify, hub_chain_verify
);

library_benchmark_group!(
    name = records;
    benchmarks = open_case_summaries, seal_case_fields
);

// ── Format 2: reader groups (#3386) ──────────────────────────────────
//
// The operations of #3247 (grants, headers, thread keys) and of its follow-ups
// #4034 (re-wrap) and #4044 (the signed reader set), on a hub the crate itself
// accepts (`common::v2`). They are the BEFORE numbers for C1 (#3280: X-Wing
// decapsulation under a reader-group open, `v2::open_tier` and
// `v2::keyring_open_tier`) and C3 (#3282: opening a list, `v2::keyring_open_list`).

/// The default hub: 10 members of 2 devices each, 40 links.
const MEMBERS: usize = 10;
const DEVICES: usize = 2;
const LINKS: usize = 40;

fn small_hub() -> V2Hub {
    v2_hub(MEMBERS, DEVICES, LINKS, false)
}

/// A head that is not any chain's: `sealed::seal_tier` binds whatever head it
/// is given, so the primitive rows need no chain.
fn fixed_head() -> ChainHead {
    ChainHead {
        seq: 40,
        hash: "ab".repeat(32),
    }
}

/// `n` reader groups with fixed keys, for the primitive seal.
fn fixed_recipients(n: usize) -> Vec<Recipient> {
    (0..n)
        .map(|i| {
            let sk = epoch_secret(&format!("{i:032x}"), 1);
            Recipient {
                hk: sealed::HeaderKind::Group as u8,
                rid: format!("{i:032x}"),
                epoch: 1,
                format: FORMAT,
                pk: llamenos_core::kem::pk_hex_from_sk(FORMAT, &sk).expect("pk"),
            }
        })
        .collect()
}

fn summary_doc() -> DocRef {
    DocRef {
        hub: HUB.into(),
        type_ref: "case".into(),
        doc: "doc-1".into(),
        schema_version: 1,
        thread: None,
    }
}

fn seal_tier_setup(n: usize) -> (DocRef, Vec<u8>, Vec<Recipient>) {
    assert_production_kdf();
    (summary_doc(), bytes(180), fixed_recipients(n))
}

// A 180-byte summary sealed to N group epochs (8 is the per-tier cap).
#[library_benchmark]
#[bench::summary_180b_recipients_1(args = (1), setup = seal_tier_setup)]
#[bench::summary_180b_recipients_4(args = (4), setup = seal_tier_setup)]
#[bench::summary_180b_recipients_8(args = (8), setup = seal_tier_setup)]
fn seal_tier(input: (DocRef, Vec<u8>, Vec<Recipient>)) -> SealedTier {
    let (doc, pt, recipients) = input;
    black_box(
        sealed::seal_tier(FORMAT, &doc, Tier::Summary, &pt, &recipients, &fixed_head())
            .expect("seal tier"),
    )
}

fn open_tier_setup() -> (DocRef, SealedTier, [u8; 32]) {
    assert_production_kdf();
    let doc = summary_doc();
    let recipients = fixed_recipients(1);
    let sealed = sealed::seal_tier(
        FORMAT,
        &doc,
        Tier::Summary,
        &bytes(180),
        &recipients,
        &fixed_head(),
    )
    .expect("seal fixture");
    (doc, sealed, epoch_secret(&recipients[0].rid, 1))
}

// One X-Wing decapsulation, the AEAD and the unpad: what C1 changes.
#[library_benchmark]
#[bench::summary_180b(setup = open_tier_setup)]
fn open_tier(input: (DocRef, SealedTier, [u8; 32])) -> Vec<u8> {
    let (doc, sealed, sk) = input;
    black_box(
        sealed::open_tier(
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
        .expect("open tier")
        .to_vec(),
    )
}

/// The admin's keyring on `hub`, holding the current epoch of every group.
fn working_keyring(hub: &V2Hub) -> Keyring {
    hub.keyring(&hub.working_set())
}

fn both_groups(hub: &V2Hub) -> Vec<GroupRef> {
    vec![hub.purpose(SUBJECT_ADMIN), hub.purpose(SUBJECT_MEMBERS)]
}

fn seal_to_both(hub: &V2Hub, kr: &Keyring, doc: &DocRef) -> SealedTier {
    kr.seal_tier(doc, Tier::Summary, &bytes(180), &both_groups(hub), &[])
        .expect("seal fixture")
}

fn keyring_open_tier_setup() -> (Keyring, DocRef, SealedTier) {
    assert_production_kdf();
    let hub = small_hub();
    let kr = working_keyring(&hub);
    let doc = hub.doc("doc-1");
    let sealed = seal_to_both(&hub, &kr, &doc);
    (kr, doc, sealed)
}

// `Keyring::open_tier`: the first header this device holds a secret for, with
// the fork check on the writer's head.
#[library_benchmark]
#[bench::summary_180b(setup = keyring_open_tier_setup)]
fn keyring_open_tier(input: (Keyring, DocRef, SealedTier)) -> Vec<u8> {
    let (kr, doc, sealed) = input;
    black_box(
        kr.open_tier(FORMAT, &doc, Tier::Summary, &sealed.blob, &sealed.headers)
            .expect("open tier")
            .to_vec(),
    )
}

fn keyring_open_list_setup(n: usize) -> (Keyring, Vec<(DocRef, SealedTier)>) {
    assert_production_kdf();
    let hub = small_hub();
    let kr = working_keyring(&hub);
    let tiers = (0..n)
        .map(|i| {
            let doc = hub.doc(&format!("doc-{i}"));
            let sealed = seal_to_both(&hub, &kr, &doc);
            (doc, sealed)
        })
        .collect();
    (kr, tiers)
}

// N tiers opened one after another: today's client shape, before C3 batches it.
#[library_benchmark]
#[bench::records_50(args = (50), setup = keyring_open_list_setup)]
#[bench::records_100(args = (100), setup = keyring_open_list_setup)]
fn keyring_open_list(input: (Keyring, Vec<(DocRef, SealedTier)>)) {
    let (kr, tiers) = input;
    for (doc, sealed) in &tiers {
        black_box(
            kr.open_tier(FORMAT, doc, Tier::Summary, &sealed.blob, &sealed.headers)
                .expect("open tier"),
        );
    }
}

fn grant_setup() -> (HubContext, Grant, DeviceSecretsBox) {
    assert_production_kdf();
    let hub = small_hub();
    let epoch = hub.current_epoch(SUBJECT_MEMBERS);
    let grant = hub.grant(
        &hub.context(),
        V2Hub::group_id(SUBJECT_MEMBERS),
        epoch,
        &hub.admin.first().kem_pubkey(),
    );
    // A context that has answered nothing yet: the first grant a client opens.
    (hub.context(), grant, DeviceSecretsBox(device_n(1)))
}

/// `DeviceSecrets` is neither `Clone` nor `Debug`; the setup hands the bench the
/// one device it needs.
struct DeviceSecretsBox(llamenos_core::device_keys::DeviceSecrets);

fn seal_grant_setup() -> (HubContext, V2Hub) {
    assert_production_kdf();
    let hub = small_hub();
    (hub.context(), hub)
}

#[library_benchmark]
#[bench::device(setup = seal_grant_setup)]
fn seal_grant(input: (HubContext, V2Hub)) -> Grant {
    let (ctx, hub) = input;
    black_box(hub.grant(
        &ctx,
        V2Hub::group_id(SUBJECT_MEMBERS),
        hub.current_epoch(SUBJECT_MEMBERS),
        &hub.admin.first().kem_pubkey(),
    ))
}

// The server's checks 1–3 before it stores a grant.
#[library_benchmark]
#[bench::device(setup = grant_setup)]
fn verify_grant(input: (HubContext, Grant, DeviceSecretsBox)) {
    let (ctx, grant, _) = input;
    grants::verify_grant(&ctx, &grant).expect("verify grant");
}

// All four checks, the public-from-secret one included.
#[library_benchmark]
#[bench::device(setup = grant_setup)]
fn open_grant(input: (HubContext, Grant, DeviceSecretsBox)) -> [u8; 32] {
    let (ctx, grant, device) = input;
    black_box(*grants::open_grant(&ctx, &grant, &device.0.kem_seed).expect("open grant"))
}

fn adopt_setup(n: u64) -> (Keyring, Vec<Grant>, DeviceSecretsBox) {
    assert_production_kdf();
    let hub = v2_hub(MEMBERS, DEVICES, 100, false);
    let mut kr = Keyring::new();
    kr.load_hub(&hub.input).expect("load fixture hub");
    let grants = hub.grants_for_admin(&hub.newest_member_epochs(n));
    (kr, grants, DeviceSecretsBox(device_n(1)))
}

// G grants addressed to this device, all four checks on each.
#[library_benchmark]
#[bench::grants_1(args = (1), setup = adopt_setup)]
#[bench::grants_50(args = (50), setup = adopt_setup)]
fn adopt_grants(input: (Keyring, Vec<Grant>, DeviceSecretsBox)) -> usize {
    let (mut kr, grants, device) = input;
    let (adopted, alerts) = kr
        .adopt_grants(&device.0, HUB, &grants)
        .expect("adopt grants");
    black_box(adopted.len() + alerts.len())
}

fn rotate_setup() -> (Keyring, V2Hub) {
    assert_production_kdf();
    let hub = small_hub();
    (working_keyring(&hub), hub)
}

// A fresh epoch key, a signed `group_epoch` link, the extended chain verified,
// and the epoch's grants to every member device and the escrow key.
#[library_benchmark]
#[bench::purpose(setup = rotate_setup)]
fn rotate_group(input: (Keyring, V2Hub)) -> usize {
    let (mut kr, hub) = input;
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
        .expect("rotate group");
    black_box(rotation.grants.len())
}

fn pending_setup(members: usize) -> (Keyring, V2Hub) {
    assert_production_kdf();
    let hub = v2_hub(members, DEVICES, 4 + members + 3, false);
    (working_keyring(&hub), hub)
}

// The re-grant job with nothing granted yet: every held epoch to every member
// device and the escrow key.
#[library_benchmark]
#[bench::members_10_devices_2(args = (10), setup = pending_setup)]
#[bench::members_50_devices_2(args = (50), setup = pending_setup)]
fn pending_grants(input: (Keyring, V2Hub)) -> usize {
    let (kr, hub) = input;
    let (granted, unreachable) = kr
        .pending_grants(hub.admin.first(), &hub.admin.user, HUB, &[])
        .expect("pending grants");
    black_box(granted.len() + unreachable.len())
}

fn rewrap_setup() -> (Keyring, DocRef, String, Header, GroupRef) {
    assert_production_kdf();
    let hub = small_hub();
    let kr = working_keyring(&hub);
    let doc = hub.doc("doc-1");
    let sealed = kr
        .seal_tier(
            &doc,
            Tier::Summary,
            &bytes(180),
            &[hub.purpose(SUBJECT_ADMIN)],
            &[],
        )
        .expect("seal fixture");
    let commit = sealed::blob_commit(FORMAT, &sealed.blob).expect("commit");
    let header = sealed.headers[0].clone();
    let to = hub.purpose(SUBJECT_ADMIN);
    (kr, doc, commit, header, to)
}

// One decapsulation and one encapsulation: a header moved to its group's
// current epoch.
#[library_benchmark]
#[bench::one(setup = rewrap_setup)]
fn rewrap_header(input: (Keyring, DocRef, String, Header, GroupRef)) -> Header {
    let (kr, doc, commit, header, to) = input;
    black_box(
        kr.rewrap(
            FORMAT,
            &doc,
            Tier::Summary,
            &commit,
            &header,
            &to,
            None,
            None,
        )
        .expect("rewrap"),
    )
}

fn thread_readers(hub: &V2Hub) -> Vec<GroupRef> {
    vec![hub.purpose(SUBJECT_RESPONDERS), hub.purpose(SUBJECT_ADMIN)]
}

/// A fixed-seed RNG for the thread-key mints. A mint draws a fresh keypair, and under
/// `OsRng` that moved the three thread rows by ~0.3% run to run; seeded, the same
/// instructions run every time. The seam is `llamenos_core::bench_seams` (feature
/// `bench-seams`): the production `*_with_rng` mint, nothing else.
fn mint_rng() -> ChaCha20Rng {
    ChaCha20Rng::seed_from_u64(0x7468_7265_6164)
}

fn mint_server_setup() -> (HubContext, Vec<Recipient>, ChaCha20Rng) {
    assert_production_kdf();
    let hub = small_hub();
    let ctx = hub.context();
    let recipients = [SUBJECT_RESPONDERS, SUBJECT_ADMIN]
        .iter()
        .map(|s| {
            ctx.current_recipient(V2Hub::group_id(s))
                .expect("recipient")
        })
        .collect();
    (ctx, recipients, mint_rng())
}

// The server's generation 1: no signature, sealed in one call.
#[library_benchmark]
#[bench::server(setup = mint_server_setup)]
fn thread_mint_generation_1(input: (HubContext, Vec<Recipient>, ChaCha20Rng)) -> SealedTier {
    let (ctx, recipients, mut rng) = input;
    black_box(
        bench_seams::mint_generation_1(&ctx, "conv-1", FORMAT, &recipients, &mut rng)
            .expect("mint generation 1")
            .sealed,
    )
}

fn thread_mint_setup() -> (Keyring, V2Hub, ChaCha20Rng) {
    assert_production_kdf();
    let hub = small_hub();
    (working_keyring(&hub), hub, mint_rng())
}

#[library_benchmark]
#[bench::gen_2(setup = thread_mint_setup)]
fn thread_mint(input: (Keyring, V2Hub, ChaCha20Rng)) -> Generation {
    let (mut kr, hub, mut rng) = input;
    black_box(
        bench_seams::mint_thread(
            &mut kr,
            hub.admin.first(),
            &hub.admin.user,
            HUB,
            "conv-1",
            2,
            &thread_readers(&hub),
            &mut rng,
        )
        .expect("mint thread"),
    )
}

/// A generation 2 minted by one keyring, and a second keyring of the same
/// admin that has not adopted it.
fn minted_generation() -> (Keyring, HubContext, Generation) {
    let hub = small_hub();
    let mut minter = working_keyring(&hub);
    let generation = bench_seams::mint_thread(
        &mut minter,
        hub.admin.first(),
        &hub.admin.user,
        HUB,
        "conv-1",
        2,
        &thread_readers(&hub),
        &mut mint_rng(),
    )
    .expect("mint fixture");
    (working_keyring(&hub), hub.context(), generation)
}

fn thread_adopt_setup() -> (Keyring, Generation) {
    assert_production_kdf();
    let (kr, _, generation) = minted_generation();
    (kr, generation)
}

// Verify the record, check the signed reader set and the signer's standing
// (#4044), then open the secret with a held epoch.
#[library_benchmark]
#[bench::gen_2(setup = thread_adopt_setup)]
fn thread_adopt(input: (Keyring, Generation)) -> u32 {
    let (mut kr, generation) = input;
    black_box(kr.adopt_thread(HUB, &generation).expect("adopt thread"))
}

fn thread_check_setup() -> (HubContext, Generation) {
    assert_production_kdf();
    let (_, ctx, generation) = minted_generation();
    (ctx, generation)
}

#[library_benchmark]
#[bench::gen_2(setup = thread_check_setup)]
fn thread_verify_record(input: (HubContext, Generation)) {
    let (ctx, generation) = input;
    thread_key::verify_record(&ctx, &generation.record, FORMAT).expect("verify record");
}

// #4044: every header lies inside the record's signed reader set.
#[library_benchmark]
#[bench::gen_2(setup = thread_check_setup)]
fn thread_check_reader_set(input: (HubContext, Generation)) {
    let (_, generation) = input;
    thread_key::check_reader_set(&generation).expect("reader set");
}

// #4044: the signer was a member of a group the signed set names.
#[library_benchmark]
#[bench::gen_2(setup = thread_check_setup)]
fn thread_check_signer_reads(input: (HubContext, Generation)) {
    let (ctx, generation) = input;
    thread_key::check_signer_reads(&ctx, &generation).expect("signer reads");
}

fn index_hub() -> V2Hub {
    v2_hub(MEMBERS, DEVICES, LINKS, true)
}

fn index_wrap_setup() -> (HubContext, [u8; 32]) {
    assert_production_kdf();
    let hub = index_hub();
    (hub.context(), hub.index_key.expect("index key"))
}

fn index_open_setup() -> (HubContext, IndexKeyWrap, [u8; 32]) {
    assert_production_kdf();
    let hub = index_hub();
    let ctx = hub.context();
    let wrap = index_key::wrap_index_key(
        &ctx,
        V2Hub::group_id(SUBJECT_MEMBERS),
        1,
        1,
        &hub.index_key.expect("index key"),
    )
    .expect("wrap fixture");
    (ctx, wrap, epoch_secret(V2Hub::group_id(SUBJECT_MEMBERS), 1))
}

#[library_benchmark]
#[bench::v1(setup = index_wrap_setup)]
fn index_key_wrap(input: (HubContext, [u8; 32])) -> IndexKeyWrap {
    let (ctx, key) = input;
    black_box(
        index_key::wrap_index_key(&ctx, V2Hub::group_id(SUBJECT_MEMBERS), 1, 1, &key)
            .expect("wrap index key"),
    )
}

// Open, then the commitment check against the chain.
#[library_benchmark]
#[bench::v1(setup = index_open_setup)]
fn index_key_open(input: (HubContext, IndexKeyWrap, [u8; 32])) -> [u8; 32] {
    let (ctx, wrap, sk) = input;
    black_box(*index_key::open_index_key(&ctx, &wrap, &sk).expect("open index key"))
}

fn load_hub_setup(held: u64) -> (Keyring, HubChainInput) {
    assert_production_kdf();
    let hub = v2_hub(MEMBERS, DEVICES, 470, false);
    (hub.keyring(&hub.newest_member_epochs(held)), hub.input)
}

// A client reloading a year-old hub: the full chain verify, the head check
// against the one held, and the key check of every held epoch.
#[library_benchmark]
#[bench::links_470_epochs_1(args = (1), setup = load_hub_setup)]
#[bench::links_470_epochs_30(args = (30), setup = load_hub_setup)]
fn load_hub(input: (Keyring, HubChainInput)) -> ChainHead {
    let (mut kr, chain) = input;
    black_box(kr.load_hub(&chain).expect("load hub"))
}

library_benchmark_group!(
    name = v2;
    benchmarks =
        seal_tier,
        open_tier,
        keyring_open_tier,
        keyring_open_list,
        seal_grant,
        verify_grant,
        open_grant,
        adopt_grants,
        rotate_group,
        pending_grants,
        rewrap_header,
        thread_mint_generation_1,
        thread_mint,
        thread_adopt,
        thread_verify_record,
        thread_check_reader_set,
        thread_check_signer_reads,
        index_key_wrap,
        index_key_open,
        load_hub
);

main!(
    setup = assert_production_kdf();
    library_benchmark_groups = primitives, chains, records, v2
);
