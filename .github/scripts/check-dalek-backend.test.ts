// Mutation proof for the RUSTSEC-2026-0620 backend guard (#3204).
//
// A guard that has only ever been seen passing proves nothing, so every test
// here starts from a tree that passes and applies ONE mutation that the guard
// claims to catch. The mutation list is the guard's contract: if a mutation
// stops failing, the exemption in deny.toml / apps/desktop/.cargo/audit.toml no
// longer rests on anything.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { effectiveRustc, findViolations, isScanned, STABLE_CHANNEL, toolchainChannel } from "./check-dalek-backend.ts";

const STABLE_VV = "rustc 1.90.0 (1159e78c4 2025-09-14)\nbinary: rustc\nrelease: 1.90.0\nLLVM version: 20.1.8\n";
const NIGHTLY_VV = "rustc 1.92.0-nightly (abc 2025-10-01)\nbinary: rustc\nrelease: 1.92.0-nightly\n";
const CLEAN_CFG = 'target_arch="x86_64"\ntarget_feature="avx2"\ntarget_feature="sse2"\n';
const IFMA_CFG = `${CLEAN_CFG}target_feature="avx512ifma"\ntarget_feature="avx512vl"\n`;

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "dalek-guard-"));
  roots.push(root);
  const base: Record<string, string> = {
    "apps/desktop/rust-toolchain.toml": '[toolchain]\nchannel = "1.90.0"\n',
    "packages/crypto/rust-toolchain.toml": '[toolchain]\nchannel = "stable"\n',
    ".github/workflows/ci.yml": "jobs:\n  a:\n    env:\n      RUSTFLAGS: -D warnings\n    steps:\n      - run: cargo test\n",
    "apps/desktop/.cargo/config.toml": "[build]\njobs = 4\n",
    "scripts/build.sh": "#!/bin/sh\ncargo build --release\n",
    ...files,
  };
  for (const [rel, text] of Object.entries(base)) {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

const check = (files: Record<string, string> = {}, over: { env?: Record<string, string>; vv?: string; cfg?: string } = {}) =>
  findViolations({
    root: tree(files),
    env: over.env ?? {},
    rustc: { versionVerbose: over.vv ?? STABLE_VV, cfg: over.cfg ?? CLEAN_CFG },
  });

describe("baseline", () => {
  test("a stable, flag-free tree passes", () => {
    expect(check()).toEqual([]);
  });

  test("benign RUSTFLAGS, an unrelated cfg and a comment naming a forbidden flag are not violations", () => {
    expect(
      check(
        { "scripts/note.sh": "# never pass -C target-cpu=native here\ncargo build\n" },
        { env: { RUSTFLAGS: "-D warnings --cfg tokio_unstable" } },
      ),
    ).toEqual([]);
  });
});

describe("mutations the guard must catch", () => {
  test("toolchain file moved to nightly", () => {
    const v = check({ "apps/desktop/rust-toolchain.toml": '[toolchain]\nchannel = "nightly-2026-11-01"\n' });
    expect(v.join("\n")).toMatch(/apps\/desktop\/rust-toolchain\.toml.*nightly-2026-11-01.*not stable/);
  });

  test("toolchain file moved to beta", () => {
    expect(check({ "packages/crypto/rust-toolchain.toml": '[toolchain]\nchannel = "beta"\n' })).toHaveLength(1);
  });

  test("toolchain file loses its channel", () => {
    expect(check({ "apps/desktop/rust-toolchain.toml": "[toolchain]\ntargets = []\n" }).join()).toMatch(/no `channel`/);
  });

  test("legacy plain-text rust-toolchain file naming nightly", () => {
    expect(check({ "apps/desktop/rust-toolchain": "nightly\n" })).toHaveLength(1);
  });

  test("rustc itself is a nightly (RUSTUP_TOOLCHAIN override)", () => {
    expect(check({}, { vv: NIGHTLY_VV }).join()).toMatch(/1\.92\.0-nightly is not a stable release/);
  });

  test("rustc -vV printing no release line is a failure, not a pass", () => {
    expect(check({}, { vv: "garbage" })).toHaveLength(1);
  });

  test("rustc --print cfg shows avx512ifma", () => {
    expect(check({}, { cfg: IFMA_CFG }).join()).toMatch(/avx512ifma/);
  });

  test.each([
    ["RUSTFLAGS", "-C target-cpu=native"],
    ["RUSTFLAGS", "-C target-feature=+avx512ifma,+avx512vl"],
    ["RUSTFLAGS", "--cfg curve25519_dalek_backend=\"unstable_avx512\""],
    ["RUSTFLAGS", "--cfg nightly"],
    ["CARGO_BUILD_RUSTFLAGS", "-Ctarget-cpu=x86-64-v4"],
    ["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS", "-C target-cpu=native"],
    ["CARGO_ENCODED_RUSTFLAGS", "-Ctarget-feature=+avx512ifma"],
    ["RUSTC_BOOTSTRAP", "1"],
  ])("env %s=%s", (name, value) => {
    expect(check({}, { env: { [name]: value } }).join()).toContain(`env ${name}=`);
  });

  test("RUSTC_BOOTSTRAP=0 is not a violation", () => {
    expect(check({}, { env: { RUSTC_BOOTSTRAP: "0" } })).toEqual([]);
  });

  test(".cargo/config.toml sets target-cpu", () => {
    const v = check({ "apps/desktop/.cargo/config.toml": '[build]\nrustflags = ["-C", "target-cpu=native"]\n' });
    expect(v.join()).toMatch(/apps\/desktop\/\.cargo\/config\.toml:2/);
  });

  test("extension-less .cargo/config sets a target feature", () => {
    expect(check({ "packages/crypto/.cargo/config": '[target.x86_64-unknown-linux-gnu]\nrustflags = ["-Ctarget-feature=+avx512ifma"]\n' })).not.toEqual([]);
  });

  test("a workflow env sets the backend cfg", () => {
    const v = check({ ".github/workflows/release.yml": 'env:\n  RUSTFLAGS: --cfg curve25519_dalek_backend="avx512"\n' });
    expect(v.join()).toMatch(/\.github\/workflows\/release\.yml:2/);
  });

  test("a local composite action sets target-cpu", () => {
    expect(check({ ".github/actions/rust/action.yml": "runs:\n  steps:\n    - run: RUSTFLAGS='-C target-cpu=native' cargo build\n" })).not.toEqual([]);
  });

  test("a Dockerfile sets target-cpu", () => {
    expect(check({ "Dockerfile.build": "ENV RUSTFLAGS=-Ctarget-cpu=native\n" })).not.toEqual([]);
  });

  test("a build script exports RUSTC_BOOTSTRAP", () => {
    expect(check({ "scripts/build.sh": "export RUSTC_BOOTSTRAP=1\ncargo build\n" })).not.toEqual([]);
  });

  test.each([
    ["a workflow's dtolnay/rust-toolchain@nightly", ".github/workflows/x.yml", "      - uses: dtolnay/rust-toolchain@nightly\n"],
    ["a workflow's toolchain: nightly input", ".github/workflows/x.yml", "        with:\n          toolchain: nightly\n"],
    ["a quoted toolchain: 'beta' input", ".github/actions/r/action.yml", "          toolchain: 'beta'\n"],
    ["cargo +nightly in a script", "scripts/build.sh", "cargo +nightly build\n"],
    ["rustup default nightly in a Dockerfile", "Dockerfile.build", "RUN rustup default nightly\n"],
    ["RUSTUP_TOOLCHAIN: nightly in a workflow env", ".github/workflows/x.yml", "    env:\n      RUSTUP_TOOLCHAIN: nightly\n"],
  ])("non-stable selector: %s", (_n, file, text) => {
    expect(check({ [file]: text })).not.toEqual([]);
  });

  // rustup's own selector takes no `+`: `rustup run nightly cargo build` builds
  // with nightly while every toolchain file still says stable (#3208 review).
  test("rustup run nightly cargo build in a build script", () => {
    const v = check({ "scripts/build.sh": "#!/bin/sh\nrustup run nightly cargo build --release\n" });
    expect(v.join()).toMatch(/scripts\/build\.sh:2: rustup run nightly cargo build/);
  });

  test.each([
    ["rustup run beta in a workflow step", ".github/workflows/x.yml", "      - run: rustup run beta cargo build\n"],
    ["rustup run with a dated nightly", "scripts/build.sh", "rustup run nightly-2026-11-01 cargo build\n"],
    ["rustup run with a flag before the toolchain", "scripts/build.sh", "rustup run --install nightly cargo build\n"],
    ["rustup with a global flag before run", "Dockerfile.build", "RUN rustup --verbose run nightly cargo build\n"],
    ["rustup install nightly", "Dockerfile.build", "RUN rustup install nightly\n"],
    ["rustup +nightly as a toolchain override", "scripts/build.sh", "rustup +nightly target add x86_64-unknown-linux-gnu\n"],
    ["cross +nightly", "scripts/build.sh", "cross +nightly build --target aarch64-unknown-linux-gnu\n"],
    ["--toolchain nightly", ".github/actions/r/action.yml", "    - run: rustup target add --toolchain nightly aarch64-apple-ios\n"],
    ["--toolchain=beta", "scripts/build.sh", "rustup component add clippy --toolchain=beta\n"],
    ["a package.json script with cargo +nightly", "package.json", '{\n  "scripts": { "build:rust": "cargo +nightly build" }\n}\n'],
    ["a flatpak rust-nightly SDK extension", "flatpak/org.example.App.yml", "sdk-extensions:\n  - org.freedesktop.Sdk.Extension.rust-nightly\n"],
    ["a justfile recipe", "deploy/ansible/justfile", "build:\n    cargo +beta build\n"],
  ])("non-stable selector: %s", (_n, file, text) => {
    expect(check({ [file]: text })).not.toEqual([]);
  });

  test.each([
    ["the crypto crate's mobile build script", "packages/crypto/scripts/build-mobile.sh"],
    ["an app's nested scripts/ helper", "apps/ios/scripts/native-backend.ts"],
    ["a shell script outside any scripts/ dir", "start-server.sh"],
  ])("nested build file is scanned: %s", (_n, file) => {
    expect(check({ [file]: "cargo +nightly build\n" }).join()).toContain(`${file}:1`);
  });

  test.each([
    ["a workflow env pointing RUSTC at another compiler", ".github/workflows/x.yml", "    env:\n      RUSTC: /opt/rust-nightly/bin/rustc\n"],
    ["a script exporting RUSTC", "packages/crypto/scripts/build-mobile.sh", "export RUSTC=/opt/rust-nightly/bin/rustc\n"],
    ["an inline RUSTC= prefix", "scripts/build.sh", "RUSTC=$HOME/nightly/rustc cargo build\n"],
    ["CARGO_BUILD_RUSTC in a Dockerfile", "Dockerfile.build", "ENV CARGO_BUILD_RUSTC=/usr/local/nightly/rustc\n"],
    ["[build] rustc in a .cargo/config.toml", "apps/desktop/.cargo/config.toml", '[build]\nrustc = "/opt/rust-nightly/bin/rustc"\n'],
  ])("compiler override: %s", (_n, file, text) => {
    expect(check({ [file]: text }).join()).toMatch(/overrides the compiler cargo uses/);
  });

  test.each(["nightly", "beta", "nightly-x86_64-unknown-linux-gnu"])("env RUSTUP_TOOLCHAIN=%s", (v) => {
    expect(check({}, { env: { RUSTUP_TOOLCHAIN: v } }).join()).toContain("env RUSTUP_TOOLCHAIN=");
  });

  test.each(["stable", "1.90.0", "stable-x86_64-unknown-linux-gnu"])("env RUSTUP_TOOLCHAIN=%s is fine", (v) => {
    expect(check({}, { env: { RUSTUP_TOOLCHAIN: v } })).toEqual([]);
  });

  test("two mutations are both reported", () => {
    expect(check({ "apps/desktop/rust-toolchain.toml": '[toolchain]\nchannel = "nightly"\n' }, { cfg: IFMA_CFG })).toHaveLength(2);
  });
});

describe("stable forms the selector must NOT flag", () => {
  test.each([
    ["scripts/build.sh", "rustup run stable cargo build\n"],
    ["scripts/build.sh", "rustup run 1.90.0 cargo build\n"],
    ["scripts/build.sh", "cargo +stable build\n"],
    ["scripts/build.sh", "rustup default stable\n"],
    [".github/workflows/x.yml", "      - run: rustup target add aarch64-apple-darwin\n"],
    [".github/workflows/x.yml", "    env:\n      RUSTC_WRAPPER: sccache\n"],
    ["flatpak/org.example.App.yml", "sdk-extensions:\n  - org.freedesktop.Sdk.Extension.rust-stable\n"],
    ["scripts/build.sh", 'rustc_path="$(command -v rustc)"\n'],
    ["scripts/ci/x.test.ts", 'const line = "cargo +nightly build";\n'],
  ])("%s: %s", (file, text) => {
    expect(check({ [file]: text })).toEqual([]);
  });
});

describe("helpers", () => {
  test("STABLE_CHANNEL", () => {
    for (const ok of ["stable", "1.90.0", "1.90"]) expect(STABLE_CHANNEL.test(ok)).toBe(true);
    for (const bad of ["nightly", "beta", "nightly-2026-01-01", "1.90.0-beta.1", "stable-x86_64-unknown-linux-gnu-nightly", ""]) {
      expect(STABLE_CHANNEL.test(bad)).toBe(false);
    }
  });

  test("effectiveRustc follows cargo's precedence", () => {
    expect(effectiveRustc({})).toBe("rustc");
    expect(effectiveRustc({ CARGO_BUILD_RUSTC: "/b/rustc" })).toBe("/b/rustc");
    expect(effectiveRustc({ RUSTC: "/a/rustc", CARGO_BUILD_RUSTC: "/b/rustc" })).toBe("/a/rustc");
  });

  test("isScanned skips only the guard's own files and tests", () => {
    expect(isScanned(".github/scripts/check-dalek-backend.ts")).toBe(false);
    expect(isScanned(".github/scripts/check-dalek-backend.test.ts")).toBe(false);
    expect(isScanned(".github/scripts/detect-changed-platforms.sh")).toBe(true);
    expect(isScanned("packages/crypto/scripts/build-mobile.sh")).toBe(true);
    expect(isScanned("scripts/ci/mac-rust-toolchain.test.ts")).toBe(false);
    expect(isScanned("apps/desktop/src/lib.rs")).toBe(false);
  });

  test("toolchainChannel reads both file forms", () => {
    expect(toolchainChannel("rust-toolchain.toml", '[toolchain]\nchannel = "1.90.0"\n')).toBe("1.90.0");
    expect(toolchainChannel("rust-toolchain", "stable\n")).toBe("stable");
  });
});

// End to end through the real CLI: a fake `rustc` on PATH, so the whole path
// (spawn, RUSTFLAGS forwarded to `--print cfg`, exit codes) is exercised, not
// only the pure function. Run from the repo so `import.meta.main` is true.
describe("CLI", () => {
  const script = join(import.meta.dir, "check-dalek-backend.ts");

  function runCli(root: string, shim: string | null, env: Record<string, string> = {}) {
    const bin = mkdtempSync(join(tmpdir(), "dalek-bin-"));
    roots.push(bin);
    if (shim !== null) {
      writeFileSync(join(bin, "rustc"), shim);
      chmodSync(join(bin, "rustc"), 0o755);
    }
    return spawnSync(process.execPath, [script, root], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/tmp", ...env },
      encoding: "utf8",
    });
  }

  // Prints IFMA in `--print cfg` only when RUSTFLAGS names it, like real rustc.
  const shim = (vv: string) =>
    `#!/bin/sh\ncase "$1" in\n  -vV) printf '%s' '${vv}' ;;\n  --print) case "$*" in *avx512ifma*|*target-cpu=native*) printf 'target_feature="avx512ifma"\\n' ;; *) printf 'target_arch="x86_64"\\n' ;; esac ;;\nesac\n`;

  test("passes on a clean tree", () => {
    const r = runCli(tree({}), shim(STABLE_VV));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("ok — rustc 1.90.0");
  });

  test("fails on a nightly rustc", () => {
    const r = runCli(tree({}), shim(NIGHTLY_VV));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not a stable release");
  });

  test("forwards RUSTFLAGS to `rustc --print cfg` and fails on IFMA", () => {
    const r = runCli(tree({}), shim(STABLE_VV), { RUSTFLAGS: "-C target-cpu=native" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("avx512ifma");
  });

  // A `RUSTC` pointing at a nightly that is not on PATH: the PATH rustc is
  // stable, so only probing the compiler cargo would use can see it.
  test("probes the RUSTC override, not the PATH rustc", () => {
    const off = mkdtempSync(join(tmpdir(), "dalek-offpath-"));
    roots.push(off);
    writeFileSync(join(off, "rustc"), shim(NIGHTLY_VV));
    chmodSync(join(off, "rustc"), 0o755);
    const r = runCli(tree({}), shim(STABLE_VV), { RUSTC: join(off, "rustc") });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("1.92.0-nightly is not a stable release");
  });

  test("exits 2 when the RUSTC override cannot be run", () => {
    const r = runCli(tree({}), shim(STABLE_VV), { RUSTC: "/nonexistent/rustc" });
    expect(r.status).toBe(2);
  });

  test("exits 2, never 0, when rustc cannot be run", () => {
    const r = runCli(tree({}), null);
    expect(r.status).toBe(2);
  });
});
