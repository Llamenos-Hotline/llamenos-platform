// Offline tests for bench-gate-ci.sh: the exit-code distinction the CI job
// exists to preserve (#3286). A stub command stands in for the real gate.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = new URL("./bench-gate-ci.sh", import.meta.url).pathname;

function run(env: Record<string, string>) {
  const proc = Bun.spawnSync(["bash", SCRIPT], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, out: proc.stdout.toString() };
}

describe("bench-gate-ci.sh", () => {
  test("gate pass is a pass", () => {
    expect(run({ BENCH_GATE_CMD: "true" }).code).toBe(0);
  });

  test("gate regression: report mode warns and stays green, enforce mode fails", () => {
    const report = run({ BENCH_GATE_CMD: "sh -c 'exit 1'" });
    expect(report.code).toBe(0);
    expect(report.out).toContain("REGRESSION (report-only");
    const enforce = run({ BENCH_GATE_CMD: "sh -c 'exit 1'", BENCH_GATE_MODE: "enforce" });
    expect(enforce.code).toBe(1);
    expect(enforce.out).toContain("bench gate REGRESSION");
  });

  test("could not run is neither a pass nor a regression, in either mode", () => {
    for (const mode of ["report", "enforce"]) {
      const r = run({ BENCH_GATE_CMD: "sh -c 'exit 2'", BENCH_GATE_MODE: mode });
      expect(r.code).toBe(2);
      expect(r.out).toContain("COULD NOT RUN (not a regression)");
      expect(r.out).not.toContain("REGRESSION");
    }
  });

  test("a gate that crashes (any other exit code) is could-not-run, not a regression", () => {
    const r = run({ BENCH_GATE_CMD: "sh -c 'exit 137'" });
    expect(r.code).toBe(2);
  });

  test("runs that disagree are UNSTABLE and fail the job", () => {
    const flip = "sh -c 'f=$0.flip; if [ -e $f ]; then exit 1; else touch $f; exit 0; fi' " + `/tmp/bench-gate-ci-test-${process.pid}`;
    const r = run({ BENCH_GATE_CMD: flip, BENCH_GATE_REPEAT: "2" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("UNSTABLE");
  });

  test("BENCH_GATE_MEASURED_DIR: every run writes run-N.snapshot through the gate's --measured=", () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-gate-ci-measured-"));
    try {
      const measured = join(dir, "sub dir");
      // Stands in for the gate: writes its --measured= argument, then exits with the verdict.
      const stub = `sh -c 'for a; do case "$a" in --measured=*) echo "counts" > "\${a#--measured=}";; esac; done; exit 0' stub`;
      mkdirSync(measured);
      writeFileSync(join(measured, "run-2.snapshot"), "stale from an earlier invocation\n");
      const r = run({ BENCH_GATE_CMD: stub, BENCH_GATE_REPEAT: "3", BENCH_GATE_MEASURED_DIR: measured });
      expect(r.code).toBe(0);
      expect(r.out).toContain("PASS on 3 run(s)");
      expect(readdirSync(measured).sort()).toEqual(["run-1.snapshot", "run-2.snapshot", "run-3.snapshot"]);
      for (const n of [1, 2, 3]) expect(readFileSync(join(measured, `run-${n}.snapshot`), "utf8")).toBe("counts\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("BENCH_GATE_MEASURED_DIR does not change the verdict, and a run that measures nothing leaves no file", () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-gate-ci-measured-"));
    try {
      writeFileSync(join(dir, "run-1.snapshot"), "stale from an earlier invocation\n");
      for (const [rc, mode, want] of [
        ["1", "enforce", 1],
        ["1", "report", 0],
        ["2", "enforce", 2],
      ] as const) {
        const r = run({ BENCH_GATE_CMD: `sh -c 'exit ${rc}'`, BENCH_GATE_MODE: mode, BENCH_GATE_MEASURED_DIR: dir });
        expect(r.code).toBe(want);
      }
      // The stub never writes: the stale file was removed, not passed off as this run's counts.
      expect(existsSync(join(dir, "run-1.snapshot"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("without BENCH_GATE_MEASURED_DIR the gate is called exactly as before", () => {
    // The stub fails if it was given any argument at all.
    const r = run({ BENCH_GATE_CMD: `sh -c '[ $# -eq 0 ]' stub` });
    expect(r.code).toBe(0);
  });

  test("a bad configuration is could-not-run", () => {
    expect(run({ BENCH_GATE_CMD: "true", BENCH_GATE_MODE: "bogus" }).code).toBe(2);
    expect(run({ BENCH_GATE_CMD: "true", BENCH_GATE_REPEAT: "0" }).code).toBe(2);
  });
});
