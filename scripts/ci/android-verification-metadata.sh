#!/usr/bin/env bash
# Rewrites apps/android/gradle/verification-metadata.xml: the sha256 of every file the
# Android build downloads (#3583). Run it after any change to a Gradle dependency, then
# review the diff. The whole procedure, Dependabot's bumps included, is in
# apps/android/README.md, "Changing a dependency".
#
# It starts from an EMPTY Gradle home on purpose. Gradle records only what it downloads,
# so a warm cache leaves out the parent POMs and BOMs it already holds, and the next cold
# build (every CI and release build) fails verification. It also starts without the old
# file, so entries for versions no longer used drop out. That means Gradle checks nothing
# against it, so android-verification-diff.ts does: a file recorded before that now has a
# different checksum is refused, and the committed metadata is kept.
#
# The tasks are the ones CI and the release run; add a task here when a workflow gains one.
# Run it on Linux: the task list is the Linux runners'. aapt2 is one jar per OS, so
# resolveEveryHostAapt2 records the macOS and Windows jars as well.
#
# Never run this automatically on a bumped branch: it records whatever it downloads, so
# only a person reading the diff makes the checksums mean something.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/gradle-verification.XXXXXX")"
metadata="$root/apps/android/gradle/verification-metadata.xml"
committed="$work/committed.xml"
accepted=0

finish() {
  # Anything short of an accepted regeneration leaves the file as it was found.
  if [ "$accepted" -eq 0 ] && [ -f "$committed" ]; then cp "$committed" "$metadata"; fi
  rm -rf "$work"
}
trap finish EXIT

# The build compiles generated sources, which a fresh checkout does not have.
cd "$root"
bun install --frozen-lockfile
bun run codegen
bun run i18n:codegen

cp "$metadata" "$committed"
rm "$metadata"

cd "$root/apps/android"
GRADLE_USER_HOME="$work/home" ./gradlew --no-daemon --no-build-cache --console=plain \
  --write-verification-metadata sha256 \
  -I "$root/scripts/ci/gradle-resolve-connected-test.init.gradle.kts" \
  testDebugUnitTest lintDebug \
  assembleDebug assembleDebugAndroidTest compileDebugUnitTestKotlin \
  resolveConnectedTestDependencies \
  checkReleaseApkLogcat assembleRelease bundleRelease \
  resolveEveryHostAapt2

bun "$root/scripts/ci/android-verification-diff.ts" "$committed" "$metadata"
accepted=1
