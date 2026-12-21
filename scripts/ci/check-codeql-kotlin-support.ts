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
 * job (to decide skip-vs-analyse) and in ci.yml's `docs-guard` (so a Kotlin bump
 * or a CodeQL-workflow change exercises the check before merge).
 *
 * The contract — exactly one of these must hold, and the guard enforces it:
 *   SUPPORTED   shipped Kotlin < the CodeQL ceiling  → the traced analysis runs,
 *               and NO skip may be recorded (a stale skip is a coverage hole).
 *   GAP         shipped Kotlin >= the ceiling        → the analysis cannot run,
 *               and the gap MUST be explicitly recorded as the named
 *               `CODEQL_KOTLIN_GAP` skip in codeql.yml, naming exactly this
 *               Kotlin version, ceiling and CodeQL version. An unrecorded or
 *               stale gap fails: the next toolchain bump cannot break main
 *               analysis invisibly.
 *
 * The tripwire — "fails again the moment a supporting CodeQL exists": the guard
 * cannot know a NEW CodeQL's Kotlin ceiling offline, so ANY move of the
 * codeql-action pin off the version this ceiling was verified against fails
 * closed and demands re-verification. A supporting CodeQL therefore can never
 * be adopted while the skip silently stays: bumping the action turns this red
 * until a human re-checks the changelog and either restores the analysis (if
 * Kotlin is now supported) or re-records the gap. Updating the documented
 * ceiling to one that supports the shipped Kotlin while a skip is still present
 * also fails ("remove the skip").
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
 * Writes `skip=true|false` to $GITHUB_OUTPUT (the staged job gates its build on
 * it) and a loud note to $GITHUB_STEP_SUMMARY when the gap is recorded.
 *
 * Exit codes:
 *   0  consistent: SUPPORTED (skip=false) or a correctly recorded GAP (skip=true)
 *   1  a violation: unrecorded/stale gap, stale skip, or a CodeQL pin move that
 *      must be re-verified (the tripwire)
 *   2  NO verdict: an input is unreadable or malformed. Never a pass.
 */

import { appendFileSync, readFileSync } from 'node:fs'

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
  issue: string
}

/** The named skip recorded in the staged job's env, or undefined when absent. */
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
  for (const key of ['kotlin', 'ceiling', 'codeql', 'action', 'issue']) {
    if (fields[key] === undefined || fields[key] === '') fail(2, `${GAP_ENV} is missing '${key}'`)
  }
  return { kotlin: fields.kotlin, ceiling: fields.ceiling, codeql: fields.codeql, action: fields.action, issue: fields.issue }
}

function setOutput(skip: boolean): void {
  const out = process.env.GITHUB_OUTPUT
  if (out !== undefined) {
    // Append, never truncate: other steps in the job write here too.
    appendFileSync(out, `skip=${skip}\n`)
  }
}

function summary(markdown: string): void {
  const path = process.env.GITHUB_STEP_SUMMARY
  if (path !== undefined) appendFileSync(path, `${markdown}\n`)
}

function main(): void {
  const workflowPath = process.argv[2] ?? DEFAULT_WORKFLOW
  const catalogPath = process.argv[3] ?? DEFAULT_CATALOG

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
  // offline. Fail closed so a supporting CodeQL is never adopted under a stale skip.
  if (action !== ACTION_VERSION) {
    fail(1,
      `codeql-action is pinned at ${action}, but the Kotlin support ceiling (<${KOTLIN_CEILING}) was verified against ${ACTION_VERSION} (CodeQL ${CODEQL_CLI}). ` +
      `A newer CodeQL may support Kotlin ${kotlin}. Re-verify against its changelog/release notes: if it supports Kotlin ${kotlin}, remove the ${GAP_ENV} skip and restore the traced analysis; ` +
      `otherwise update the documented ceiling in scripts/ci/check-codeql-kotlin-support.ts and the ${GAP_ENV} marker together (#3911).`)
  }

  const supported = compare(kotlin, KOTLIN_CEILING) < 0

  if (supported) {
    if (gap !== undefined) {
      fail(1,
        `CodeQL ${CODEQL_CLI} supports Kotlin ${kotlin} (< ${KOTLIN_CEILING}), but a ${GAP_ENV} skip is still recorded (kotlin=${gap.kotlin}). ` +
        `The skip is stale — remove it from codeql.yml and restore the traced java-kotlin analysis (and consider promotion to required).`)
    }
    setOutput(false)
    console.log(`Kotlin ${kotlin} is supported by CodeQL ${CODEQL_CLI} (ceiling < ${KOTLIN_CEILING}): the staged java-kotlin analysis runs.`)
    return
  }

  // Unsupported: the gap must be explicitly recorded, naming exactly these versions.
  if (gap === undefined) {
    fail(1,
      `Kotlin ${kotlin} exceeds CodeQL ${CODEQL_CLI}'s Kotlin support ceiling (< ${KOTLIN_CEILING}), but no ${GAP_ENV} skip is recorded in codeql.yml's ${STAGED_JOB} job. ` +
      `The traced analysis would fail on main. Record the gap explicitly (#3911) or restore a supported Kotlin — never downgrade Kotlin silently for CodeQL's sake.`)
  }
  const stale: string[] = []
  if (gap.kotlin !== kotlin) stale.push(`recorded kotlin=${gap.kotlin} but the tree ships ${kotlin}`)
  if (gap.ceiling !== KOTLIN_CEILING) stale.push(`recorded ceiling=${gap.ceiling} but the verified ceiling is ${KOTLIN_CEILING}`)
  if (gap.codeql !== CODEQL_CLI) stale.push(`recorded codeql=${gap.codeql} but the verified CodeQL is ${CODEQL_CLI}`)
  if (gap.action !== action) stale.push(`recorded action=${gap.action} but the workflow pins ${action}`)
  if (stale.length > 0) {
    fail(1,
      `the recorded ${GAP_ENV} gap is stale: ${stale.join('; ')}. ` +
      `A toolchain bump must re-decide the gap explicitly (#3911): update the marker to the shipped versions, or restore a supported Kotlin.`)
  }

  setOutput(true)
  const note =
    `SKIPPED CodeQL java-kotlin analysis: the app ships Kotlin ${kotlin}, but CodeQL ${CODEQL_CLI} (codeql-action ${action}) extracts Kotlin only below ${KOTLIN_CEILING}. ` +
    `No released CodeQL supports Kotlin ${kotlin} yet, so the Android app is NOT analysed. Recorded gap: #${gap.issue}. ` +
    `This skip fails again the moment a supporting CodeQL is adopted (the codeql-action pin moves) — re-verify and restore analysis then.`
  console.log(`::warning title=CodeQL java-kotlin skipped (Kotlin ${kotlin} > CodeQL ceiling)::${note}`)
  summary(`### ⚠️ CodeQL java-kotlin analysis SKIPPED\n\n${note}\n\nSources: CodeQL docs "Supported languages and frameworks" (Kotlin 1.8.0–2.4.2x); github/codeql-cli-binaries v${CODEQL_CLI} (latest); extractor diagnostic kotlin-version-too-new ("lower than ${KOTLIN_CEILING}").`)
}

try {
  main()
} catch (err) {
  console.error('check-codeql-kotlin-support failed to run:', err)
  process.exit(2)
}
