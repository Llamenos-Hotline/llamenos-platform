/**
 * Stopgap Kotlin SAST for apps/android (#3915): runs mobsfscan and writes SARIF
 * for code scanning. Kept only while CodeQL cannot analyse the Kotlin the app
 * ships (the `CODEQL_KOTLIN_GAP` skip, #3911); scan.test.ts flags it for removal
 * when that ends.
 *
 *   bun scripts/ci/kotlin-sast/scan.ts --sarif <out.sarif>
 *
 * Needs `mobsfscan` on PATH (hash-locked in requirements.txt beside this file).
 * Its rules ship inside that wheel, so a scan downloads no rules.
 *
 * The job fails when the scan cannot be trusted, never because of a finding:
 * findings go to code scanning. mobsfscan reports a dead Semgrep or a skipped
 * XML check as an empty or partial result with exit 0. So `semgrep` is wrapped
 * to keep its exit code and what it read, planted flaws are scanned in the same
 * run as the app, and each of these fails the job.
 *
 * Every exclusion lives in exclusions.json, with its reason.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { applyExclusions, selectTargets, toSarif, type Exclusions, type Finding, type Report } from './policy'

const ANDROID_ROOT = 'apps/android'
/** Where "control is missing" findings are anchored in code scanning. */
const MANIFEST = `${ANDROID_ROOT}/app/src/main/AndroidManifest.xml`
/**
 * Inline suppressions both engines honour. Exclusions belong in exclusions.json.
 * Semgrep (1.188.0) takes `nosem` and anything starting with it, `nosemgrep`
 * included, in any case; mobsfscan (1.2.0) takes `mobsf-ignore:`.
 */
const INLINE_SUPPRESSION = /mobsf-ignore|nosem/i
/** Planted flaws, scanned with the app: a run that misses them proves nothing about it. */
const CANARY_FILES = {
  'Canary.kt': 'import java.security.MessageDigest\nfun canary() { MessageDigest.getInstance("MD5") }\n',
  'AndroidManifest.xml':
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="c">' +
    '<application android:debuggable="true"/></manifest>\n',
}
const CANARY_RULES = ['android_kotlin_md5', 'android_manifest_debugging_enabled']

function run(command: string, args: readonly string[], cwd: string, env = process.env): string {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw result.error
  const output = `${result.stdout}${result.stderr}`
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}:\n${output}`)
  return output
}

/** What Semgrep's own JSON report says of a run. `time` needs `--time`; its rules are those that ran. */
interface SemgrepRun {
  readonly paths: { readonly scanned: readonly string[] }
  readonly time: { readonly rules: readonly string[] }
}

/** One mobsfscan run, with a `semgrep` on PATH that keeps what mobsfscan drops. */
function mobsfscan(targets: readonly string[], cwd: string, workDir: string): { report: Report; semgrep: SemgrepRun } {
  const real = Bun.which('semgrep')
  if (!real) throw new Error('semgrep is not on PATH')
  const out = join(workDir, 'report.json')
  const semgrepOut = join(workDir, 'semgrep.json')
  const semgrepStatus = join(workDir, 'semgrep.status')
  // mobsfscan calls `semgrep scan <options> -- <paths>`.
  writeFileSync(
    join(workDir, 'semgrep'),
    `#!/bin/sh\nshift\n'${real}' scan --time "$@" > '${semgrepOut}'\necho $? > '${semgrepStatus}'\ncat '${semgrepOut}'\n`,
    { mode: 0o755 },
  )
  const log = run('mobsfscan', ['--type', 'android', '--json', '--no-fail', '-o', out, '--', ...targets], cwd, {
    ...process.env,
    PATH: `${workDir}${delimiter}${process.env.PATH}`,
  })
  const status = readFileSync(semgrepStatus, 'utf8').trim()
  if (status !== '0') throw new Error(`Semgrep exited ${status}:\n${log}`)
  const semgrep = readFileSync(semgrepOut, 'utf8')
  if (!semgrep) throw new Error(`Semgrep returned no output:\n${log}`)
  // Its XML checks only warn when they crash or cannot read a file.
  if (/checks failed|Failed to (read|parse) XML/.test(log)) throw new Error(`mobsfscan skipped a check:\n${log}`)
  const report = JSON.parse(readFileSync(out, 'utf8')) as Report
  if (report.errors.length > 0) {
    throw new Error(`Semgrep did not complete:\n${JSON.stringify(report.errors, null, 2)}`)
  }
  return { report, semgrep: JSON.parse(semgrep) as SemgrepRun }
}

function main(sarifPath: string): void {
  const root = resolve(import.meta.dir, '..', '..', '..')
  const exclusions = JSON.parse(readFileSync(join(import.meta.dir, 'exclusions.json'), 'utf8')) as Exclusions
  const tracked = run('git', ['ls-files', '-z', '--', ANDROID_ROOT], root).split('\0').filter(Boolean)
  const targets = selectTargets(tracked, exclusions.scope)
  const suppressed = targets.filter((path) => INLINE_SUPPRESSION.test(readFileSync(join(root, path), 'utf8')))
  if (suppressed.length > 0) {
    throw new Error(`inline suppression found; record it in exclusions.json instead: ${suppressed.join(', ')}`)
  }

  // Resolved, because the XML checks report resolved paths.
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'kotlin-sast-')))
  try {
    const canaryDir = join(workDir, 'canary')
    mkdirSync(canaryDir)
    const canaries = Object.entries(CANARY_FILES).map(([name, body]) => {
      const path = join(canaryDir, name)
      writeFileSync(path, body)
      return path
    })
    const isCanary = (path: string): boolean => resolve(root, path).startsWith(canaryDir)
    const { report, semgrep } = mobsfscan([...targets, ...canaries], root, workDir)

    const scanned = semgrep.paths.scanned.filter((path) => !isCanary(path)).map((path) => relative(root, resolve(root, path)))
    const unread = targets.filter((path) => /\.(kt|java)$/.test(path) && !scanned.includes(path))
    if (unread.length > 0) throw new Error(`Semgrep did not read: ${unread.join(', ')}`)

    const results: Record<string, Finding> = {}
    const fired = new Set<string>()
    for (const [rule, finding] of Object.entries(report.results)) {
      if (!finding.files) {
        results[rule] = finding
        continue
      }
      const files = finding.files.filter((match) => !isCanary(match.file_path))
      if (files.length < finding.files.length) fired.add(rule)
      if (files.length === 0) continue
      results[rule] = {
        ...finding,
        files: files.map((m) => ({ ...m, file_path: relative(root, resolve(root, m.file_path)) })),
      }
    }
    const silent = CANARY_RULES.filter((rule) => !fired.has(rule))
    if (silent.length > 0) throw new Error(`canary: ${silent.join(', ')} did not fire, so the scan proves nothing`)

    const { kept, stale } = applyExclusions(results, exclusions.findings)
    const out = resolve(sarifPath)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(toSarif(kept, MANIFEST), null, 2))

    console.log(
      `Semgrep ran ${semgrep.time.rules.length} rules on ${scanned.length} Kotlin/Java files. ` +
        'Findings reported to code scanning:',
    )
    for (const [rule, { files, metadata }] of Object.entries(kept).sort(([a], [b]) => a.localeCompare(b))) {
      console.log(`  ${metadata.severity.padEnd(7)} ${rule}: ${files?.length ?? 'missing control'}`)
    }
    if (stale.length > 0) {
      throw new Error(`exclusions.json entries match no finding; remove them:\n  ${stale.join('\n  ')}`)
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [flag, path] = process.argv.slice(2)
  if (flag !== '--sarif' || !path) throw new Error('usage: scan.ts --sarif <out.sarif>')
  main(path)
}
