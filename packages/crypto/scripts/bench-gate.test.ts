import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compare,
  parseCallgrindJson,
  parseSnapshot,
  renderSnapshot,
  report,
} from './bench-gate-lib';

const line = (modulePath: string, id: string, ir: number, baseline?: number) =>
  JSON.stringify({
    module_path: modulePath,
    id,
    profiles: [
      {
        data: {
          total: {
            metrics: { Ir: { values: baseline === undefined ? { new: ir } : { new: ir, old: baseline } } },
          },
        },
      },
    ],
  });

describe('parseCallgrindJson', () => {
  test('names a benchmark group::function.id and reads Ir from a first run or a rerun', () => {
    const counts = parseCallgrindJson(
      [
        line('instructions::primitives::ed25519_sign', 'msg32', 400),
        line('instructions::chains::sigchain_verify', 'links_10', 5000, 4000),
      ].join('\n'),
    );
    expect(counts.get('primitives::ed25519_sign.msg32')).toBe(400);
    expect(counts.get('chains::sigchain_verify.links_10')).toBe(5000);
  });

  test('refuses a measurement that collected nothing (a stripped bench binary)', () => {
    expect(() => parseCallgrindJson(line('instructions::g::f', 'x', 0))).toThrow(/0 instructions/);
  });

  test('refuses empty output rather than passing a gate that measured nothing', () => {
    expect(() => parseCallgrindJson('')).toThrow(/no benchmarks/);
  });
});

describe('snapshot', () => {
  const counts = new Map([
    ['b::two.x', 200],
    ['a::one.x', 100],
  ]);

  test('round-trips, sorted, with its environment', () => {
    const text = renderSnapshot(counts, { valgrind: 'valgrind-3.22.0' });
    const parsed = parseSnapshot(text);
    expect([...parsed.counts]).toEqual([
      ['a::one.x', 100],
      ['b::two.x', 200],
    ]);
    expect(parsed.environment.get('valgrind')).toBe('valgrind-3.22.0');
  });

  test('rejects a malformed or duplicated line', () => {
    expect(() => parseSnapshot('a::one.x 100\n')).toThrow(/not "<benchmark>/);
    expect(() => parseSnapshot('a::one.x\t0\n')).toThrow(/not "<benchmark>/);
    expect(() => parseSnapshot('a::one.x\t1\na::one.x\t2\n')).toThrow(/twice/);
  });
});

describe('compare', () => {
  const snapshot = new Map([
    ['a', 1000],
    ['b', 1000],
  ]);

  test('passes inside the tolerance, on both sides', () => {
    const c = compare(snapshot, new Map([['a', 1019], ['b', 981]]), 2);
    expect(c.pass).toBe(true);
  });

  test('fails an operation more than 2% above its snapshot', () => {
    const c = compare(snapshot, new Map([['a', 1021], ['b', 1000]]), 2);
    expect(c.pass).toBe(false);
    expect(c.verdicts.find((v) => v.name === 'a')?.kind).toBe('regression');
  });

  test('a deliberately shrunken snapshot value fails the gate', () => {
    const shrunk = new Map([['a', 900], ['b', 1000]]);
    const c = compare(shrunk, new Map([['a', 1000], ['b', 1000]]), 2);
    expect(c.pass).toBe(false);
    expect(report(c, 2)).toContain('REGRESSION  a: 900 -> 1,000');
  });

  test('fails an operation that got more than 2% cheaper until the snapshot records it', () => {
    const c = compare(snapshot, new Map([['a', 900], ['b', 1000]]), 2);
    expect(c.verdicts.find((v) => v.name === 'a')?.kind).toBe('stale');
    expect(c.pass).toBe(false);
  });

  test('fails an added or removed operation', () => {
    const c = compare(snapshot, new Map([['a', 1000], ['c', 5]]), 2);
    expect(c.verdicts.map((v) => v.kind).sort()).toEqual(['missing', 'ok', 'unlisted']);
    expect(c.pass).toBe(false);
  });

  test('refuses a nonsense tolerance', () => {
    expect(() => compare(snapshot, snapshot, -1)).toThrow();
    expect(() => compare(snapshot, snapshot, Number.NaN)).toThrow();
  });
});

describe('bench-gate.ts --measured (#4104)', () => {
  const SCRIPT = new URL('./bench-gate.ts', import.meta.url).pathname;
  const SNAPSHOT = new URL('../benches/instructions.snapshot', import.meta.url).pathname;
  const committed = parseSnapshot(readFileSync(SNAPSHOT, 'utf8')).counts;

  // gungraun JSON for the committed counts, with one operation scaled by `factor`.
  const gungraun = (factor: number) =>
    [...committed.entries()]
      .map(([name, ir], i) => {
        const [path, id] = name.split('.') as [string, string];
        return line(`instructions::${path}`, id, i === 0 ? Math.round(ir * factor) : ir);
      })
      .join('\n');

  const gate = (args: string[]) => {
    const proc = Bun.spawnSync(['bun', SCRIPT, ...args], { stdout: 'pipe', stderr: 'pipe' });
    return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
  };

  const withDir = (fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'bench-gate-measured-'));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('writes exactly what `update` would write, and the verdict is unchanged', () => {
    withDir((dir) => {
      const from = join(dir, 'out.json');
      writeFileSync(from, gungraun(1));
      const measured = join(dir, 'run-1.snapshot');
      const plain = gate(['check', `--from=${from}`]);
      const r = gate(['check', `--from=${from}`, `--measured=${measured}`]);
      expect(plain.code).toBe(0);
      expect(r.code).toBe(plain.code);
      const written = readFileSync(measured, 'utf8');
      // `update --from=<file>` renders these counts under this environment.
      expect(written).toBe(renderSnapshot(parseCallgrindJson(gungraun(1)), { source: from }));
      expect(parseSnapshot(written).counts).toEqual(committed);
    });
  });

  test('a run that fails the gate still leaves what it measured', () => {
    withDir((dir) => {
      const from = join(dir, 'out.json');
      writeFileSync(from, gungraun(1.5));
      const measured = join(dir, 'run-1.snapshot');
      const r = gate(['check', `--from=${from}`, `--measured=${measured}`]);
      expect(r.code).toBe(1);
      expect(r.out).toContain('REGRESSION');
      expect(parseSnapshot(readFileSync(measured, 'utf8')).counts).toEqual(parseCallgrindJson(gungraun(1.5)));
    });
  });

  test('--measured is refused on `update`, which never touches the snapshot then', () => {
    withDir((dir) => {
      const from = join(dir, 'out.json');
      writeFileSync(from, gungraun(1.5));
      const before = readFileSync(SNAPSHOT, 'utf8');
      const r = gate(['update', `--from=${from}`, `--measured=${join(dir, 'x')}`]);
      expect(r.code).toBe(2);
      expect(readFileSync(SNAPSHOT, 'utf8')).toBe(before);
    });
  });
});
