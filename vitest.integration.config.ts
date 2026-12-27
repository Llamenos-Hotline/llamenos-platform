import { defineConfig } from "vitest/config";
import path from "path";

/**
 * Two projects, split by the database handle the suite builds.
 *
 * - `worker-integration-gated` (integration-gated/): the app's own database factory
 *   (`openDatabase`, apps/worker/db/index.ts) on the Bun SQL driver, behind the pool
 *   gate, with the real `bun-jsonb` column type — the handle production runs on.
 *   `bun:sql` exists only under Bun, so scripts/test-worker-integration.ts runs the
 *   whole tier as `bun --bun vitest`. A suite here can see a re-entry defect (#1208): a
 *   nested transaction on a handle without the gate takes a second connection and
 *   commits, so the shred's audit-entry assertion passed while every production shred
 *   aborted (#3665, #3667).
 * - `worker-integration` (integration/): wraps a postgres-js connection in
 *   drizzle-orm/postgres-js, which has no gate. Each such file is named in
 *   apps/worker/__tests__/unit/gated-test-database.test.ts, which refuses a new one.
 */
const sharedTest = {
  environment: "node",
  // vitest's default testTimeout is 5s and hookTimeout 10s. Four of these
  // files spawn a subprocess (`run-migrations.ts`, the real server entry
  // point) and every one of them creates and drops its own database, so
  // those defaults are not reachable budgets on a hosted runner. In
  // particular startup-init.test.ts declares its own BOOT_TIMEOUT_MS of
  // 60s, which only means anything if vitest allows the test to live that
  // long. The job's own `timeout-minutes` remains the outer bound.
  testTimeout: 120_000,
  hookTimeout: 120_000,
  // The tier runs under Bun (see the header). Vitest loads an external dependency with a
  // native `import()`, and under Bun that namespace comes back without zod's `z` — zod's
  // entry point is `export * as z` — so every schema module in packages/protocol throws
  // `undefined is not an object (evaluating 'z.string')` at load. Inlining zod runs it
  // through vite's own transform, which keeps the export.
  server: { deps: { inline: [/zod/] } },
} as const;

const root = (p: string) => path.resolve(__dirname, p);

const sharedAliases = [
  { find: /^@shared\/(.*)/, replacement: root("packages/shared/$1") },
  { find: /^@worker\/(.*)/, replacement: root("apps/worker/$1") },
  { find: /^@protocol\/(.*)/, replacement: root("packages/protocol/$1") },
  { find: /^@\/(.*)/, replacement: root("src/client/$1") },
  // Map the Rust FFI module to a pure-TypeScript mock, exactly as
  // vitest.unit.config.ts does. The real ffi.ts imports `bun:ffi`, and any test
  // whose import graph reaches apps/worker/lib/crypto.ts (every route module does)
  // would need packages/crypto/dist/server/libllamenos_core.so to exist. That
  // is what took response-conformance.test.ts out of the suite entirely (#1167).
  // startup-init.test.ts boots src/server/index.ts as a real Bun subprocess,
  // which is unaffected by vitest aliases and loads the genuine native library.
  {
    find: "@llamenos/crypto/ffi",
    replacement: root("apps/worker/__tests__/mocks/llamenos-crypto-ffi.ts"),
  },
];

// Declared here, not inline in `defineConfig`: tests/orchestrator/guards.test.ts reads the
// first `test: { … }` block of a root vitest config and refuses a `test.alias` in it (#1525).
// The aliases belong to each project's `resolve`, and read as a block of the same text they
// would not be told apart from one.
const gatedProject = {
  test: {
    ...sharedTest,
    name: "worker-integration-gated",
    include: ["apps/worker/__tests__/integration-gated/**/*.test.ts"],
  },
  resolve: { alias: sharedAliases },
};

const legacyProject = {
  test: {
    ...sharedTest,
    name: "worker-integration",
    include: ["apps/worker/__tests__/integration/**/*.test.ts"],
  },
  resolve: {
    alias: [
      ...sharedAliases,
      // These suites run drizzle-orm/postgres-js (Node.js compatible).
      // postgres-js installs transparent serializers for JSONB, so drizzle
      // relies on mapToDriverValue. The production bun-jsonb.ts has no toDriver
      // (correct for Bun SQL, which handles object→JSONB natively). This alias
      // substitutes a postgres-js-compatible column that adds toDriver:
      // JSON.stringify. The gated project must NOT have it: on Bun SQL it
      // double-serializes.
      {
        find: /^.*\/bun-jsonb$/,
        replacement: root("apps/worker/__tests__/helpers/test-jsonb.ts"),
      },
    ],
  },
};

export default defineConfig({
  // passWithNoTests is deliberately NOT set (#1167). It was `true`, which
  // made the whole suite report success when the `include` glob matched
  // nothing — a renamed directory or a typo in the pattern read as a pass.
  // With it absent (vitest's default is false) an empty match is a hard
  // failure. The *count* floor is enforced one level up, by
  // scripts/test-worker-integration.ts, because vitest cannot assert
  // "N files actually ran" from inside its own config.
  test: { projects: [gatedProject, legacyProject] },
});
