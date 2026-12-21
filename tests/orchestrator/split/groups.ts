/**
 * The two groups the fleet orchestrator tests run in (#3817), and why.
 *
 * Every file in `tests/orchestrator/` reads repo paths outside `orchestrator/` and
 * `tests/orchestrator/` (a measured fact, not an assumption: an `fs` hook over each
 * file alone). The suite therefore cannot be skipped on a path filter wholesale. It
 * is split by what each file reads:
 *
 *   wide    runs whenever `backend-unit` runs (`backend || orchestrator`), exactly as
 *           the whole suite did before. These read the tree broadly — hundreds to
 *           thousands of distinct repo paths, or a walk of the workflows, the
 *           scripts tree, every config — so no short list of inputs describes them.
 *   narrow  every other file. It reads a small, named set of repo files
 *           (`narrow-inputs.ts`), all matched by the CI `orchestrator` change flag,
 *           and runs only when that flag is not `false`. It runs under the read
 *           fence, so a test that starts reading anything else fails in the PR that
 *           adds the read.
 *
 * Membership is a list of the WIDE files and nothing else: a new test file is narrow
 * by default, and the fence either confirms it reads only declared inputs or fails it.
 * The default fails closed. An unknown file is never silently excluded from a run.
 *
 * The one rule for moving a file here: the fence reports a read the group should
 * not have to declare — a broad enumeration, a tree that changes on routine work
 * (every locale file), or a `git` run in the repo (`git ls-files`, which is what
 * `trackedFiles()` is: it reads the whole tree and no input can stand for it) — and
 * listing it as an input would make the narrow group run on changes that cannot
 * affect it, or could not be written at all. Do not move a file here to make the fence pass
 * on a read that belongs in the narrow inputs.
 */
export const WIDE_TEST_FILES: readonly string[] = [
  // Read more than ~40 distinct repo paths each (the #3800 audit; counts from a fresh
  // `fs` hook run). They read workflows, whole config trees, every script.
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
  // Not in the #3800 audit's list, but measured the same way: it derives every
  // CI-tooling check's inputs from the repo's own tests (2000+ distinct paths).
  'ci-tooling-inputs.test.ts',
  // Reads and executes the real protocol guard and the shared bootstrap action.
  'ci-consolidation.test.ts',
  // Reads the real iOS-build, mobile-script and migration-runner files AND lists the
  // locale directory: declaring that listing as an input would wake the narrow group
  // on every locale edit.
  'ios-isolation.test.ts',
  // Each calls `trackedFiles()` (`../codeowners.ts`), which runs `git ls-files` over the
  // WHOLE tracked tree, and checks CODEOWNERS or the lane map against it. The answer
  // changes when ANY file is added, renamed or removed anywhere (an unowned new file,
  // a lane that no longer matches a path), so no list of inputs describes them, and the
  // read fence cannot name which paths git covered. A backend-only PR that adds a file
  // must still run them.
  'crypto-review.test.ts',
  'grant-exclusion-exceptions.test.ts',
  'lane-coverage.test.ts',
  'route.test.ts',
  'shared-test-harness-scope.test.ts',
  // The real-codegen case spawns `bun run codegen` in the repo. Its child reads the
  // protocol tool and schemas, which the fs fence cannot observe; those changes set
  // backend=true and orchestrator=false, so this integration test must always run wide.
  'review-generated-code.test.ts',
  // Walks and reads every test-side source file in tests/, scripts/ and the package
  // tools (#3893). Its answer changes when a test is added anywhere in those trees,
  // so no list of inputs describes it.
  'tmp-guard.test.ts',
]
