/**
 * Every repo path the NARROW orchestrator-test group may read (#3817), outside
 * `orchestrator/` and `tests/orchestrator/` (its own trees). The read fence fails a
 * narrow test that reads anything else.
 *
 * Each entry is a repo-relative file, or a directory prefix with a trailing `/` (a
 * prefix is what a test that lists the directory needs: a file ADDED under it changes
 * the answer). The CI `orchestrator` flag must match every entry, or the group would
 * skip a change to something it reads: `ORCHESTRATOR_RE` in
 * `.github/scripts/detect-changed-platforms.sh` is held to this list by
 * `split-groups.test.ts`, which runs the real classifier on a probe under each entry.
 *
 * To add an input: add it here AND to the regex. To drop one: remove it from both.
 * `FLEET_READ_FENCE=audit FLEET_READ_FENCE_REPORT=<file>` makes the setup file write
 * what each test file read instead of failing, which is how this list was derived.
 */
export const NARROW_INPUTS: readonly string[] = [
  // Agent definitions and fragments: lane scope, supervisor briefs, specialist rosters.
  '.claude/agents/',
  // The workflows, and the helper scripts/actions they call.
  '.github/workflows/',
  '.github/scripts/',
  '.github/actions/bootstrap-backend/action.yml',
  '.gitignore',
  'CODEOWNERS',
  'knope.toml',
  'package.json',
  'vitest.orchestrator.config.ts',
  'vitest.unit.config.ts',
  // The shared temp-directory helper every suite creates its scratch dirs through (#3893).
  'tests/helpers/tmp.ts',
  // The compose files the CI-ports and dev-server tests assert on.
  'deploy/docker/docker-compose.yml',
  'deploy/docker/docker-compose.dev.yml',
  'deploy/docker/docker-compose.test.yml',
  // The Play package name the live check reads, and the lanes held to "no key file".
  'apps/android/fastlane/Appfile',
  'apps/android/fastlane/Fastfile',
  // The Gradle checksum list the cold-build rail checks (#3583).
  'apps/android/gradle/verification-metadata.xml',
  // The retired-settings check, and the two docs whose rename tables must equal its own.
  'deploy/docker/check-legacy-env.sh',
  'deploy/docker/signal-webhook-check.sh',
  'docs/OPERATOR_HANDBOOK.md',
  'site/src/content/docs/en/deploy/self-hosting.md',
  // The desktop release inputs `release-completeness-guard` checks the workflows against.
  'apps/desktop/build.rs',
  'apps/desktop/linphone-sdk-checksums.txt',
  'apps/desktop/tauri.conf.json',
  'apps/desktop/tauri.voice.linux-x86_64.conf.json',
  'apps/desktop/tauri.voice.windows-x86_64.conf.json',
  // The protocol corpus is copied by the ECIES guard's planted-term test.
  'docs/protocol/',
  // Runbooks and docs whose commands and addresses the tests pin.
  'docs/REPRODUCIBLE_BUILDS.md',
  'docs/deployment/first-deploy.md',
  'docs/deployment/ios-distribution.md',
  'docs/runbooks/android-release.md',
  'docs/runbooks/desktop-update-release.md',
  'docs/runbooks/mac-ci-runner-disk.md',
  'docs/runbooks/mac-ci-runner-rust.md',
  'docs/runbooks/trust-signoff.md',
  // The crate manifest crypto-bench-clippy.test.ts checks CI's clippy steps against.
  'packages/crypto/Cargo.toml',
  // The trust-snapshot tooling, imported by the orchestrator, and the package
  // manifests module resolution looks up beside it.
  'packages/protocol/package.json',
  'packages/protocol/tools/package.json',
  'packages/protocol/tools/trust-snapshot-cli.ts',
  'packages/protocol/tools/trust-snapshot.ts',
  // Script helpers the tests read, source, or assert on.
  'scripts/check-ecies-active.sh',
  'scripts/check-image-trust-sources.sh',
  'scripts/dev-bun.sh',
  'scripts/lib/dev-server-secret.sh',
  'scripts/verify-build.sh',
  'scripts/ci/mac-ci-work-volume.sh',
  'scripts/ci/mac-runner-disk-guard.sh',
  'scripts/ci/mac-rust-toolchain.sh',
  'scripts/lib/ios-build-data.sh',
  'scripts/lib/server-hash-keys.sh',
  'scripts/lib/worktree-db.sh',
  'scripts/release/mirror-image.sh',
  'scripts/release/promote-release.sh',
  'scripts/release/release-assets.sh',
  'scripts/release/sign-artifacts.sh',
  'scripts/release/verify-image.sh',
  // The site constants the release-address tests compare against.
  'site/src/config.ts',
]

/**
 * Inputs a test reads that no diff can contain, because git ignores them: build
 * output on the developer's or runner's disk. A path filter cannot skip a change to
 * them (there is none to see), so the `orchestrator` flag needs no entry for them;
 * `split-groups.test.ts` checks `.gitignore` really names each one.
 */
export const NARROW_UNTRACKED_INPUTS: readonly string[] = [
  'packages/protocol/generated/',
]
