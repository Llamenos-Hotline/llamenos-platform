# Mac CI runners: the per-runner Rust toolchain

Each self-hosted Mac runner owns `~/.ci-rust/<runner>/{rustup,cargo}` (see
`scripts/ci/mac-rust-toolchain.sh`). `cargo/bin/rustup` is the one real file in
there; `cargo`, `rustc` and the other 11 entries are symlinks to it.

## Symptom (#3314)

`ios-build-test` / `ios-compile-check` fails in under a minute at **Install Rust
stable** and every `cargo/bin` proxy on the runner dangles (`ls -l` shows
`cargo -> rustup` with no `rustup` beside it). The toolchain under `rustup/` is
intact.

## What removed it

`swatinem/rust-cache` deletes every regular file that was in `$CARGO_HOME/bin`
when it **saves** a cache. It saves only on a rust-cache miss, so the gate stays
green while caches hit and goes red after the first miss (a crypto source or
lockfile change). The workflows pass `cache-bin: false` on every Mac job so it
never touches that directory; `scripts/ci/mac-rust-toolchain.test.ts` fails if a
Mac `rust-cache` step loses it.

A job that skips the toolchain step because the XCFramework cache hit never
notices a missing `rustup`, so a runner can sit broken until the next miss.

## Repair

None by hand. `mac-rust-toolchain.sh setup` notices `cargo/bin/rustup` is absent
and bootstraps it (downloads the pinned `rustup-init` from the versioned archive
path on `static.rust-lang.org`, checks it against the sha256 committed in
`scripts/ci/mac-rustup-init.pins`, runs it with no toolchain), so the next job on
the runner restores it. When the bootstrap cannot, the step prints what it observed:
the path it looked for, `PATH`, every `rustup` that answers by name, the
directory listing and `rustup-init`'s exit status. Read that before assuming a
cause.

## The pinned rustup-init (#3316)

`scripts/ci/mac-rustup-init.pins` commits one rustup version and a sha256 per Mac
host triple. The binary is fetched from
`https://static.rust-lang.org/rustup/archive/<version>/<triple>/rustup-init` and
compared with the committed digest; no `.sha256` is fetched, because whoever can
serve the binary can serve its digest. A mismatch, or a failed download, stops
the job with `rustup-init was not run`. There is no fallback to the moving
`rustup/dist` path: a bootstrap that fails here is reported, not routed around.

**Bumping** is a reviewed change and trust-on-first-use (rustup publishes no
per-binary digest through any other channel). The PR records, for each triple, the
archive URL, the digest, and what it was compared against: the archive's own
`.sha256` file, and a second download from a different network (the hosted runner
and the Mac runner) giving the same bytes. Never edit a digest to make a failing
bootstrap pass: a digest that no longer matches is the check working.

Pinned at 1.29.3, compared on 2026-12-03: the archive `.sha256` for both triples,
`static.rust-lang.org/rustup/dist` (the same release then), and a download made on
`rhondas-Mac-mini.local` all gave the committed digests.
