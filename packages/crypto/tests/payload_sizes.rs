//! Payload sizes on the wire, per record type: a PR gate (#3014 stage 2, spec
//! §3.4, §4.2).
//!
//! A size is deterministic, so it can gate where a timing cannot. Every shape
//! below is built through the crate's public API at a fixed plaintext length and
//! serialised exactly as a host sends it (`serde_json` of the crate's wire
//! struct). The byte count of each is compared with
//! `packages/protocol/payload-sizes.snapshot`; a PR that changes a size must
//! change that file, so the diff is reviewed. It is the `label-registry.wire.snapshot`
//! pattern, and the same rule: the diff is the review.
//!
//!   cargo test --manifest-path packages/crypto/Cargo.toml --test payload_sizes
//!
//! Intentional change, after reading the diff it prints:
//!
//!   UPDATE_PAYLOAD_SIZES=1 cargo test --manifest-path packages/crypto/Cargo.toml --test payload_sizes
//!
//! ## Which suite each column is
//!
//! * `x25519` is crypto_format 1, the format the crate seals today.
//! * `xwing` is crypto_format 2 (D16). The crate does not yet seal a record to
//!   an X-Wing key (the v2 header and shape API are #2961 / #2974), so for a
//!   record shape the `xwing` figure is a **model**: the same wire struct with
//!   every HPKE `enc` replaced by a REAL X-Wing ciphertext from `x-wing` under
//!   the crate's own device key (1 120 bytes instead of 32). Its source column
//!   says `model`. Where the crate already builds the X-Wing shape itself (a
//!   sigchain genesis, a hub-chain link), the source is `built`. When format-2
//!   sealing lands, the model rows become `built` rows in the same PR as the
//!   code, and the diff shows exactly what the real shape costs.
//!
//! Not in the snapshot because the crate cannot build them yet: the v2 header,
//! grant row and thread-key record (#2961), and the file segment (F2, #3007:
//! 1 MiB + 16 B, arithmetic).

#[path = "../benches/common/mod.rs"]
mod common;

use std::fmt::Write as _;

use llamenos_core::case_record::{self, CasePurpose};
use llamenos_core::device_keys::xwing_public_key;
use llamenos_core::encryption::{encrypt_note, seal_record_for_readers, RecordReader};
use llamenos_core::LABEL_MESSAGE;
use serde::Serialize;
use serde_json::Value;
use x_wing::EncapsulationKey;

const SNAPSHOT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../protocol/payload-sizes.snapshot"
);

/// How the `xwing` figure of a row was obtained.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    /// The crate builds this shape under X-Wing itself.
    Built,
    /// The crate builds the format-1 shape; every `enc` is swapped for a real X-Wing ciphertext.
    Model,
}

struct Row {
    name: &'static str,
    x25519: Option<usize>,
    xwing: Option<usize>,
    source: Source,
}

fn json_len<T: Serialize>(value: &T) -> usize {
    serde_json::to_vec(value).expect("serialise").len()
}

/// A real X-Wing ciphertext, as lowercase hex (1 120 bytes → 2 240 chars).
fn xwing_enc_hex() -> String {
    let ek = EncapsulationKey::try_from(xwing_public_key(&[0x11; 32]).as_slice()).expect("ek");
    let (ct, _shared) = ek.encapsulate_deterministic(&[0x5a; 64].into());
    hex::encode(ct)
}

/// Replace the `enc` of every HPKE envelope inside `value` with an X-Wing one.
fn with_xwing_envelopes(value: &mut Value, enc: &str) {
    match value {
        Value::Object(map) => {
            if map.get("enc").is_some_and(Value::is_string)
                && map.get("ct").is_some_and(Value::is_string)
            {
                map.insert("enc".into(), Value::String(enc.to_string()));
            }
            for v in map.values_mut() {
                with_xwing_envelopes(v, enc);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| with_xwing_envelopes(v, enc)),
        _ => {}
    }
}

/// A record shape: its X25519 size as built, and its modelled X-Wing size.
fn record(name: &'static str, value: &impl Serialize, enc: &str) -> Row {
    let mut v = serde_json::to_value(value).expect("to value");
    let x25519 = serde_json::to_vec(&v).expect("serialise").len();
    with_xwing_envelopes(&mut v, enc);
    Row {
        name,
        x25519: Some(x25519),
        xwing: Some(serde_json::to_vec(&v).expect("serialise").len()),
        source: Source::Model,
    }
}

fn rows() -> Vec<Row> {
    let enc = xwing_enc_hex();
    let r = common::readers();
    let mut rows = Vec::new();

    // One reader's envelope: the unit every other record multiplies.
    let message_reader = RecordReader {
        address: r.pubkeys[0].clone(),
        encryption_pubkey: r.pubkeys[0].clone(),
    };
    let one = seal_record_for_readers(b"x", std::slice::from_ref(&message_reader), LABEL_MESSAGE)
        .expect("seal");
    rows.push(record(
        "envelope.one_reader",
        &one.reader_envelopes[0],
        &enc,
    ));

    // Case record (§3.4): three tiers, two readers.
    for (name, purpose, len) in [
        (
            "case_record.summary_180B.2_readers",
            CasePurpose::Summary,
            180,
        ),
        (
            "case_record.fields_1400B.2_readers",
            CasePurpose::Fields,
            1400,
        ),
        (
            "case_record.comment_250B.2_readers",
            CasePurpose::Comment,
            250,
        ),
    ] {
        let sealed = case_record::seal(purpose, &common::text(len), &r.pubkeys).expect("seal");
        rows.push(record(name, &sealed, &enc));
    }
    let tiers: Vec<_> = [
        (CasePurpose::Summary, 180),
        (CasePurpose::Fields, 1400),
        (CasePurpose::Comment, 250),
    ]
    .iter()
    .map(|(p, len)| case_record::seal(*p, &common::text(*len), &r.pubkeys).expect("seal"))
    .collect();
    rows.push(record("case_record.3_tiers.2_readers", &tiers, &enc));

    // Message: one tier of 300 bytes, two readers.
    let readers: Vec<RecordReader> = r
        .pubkeys
        .iter()
        .map(|pk| RecordReader {
            address: pk.clone(),
            encryption_pubkey: pk.clone(),
        })
        .collect();
    let message = seal_record_for_readers(&[b'm'; 300], &readers, LABEL_MESSAGE).expect("seal");
    rows.push(record("message.300B.2_readers", &message, &enc));

    // Note: 2 KB payload, author and two admins.
    let note_payload = format!("{{\"text\":\"{}\"}}", "n".repeat(2048 - 11));
    let admins = vec![
        r.pubkeys[1].clone(),
        common::x25519_pubkey_hex(&common::device(12)),
    ];
    let note = encrypt_note(&note_payload, &r.pubkeys[0], &admins).expect("note");
    rows.push(record("note.2KB.author_and_2_admins", &note, &enc));

    // A list page: 50 case summaries of 180 bytes, two readers each.
    let (_, page) = common::sealed_summaries(50, 180);
    rows.push(record(
        "case_list_page.50_summaries_180B.2_readers",
        &page,
        &enc,
    ));

    // Shapes the crate builds under X-Wing itself (crypto_format 2).
    let genesis = common::sigchain(1).remove(0);
    rows.push(Row {
        name: "sigchain.user_init_link",
        x25519: None,
        xwing: Some(json_len(&genesis)),
        source: Source::Built,
    });
    let hub = common::hub_chain(4).links;
    for (name, index) in [
        ("hub_chain.genesis_link", 0),
        ("hub_chain.escrow_set_link", 2),
        ("hub_chain.group_epoch_link", 3),
    ] {
        rows.push(Row {
            name,
            x25519: None,
            xwing: Some(json_len(&hub[index])),
            source: Source::Built,
        });
    }
    rows
}

fn render(rows: &[Row]) -> String {
    let cell = |n: Option<usize>| n.map_or("-".to_string(), |n| n.to_string());
    let mut out = String::from(
        "# Wire payload sizes, in bytes, per record type (#3014 stage 2, spec §3.4).\n\
         #\n\
         # Built through packages/crypto at fixed plaintext lengths and serialised as a host\n\
         # sends it (serde_json of the crate's wire struct). Checked by\n\
         # packages/crypto/tests/payload_sizes.rs: a PR that changes any size must change\n\
         # this file, so the change is reviewed. Do not edit by hand.\n\
         #\n\
         #   UPDATE_PAYLOAD_SIZES=1 cargo test --manifest-path packages/crypto/Cargo.toml --test payload_sizes\n\
         #\n\
         # Columns: <shape>, x25519 (crypto_format 1), xwing (crypto_format 2), xwing source.\n\
         #   built = the crate builds the shape under X-Wing.\n\
         #   model = the crate builds the format-1 shape; every HPKE enc is swapped for a real\n\
         #           X-Wing ciphertext (1120 B). The v2 header shapes are #2961.\n\
         #   -     = no such shape under that suite.\n\
         # Not yet buildable, so not listed: v2 header, grant row, thread-key record, file\n\
         # segment F2 (1 MiB + 16 B).\n\n",
    );
    for row in rows {
        let source = match row.source {
            Source::Built => "built",
            Source::Model => "model",
        };
        let _ = writeln!(
            out,
            "{}\t{}\t{}\t{}",
            row.name,
            cell(row.x25519),
            cell(row.xwing),
            source
        );
    }
    out
}

/// Lines that differ, in the order a reviewer reads them.
fn diff(expected: &str, actual: &str) -> String {
    let body = |s: &str| -> Vec<String> {
        s.lines()
            .filter(|l| !l.starts_with('#') && !l.is_empty())
            .map(str::to_string)
            .collect()
    };
    let (want, got) = (body(expected), body(actual));
    let mut out = String::new();
    for line in &want {
        if !got.contains(line) {
            let _ = writeln!(out, "  - {line}");
        }
    }
    for line in &got {
        if !want.contains(line) {
            let _ = writeln!(out, "  + {line}");
        }
    }
    out
}

#[test]
fn payload_sizes_match_the_snapshot() {
    let actual = render(&rows());
    if std::env::var_os("UPDATE_PAYLOAD_SIZES").is_some() {
        std::fs::write(SNAPSHOT, &actual).expect("write payload-sizes.snapshot");
        return;
    }
    let expected = std::fs::read_to_string(SNAPSHOT).unwrap_or_else(|e| {
        panic!(
            "cannot read packages/protocol/payload-sizes.snapshot ({e}). Create it with \
             UPDATE_PAYLOAD_SIZES=1 cargo test --manifest-path packages/crypto/Cargo.toml --test payload_sizes"
        )
    });
    assert!(
        expected == actual,
        "a wire payload size changed. Sizes are part of the performance contract (#3014): a change \
         is allowed only as a reviewed diff to packages/protocol/payload-sizes.snapshot.\n\
         {}\n\
         If the change is intended, regenerate the snapshot and say in the PR why the size moved:\n  \
         UPDATE_PAYLOAD_SIZES=1 cargo test --manifest-path packages/crypto/Cargo.toml --test payload_sizes",
        diff(&expected, &actual)
    );
}

/// A size gate is only sound if the size does not depend on the random bytes
/// (keys, nonces, ephemerals) of the run that measured it.
#[test]
fn payload_sizes_do_not_depend_on_randomness() {
    assert_eq!(render(&rows()), render(&rows()));
}

#[test]
fn the_xwing_ciphertext_is_the_size_the_spec_says() {
    assert_eq!(xwing_enc_hex().len(), 2 * x_wing::CIPHERTEXT_SIZE);
    assert_eq!(x_wing::CIPHERTEXT_SIZE, 1120);
}
