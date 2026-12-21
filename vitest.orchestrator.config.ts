import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'

/**
 * This file is self-contained by design: `fleet/verify` installs its trusted bytes into
 * the PR's export, and vitest executes them in the main process that owns the verdict.
 * A repo-relative import would execute PR-controlled code outside those trusted bytes.
 * Keep the wide list and both project definitions inline; `split/config.ts` is the
 * test-only mirror used when the trusted base predates the split.
 */

/**
 * This box runs both this test suite and a real fleet. `orchestrator/src/
 * paths.ts` resolves every fleet state path (the halt file included) through
 * a single `FLEET_HOME` override, and `test.env` is the officially supported
 * way to inject an env var into every test context regardless of pool type
 * (threads or forks) — unlike mutating `process.env` here directly, which
 * only reaches worker processes that happen to inherit this main process's
 * environment at spawn time. Computed once, synchronously, before any test
 * file loads: by the time `paths.ts` is first imported by any test, this
 * value is already set, so nothing the suite does — including the
 * breaker-halt tests, which write a real halt file by design — can reach
 * `$HOME/.llamenos-fleet-disabled` or `$HOME/.llamenos-fleet/`.
 *
 * Removed when this process exits (#3893). It used to be left behind on the
 * theory that the OS would reclaim it; on the shared dev/review host it did not,
 * and this prefix alone reached thousands of directories. The cleanup is inline
 * rather than `tests/helpers/tmp.ts` for the same reason the rest of this file is
 * inline: a repo-relative import here would execute PR-controlled code outside
 * the trusted bytes. Every process that loads this config removes its own.
 */
const testFleetHome = mkdtempSync(join(tmpdir(), 'llamenos-fleet-test-home-'))
process.on('exit', () => { rmSync(testFleetHome, { recursive: true, force: true }) })

/** Keep in sync with `tests/orchestrator/split/groups.ts`, which records why each is wide. */
const WIDE_TEST_FILES: readonly string[] = [
  'backend-bdd-inputs.test.ts',
  'backend-image-reuse.test.ts',
  'compose-entry-points-hash-keys.test.ts',
  'config.test.ts',
  'doctor-dormancy.test.ts',
  'guards.test.ts',
  'ios-compile-inputs.test.ts',
  'ios-trust-tooling.test.ts',
  'killswitch.test.ts',
  'provenance.test.ts',
  'release-bump-narrowing.test.ts',
  'release-ghcr-publish.test.ts',
  'required-context-creation.test.ts',
  'scope.test.ts',
  'tmux-isolation.test.ts',
  'write-gate-properties.test.ts',
  'ci-tooling-inputs.test.ts',
  'ci-consolidation.test.ts',
  'ios-isolation.test.ts',
  'crypto-review.test.ts',
  'grant-exclusion-exceptions.test.ts',
  'lane-coverage.test.ts',
  'route.test.ts',
  'shared-test-harness-scope.test.ts',
  'review-generated-code.test.ts',
  'tmp-guard.test.ts',
]

/**
 * Two projects over one directory (#3817). `vitest run --config
 * vitest.orchestrator.config.ts` with no `--project` runs BOTH — the whole suite, which
 * is what `bun run test:fleet`, `fleet/verify` and a human get. CI runs them as two
 * steps (`--project fleet-wide`, `--project fleet-narrow`) so the narrow one can be
 * skipped when none of its inputs changed. Why each file is wide is recorded in
 * `tests/orchestrator/split/groups.ts`; what the narrow group may read is
 * `tests/orchestrator/split/narrow-inputs.ts`, enforced at runtime by the read fence.
 *
 * The narrow project is "everything the wide list does not name", so a file nobody
 * classified lands in the group that is fenced. Both projects extend this root config
 * (`FLEET_HOME`, timeout, environment).
 */
export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 30_000,
    env: { FLEET_HOME: testFleetHome },
    projects: [
      {
        extends: true,
        test: {
          name: 'fleet-narrow',
          include: ['tests/orchestrator/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...WIDE_TEST_FILES.map((f) => `tests/orchestrator/${f}`)],
          setupFiles: ['./tests/orchestrator/split/read-fence.setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'fleet-wide',
          include: WIDE_TEST_FILES.map((f) => `tests/orchestrator/${f}`),
        },
      },
    ],
  },
})
