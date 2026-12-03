#!/usr/bin/env bun
/**
 * Compares snapshots instruction-count by instruction-count and prints how far
 * each operation moved: the measurement behind "does this runner reproduce the
 * committed snapshot" (#3286). Not a gate; it always exits 0 unless it cannot
 * read its inputs (exit 2).
 *
 *   bun .github/scripts/bench-snapshot-delta.ts <committed> <measured>...
 *
 * Prints one table (operation, committed, then each measured count with its
 * percent delta against the committed one) and, last, the maximum absolute
 * percent delta across all operations and measurements.
 */
import { readFileSync } from "node:fs";
import { parseSnapshot } from "../../packages/crypto/scripts/bench-gate-lib.ts";

export function maxAbsDeltaPercent(committed: ReadonlyMap<string, number>, measured: ReadonlyMap<string, number>): number {
  let max = 0;
  for (const [name, was] of committed) {
    const now = measured.get(name);
    if (now !== undefined) max = Math.max(max, Math.abs(((now - was) / was) * 100));
  }
  return max;
}

if (import.meta.main) {
  const [committedPath, ...measuredPaths] = process.argv.slice(2);
  if (!committedPath || measuredPaths.length === 0) {
    console.error("usage: bench-snapshot-delta.ts <committed> <measured>...");
    process.exit(2);
  }
  try {
    const committed = parseSnapshot(readFileSync(committedPath, "utf8")).counts;
    const measured = measuredPaths.map((p) => parseSnapshot(readFileSync(p, "utf8")).counts);
    let differing = 0;
    for (const [name, was] of committed) {
      const cols = measured.map((m) => {
        const now = m.get(name);
        return now === undefined ? "MISSING" : `${now} (${(((now - was) / was) * 100).toFixed(4)}%)`;
      });
      if (measured.some((m) => m.get(name) !== was)) differing++;
      console.log(`${name}\t${was}\t${cols.join("\t")}`);
    }
    for (const [i, m] of measured.entries()) {
      for (const name of m.keys()) if (!committed.has(name)) console.log(`${name}\t(not committed)\tmeasure #${i + 1}: ${m.get(name)}`);
    }
    const identicalRuns = measured.every((m) => [...m].every(([k, v]) => measured[0]?.get(k) === v) && m.size === measured[0]?.size);
    console.log(`operations differing from the committed snapshot: ${differing} of ${committed.size}`);
    console.log(`measured runs identical to each other: ${identicalRuns}`);
    console.log(`max |delta| vs committed: ${Math.max(...measured.map((m) => maxAbsDeltaPercent(committed, m))).toFixed(4)}%`);
  } catch (error) {
    console.error(`could not compare: ${(error as Error).message}`);
    process.exit(2);
  }
}
