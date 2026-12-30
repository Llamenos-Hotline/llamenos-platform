/**
 * audit-ecosystems.ts — the dependency trees `bun audit` cannot read (#3921).
 *
 * Every finding becomes the same `Advisory` the Bun audit produces, so audit-policy.ts gives a
 * Rust, Ruby, Python or Swift advisory the verdict it would give a Bun one:
 *
 *   Cargo.lock        cargo-deny with the repo's deny.toml (and its dated ignores), over ALL
 *                     features. RustSec publishes no severity rating, so every vulnerability is
 *                     `high`. `--exclude-dev` is what `bun audit --prod` is to `bun audit`. A
 *                     yanked crate is not an advisory and always blocks (deny.toml).
 *   Gemfile.lock      osv-scanner. Fastlane release tooling: tooling scope.
 *   requirements.txt  osv-scanner. The operator's Ansible controller and the live-release check:
 *                     tooling scope.
 *   Package.resolved  osv-scanner, for pins that carry a version. Ships in the iOS app: production.
 *   gradle/verification-metadata.xml
 *                     osv-scanner, over every artifact the Android build downloads. The file does
 *                     not say which of them ship in the APK, so all are production.
 *
 * Any other file that looks like a lockfile is a problem unless it is recorded below with the
 * reason nothing can audit it. Unreadable scanner output fails the run, never passes it, and so
 * does an exit code the output does not explain.
 */
import { spawnSync } from 'node:child_process'
import { posix } from 'node:path'
import { AuditUnreadableError, canonicalAdvisoryId, type Advisory, type Severity } from './audit-policy'

/** File names that pin dependency versions, in any ecosystem. A new match is unaudited until classified. */
export const LOCKFILE_RE =
  /(\.lock|\.lockb|\.lockfile|\.lock\.(json|hcl)|-lock\.(json|ya?ml)|(^|\/)(npm-shrinkwrap\.json|Package\.resolved|go\.sum|verification-metadata\.xml|[^/]*requirements[^/]*\.(txt|ya?ml)))$/

/** Lockfiles audit-dependency-trees.ts decides on itself: `bun audit` reads one and refuses the rest. */
const BUN_DECIDED = /(^|\/)(bun\.lock|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/

/** Gradle's checksum list. osv-scanner reads it only from a `gradle/` directory. */
const GRADLE_METADATA = /(^|\/)gradle\/verification-metadata\.xml$/

/** Lockfiles whose findings ship to users. */
const ships = (file: string): boolean => posix.basename(file) === 'Package.resolved' || GRADLE_METADATA.test(file)

/** Lockfiles no scanner can read, by exact path, with why. */
export const EXEMPT_LOCKFILES: ReadonlyMap<string, string> = new Map([
  [
    'deploy/ansible/requirements.yml',
    'Ansible Galaxy collection pins: no advisory database has a Galaxy ecosystem. The same versions ship inside the `ansible` package requirements.txt pins, which is audited',
  ],
])

/** Swift pins with a revision and no version, by identity, with why. Advisories match versions. */
export const UNAUDITABLE_SWIFT_PINS: ReadonlyMap<string, string> = new Map([
  [
    'linphone-sdk-swift-ios',
    'pinned to a commit of a binary-distribution repo (project.yml says why), which no advisory database indexes; upstream linphone releases are reviewed when the pin moves',
  ],
])

export interface LockPlan {
  /** Directories holding a tracked Cargo.lock. */
  readonly cargo: readonly string[]
  /** Lockfiles handed to osv-scanner. */
  readonly osv: readonly string[]
  readonly problems: readonly string[]
}

function swiftPinProblems(file: string, text: string): string[] {
  let pins: unknown
  try {
    pins = (JSON.parse(text) as { pins?: unknown }).pins
  } catch {
    pins = undefined
  }
  if (!Array.isArray(pins)) return [`${file}: not a Package.resolved this script can read (no \`pins\` list)`]
  return (pins as { identity?: string; state?: { version?: string } }[])
    .filter((p) => !p.state?.version && !UNAUDITABLE_SWIFT_PINS.has(p.identity ?? ''))
    .map((p) => `${file}: pin ${p.identity} has no version, so no advisory can match it — pin a version, or record why not in UNAUDITABLE_SWIFT_PINS (scripts/ci/audit-ecosystems.ts)`)
}

export function planLockfiles(trackedFiles: readonly string[], readText: (path: string) => string): LockPlan {
  const cargo: string[] = []
  const osv: string[] = []
  const problems: string[] = []
  for (const file of trackedFiles) {
    if (!LOCKFILE_RE.test(file) || BUN_DECIDED.test(file) || EXEMPT_LOCKFILES.has(file)) continue
    const name = posix.basename(file)
    if (name === 'Cargo.lock') cargo.push(posix.dirname(file))
    else if (name === 'Gemfile.lock' || name === 'requirements.txt' || GRADLE_METADATA.test(file)) osv.push(file)
    else if (name === 'Package.resolved') {
      osv.push(file)
      problems.push(...swiftPinProblems(file, readText(file)))
    } else {
      problems.push(`${file}: a lockfile nothing audits — audit it in scripts/ci/audit-ecosystems.ts, or record there why it cannot be`)
    }
  }
  return { cargo: cargo.sort(), osv: osv.sort(), problems }
}

/** An `unmaintained` / `unsound` / `notice` advisory: no vulnerability, so no severity and no deadline. */
export interface Notice {
  readonly tree: string
  readonly pkg: string
  readonly version: string
  readonly id: string
  readonly kind: string
  readonly title: string
}

/** A locked version its registry has withdrawn. No advisory, so no severity or deadline: it blocks. */
export interface Yanked {
  readonly tree: string
  readonly pkg: string
  readonly version: string
}

interface DenyLine {
  readonly type?: string
  readonly fields?: {
    readonly severity?: string
    readonly code?: string
    readonly message?: string
    readonly level?: string
    readonly advisories?: { readonly errors?: number }
    readonly advisory?: { readonly id?: string; readonly title?: string; readonly informational?: string | null }
    readonly graphs?: readonly { readonly Krate?: { readonly name?: string; readonly version?: string } }[]
  }
}

/** Parse `cargo deny --format json check advisories` (it reports on stderr). Ignored advisories arrive as notes. */
export function parseCargoDeny(text: string, tree: string): { advisories: Advisory[]; notices: Notice[]; yanked: Yanked[] } {
  const what = `cargo deny output for ${tree}`
  const lines: DenyLine[] = []
  for (const l of text.split('\n')) {
    try {
      if (l.startsWith('{')) lines.push(JSON.parse(l) as DenyLine)
    } catch {
      throw new AuditUnreadableError(what, `bad JSON line: ${l.slice(0, 160)}`)
    }
  }
  const summary = lines.find((l) => l.type === 'summary')?.fields?.advisories
  if (!summary) {
    const logged = lines.filter((l) => l.type === 'log').map((l) => l.fields?.message).join(' ').trim()
    // `--locked` refusing is the usual cause, and its fix is not obvious: a change to a path crate stales its dependants' lockfiles.
    const why = (logged || text.trim()).slice(-600)
    const hint = why.includes('--locked') ? ' — commit the Cargo.lock that `cargo metadata --manifest-path <crate>/Cargo.toml` writes' : ''
    throw new AuditUnreadableError(what, `no advisories summary, so the check did not finish: ${why}${hint}`)
  }
  // cargo-deny only warns when it cannot look a crate up in the registry index, and passes.
  const unchecked = lines.find((l) => l.type === 'diagnostic' && l.fields?.code === 'index-failure')?.fields
  if (unchecked) {
    const krate = unchecked.graphs?.[0]?.Krate
    throw new AuditUnreadableError(what, `${unchecked.message}: ${krate?.name} ${krate?.version}`)
  }
  const errors = lines.filter((l) => l.type === 'diagnostic' && l.fields?.severity === 'error')
  if (errors.length !== summary.errors) {
    throw new AuditUnreadableError(what, `summary counts ${summary.errors} error(s), ${errors.length} were reported`)
  }

  const advisories: Advisory[] = []
  const notices: Notice[] = []
  const yanked: Yanked[] = []
  for (const { fields } of errors) {
    const id = fields?.advisory?.id
    const krate = fields?.graphs?.[0]?.Krate
    if (krate?.name && fields?.code === 'yanked') {
      yanked.push({ tree, pkg: krate.name, version: krate.version ?? '' })
      continue
    }
    if (!id || !krate?.name) throw new AuditUnreadableError(what, `an error that names no advisory and crate: ${fields?.code} ${fields?.message}`)
    const title = fields.advisory?.title ?? ''
    if (fields.advisory?.informational) {
      notices.push({ tree, pkg: krate.name, version: krate.version ?? '', id, kind: fields.advisory.informational, title })
    } else {
      advisories.push({ tree, pkg: krate.name, ghsa: id, severity: 'high', title, url: `https://rustsec.org/advisories/${id}`, range: krate.version ?? '' })
    }
  }
  return { advisories, notices, yanked }
}

interface OsvReport {
  readonly results?: readonly {
    readonly packages: readonly {
      readonly package: { readonly name: string; readonly version: string }
      readonly vulnerabilities: readonly { readonly id: string; readonly summary?: string }[]
      readonly groups: readonly { readonly ids: readonly string[]; readonly aliases?: readonly string[]; readonly max_severity?: string }[]
    }[]
  }[]
}

/** GitHub's bands over the CVSS base score. An unrated advisory is `high`: unknown is never harmless. */
function severityOf(score: string, what: string): Severity {
  if (score === '') return 'high'
  const n = Number(score)
  if (Number.isNaN(n)) throw new AuditUnreadableError(what, `unreadable max_severity ${JSON.stringify(score)}`)
  return n >= 9 ? 'critical' : n >= 7 ? 'high' : n >= 4 ? 'moderate' : 'low'
}

/** Parse `osv-scanner scan source --format json -L <file>`. */
export function parseOsvJson(text: string, tree: string): Advisory[] {
  const what = `osv-scanner output for ${tree}`
  let report: OsvReport
  try {
    report = JSON.parse(text) as OsvReport
  } catch {
    throw new AuditUnreadableError(what, `not JSON: ${text.trim().slice(0, 160)}`)
  }
  const results = report?.results
  if (typeof results?.flatMap !== 'function') throw new AuditUnreadableError(what, 'no `results` list')
  return results.flatMap((r) =>
    r.packages.flatMap((p) =>
      p.groups.map((g): Advisory => {
        const names = [...g.ids, ...(g.aliases ?? [])]
        const raw = names.find((n) => n.startsWith('GHSA-')) ?? g.ids[0]
        const id = raw && canonicalAdvisoryId(raw)
        if (!id) throw new AuditUnreadableError(what, `${p.package.name}: unrecognised advisory id ${JSON.stringify(raw)}`)
        return {
          tree,
          pkg: p.package.name,
          ghsa: id,
          severity: severityOf(g.max_severity ?? '', what),
          title: p.vulnerabilities.find((v) => g.ids.includes(v.id))?.summary ?? '',
          url: id.startsWith('GHSA-') ? `https://github.com/advisories/${id}` : `https://osv.dev/vulnerability/${id}`,
          range: p.package.version,
        }
      }),
    ),
  )
}

/** Every crate a Cargo.lock resolves, with the versions it resolves it at. */
export function lockedCrates(lockText: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const [, name = '', version = ''] of lockText.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"$/gm)) {
    out.set(name, (out.get(name) ?? new Set()).add(version))
  }
  return out
}

/** A finished scanner process. `status` is `null` when a signal killed it. */
export interface ScanRun {
  readonly status: number | null
  /** The stream the scanner writes its JSON report to. */
  readonly output: string
  /** Its other output, for the message when the run is refused. */
  readonly log?: string
}

export type CargoExec = (dir: string, prodOnly: boolean) => ScanRun
export type OsvExec = (file: string) => ScanRun

const cargoDeny: CargoExec = (dir, prodOnly) => {
  // --locked: judge the committed lockfile, never a re-resolved one.
  const args = ['deny', '--format', 'json', '--all-features', '--locked', ...(prodOnly ? ['--exclude-dev'] : [])]
  args.push('--manifest-path', `${dir}/Cargo.toml`, '--config', 'deny.toml', 'check', 'advisories')
  const r = spawnSync('cargo', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.error) throw new AuditUnreadableError(`cargo deny in ${dir}`, String(r.error))
  return { status: r.status, output: r.stderr }
}

const osvScanner: OsvExec = (file) => {
  // --config=/dev/null: otherwise an osv-scanner.toml committed beside a lockfile silently mutes
  // findings. Suppressions live in .github/ci/audit-allowlist.txt only.
  const r = spawnSync('osv-scanner', ['scan', 'source', '--format', 'json', '--config=/dev/null', '-L', file], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (r.error) throw new AuditUnreadableError(`osv-scanner on ${file}`, String(r.error))
  return { status: r.status, output: r.stdout, log: r.stderr }
}

export interface LockAudit {
  readonly all: readonly Advisory[]
  /** The subset that ships, as `bun audit --prod` is for the Bun trees. */
  readonly prod: readonly Advisory[]
  readonly notices: readonly Notice[]
  readonly yanked: readonly Yanked[]
}

/** `check advisories` exits 1 when it reports an error and 0 when it does not; a panic after the summary (101) is not an answer. */
function readCargoDeny(run: ScanRun, dir: string): ReturnType<typeof parseCargoDeny> {
  const report = parseCargoDeny(run.output, dir)
  const expected = report.advisories.length + report.notices.length + report.yanked.length > 0 ? 1 : 0
  if (run.status !== expected) {
    throw new AuditUnreadableError(`cargo deny in ${dir}`, `exit ${run.status}, but its report calls for exit ${expected}`)
  }
  return report
}

/** 0 = judge what was reported; 1 = it found something, so there must be something. 128 (read no package), 127/129 (failed) and a signal are not answers. */
function readOsv(run: ScanRun, file: string): Advisory[] {
  const refuse = (): never => {
    throw new AuditUnreadableError(`osv-scanner on ${file}`, `exit ${run.status}: ${(run.log ?? '').trim().slice(-300)}`)
  }
  if (run.status !== 0 && run.status !== 1) refuse()
  const found = parseOsvJson(run.output, file)
  if (run.status === 1 && found.length === 0) refuse()
  return found
}

export function auditLocks(plan: LockPlan, cargo: CargoExec = cargoDeny, osv: OsvExec = osvScanner): LockAudit {
  const all: Advisory[] = []
  const prod: Advisory[] = []
  const notices: Notice[] = []
  const yanked: Yanked[] = []
  for (const dir of plan.cargo) {
    const full = readCargoDeny(cargo(dir, false), dir)
    all.push(...full.advisories)
    notices.push(...full.notices)
    yanked.push(...full.yanked)
    prod.push(...readCargoDeny(cargo(dir, true), dir).advisories)
  }
  for (const file of plan.osv) {
    const found = readOsv(osv(file), file)
    all.push(...found)
    if (ships(file)) prod.push(...found)
  }
  return { all, prod, notices, yanked }
}
