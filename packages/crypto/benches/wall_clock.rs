//! Wall-clock timings (criterion): REPORT ONLY, never a gate (spec §3.1, §4.2).
//!
//! Two back-to-back runs on a measurement host differed by up to 7%, so a wall
//! clock cannot fail a pull request; the instruction counts in `instructions.rs`
//! do that. These numbers come from a scheduled run on a quiet Linux host, and
//! from the bench binary pushed to a physical phone by hand (spec §4.3). They
//! are never taken on the iOS CI Mac.
//!
//!   cargo bench --bench wall_clock                       # all of it
//!   taskset -c 3 cargo bench --bench wall_clock -- hpke  # one core, a filter
//!
//! Every number is only quotable with its host conditions (spec §2 rule 1), so
//! the run prints them first: UTC time, load, memory, CPU, governor, and the
//! busiest other processes. The Argon2id unlock is the only operation here that
//! is not in `instructions.rs` (under callgrind it takes minutes).
//!
//! Production parameters only: the run refuses to start otherwise
//! (`common::assert_production_kdf`).

mod common;

use std::hint::black_box;

use criterion::{criterion_group, BenchmarkId, Criterion, Throughput};
use llamenos_core::case_record::{self, CasePurpose};
use llamenos_core::device_keys::{
    sign_bytes, unlock_device_keys, verify_signature, xwing_decapsulation_key, xwing_public_key,
};
use llamenos_core::hub_chain::verify_hub_chain;
use llamenos_core::shape::{self, Shape};
use llamenos_core::sigchain::verify_sigchain;
use llamenos_core::{padding, sframe};
use sha2::{Digest, Sha256};
use x_wing::{Decapsulate, EncapsulationKey};

use common::{
    assert_production_kdf, bytes, device, encrypted_device, hub_chain, readers, sealed_summaries,
    sigchain, signing_pubkey_hex, text, x25519_pubkey_hex, BENCH_PIN,
};

const ENCAPSULATION_RANDOMNESS: [u8; 64] = [0x5a; 64];

/// Spec §2 rule 1: the conditions a number was taken under, printed before it.
fn print_host_conditions() {
    let read = |path: &str| std::fs::read_to_string(path).unwrap_or_default();
    let cpuinfo = read("/proc/cpuinfo");
    let model = cpuinfo
        .lines()
        .find(|l| l.starts_with("model name"))
        .and_then(|l| l.split(':').nth(1))
        .unwrap_or("unknown")
        .trim()
        .to_string();
    let cores = cpuinfo
        .lines()
        .filter(|l| l.starts_with("processor"))
        .count();
    let load = read("/proc/loadavg");
    let available = read("/proc/meminfo")
        .lines()
        .find(|l| l.starts_with("MemAvailable"))
        .unwrap_or("MemAvailable: unknown")
        .to_string();
    let governor = read("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor");
    let now = std::process::Command::new("date")
        .args(["-u", "+%Y-%m-%dT%H:%M:%SZ"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let busiest = std::process::Command::new("ps")
        .args(["-eo", "pcpu,comm", "--sort=-pcpu"])
        .output()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .skip(1)
                .take(5)
                .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
                .collect::<Vec<_>>()
                .join("; ")
        })
        .unwrap_or_default();
    eprintln!("── host conditions (spec §2 rule 1) ──");
    eprintln!("utc:        {now}");
    eprintln!("load avg:   {}", load.trim());
    eprintln!("{available}");
    eprintln!("cpu:        {model} ({cores} logical cores)");
    eprintln!("governor:   {}", governor.trim());
    eprintln!("busiest:    {busiest}");
    eprintln!("kdf:        Argon2id m=65536 KiB, t=3, p=4 (asserted)");
    eprintln!("──────────────────────────────────────");
}

fn hpke(c: &mut Criterion) {
    let d = device(3);
    let pk = x25519_pubkey_hex(&d);
    let env = shape::seal_to(&pk, Shape::NoteKey, &[], &[7u8; 32]).expect("seal");
    let mut g = c.benchmark_group("hpke_x25519_dek");
    g.bench_function("seal", |b| {
        b.iter(|| shape::seal_to(black_box(&pk), Shape::NoteKey, &[], black_box(&[7u8; 32])))
    });
    g.bench_function("open", |b| {
        b.iter(|| {
            shape::open_key_from(
                black_box(&d.encryption_seed),
                Shape::NoteKey,
                &[],
                black_box(&env),
            )
        })
    });
    g.finish();
}

fn xwing(c: &mut Criterion) {
    let seed = [0x11u8; 32];
    let ek = EncapsulationKey::try_from(xwing_public_key(&seed).as_slice()).expect("ek");
    let (ct, _) = ek.encapsulate_deterministic(&ENCAPSULATION_RANDOMNESS.into());
    let dk = xwing_decapsulation_key(&seed);
    let mut g = c.benchmark_group("xwing");
    g.bench_function("keygen_from_seed", |b| {
        b.iter(|| xwing_public_key(black_box(&seed)))
    });
    g.bench_function("encapsulate", |b| {
        b.iter(|| ek.encapsulate_deterministic(black_box(&ENCAPSULATION_RANDOMNESS.into())))
    });
    g.bench_function("decapsulate", |b| b.iter(|| dk.decapsulate(black_box(&ct))));
    g.finish();
}

fn aead(c: &mut Criterion) {
    let mut g = c.benchmark_group("aes256gcm");
    for (label, len) in [
        ("1KiB", 1024usize),
        ("64KiB", 64 * 1024),
        ("1MiB", 1024 * 1024),
    ] {
        let pt = bytes(len);
        let sealed = shape::content_seal(Shape::NoteKey, &pt).expect("seal");
        g.throughput(Throughput::Bytes(len as u64));
        g.bench_with_input(BenchmarkId::new("seal", label), &pt, |b, pt| {
            b.iter(|| shape::content_seal(Shape::NoteKey, black_box(pt)))
        });
        g.bench_with_input(BenchmarkId::new("open", label), &sealed, |b, s| {
            b.iter(|| shape::content_open(Shape::NoteKey, black_box(&s.packed), &s.key))
        });
    }
    g.finish();
}

fn argon2id(c: &mut Criterion) {
    // The one operation here that costs ~130 ms on a desktop, and far more on a
    // phone. 10 samples is criterion's minimum; spec §2 rule 3 asks for 7+.
    let blob = encrypted_device();
    let mut g = c.benchmark_group("argon2id_unlock");
    g.sample_size(10);
    g.bench_function("device_keys_correct_pin", |b| {
        b.iter(|| unlock_device_keys(black_box(&blob), BENCH_PIN).expect("unlock"))
    });
    g.finish();
}

fn signatures(c: &mut Criterion) {
    let d = device(4);
    let msg = bytes(32);
    let sig = sign_bytes(&d, &msg);
    let pk = signing_pubkey_hex(&d);
    let mut g = c.benchmark_group("ed25519");
    g.bench_function("sign_32B", |b| b.iter(|| sign_bytes(&d, black_box(&msg))));
    g.bench_function("verify_32B", |b| {
        b.iter(|| verify_signature(black_box(&msg), black_box(&sig), &pk))
    });
    g.finish();
}

fn hashing(c: &mut Criterion) {
    let base = [0x21u8; 32];
    let mib = bytes(1024 * 1024);
    let kib14 = bytes(1400);
    let mut g = c.benchmark_group("components");
    g.bench_function("hkdf_sha256_expand32", |b| {
        b.iter(|| sframe::derive_sframe_send_key(black_box(&base), 3))
    });
    g.throughput(Throughput::Bytes(mib.len() as u64));
    g.bench_function("sha256_1MiB", |b| {
        b.iter(|| Sha256::digest(black_box(&mib)))
    });
    g.throughput(Throughput::Bytes(kib14.len() as u64));
    g.bench_function("pad_to_bucket_1400B", |b| {
        b.iter(|| padding::pad_to_bucket(black_box(&kib14)))
    });
    g.finish();
}

fn chains(c: &mut Criterion) {
    let mut g = c.benchmark_group("sigchain_verify");
    for n in [10usize, 100, 1000] {
        let links = sigchain(n);
        g.bench_with_input(BenchmarkId::from_parameter(n), &links, |b, l| {
            b.iter(|| verify_sigchain(black_box(l)).expect("verify"))
        });
    }
    g.finish();

    let mut g = c.benchmark_group("hub_chain_verify");
    g.sample_size(20);
    for n in [100usize, 470] {
        let input = hub_chain(n);
        g.bench_with_input(BenchmarkId::from_parameter(n), &input, |b, i| {
            b.iter(|| verify_hub_chain(black_box(i)).expect("verify"))
        });
    }
    g.finish();
}

fn records(c: &mut Criterion) {
    let mut g = c.benchmark_group("open_case_summaries");
    for n in [50usize, 500] {
        let (r, sealed) = sealed_summaries(n, 180);
        g.bench_with_input(BenchmarkId::from_parameter(n), &sealed, |b, sealed| {
            b.iter(|| {
                for s in sealed {
                    case_record::open(
                        CasePurpose::Summary,
                        &s.encrypted_content,
                        &s.reader_envelopes,
                        &r.pubkeys[0],
                        &r.secret_hex,
                    )
                    .expect("open");
                }
            })
        });
    }
    g.finish();

    let r = readers();
    let pt = text(1400);
    c.bench_function("seal_case_fields_1400B_two_readers", |b| {
        b.iter(|| case_record::seal(CasePurpose::Fields, black_box(&pt), &r.pubkeys))
    });
}

criterion_group!(benches, hpke, xwing, aead, argon2id, signatures, hashing, chains, records);

/// Refuses to measure at anything but production KDF cost, and prints the host
/// conditions, before a single fixture is built.
fn main() {
    assert_production_kdf();
    print_host_conditions();
    benches();
    Criterion::default().configure_from_args().final_summary();
}
