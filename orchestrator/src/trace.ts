import type { VerifyReport } from './verify.js'
import type { SecondOpinionResult } from './review.js'
import { SECRET_REASON_PREFIX } from './write-gate.js'

export type ReviewVerdict = SecondOpinionResult['verdict']

export interface GateTraceInput {
  /** `undefined` when `verifyMechanical` never ran at all for this item —
   *  distinct from a report that ran and failed. */
  report?: VerifyReport
  /** `undefined` when no review was ever requested (mechanical verification
   *  did not pass, or nothing was dispatched). */
  reviewVerdict?: ReviewVerdict
  /** The reviewer's own text — surfaced only for UNREADABLE, so the trace
   *  says WHY a review could not be trusted, not just that it wasn't PASS. */
  reviewText?: string
}

/**
 * `verifyMechanical` (verify.ts) folds scope and test failures into one
 * `reasons` array with no separate boolean for "scope specifically failed" —
 * these are the exact, stable prefixes it uses for the write-gate
 * refusals: a secret (write-gate.ts owns the prefix) and a file outside the
 * lane. (A trust anchor is not one since #3189: it is shown, never refused.) Matched by text
 * rather than adding a new field to `VerifyReport`, so this stays a read-only
 * view over the existing report shape; pinned by a direct unit test in
 * trace.test.ts so a wording change in verify.ts is caught here too.
 */
const SCOPE_REASON_PREFIXES = [SECRET_REASON_PREFIX, 'touched files outside lane'] as const

function scopeSummary(report: VerifyReport): string {
  const scopeReasons = report.reasons.filter((r) => SCOPE_REASON_PREFIXES.some((p) => r.startsWith(p)))
  if (scopeReasons.length > 0) return `fail(${scopeReasons.join('; ')})`
  // No changed files AND a non-empty reasons array only happens on the two
  // earliest possible failures in verifyMechanical — `git rev-parse HEAD` or
  // `git diff --name-only` itself failing — before scope was ever checked.
  if (report.changedFiles.length === 0 && report.reasons.length > 0) return `unknown(${report.reasons[0] ?? ''})`
  return 'pass'
}

function impactSummary(report: VerifyReport): string {
  return report.impact === 'high' ? `high(${report.impactReasons[0] ?? 'unspecified'})` : 'low'
}

function testsSummary(report: VerifyReport): string {
  if (report.testsRun === undefined || report.testsRun.length === 0) return 'none'
  const targets = report.testsRun.join(',')
  if (report.testsPassed === true) return `${targets}:pass`
  // A runner that never produced a verdict is not a failing test suite (#2738).
  if (report.testsPassed === false) return `${targets}:${report.testsRunnerCrashed === true ? 'crash' : 'fail'}`
  return `${targets}:unproven`
}

const REVIEW_TEXT_SNIPPET_CHARS = 80

function reviewSummary(verdict: ReviewVerdict | undefined, text: string | undefined): string {
  if (verdict === undefined) return 'not-run'
  if (verdict !== 'UNREADABLE') return verdict
  const reason = (text ?? 'no reason given').trim().slice(0, REVIEW_TEXT_SNIPPET_CHARS)
  return `UNREADABLE(${reason})`
}

/**
 * A compact, one-line, machine-parseable summary of every gate a dispatched
 * item passed through — scope, impact, tests, review, and the exact SHA
 * `verifyMechanical` examined — meant to live in the ledger's terminal
 * `note` (tick.ts). This is G2's fix: before this, the ledger could not tell
 * "the gate refused" from "the gate never ran" for a given item, which is the
 * exact ambiguity that produced most of this project's bugs (issue #660/PR
 * #662: a bare pass-through `SUCCESS` with the worker's own note was
 * indistinguishable from a fully verified merge). There is no `merge=` field
 * any more: whether a PR merged is a fact about GitHub, derived live by
 * `llamenos-fleet status <issue>`, never a claim this trace could cache.
 *
 * Every stage renders EXPLICITLY — `not-run` / `none` / `unknown`, never an
 * absent key — so a stage that never happened can never be misread as one
 * that happened and passed.
 */
export function buildGateTrace(input: GateTraceInput): string {
  const report = input.report
  const parts = [
    `scope=${report ? scopeSummary(report) : 'not-run'}`,
    `impact=${report ? impactSummary(report) : 'not-run'}`,
    `tests=${report ? testsSummary(report) : 'not-run'}`,
    `review=${reviewSummary(input.reviewVerdict, input.reviewText)}`,
    `sha=${report?.verifiedCommit ?? 'none'}`,
  ]
  return parts.join(' ')
}

/**
 * The lanes that should review this PR, as one line for the job summary
 * (#3056). Kept OUT of `buildGateTrace`: that line is machine-parsed
 * (`status.ts` reads `sha=` as its last field) and routing is not a gate
 * stage. Empty when the report names no other lane, so a single-lane PR's
 * summary is unchanged.
 */
/** Most snapshot changes one summary lists; the rest are in `bun run trust:diff`. */
const MAX_SNAPSHOT_LINES = 40

/**
 * What the trust snapshot did, stated plainly (#3069): silent when it did not
 * move (no gate, no noise); otherwise what moved and what happens next. Shown,
 * never a failure — the sign-off is asked for where a client artifact ships,
 * and from M3 only (until then the release records it, #3189).
 */
export function trustSnapshotLines(report: Pick<VerifyReport, 'trustSnapshot'>): string[] {
  const t = report.trustSnapshot
  if (t === undefined) return []
  if (t.error !== undefined) {
    return [`- trust snapshot: ${t.error}. The repo test \`trust-snapshot.test.ts\` fails until the extractor or the source is fixed (#3069)`]
  }
  if (!t.changed) return []
  const shown = t.changes.slice(0, MAX_SNAPSHOT_LINES).map((c) => `    ${c}`)
  const more = t.changes.length > MAX_SNAPSHOT_LINES ? [`    … and ${t.changes.length - MAX_SNAPSHOT_LINES} more (bun run trust:diff <base>)`] : []
  return [
    `- trust snapshot CHANGED ${t.baseDigest?.slice(0, 12)} → ${t.headDigest?.slice(0, 12)} (${t.changes.length} change${t.changes.length === 1 ? '' : 's'}) — shown here, not gated:` +
      ` the release records it, and from M3 no client artifact is produced from it until a human records a sign-off naming digest ${t.headDigest} (bun run trust:release-check)` +
      (t.committedStale === true ? '. packages/protocol/trust.snapshot.json is NOT updated to match — run bun run trust:snapshot' : ''),
    ...shown,
    ...more,
  ]
}

export function reviewLanesLines(report: Pick<VerifyReport, 'reviewLanes'>): string[] {
  const lanes = report.reviewLanes ?? []
  if (lanes.length === 0) return []
  return [`- review lanes: ${lanes.map((l) => `${l.lane} (${l.files.join(', ')})`).join('; ')} — routing, not a gate (#3056)`]
}

/**
 * A green gate over a CI or manifest diff that was not refused as supply chain
 * says why (#3308): the refusal is lifted only for automation, and a waiver that
 * leaves no trace in the check's own output is a defence nobody can see.
 */
export function supplyChainWaiverLines(report: Pick<VerifyReport, 'supplyChainWaivedFor'>): string[] {
  const w = report.supplyChainWaivedFor
  return w === undefined ? [] : [`- supply-chain refusal lifted: ${w.kind} — ${w.reason}`]
}

/**
 * The fragment route says so when it lifts the supply-chain refusal (#3537),
 * for the same reason the automation waiver does: a lifted refusal that leaves
 * no trace in the check's output is a defence nobody can see.
 */
export function fragmentRouteLines(report: Pick<VerifyReport, 'fragmentRoute'>): string[] {
  const r = report.fragmentRoute
  if (r === undefined) return []
  const files = [...r.fragments, ...r.definitions].join(', ')
  return [
    `- supply-chain refusal lifted: fragment route (#3537) — a lane-less PR whose only grant-excluded files are ` +
    `fragments and their byte-identical rendered definitions (${files}); the sign-off is the CODEOWNERS approval on .claude/agents/`,
  ]
}

const ticked = (paths: readonly string[]): string => paths.map((p) => `\`${p}\``).join(', ')

/**
 * The change in authority a fragment edit makes, one line per lane (#3537): what
 * it adds to and removes from the lane's owned and not-owned paths, merge base
 * to head. Shown whenever the diff touches a fragment — also when it changes no
 * scope, which a reviewer of a prose-only edit should be able to see as well.
 */
export function laneScopeDeltaLines(report: Pick<VerifyReport, 'laneScopeDelta'>): string[] {
  const delta = report.laneScopeDelta
  if (delta === undefined) return []
  if (delta.length === 0) return ['- lane scope change: none — no lane\'s owned or not-owned paths change']
  const lines = ['- lane scope change (owned-path delta per lane, merge base → head):']
  for (const d of delta) {
    const parts: string[] = []
    if (d.owned.added.length > 0) parts.push(`owned + ${ticked(d.owned.added)}`)
    if (d.owned.removed.length > 0) parts.push(`owned − ${ticked(d.owned.removed)}`)
    if (d.notOwned.added.length > 0) parts.push(`not owned + ${ticked(d.notOwned.added)}`)
    if (d.notOwned.removed.length > 0) parts.push(`not owned − ${ticked(d.notOwned.removed)}`)
    lines.push(`  - ${d.lane}: ${parts.join('; ')}`)
  }
  return lines
}
