//! `tests/fixtures/v2/file.json` (files spec #3007 §9, #3245): generated here from a
//! seeded ChaCha20 RNG and never edited by hand (`vectors.rs` has the regeneration
//! command). Every client replays it through its production surface.
//!
//! **Reading it.** `files.small` carries its ciphertext inline. `files.threeSegment`
//! is a 2.5 MiB file whose plaintext is a rule (`plaintextPattern`), so the fixture
//! carries each segment's SHA-256 instead of 3 MiB of hex; a consumer seals it with
//! the file's `dek` and `prefix` and must reproduce every hash, the root and the
//! signature, then opens what it sealed.
//!
//! A `negative` is a replay script over those files. A `ct` is `seg:<file>:<i>` (a
//! segment of a file in this fixture) or `flip:<ref>:<byte>` (that segment with one
//! bit of one byte flipped). Each negative names the closed code it fails with.

use serde_json::{json, Value};

use crate::errors::CryptoError;
use crate::file::{
    check_root, file_sig_message, merkle_root, plaintext_sha256, segment_hash, sign_file,
    summary_blob_hash, verify_file, FileLayout, SegmentOpener, SegmentSealer, PREFIX_LEN,
};
use crate::vectors::{bytes32, rng};

pub(crate) const FILE_PATH: &str = "tests/fixtures/v2/file.json";

const HUB: &str = "7d3e9a10-4b2c-4f5e-8a1d-2c3b4a5d6e7f";
const OTHER_HUB: &str = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const GENERATOR: &str = "packages/crypto/src/file_vectors.rs (seeded ChaCha20; never edit by hand)";

/// The plaintext rule of `files.threeSegment`.
fn pattern(len: usize) -> Vec<u8> {
    (0..len)
        .map(|j| ((j as u64).wrapping_mul(251).wrapping_add(13) & 0xff) as u8)
        .collect()
}

struct Built {
    name: &'static str,
    file: String,
    dek: [u8; 32],
    prefix: [u8; PREFIX_LEN],
    layout: FileLayout,
    plaintext: Vec<u8>,
    segments: Vec<Vec<u8>>,
}

fn build(
    name: &'static str,
    file: &str,
    dek: [u8; 32],
    prefix: [u8; 7],
    plaintext: Vec<u8>,
) -> Built {
    let mut sealer =
        SegmentSealer::from_dek(&dek, HUB, file, prefix, plaintext.len() as u64).unwrap();
    let layout = sealer.layout();
    let mut segments = Vec::new();
    let mut off = 0usize;
    while !sealer.is_finished() {
        let n = sealer.next_data_len() as usize;
        segments.push(sealer.seal_next(&plaintext[off..off + n]).unwrap());
        off += n;
    }
    Built {
        name,
        file: file.to_string(),
        dek,
        prefix,
        layout,
        plaintext,
        segments,
    }
}

fn layout_json(l: &FileLayout) -> Value {
    json!({ "plaintextSize": l.plaintext_size, "paddedSize": l.padded_size, "segments": l.segments })
}

pub(crate) fn generate_file() -> Value {
    let mut r = rng("llamenos v2 vectors: file");
    let small = build(
        "small",
        "5b0e6c1a9d2f4e7a8b3c1d0e9f8a7b6c",
        bytes32(&mut r),
        seeded7(&mut r),
        b"evidence photo: front door, 21:40".to_vec(),
    );
    let three = build(
        "threeSegment",
        "a1b2c3d4e5f60718293a4b5c6d7e8f90",
        bytes32(&mut r),
        seeded7(&mut r),
        pattern(2_621_440),
    );
    let signer = bytes32(&mut r);
    let signer_pk = hex::encode(
        ed25519_dalek::SigningKey::from_bytes(&signer)
            .verifying_key()
            .to_bytes(),
    );
    // The sealed summary tier blob, opaque here: the signature commits to its bytes.
    let summary_blob = hex::encode({
        let mut b = vec![0u8; 560];
        for (i, c) in b.chunks_mut(32).enumerate() {
            let h = bytes32(&mut r);
            c.copy_from_slice(&h[..c.len()]);
            let _ = i;
        }
        b
    });
    let sh = summary_blob_hash(&summary_blob).unwrap();

    let describe = |b: &Built| -> Value {
        let hashes: Vec<[u8; 32]> = b.segments.iter().map(|s| segment_hash(s)).collect();
        let root = merkle_root(&hashes).unwrap();
        let sig = sign_file(&signer, HUB, &b.file, &root, &sh).unwrap();
        let mut v = json!({
            "hub": HUB,
            "file": b.file,
            "dek": hex::encode(b.dek),
            "prefix": hex::encode(b.prefix),
            "layout": layout_json(&b.layout),
            "segmentHashes": hashes.iter().map(hex::encode).collect::<Vec<_>>(),
            "merkleRoot": hex::encode(root),
            "summaryBlob": summary_blob,
            "summaryHash": hex::encode(sh),
            "signerPubkey": signer_pk,
            "signature": hex::encode(sig),
            "sigMessage": hex::encode(file_sig_message(HUB, &b.file, &root, &sh).unwrap()),
        });
        if b.name == "small" {
            v["plaintext"] = json!(hex::encode(&b.plaintext));
            v["segmentCiphertexts"] = json!(b.segments.iter().map(hex::encode).collect::<Vec<_>>());
        } else {
            v["plaintextPattern"] = json!("byte[j] = (j * 251 + 13) mod 256");
            v["plaintextSha256"] = json!(hex::encode(plaintext_sha256(&b.plaintext)));
        }
        v
    };

    let s = |i: usize| format!("seg:small:{i}");
    let t = |i: usize| format!("seg:threeSegment:{i}");
    let open = |hub: &str, file: &Built, ops: Vec<Value>, code: &str, name: &str| {
        json!({
            "name": name, "code": code, "kind": "open", "hub": hub, "file": file.file,
            "dek": hex::encode(file.dek), "prefix": hex::encode(file.prefix),
            "layout": layout_json(&file.layout), "ops": ops,
        })
    };
    let next = |ct: String| json!({ "op": "openNext", "ct": ct });
    let finish = json!({ "op": "finish" });

    let negatives = vec![
        // A segment moved to another file (the opener's file id differs).
        {
            let mut n = open(
                HUB,
                &small,
                vec![next(s(0))],
                "segment_auth_failed",
                "segment-swapped-between-files",
            );
            n["file"] = json!("ffffffffffffffffffffffffffffffff");
            n
        },
        // A segment moved across hubs.
        open(
            OTHER_HUB,
            &small,
            vec![next(s(0))],
            "segment_auth_failed",
            "segment-moved-across-hubs",
        ),
        // A reordered segment: segment 2 delivered as segment 0, and 0 as 1.
        open(
            HUB,
            &three,
            vec![next(t(2))],
            "segment_auth_failed",
            "segment-reordered",
        ),
        open(
            HUB,
            &three,
            vec![next(t(0)), next(t(0))],
            "segment_auth_failed",
            "segment-duplicated",
        ),
        // A dropped final segment: the stream ends without `last`.
        open(
            HUB,
            &three,
            vec![next(t(0)), next(t(1)), finish.clone()],
            "file_truncated",
            "final-segment-dropped",
        ),
        // An extra segment after the last.
        open(
            HUB,
            &small,
            vec![next(s(0)), next(s(0))],
            "segment_after_last",
            "segment-after-last",
        ),
        // `last` set early: the final segment delivered where an earlier one belongs.
        open(
            HUB,
            &three,
            vec![next(t(0)), next(t(2))],
            "segment_auth_failed",
            "last-set-early",
        ),
        // `last` cleared: segment 1 delivered as the final position.
        open(
            HUB,
            &three,
            vec![next(t(0)), next(t(1)), next(t(1))],
            "segment_auth_failed",
            "last-cleared",
        ),
        // One flipped bit.
        open(
            HUB,
            &small,
            vec![next(format!("flip:{}:3", s(0)))],
            "segment_auth_failed",
            "ciphertext-tampered",
        ),
        open(
            HUB,
            &small,
            vec![next(format!("flip:{}:40", s(0)))],
            "segment_auth_failed",
            "tag-tampered",
        ),
        // Wrong DEK.
        {
            let mut n = open(
                HUB,
                &small,
                vec![next(s(0))],
                "segment_auth_failed",
                "wrong-dek",
            );
            n["dek"] = json!(hex::encode(three.dek));
            n
        },
        // Wrong prefix.
        {
            let mut n = open(
                HUB,
                &small,
                vec![next(s(0))],
                "segment_auth_failed",
                "wrong-prefix",
            );
            n["prefix"] = json!(hex::encode(three.prefix));
            n
        },
        // A layout that is not the Padmé layout of the size.
        {
            let mut n = open(
                HUB,
                &small,
                vec![next(s(0))],
                "layout_mismatch",
                "layout-not-padme",
            );
            n["layout"]["paddedSize"] = json!(small.layout.padded_size + 1);
            n
        },
        // Merkle root and signature.
        json!({
            "name": "root-mismatch", "code": "root_mismatch", "kind": "checkRoot",
            "file": "threeSegment", "dropSegment": 2,
        }),
        json!({
            "name": "signature-wrong-file", "code": "signature_invalid", "kind": "verify",
            "file": "small", "verifyAs": { "file": "ffffffffffffffffffffffffffffffff" },
        }),
        json!({
            "name": "signature-wrong-hub", "code": "signature_invalid", "kind": "verify",
            "file": "small", "verifyAs": { "hub": OTHER_HUB },
        }),
        json!({
            "name": "signature-wrong-root", "code": "signature_invalid", "kind": "verify",
            "file": "small", "verifyAs": { "root": hex::encode([7u8; 32]) },
        }),
        json!({
            "name": "signature-wrong-summary", "code": "signature_invalid", "kind": "verify",
            "file": "small", "verifyAs": { "summaryHash": hex::encode([9u8; 32]) },
        }),
        json!({
            "name": "signature-wrong-key", "code": "signature_invalid", "kind": "verify",
            "file": "small", "verifyAs": { "pubkey": hex::encode(
                ed25519_dalek::SigningKey::from_bytes(&three.dek).verifying_key().to_bytes()) },
        }),
    ];

    json!({
        "generator": GENERATOR,
        "format": 2,
        "segmentSize": crate::file::SEGMENT_SIZE,
        "files": { "small": describe(&small), "threeSegment": describe(&three) },
        "negatives": negatives,
    })
}

fn seeded7(r: &mut rand_chacha::ChaCha20Rng) -> [u8; 7] {
    let b = bytes32(r);
    let mut o = [0u8; 7];
    o.copy_from_slice(&b[..7]);
    o
}

// ── Replay ──

fn h32(v: &Value) -> [u8; 32] {
    hex::decode(v.as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap()
}

/// Regenerate a fixture file's segments the way a consumer does: from its dek,
/// prefix and plaintext (inline, or the pattern).
pub(crate) fn segments_of(f: &Value) -> Vec<Vec<u8>> {
    if let Some(cts) = f.get("segmentCiphertexts") {
        return cts
            .as_array()
            .unwrap()
            .iter()
            .map(|c| hex::decode(c.as_str().unwrap()).unwrap())
            .collect();
    }
    let size = f["layout"]["plaintextSize"].as_u64().unwrap() as usize;
    let plaintext = pattern(size);
    let mut s = SegmentSealer::from_dek(
        &h32(&f["dek"]),
        f["hub"].as_str().unwrap(),
        f["file"].as_str().unwrap(),
        hex::decode(f["prefix"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap(),
        size as u64,
    )
    .unwrap();
    let mut out = Vec::new();
    let mut off = 0;
    while !s.is_finished() {
        let n = s.next_data_len() as usize;
        out.push(s.seal_next(&plaintext[off..off + n]).unwrap());
        off += n;
    }
    out
}

fn resolve(fx: &Value, r: &str) -> Vec<u8> {
    if let Some(rest) = r.strip_prefix("flip:") {
        let (inner, byte) = rest.rsplit_once(':').unwrap();
        let mut ct = resolve(fx, inner);
        let i: usize = byte.parse().unwrap();
        ct[i] ^= 1;
        return ct;
    }
    let rest = r.strip_prefix("seg:").unwrap();
    let (file, i) = rest.split_once(':').unwrap();
    segments_of(&fx["files"][file])[i.parse::<usize>().unwrap()].clone()
}

fn layout_of(v: &Value) -> Result<FileLayout, CryptoError> {
    FileLayout::from_parts(
        v["plaintextSize"].as_u64().unwrap(),
        v["paddedSize"].as_u64().unwrap(),
        v["segments"].as_u64().unwrap() as u32,
    )
}

fn run_negative(fx: &Value, n: &Value) -> Result<(), CryptoError> {
    match n["kind"].as_str().unwrap() {
        "open" => {
            let mut o = SegmentOpener::from_dek(
                &h32(&n["dek"]),
                n["hub"].as_str().unwrap(),
                n["file"].as_str().unwrap(),
                hex::decode(n["prefix"].as_str().unwrap())
                    .unwrap()
                    .try_into()
                    .unwrap(),
                layout_of(&n["layout"])?,
            )?;
            for op in n["ops"].as_array().unwrap() {
                match op["op"].as_str().unwrap() {
                    "openNext" => {
                        o.open_next(&resolve(fx, op["ct"].as_str().unwrap()))?;
                    }
                    "finish" => o.finish()?,
                    other => panic!("unknown op {other}"),
                }
            }
            Ok(())
        }
        "checkRoot" => {
            let f = &fx["files"][n["file"].as_str().unwrap()];
            let mut hashes: Vec<[u8; 32]> = f["segmentHashes"]
                .as_array()
                .unwrap()
                .iter()
                .map(h32)
                .collect();
            hashes.remove(n["dropSegment"].as_u64().unwrap() as usize);
            check_root(&hashes, &h32(&f["merkleRoot"]))
        }
        "verify" => {
            let f = &fx["files"][n["file"].as_str().unwrap()];
            let a = &n["verifyAs"];
            let pick = |k: &str, d: &Value| a.get(k).unwrap_or(d).clone();
            verify_file(
                &h32(&pick("pubkey", &f["signerPubkey"])),
                pick("hub", &f["hub"]).as_str().unwrap(),
                pick("file", &f["file"]).as_str().unwrap(),
                &h32(&pick("root", &f["merkleRoot"])),
                &h32(&pick("summaryHash", &f["summaryHash"])),
                &hex::decode(f["signature"].as_str().unwrap()).unwrap(),
            )
        }
        other => panic!("unknown negative kind {other}"),
    }
}

pub(crate) fn replay(fx: &Value) {
    for name in ["small", "threeSegment"] {
        let f = &fx["files"][name];
        let segs = segments_of(f);
        let layout = layout_of(&f["layout"]).unwrap();
        assert_eq!(segs.len() as u32, layout.segments);
        let hashes: Vec<[u8; 32]> = segs.iter().map(|s| segment_hash(s)).collect();
        for (h, want) in hashes.iter().zip(f["segmentHashes"].as_array().unwrap()) {
            assert_eq!(
                &hex::encode(h),
                want.as_str().unwrap(),
                "{name} segment hash"
            );
        }
        let root = merkle_root(&hashes).unwrap();
        assert_eq!(hex::encode(root), f["merkleRoot"].as_str().unwrap());
        assert_eq!(
            hex::encode(summary_blob_hash(f["summaryBlob"].as_str().unwrap()).unwrap()),
            f["summaryHash"].as_str().unwrap()
        );
        verify_file(
            &h32(&f["signerPubkey"]),
            f["hub"].as_str().unwrap(),
            f["file"].as_str().unwrap(),
            &root,
            &h32(&f["summaryHash"]),
            &hex::decode(f["signature"].as_str().unwrap()).unwrap(),
        )
        .unwrap();
        // Open in order and compare the plaintext.
        let mut o = SegmentOpener::from_dek(
            &h32(&f["dek"]),
            f["hub"].as_str().unwrap(),
            f["file"].as_str().unwrap(),
            hex::decode(f["prefix"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap(),
            layout,
        )
        .unwrap();
        let mut got = Vec::new();
        for s in &segs {
            got.extend_from_slice(&o.open_next(s).unwrap());
        }
        o.finish().unwrap();
        match f.get("plaintext") {
            Some(p) => assert_eq!(hex::encode(&got), p.as_str().unwrap()),
            None => assert_eq!(
                hex::encode(plaintext_sha256(&got)),
                f["plaintextSha256"].as_str().unwrap()
            ),
        }
    }
    let negatives = fx["negatives"].as_array().unwrap();
    for n in negatives {
        let err = run_negative(fx, n).expect_err(n["name"].as_str().unwrap());
        assert_eq!(
            err.code(),
            n["code"].as_str().unwrap(),
            "negative {} failed with the wrong code: {err:?}",
            n["name"]
        );
    }
}

#[test]
fn file_vectors_replay_through_the_crate() {
    let committed = crate::vectors::load(FILE_PATH);
    replay(&committed);
}
