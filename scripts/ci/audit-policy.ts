/**
 * audit-policy.ts — what a dependency advisory is allowed to do to a merge (#3796, #3921).
 *
 * Pure and offline: audit output, the allowlist, the tracking issues and the clock all come
 * in as arguments, so every rule is testable with stubbed output (audit-policy.test.ts).
 *
 * SCOPE. `bun audit --prod` reports only packages reachable from a production dependency:
 * the server's runtime AND the client runtime libraries bundled into the web and desktop
 * apps (they are `dependencies`, never `devDependencies`). That set is `production`.
 * (audit-ecosystems.ts says what `production` is for the other ecosystems.)
 * Whatever the full `bun audit` reports beyond it is `tooling`: it runs on developer
 * machines and in CI, and ships nowhere. Scope is only ever read from the audit; no
 * package list is kept here that could drift, and no finding is promoted or demoted by
 * name.
 *
 * VERDICT (high = `high`; critical = `critical`; lower severities never block):
 *
 *   production high | critical          blocks every merge                 production-high | -critical
 *   tooling    critical                 blocks every merge                 tooling-critical
 *   tooling    high, deps changed       blocks that PR                     tooling-high-dependency-change
 *   tooling    high, deps unchanged     passes; tracked, 7-day deadline    tooling-high-tracked | -untracked
 *   tooling    high, past its deadline  blocks every merge                 tooling-high-overdue
 *   tooling    high, tracking unreadable blocks (fail closed)              tracking-unreadable
 *
 * The dated allowlist (.github/ci/audit-allowlist.txt) applies to both scopes, by GHSA id. An
 * entry mutes only up to its `[expires YYYY-MM-DD]` date; a lapsed, undated, unjustified or
 * over-long entry mutes nothing and fails the run (parseAllowlist). parseDated holds every
 * other dated exception to the same rule: deny.toml and audit.toml ignores, and the Kotlin
 * SAST version overrides.
 * Nothing unreadable ever passes: see AuditUnreadableError.
 */

export const DEADLINE_DAYS = 7
/** The furthest out a date may be set. */
export const ALLOWLIST_MAX_DAYS = 30
export const IGNORE_MAX_DAYS = 90
export const TRACKING_LABEL = 'audit-deadline'
const DAY_MS = 86_400_000

export type Severity = 'low' | 'moderate' | 'high' | 'critical'
export type Scope = 'production' | 'tooling'

const SEVERITIES: ReadonlySet<string> = new Set(['low', 'moderate', 'high', 'critical'])
const GHSA_RE = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i
const ADVISORY_ID_RE = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|(RUSTSEC|PYSEC|CVE)-\d{4}-\d+/i

/** The first advisory id in `text`, in canonical case, or `undefined`. */
export function canonicalAdvisoryId(text: string): string | undefined {
  const id = ADVISORY_ID_RE.exec(text)?.[0]
  if (!id) return undefined
  return /^ghsa-/i.test(id) ? `GHSA-${id.slice(5).toLowerCase()}` : id.toUpperCase()
}

export interface Advisory {
  /** Repo-relative directory the audit ran in (`.` is the root). */
  readonly tree: string
  readonly pkg: string
  /** Canonical advisory id: GHSA for Bun and RubyGems findings, RUSTSEC for crates (see canonicalAdvisoryId). */
  readonly ghsa: string
  readonly severity: Severity
  readonly title: string
  readonly url: string
  readonly range: string
}

export interface Finding extends Advisory {
  readonly scope: Scope
}

/** A tracking issue as the gate needs it. `createdAt` anchors the deadline; `state` is informational. */
export interface TrackingRecord {
  readonly ghsa: string
  readonly createdAt: string
  readonly state: 'open' | 'closed'
  readonly number: number
}

/**
 * The evidence could not be read: empty output, an error message, a shape this code does not
 * understand. A gate that cannot read its evidence has no verdict to give, so every caller
 * turns this into a failure. It is never swallowed and never mapped to "no advisories".
 */
export class AuditUnreadableError extends Error {
  constructor(what: string, detail: string) {
    super(`${what} unreadable — ${detail}`)
    this.name = 'AuditUnreadableError'
  }
}

/** Parse `bun audit --json` output for one tree. `{}` is a real "no advisories" answer; nothing else empty is. */
export function parseAuditJson(text: string, tree: string): Advisory[] {
  const what = `bun audit output for ${tree}`
  if (text.trim() === '') throw new AuditUnreadableError(what, 'empty output (bun audit failed before printing a result)')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AuditUnreadableError(what, `not JSON: ${text.trim().slice(0, 160)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AuditUnreadableError(what, 'expected an object keyed by package name')
  }
  const out: Advisory[] = []
  for (const [pkg, list] of Object.entries(parsed)) {
    if (!Array.isArray(list)) throw new AuditUnreadableError(what, `${pkg}: advisories are not a list`)
    for (const raw of list as unknown[]) {
      const a = raw as Record<string, unknown> | null
      const url = typeof a?.url === 'string' ? a.url : ''
      const severity = typeof a?.severity === 'string' ? a.severity : ''
      const id = GHSA_RE.exec(url)?.[0]
      if (!id) throw new AuditUnreadableError(what, `${pkg}: advisory has no GHSA id in its url (${JSON.stringify(url)})`)
      if (!SEVERITIES.has(severity)) throw new AuditUnreadableError(what, `${pkg}: unknown severity ${JSON.stringify(severity)}`)
      out.push({
        tree,
        pkg,
        ghsa: `GHSA-${id.slice(5).toLowerCase()}`,
        severity: severity as Severity,
        title: typeof a?.title === 'string' ? a.title : '',
        url,
        range: typeof a?.vulnerable_versions === 'string' ? a.vulnerable_versions : '',
      })
    }
  }
  return out
}

export interface Allowlist {
  /** Advisory ids that mute a finding today. */
  readonly ids: ReadonlySet<string>
  /** Entries that mute nothing: lapsed, undated or unjustified. Any one fails the run. */
  readonly problems: readonly string[]
}

const ENTRY_RE = /^((?:GHSA|RUSTSEC|PYSEC|CVE)-[A-Za-z0-9-]+)(.*)$/
const DATED_REASON_RE = /^\s+#(.*)\[expires (\d{4}-\d{2}-\d{2})\]\s*$/

const isRealDay = (day: string): boolean => {
  const t = Date.parse(`${day}T00:00:00Z`)
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day
}

/** An exception and the comment that must date it: `# <reason> [expires YYYY-MM-DD]`, led by whitespace. */
export type DatedEntry = readonly [id: string, comment: string]

/** Judge each entry: valid through its day (UTC), with a reason, at most `maxDays` out. */
export function parseDated(entries: readonly DatedEntry[], now: Date, maxDays: number): Allowlist {
  const today = now.toISOString().slice(0, 10)
  const ids = new Set<string>()
  const problems: string[] = []
  for (const [id, comment] of entries) {
    const [, reason, day] = DATED_REASON_RE.exec(comment) ?? []
    if (!day || !reason?.trim()) problems.push(`${id}: the entry must read \`${id}  # <reason> [expires YYYY-MM-DD]\``)
    else if (!isRealDay(day)) problems.push(`${id}: \`${day}\` is not a real date`)
    else if (day < today) problems.push(`${id}: expired on ${day} — upgrade and delete the entry, or re-verify and renew it with a new reason`)
    else if ((Date.parse(day) - Date.parse(today)) / DAY_MS > maxDays) problems.push(`${id}: \`${day}\` is more than ${maxDays} days out`)
    else ids.add(id)
  }
  return { ids, problems }
}

/** One entry per line, `<id>  # <reason> [expires YYYY-MM-DD]`. */
export function parseAllowlist(text: string, now: Date, maxDays: number = ALLOWLIST_MAX_DAYS): Allowlist {
  const entries = text.split('\n').flatMap((line): DatedEntry[] => {
    const [, id, rest = ''] = ENTRY_RE.exec(line) ?? []
    return id ? [[id, rest]] : []
  })
  return parseDated(entries, now, maxDays)
}

/**
 * The `[advisories].ignore` entries of a deny.toml or audit.toml. cargo-deny carries the comment
 * as `reason`; cargo-audit has a plain list of ids, so there it is the comment on the id's own
 * line, and an id without one is undated. Unparseable TOML throws.
 */
export function ignoreEntries(toml: string): DatedEntry[] {
  const parsed = Bun.TOML.parse(toml) as { advisories?: { ignore?: unknown } }
  const ignore = parsed.advisories?.ignore ?? []
  if (!Array.isArray(ignore)) throw new AuditUnreadableError('advisory ignores', '`[advisories].ignore` is not a list')
  const lines = toml.split('\n')
  return (ignore as unknown[]).flatMap((e): DatedEntry[] => {
    if (typeof e === 'string') {
      const own = new RegExp(`^\\s*(["'])${e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\s*,?\\s*#(.*)$`)
      const comments = lines.flatMap((l) => own.exec(l)?.[2] ?? [])
      return comments.length > 0 ? comments.map((c): DatedEntry => [e, `  #${c}`]) : [[e, '']]
    }
    const { id, crate, reason } = (e ?? {}) as { id?: string; crate?: string; reason?: string }
    return [[id ?? crate ?? JSON.stringify(e), reason ? `  # ${reason}` : '']]
  })
}

/** A uv override file: one `name==version  # <reason> [expires YYYY-MM-DD]` per forced version. */
export function overrideEntries(text: string): DatedEntry[] {
  return text.split('\n').flatMap((line): DatedEntry[] => {
    const [, requirement, rest = ''] = /^\s*([^\s#]+)(.*)$/.exec(line) ?? []
    return requirement ? [[requirement, rest]] : []
  })
}

const key = (a: Pick<Advisory, 'pkg' | 'ghsa'>): string => `${a.pkg}\0${a.ghsa}`

/**
 * Attach a scope to every advisory. `prod` is the `bun audit --prod` result over the same trees,
 * and it WINS: a package+advisory the production audit reports is `production` in every tree, so
 * a tooling copy can never launder a shipped library, and a production finding the full audit
 * somehow omitted is added rather than dropped. Scope is never inferred any other way.
 */
export function classify(all: readonly Advisory[], prod: readonly Advisory[]): Finding[] {
  const prodKeys = new Set(prod.map(key))
  const seen = new Set<string>()
  const out: Finding[] = []
  for (const a of all) {
    seen.add(`${a.tree}\0${key(a)}`)
    out.push({ ...a, scope: prodKeys.has(key(a)) ? 'production' : 'tooling' })
  }
  for (const a of prod) {
    if (!seen.has(`${a.tree}\0${key(a)}`)) out.push({ ...a, scope: 'production' })
  }
  return out
}

/** Read the tracking issues `gh api ... --jq '.[]'` printed: one JSON issue object per line. */
export function parseTracking(text: string): TrackingRecord[] {
  const what = 'audit tracking issues'
  const out: TrackingRecord[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let issue: Record<string, unknown>
    try {
      issue = JSON.parse(line) as Record<string, unknown>
    } catch {
      throw new AuditUnreadableError(what, `not JSON: ${line.slice(0, 160)}`)
    }
    // The issues API also lists pull requests; a PR carrying the label is not a tracking issue.
    if (issue.pull_request) continue
    const title = typeof issue.title === 'string' ? issue.title : ''
    const ghsa = canonicalAdvisoryId(title)
    if (!ghsa) throw new AuditUnreadableError(what, `#${String(issue.number)} carries the ${TRACKING_LABEL} label but its title names no advisory`)
    const createdAt = typeof issue.created_at === 'string' ? issue.created_at : ''
    if (Number.isNaN(Date.parse(createdAt))) throw new AuditUnreadableError(what, `#${String(issue.number)} has no readable created_at`)
    out.push({
      ghsa,
      createdAt,
      state: issue.state === 'closed' ? 'closed' : 'open',
      number: typeof issue.number === 'number' ? issue.number : 0,
    })
  }
  return out
}

export const deadlineOf = (r: Pick<TrackingRecord, 'createdAt'>): Date => new Date(Date.parse(r.createdAt) + DEADLINE_DAYS * DAY_MS)

export type BlockReason =
  | 'production-high'
  | 'production-critical'
  | 'tooling-critical'
  | 'tooling-high-dependency-change'
  | 'tooling-high-overdue'
  | 'tracking-unreadable'
export type WarnReason = 'tooling-high-tracked' | 'tooling-high-untracked'

export interface Outcome<R> {
  readonly reason: R
  readonly finding: Finding
  readonly detail: string
}

export interface Verdict {
  readonly blocked: boolean
  readonly blocks: readonly Outcome<BlockReason>[]
  readonly warnings: readonly Outcome<WarnReason>[]
  readonly allowlisted: readonly Finding[]
  /** Low and moderate: never block, listed so a reviewer can read them. */
  readonly below: readonly Finding[]
}

export interface DecideInput {
  readonly findings: readonly Finding[]
  /** GHSA ids from the allowlist file. */
  readonly allowlist: ReadonlySet<string>
  /** Whether THIS change touches a manifest or lockfile. */
  readonly depsChanged: boolean
  /** The tracking issues, or `null` when they could not be read. */
  readonly tracking: readonly TrackingRecord[] | null
  readonly now: Date
}

export function decide(input: DecideInput): Verdict {
  const allow = new Set([...input.allowlist].map((s) => s.toLowerCase()))
  const blocks: Outcome<BlockReason>[] = []
  const warnings: Outcome<WarnReason>[] = []
  const allowlisted: Finding[] = []
  const below: Finding[] = []

  for (const f of input.findings) {
    if (f.severity !== 'high' && f.severity !== 'critical') {
      below.push(f)
      continue
    }
    if (allow.has(f.ghsa.toLowerCase())) {
      allowlisted.push(f)
      continue
    }
    if (f.scope === 'production') {
      blocks.push({
        reason: f.severity === 'critical' ? 'production-critical' : 'production-high',
        finding: f,
        detail: 'ships in a production dependency (server runtime or a bundled client library); blocks every merge',
      })
    } else if (f.severity === 'critical') {
      blocks.push({ reason: 'tooling-critical', finding: f, detail: 'tooling-only, but critical always blocks every merge' })
    } else if (input.depsChanged) {
      blocks.push({
        reason: 'tooling-high-dependency-change',
        finding: f,
        detail: 'tooling-only high; this change touches a manifest or lockfile, so it may not add or keep a vulnerable tool version',
      })
    } else if (input.tracking === null) {
      blocks.push({
        reason: 'tracking-unreadable',
        finding: f,
        detail: 'tooling-only high; the tracking issues could not be read, so its deadline is unknown (fail closed)',
      })
    } else {
      const records = input.tracking.filter((r) => r.ghsa.toLowerCase() === f.ghsa.toLowerCase())
      // Oldest wins: a second issue for the same advisory must not restart the clock.
      const oldest = records.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0]
      if (!oldest) {
        warnings.push({
          reason: 'tooling-high-untracked',
          finding: f,
          detail: 'tooling-only high with no tracking issue yet; the scheduled audit opens one with a 7-day deadline',
        })
      } else {
        const deadline = deadlineOf(oldest)
        if (input.now.getTime() > deadline.getTime()) {
          blocks.push({
            reason: 'tooling-high-overdue',
            finding: f,
            detail: `tooling-only high, tracked in #${oldest.number}; the fix deadline ${deadline.toISOString().slice(0, 10)} has passed, so every merge is blocked until it is fixed`,
          })
        } else {
          const left = Math.max(0, Math.ceil((deadline.getTime() - input.now.getTime()) / DAY_MS))
          warnings.push({
            reason: 'tooling-high-tracked',
            finding: f,
            detail: `tooling-only high, tracked in #${oldest.number}; fix deadline ${deadline.toISOString().slice(0, 10)} (${left} day(s) left)`,
          })
        }
      }
    }
  }
  return { blocked: blocks.length > 0, blocks, warnings, allowlisted, below }
}

const where = (f: Finding): string => `${f.pkg} (${f.ghsa}, ${f.severity}, ${f.scope}, tree ${f.tree}, range ${f.range || 'unknown'})`

/** The verdict as workflow-command log lines: provenance for every block, warning and suppression. */
export function renderVerdict(v: Verdict): string[] {
  const lines: string[] = []
  for (const b of v.blocks) lines.push(`::error title=audit blocks (${b.reason})::${where(b.finding)} — ${b.detail}`)
  for (const w of v.warnings) lines.push(`::warning title=audit tracks (${w.reason})::${where(w.finding)} — ${w.detail}`)
  for (const f of v.allowlisted) lines.push(`allowlisted (.github/ci/audit-allowlist.txt, applies to both scopes): ${where(f)}`)
  for (const f of v.below) lines.push(`below the blocking level (never blocks): ${where(f)} — ${f.title} ${f.url}`)
  return lines
}

/** True when a path is a dependency manifest or lockfile: the files whose change makes tooling-only highs blocking. */
export const MANIFEST_RE =
  /(^|\/)(package\.json|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.(toml|lock)|Gemfile(\.lock)?|Package\.(swift|resolved)|requirements\.(in|txt|yml)|verification-metadata\.xml)$/
export const changesDependencies = (changedFiles: readonly string[]): boolean => changedFiles.some((f) => MANIFEST_RE.test(f))
