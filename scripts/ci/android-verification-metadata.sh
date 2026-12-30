#!/usr/bin/env bash
# Rewrites apps/android/gradle/verification-metadata.xml: the sha256 of every file the
# Android build downloads (#3583). Run it after any change to a Gradle dependency, then
# review the diff: a checksum that changes for a version you did not bump is a finding.
#
# It starts from an EMPTY Gradle home on purpose. Gradle records only what it downloads,
# so a warm cache leaves out the parent POMs and BOMs it already holds, and the next cold
# build (every CI and release build) fails verification.
#
# The tasks are the ones CI and the release run; add a task here when a workflow gains one.
# Run it on Linux: the task list is the Linux runners'. aapt2 is one jar per OS, so
# resolveEveryHostAapt2 records the macOS and Windows jars as well.
#
# Dependabot does not run this. On its Gradle PRs the maintainer taking the PR checks out
# the branch, runs it, reviews the diff and pushes the result.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
home="$(mktemp -d "${TMPDIR:-/tmp}/gradle-verification.XXXXXX")"
trap 'rm -rf "$home"' EXIT

cd "$root/apps/android"
rm -f gradle/verification-metadata.xml

GRADLE_USER_HOME="$home" ./gradlew --no-daemon --no-build-cache --console=plain \
  --write-verification-metadata sha256 \
  -I "$root/scripts/ci/gradle-resolve-connected-test.init.gradle.kts" \
  testDebugUnitTest lintDebug \
  assembleDebug assembleDebugAndroidTest compileDebugUnitTestKotlin \
  resolveConnectedTestDependencies \
  checkReleaseApkLogcat assembleRelease bundleRelease \
  resolveEveryHostAapt2
