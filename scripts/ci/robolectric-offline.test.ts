// @suite: repo
// The rail that keeps Robolectric off the network during `testDebugUnitTest` (#3024, #3101).
//
// Left alone, Robolectric downloads `android-all-instrumented` from Maven Central in the middle
// of the test run. A 429/503 there fails EVERY Robolectric test at `classMethod` (class init),
// before any assertion, so it reads as a catastrophic code break rather than a fetch problem,
// and a retry inside the job reuses the same throttled egress address. #3103 made the jar an
// ordinary Gradle dependency, copied into one directory and handed to Robolectric offline.
// Nothing ran that wiring, though: dropping `robolectric.offline`, or letting a test pin an API
// level with no catalog entry, would only show up as the original merge-queue ejection.
//
// These tests read the files the wiring lives in, so the regression fails CI at review time.
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

const BUILD_GRADLE = read('apps/android/app/build.gradle.kts')
const CATALOG = read('apps/android/gradle/libs.versions.toml')
const CI = read('.github/workflows/ci.yml')
const CACHE_WARM = read('.github/workflows/android-cache-warm.yml')

const TEST_ROOT = join(ROOT, 'apps/android/app/src/test')

function* kotlinAndJavaFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* kotlinAndJavaFiles(path)
    else if (/\.(kt|java)$/.test(entry.name)) yield path
  }
}

const SDK_PIN = /\bsdk\s*=\s*\[([^\]]*)]/g

/** Every Robolectric test file and the API levels it pins (empty when it pins none). */
function robolectricTests(): { file: string; levels: number[] }[] {
  const out: { file: string; levels: number[] }[] = []
  for (const path of kotlinAndJavaFiles(TEST_ROOT)) {
    const text = readFileSync(path, 'utf8')
    if (!text.includes('RobolectricTestRunner')) continue
    const levels = [...text.matchAll(SDK_PIN)].flatMap((m) =>
      m[1].split(',').map((s) => s.trim()).filter(Boolean).map(Number),
    )
    out.push({ file: path.slice(ROOT.length + 1), levels })
  }
  return out
}

describe('Robolectric runs offline against a Gradle-resolved framework jar', () => {
  test('every Test task is offline, reads the prepared directory, and waits for it', () => {
    expect(BUILD_GRADLE).toContain('systemProperty("robolectric.offline", "true")')
    expect(BUILD_GRADLE).toMatch(/systemProperty\("robolectric\.dependency\.dir", robolectricSdkDir\b/)
    expect(BUILD_GRADLE).toMatch(/tasks\.withType<Test>\(\)\.configureEach \{[\s\S]*?dependsOn\(prepareRobolectricSdks\)/)
  })

  test('nothing re-enables the network path (an online override or a Maven URL)', () => {
    for (const rel of ['apps/android/app/build.gradle.kts', 'apps/android/gradle.properties']) {
      expect(read(rel)).not.toMatch(/robolectric\.offline["',\s=]+false/)
    }
    // A robolectric.properties on the test classpath is read at runtime, after the Gradle wiring.
    expect(existsSync(join(TEST_ROOT, 'resources', 'robolectric.properties'))).toBe(false)
    for (const path of kotlinAndJavaFiles(TEST_ROOT)) {
      expect(readFileSync(path, 'utf8')).not.toContain('robolectric.dependency.repo')
    }
  })

  test('the tier actually has Robolectric tests, or this rail measures nothing', () => {
    expect(robolectricTests().length).toBeGreaterThan(0)
  })

  test('every Robolectric test pins its API level (an unpinned one runs on a jar nothing prefetched)', () => {
    const unpinned = robolectricTests().filter((t) => t.levels.length === 0).map((t) => t.file)
    expect(unpinned).toEqual([])
  })

  test('every pinned API level has a catalog library and version, declared once', () => {
    const levels = new Set(robolectricTests().flatMap((t) => t.levels))
    for (const level of levels) {
      const alias = `robolectric-android-all-${level}`
      expect(CATALOG).toMatch(new RegExp(`^${alias} = "[^"]+"$`, 'm'))
      expect(CATALOG).toMatch(
        new RegExp(
          `^${alias} = \\{ group = "org\\.robolectric", name = "android-all-instrumented", version\\.ref = "${alias}" \\}$`,
          'm',
        ),
      )
    }
  })

  // Robolectric's published grammar for org.robolectric:android-all-instrumented, checked against all
  // 117 versions in https://repo1.maven.org/maven2/org/robolectric/android-all-instrumented/maven-metadata.xml:
  //   <release>-robolectric-<build>-i<n>
  //   release: dotted numerics, optionally an AOSP tag suffix: 10, 12.1, 8.1.0, 8.0.0_r4, 4.2.2_r1.2
  //   build:   `r<n>` on the oldest jars (API <= 26), else a numeric build id, optionally `-<n>`:
  //            r1, 6757853, 4913185-2, 14663667-2
  //   i<n>:    the instrumentation revision
  const ROBOLECTRIC_VERSION =
    /^\d+(?:\.\d+)*(?:_r\d+(?:\.\d+)?)?-robolectric-(?:r\d+|\d+(?:-\d+)?)-i\d+$/

  test("a catalog version is Robolectric's own `<release>-robolectric-<build>-i<n>` string", () => {
    const versions = [...CATALOG.matchAll(/^robolectric-android-all-\d+ = "([^"]+)"$/gm)].map((m) => m[1])
    expect(versions.length).toBeGreaterThan(0)
    for (const v of versions) expect(v).toMatch(ROBOLECTRIC_VERSION)
  })

  test('the version grammar accepts every published shape and rejects a hand-typed or truncated one', () => {
    for (const published of [
      '8.0.0_r4-robolectric-r1-i7', // API 26: tagged release, `r<n>` build
      '4.2.2_r1.2-robolectric-r1-i4', // tag with a dotted revision
      '8.1.0-robolectric-4611349-i7', // untagged release, numeric build
      '9-robolectric-4913185-2-i7', // numeric build with a `-<n>` respin
      '12.1-robolectric-8229987-i7', // dotted release
      '14-robolectric-10818077-i7', // the shape the old regex covered
    ]) {
      expect(published).toMatch(ROBOLECTRIC_VERSION)
    }
    for (const bogus of [
      '8.0.0_r4-robolectric-r1', // no instrumentation revision: resolves to no jar
      '8.0.0_r4-robolectric-i7', // no build component
      '8.0.0_r4-robolectric-r-i7', // `r` with no digits
      '8.0.0_r4-robolectric-x1-i7', // not `r<n>` and not numeric
      '8.0.0_r4-robolectric-r1-i', // `i` with no digits
      '8.0.0_r4-r1-i7', // missing `-robolectric-`
      '8.0.0_r4-robolectric-r1-i7-extra', // trailing junk
      '-robolectric-r1-i7', // no release
      'r4-robolectric-r1-i7', // release is not numeric
      '8.0.0_r4-robolectric-r1-2-i7', // `r<n>` build never carries a respin
      '',
    ]) {
      expect(bogus).not.toMatch(ROBOLECTRIC_VERSION)
    }
  })
})

describe('the Gradle steps that resolve the jar are retried and cached', () => {
  const unitTestStep = (workflow: string): string => {
    const m = workflow.match(/- name: Run unit tests\n[^\n]*\n\s*run: ([^\n]+)/)
    return m ? m[1] : ''
  }

  test('android-build-test runs the unit tests through gradle-retry.sh', () => {
    expect(unitTestStep(CI)).toContain('gradle-retry.sh testDebugUnitTest')
  })

  test('the default-branch cache warm runs the identical step, so the jar is in the cache a merge group restores', () => {
    expect(unitTestStep(CACHE_WARM)).toBe(unitTestStep(CI))
  })

  // setup-gradle restores by job id, so the release build needs a warm job under ci.yml's id.
  test('the release APK scan has a warm job of the same id running the identical step', () => {
    const scan = (workflow: string): string | undefined =>
      workflow.match(/\n  android-release-logcat:\n[\s\S]*?- name: Scan the minified release APK\n[^\n]*\n\s*run: ([^\n]+)/)?.[1]
    expect(scan(CI)).toContain('gradle-retry.sh checkReleaseApkLogcat')
    expect(scan(CACHE_WARM)).toBe(scan(CI))
  })
})
