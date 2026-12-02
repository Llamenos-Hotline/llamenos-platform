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
//! Merkle root (F6) — #3007 is a draft and nothing in `src/` implements them; and
//! HPKE X-Wing seal/open, which waits for format-2 records (#2961). Until then
//! the X-Wing rows are the KEM operations an X-Wing HPKE seal and open are made
//! of (`xwing_encapsulate`, `xwing_decapsulate`), measured through the crate's
//! own `device_keys::xwing_decapsulation_key`.

mod common;

use std::hint::black_box;

use gungraun::{library_benchmark, library_benchmark_group, main};
use llamenos_core::case_record::{self, CasePurpose, EncryptedCaseCiphertext};
use llamenos_core::device_keys::{
    sign_bytes, verify_signature, xwing_decapsulation_key, xwing_public_key,
};
use llamenos_core::hpke_envelope::HpkeEnvelope;
use llamenos_core::hub_chain::{verify_hub_chain, HubChainInput};
use llamenos_core::shape::{self, Shape};
use llamenos_core::sigchain::{verify_sigchain, SigchainLink};
use llamenos_core::{padding, sframe};
use sha2::{Digest, Sha256};
use x_wing::{Ciphertext, Decapsulate, DecapsulationKey, EncapsulationKey};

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
    black_box(padding::pad_to_bucket(&plaintext));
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

main!(
    setup = assert_production_kdf();
    library_benchmark_groups = primitives, chains, records
);
