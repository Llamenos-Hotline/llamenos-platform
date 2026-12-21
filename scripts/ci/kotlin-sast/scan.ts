/**
 * Stopgap Kotlin SAST for apps/android (#3915): runs mobsfscan and writes SARIF
 * for code scanning. Kept only while CodeQL cannot analyse the Kotlin the app
 * ships (the `CODEQL_KOTLIN_GAP` skip, #3911); `codeqlGapState` in policy.ts
 * is what flags it for removal when that ends.
 *
 *   bun scripts/ci/kotlin-sast/scan.ts --sarif <out.sarif>
 *
 * Needs `mobsfscan` on PATH (hash-locked in requirements.txt beside this file).
 * Its rules ship inside that wheel, so a scan downloads no rules.
 *
 * The job fails when the scan cannot be trusted, never because of a finding:
 * findings go to code scanning. mobsfscan reports a broken Semgrep run or a
 * skipped XML check as an empty or partial result with exit 0, so this script
 * turns each of those into a failure.
 *
 * Every exclusion lives in exclusions.json, with its reason.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { applyExclusions, selectTargets, toSarif, type Exclusions, type Report } from './policy'

const ANDROID_ROOT = 'apps/android'
/** Where "control is missing" findings are anchored in code scanning. */
const MANIFEST = `${ANDROID_ROOT}/app/src/main/AndroidManifest.xml`
/** Inline suppressions both engines honour. Exclusions belong in exclusions.json. */
const INLINE_SUPPRESSION = /mobsf-ignore|nosemgrep/

function run(command: string, args: readonly string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw result.error
  const output = `${result.stdout}${result.stderr}`
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}:\n${output}`)
  return output
}

function mobsfscan(targets: readonly string[], cwd: string, workDir: string): Report {
  const out = join(workDir, 'report.json')
  const log = run('mobsfscan', ['--type', 'android', '--json', '--no-fail', '-o', out, '--', ...targets], cwd)
  // Its XML checks only warn when they crash or cannot read a file.
  if (/checks failed|Failed to (read|parse) XML/.test(log)) throw new Error(`mobsfscan skipped a check:\n${log}`)
  const report = JSON.parse(readFileSync(out, 'utf8')) as Report
  if (report.errors.length > 0) {
    throw new Error(`Semgrep did not complete:\n${JSON.stringify(report.errors, null, 2)}`)
  }
  return report
}

/** Scan planted flaws, so an empty report on the app means "clean", not "no rules ran". */
function canary(workDir: string): void {
  const dir = join(workDir, 'canary')
  mkdirSync(dir)
  writeFileSync(
    join(dir, 'Canary.kt'),
    'import java.security.MessageDigest\nfun canary() { MessageDigest.getInstance("MD5") }\n',
  )
  writeFileSync(
    join(dir, 'AndroidManifest.xml'),
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="c">' +
      '<application android:debuggable="true"/></manifest>\n',
  )
  const { results } = mobsfscan(['Canary.kt', 'AndroidManifest.xml'], dir, workDir)
  for (const rule of ['android_kotlin_md5', 'android_manifest_debugging_enabled']) {
    if (!results[rule]) throw new Error(`canary: ${rule} did not fire, so the scan proves nothing`)
  }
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

  const workDir = mkdtempSync(join(tmpdir(), 'kotlin-sast-'))
  try {
    canary(workDir)
    const report = mobsfscan(targets, root, workDir)
    const results = Object.fromEntries(
      Object.entries(report.results).map(([rule, finding]) => [
        rule,
        finding.files
          ? {
              ...finding,
              files: finding.files.map((m) => ({ ...m, file_path: relative(root, resolve(root, m.file_path)) })),
            }
          : finding,
      ]),
    )
    const { kept, stale } = applyExclusions(results, exclusions.findings)
    const out = resolve(sarifPath)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(toSarif(kept, MANIFEST), null, 2))

    console.log(`Scanned ${targets.length} tracked files. Findings reported to code scanning:`)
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
