import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/**
 * Rail for #3583: a release build restores no state that a run on another branch
 * could have written.
 *
 * Every cache below is writable by something other than the release run: the
 * Actions cache by a run on any branch, a registry tag (`:buildcache`) by any
 * workflow holding `packages: write`. Nothing checks restored state before the
 * output is signed, so a poisoned layer, `target/` directory or Gradle user home
 * ends up in a signed artifact. The bun cache already follows this rule
 * (`cache: none`); this rail extends it to the rest:
 *
 *   - Docker/BuildKit: no `cache-from` / `cache-to`, `no-cache: true`
 *   - Rust: no `swatinem/rust-cache`
 *   - Gradle: `setup-gradle` with `cache-disabled: true`, plus dependency
 *     verification metadata that checks every artifact the build downloads
 *   - Trivy and Buildx: `trivy-action` with `cache: false` and
 *     `setup-buildx-action` with `cache-binary: false` (both cache by default),
 *     `setup-trivy` without `cache: true`
 *   - any other cache action, or a language-setup `cache:` / `cache-jdk:` input
 *
 * Per "audit gates by breaking them", each rule has a mutation that injects the
 * defect into the real workflow and proves `violations()` names it.
 */

const ROOT = process.cwd()
const RELEASE_WORKFLOWS = ['release.yml', 'tauri-release.yml', 'mobile-release.yml']

interface Step {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
}
interface Job {
  steps?: Step[]
}
interface Doc {
  jobs: Record<string, Job>
}

function load(file: string): Doc {
  return parseYaml(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')) as Doc
}

const action = (s: Step) => (s.uses ?? '').split('@')[0]
const input = (s: Step, key: string) => s.with?.[key]
const truthy = (v: unknown) => v === true || v === 'true'
/** For an input that defaults to on: only an explicit `false` turns it off. */
const off = (v: unknown) => v === false || v === 'false'

/** Every way a release job can read or write build state that is not its own. */
function violations(doc: Doc): string[] {
  const out: string[] = []
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    for (const [i, s] of (job.steps ?? []).entries()) {
      const where = `${jobId} step ${i + 1} (${s.name ?? s.uses ?? 'run'})`
      const a = action(s)
      if (a === 'swatinem/rust-cache') out.push(`${where}: rust-cache`)
      if (a === 'actions/cache' || a.startsWith('actions/cache/')) out.push(`${where}: actions/cache`)
      if (a === 'docker/build-push-action') {
        for (const k of ['cache-from', 'cache-to']) {
          if (input(s, k) !== undefined) out.push(`${where}: ${k} on a release image build`)
        }
        if (!truthy(input(s, 'no-cache'))) out.push(`${where}: image build without no-cache: true`)
      }
      if (a === 'gradle/actions/setup-gradle' && !truthy(input(s, 'cache-disabled'))) {
        out.push(`${where}: setup-gradle without cache-disabled: true`)
      }
      if (a === './.github/actions/bun-install' && input(s, 'cache') !== 'none') {
        out.push(`${where}: bun-install without cache: none`)
      }
      if (/^actions\/setup-(java|node|python|go|dotnet)$/.test(a)) {
        if (input(s, 'cache') !== undefined) out.push(`${where}: ${a} cache input`)
        if (truthy(input(s, 'cache-jdk'))) out.push(`${where}: ${a} cache-jdk input`)
      }
      if (a === 'aquasecurity/trivy-action' && !off(input(s, 'cache'))) {
        out.push(`${where}: trivy-action without cache: false`)
      }
      if (a === 'aquasecurity/setup-trivy' && truthy(input(s, 'cache'))) {
        out.push(`${where}: setup-trivy with cache: true`)
      }
      if (a === 'docker/setup-buildx-action' && !off(input(s, 'cache-binary'))) {
        out.push(`${where}: setup-buildx-action without cache-binary: false`)
      }
      if (/--cache-(from|to)\b|type=(gha|registry)\b/.test(s.run ?? '')) {
        out.push(`${where}: a shell build with a cache backend`)
      }
    }
  }
  return out
}

function clone(doc: Doc): Doc {
  return JSON.parse(JSON.stringify(doc)) as Doc
}
function allSteps(doc: Doc): Step[] {
  return Object.values(doc.jobs).flatMap((j) => j.steps ?? [])
}
function step(doc: Doc, predicate: (s: Step) => boolean): Step {
  const s = allSteps(doc).find(predicate)
  if (!s) throw new Error('mutation target not found — the rail must not pass vacuously')
  return s
}

describe('rail: release workflows build cold (#3583)', () => {
  for (const file of RELEASE_WORKFLOWS) {
    it(`${file} restores no cache another run can write`, () => {
      expect(violations(load(file))).toEqual([])
    })
  }

  it('the rail is not vacuous: the release workflows hold an image build and scan, a Gradle setup and Rust builds', () => {
    const release = allSteps(load('release.yml'))
    expect(release.some((s) => action(s) === 'docker/build-push-action')).toBe(true)
    expect(release.some((s) => action(s) === 'docker/setup-buildx-action')).toBe(true)
    expect(release.some((s) => action(s) === 'aquasecurity/trivy-action')).toBe(true)
    expect(allSteps(load('mobile-release.yml')).some((s) => action(s) === 'gradle/actions/setup-gradle')).toBe(true)
    expect(allSteps(load('tauri-release.yml')).some((s) => /\bcargo\b|tauri/.test(s.run ?? ''))).toBe(true)
  })

  it('MUTATION: a registry cache on the release image build is caught', () => {
    const doc = clone(load('release.yml'))
    const s = step(doc, (x) => action(x) === 'docker/build-push-action')
    s.with = { ...s.with, 'cache-from': 'type=registry,ref=ghcr.io/x/y:buildcache' }
    expect(violations(doc).join('\n')).toContain('cache-from')
  })

  it('MUTATION: dropping no-cache from the release image build is caught', () => {
    const doc = clone(load('release.yml'))
    const s = step(doc, (x) => action(x) === 'docker/build-push-action')
    delete s.with?.['no-cache']
    expect(violations(doc).join('\n')).toContain('no-cache')
  })

  it('MUTATION: a trivy-action scan left on its default cache is caught', () => {
    const doc = clone(load('release.yml'))
    const s = step(doc, (x) => action(x) === 'aquasecurity/trivy-action')
    delete s.with?.['cache']
    expect(violations(doc).join('\n')).toContain('trivy-action')
  })

  it('MUTATION: a setup-trivy that caches its binary is caught', () => {
    const doc = clone(load('release.yml'))
    const job = Object.values(doc.jobs).find((j) => (j.steps ?? []).length > 0)!
    job.steps!.push({ uses: 'aquasecurity/setup-trivy@v0.3.1', with: { cache: true } })
    expect(violations(doc).join('\n')).toContain('setup-trivy')
  })

  it('MUTATION: a setup-buildx-action left on its default binary cache is caught', () => {
    const doc = clone(load('release.yml'))
    const s = step(doc, (x) => action(x) === 'docker/setup-buildx-action')
    delete s.with?.['cache-binary']
    expect(violations(doc).join('\n')).toContain('cache-binary')
  })

  it('MUTATION: a cached JDK is caught', () => {
    const doc = clone(load('mobile-release.yml'))
    const s = step(doc, (x) => action(x) === 'actions/setup-java')
    s.with = { ...s.with, 'cache-jdk': true }
    expect(violations(doc).join('\n')).toContain('cache-jdk')
  })

  it('MUTATION: rust-cache in a signing job is caught', () => {
    const doc = clone(load('tauri-release.yml'))
    const job = Object.values(doc.jobs).find((j) => (j.steps ?? []).length > 0)!
    job.steps!.push({ name: 'Rust cache', uses: 'swatinem/rust-cache@v2' })
    expect(violations(doc).join('\n')).toContain('rust-cache')
  })

  it('MUTATION: setup-gradle without cache-disabled is caught', () => {
    const doc = clone(load('mobile-release.yml'))
    const s = step(doc, (x) => action(x) === 'gradle/actions/setup-gradle')
    delete s.with?.['cache-disabled']
    expect(violations(doc).join('\n')).toContain('setup-gradle')
  })

  it('MUTATION: an actions/cache restore is caught', () => {
    const doc = clone(load('mobile-release.yml'))
    const job = Object.values(doc.jobs).find((j) => (j.steps ?? []).length > 0)!
    job.steps!.push({ uses: 'actions/cache/restore@v4', with: { path: '~/.gradle', key: 'k' } })
    expect(violations(doc).join('\n')).toContain('actions/cache')
  })

  it('MUTATION: a bun install that restores its cache is caught', () => {
    const doc = clone(load('release.yml'))
    const s = step(doc, (x) => action(x) === './.github/actions/bun-install')
    s.with = { cache: 'restore' }
    expect(violations(doc).join('\n')).toContain('bun-install')
  })
})

/**
 * Elements that accept an artifact on something other than its one recorded sha256:
 * `<trust>` and `<trusted-artifacts>` exempt files from checking, `<also-trust>` adds
 * a second accepted checksum (#4250).
 */
function trustElements(xml: string): string[] {
  return xml.match(/<(trust|also-trust|trusted-artifacts)\b/g) ?? []
}

describe('rail: the Android build verifies every dependency it downloads (#3583)', () => {
  const metadataPath = join(ROOT, 'apps', 'android', 'gradle', 'verification-metadata.xml')

  it('apps/android/gradle/verification-metadata.xml exists and verifies', () => {
    expect(existsSync(metadataPath)).toBe(true)
    const xml = readFileSync(metadataPath, 'utf8')
    expect(xml).toMatch(/<verify-metadata>\s*true\s*<\/verify-metadata>/)
    expect(xml).toMatch(/<verify-signatures>\s*false\s*<\/verify-signatures>|<trusted-keys>/)
  })

  it('every component entry carries a sha256, and nothing is trusted wholesale', () => {
    const xml = readFileSync(metadataPath, 'utf8')
    const components = xml.split('<component ').slice(1)
    expect(components.length).toBeGreaterThan(50)
    for (const c of components) {
      const block = c.slice(0, c.indexOf('</component>'))
      expect(block, block.slice(0, 120)).toMatch(/<sha256 value="[0-9a-f]{64}"/)
    }
    expect(trustElements(xml)).toEqual([])
  })

  for (const [name, element, injectedBefore] of [
    ['a <trust> split over lines', '<trust\n            group="org.example"/>', '<components>'],
    ['a <trusted-artifacts> block', '<trusted-artifacts>\n         </trusted-artifacts>', '</configuration>'],
    ['an <also-trust> checksum', `<also-trust value="${'0'.repeat(64)}"/>`, '</artifact>'],
  ] as const) {
    it(`MUTATION: ${name} is caught`, () => {
      const xml = readFileSync(metadataPath, 'utf8')
      const mutated = xml.replace(injectedBefore, `${element}\n${injectedBefore}`)
      expect(mutated).not.toBe(xml)
      expect(trustElements(mutated)).toHaveLength(1)
    })
  }

  // aapt2 is one jar per OS. Release builds run on Linux, developers also build on
  // macOS (docs/deployment/local-mobile-deployment.md), and a missing entry fails there.
  it('the aapt2 jar of every host OS has a checksum', () => {
    const xml = readFileSync(metadataPath, 'utf8')
    for (const os of ['linux', 'osx', 'windows']) {
      expect(xml).toMatch(new RegExp(`<artifact name="aapt2-[0-9.-]+-${os}\\.jar">\\s*<sha256 `))
    }
  })
})
