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

The gate runs `cargo bench --bench instructions --features bench-seams`. That feature is the
only one it enables: it exposes `llamenos_core::bench_seams`, the two thread-key mints taking
the caller's RNG so the thread rows run on a seeded one (below). The target declares
`required-features`, so a bare `cargo bench --bench instructions` says so instead of failing
to compile, and `--all-targets` skips it; lint it with `--features bench-seams` (`bun run
crypto:clippy` does). No cost parameter changes with it.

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
0.112% when it held 24 operations (13 were not byte-identical); the workflow header has that
measurement. Re-measured on the 51 operations now in the snapshot, in the gate's own image
(`ubuntu:24.04`, valgrind 3.22.0, rustc 1.99.1; four runs, see "Determinism" below): 24 of 51
are not byte-identical between runs, the worst run-to-run spread is 0.106%
(`v2::rotate_group.purpose`, a real rotation) and the worst distance from the committed snapshot
is 0.068% (the same row), so the 2% tolerance has ~29x headroom. That is the local container,
on an AMD Zen 3 host. On the GitHub runner (an Intel Xeon 6975P-C), run 51742919687 measured
this target at 51 operations twice: the two runs are not byte-identical, and the worst distance
from the committed snapshot is 0.094% (`v2::thread_mint_generation_1.server`).

**Record the snapshot from the runner, never from another machine.** Counts depend on the CPU
as well as on rustc and valgrind, and the snapshot header cannot show it: valgrind, gungraun,
rustc and arch can all match while the counts do not. The same tree, recorded on the AMD host
above and measured on the runner, differs by 27.07% on `v2::thread_check_reader_set.gen_2`
(275,330 against 349,851), 2.03% on `v2::thread_adopt.gen_2` and 1.18% on
`v2::thread_mint_generation_1.server`; no other row moves past 0.7%. Callgrind profiles on the
AMD host put the difference in glibc's `malloc_consolidate` and `unlink_chunk`, while `free` and
`_int_free` match to the instruction: the heap's layout when the measured call drops its
fixture. `thread_check_reader_set` asks a handful of headers and then drops the cold context,
so the drop is most of that row. Which host property moves the layout is not established. It
is not the CPU count (the same 275,330 on 16, 4 and 2 CPUs under `taskset`), and it is not
the size of the environment (the same with 20 KB added, and under `env -i`). To re-record,
take `run-1.snapshot` from the `measured-instructions-snapshot` artifact of the PR's own gate
run, and put its counts under the snapshot's header.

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
- **Seeded mints, no new production API.** A thread-key mint draws a fresh X-Wing keypair, so
  under `OsRng` the three thread rows moved by ~0.3% from run to run. `src/bench_seams.rs`
  (feature `bench-seams`, never in a shipped build) re-exports the `*_with_rng` mints that
  production already calls with `OsRng`; the benches pass a fixed-seed ChaCha20 RNG and the
  mint, and the adopt/check fixtures built from one, are the same every run.
  `v2_vectors::seeded_bench_mints_are_reproducible` pins that a seed decides the mint.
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
| `v2::thread_verify_record` / `thread_check_reader_set` / `thread_check_signer_reads` | the three checks of an adopt, alone. **Cold**, like the grant rows: the context has answered nothing yet, so `thread_verify_record` (~150 M) and `thread_check_signer_reads` (~148 M) each include the chain-state verification the first question of a session pays. `thread_check_reader_set` (~0.69 M) asks the generation alone, and almost all of its count is glibc freeing the cold context the call drops: it moves with the setup's heap layout, not with the check (see the #4112 and #4130 sections below) |
| `v2::index_key_wrap` / `index_key_open` | wrap, and open with its commitment check |
| `v2::load_hub.links_470_epochs_1/30` | a client reloading a year-old hub that already holds N epochs: full chain verify, head check, and the key check of every held epoch |
| `chains::hub_chain_verify.links_1000` | beside 100 and 470 |

### Per-item cost

(count at N2 - count at N1) / (N2 - N1), from the snapshot. What C1 and C3 change is the
per-record and per-epoch cost.

| Scaled pair | Instructions per item |
|---|---|
| `v2::seal_tier` per recipient (1 to 8) | 1,731,393 |
| `v2::keyring_open_list` per record (50 to 100) | 3,167,193 (an X-Wing decapsulation is 2,103,614 of it) |
| `v2::adopt_grants` per grant (1 to 50) | 5,210,526 |
| `v2::pending_grants` per member of 2 devices (10 to 50) | 19,803,764 |
| `v2::load_hub` per held epoch (1 to 30) | 1,021,352 |
| `chains::hub_chain_verify` per link (100 to 470) | 3,750,090 |
| `chains::hub_chain_verify` per link (470 to 1000) | 3,750,265 |
| `chains::sigchain_verify` per link (100 to 1000) | 440,740 |

### Determinism, 4 runs

Four full runs of the gate's bench with the seeded thread rows, on `ubuntu:24.04` (valgrind
3.22.0), rustc 1.99.1, gungraun-runner 0.20.1, run side by side. 51 operations; 24 are not
byte-identical between runs, worst spread (max - min) / min over the four:

| Operation | Spread |
|---|---|
| `v2::rotate_group.purpose` | 0.1061% |
| `records::seal_case_fields.fields_1400_two_readers` | 0.0088% |
| `v2::seal_tier.summary_180b_recipients_1` | 0.0066% |
| `v2::adopt_grants.grants_50` | 0.0059% |
| `v2::thread_mint_generation_1.server` | 0.0025% |
| every other operation | <= 0.0025% |

`v2::thread_mint.gen_2` and `v2::thread_adopt.gen_2` are byte-identical across the four runs.
Unseeded they were 0.3112% and 0.3415%, and `thread_mint_generation_1.server` 0.2895%: the
three rows above #3386's 0.2% report line. Nothing is above it now. `rotate_group` is the
one row that still mints for real (a fresh epoch key and its grants from `OsRng`), and it is
half the 0.2% line. Seeding the thread rows leaves the snapshot as it was: on the runner the
five seeded rows read `thread_mint` -0.002%, `thread_adopt` +0.045%,
`thread_mint_generation_1.server` -0.094%, `thread_verify_record` +0.005% and
`thread_check_signer_reads` +0.001% from it, and `thread_check_reader_set` is byte-identical.
A re-record would only swap one set of sub-0.1% differences for another.

One run of the whole target takes about 10 minutes alone; the gate's 3 repeats (the CI's
`BENCH_GATE_REPEAT`) took about 27 minutes here (warm build cache), against the job's 45-minute limit (which
also pays for checkout, toolchain and valgrind installs). The limit is unchanged. Those three runs are
the only measurements the job makes: the `measured-instructions-snapshot` artifact's `run-1.snapshot` and
`run-2.snapshot` are what gate runs 1 and 2 measured (`check --measured=<file>` writes the same bytes
`update` would), not two more `update` runs. Five measurements ran the job to 47-48 minutes and a
CANCELLED check after the gate had passed (#4104).

### `hub_chain_verify` against the #3247 snapshot (+1.06%)

`chains::hub_chain_verify.links_470` read 1,762,001,583 against 1,743,518,160 in the snapshot
#3247 recorded. Measured at each merge commit since, one fixture for all of them (the
chain `common::hub_chain` builds, 1-link founder user chain), same image:

| Commit | links_100 | links_470 |
|---|---|---|
| #3247 (73acd3c07) | 372,976,188 | 1,755,692,342 |
| #4006 (0370da345) | +38,416 | +177,906 |
| #4024 (d086aec67) | +1,795,365 | +6,818,068 |
| #4037 (511499e92) | -2,098 | -7,918 |
| #4040 (6c95c47d9) | +618 | +3,279 |
| #4055 (main) | 374,808,489 | 1,762,683,677 |

Every other commit that touched the crate between them moves it by 0. Of the +1.06%, +0.70%
was already there at #3247's own merge commit (the snapshot it recorded did not reproduce at
the merge, most likely recorded before its last rebase), and +0.4% to +0.5% is #4024: `latest_device_removal` parses
the `payload_json` of every user-chain link up to the pinned head, once per hub link, to find
the signer's last `device_remove` (about 13.6k instructions per link here, where the founder's
user chain has one link; it grows with a real admin's chain). With that function returning 0
the delta disappears; with the per-epoch cause derivation (`rotation_reason`) removed it
stays. The rule (a reason that names the derived cause, #3725) is intended; the repeated
parse is not inherent to it. **Not accepted as the final cost**: #4064 tracks it, and the
snapshot moves back down in that fix. Until then the row sits at its #4055 figure.

### `hub_chain_verify`: the reused-epoch-key check keys on bytes, not hex (#3634)

#3247's `chain_key_reused` check keyed its map on `hex::encode` of each epoch's decoded
public key (about 1.2 KB of key, 2.4 KB of `String`) on every `group_epoch` link. It now keys
on the decoded bytes `kem_pk` already returns: the same strictness (any repeated key is
refused; keys one byte apart are both accepted, `an_epoch_key_one_byte_from_a_named_one_is_a_new_key`),
no per-link encode or string allocation. A SHA-256 digest key was tried first and measured
worse under callgrind (+0.2%: the software hash costs more instructions than the hex encode
it replaces), so it was not taken.

Same image as the gate (`ubuntu:24.04` bench image, valgrind 3.22.0, rustc 1.99.1), same
fixture, the tree before and after, run back to back (this host, not the runner):

| Row | Hex key (before) | Byte key (after) | Change |
|---|---|---|---|
| `links_100` | 373,612,078 | 367,832,110 | -1.55% |
| `links_470` | 1,757,432,609 | 1,730,790,170 | -1.52% |
| `links_1000` | 3,740,299,997 | 3,684,030,665 | -1.50% |

The committed snapshot is not rewritten here: it is recorded from the runner (see above),
and the change is inside the 2% tolerance (about -1.5% from it). Re-record it from the PR's
own gate run when convenient.

### `thread_check_reader_set`: +3.42% from setup heap layout, not measured work (#4112)

The merge of #3634 (#4112, f7334fb48) moved `v2::thread_check_reader_set.gen_2` from 349,851
to 361,832 instructions (+3.42%, past the 2% limit) and moved nothing else past it. The
snapshot line takes 361,832 from the `measured-instructions-snapshot` artifact of main's gate
run on that merge (run 52227722327, `run-1.snapshot`). The other 50 lines are unchanged.
The `hub_chain_verify` rows stay at their pre-#3634 figures, about 1.50% above what the runner
now measures for them, so a further ~0.5% saving there trips the gate and re-records them.

**Not a regression in the measured call.** The bench body is `check_reader_set`:
`signed_part` (borrows only) and a loop of `ct_hex_eq` over the served headers, then the drop
of its `(HubContext, Generation)` input. #4112 changed only `Replay::epoch_pks` and
`apply_group_epoch`. `Replay` exists only inside `hub_chain::replay` during
`verify_hub_chain` and is not kept in `HubContext`, `HubChainVerified` or the context's memo,
so neither the check nor the drop runs that code. The setup does run it: `thread_check_setup`
verifies the hub chain repeatedly (`load_hub` and grant adoption for two keyrings, the mint,
the context), and each `group_epoch` link now allocates and frees a ~1.2 KB `Vec<u8>` instead
of a ~2.4 KB `String`. That changes how fragmented the heap is when the measured drop frees
the context.

**Where it moved.** The tree, not the runner:

| Runner CPU (gate run) | Tree | `thread_check_reader_set.gen_2` |
|---|---|---|
| Intel Xeon 6975P-C (52027434193), 6973P-C (51898386074, 52164724125), Platinum 8573C (52189779587, 52210121136), AMD EPYC 9V74 (52176738316) | before #4112 | 349,851 in every run |
| AMD EPYC 9V45 (52190062217), AMD EPYC 7763 (52210170232), Intel Platinum 8573C (52227722327, main) | #4112 | 361,832 in every run |

The same row in the gate's image on an AMD Zen 3 host, with only #4112's line changed back
and forth (callgrind profiles of both): 679,075 with the hex key and 301,748 with the byte key
(-55.6%). Everything outside glibc's `malloc.c` is identical to the instruction in both
profiles (30,045; `check_reader_set_of` itself is 105). The difference is in
`malloc_consolidate` (351,752 -> 83,013) and `unlink_chunk` (148,492 -> 39,811); the other
`malloc.c` functions move by under 100. glibc's free path is 96% (hex) and 90% (bytes) of the
row on that host.

**This row is layout-sensitive enough to keep failing for unrelated changes.** On that host,
a change to code the measured call never runs moved it by 2.25x. On the runner the same change
moved it 3.4%, and the AMD host and the runner already differ by 27% on one tree (above). Any
change that alters what the setup allocates (hub chain verification, keyring construction,
the mint) can move it past 2% again with no change to `check_reader_set`. The limit stays where
it is. The row measures the drop because the bench consumes its input. Returning the input to
a gungraun `teardown` would move the drop out of the measured region, leaving the check
(at most ~30 k here). That changes what the row measures, so it is its own change with a re-recorded
line. `thread_verify_record`, `thread_check_signer_reads` and the cold grant rows drop the same
context but are ~150 M, so the drop is noise there.

### `index_key_wrap` +2.72% and `thread_check_reader_set` +91.06%: the drop of the context (#4130)

#4130 (#3609, a member's removal rotation) moved two rows past the 2% limit. Both lines take
their count from `run-1.snapshot` in the `measured-instructions-snapshot` artifact of its gate
run 52280065095; the other 49 are unchanged. `v2::index_key_open.v1` rose by about the same
amount as the wrap (+55,440) and stays inside the limit at +1.61%, so its line is unchanged too.

| Row | Snapshot before | Runner, #4130 |
|---|---|---|
| `v2::index_key_wrap.v1` | 2,067,628 | 2,123,826 |
| `v2::thread_check_reader_set.gen_2` | 361,832 | 691,311 |

**Where it is.** Both benches consume their `HubContext`, so its drop is inside the measured
region. Callgrind profiles of the base (3a656271c) and the head (aa7c50f89) in the gate's image
put the increase there. On the host that made them the base's `thread_check_reader_set` reads
361,832, the snapshot's own figure, and every other count it reproduces is within 0.04% of the runner's:

| | `index_key_wrap` | `thread_check_reader_set` |
|---|---|---|
| Whole row | 2,067,336 -> 2,123,809 (+56,473) | 361,832 -> 691,281 (+329,449) |
| Drop of `HubContext`, inclusive | 206,139 -> 261,974 (+55,835) | 350,564 -> 680,295 (+329,731) |
| `malloc_consolidate` | 71,338 -> 109,893 | 114,190 -> 348,714 |
| `unlink_chunk` | 28,875 -> 45,176 | 52,522 -> 146,922 |
| Everything outside glibc's `malloc.c` | 1,806,037 -> 1,806,632 (+595) | 42,178 -> 42,730 (+552) |

`free` itself costs the same on both sides. The +552 to +595 is the drop of the new, empty maps.
The wrap and the reader-set check run the same instructions as before.

**What moves it.** Four scratch builds, same image, none of them committed:

| Tree | `index_key_wrap` | `thread_check_reader_set` |
|---|---|---|
| Base | 2,067,336 | 361,832 |
| Base + the `departures` field of `EpochWindow`, never filled | 2,131,788 | 197,110 |
| Base + every field #4130 keeps, never filled | 2,131,918 | 358,960 |
| Base + the member-list copies `observe_membership` now makes | 2,074,855 | 197,286 |
| Head | 2,123,809 | 691,281 |
| Head without those copies | 2,131,846 | 358,960 |

- **`index_key_wrap` is the cost of state the rule needs.** The empty `departures` field alone
  brings the whole increase, and `index_key_open`'s with it (3,431,965 -> 3,496,659). A context
  holds one `EpochWindow` per group, and a member's removal rotation is checked against the
  departures recorded there, so the field has to be kept. It makes the map's nodes larger, and
  glibc then does more consolidating when the context is freed.
- **`thread_check_reader_set` is heap layout.** It reads anywhere from 197,110 to 691,281 over
  these six trees, and no change has a consistent sign: the member-list copies lower it by 45%
  on the base and raise it by 93% on the head. See the #4112 section for why this row does that.

**Not avoidable work in production.** The member-list copies are the one candidate, and
`chains::hub_chain_verify`, which runs them on every link, does not see them: taking them out of
the head moves `links_100` by +0.05% and `links_1000` by -0.02%.

### Wall clock

`wall_clock.rs` reports the same operations (`v2_*` groups) and the sizes the gate does
not run: `adopt_grants` 300 grants, `pending_grants` 200 members of 2 devices, `load_hub`
with 300 held epochs, `hub_chain_verify` 2,500 and 5,000 links, and open-list 500 and 2,000.
