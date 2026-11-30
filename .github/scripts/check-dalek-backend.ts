#!/usr/bin/env bun
/**
 * Guard for the RUSTSEC-2026-0620 exemption: prove, on every CI run, that no
 * build of ours can select curve25519-dalek's AVX-512 backend.
 *
 * Why this exists (#3204). RUSTSEC-2026-0620 is a wrong-result bug in the
 * AVX-512 (IFMA) scalar-multiplication backend. `apps/desktop` still resolves
 * curve25519-dalek 4.1.3 through `tauri-plugin-stronghold -> iota-crypto`, and
 * no 4.x release carries the fix, so `deny.toml` and the desktop
 * `.cargo/audit.toml` carry a dated ignore. That ignore is honest only while
 * the backend cannot be selected, and in 4.1.3 that is decided by the
 * toolchain CHANNEL, not by flags: the AVX-512 path is compiled only under
 * `cfg(nightly)` and picked at run time from the CPU. So the exemption rests on
 * two build properties that nothing else enforces:
 *
 *   1. every toolchain we build with is the STABLE channel, and
 *   2. nothing sets a target feature / backend cfg that turns IFMA on
 *      (`-C target-cpu=native` on an AVX-512 host, `+avx512ifma`,
 *      `--cfg curve25519_dalek_backend=...`, `RUSTC_BOOTSTRAP`, `--cfg nightly`).
 *
 * Without this guard a later `target-cpu=native` or a nightly pin would make
 * the advisory live again while the ignore kept CI quiet. Landing the ignore
 * without this check is the thing the operator ruled out (#3201).
 *
 * What it checks:
 *   - every rust-toolchain(.toml) names `stable` or a plain `N.N[.N]` release;
 *   - `rustc -vV` reports no `-nightly` / `-dev` / `-beta` suffix;
 *   - `rustc --print cfg`, given the effective RUSTFLAGS, has no
 *     `target_feature="avx512ifma"`;
 *   - none of the rustflags / RUSTUP_TOOLCHAIN env vars carries a forbidden flag
 *     or a non-stable toolchain, and none of `.cargo/config*`, workflows, local
 *     actions, Dockerfiles, scripts/, deploy/ or `.mise.toml` does either — a
 *     `toolchain: nightly`, `rust-toolchain@beta`, `cargo +nightly` or
 *     `rustup default nightly` in another job is caught here (comment lines
 *     are ignored).
 *
 * Exit codes:
 *   0  every property holds
 *   1  at least one property is violated (each is printed)
 *   2  the check could not be performed (rustc missing/unrunnable). "Could not
 *      look" is never "fine".
 *
 * Usage: bun .github/scripts/check-dalek-backend.ts [repo-root]   (default: cwd)
 * `rustc` is run from a temp directory so a rust-toolchain file in the repo
 * cannot make rustup download a different toolchain mid-check.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/** A flag that can select, or is needed to select, the AVX-512 backend. */
export const FORBIDDEN_FLAG =
  /target[-_]cpu|target[-_]feature|avx512|curve25519_dalek_backend|RUSTC_BOOTSTRAP|--cfg[ =]+["']?nightly/i;

/**
 * A non-stable toolchain SELECTOR in a build file: `toolchain: nightly`,
 * `dtolnay/rust-toolchain@nightly`, `cargo +beta`, `rustup default nightly`,
 * `RUSTUP_TOOLCHAIN=nightly`. The `rustc -vV` check sees only the toolchain of
 * the job that runs this guard; this is what reaches the others.
 */
export const NON_STABLE_SELECTOR =
  /toolchain:\s*["']?(nightly|beta)|rust-toolchain@(nightly|beta)|\b(cargo|rustc|rustup run)\s+\+(nightly|beta)|rustup\s+(default|override\s+set|toolchain\s+install)\s+(nightly|beta)|RUSTUP_TOOLCHAIN["']?\s*[:=]\s*["']?(nightly|beta)/i;

/** Env vars rustc/cargo read flags or a toolchain override from. */
const FLAG_ENV = /^(RUSTUP_TOOLCHAIN|RUSTFLAGS|RUSTDOCFLAGS|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_RUSTFLAGS|CARGO_TARGET_.+_RUSTFLAGS|RUSTC_BOOTSTRAP)$/;

const SKIP_DIRS = new Set(["node_modules", "target", ".git", "dist", ".gradle", "build", "Pods", "DerivedData"]);

export interface RustcOutput {
  /** `rustc -vV` */
  versionVerbose: string;
  /** `rustc --print cfg` run with the effective RUSTFLAGS */
  cfg: string;
}

export interface Inputs {
  root: string;
  env: Record<string, string | undefined>;
  rustc: RustcOutput;
}

function walk(dir: string, visit: (path: string) => void): void {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) walk(path, visit);
    else if (st.isFile()) visit(path);
  }
}

/** `channel = "..."` of a rust-toolchain.toml, or the bare name of a legacy `rust-toolchain` file. */
export function toolchainChannel(file: string, text: string): string | null {
  if (file.endsWith(".toml")) {
    const m = text.match(/^\s*channel\s*=\s*["']([^"']+)["']/m);
    return m ? m[1] : null;
  }
  return text.trim().split(/\s+/)[0] || null;
}

export const STABLE_CHANNEL = /^(stable|\d+\.\d+(\.\d+)?)$/;

/** Files whose non-comment lines must not name a forbidden flag. */
function isScanned(rel: string): boolean {
  const base = rel.split("/").pop() ?? rel;
  if (/(^|\/)\.cargo\/config(\.toml)?$/.test(rel)) return true;
  if (/^\.github\/(workflows|actions)\/.+\.ya?ml$/.test(rel)) return true;
  if (/^Dockerfile/.test(base) || /\.Dockerfile$/.test(base)) return true;
  if (/^scripts\/.+\.(sh|ts|mjs|js)$/.test(rel)) return true;
  if (/^deploy\/.+\.(ya?ml|sh|j2)$/.test(rel)) return true;
  return rel === ".mise.toml";
}

export function findViolations({ root, env, rustc }: Inputs): string[] {
  const out: string[] = [];

  for (const [name, value] of Object.entries(env)) {
    if (!FLAG_ENV.test(name) || !value) continue;
    const bad =
      name === "RUSTC_BOOTSTRAP"
        ? value !== "0"
        : name === "RUSTUP_TOOLCHAIN"
          ? !STABLE_CHANNEL.test(value.replace(/-(x86_64|aarch64|i686)-.+$/, ""))
          : FORBIDDEN_FLAG.test(value);
    if (bad) out.push(`env ${name}=${value}: selects a non-stable toolchain or a flag that can select the AVX-512 backend`);
  }

  const rel = (p: string) => relative(root, p).split("\\").join("/");
  walk(root, (path) => {
    const r = rel(path);
    const base = r.split("/").pop() ?? r;
    if (base === "rust-toolchain.toml" || base === "rust-toolchain") {
      const channel = toolchainChannel(base, readFileSync(path, "utf8"));
      if (channel === null) out.push(`${r}: no \`channel\` — the toolchain is not pinned to stable`);
      else if (!STABLE_CHANNEL.test(channel)) {
        out.push(`${r}: channel \`${channel}\` is not stable; curve25519-dalek 4.1.x compiles its AVX-512 path under cfg(nightly)`);
      }
    }
    if (!isScanned(r)) return;
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/^\s*(#|\/\/)/.test(line)) return;
        if (FORBIDDEN_FLAG.test(line) || NON_STABLE_SELECTOR.test(line)) {
          out.push(`${r}:${i + 1}: ${line.trim()} — names a non-stable toolchain or a flag that can select the AVX-512 backend`);
        }
      });
  });

  const release = rustc.versionVerbose.match(/^release:\s*(\S+)/m)?.[1];
  if (!release) out.push("`rustc -vV` printed no `release:` line");
  else if (/-(nightly|dev|beta)/.test(release)) out.push(`rustc ${release} is not a stable release`);

  if (/target_feature="avx512ifma"/.test(rustc.cfg)) {
    out.push('`rustc --print cfg` enables target_feature="avx512ifma" under the effective RUSTFLAGS');
  }
  return out;
}

function run(args: string[], env: NodeJS.ProcessEnv, cwd: string): string {
  const r = spawnSync("rustc", args, { env, cwd, encoding: "utf8" });
  if (r.error || r.status !== 0) {
    console.error(`::error::could not run \`rustc ${args.join(" ")}\`: ${r.error?.message ?? r.stderr}`);
    process.exit(2);
  }
  return r.stdout;
}

export function main(root: string): number {
  const cwd = mkdtempSync(join(tmpdir(), "dalek-backend-"));
  const flags = (process.env.RUSTFLAGS ?? "").split(/\s+/).filter(Boolean);
  const rustc: RustcOutput = {
    versionVerbose: run(["-vV"], process.env, cwd),
    cfg: run(["--print", "cfg", ...flags], process.env, cwd),
  };
  const violations = findViolations({ root, env: process.env, rustc });
  const release = rustc.versionVerbose.match(/^release:\s*(\S+)/m)?.[1];
  if (violations.length === 0) {
    console.log(`check-dalek-backend: ok — rustc ${release}, no avx512ifma, no AVX-512 backend selector anywhere in the build config.`);
    return 0;
  }
  for (const v of violations) console.error(`::error::${v}`);
  console.error(
    `check-dalek-backend: ${violations.length} violation(s). RUSTSEC-2026-0620 is exempted in deny.toml and ` +
      "apps/desktop/.cargo/audit.toml ONLY while the AVX-512 backend cannot be selected (#3204); remove the cause, " +
      "or drop the exemption by upgrading (#3207).",
  );
  return 1;
}

if (import.meta.main) process.exit(main(process.argv[2] ?? process.cwd()));
