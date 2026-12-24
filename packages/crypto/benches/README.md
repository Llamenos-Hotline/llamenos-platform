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
  `case_record`, `sigchain`, `hub_chain`, `device_keys`, `sealed`, `grants`,
  `group_keys`, `thread_key`, `index_key`, ...). The bare X-Wing KEM rows
  (`primitives::xwing_*`) call `x-wing` through `device_keys::xwing_decapsulation_key`;
  the format-2 rows (`v2::`) go through the crate's own seal and open.
- **Not covered yet** (no crate code): file STREAM seal/open (F2) and the ciphertext
  Merkle root (F6), both #3007.
- **Fixed seeds, no rotation per fixture.** The `v2::` fixtures (`benches/common/v2.rs`)
  sign a hub chain with `sign_hub_link` and give every `(group, epoch)` a secret derived
  from a fixed label, so a 470-link chain costs 470 signatures, not 470 rotations (each
  `Keyring::rotate_group` verifies the whole chain). A keyring holds an epoch only by
  `Keyring::adopt_grants` opening a grant, the path a client takes. Only
  `v2::rotate_group` rotates for real. `tests/bench_fixtures.rs` runs every operation
  once and asserts it succeeds, and that a grant of a wrong epoch key is refused, so a
  bench cannot time an error path.
- The `payload-sizes.snapshot` X-Wing figures for record shapes are a **model**
  (format-1 struct with real X-Wing ciphertexts swapped in) until format-2 sealing exists.

## Format 2 rows (`v2::`, #3386)

Fixture: a hub of 10 members with 2 devices each, plus one admin device, and a 40-link
chain, unless the row says otherwise. Three reader groups (`admin`, the responders group
of a thread rule, `members`); the admin's keyring holds the current epoch of each.
These are the **before** numbers for C1 (#3280: X-Wing decapsulation under a reader-group
open: `v2::open_tier`, `v2::keyring_open_tier`) and C3 (#3282: opening a list:
`v2::keyring_open_list`).

| Row | Measures |
|---|---|
| `v2::seal_tier.*_recipients_1/4/8` | `sealed::seal_tier`, 180 B to N group epochs (8 is the per-tier cap) |
| `v2::open_tier` | `sealed::open_tier`: one X-Wing decapsulation, AEAD, unpad |
| `v2::keyring_open_tier` | `Keyring::open_tier`, with the fork check on the writer's head |
| `v2::keyring_open_list.records_50/100` | that, one tier after another (today's client shape) |
| `v2::seal_grant` / `verify_grant` / `open_grant` | one grant to a device key; the server's checks 1-3; all four checks. **Cold:** the context has answered nothing yet, so each includes the chain-state verification the first grant of a session pays (that is most of the ~150 M) |
| `v2::adopt_grants.grants_1/50` | `Keyring::adopt_grants` over G grants addressed to this device (100-link chain) |
| `v2::rotate_group` | `Keyring::rotate_group`: a fresh epoch key, a signed link, the extended chain verified, grants to 21 devices and the escrow key |
| `v2::pending_grants.members_10/50_devices_2` | the re-grant job with nothing granted yet (`existing = []`): every held epoch to every member device and the escrow key |
| `v2::rewrap_header` | `Keyring::rewrap`: one decapsulation, one encapsulation |
| `v2::thread_mint_generation_1` | the server's mint, sealed in one call |
| `v2::thread_mint` / `thread_adopt` | a client's generation 2; adopting it (record, signed reader set and signer standing of #4044, then the open) |
| `v2::thread_verify_record` / `thread_check_reader_set` / `thread_check_signer_reads` | the three checks of an adopt, alone |
| `v2::index_key_wrap` / `index_key_open` | wrap, and open with its commitment check |
| `v2::load_hub.links_470_epochs_1/30` | a client reloading a year-old hub that already holds N epochs: full chain verify, head check, and the key check of every held epoch |
| `chains::hub_chain_verify.links_1000` | beside 100 and 470 |

### Per-item cost

(count at N2 - count at N1) / (N2 - N1), from the snapshot. What C1 and C3 change is the
per-record and per-epoch cost.

| Scaled pair | Instructions per item |
|---|---|
| `v2::seal_tier` per recipient (1 to 8) | 1,731,421 |
| `v2::keyring_open_list` per record (50 to 100) | 3,165,018 (an X-Wing decapsulation is 2,103,618 of it) |
| `v2::adopt_grants` per grant (1 to 50) | 5,213,773 |
| `v2::pending_grants` per member of 2 devices (10 to 50) | 19,808,255 |
| `v2::load_hub` per held epoch (1 to 30) | 1,022,987 |
| `chains::hub_chain_verify` per link (100 to 470) | 3,750,115 |
| `chains::hub_chain_verify` per link (470 to 1000) | 3,751,159 |
| `chains::sigchain_verify` per link (100 to 1000) | 440,760 |

### Determinism, 4 runs

Four full runs of the gate's bench, on `ubuntu:24.04` (valgrind 3.22.0), rustc 1.99.1,
gungraun-runner 0.20.1. 51 operations; 27 are not byte-identical between runs, worst
spread (max - min) / min over the four:

| Operation | Spread |
|---|---|
| `v2::thread_adopt.gen_2` | 0.3415% |
| `v2::thread_mint.gen_2` | 0.3112% |
| `v2::thread_mint_generation_1.server` | 0.2895% |
| `v2::rotate_group.purpose` | 0.0708% |
| every other operation | <= 0.0058% |

The three thread-key rows are above the 0.2% that #3386 asks to be reported. Their spread
comes from fresh randomness (a new X-Wing keypair per mint; the mint in `thread_adopt`'s
setup), and it is 6x inside the 2% tolerance. No seeded entry point was added and the
tolerance is unchanged; whether to seed them is a separate decision.

One run of the whole target takes about 10 minutes, so the CI's three repeats take about
half an hour of the job's 45-minute limit.

### Wall clock

`wall_clock.rs` reports the same operations (`v2_*` groups) and the sizes the gate does
not run: `adopt_grants` 300 grants, `pending_grants` 200 members of 2 devices, `load_hub`
with 300 held epochs, `hub_chain_verify` 2,500 and 5,000 links, and open-list 500 and 2,000.
