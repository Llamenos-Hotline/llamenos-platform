/**
 * The comparison half of the crate's instruction-count gate (#3014 stage 2,
 * spec §4.1–§4.2). Pure functions, no process spawning, so the gate's logic is
 * unit-tested on its own (`bench-gate.test.ts`) and `bench-gate.ts` only adds
 * "run cargo, read the snapshot, print, exit".
 *
 * The snapshot is `packages/crypto/benches/instructions.snapshot`: one
 * `<benchmark>\t<instructions>` line per measured operation, behind a `#` header
 * that records the environment the counts came from. It follows the
 * `label-registry.wire.snapshot` pattern — the file changes only by an explicit
 * diff in a pull request, so a number that moves is a number a reviewer sees.
 */

/** Spec §4.2: an operation more than 2% off its snapshot fails the gate. */
export const DEFAULT_TOLERANCE_PERCENT = 2;

/** Benchmark name (`group::function.id`) -> instructions executed (callgrind `Ir`). */
export type Counts = ReadonlyMap<string, number>;

export type Verdict =
  | { kind: 'ok'; name: string; snapshot: number; actual: number; deltaPercent: number }
  /** More instructions than the snapshot allows: a performance regression. */
  | { kind: 'regression'; name: string; snapshot: number; actual: number; deltaPercent: number }
  /** Fewer than the snapshot allows: good news, but the snapshot is now stale and
   *  would hide a later regression of the same size, so it must be updated in
   *  the PR that made the code faster. */
  | { kind: 'stale'; name: string; snapshot: number; actual: number; deltaPercent: number }
  /** In the snapshot, absent from the run: an operation was removed or renamed. */
  | { kind: 'missing'; name: string; snapshot: number }
  /** In the run, absent from the snapshot: an operation was added. */
  | { kind: 'unlisted'; name: string; actual: number };

export interface Comparison {
  verdicts: Verdict[];
  /** True when nothing in `verdicts` is a failure. */
  pass: boolean;
}

/** The environment a snapshot was recorded in, from its `# key: value` header lines. */
export type SnapshotEnvironment = ReadonlyMap<string, string>;

export interface ParsedSnapshot {
  counts: Counts;
  environment: SnapshotEnvironment;
}

/**
 * Read gungraun's `--output-format=json` stdout: one JSON object per
 * benchmark, per line. Returns each benchmark's `Ir` (instructions executed).
 */
export function parseCallgrindJson(stdout: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [index, line] of stdout.split('\n').entries()) {
    if (line.trim() === '') continue;
    let summary: unknown;
    try {
      summary = JSON.parse(line);
    } catch {
      throw new Error(`gungraun output line ${index + 1} is not JSON: ${line.slice(0, 120)}`);
    }
    const name = benchmarkName(summary);
    const ir = instructionCount(summary, name);
    if (counts.has(name)) throw new Error(`benchmark ${name} was reported twice`);
    counts.set(name, ir);
  }
  if (counts.size === 0) throw new Error('gungraun reported no benchmarks');
  return counts;
}

function benchmarkName(summary: unknown): string {
  const s = summary as { module_path?: unknown; id?: unknown };
  if (typeof s.module_path !== 'string') throw new Error('a benchmark summary has no module_path');
  // `instructions::primitives::hpke_x25519_seal_dek` -> `primitives::hpke_x25519_seal_dek`
  const path = s.module_path.split('::').slice(1).join('::');
  return typeof s.id === 'string' && s.id !== '' ? `${path}.${s.id}` : path;
}

function instructionCount(summary: unknown, name: string): number {
  const values = (
    summary as {
      profiles?: { data?: { total?: { metrics?: { Ir?: { values?: { new?: unknown } } } } } }[];
    }
  ).profiles?.[0]?.data?.total?.metrics?.Ir?.values;
  // `values.new` is the count measured NOW; a baseline from an earlier run, if
  // there is one, sits beside it and is never read.
  const value = values?.new;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`benchmark ${name} reported no instruction count (Ir)`);
  }
  // A stripped binary makes callgrind collect nothing: every count is 0. A real
  // operation is never 0 instructions, so that is a broken measurement, not a
  // very fast function.
  if (value <= 0) {
    throw new Error(
      `benchmark ${name} executed 0 instructions: callgrind collected nothing. ` +
        'The bench binary must keep its symbols ([profile.bench] strip = false).',
    );
  }
  return value;
}

/** Parse a snapshot file. `#` lines are comments; `# key: value` lines are the environment. */
export function parseSnapshot(text: string): ParsedSnapshot {
  const counts = new Map<string, number>();
  const environment = new Map<string, string>();
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trimEnd();
    if (line === '') continue;
    if (line.startsWith('#')) {
      const match = /^#\s*([a-z][a-z0-9 _-]*?):\s*(.+)$/i.exec(line);
      const [, key, value] = match ?? [];
      if (key !== undefined && value !== undefined) environment.set(key.toLowerCase(), value);
      continue;
    }
    const fields = line.split('\t');
    const name = fields[0];
    const value = fields[1];
    if (fields.length !== 2 || !name || !value || !/^[1-9][0-9]*$/.test(value)) {
      throw new Error(`snapshot line ${index + 1} is not "<benchmark>\\t<instructions>": ${line}`);
    }
    if (counts.has(name)) throw new Error(`snapshot line ${index + 1}: ${name} is listed twice`);
    counts.set(name, Number(value));
  }
  if (counts.size === 0) throw new Error('the snapshot lists no benchmarks');
  return { counts, environment };
}

/** Render a snapshot. Sorted by name, so a diff only ever shows what moved. */
export function renderSnapshot(counts: Counts, environment: Record<string, string>): string {
  const header = [
    '# Crate instruction-count snapshot (#3014 stage 2): instructions executed by',
    '# each operation of packages/crypto/benches/instructions.rs under callgrind,',
    '# at PRODUCTION parameters.',
    '#',
    '# This is the PR gate for crate performance. `bun packages/crypto/scripts/bench-gate.ts`',
    '# runs the benches and fails when any line is more than the tolerance away from',
    '# the number below, in either direction. A change here is a PERFORMANCE CHANGE:',
    '# say why in the PR. Never regenerate it to make the gate pass without knowing',
    '# which operation moved and why.',
    '#',
    '# Each line is `<group>::<operation>.<case>\\t<instructions>`.',
    '# The counts depend on the toolchain and valgrind that produced them; the',
    '# environment is recorded so a mismatch is visible:',
    '#',
    ...Object.entries(environment).map(([key, value]) => `# ${key}: ${value}`),
    '',
  ];
  const lines = [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, ir]) => `${name}\t${ir}`);
  return [...header, ...lines, ''].join('\n');
}

/**
 * Compare a run with the snapshot. `tolerancePercent` is symmetric: an
 * operation that got more than that much cheaper fails as `stale` for the
 * reason on {@link Verdict}.
 */
export function compare(
  snapshot: Counts,
  actual: Counts,
  tolerancePercent: number = DEFAULT_TOLERANCE_PERCENT,
): Comparison {
  if (!Number.isFinite(tolerancePercent) || tolerancePercent < 0) {
    throw new Error(`the tolerance must be a non-negative percentage, got ${tolerancePercent}`);
  }
  const verdicts: Verdict[] = [];
  for (const [name, expected] of snapshot) {
    const measured = actual.get(name);
    if (measured === undefined) {
      verdicts.push({ kind: 'missing', name, snapshot: expected });
      continue;
    }
    const deltaPercent = ((measured - expected) / expected) * 100;
    const kind =
      deltaPercent > tolerancePercent ? 'regression' : deltaPercent < -tolerancePercent ? 'stale' : 'ok';
    verdicts.push({ kind, name, snapshot: expected, actual: measured, deltaPercent });
  }
  for (const [name, measured] of actual) {
    if (!snapshot.has(name)) verdicts.push({ kind: 'unlisted', name, actual: measured });
  }
  return { verdicts, pass: verdicts.every((v) => v.kind === 'ok') };
}

const fmt = (n: number): string => n.toLocaleString('en-US');
const pct = (n: number): string => `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;

/** A line per verdict, failures first, then a one-line summary and what to do. */
export function report(comparison: Comparison, tolerancePercent: number): string {
  const lines: string[] = [];
  const failing = comparison.verdicts.filter((v) => v.kind !== 'ok');
  for (const v of failing) {
    switch (v.kind) {
      case 'regression':
        lines.push(
          `REGRESSION  ${v.name}: ${fmt(v.snapshot)} -> ${fmt(v.actual)} instructions (${pct(v.deltaPercent)}, limit +${tolerancePercent}%)`,
        );
        break;
      case 'stale':
        lines.push(
          `STALE       ${v.name}: ${fmt(v.snapshot)} -> ${fmt(v.actual)} instructions (${pct(v.deltaPercent)}, limit -${tolerancePercent}%) — faster than the snapshot; update it so the gain is the new floor`,
        );
        break;
      case 'missing':
        lines.push(`MISSING     ${v.name}: in the snapshot (${fmt(v.snapshot)}) but not measured — removed or renamed`);
        break;
      case 'unlisted':
        lines.push(`UNLISTED    ${v.name}: measured (${fmt(v.actual)}) but not in the snapshot — new operation`);
        break;
    }
  }
  const ok = comparison.verdicts.length - failing.length;
  lines.push(
    comparison.pass
      ? `instruction gate: PASS — ${ok} operation(s) within ±${tolerancePercent}% of the snapshot`
      : `instruction gate: FAIL — ${failing.length} of ${comparison.verdicts.length} operation(s) outside ±${tolerancePercent}% of packages/crypto/benches/instructions.snapshot.\n` +
          'If the change is intended, update the snapshot in this PR and say why:\n' +
          '  bun packages/crypto/scripts/bench-gate.ts update',
  );
  return lines.join('\n');
}
