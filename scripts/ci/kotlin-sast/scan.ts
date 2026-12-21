/**
 * Stopgap Kotlin SAST for apps/android (#3915): runs mobsfscan and writes SARIF
 * for code scanning. Kept only while CodeQL cannot analyse the Kotlin the app
 * ships (the `CODEQL_KOTLIN_GAP` skip, #3911); `codeqlGapState` below is what
 * flags it for removal when that ends.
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

export interface Exclusions {
  /** Why the stopgap stays although CodeQL can analyse Kotlin again; null while unused. */
  readonly keepAfterCodeqlGap: string | null
  /** Tracked paths under apps/android that are not scanned at all. */
  readonly scope: readonly { readonly prefix: string; readonly reason: string }[]
  /** Single findings dropped from the report. `path: null` is a rule's "control is missing" finding. */
  readonly findings: readonly { readonly rule: string; readonly path: string | null; readonly reason: string }[]
}

export interface Match {
  readonly file_path: string
  readonly match_lines: readonly [number, number]
}

export interface Finding {
  /** Absent for a "control is missing" finding, which is about no particular file. */
  readonly files?: readonly Match[]
  readonly metadata: {
    readonly severity: 'ERROR' | 'WARNING' | 'INFO'
    readonly description: string
    readonly cwe?: string
    readonly reference?: string
    readonly masvs?: string
    readonly cvss?: number
  }
}

export interface Report {
  readonly results: Readonly<Record<string, Finding>>
  readonly errors: readonly unknown[]
}

const ANDROID_ROOT = 'apps/android'
/** Where "control is missing" findings are anchored in code scanning. */
const MANIFEST = `${ANDROID_ROOT}/app/src/main/AndroidManifest.xml`
/**
 * mobsfscan 1.2.0 skips, silently, every path that CONTAINS one of these
 * (`mobsfscan/settings.py` IGNORE_PATHS) — "spec" also matches `inspector/`.
 */
const SILENTLY_SKIPPED = ['__MACOSX', 'fixtures', 'spec', '.git', '.svn', 'node_modules', '.expo', '.next', '.gradle']
/** Inline suppressions both engines honour. Exclusions belong in exclusions.json. */
const INLINE_SUPPRESSION = /mobsf-ignore|nosemgrep/

/** The tracked files to scan. Throws rather than scan less than it claims to. */
export function selectTargets(tracked: readonly string[], scope: Exclusions['scope']): string[] {
  for (const { prefix } of scope) {
    if (!tracked.some((path) => path.startsWith(prefix))) {
      throw new Error(`exclusions.json: scope prefix "${prefix}" matches no tracked file; remove it`)
    }
  }
  const targets = tracked.filter(
    (path) => /\.(kt|java|xml)$/.test(path) && !scope.some(({ prefix }) => path.startsWith(prefix)),
  )
  if (!targets.some((path) => path.endsWith('.kt'))) throw new Error('no Kotlin file to scan')
  const skipped = targets.filter((path) => SILENTLY_SKIPPED.some((part) => path.includes(part)))
  if (skipped.length > 0) {
    throw new Error(`mobsfscan would silently skip (path contains ${SILENTLY_SKIPPED.join(', ')}): ${skipped.join(', ')}`)
  }
  return targets
}

/** Drop the excluded findings. `stale` lists exclusions that no longer match anything. */
export function applyExclusions(
  results: Report['results'],
  exclusions: Exclusions['findings'],
): { kept: Record<string, Finding>; stale: string[] } {
  const kept: Record<string, Finding> = { ...results }
  const stale: string[] = []
  for (const { rule, path } of exclusions) {
    const finding = kept[rule]
    const files = finding?.files ?? []
    const remaining = files.filter((match) => match.file_path !== path)
    const matched = finding !== undefined && (path === null ? files.length === 0 : remaining.length < files.length)
    if (!matched) stale.push(`${rule} @ ${path ?? '(missing control)'}`)
    else if (remaining.length === 0) delete kept[rule]
    else kept[rule] = { ...finding, files: remaining }
  }
  return { kept, stale }
}

const LEVEL = { ERROR: 'error', WARNING: 'warning', INFO: 'note' } as const
const SECURITY_SEVERITY = { ERROR: 9.0, WARNING: 5.5, INFO: 2.0 } as const

export function toSarif(results: Report['results']): object {
  const entries = Object.entries(results).sort(([a], [b]) => a.localeCompare(b))
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'mobsfscan',
            informationUri: 'https://github.com/MobSF/mobsfscan',
            rules: entries.map(([id, { metadata }]) => ({
              id,
              shortDescription: { text: metadata.description },
              ...(metadata.reference ? { helpUri: metadata.reference } : {}),
              defaultConfiguration: { level: LEVEL[metadata.severity] },
              properties: {
                tags: [
                  'security',
                  ...(metadata.cwe ? [`external/cwe/${metadata.cwe.split(':')[0].trim().toLowerCase()}`] : []),
                ],
                'security-severity': (metadata.cvss || SECURITY_SEVERITY[metadata.severity]).toFixed(1),
              },
            })),
          },
        },
        results: entries.flatMap(([ruleId, { files, metadata }]) => {
          const matches: readonly Match[] = files?.length ? files : [{ file_path: MANIFEST, match_lines: [1, 1] }]
          return matches.map(({ file_path, match_lines: [startLine, endLine] }) => ({
            ruleId,
            level: LEVEL[metadata.severity],
            message: { text: metadata.description },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: file_path },
                  region: { startLine: Math.max(startLine, 1), endLine: Math.max(endLine, startLine, 1) },
                },
              },
            ],
          }))
        }),
      },
    ],
  }
}

/**
 * The link to the CodeQL gap, by the NAME `CODEQL_KOTLIN_GAP` alone:
 * `recorded` — codeql.yml still sets it, so the stopgap is needed;
 * `ended` — the mechanism is in the repo but codeql.yml no longer sets it, so
 *   CodeQL analyses Kotlin again and the stopgap is due for removal;
 * `unrecorded` — nothing names it yet (#3912 not merged): nothing to judge.
 */
export function codeqlGapState(codeqlYml: string, otherMentions: boolean): 'recorded' | 'ended' | 'unrecorded' {
  if (/^\s*CODEQL_KOTLIN_GAP:\s*\S/m.test(codeqlYml)) return 'recorded'
  return codeqlYml.includes('CODEQL_KOTLIN_GAP') || otherMentions ? 'ended' : 'unrecorded'
}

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
    writeFileSync(out, JSON.stringify(toSarif(kept), null, 2))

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
