// @suite: repo
/**
 * Rails for scripts/ci/check-codeql-kotlin-support.ts (#3911): the Kotlin ↔
 * CodeQL support relationship is a checked invariant, not a silent red X on
 * main. Every failing case asserts on the MESSAGE — which version, what the
 * ceiling is, and what to do instead — never only on the exit code, so a
 * refactor cannot quietly turn a named failure into a bare "gap".
 *
 * The guard is exercised as a subprocess against fixture workflow + catalog
 * files, so the test judges the real CLI contract: exit code, the
 * `analysis-kotlin` GITHUB_OUTPUT, the catalog rewrite `--apply` performs (#4099:
 * the traced build analyses the sources under a Kotlin CodeQL can read instead
 * of skipping), and the loud warning/summary.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const SCRIPT = join(import.meta.dir, 'check-codeql-kotlin-support.ts')
const REPO = join(import.meta.dir, '..', '..')
const SHA = '536ab0cf61cdc964bbc218ac93b5274e7c297b2c'
const GAP = 'kotlin=2.5.0;ceiling=2.4.30;codeql=2.27.7;action=v4.39.7;analysis=2.4.21;issue=3911'

/** A minimal staged-job workflow: one codeql-action pin and an optional gap env. */
function workflow(opts: { pin?: string; gap?: string | null } = {}): string {
  const pin = opts.pin ?? 'v4.39.7'
  const gap = opts.gap === undefined ? GAP : opts.gap
  const env = gap === null ? '' : `    env:\n      CODEQL_KOTLIN_GAP: "${gap}"\n`
  return `name: CodeQL
on:
  push:
    branches: [main]
jobs:
  analyze-java-kotlin:
    name: Analyze staged (java-kotlin)
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
${env}    steps:
      - name: Initialize CodeQL
        uses: github/codeql-action/init@${SHA} # ${pin}
        with:
          languages: java-kotlin
`
}

function catalog(kotlin: string): string {
  return `[versions]\nkotlin = "${kotlin}"\n`
}

interface Verdict {
  exitCode: number
  stdout: string
  stderr: string
  output: string
  summary: string
}

function runGuard(workflowText: string, catalogText: string, flags: string[] = []): Verdict & { catalogAfter: string } {
  const dir = tmpDir('codeql-kotlin-')
  const wf = join(dir, 'codeql.yml')
  const cat = join(dir, 'libs.versions.toml')
  const out = join(dir, 'output')
  const sum = join(dir, 'summary')
  writeFileSync(wf, workflowText)
  writeFileSync(cat, catalogText)
  writeFileSync(out, '')
  writeFileSync(sum, '')
  const proc = Bun.spawnSync({
    cmd: ['bun', SCRIPT, ...flags, wf, cat],
    cwd: REPO,
    env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    output: readFileSync(out, 'utf8'),
    summary: readFileSync(sum, 'utf8'),
    catalogAfter: readFileSync(cat, 'utf8'),
  }
}

describe('the real tree is consistent (#3911)', () => {
  test('the guard passes on the actual workflow and version catalog', () => {
    const proc = Bun.spawnSync({
      cmd: ['bun', SCRIPT],
      cwd: REPO,
      env: { ...process.env, GITHUB_OUTPUT: join(tmpDir('codeql-kotlin-real-'), 'out') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(proc.exitCode, proc.stderr.toString()).toBe(0)
  })
})

describe('SUPPORTED: Kotlin below the ceiling', () => {
  test('analysis runs on the shipped Kotlin and no gap is recorded', () => {
    const v = runGuard(workflow({ gap: null }), catalog('2.4.0'))
    expect(v.exitCode, v.stderr).toBe(0)
    expect(v.output).toContain('analysis-kotlin=\n')
    expect(v.stdout).toContain('analysis runs')
    expect(v.summary).toBe('')
  })

  test('the boundary is exclusive: 2.4.29 is supported', () => {
    const v = runGuard(workflow({ gap: null }), catalog('2.4.29'))
    expect(v.exitCode, v.stderr).toBe(0)
    expect(v.output).toContain('analysis-kotlin=\n')
  })

  test('a stale record while Kotlin is supported is a coverage hole — FAILS', () => {
    const v = runGuard(workflow({ gap: 'kotlin=2.4.0;ceiling=2.4.30;codeql=2.27.7;action=v4.39.7;analysis=2.4.21;issue=3911' }), catalog('2.4.0'))
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('stale')
    expect(v.stderr).toContain('remove')
  })
})

describe('GAP: Kotlin at or above the ceiling', () => {
  test('the boundary is exclusive: 2.4.30 is NOT supported', () => {
    const v = runGuard(workflow({ gap: 'kotlin=2.4.30;ceiling=2.4.30;codeql=2.27.7;action=v4.39.7;analysis=2.4.21;issue=3911' }), catalog('2.4.30'))
    expect(v.exitCode, v.stderr).toBe(0)
    expect(v.output).toContain('analysis-kotlin=2.4.21')
  })

  test('a correctly recorded gap analyses under the substitute, loudly, and is green', () => {
    const v = runGuard(workflow(), catalog('2.5.0'))
    expect(v.exitCode, v.stderr).toBe(0)
    expect(v.output).toContain('analysis-kotlin=2.4.21')
    expect(v.stdout).toContain('::warning')
    expect(v.stdout).toContain('Kotlin 2.4.21')
    expect(v.stdout).toContain('#3911')
    expect(v.summary).toContain('substitute Kotlin')
    expect(v.summary).toContain('2.4.30')
    // Without --apply the catalog is judged, never changed (docs-guard runs it so).
    expect(v.catalogAfter).toBe(catalog('2.5.0'))
  })

  test('--apply rewrites ONLY the kotlin version, to the recorded substitute', () => {
    const cat = '[versions]\nkotlin = "2.5.0"\nksp = "2.3.16"\nagp = "9.5.3"\n'
    const v = runGuard(workflow(), cat, ['--apply'])
    expect(v.exitCode, v.stderr).toBe(0)
    expect(v.catalogAfter).toBe('[versions]\nkotlin = "2.4.21"\nksp = "2.3.16"\nagp = "9.5.3"\n')
  })

  test('--apply leaves a supported Kotlin untouched', () => {
    const v = runGuard(workflow({ gap: null }), catalog('2.4.0'), ['--apply'])
    expect(v.exitCode, v.stderr).toBe(0)
    expect(v.catalogAfter).toBe(catalog('2.4.0'))
  })

  test('--apply fails closed when the catalog line cannot be rewritten exactly once', () => {
    const dup = '[versions]\nkotlin = "2.5.0"\nkotlin = "2.5.0"\n'
    const v = runGuard(workflow(), dup, ['--apply'])
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('expected exactly one')
  })

  test('a substitute at or above the ceiling is refused — CodeQL could not read it either', () => {
    const v = runGuard(workflow({ gap: 'kotlin=2.5.0;ceiling=2.4.30;codeql=2.27.7;action=v4.39.7;analysis=2.4.30;issue=3911' }), catalog('2.5.0'))
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('analysis=2.4.30')
    expect(v.stderr).toContain('not below the ceiling')
  })

  test('a substitute that is not an exact x.y.z is refused', () => {
    const v = runGuard(workflow({ gap: 'kotlin=2.5.0;ceiling=2.4.30;codeql=2.27.7;action=v4.39.7;analysis=2.4.x;issue=3911' }), catalog('2.5.0'))
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('not an exact x.y.z')
  })

  test('numeric comparison, not string order: 2.10.0 exceeds 2.4.30', () => {
    const v = runGuard(workflow({ gap: 'kotlin=2.10.0;ceiling=2.4.30;codeql=2.27.7;action=v4.39.7;analysis=2.4.21;issue=3911' }), catalog('2.10.0'))
    expect(v.exitCode, v.stderr).toBe(0)
    expect(v.output).toContain('analysis-kotlin=2.4.21')
  })

  test('an UNRECORDED gap fails — the analysis would silently break main', () => {
    const v = runGuard(workflow({ gap: null }), catalog('2.5.0'))
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('no CODEQL_KOTLIN_GAP gap is recorded')
    expect(v.stderr).toContain('#3911')
  })

  test('a Kotlin bump leaves a stale record — FAILS naming both versions', () => {
    const v = runGuard(workflow(), catalog('2.6.0'))
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('stale')
    expect(v.stderr).toContain('recorded kotlin=2.5.0')
    expect(v.stderr).toContain('2.6.0')
  })

  test.each([
    ['ceiling', 'kotlin=2.5.0;ceiling=2.9.0;codeql=2.27.7;action=v4.39.7;analysis=2.4.21;issue=3911'],
    ['codeql', 'kotlin=2.5.0;ceiling=2.4.30;codeql=2.99.0;action=v4.39.7;analysis=2.4.21;issue=3911'],
    ['action', 'kotlin=2.5.0;ceiling=2.4.30;codeql=2.27.7;action=v4.99.0;analysis=2.4.21;issue=3911'],
  ])('a mismatched %s in the record fails', (_field, gap) => {
    const v = runGuard(workflow({ gap }), catalog('2.5.0'))
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('stale')
  })
})

describe('the tripwire: a CodeQL pin move must be re-verified', () => {
  test('moving the codeql-action pin off the verified version fails closed', () => {
    const v = runGuard(workflow({ pin: 'v4.40.0' }), catalog('2.5.0'))
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('pinned at v4.40.0')
    expect(v.stderr).toContain('Re-verify')
    expect(v.stderr).toContain('v4.39.7')
  })

  test('the tripwire fires even when the gap is otherwise recorded', () => {
    const v = runGuard(workflow({ pin: 'v4.40.0', gap: 'kotlin=2.5.0;ceiling=2.4.30;codeql=2.27.7;action=v4.40.0;analysis=2.4.21;issue=3911' }), catalog('2.5.0'))
    expect(v.exitCode).toBe(1)
    expect(v.stderr).toContain('Re-verify')
  })
})

describe('NO verdict (exit 2): unreadable or malformed inputs never pass', () => {
  test('a catalog with no kotlin version', () => {
    const v = runGuard(workflow(), '[versions]\nagp = "9.5.3"\n')
    expect(v.exitCode).toBe(2)
    expect(v.stderr).toContain('no \'kotlin')
  })

  test('a non-exact Kotlin version cannot be judged', () => {
    const v = runGuard(workflow(), catalog('2.5.0-RC'))
    expect(v.exitCode).toBe(2)
    expect(v.stderr).toContain('not an exact x.y.z')
  })

  test('a workflow with no codeql-action pin', () => {
    const v = runGuard('name: CodeQL\non: push\njobs: {}\n', catalog('2.5.0'))
    expect(v.exitCode).toBe(2)
    expect(v.stderr).toContain('no SHA-pinned github/codeql-action')
  })

  test('disagreeing codeql-action pins', () => {
    const wf = workflow() + `      - name: Perform CodeQL analysis\n        uses: github/codeql-action/analyze@${SHA} # v4.40.0\n`
    const v = runGuard(wf, catalog('2.5.0'))
    expect(v.exitCode).toBe(2)
    expect(v.stderr).toContain('disagree on version')
  })

  test('a malformed gap marker (missing field)', () => {
    const v = runGuard(workflow({ gap: 'kotlin=2.5.0;ceiling=2.4.30' }), catalog('2.5.0'))
    expect(v.exitCode).toBe(2)
    expect(v.stderr).toContain('missing')
  })

  test('a missing workflow file', () => {
    const dir = tmpDir('codeql-kotlin-missing-')
    const cat = join(dir, 'libs.versions.toml')
    writeFileSync(cat, catalog('2.5.0'))
    const proc = Bun.spawnSync({
      cmd: ['bun', SCRIPT, join(dir, 'absent.yml'), cat],
      cwd: REPO,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(proc.exitCode).toBe(2)
    expect(proc.stderr.toString()).toContain('cannot read inputs')
  })
})
