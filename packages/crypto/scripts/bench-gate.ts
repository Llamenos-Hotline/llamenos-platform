#!/usr/bin/env bun
/**
 * The crate's instruction-count gate: the ONE entry point CI calls for crate
 * performance (#3014 stage 2, spec §4.2).
 *
 *   bun packages/crypto/scripts/bench-gate.ts            # check (the gate)
 *   bun packages/crypto/scripts/bench-gate.ts update     # rewrite the snapshot
 *
 *   --tolerance=<percent>   default 2 (spec §4.2)
 *   --from=<file>           read gungraun's `--output-format=json` output
 *                           from a file instead of running the benches
 *   --measured=<file>       `check` only: also write what this run measured to
 *                           <file>, byte for byte what `update` would have written
 *                           to the snapshot (same header, same environment). CI
 *                           keeps each gate run's counts this way instead of
 *                           measuring again with `update` (#4104).
 *
 * `check` runs `cargo bench --bench instructions` under callgrind at production
 * Argon2id parameters and compares every operation's instruction count with
 * `packages/crypto/benches/instructions.snapshot`. It fails (exit 1) when an
 * operation is more than the tolerance away in EITHER direction, or when an
 * operation was added or removed without the snapshot changing.
 *
 * Exit codes: 0 pass · 1 the gate failed (a performance change the PR did not
 * record) · 2 the gate could not run (no valgrind, no runner, a build error).
 * Exit 2 is never a pass: a gate that cannot measure must not look green.
 *
 * Requirements, all Linux: `valgrind` (>= 3.22) and `gungraun-runner` at the
 * version of the `gungraun` dev-dependency on PATH.
 *   cargo install gungraun-runner --version <that version> --locked
 * Nothing here runs on the iOS CI Mac (spec P1, P2).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compare,
  DEFAULT_TOLERANCE_PERCENT,
  parseCallgrindJson,
  parseSnapshot,
  renderSnapshot,
  report,
} from './bench-gate-lib';

const CRATE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = join(CRATE_DIR, 'benches', 'instructions.snapshot');

function run(cmd: string[], what: string): { stdout: string; stderr: string } {
  let proc;
  try {
    proc = Bun.spawnSync(cmd, { cwd: CRATE_DIR, stdout: 'pipe', stderr: 'pipe', env: process.env });
  } catch (error) {
    throw new Error(`${what}: could not start \`${cmd[0]}\` (${(error as Error).message})`);
  }
  if (proc.exitCode !== 0) {
    throw new Error(
      `${what} failed (exit ${proc.exitCode}):\n${proc.stderr.toString().trimEnd().split('\n').slice(-25).join('\n')}`,
    );
  }
  return { stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

function version(cmd: string[], what: string): string {
  return run(cmd, what).stdout.trim().split('\n')[0] ?? '';
}

/** The version Cargo.lock pins; the installed runner must be exactly this one. */
function lockedVersion(crate: string): string {
  const lock = readFileSync(join(CRATE_DIR, 'Cargo.lock'), 'utf8');
  const match = new RegExp(`name = "${crate}"\\nversion = "([^"]+)"`).exec(lock);
  const found = match?.[1];
  if (found === undefined) throw new Error(`${crate} is not in packages/crypto/Cargo.lock`);
  return found;
}

/** What the counts depend on: recorded in the snapshot, compared on `check`. */
function environment(): Record<string, string> {
  return {
    valgrind: version(['valgrind', '--version'], 'valgrind'),
    gungraun: lockedVersion('gungraun'),
    rustc: version(['rustc', '--version'], 'rustc'),
    arch: `${process.arch}-${process.platform}`,
  };
}

function benchmark(): Map<string, number> {
  if (!Bun.which('gungraun-runner')) {
    throw new Error(
      `gungraun-runner is not on PATH: cargo install gungraun-runner --version ${lockedVersion('gungraun')} --locked`,
    );
  }
  // Production parameters, by construction: the only feature is `bench-seams` (seeded
  // thread-key mints, src/bench_seams.rs; it changes no cost parameter), on the shipped
  // release profile. The bench binary also asserts the Argon2id constants at start-up,
  // and `kdf_params.rs` refuses to compile `test-kdf` into a release-profile build.
  const { stdout } = run(
    ['cargo', 'bench', '--bench', 'instructions', '--features', 'bench-seams', '--', '--output-format=json'],
    'cargo bench --bench instructions --features bench-seams',
  );
  return parseCallgrindJson(stdout);
}

function argValue(args: string[], flag: string): string | undefined {
  const hit = args.find((a) => a.startsWith(`${flag}=`));
  return hit?.slice(flag.length + 1);
}

function main(): number {
  const args = process.argv.slice(2);
  const command = args.find((a) => !a.startsWith('--')) ?? 'check';
  if (command !== 'check' && command !== 'update') {
    console.error(`unknown command "${command}": use \`check\` or \`update\``);
    return 2;
  }
  const tolerance = Number(argValue(args, '--tolerance') ?? DEFAULT_TOLERANCE_PERCENT);
  const from = argValue(args, '--from');
  const measured = argValue(args, '--measured');
  if (measured !== undefined && command !== 'check') {
    console.error('--measured is for `check`; `update` already writes the snapshot');
    return 2;
  }

  const actual = from ? parseCallgrindJson(readFileSync(from, 'utf8')) : benchmark();
  // The environment the counts came from, exactly as `update` records it.
  const env = from ? undefined : environment();
  const recorded: Record<string, string> = env ?? { source: from ?? '' };

  if (command === 'update') {
    writeFileSync(SNAPSHOT, renderSnapshot(actual, recorded));
    console.log(`wrote ${actual.size} operation(s) to packages/crypto/benches/instructions.snapshot`);
    return 0;
  }

  // Written before the comparison, so a run that fails the gate still leaves
  // what it measured.
  if (measured !== undefined) {
    writeFileSync(measured, renderSnapshot(actual, recorded));
    console.log(`wrote what this run measured (${actual.size} operation(s)) to ${measured}`);
  }

  if (!existsSync(SNAPSHOT)) {
    console.error('packages/crypto/benches/instructions.snapshot does not exist: run `update` and commit it');
    return 2;
  }
  const snapshot = parseSnapshot(readFileSync(SNAPSHOT, 'utf8'));
  if (env) {
    for (const key of ['valgrind', 'gungraun', 'rustc'] as const) {
      const was = snapshot.environment.get(key);
      if (was !== undefined && was !== env[key]) {
        console.warn(
          `note: ${key} differs from the snapshot's (${was} -> ${env[key]}). Counts can move with it; ` +
            'if the gate fails only for that reason, re-record with `update` in a PR that says so.',
        );
      }
    }
  }
  const comparison = compare(snapshot.counts, actual, tolerance);
  console.log(report(comparison, tolerance));
  return comparison.pass ? 0 : 1;
}

try {
  process.exit(main());
} catch (error) {
  console.error(`instruction gate could not run: ${(error as Error).message}`);
  process.exit(2);
}
