// @suite: repo
/**
 * The stopgap Kotlin SAST (#3915): what it refuses to skip silently, how an
 * exclusion applies, and when it is due for removal. No mobsfscan here: scan.ts
 * runs against stand-ins for it and Semgrep, and the workflow's own canary
 * proves the real scanner detects.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { applyExclusions, selectTargets, toSarif, type Exclusions, type Finding } from './policy'
import { tmpDir, cleanupTmpDirs } from '../../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const ROOT = join(import.meta.dir, '..', '..', '..')
const exclusions = JSON.parse(readFileSync(join(import.meta.dir, 'exclusions.json'), 'utf8')) as Exclusions

const finding = (...paths: string[]): Finding => ({
  ...(paths.length ? { files: paths.map((file_path) => ({ file_path, match_lines: [3, 4] as const })) } : {}),
  metadata: { severity: 'WARNING', description: 'd', cwe: 'cwe-532: Insertion into log' },
})

describe('selectTargets', () => {
  const scope = [{ prefix: 'app/test/', reason: 'r' }]
  const tracked = ['app/main/A.kt', 'app/main/Manifest.xml', 'app/test/ATest.kt', 'app/notes.md']

  it('takes Kotlin and XML outside the excluded scope', () => {
    expect(selectTargets(tracked, scope)).toEqual(['app/main/A.kt', 'app/main/Manifest.xml'])
  })

  it('refuses a scope prefix that matches nothing', () => {
    expect(() => selectTargets(tracked, [{ prefix: 'app/gone/', reason: 'r' }])).toThrow('matches no tracked file')
  })

  it('refuses to scan no Kotlin', () => {
    expect(() => selectTargets(['app/main/Manifest.xml'], [])).toThrow('no Kotlin file')
  })

  it('refuses a path mobsfscan would drop without saying so', () => {
    // "inspector" contains mobsfscan's ignored substring "spec".
    expect(() => selectTargets(['app/main/inspector/B.kt'], [])).toThrow('silently skip')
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

it('writes one SARIF result per match, and anchors a missing control on the given file', () => {
  const sarif = toSarif({ a: finding('x.kt', 'y.kt'), b: finding() }, 'Anchor.xml') as {
    runs: [{ tool: { driver: { rules: { properties: { tags: string[] } }[] } }; results: unknown[] }]
  }
  const [run] = sarif.runs
  expect(run.results).toHaveLength(3)
  expect(JSON.stringify(run.results[2])).toContain('Anchor.xml')
  expect(run.tool.driver.rules[0].properties.tags).toEqual(['security', 'external/cwe/cwe-532'])
})

/**
 * As mobsfscan 1.2.0 (libsast 3.2.0) does it: `semgrep` from PATH, its exit code
 * dropped, no output read as "nothing found, no error", and the XML checks
 * reported whatever Semgrep did.
 */
const FAKE_MOBSFSCAN = `
import { readFileSync, writeFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const targets = argv.slice(argv.indexOf('--') + 1)
const sources = targets.filter((p) => /\\.(kt|java)$/.test(p))
const semgrep = Bun.spawnSync(['semgrep', 'scan', '--json', '--', ...sources], { env: process.env })
const out = JSON.parse(semgrep.stdout.toString() || '{"results":[],"errors":[]}')
const results = {}
const add = (rule, path) => {
  results[rule] ??= { metadata: { severity: 'WARNING', description: rule } }
  if (path !== null) (results[rule].files ??= []).push({ file_path: path, match_lines: [1, 1] })
}
for (const r of out.results) add(r.check_id, r.path)
for (const f of JSON.parse(readFileSync(process.env.FAKE_EXCLUSIONS, 'utf8')).findings) add(f.rule, f.path)
for (const p of targets.filter((p) => p.endsWith('.xml'))) {
  if (readFileSync(p, 'utf8').includes('debuggable="true"')) add('android_manifest_debugging_enabled', p)
}
writeFileSync(argv[argv.indexOf('-o') + 1], JSON.stringify({ results, errors: out.errors }))
`

/** Healthy on anything but the app; on the real scan it misbehaves as FAKE_SEMGREP says. */
const FAKE_SEMGREP = `
import { readFileSync } from 'node:fs'
const argv = process.argv.slice(2)
let scanned = argv.slice(argv.indexOf('--') + 1)
// The app is in the run, not canaries alone.
const mode = scanned.length > 2 ? process.env.FAKE_SEMGREP : 'ok'
if (mode === 'killed') process.kill(process.pid, 'SIGKILL')
if (mode === 'empty') process.exit(0)
if (mode === 'unread') scanned = scanned.slice(1)
const results = (mode === 'norules' ? [] : scanned)
  .filter((p) => readFileSync(p, 'utf8').includes('getInstance("MD5")'))
  .map((path) => ({ check_id: 'android_kotlin_md5', path }))
console.log(JSON.stringify({ results, errors: [], paths: { scanned }, time: { rules: ['a', 'b', 'c'] } }))
process.exit(mode === 'exit2' ? 2 : 0)
`

/** A directory holding the stand-ins, to put first on PATH. */
function fakeScanners(): string {
  const dir = tmpDir('kotlin-sast-test-')
  for (const [name, body] of [['mobsfscan', FAKE_MOBSFSCAN], ['semgrep', FAKE_SEMGREP]]) {
    writeFileSync(join(dir, name), `#!${process.execPath}\n${body}`, { mode: 0o755 })
  }
  return dir
}

describe('scan.ts: a real scan Semgrep does not complete fails the job', () => {
  let dir: string
  beforeAll(() => {
    dir = fakeScanners()
  })

  const scan = (mode: string) => {
    const sarif = join(dir, `${mode}.sarif`)
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, 'scan.ts'), '--sarif', sarif], {
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        FAKE_SEMGREP: mode,
        FAKE_EXCLUSIONS: join(import.meta.dir, 'exclusions.json'),
      },
    })
    return {
      status: run.exitCode,
      stdout: run.stdout.toString(),
      stderr: run.stderr.toString(),
      sarif: existsSync(sarif) ? readFileSync(sarif, 'utf8') : null,
    }
  }

  it('passes a healthy scan, reports what Semgrep ran and read and keeps the planted flaws out', () => {
    const { status, stdout, stderr, sarif } = scan('ok')
    expect(stderr).toBe('')
    expect(status).toBe(0)
    expect(stdout).toMatch(/Semgrep ran 3 rules on [1-9]\d+ Kotlin\/Java files/)
    expect(sarif).not.toBeNull()
    expect(sarif).not.toContain('Canary')
  })

  it.each([
    ['killed', 'Semgrep exited 137'],
    ['exit2', 'Semgrep exited 2'],
    ['empty', 'Semgrep returned no output'],
    ['unread', 'Semgrep did not read'],
    ['norules', 'android_kotlin_md5 did not fire'],
  ])('fails, and writes no SARIF, when Semgrep is %s on the real scan', (mode, message) => {
    const { status, stderr, sarif } = scan(mode)
    expect(status).not.toBe(0)
    expect(stderr).toContain(message)
    expect(sarif).toBeNull()
  })
})

describe('scan.ts: an inline suppression fails the job', () => {
  /** scan.ts run in a repository of its own, whose one app source carries `comment`. */
  const scanWith = (comment: string) => {
    const repo = tmpDir('kotlin-sast-repo-')
    const files = {
      'scripts/ci/kotlin-sast/scan.ts': readFileSync(join(import.meta.dir, 'scan.ts'), 'utf8'),
      'scripts/ci/kotlin-sast/policy.ts': readFileSync(join(import.meta.dir, 'policy.ts'), 'utf8'),
      'scripts/ci/kotlin-sast/exclusions.json': JSON.stringify({ keepAfterCodeqlGap: null, scope: [], findings: [] }),
      'apps/android/app/src/main/A.kt': `fun a() = Unit ${comment}\n`,
    }
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), body)
    }
    // A hook's GIT_DIR would point git back at this repository.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
    for (const args of [['init', '-q'], ['add', '-A']]) {
      expect(Bun.spawnSync(['git', ...args], { cwd: repo, env }).exitCode).toBe(0)
    }
    const run = Bun.spawnSync([process.execPath, 'scripts/ci/kotlin-sast/scan.ts', '--sarif', 'out.sarif'], {
      cwd: repo,
      env: {
        ...env,
        PATH: `${fakeScanners()}${delimiter}${process.env.PATH}`,
        FAKE_SEMGREP: 'ok',
        FAKE_EXCLUSIONS: join(repo, 'scripts/ci/kotlin-sast/exclusions.json'),
      },
    })
    return { status: run.exitCode, stderr: run.stderr.toString() }
  }

  it('passes a source without one, so a failure below is the comment', () => {
    expect(scanWith('// logs nothing')).toEqual({ status: 0, stderr: '' })
  })

  // What Semgrep 1.188.0 and mobsfscan 1.2.0 were each observed to honour.
  it.each([
    '// nosemgrep',
    '// nosemgrep: android_kotlin_md5',
    '// nosem',
    '// nosem: android_kotlin_md5',
    '// NoSemGrep',
    '// NOSEM',
    '/* nosem */',
    '// nosemantics',
    '// mobsf-ignore: android_kotlin_md5',
  ])('refuses %s', (comment) => {
    const { status, stderr } = scanWith(comment)
    expect(status).not.toBe(0)
    expect(stderr).toContain('inline suppression found')
    expect(stderr).toContain('apps/android/app/src/main/A.kt')
  })
})

describe('lifetime: tied to the CodeQL Kotlin gap', () => {
  // The name with a value: an empty one (`""`) records no gap.
  const recorded = (codeqlYml: string): boolean => /^[ \t]+CODEQL_KOTLIN_GAP:[ \t]*["']?[^"'#\s]/m.test(codeqlYml)

  it('counts only a set, non-empty CODEQL_KOTLIN_GAP', () => {
    expect(recorded('    env:\n      CODEQL_KOTLIN_GAP: "kotlin=2.5.0"\n')).toBe(true)
    for (const value of ['', '""', "''", '"" # gone', '\n      OTHER: x']) {
      expect(recorded(`    env:\n      CODEQL_KOTLIN_GAP: ${value}\n`)).toBe(false)
    }
    expect(recorded('  # the CODEQL_KOTLIN_GAP: "x" skip\n')).toBe(false)
  })

  it('the stopgap is removed, or kept for a stated reason, once CodeQL analyses Kotlin again', () => {
    const codeqlYml = readFileSync(join(ROOT, '.github/workflows/codeql.yml'), 'utf8')
    expect(
      recorded(codeqlYml) || Boolean(exclusions.keepAfterCodeqlGap),
      'CODEQL_KOTLIN_GAP is no longer set, so CodeQL analyses Kotlin again. Delete .github/workflows/kotlin-sast.yml ' +
        'and scripts/ci/kotlin-sast/, or give the reason to keep them in keepAfterCodeqlGap (exclusions.json).',
    ).toBe(true)
  })
})
