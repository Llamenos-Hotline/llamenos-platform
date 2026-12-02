// Offline tests for bench-gate-ci.sh: the exit-code distinction the CI job
// exists to preserve (#3286). A stub command stands in for the real gate.
import { describe, expect, test } from "bun:test";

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

  test("a bad configuration is could-not-run", () => {
    expect(run({ BENCH_GATE_CMD: "true", BENCH_GATE_MODE: "bogus" }).code).toBe(2);
    expect(run({ BENCH_GATE_CMD: "true", BENCH_GATE_REPEAT: "0" }).code).toBe(2);
  });
});
