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
and bootstraps it (downloads `rustup-init` from `static.rust-lang.org`, checks it
against the published sha256, runs it with no toolchain), so the next job on the
runner restores it. When the bootstrap cannot, the step prints what it observed:
the path it looked for, `PATH`, every `rustup` that answers by name, the
directory listing and `rustup-init`'s exit status. Read that before assuming a
cause.
