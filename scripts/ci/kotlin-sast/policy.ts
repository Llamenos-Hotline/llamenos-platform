/**
 * The decisions of the stopgap Kotlin SAST (#3915): what gets scanned, how an
 * exclusion applies, the SARIF it uploads and when it is due for removal.
 * No I/O, so scan.test.ts can exercise it; scan.ts runs the scanner.
 */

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

/**
 * mobsfscan 1.2.0 skips, silently, every path that CONTAINS one of these
 * (`mobsfscan/settings.py` IGNORE_PATHS) — "spec" also matches `inspector/`.
 */
const SILENTLY_SKIPPED = ['__MACOSX', 'fixtures', 'spec', '.git', '.svn', 'node_modules', '.expo', '.next', '.gradle']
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

/** `anchor` is the file a "control is missing" finding is shown on. */
export function toSarif(results: Report['results'], anchor: string): object {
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
          const matches: readonly Match[] = files?.length ? files : [{ file_path: anchor, match_lines: [1, 1] }]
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
