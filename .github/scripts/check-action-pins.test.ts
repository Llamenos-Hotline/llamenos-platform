// Offline tests for the pin-comment guard's parsing and verdict logic.
// The network half (git ls-remote / compare API) is exercised by running the
// guard itself in CI; here a fake ls-remote answer stands in for upstream.
import { describe, expect, test } from "bun:test";
import { evaluate, parsePins, parseLsRemote } from "./check-action-pins.ts";

const C_OLD = "65a9edc5881444af0b9093a5e628f2fe47ea3b2e"; // v4.1.7 commit
const C_NEW = "9000827ccba6bdab643e8b6fd33ac0654aef8333"; // v8.0.2 commit
const TAG_OBJ = "f085ef0a201e8d974d0356a2d9de5447d10af42d"; // annotated tag object

const LS = [
  `${C_OLD}\trefs/tags/v4.1.7`, // lightweight tag
  `${TAG_OBJ}\trefs/tags/v8.0.2`, // annotated: object ...
  `${C_NEW}\trefs/tags/v8.0.2^{}`, // ... peeled to the commit
  `${C_NEW}\trefs/tags/v8`,
  `${C_NEW}\trefs/heads/main`,
].join("\n");
const refs = parseLsRemote(LS);

const pin = (sha: string, ref: string | null) => ({ file: "f.yml", line: 1, repo: "actions/download-artifact", sha, ref });

describe("parsePins", () => {
  test("reads list-item and plain forms, subpath actions, quotes and extra spacing", () => {
    const text = [
      `      - uses: actions/checkout@${C_NEW} # v7.0.0`,
      `        uses: github/codeql-action/analyze@${C_NEW}  # v4.39.0 trailing words`,
      `        uses: "docker/login-action@${C_NEW}" # v4.6.0`,
      `      - uses: returntocorp/semgrep-action@${C_NEW}`,
      `        uses: ./local-action`,
      `        uses: actions/cache@v4`,
      `      # uses: actions/cache@${C_NEW} # v1.0.0  (commented out)`,
    ].join("\n");
    const pins = parsePins(text, "x.yml");
    expect(pins.map((p) => [p.repo, p.ref])).toEqual([
      ["actions/checkout", "v7.0.0"],
      ["github/codeql-action", "v4.39.0"],
      ["docker/login-action", "v4.6.0"],
      ["returntocorp/semgrep-action", null],
    ]);
  });
});

describe("evaluate", () => {
  test("accepts a version comment that matches the tag's commit", () => {
    expect(evaluate(pin(C_NEW, "v8.0.2"), refs).kind).toBe("ok");
  });
  test("accepts a pin on the annotated tag object", () => {
    expect(evaluate(pin(TAG_OBJ, "v8.0.2"), refs).kind).toBe("ok");
  });
  test("rejects the #2040 defect: a v8 SHA commented as v4.1.7", () => {
    const v = evaluate(pin(C_NEW, "v4.1.7"), refs);
    expect(v.kind).toBe("bad");
    if (v.kind === "bad") expect(v.message).toContain("v8.0.2");
  });
  test("rejects an exact-version comment naming a tag that does not exist", () => {
    expect(evaluate(pin(C_NEW, "v9.9.9"), refs).kind).toBe("bad");
  });
  test("rejects an exact-version comment on a SHA that is no release at all", () => {
    expect(evaluate(pin("a".repeat(40), "v8.0.2"), refs).kind).toBe("bad");
  });
  test("rejects a missing comment", () => {
    expect(evaluate(pin(C_NEW, null), refs).kind).toBe("bad");
  });
  test("moving ref at its tip is ok; behind its tip needs an ancestry check; unknown ref is bad", () => {
    expect(evaluate(pin(C_NEW, "v8"), refs).kind).toBe("ok");
    expect(evaluate(pin(C_OLD, "v8"), refs).kind).toBe("ancestor-check");
    expect(evaluate(pin(C_NEW, "v99"), refs).kind).toBe("bad");
  });
});

// ---------------------------------------------------------------------------
// The network half (#3821). A hung `git ls-remote` once made docs-guard's 3-minute
// job timeout cancel the whole job with no output, ejecting a merge group. These run
// the real script against a host that ACCEPTS the connection and never answers, and
// prove the lookup is bounded and reported as "could not verify" (exit 2) naming the
// repo — never a hang, never a pass.
// ---------------------------------------------------------------------------
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "check-action-pins.ts");

/** A TCP listener that accepts every connection and never writes a byte. */
function stalledHost() {
  const sockets: unknown[] = [];
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { open: (s) => void sockets.push(s), data() {}, close() {} },
  });
  return { port: server.port, stop: () => server.stop(true) };
}

function workflowRoot(pinLine: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pins-"));
  mkdirSync(join(dir, "workflows"));
  writeFileSync(join(dir, "workflows", "w.yml"), `jobs:\n  j:\n    steps:\n      - ${pinLine}\n`);
  return dir;
}

async function runScript(root: string, env: Record<string, string>) {
  const started = Date.now();
  const proc = Bun.spawn(["bun", SCRIPT, root], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GITHUB_ACTIONS: "", ...env },
  });
  // The test's own backstop: a script that ignores its deadline fails the test instead of hanging it.
  const backstop = setTimeout(() => proc.kill("SIGKILL"), 25_000);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(backstop);
  return { out, err, code, ms: Date.now() - started };
}

describe("a stalled upstream is bounded and fails loudly (#3821)", () => {
  test("git ls-remote against a host that never answers: exit 2 within the deadline, naming the repo", async () => {
    const host = stalledHost();
    const root = workflowRoot(`uses: acme/stalled-action@${C_NEW} # v1.2.3`);
    try {
      const r = await runScript(root, {
        CHECK_ACTION_PINS_GIT_BASE: `http://127.0.0.1:${host.port}`,
        CHECK_ACTION_PINS_ATTEMPT_TIMEOUT_MS: "1500",
        CHECK_ACTION_PINS_DEADLINE_MS: "6000",
        CHECK_ACTION_PINS_RETRY_DELAY_MS: "100",
      });
      expect(r.code).toBe(2);
      expect(r.err).toContain("COULD NOT VERIFY");
      expect(r.err).toContain("acme/stalled-action");
      expect(r.err).toMatch(/timed out|too slow/); // our kill timer or git's own low-speed guard, whichever trips first
      expect(r.ms).toBeLessThan(10_000); // deadline 6s + startup; the old script waited 90s x 3
    } finally {
      host.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("one retry, no more: a stalled repo is attempted exactly twice", async () => {
    const host = stalledHost();
    const root = workflowRoot(`uses: acme/stalled-action@${C_NEW} # v1.2.3`);
    try {
      const r = await runScript(root, {
        CHECK_ACTION_PINS_GIT_BASE: `http://127.0.0.1:${host.port}`,
        CHECK_ACTION_PINS_ATTEMPT_TIMEOUT_MS: "1000",
        CHECK_ACTION_PINS_DEADLINE_MS: "20000",
        CHECK_ACTION_PINS_RETRY_DELAY_MS: "50",
      });
      expect(r.code).toBe(2);
      expect(r.err).toContain("2 attempts");
      expect(r.ms).toBeGreaterThan(1_900); // both attempts were really made
      expect(r.ms).toBeLessThan(8_000); // and there was no third
    } finally {
      host.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("the overall deadline bounds many stalled repos, and every one is named", async () => {
    const host = stalledHost();
    const lines = Array.from({ length: 14 }, (_, i) => `uses: acme/repo-${i}@${C_NEW} # v1.0.0`);
    const dir = mkdtempSync(join(tmpdir(), "pins-"));
    mkdirSync(join(dir, "workflows"));
    writeFileSync(join(dir, "workflows", "w.yml"), `jobs:\n  j:\n    steps:\n${lines.map((l) => `      - ${l}`).join("\n")}\n`);
    try {
      const r = await runScript(dir, {
        CHECK_ACTION_PINS_GIT_BASE: `http://127.0.0.1:${host.port}`,
        CHECK_ACTION_PINS_ATTEMPT_TIMEOUT_MS: "2000",
        CHECK_ACTION_PINS_DEADLINE_MS: "5000",
        CHECK_ACTION_PINS_RETRY_DELAY_MS: "50",
      });
      // 14 repos / 6 at a time / 2 attempts of 2s would be ~12s unbounded; the deadline caps it.
      expect(r.code).toBe(2);
      expect(r.ms).toBeLessThan(9_000);
      for (let i = 0; i < 14; i++) expect(r.err).toContain(`acme/repo-${i}`);
    } finally {
      host.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a stalled compare API (moving-ref ancestry check) is bounded and exits 2 naming the repo", async () => {
    // ls-remote is answered by a real local repo; only the REST API stalls.
    const base = mkdtempSync(join(tmpdir(), "pins-git-"));
    const repoDir = join(base, "acme", "moving.git");
    mkdirSync(repoDir, { recursive: true });
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repoDir, ...a], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    Bun.spawnSync(["git", "init", "--bare", "-b", "main", repoDir]);
    const work = mkdtempSync(join(tmpdir(), "pins-work-"));
    const run = (...a: string[]) =>
      Bun.spawnSync(["git", "-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    Bun.spawnSync(["git", "init", "-b", "main", work]);
    run("commit", "--allow-empty", "-m", "one");
    const older = run("rev-parse", "HEAD").stdout.toString().trim();
    run("commit", "--allow-empty", "-m", "two");
    run("tag", "v1");
    run("push", repoDir, "main", "v1");
    void git;
    const api = stalledHost();
    const root = workflowRoot(`uses: acme/moving@${older} # v1`);
    try {
      const r = await runScript(root, {
        CHECK_ACTION_PINS_GIT_BASE: base,
        CHECK_ACTION_PINS_API_BASE: `http://127.0.0.1:${api.port}`,
        CHECK_ACTION_PINS_ATTEMPT_TIMEOUT_MS: "1000",
        CHECK_ACTION_PINS_DEADLINE_MS: "6000",
        CHECK_ACTION_PINS_RETRY_DELAY_MS: "50",
      });
      expect(r.code).toBe(2);
      expect(r.err).toContain("COULD NOT VERIFY");
      expect(r.err).toContain("acme/moving");
      expect(r.ms).toBeLessThan(10_000);
    } finally {
      api.stop();
      rmSync(base, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("a reachable upstream still passes: a bounded lookup is not a weaker one", async () => {
    const base = mkdtempSync(join(tmpdir(), "pins-git-"));
    const repoDir = join(base, "acme", "ok.git");
    mkdirSync(repoDir, { recursive: true });
    Bun.spawnSync(["git", "init", "--bare", "-b", "main", repoDir]);
    const work = mkdtempSync(join(tmpdir(), "pins-work-"));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const run = (...a: string[]) => Bun.spawnSync(["git", "-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { env });
    Bun.spawnSync(["git", "init", "-b", "main", work]);
    run("commit", "--allow-empty", "-m", "one");
    run("tag", "v3.4.5");
    const sha = run("rev-parse", "HEAD").stdout.toString().trim();
    run("push", repoDir, "main", "v3.4.5");
    const good = workflowRoot(`uses: acme/ok@${sha} # v3.4.5`);
    const lying = workflowRoot(`uses: acme/ok@${sha} # v9.9.9`);
    try {
      const limits = { CHECK_ACTION_PINS_GIT_BASE: base, CHECK_ACTION_PINS_DEADLINE_MS: "10000" };
      expect((await runScript(good, limits)).code).toBe(0);
      expect((await runScript(lying, limits)).code).toBe(1); // a wrong comment is still a wrong comment
    } finally {
      for (const d of [base, work, good, lying]) rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);
});
