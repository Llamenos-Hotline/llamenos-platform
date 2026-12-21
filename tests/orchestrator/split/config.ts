import { configDefaults, defineConfig } from 'vitest/config'
import { tmpDir } from '../../helpers/tmp.js'
import { WIDE_TEST_FILES } from './groups'

/**
 * Test-only mirror of the orchestrator suite's vitest config (#3817). `fleet/verify`
 * REPLACES every routed root config with the trusted base's bytes before it runs the
 * suite, so a test that needs the config under review (`split-groups.test.ts` lists the
 * files of each project) cannot read it from the root file: for the PR that introduces
 * the projects, the root file is the base's, which has none. The executable root config
 * is self-contained; this module is never imported by it.
 *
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
 * Removed with the suite that loaded this module (#3893). It used to be left
 * behind on the theory that the OS would reclaim it, and on the shared dev/review
 * host it did not. Unlike the root config this module IS imported by a test
 * (`split-groups.test.ts`), so it goes through the shared helper: a vitest worker
 * is terminated without running `process.on('exit')`, and only the suite's own
 * `afterAll(cleanupTmpDirs)` reaches a directory created in one.
 */
const testFleetHome = tmpDir('llamenos-fleet-test-home-')

/**
 * Two projects over one directory (#3817). `vitest run --config
 * vitest.orchestrator.config.ts` with no `--project` runs BOTH — the whole suite, which
 * is what `bun run test:fleet`, `fleet/verify` and a human get. CI runs them as two
 * steps (`--project fleet-wide`, `--project fleet-narrow`) so the narrow one can be
 * skipped when none of its inputs changed. Which file is in which group, and why, is
 * `tests/orchestrator/split/groups.ts`; what the narrow group may read is
 * `tests/orchestrator/split/narrow-inputs.ts`, enforced at runtime by the read fence.
 *
 * The narrow project is "everything the wide list does not name", so a file nobody
 * classified lands in the group that is fenced. Both projects extend this root config
 * (`FLEET_HOME`, timeout, environment).
 */
export const orchestratorConfig = defineConfig({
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

export default orchestratorConfig
