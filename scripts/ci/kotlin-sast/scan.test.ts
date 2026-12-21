// @suite: repo
/**
 * The stopgap Kotlin SAST (#3915): what it refuses to skip silently, how an
 * exclusion applies, and when it is due for removal. No mobsfscan here: the
 * workflow's own canary proves the scanner detects.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { applyExclusions, codeqlGapState, selectTargets, toSarif, type Exclusions, type Finding } from './scan'

const ROOT = join(import.meta.dir, '..', '..', '..')
const exclusions = JSON.parse(readFileSync(join(import.meta.dir, 'exclusions.json'), 'utf8')) as Exclusions

const finding = (...paths: string[]): Finding => ({
  ...(paths.length ? { files: paths.map((file_path) => ({ file_path, match_lines: [3, 4] as const })) } : {}),
  metadata: { severity: 'WARNING', description: 'd', cwe: 'cwe-532: Insertion into log' },
})

describe('selectTargets', () => {
  const scope = [{ prefix: 'apps/android/app/src/test/', reason: 'r' }]
  const tracked = [
    'apps/android/app/src/main/A.kt',
    'apps/android/app/src/main/AndroidManifest.xml',
    'apps/android/app/src/test/ATest.kt',
    'apps/android/README.md',
  ]

  it('takes Kotlin and XML outside the excluded scope', () => {
    expect(selectTargets(tracked, scope)).toEqual(tracked.slice(0, 2))
  })

  it('refuses a scope prefix that matches nothing', () => {
    expect(() => selectTargets(tracked, [{ prefix: 'apps/android/gone/', reason: 'r' }])).toThrow('matches no tracked file')
  })

  it('refuses to scan no Kotlin', () => {
    expect(() => selectTargets(['apps/android/app/src/main/AndroidManifest.xml'], [])).toThrow('no Kotlin file')
  })

  it('refuses a path mobsfscan would drop without saying so', () => {
    // "inspector" contains mobsfscan's ignored substring "spec".
    expect(() => selectTargets(['apps/android/app/src/main/inspector/B.kt'], [])).toThrow('silently skip')
  })
})

describe('applyExclusions', () => {
  it('drops only the named file of a rule', () => {
    const { kept, stale } = applyExclusions({ r: finding('a.kt', 'b.kt') }, [{ rule: 'r', path: 'a.kt', reason: 'x' }])
    expect(kept.r.files?.map((f) => f.file_path)).toEqual(['b.kt'])
    expect(stale).toEqual([])
  })

  it('drops a missing-control finding by a null path', () => {
    expect(applyExclusions({ r: finding() }, [{ rule: 'r', path: null, reason: 'x' }]).kept).toEqual({})
  })

  it('reports an exclusion that matches nothing, and drops nothing for it', () => {
    const results = { r: finding('a.kt') }
    const { kept, stale } = applyExclusions(results, [
      { rule: 'r', path: 'gone.kt', reason: 'x' },
      { rule: 'r', path: null, reason: 'x' },
      { rule: 'absent', path: 'a.kt', reason: 'x' },
    ])
    expect(kept).toEqual(results)
    expect(stale).toEqual(['r @ gone.kt', 'r @ (missing control)', 'absent @ a.kt'])
  })
})

it('every exclusion states a reason', () => {
  for (const { reason } of [...exclusions.scope, ...exclusions.findings]) expect(reason.length).toBeGreaterThan(20)
})

it('writes one SARIF result per match, and anchors a missing control on the manifest', () => {
  const sarif = toSarif({ a: finding('x.kt', 'y.kt'), b: finding() }) as {
    runs: [{ tool: { driver: { rules: { properties: { tags: string[] } }[] } }; results: unknown[] }]
  }
  const [run] = sarif.runs
  expect(run.results).toHaveLength(3)
  expect(JSON.stringify(run.results[2])).toContain('app/src/main/AndroidManifest.xml')
  expect(run.tool.driver.rules[0].properties.tags).toEqual(['security', 'external/cwe/cwe-532'])
})

describe('lifetime: tied to the CodeQL Kotlin gap', () => {
  const skip = 'jobs:\n  a:\n    env:\n      CODEQL_KOTLIN_GAP: "kotlin=2.5.0"\n'

  it('reads the three states from the name alone', () => {
    expect(codeqlGapState(skip, false)).toBe('recorded')
    expect(codeqlGapState('# the CODEQL_KOTLIN_GAP skip\n', false)).toBe('ended')
    expect(codeqlGapState('jobs: {}\n', true)).toBe('ended')
    expect(codeqlGapState('jobs: {}\n', false)).toBe('unrecorded')
  })

  it('the stopgap is removed, or kept for a stated reason, once CodeQL analyses Kotlin again', () => {
    const codeqlYml = readFileSync(join(ROOT, '.github/workflows/codeql.yml'), 'utf8')
    const otherMentions = readdirSync(join(ROOT, 'scripts/ci'))
      .filter((name) => name.endsWith('.ts'))
      .some((name) => readFileSync(join(ROOT, 'scripts/ci', name), 'utf8').includes('CODEQL_KOTLIN_GAP'))
    const due = codeqlGapState(codeqlYml, otherMentions) === 'ended' && !exclusions.keepAfterCodeqlGap
    expect(
      due,
      'CODEQL_KOTLIN_GAP is no longer set, so CodeQL analyses Kotlin again. Delete .github/workflows/kotlin-sast.yml ' +
        'and scripts/ci/kotlin-sast/, or give the reason to keep them in keepAfterCodeqlGap (exclusions.json).',
    ).toBe(false)
  })
})
