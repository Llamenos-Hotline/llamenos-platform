#!/usr/bin/env bun
/**
 * check-codeql-kotlin-support.ts — the Kotlin ↔ CodeQL support relationship for
 * the staged `Analyze staged (java-kotlin)` job (#3911).
 *
 * Why this exists: #3843 bumped the app to Kotlin 2.5.0, but the CodeQL bundle
 * the workflow pins extracts Kotlin only BELOW 2.4.30. The traced compile then
 * fails with "Kotlin version 2.5.0 is too recent. CodeQL currently supports
 * versions below 2.4.30", so every push to main went red and the Android app
 * silently stopped being analysed. The PR side never ran the staged job, so no
 * PR saw it fail. This guard makes the relationship a checked invariant instead
 * of a silent red X, and closes the detection gap: it runs both in the staged
 * job (to decide which Kotlin the build uses) and in ci.yml's `docs-guard` (so a Kotlin bump
 * or a CodeQL-workflow change exercises the check before merge).
 *
 * The contract — exactly one of these must hold, and the guard enforces it:
 *   SUPPORTED   shipped Kotlin < the CodeQL ceiling  → the traced analysis runs
 *               on the shipped toolchain, and NO gap may be recorded (a stale
 *               record is a coverage hole).
 *   GAP         shipped Kotlin >= the ceiling        → the extractor cannot read
 *               the shipped compiler, so the traced build is run with a
 *               SUBSTITUTE Kotlin below the ceiling (`analysis=` in the record)
 *               and the same sources are analysed. The gap MUST be recorded as
 *               the named `CODEQL_KOTLIN_GAP` in codeql.yml, naming exactly this
 *               Kotlin version, ceiling, CodeQL version and the substitute. An
 *               unrecorded or stale gap fails: the next toolchain bump cannot
 *               break main analysis invisibly.
 *               The shipped build is never touched: the substitution rewrites
 *               the catalog in the CI checkout only (`--apply`), so what is
 *               analysed is the app's source under another compiler, and a
 *               source that needs the newer compiler fails the build RED
 *               rather than going unanalysed.
 *
 * The tripwire — "fails again the moment a supporting CodeQL exists": the guard
 * cannot know a NEW CodeQL's Kotlin ceiling offline, so ANY move of the
 * codeql-action pin off the version this ceiling was verified against fails
 * closed and demands re-verification. A supporting CodeQL therefore can never
 * be adopted while the substitute silently stays: bumping the action turns this red
 * until a human re-checks the changelog and either restores the analysis (if
 * Kotlin is now supported) or re-records the gap. Updating the documented
 * ceiling to one that supports the shipped Kotlin while the record is still present
 * also fails ("remove the record").
 *
 * Offline and self-contained: the ceiling and the version it was verified
 * against are committed below with their sources, not fetched, so CI and a
 * laptop agree (same convention as scripts/check-codeql-languages.ts).
 *
 * Evidence for the ceiling (verified 2026-12-21):
 *   - codeql-action v4.39.7 (the pin in codeql.yml) bundles CodeQL 2.27.7:
 *     `cliVersion` in github/codeql-action src/defaults.json at that tag.
 *   - github/codeql-cli-binaries v2.27.7 (2026-12-14) is the LATEST release.
 *   - CodeQL "Supported languages and frameworks" at that release (github/codeql
 *     codeql-cli/v2.27.7, docs/codeql/reusables/supported-versions-compilers.rst):
 *     Kotlin row reads "Kotlin 1.8.0 to 2.4.2x".
 *   - The extractor's own diagnostic at the same tag, github/codeql
 *     java/ql/integration-tests/kotlin/all-platforms/diagnostics/kotlin-version-too-new/diagnostics.expected:
 *     "The Kotlin version installed (…) is too recent for this version of
 *     CodeQL. Install a version lower than 2.4.30."
 *   - No entry in github/codeql-cli-binaries CHANGELOG.md raises Kotlin support
 *     to 2.5; the most recent Kotlin note is the 1.6/1.7 deprecation (v2.23.9).
 *
 * Usage:
 *   bun scripts/ci/check-codeql-kotlin-support.ts [workflow] [catalog]
 *     workflow  default .github/workflows/codeql.yml
 *     catalog   default apps/android/gradle/libs.versions.toml
 *
 *   bun scripts/ci/check-codeql-kotlin-support.ts --apply [workflow] [catalog]
 *     as above, and when the verdict is GAP rewrite `kotlin` in the catalog to
 *     the recorded substitute (the staged job's CI checkout only), and fail if
 *     the rewrite did not land. A no-op when Kotlin is supported.
 *
 * Writes `analysis-kotlin=<substitute>` (empty when the shipped Kotlin is
 * analysed as is) to $GITHUB_OUTPUT and a loud note to $GITHUB_STEP_SUMMARY when
 * the gap is recorded.
 *
 * Exit codes:
 *   0  consistent: SUPPORTED (analysis-kotlin empty) or a correctly recorded GAP (analysis-kotlin=<substitute>)
 *   1  a violation: unrecorded/stale gap, a stale record, or a CodeQL pin move that
 *      must be re-verified (the tripwire)
 *   2  NO verdict: an input is unreadable or malformed. Never a pass.
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const DEFAULT_WORKFLOW = '.github/workflows/codeql.yml'
const DEFAULT_CATALOG = 'apps/android/gradle/libs.versions.toml'
const STAGED_JOB = 'analyze-java-kotlin'
const GAP_ENV = 'CODEQL_KOTLIN_GAP'

/**
 * The codeql-action pin this ceiling was verified against, and the CodeQL CLI
 * release it bundles. A pin move off ACTION_VERSION fails closed (the tripwire).
 * Sources are in the file header. When a new CodeQL is verified, update these
 * together with the CODEQL_KOTLIN_GAP marker in codeql.yml — one PR.
 */
const ACTION_VERSION = 'v4.39.7'
const CODEQL_CLI = '2.27.7'
/** Exclusive upper bound: the extractor supports Kotlin strictly BELOW this. */
const KOTLIN_CEILING = '2.4.30'

const VERSION_RE = /^\d+\.\d+\.\d+$/

function parseVersion(v: string): [number, number, number] | undefined {
  if (!VERSION_RE.test(v)) return undefined
  const [a, b, c] = v.split('.').map(Number)
  return [a, b, c]
}

/** -1 if a<b, 0 if equal, 1 if a>b (numeric per component, not string order). */
function compare(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (pa === undefined || pb === undefined) throw new Error(`not exact x.y.z: ${a} / ${b}`)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
  }
  return 0
}

function fail(code: 1 | 2, message: string): never {
  console.error(`::error::${message}`)
  process.exit(code)
}

/** The version comment on every codeql-action init/analyze pin; they must agree. */
function codeqlActionVersion(workflowText: string): string {
  const pins = [...workflowText.matchAll(/github\/codeql-action\/(?:init|analyze)@[0-9a-f]{40}[ \t]*#[ \t]*(\S+)/g)]
  if (pins.length === 0) fail(2, 'no SHA-pinned github/codeql-action init/analyze step with a version comment found in the workflow')
  const versions = new Set(pins.map((m) => m[1]))
  if (versions.size !== 1) fail(2, `codeql-action pins disagree on version: ${[...versions].join(', ')}`)
  return [...versions][0]
}

interface Gap {
  kotlin: string
  ceiling: string
  codeql: string
  action: string
  /** The Kotlin the traced build uses instead of the shipped one. */
  analysis: string
  issue: string
}

/** The named gap recorded in the staged job's env, or undefined when absent. */
function recordedGap(workflow: { jobs?: Record<string, { env?: Record<string, unknown> }> }): Gap | undefined {
  const raw = workflow.jobs?.[STAGED_JOB]?.env?.[GAP_ENV]
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') fail(2, `${GAP_ENV} must be a string of key=value pairs separated by ';'`)
  const fields: Record<string, string> = {}
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) fail(2, `${GAP_ENV} has a malformed entry (expected key=value): ${part}`)
    fields[part.slice(0, eq).trim()] = part.slice(eq + 1).trim()
  }
  for (const key of ['kotlin', 'ceiling', 'codeql', 'action', 'analysis', 'issue']) {
    if (fields[key] === undefined || fields[key] === '') fail(2, `${GAP_ENV} is missing '${key}'`)
  }
  return { kotlin: fields.kotlin, ceiling: fields.ceiling, codeql: fields.codeql, action: fields.action, analysis: fields.analysis, issue: fields.issue }
}

/** `analysisKotlin` is empty when the shipped Kotlin is analysed as it is. */
function setOutput(analysisKotlin: string): void {
  const out = process.env.GITHUB_OUTPUT
  if (out !== undefined) {
    // Append, never truncate: other steps in the job write here too.
    appendFileSync(out, `analysis-kotlin=${analysisKotlin}\n`)
  }
}

/** Rewrites the catalog's `kotlin` version in place; fails unless exactly one line changed. */
function applySubstitute(catalogPath: string, catalogText: string, from: string, to: string): void {
  const line = new RegExp(`^kotlin\\s*=\\s*"${from.replaceAll('.', '\\.')}"`, 'gm')
  const hits = catalogText.match(line)?.length ?? 0
  if (hits !== 1) fail(1, `${catalogPath}: expected exactly one 'kotlin = "${from}"' line to substitute, found ${hits}`)
  const rewritten = catalogText.replace(line, `kotlin = "${to}"`)
  writeFileSync(catalogPath, rewritten)
  if (readFileSync(catalogPath, 'utf8').match(new RegExp(`^kotlin\\s*=\\s*"${to.replaceAll('.', '\\.')}"`, 'm')) === null) {
    fail(1, `${catalogPath}: the Kotlin substitution to ${to} did not land`)
  }
}

function summary(markdown: string): void {
  const path = process.env.GITHUB_STEP_SUMMARY
  if (path !== undefined) appendFileSync(path, `${markdown}\n`)
}

function main(): void {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const positional = args.filter((a) => a !== '--apply')
  const workflowPath = positional[0] ?? DEFAULT_WORKFLOW
  const catalogPath = positional[1] ?? DEFAULT_CATALOG

  let workflowText: string
  let catalogText: string
  try {
    workflowText = readFileSync(workflowPath, 'utf8')
    catalogText = readFileSync(catalogPath, 'utf8')
  } catch (err) {
    fail(2, `cannot read inputs: ${(err as Error).message}`)
  }

  const kotlinMatch = catalogText.match(/^kotlin\s*=\s*"([^"]+)"/m)
  if (kotlinMatch === null) fail(2, `${catalogPath}: no 'kotlin = "…"' version found`)
  const kotlin = kotlinMatch[1]
  if (parseVersion(kotlin) === undefined) fail(2, `${catalogPath}: Kotlin version '${kotlin}' is not an exact x.y.z — cannot judge support`)

  const action = codeqlActionVersion(workflowText)
  const workflow = Bun.YAML.parse(workflowText) as { jobs?: Record<string, { env?: Record<string, unknown> }> }
  const gap = recordedGap(workflow)

  // The tripwire: a CodeQL pin move off the verified version cannot be certified
  // offline. Fail closed so a supporting CodeQL is never adopted under a stale record.
  if (action !== ACTION_VERSION) {
    fail(1,
      `codeql-action is pinned at ${action}, but the Kotlin support ceiling (<${KOTLIN_CEILING}) was verified against ${ACTION_VERSION} (CodeQL ${CODEQL_CLI}). ` +
      `A newer CodeQL may support Kotlin ${kotlin}. Re-verify against its changelog/release notes: if it supports Kotlin ${kotlin}, remove the ${GAP_ENV} record and analyse the shipped Kotlin; ` +
      `otherwise update the documented ceiling in scripts/ci/check-codeql-kotlin-support.ts and the ${GAP_ENV} marker together (#3911).`)
  }

  const supported = compare(kotlin, KOTLIN_CEILING) < 0

  if (supported) {
    if (gap !== undefined) {
      fail(1,
        `CodeQL ${CODEQL_CLI} supports Kotlin ${kotlin} (< ${KOTLIN_CEILING}), but a ${GAP_ENV} record is still present (kotlin=${gap.kotlin}). ` +
        `The record is stale — remove it from codeql.yml so the traced java-kotlin analysis runs on the shipped Kotlin (and consider promotion to required).`)
    }
    setOutput('')
    console.log(`Kotlin ${kotlin} is supported by CodeQL ${CODEQL_CLI} (ceiling < ${KOTLIN_CEILING}): the staged java-kotlin analysis runs on it as shipped.`)
    return
  }

  // Unsupported: the gap must be explicitly recorded, naming exactly these versions.
  if (gap === undefined) {
    fail(1,
      `Kotlin ${kotlin} exceeds CodeQL ${CODEQL_CLI}'s Kotlin support ceiling (< ${KOTLIN_CEILING}), but no ${GAP_ENV} gap is recorded in codeql.yml's ${STAGED_JOB} job. ` +
      `The traced analysis would fail on main. Record the gap explicitly (#3911) or restore a supported Kotlin — never downgrade Kotlin silently for CodeQL's sake.`)
  }
  const stale: string[] = []
  if (gap.kotlin !== kotlin) stale.push(`recorded kotlin=${gap.kotlin} but the tree ships ${kotlin}`)
  if (gap.ceiling !== KOTLIN_CEILING) stale.push(`recorded ceiling=${gap.ceiling} but the verified ceiling is ${KOTLIN_CEILING}`)
  if (gap.codeql !== CODEQL_CLI) stale.push(`recorded codeql=${gap.codeql} but the verified CodeQL is ${CODEQL_CLI}`)
  if (gap.action !== action) stale.push(`recorded action=${gap.action} but the workflow pins ${action}`)
  if (parseVersion(gap.analysis) === undefined) {
    stale.push(`recorded analysis=${gap.analysis} is not an exact x.y.z`)
  } else if (compare(gap.analysis, KOTLIN_CEILING) >= 0) {
    stale.push(`recorded analysis=${gap.analysis} is not below the ceiling ${KOTLIN_CEILING}, so CodeQL could not read it either`)
  }
  if (stale.length > 0) {
    fail(1,
      `the recorded ${GAP_ENV} gap is stale: ${stale.join('; ')}. ` +
      `A toolchain bump must re-decide the gap explicitly (#3911): update the marker to the shipped versions, or restore a supported Kotlin.`)
  }

  setOutput(gap.analysis)
  if (apply) applySubstitute(catalogPath, catalogText, kotlin, gap.analysis)
  const note =
    `CodeQL java-kotlin analyses the app's sources under Kotlin ${gap.analysis}, not the shipped ${kotlin}: CodeQL ${CODEQL_CLI} (codeql-action ${action}) extracts Kotlin only below ${KOTLIN_CEILING}. ` +
    `The shipped build is unchanged; only this job's checkout is rewritten. A source that needs the newer compiler fails this build red. Recorded gap: #${gap.issue}. ` +
    `This record fails again the moment a supporting CodeQL is adopted (the codeql-action pin moves) — re-verify and analyse the shipped Kotlin then.`
  console.log(`::warning title=CodeQL java-kotlin analyses Kotlin ${gap.analysis} (shipped ${kotlin} > CodeQL ceiling)::${note}`)
  summary(`### ⚠️ CodeQL java-kotlin analysis uses a substitute Kotlin\n\n${note}\n\nSources: CodeQL docs "Supported languages and frameworks" (Kotlin 1.8.0–2.4.2x); github/codeql-cli-binaries v${CODEQL_CLI} (latest); extractor diagnostic kotlin-version-too-new ("lower than ${KOTLIN_CEILING}").`)
}

try {
  main()
} catch (err) {
  console.error('check-codeql-kotlin-support failed to run:', err)
  process.exit(2)
}
