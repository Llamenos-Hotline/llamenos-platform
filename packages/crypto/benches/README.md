# Crate performance measurement (#3014 stage 2)

Spec: `docs/superpowers/specs/2026-11-25-performance-measurement.md` (§3.1, §3.4, §4).

| Target / file | Tool | Role |
|---|---|---|
| `instructions.rs` + `instructions.snapshot` | gungraun (callgrind) | **PR gate.** Instruction counts are deterministic (repeat to < 0.01%). |
| `wall_clock.rs` | criterion | Reports only. Wall clock varies by up to 7% run to run, so it never gates. Prints its host conditions first (spec §2 rule 1). |
| `../tests/payload_sizes.rs` + `../../protocol/payload-sizes.snapshot` | `cargo test` | **PR gate.** Exact wire bytes per record shape, X25519 and X-Wing. |

## The gate (one entry point)

```bash
bun packages/crypto/scripts/bench-gate.ts          # check: exit 0 pass, 1 gate failed, 2 could not run
bun packages/crypto/scripts/bench-gate.ts update   # rewrite benches/instructions.snapshot
```

Needs Linux with `valgrind` >= 3.22 and `gungraun-runner` of the exact version in
`Cargo.lock` (`cargo install gungraun-runner --version <v> --locked`). It never
runs on the iOS CI Mac. An operation more than 2% away from its snapshot, in either
direction, or one added or removed without the snapshot changing, fails. Updating
the snapshot is a performance change: say which operation moved and why in the PR.
Counts depend on rustc and valgrind; the snapshot header records both, and the
gate prints a note when they differ.

CI: `.github/workflows/crypto-bench.yml` runs the gate on every PR and push to main that
touches `packages/crypto/` (not in the merge queue, not in `ci-status`). It pins
`ubuntu-24.04` (valgrind 3.22.0), rustc 1.99.1 and the locked `gungraun-runner`, and
refuses to compare (exit 2, "COULD NOT RUN (not a regression)") when valgrind or rustc is
not what the snapshot header records. Moving any of those pins means re-recording the
snapshot in the same PR. Measured on that runner: counts match the snapshot to within
0.112% (13 of 24 operations are not byte-identical), so the 2% tolerance has ~18x headroom;
the workflow header has the measurement.

Payload sizes: `cargo test --test payload_sizes`; after an intended change,
`UPDATE_PAYLOAD_SIZES=1 cargo test --test payload_sizes` and review the diff.

## Rules every bench follows

- **Production parameters.** Each target asserts Argon2id m = 64 MiB, t = 3, p = 4 at
  start and panics otherwise. `cargo bench --features test-kdf` does not even compile
  (`kdf_params.rs`). Never lower a cost parameter to make a bench look better.
- **No real material.** Every fixture comes from fixed seed bytes written in
  `benches/common/mod.rs` (arithmetic on a small integer) or from the crate's own
  generators. No key, plaintext, phone number or path is stored; the snapshots hold
  counts and sizes only.
- **Production op surfaces only.** Benches call the crate's public API (`shape`,
  `case_record`, `sigchain`, `hub_chain`, `device_keys`, ...). The X-Wing KEM rows call
  `x-wing` through `device_keys::xwing_decapsulation_key`, because the crate has no
  X-Wing HPKE seal yet (#2961). Rows move to the crate API when it lands.
- **Not covered yet** (no crate code): file STREAM seal/open (F2) and the ciphertext
  Merkle root (F6), both #3007.
- The `payload-sizes.snapshot` X-Wing figures for record shapes are a **model**
  (format-1 struct with real X-Wing ciphertexts swapped in) until format-2 sealing exists.
