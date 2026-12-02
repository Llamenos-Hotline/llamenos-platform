import { describe, expect, test } from 'bun:test';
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
