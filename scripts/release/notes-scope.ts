/**
 * Which commits reach the user-facing release notes, and the changesets that put
 * them there. Operator ruling (2026-11-08): the notes contain only changes an end
 * user or self-hoster would care about.
 *
 * The commit TYPE decides, as Conventional Commits has it (#3496). The scope says
 * WHERE a change is and nothing else: any word will do, there is no list of them.
 *
 * `placeCommit` is THE rule; the changesets, the verification and the "left out"
 * list are all views of it. A commit reaches the notes only if it passes, in
 * order:
 *
 *   1. Type. `feat`, `fix`, a type opted in through `[package]
 *      extra_changelog_sections` (`perf`, `security`, `privacy`), or any type with
 *      a breaking marker (`!` or a `BREAKING CHANGE` footer). Everything else —
 *      build, chore, ci, docs, refactor, revert, style, test, any unknown type, any
 *      non-conventional subject — is out.
 *   2. Paths. A commit that changes nothing that ships is out whatever its type:
 *      `fix(ios): flaky XCUITest` and `perf(ios): parallelize XCUITests` shipped
 *      nothing to anyone (`shipsSomething`).
 *
 * The version bump follows the entries. On 0.x: breaking → minor; `feat`, `fix`,
 * `perf`, `security`, `privacy` → patch. From 1.0: breaking → major, `feat` →
 * minor, the rest → patch — so `security` and `privacy` bump like a `fix`.
 *
 * knope.toml is the single source of truth for the configured sections; nothing
 * here keeps a second copy. Opting a new type in is one edit there.
 *
 * The gate (`typeViolations`) judges the type against the diff, because a wrong
 * type is the one thing that can now misplace a change:
 *
 *   - a type that publishes nothing, on a change that ships (`chore(worker): add a
 *     retry`), would drop it from the notes and the bump. Refused on the pull
 *     request and again at release time (#3424: fail closed).
 *   - a release-note type or a breaking marker on a change that ships nothing
 *     (`feat(ci): …`) claims a note it cannot have. Refused on the pull request;
 *     once merged, rule 2 already keeps it out, so it does not block a release.
 *   - a type outside the list, or a title that is not conventional.
 *
 * `refactor`, `style` and `revert` may change anything: they say behaviour did not
 * change, or was put back. What they changed is listed in the release PR body.
 *
 *   bun scripts/release/notes-scope.ts excluded   <from-ref> [<to-ref>]
 *   bun scripts/release/notes-scope.ts changesets [<from-ref> [<to-ref>]]
 *   bun scripts/release/notes-scope.ts verify     [<from-ref> [<to-ref>]]
 *   bun scripts/release/notes-scope.ts check     [<from-ref> [<to-ref>]]
 *   bun scripts/release/notes-scope.ts check-pr   <base-ref> [<head-ref>]
 *   bun scripts/release/notes-scope.ts config-removed [<from-ref> [<to-ref>]]
 *   bun scripts/release/notes-scope.ts last-tag
 *   bun scripts/release/notes-scope.ts admitted [<from-ref> [<to-ref>]]
 *   bun scripts/release/notes-scope.ts surface-notes <surface> <version> [<to-ref>]
 *   bun scripts/release/notes-scope.ts updater-notes <version> [<to-ref>]
 *
 * `excluded` prints, as Markdown, every commit in <from-ref>..<to-ref> (default
 * HEAD) that the rule keeps OUT of the notes. knope-release-pr.yml appends it
 * to the release PR body, so a product change the rule misjudged is seen at
 * release review instead of vanishing.
 *
 * `check` prints one `::error::` per commit the gate rejects and exits 1. `check-pr`
 * is the same gate on the commit a pull request will become (`PR_TITLE`, and the
 * description in the file `PR_BODY_FILE` names: a long one does not fit in one
 * environment string, #3730). Exit 1 is only ever a verdict. A command that could
 * not run says so and exits 2.
 * `config-removed` prints, as Markdown, every environment variable name the env
 * examples, compose files and Ansible env templates stopped mentioning in the range,
 * for the release PR body: a rename that no commit marks as breaking is seen there.
 *
 * `surface-notes` and `updater-notes` print the "What's new" a client release carries
 * (#3343): only the admitted entries that ship in that surface, by `attributeSurfaces`.
 * <surface> is `api` (every entry, as CHANGELOG.md has it), `desktop`, `android` or
 * `ios`; the range is the release before <version> up to <to-ref> (default: the
 * `v<version>` tag when it exists, else HEAD). `updater-notes` is the desktop section
 * as plain text, capped for the in-app update dialog. The release workflows run them.
 *
 * `changesets` and `verify` are knope.toml `prepare-release` steps, before and
 * after PrepareRelease. <from-ref> defaults to `last-tag`: the highest
 * `v<semver>` tag reachable from HEAD, the same release knope builds on.
 *
 * `admitted` prints how many notes entries the rule admits. Every entry is a
 * changeset and every changeset bumps the version, so knope reporting
 * `no_release` while this is above zero means the changesets never reached it —
 * knope-release-pr.yml treats that as a failure, not as "nothing to release".
 *
 * Why every type goes through changesets: knope can only filter commits it reads
 * itself by scope, so `fix(ios): flaky XCUITest` was listed whatever this rule
 * said (85 of 1,266 historical feat/fix commits changed only tests or CI), and
 * it matches `extra_changelog_sections` types against changesets only, so a
 * `security(...)` commit never appeared at all (18 in history, #2584).
 * knope.toml therefore sets `[changes] ignore_conventional_commits`, and this
 * script writes one changeset for each entry the rule admits. `verify` then fails
 * the release unless every entry appears as many times as it should — so a knope
 * upgrade that stops reading the changesets (missing entry) or starts reading
 * commits again (duplicate entry) is a red release job, not a quiet gap.
 *
 * What knope did with a commit is reproduced here exactly, on knope 0.22.4:
 * `feat` → `minor`, `fix` → `patch`, breaking → `major` changesets, which give the
 * same bumps as the commits did. The `Changelog-Note` footer is the one thing not
 * carried over: no commit in this repository's history has ever used it.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
const KNOPE_TOML = join(ROOT, 'knope.toml')

/** knope's built-in changeset type and the heading it files that type under. */
interface Listing {
  /** The changeset type, e.g. `minor` or an `extra_changelog_sections` type. */
  type: string
  section: string
}

/**
 * The commit types that map onto knope's built-in change types. This describes
 * knope's behaviour; types WE add live in knope.toml.
 */
const KNOPE_LISTINGS: ReadonlyMap<string, Listing> = new Map([
  ['feat', { type: 'minor', section: 'Features' }],
  ['fix', { type: 'patch', section: 'Fixes' }],
])

const BREAKING: Listing = { type: 'major', section: 'Breaking Changes' }

/**
 * The types that publish nothing. With feat, fix and perf these are the 11 types of
 * `@commitlint/config-conventional`. `security` and `privacy`, opted in beside `perf`
 * in knope.toml, are this repository's two deviations: a self-hoster deciding whether
 * to upgrade urgently has to see them under their own headings.
 */
const SILENT_TYPES = ['build', 'chore', 'ci', 'docs', 'refactor', 'revert', 'style', 'test'] as const

/** These may change anything: they claim behaviour did not change, or was put back. */
const UNRESTRICTED_TYPES: ReadonlySet<string> = new Set(['refactor', 'style', 'revert'])

/** Every type a commit may carry. */
export function commitTypes(noteSections: ReadonlyMap<string, string>): string[] {
  return [...new Set([...KNOPE_LISTINGS.keys(), ...noteSections.keys(), ...SILENT_TYPES])].sort()
}

export interface ConventionalSubject {
  type: string
  /** The scope exactly as written, or null for an unscoped commit. */
  scope: string | null
  /** The subject carries `!`. A `BREAKING CHANGE` footer is reported separately. */
  breaking: boolean
  description: string
}

// `[\w-]+`, not letters only: a type opted in through knope.toml can be any
// changeset type, and one with a digit must not silently fail to parse.
// `:[ \t]*`, not `: `: knope accepts `fix:no space` and we must not lose it.
const SUBJECT = /^(?<type>[\w-]+)(?:\((?<scope>[^()]*)\))?(?<bang>!)?:[ \t]*(?<description>\S.*)$/

export function parseSubject(subject: string): ConventionalSubject | null {
  const m = SUBJECT.exec(subject.trim())
  if (!m?.groups) return null
  const { type, scope, bang, description } = m.groups
  return {
    type: type.toLowerCase(),
    scope: scope === undefined ? null : scope,
    breaking: bang === '!',
    description,
  }
}

export interface ConventionalMessage extends ConventionalSubject {
  /** The text of each `BREAKING CHANGE`/`BREAKING-CHANGE` footer, on one line. */
  breakingFooters: readonly string[]
}

/** A footer line: a token (only `BREAKING CHANGE` may hold a space), then `: ` or ` #`. */
const FOOTER_START = /^(BREAKING CHANGE|[\w-]+)(?:: | #)(.*)$/

/**
 * knope's footer rule, tested against 0.22.4: the footers begin at the first line
 * that opens a paragraph and looks like a footer; from there each such line starts
 * a new one and anything else continues the current one, blank lines included. So
 * `BREAKING CHANGE:` in the middle of a prose paragraph is not a footer, and the
 * token is case-sensitive. Each footer collapses to one line, because it becomes
 * one bullet.
 */
function breakingFooters(body: string): string[] {
  const lines = body.split('\n')
  const first = lines.findIndex((line, i) => (i === 0 || lines[i - 1].trim() === '') && FOOTER_START.test(line))
  if (first === -1) return []
  const footers: { token: string; value: string[] }[] = []
  for (const line of lines.slice(first)) {
    const m = FOOTER_START.exec(line)
    if (m) footers.push({ token: m[1], value: [m[2]] })
    else footers[footers.length - 1].value.push(line)
  }
  return footers
    .filter((f) => f.token === 'BREAKING CHANGE' || f.token === 'BREAKING-CHANGE')
    .map((f) => f.value.join(' ').replace(/\s+/g, ' ').trim())
    .filter((text) => text.length > 0)
}

/** A whole commit message, parsed the way knope parses it. */
export function parseMessage(message: string): ConventionalMessage | null {
  const [subject, ...rest] = message.replace(/\r\n/g, '\n').split('\n')
  // knope rejects a message whose subject is not followed by a blank line.
  if (rest.length > 0 && rest[0].trim() !== '') return null
  const parsed = parseSubject(subject)
  return parsed && { ...parsed, breakingFooters: breakingFooters(rest.join('\n')) }
}

interface KnopePackage {
  versioned_files?: unknown
  retitled_commits?: unknown
  extra_changelog_sections?: unknown
}

function loadPackage(path: string): KnopePackage {
  const config = Bun.TOML.parse(readFileSync(path, 'utf8')) as { package?: KnopePackage }
  return config.package ?? {}
}

/** `type` or `type(scope)`, with `!` if it breaks: what a retitled commit's subject should have started with. */
const TITLE_PREFIX = /^([a-z]+)(?:\([^()]+\))?!?$/

/**
 * `[package] retitled_commits`: commit sha (a prefix of at least 12 hex digits) → the
 * `type` or `type(scope)` it should have carried, ending in `!` if it was a breaking
 * change that merged unmarked. The only way to correct a commit that
 * already merged and can no longer be edited, so `check` can pass and the note appears
 * (or does not) through the normal path instead of a backfill. Not a waiver: the gate
 * judges the corrected commit like any other.
 */
export function loadRetitles(path: string = KNOPE_TOML): ReadonlyMap<string, string> {
  const table = loadPackage(path).retitled_commits ?? {}
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    throw new Error(`${path}: [package.retitled_commits] must be a table of sha = "type(scope)"`)
  }
  const types = commitTypes(loadNoteSections(path))
  const out = new Map<string, string>()
  for (const [sha, prefix] of Object.entries(table)) {
    const type = typeof prefix === 'string' ? TITLE_PREFIX.exec(prefix)?.[1] : undefined
    if (!/^[0-9a-f]{12,40}$/.test(sha) || typeof prefix !== 'string' || type === undefined || !types.includes(type)) {
      throw new Error(
        `${path}: [package.retitled_commits] ${sha} = ${JSON.stringify(prefix)} must be a sha of at least 12 hex digits and a "type" or "type(scope)" with a known type, optionally ending in "!"`,
      )
    }
    out.set(sha, prefix)
  }
  return out
}

/** The commits with the subject prefix of each retitled one replaced; a `!` can be added, never removed. */
export function applyRetitles(commits: readonly Commit[], retitles: ReadonlyMap<string, string>): Commit[] {
  return commits.map((c) => {
    const to = [...retitles].find(([sha]) => c.sha.startsWith(sha))?.[1]
    if (to === undefined) return c
    const message = c.message.replace(/^[\w-]+(?:\([^()]*\))?(!)?:/, (_m, bang?: string) => `${to}${to.endsWith('!') ? '' : (bang ?? '')}:`)
    return { ...c, message }
  })
}

/**
 * The files a release commit rewrites: knope.toml's `versioned_files`, the changelog and
 * the changesets it consumes. `chore: prepare release X.Y.Z` over only these is the one
 * `chore` that may change what ships.
 */
export function loadReleaseFiles(path: string = KNOPE_TOML): ReadonlySet<string> {
  const files = loadPackage(path).versioned_files
  const entries = Array.isArray(files) ? (files as unknown[]) : []
  const paths = entries.map((f) => (typeof f === 'string' ? f : (f as { path?: unknown }).path))
  if (paths.length === 0 || !paths.every((p) => typeof p === 'string')) {
    throw new Error(`${path}: [package] versioned_files must be a non-empty array of paths or { path, regex }`)
  }
  return new Set(['CHANGELOG.md', ...(paths as string[])])
}

function isReleaseCommit(subject: string, paths: readonly string[], releaseFiles: ReadonlySet<string>): boolean {
  return /^chore: prepare release \d+\.\d+\.\d+/.test(subject) && paths.every((p) => releaseFiles.has(p) || p.startsWith('.changeset/'))
}

/**
 * knope.toml's `extra_changelog_sections`, as type → section heading. This is
 * the whole opt-in: a type listed there is a release-note type and its commits
 * land in the section knope.toml names. A type not listed there is not.
 */
export function loadNoteSections(path: string = KNOPE_TOML): ReadonlyMap<string, string> {
  const sections = loadPackage(path).extra_changelog_sections
  const bad = (): never => {
    throw new Error(`${path}: [package] extra_changelog_sections must be a non-empty array of { name, types }`)
  }
  if (!Array.isArray(sections) || sections.length === 0) bad()
  const out = new Map<string, string>()
  for (const section of sections as unknown[]) {
    if (typeof section !== 'object' || section === null) bad()
    const { name, types } = section as { name?: unknown; types?: unknown }
    if (typeof name !== 'string' || !Array.isArray(types) || !types.every((t) => typeof t === 'string')) bad()
    for (const t of types as string[]) out.set(t.toLowerCase(), name as string)
  }
  return out
}

/**
 * Paths that never reach a user: test code wherever it lives, CI, and the project's own
 * tooling. Everything else counts as shipping, so a new product directory needs no entry
 * here and a path nobody thought of errs towards being in the notes. The three groups
 * only decide which type the gate suggests.
 *
 * `scripts/ios-build.sh` and `apps/ios/project.yml` earn their place from the
 * commit this rule exists for: 9bcdf2d32 `perf(ios): parallelize XCUITests`
 * changed a test helper, the CI workflow, that script and the test-scheme stanza
 * of the XcodeGen spec. Do NOT widen this to all of `scripts/` or
 * `packages/*\/scripts/`: the Dockerfiles copy `scripts/run-migrations.ts` and
 * its siblings into the app image, `deploy/docker/first-run.sh` sources
 * `scripts/lib/server-hash-keys.sh`, `scripts/iso-builder/` builds the ISO, and
 * `packages/crypto/scripts/build-server.sh` builds the server's crypto library.
 * A security fix in any of those belongs in the notes.
 */
const TEST_PATHS: readonly RegExp[] = [
  // Test directories and benchmarks on every platform, then test-named files that
  // sit beside the source they cover.
  /(^|\/)(tests?|Tests|__tests__|__mocks__|androidTest|e2e|test-specs|benches)\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /Tests?\.(swift|kt)$/,
  /_test\.(rs|go)$/,
  // Test-runner configuration and test tooling.
  /^(playwright|vitest)[^/]*$/,
  /^tsconfig\.tests\.json$/,
  /^scripts\/test-[^/]*$/,
  /^scripts\/ios-build\.sh$/,
  /^apps\/ios\/scripts\//,
  /^apps\/ios\/project\.yml$/,
  // The debug source set: no released build contains it.
  /^apps\/android\/app\/src\/debug\//,
]

const CI_PATHS: readonly RegExp[] = [
  /^\.github\//,
  /^scripts\/ci\//,
  // CI gates, named individually: no image, playbook or client runs them. Not
  // `check-migration-safety.ts`, which the app image runs.
  /^scripts\/check-(amendment-pointers|codeql-languages|migration-claims|migration-drift|migration-order)\.(ts|sh)$/,
  /^scripts\/check-(bddgen-warmup|ecies-active|i18n-codegen-output|image-trust-sources|image-trust-store|ipc-allowlist|label-count)\.sh$/,
  /^scripts\/(check-consumed-env\.py|check-db-identity\.ts|check-unique-test-names\.ts|ci-run-gate\.sh)$/,
  /^scripts\/lib\/git-ancestry\.ts$/,
  // The Ansible guard runner and its manifests. Playbooks do run some `check-*.py` beside it.
  /^deploy\/ansible\/(ci-guards\/|scripts\/run-ci-guards\.py$)/,
]

/** The project's own machinery, which no client or deployment contains (#3424); entries stay narrow. */
const TOOLING_PATHS: readonly RegExp[] = [
  /^orchestrator\//,
  /^\.claude\//,
  //   - The fleet's scripts and the fleet, Mac CI host and trust-release runbooks and
  //     design docs. Not the self-hoster runbooks (deploy-*, rollback, migrations, …).
  /^scripts\/(fleet-[^/]*|docs-sweep\/.*|worktree-[^/]*|extract-ios-screenshots\.sh)$/,
  /^scripts\/lib\/(worktree-db\.sh|ios-simulator\.sh|ios-build-data\.sh|test-reporter\.sh)$/,
  /^docs\/(superpowers\/|runbooks\/(fleet-|mac-ci-|trust-signoff)|operations\/fleet-)/,
  //   - The trust control's own ledger, extractor and recorded snapshot: they judge a
  //     release, they are not in one. A change to what a client trusts also changes a
  //     client path, which does ship.
  /^docs\/security\/(trust-signoffs\.json|CERTIFICATE_PINS\.md)$/,
  /^packages\/protocol\/(tools\/trust-[^/]*|trust\.snapshot\.json)$/,
  //   - The release notes and the rule that writes them, and ownership, lint and scanner
  //     configuration: they decide what is reviewed or published, and ship nothing.
  /^(knope\.toml|CHANGELOG\.md|CODEOWNERS|deny\.toml|\.gitignore|\.gitleaks\.toml|eslint\.config\.js)$/,
  /^scripts\/release\/notes-scope(\.cli)?(\.test)?\.ts$/,
  // The author's pre-push command: it runs CI's own checks locally and is in no artifact.
  /^scripts\/prepush(\.test)?\.ts$/,
  /(^|\/)\.cargo\/audit\.toml$/,
  //   - Fastlane's own gems: the operator-run store upload tool, in no app.
  /^apps\/(ios|android)\/Gemfile(\.lock)?$/,
  //   - The operator-run release publishing scripts (they run on the operator's machine and
  //     are in no artifact; the updater manifest and build verifier are NOT here).
  /^scripts\/release\/(release-assets|promote-release|sign-artifacts|trust-check|fetch-staging|verify-live)\.sh$/,
  //   - The compose overlays for tests, CI and development; production deploys from
  //     docker-compose.yml and docker-compose.production.yml.
  /^deploy\/docker\/docker-compose\.(test|ci|dev|prove-e2e)\.yml$/,
]

const NON_SHIPPING_PATHS: readonly RegExp[] = [...TEST_PATHS, ...CI_PATHS, ...TOOLING_PATHS]

const matches = (patterns: readonly RegExp[], path: string): boolean => patterns.some((re) => re.test(path))

/** True only when there is at least one path and none of them ships. */
export function touchesOnlyNonShippingPaths(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every((p) => matches(NON_SHIPPING_PATHS, p))
}

const DOCUMENTATION = /\.mdx?$|^docs\//
const VERSION_CATALOG = /(^|\/)libs\.versions\.toml$/
/** A dependency change also changes a lockfile; a manifest alone is mostly script entries. */
const MANIFEST = /(^|\/)(package\.json|Cargo\.toml|libs\.versions\.toml)$/
/**
 * What Dependabot's `gradle` ecosystem rewrites besides the version catalog: the wrapper's
 * properties, jar and scripts move together, so a toolchain bump is one commit over all of them.
 * Gradle's verification metadata is its checksum lockfile: a bump carries it too (#4259).
 */
const LOCKFILE = /(^|\/)(bun\.lockb?|Cargo\.lock|gradle\/verification-metadata\.xml|gradle-wrapper\.(properties|jar)|gradlew(\.bat)?)$/
const DOCKERFILE = /(^|\/)Dockerfile[^/]*$/

/**
 * Whether a commit changes something a user or self-hoster receives. Documentation and
 * package manifests ship on their own, but riding along with test, CI or tooling work
 * they belong to that work: a new `test:*` entry in package.json does not turn a change
 * to the fleet into a product change. A version catalog records dependency versions
 * directly, so its changes ship even when tests are the only other paths.
 */
export function shipsSomething(paths: readonly string[]): boolean {
  if (paths.length === 0) return true
  const rest = paths.filter((p) => !matches(NON_SHIPPING_PATHS, p))
  if (rest.some((p) => VERSION_CATALOG.test(p) || (!DOCUMENTATION.test(p) && !MANIFEST.test(p)))) return true
  return rest.length === paths.length
}

/**
 * Whether a type that publishes nothing can honestly describe a change to `path`:
 * `docs` is documentation, `build`, `chore`, `ci` and `test` also move dependencies,
 * and `build` the image definitions.
 */
function silentTypeCovers(type: string, path: string): boolean {
  if (UNRESTRICTED_TYPES.has(type) || DOCUMENTATION.test(path) || matches(NON_SHIPPING_PATHS, path)) return true
  if (type === 'docs') return false
  return MANIFEST.test(path) || LOCKFILE.test(path) || (type === 'build' && DOCKERFILE.test(path))
}

export interface Commit {
  sha: string
  /** The full commit message: the subject, then any body. */
  message: string
  /** Every path the commit changed. A rename contributes both of its sides. */
  paths: readonly string[]
}

function subjectOf(commit: Commit): string {
  return commit.message.split('\n', 1)[0].trim()
}

export type ExclusionReason =
  /** Not a release-note type, or not a conventional subject at all. */
  | 'type'
  /** A release-note type, or a breaking marker, on a change that ships nothing. */
  | 'non-shipping-paths'

/** One bullet in the notes: the changeset that produces it, and where it lands. */
export interface ListedEntry extends Listing {
  description: string
}

export type Placement =
  | { kind: 'listed'; entries: readonly ListedEntry[] }
  | { kind: 'excluded'; reason: ExclusionReason; type: string | null }

/**
 * THE rule (see the module header). Which entries an admitted commit produces is
 * what knope produced from the same commit:
 *
 *   - a `!` with no footer: one Breaking Changes entry, and nothing else;
 *   - a `BREAKING CHANGE` footer: a Breaking Changes entry with the footer's text,
 *     beside the commit's usual entry.
 */
export function placeCommit(commit: Commit, noteSections: ReadonlyMap<string, string>): Placement {
  const c = parseMessage(commit.message)
  if (!c) return { kind: 'excluded', reason: 'type', type: null }
  const excluded = (reason: ExclusionReason): Placement => ({ kind: 'excluded', reason, type: c.type })

  const extraSection = noteSections.get(c.type)
  const listing = KNOPE_LISTINGS.get(c.type) ?? (extraSection === undefined ? undefined : { type: c.type, section: extraSection })
  const hasFooter = c.breakingFooters.length > 0
  if (listing === undefined && !c.breaking && !hasFooter) return excluded('type')
  // The one gate left for a breaking marker too: a break that touches only tests or CI
  // ships nothing (the pull-request gate refuses it, so the `!` is never lost unseen).
  if (!shipsSomething(commit.paths)) return excluded('non-shipping-paths')

  const entries: ListedEntry[] = c.breakingFooters.map((description) => ({ ...BREAKING, description }))
  if (c.breaking && !hasFooter) entries.push({ ...BREAKING, description: c.description })
  if (listing !== undefined && (!c.breaking || hasFooter)) entries.push({ ...listing, description: c.description })
  return { kind: 'listed', entries }
}

/** Where a change ships. `api` is the server release (and everything that is not a client). */
export const SURFACES = ['api', 'desktop', 'android', 'ios'] as const
export type Surface = (typeof SURFACES)[number]
export const CLIENT_SURFACES: readonly Surface[] = ['desktop', 'android', 'ios']

// Which client's notes an admitted entry belongs in. These scope sets are hints for that
// only: a scope in none of them goes by path, and no scope decides whether a change ships.

/** Scopes that name one client build exactly. */
const PLATFORM_SCOPES: ReadonlyMap<string, readonly Surface[]> = new Map([
  ['desktop', ['desktop']],
  ['android', ['android']],
  ['ios', ['ios']],
  ['mobile', ['android', 'ios']],
])
/** Scopes that name no client in particular: the paths say which clients changed. */
const CLIENT_WIDE_SCOPES: ReadonlySet<string> = new Set(['clients', 'client', 'ui', 'a11y', 'i18n', 'crypto', 'protocol'])
/**
 * Server, sidecar and deploy scopes. A product-domain scope (`calls`, `notes`, `auth`,
 * `settings`, …) is in neither set on purpose: `fix(calls)` may be the server, a client
 * or both, and only the changed paths know.
 */
const SERVER_SCOPES: ReadonlySet<string> = new Set([
  'worker', 'backend', 'server', 'api', 'db', 'sip-bridge', 'asterisk', 'signal-notifier', 'firehose',
  'deploy', 'ansible', 'docker', 'helm', 'iso', 'opentofu', 'bootstrap-admin', 'cors', 'middleware',
  'ssrf', 'health', 'observability', 'logging',
])

/** What the changed paths of one commit say about where it ships. */
interface PathEvidence {
  /** Clients with a path of their own: `apps/<client>/`, the desktop web UI. */
  clients: Set<Surface>
  /** The crypto crate: compiled into every client, so a change to it ships in each. */
  crypto: boolean
  /** Protocol, shared types, i18n: every client consumes them, but only some adopt a change. */
  shared: boolean
  server: boolean
}

// Paths are tested in order and the first match decides; a path that matches nothing says nothing.
const PATH_CLASSES: readonly [RegExp, (e: PathEvidence) => void][] = [
  [/^apps\/desktop\//, (e) => e.clients.add('desktop')],
  // The desktop web UI (Vite SPA) and the files that package it.
  [/^(src\/client\/|src\/globals\.d\.ts$|index\.html$|vite\.config\.ts$|public\/|components\.json$|flatpak\/)/, (e) => e.clients.add('desktop')],
  [/^apps\/android\//, (e) => e.clients.add('android')],
  [/^apps\/ios\//, (e) => e.clients.add('ios')],
  // The server's slice of the crypto crate: the C-ABI cdylib and its loader.
  [/^packages\/crypto\/(ffi\.ts$|src\/ffi_server\.rs$|scripts\/build-server\.sh$)/, (e) => (e.server = true)],
  [/^packages\/crypto\//, (e) => (e.crypto = true)],
  [/^packages\/(protocol|shared|i18n)\//, (e) => (e.shared = true)],
  [/^(apps\/worker\/|src\/server\/|drizzle\/|sip-bridge\/|signal-notifier\/|deploy\/|scripts\/|Dockerfile|Caddyfile|start-server\.sh$|knope\.toml$)/, (e) => (e.server = true)],
]

function pathEvidence(paths: readonly string[]): PathEvidence {
  const evidence: PathEvidence = { clients: new Set(), crypto: false, shared: false, server: false }
  for (const path of paths) {
    // A test or CI file beside the product change says nothing about where it ships.
    if (touchesOnlyNonShippingPaths([path])) continue
    PATH_CLASSES.find(([re]) => re.test(path))?.[1](evidence)
  }
  return evidence
}

/**
 * Which surfaces an admitted commit ships in (#3343). Scope first, then the changed
 * paths wherever the scope alone is ambiguous:
 *
 *   - `desktop`, `android`, `ios` name their client; `mobile` names android and ios.
 *     A client that has its own path in the diff is added: a `fix(desktop)` that also
 *     changed `apps/android/` shipped there too.
 *   - Server, sidecar and deploy scopes are `api`, plus any client with a path of its own.
 *   - Client-wide scopes (`clients`, `ui`, `i18n`, …), the shared layers (`crypto`,
 *     `protocol`) and every other scope, and no scope at all, go by path: the clients
 *     with a path of their own; every client for a change to the crypto crate (it is
 *     compiled into each); and, when no client has a path of its own, every client for a
 *     change to protocol, shared types or i18n; `api` when the server has a path.
 *
 * Nothing is lost: when no path says anything, a client-wide scope is every client and
 * anything else is `api`, so every admitted entry lands in at least one surface.
 * `api` means the server release; that release lists every entry whatever this returns.
 */
export function attributeSurfaces(scope: string | null, paths: readonly string[]): ReadonlySet<Surface> {
  const key = scope?.toLowerCase() ?? null
  const evidence = pathEvidence(paths)
  const out = new Set<Surface>(evidence.clients)

  const platform = key === null ? undefined : PLATFORM_SCOPES.get(key)
  if (platform !== undefined) {
    for (const s of platform) out.add(s)
    return out
  }
  if (key !== null && SERVER_SCOPES.has(key)) return out.add('api')

  if (evidence.crypto || (evidence.shared && evidence.clients.size === 0)) {
    for (const s of CLIENT_SURFACES) out.add(s)
  }
  if (evidence.server) out.add('api')
  if (out.size === 0) {
    const clientWide = key !== null && CLIENT_WIDE_SCOPES.has(key)
    for (const s of clientWide ? CLIENT_SURFACES : (['api'] as const)) out.add(s)
  }
  return out
}

/** A notes entry and the surfaces it ships in. */
export interface AttributedEntry extends NoteEntry {
  surfaces: ReadonlySet<Surface>
}

export function attributedEntries(commits: readonly Commit[], noteSections: ReadonlyMap<string, string>): AttributedEntry[] {
  const out: AttributedEntry[] = []
  for (const commit of commits) {
    const placement = placeCommit(commit, noteSections)
    if (placement.kind !== 'listed') continue
    const surfaces = attributeSurfaces(parseSubject(subjectOf(commit))?.scope ?? null, commit.paths)
    for (const entry of placement.entries) out.push({ ...entry, sha: commit.sha, surfaces })
  }
  return out
}

const SURFACE_NAMES: Readonly<Record<Surface, string>> = { api: 'server', desktop: 'desktop app', android: 'Android app', ios: 'iOS app' }

/** Section order in a client's notes: what a reader must act on first. */
const SECTION_ORDER = ['Breaking Changes', 'Security', 'Privacy', 'Features', 'Fixes', 'Performance']

/** The surface's entries grouped under their section headings, in release order. */
function entriesBySection(entries: readonly AttributedEntry[], surface: Surface): [string, string[]][] {
  const bySection = new Map<string, string[]>()
  for (const e of entries) {
    if (surface !== 'api' && !e.surfaces.has(surface)) continue
    bySection.set(e.section, [...(bySection.get(e.section) ?? []), e.description])
  }
  const rank = (section: string): number => {
    const i = SECTION_ORDER.indexOf(section)
    return i === -1 ? SECTION_ORDER.length : i
  }
  return [...bySection].sort(([a], [b]) => rank(a) - rank(b))
}

/**
 * The "What's new" a client release starts with. A release with nothing in it for the
 * client says so instead of going quiet, and always links the full release.
 */
export function renderSurfaceNotes(entries: readonly AttributedEntry[], surface: Surface, fullNotesUrl: string): string {
  const sections = entriesBySection(entries, surface)
  const lines = ["## What's new", '']
  if (sections.length === 0) lines.push(`No changes to the ${SURFACE_NAMES[surface]} in this release.`, '')
  for (const [section, bullets] of sections) lines.push(`### ${section}`, '', ...bullets.map((b) => `- ${b}`), '')
  lines.push(`Server and all-client notes: [full release notes](${fullNotesUrl}).`)
  return lines.join('\n')
}

/**
 * The most the in-app update dialog is asked to show. The dialog is a plain text body with
 * no scroll guarantee across the three desktop platforms; the full list is one link away.
 */
export const MAX_UPDATER_NOTES_CHARS = 1200

/**
 * The desktop notes as plain text for `latest.json`: section titles over `- ` bullets, cut
 * between bullets (never mid-line) once the cap is reached, then the omitted count and a
 * link to the full release. The first entry is always shown, whatever its length.
 */
export function renderUpdaterNotes(entries: readonly AttributedEntry[], fullNotesUrl: string): string {
  const sections = entriesBySection(entries, 'desktop')
  const link = `Full release notes: ${fullNotesUrl}`
  if (sections.length === 0) return `No changes to the desktop app in this release.\n\n${link}`

  const total = sections.reduce((n, [, bullets]) => n + bullets.length, 0)
  const tail = (omitted: number): string => (omitted > 0 ? `…and ${omitted} more.\n${link}` : link)
  const blocks: string[] = []
  let shown = 0
  outer: for (const [title, bullets] of sections) {
    const lines = [title]
    for (const bullet of bullets) {
      const candidate = [...blocks, [...lines, `- ${bullet}`].join('\n')].join('\n\n')
      if (shown > 0 && candidate.length + 2 + tail(total - shown - 1).length > MAX_UPDATER_NOTES_CHARS) {
        if (lines.length > 1) blocks.push(lines.join('\n'))
        break outer
      }
      lines.push(`- ${bullet}`)
      shown++
    }
    blocks.push(lines.join('\n'))
  }
  return `${blocks.join('\n\n')}\n\n${tail(total - shown)}`
}

export interface Excluded {
  sha: string
  subject: string
  reason: ExclusionReason
  type: string | null
  /** The commit changed something other than tests, CI, tooling and documentation. */
  changesProduct: boolean
}

export function excludedCommits(commits: readonly Commit[], noteSections: ReadonlyMap<string, string>): Excluded[] {
  const out: Excluded[] = []
  for (const commit of commits) {
    const placement = placeCommit(commit, noteSections)
    if (placement.kind !== 'excluded') continue
    const { reason, type } = placement
    const changesProduct = commit.paths.some((p) => !matches(NON_SHIPPING_PATHS, p) && !DOCUMENTATION.test(p))
    out.push({ sha: commit.sha, subject: subjectOf(commit), reason, type, changesProduct })
  }
  return out
}

/**
 * The lists of type drops are bounded so a release after a long gap cannot push the PR
 * body past GitHub's 65,536-character limit, which would fail the workflow step. The cut
 * is stated in the output, never silent.
 */
export const MAX_LISTED_OTHER_TYPES = 150

export function renderExcluded(
  excluded: readonly Excluded[],
  range: string,
  noteSections: ReadonlyMap<string, string>,
): string {
  const line = (e: Excluded): string => {
    const why = e.reason === 'non-shipping-paths' ? 'tests/CI/tooling only — ' : ''
    return `- ${why}${e.subject} (${e.sha.slice(0, 9)})`
  }
  const bounded = (list: readonly Excluded[]): string[] => {
    const unlisted = list.length - MAX_LISTED_OTHER_TYPES
    const lines = list.slice(0, MAX_LISTED_OTHER_TYPES).map(line)
    if (unlisted > 0) lines.push(`- …and ${unlisted} more: \`git log --no-merges ${range}\``)
    return lines
  }
  const sectionOf = (e: Excluded): string | undefined => (e.type === null ? undefined : noteSections.get(e.type))
  const flagged = excluded.filter((e) => sectionOf(e) !== undefined)
  const rest = excluded.filter((e) => sectionOf(e) === undefined)
  const nothingShips = rest.filter((e) => e.reason === 'non-shipping-paths')
  const silentOnProduct = rest.filter((e) => e.reason === 'type' && e.changesProduct)
  const others = rest.filter((e) => e.reason === 'type' && !e.changesProduct)
  const lines = [
    '### Left out of these notes',
    '',
    `Commits in \`${range}\` that the release-notes rule (knope.toml, \`scripts/release/notes-scope.ts\`) keeps out of the changelog. ` +
      'The commit type decides. If one of these changed the product for a user or self-hoster, its type is wrong: ' +
      'correct it in `[package.retitled_commits]` in knope.toml. A path that really ships must not be listed as test, CI or tooling in `NON_SHIPPING_PATHS`.',
    '',
  ]
  if (excluded.length === 0) {
    lines.push('_None._')
    return lines.join('\n')
  }
  if (flagged.length > 0) {
    // A left-out security fix is the one omission a self-hoster cannot afford
    // to miss, so it is called out on its own, above everything else.
    lines.push(
      `**${[...new Set(flagged.map(sectionOf))].join(' / ')} commits left out — confirm each is internal-only:**`,
      '',
      ...flagged.map(line),
      '',
    )
  }
  if (silentOnProduct.length > 0) {
    lines.push('**Changed shipped files under a type that publishes nothing — confirm nobody would notice:**', '', ...bounded(silentOnProduct), '')
  }
  if (nothingShips.length > 0) lines.push('**Nothing in them ships:**', '', ...nothingShips.map(line), '')
  if (others.length > 0) {
    lines.push(`<details><summary>Not a release-note type (${others.length})</summary>`, '', ...bounded(others), '', '</details>')
  }
  return lines.join('\n').trimEnd()
}

/** Where the gate runs: on the pull request the title can still be edited; merged commits cannot. */
export type GateStage = 'pull-request' | 'merged'

export type ViolationKind =
  /** A type that publishes nothing, on a change that ships: it would vanish from the notes and the bump. */
  | 'drops-shipped-change'
  /** A release-note type or breaking marker on a change that ships nothing. Pull requests only. */
  | 'ships-nothing'
  | 'unknown-type'
  | 'not-conventional'

export interface TypeViolation {
  sha: string
  subject: string
  why: ViolationKind
  type: string | null
  /** The changed paths that make the case: the shipped ones, or all of them when nothing ships. */
  paths: readonly string[]
}

export interface GateConfig {
  noteSections: ReadonlyMap<string, string>
  /** `loadReleaseFiles()`. */
  releaseFiles: ReadonlySet<string>
}

/**
 * The gate: each commit's type against what it changed (see the module header). On a pull
 * request every wrong title is refused, because it costs one edit. On merged commits only
 * what would lose a change is: a merged `feat` over CI alone is already left out by
 * `placeCommit`, so refusing it would block a release and protect nothing.
 */
export function typeViolations(commits: readonly Commit[], config: GateConfig, stage: GateStage): TypeViolation[] {
  const types = commitTypes(config.noteSections)
  const out: TypeViolation[] = []
  for (const commit of commits) {
    const subject = subjectOf(commit)
    const c = parseMessage(commit.message)
    const refuse = (why: ViolationKind, paths: readonly string[]): void => {
      out.push({ sha: commit.sha, subject, why, type: c?.type ?? null, paths })
    }
    const shipped = commit.paths.filter((p) => !matches(NON_SHIPPING_PATHS, p) && !DOCUMENTATION.test(p))
    const listed = c !== null && placeCommit(commit, config.noteSections).kind === 'listed'

    if (c === null || !types.includes(c.type)) {
      // A merged one that is published anyway (a breaking marker), or changes nothing, loses nothing.
      if (stage === 'pull-request' || (!listed && shipped.length > 0)) refuse(c === null ? 'not-conventional' : 'unknown-type', shipped)
      continue
    }
    const claimsNote = KNOPE_LISTINGS.has(c.type) || config.noteSections.has(c.type) || c.breaking || c.breakingFooters.length > 0
    if (claimsNote) {
      if (stage === 'pull-request' && !shipsSomething(commit.paths)) refuse('ships-nothing', commit.paths)
      continue
    }
    if (isReleaseCommit(subject, commit.paths, config.releaseFiles)) continue
    const dropped = commit.paths.filter((p) => !silentTypeCovers(c.type, p))
    if (dropped.length > 0) refuse('drops-shipped-change', dropped)
  }
  return out
}

/** The type for a change that ships nothing: what all its test, CI or tooling paths are. */
function silentTypeFor(paths: readonly string[]): string {
  const work = paths.filter((p) => matches(NON_SHIPPING_PATHS, p))
  if (work.length > 0 && work.every((p) => matches(TEST_PATHS, p))) return 'test'
  if (work.length > 0 && work.every((p) => matches(CI_PATHS, p))) return 'ci'
  return 'chore'
}

function named(paths: readonly string[]): string {
  const shown = paths.slice(0, 3).map((p) => `\`${p}\``).join(', ')
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown
}

const USE_A_NOTE_TYPE =
  'Use `fix` or `feat` (or `security`, `privacy`, `perf`) if a user or self-hoster can notice the change; `refactor` or `style` if behaviour does not change.'

export function describeViolation(v: TypeViolation, noteSections: ReadonlyMap<string, string>): string {
  const head = `${v.sha.slice(0, 9)} "${v.subject}"`
  const types = `Types: ${commitTypes(noteSections).join(', ')}.`
  switch (v.why) {
    case 'drops-shipped-change':
      return (
        `${head}: this diff touches shipping code (${named(v.paths)}), and \`${v.type}\` leaves it out of the release notes and the version. ` +
        `${USE_A_NOTE_TYPE} If the path ships nothing, add it to NON_SHIPPING_PATHS in scripts/release/notes-scope.ts, with the reason.`
      )
    case 'ships-nothing':
      return (
        `${head}: this diff changes nothing that ships (${named(v.paths)}), so \`${v.type}\` claims a release note and a version bump it cannot have. ` +
        `Use \`${silentTypeFor(v.paths)}\`, without \`!\` or a BREAKING CHANGE footer.`
      )
    case 'unknown-type':
      return `${head}: \`${v.type}\` is not a commit type. If it names the area, it is a scope: \`fix(${v.type}): …\`. ${types}`
    case 'not-conventional':
      return `${head}: the title is not \`type(scope): description\` (the scope is optional). ${types}`
  }
}

/** Files whose environment variable names an operator sets: the surface a rename breaks. */
const CONFIG_FILES: readonly RegExp[] = [
  /(^|\/)\.env[^/]*\.example$/,
  /^deploy\/docker\/docker-compose[^/]*\.ya?ml$/,
  /^deploy\/ansible\/(.*\/)?templates\/(env|compose)\//,
  /^deploy\/ansible\/(.*\/)?templates\/[^/]*env[^/]*\.j2$/,
]

export function isConfigFile(path: string): boolean {
  return CONFIG_FILES.some((re) => re.test(path)) && !touchesOnlyNonShippingPaths([path])
}

/**
 * Names a config file defines or reads: `NAME=` (env files, `- NAME=` and `NAME:` compose
 * entries, commented-out examples included, because an example documents the name) and
 * `${NAME…}` interpolations. Three or more characters, upper snake case.
 */
export function configNames(content: string): Set<string> {
  const names = new Set<string>()
  for (const line of content.split('\n')) {
    const def = /^\s*(?:#\s*|-\s*)?["']?([A-Z][A-Z0-9_]{2,})["']?\s*[=:]/.exec(line)
    if (def) names.add(def[1])
    for (const ref of line.matchAll(/\$\{([A-Z][A-Z0-9_]{2,})/g)) names.add(ref[1])
  }
  return names
}

export interface ConfigSnapshot {
  /** path → content, for every config file at one ref. */
  files: ReadonlyMap<string, string>
}

/** A name the `from` config files had and the `to` ones do not, with the files that had it. */
export interface RemovedName {
  name: string
  files: readonly string[]
}

/**
 * Names present in any config file at `from` and in none at `to`. Pooled across files, so a
 * name that moved from one file to another is not removed. A rename is seen as the old name
 * removed, which is the point: the commit carrying it need not say `!`.
 */
export function removedConfigNames(from: ConfigSnapshot, to: ConfigSnapshot): RemovedName[] {
  const after = new Set<string>()
  for (const content of to.files.values()) for (const n of configNames(content)) after.add(n)
  const where = new Map<string, string[]>()
  for (const [path, content] of from.files) {
    for (const n of configNames(content)) if (!after.has(n)) where.set(n, [...(where.get(n) ?? []), path])
  }
  return [...where].sort(([a], [b]) => a.localeCompare(b)).map(([name, files]) => ({ name, files: files.sort() }))
}

export function renderConfigRemoved(removed: readonly RemovedName[], range: string): string {
  const lines = [
    '### Config names removed — confirm an upgrade note',
    '',
    `Environment variable names in the env examples, compose files and Ansible env templates in \`${range}\` that no longer appear there. ` +
      'A rename that no commit marks as breaking is only visible here: a self-hoster who does not rename the variable silently loses the feature. ' +
      'Each needs an upgrade note in the release, or a reason it needs none.',
    '',
  ]
  if (removed.length === 0) lines.push('_None._')
  else lines.push(...removed.map((r) => `- \`${r.name}\` (was in ${r.files.map((f) => `\`${f}\``).join(', ')})`))
  return lines.join('\n')
}

/** One changeset the rule asks for — and that `verify` then expects in the notes. */
export interface NoteEntry extends ListedEntry {
  sha: string
}

export function noteEntries(commits: readonly Commit[], noteSections: ReadonlyMap<string, string>): NoteEntry[] {
  const out: NoteEntry[] = []
  for (const commit of commits) {
    const placement = placeCommit(commit, noteSections)
    if (placement.kind !== 'listed') continue
    for (const entry of placement.entries) out.push({ ...entry, sha: commit.sha })
  }
  return out
}

/**
 * What knope 0.22.4 writes into CHANGELOG.md for a changeset whose summary line is
 * `# <description>`. knope takes the summary as the line with every leading `#` (and the
 * space after them) removed, and passes everything else through byte for byte: a leading
 * `-`, `*`, `>`, a backtick, `|`, `\`, `1.` and the rest all reach the bullet unchanged
 * (probed one by one against the real binary, #4193). A description that itself starts
 * with `#` — `#3729 rules 1–3 …` — would lose that `#`, so it is written `\#`: knope
 * keeps the backslash, and the bullet reads `#3729 …` wherever Markdown is rendered.
 * `verifyEntries` expects exactly this text, so both sides share this one function.
 */
export function changelogText(description: string): string {
  const text = description.trim()
  return text.startsWith('#') ? `\\${text}` : text
}

/** The changeset knope 0.22.4 reads: `default` is the single package's name. */
export function renderChangeset(e: NoteEntry): string {
  return `---\ndefault: ${e.type}\n---\n\n# ${changelogText(e.description)}\n`
}

/** knope lists changesets by file name, so the index keeps commit order in the notes. */
export function changesetFileName(e: NoteEntry, index: number): string {
  return `commit-${String(index).padStart(5, '0')}-${e.type}-${e.sha.slice(0, 12)}.md`
}

/**
 * Every expected entry must appear as a `- <description>` bullet under its
 * `### <section>` heading in the `## <version>` section knope wrote for the
 * release being prepared, exactly as many times as the rule asked for it: two
 * commits with the same description legitimately produce two identical bullets.
 * That section is located by version, not by position. Returns one
 * human-readable problem per violation.
 */
export function verifyEntries(changelog: string, version: string, entries: readonly NoteEntry[]): string[] {
  if (entries.length === 0) return []
  const lines = changelog.split('\n')
  const isHeading = (l: string): boolean => l === `## ${version}` || l.startsWith(`## ${version} `)
  const start = lines.findIndex(isHeading)
  if (start === -1) {
    return [`CHANGELOG.md has no "## ${version}" section, but ${entries.length} entr${entries.length === 1 ? 'y was' : 'ies were'} expected in it`]
  }
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '))
  const release = lines.slice(start + 1, end === -1 ? undefined : end)

  const bulletsBySection = new Map<string, string[]>()
  let heading: string | null = null
  for (const l of release) {
    if (l.startsWith('### ')) heading = l.slice(4).trim()
    else if (heading !== null && l.startsWith('- ')) {
      const list = bulletsBySection.get(heading) ?? []
      list.push(l.slice(2).trim())
      bulletsBySection.set(heading, list)
    }
  }

  const expected = new Map<string, NoteEntry[]>()
  for (const e of entries) {
    const key = `${e.section}\0${changelogText(e.description)}`
    expected.set(key, [...(expected.get(key) ?? []), e])
  }

  const problems: string[] = []
  for (const group of expected.values()) {
    const [e] = group
    const n = (bulletsBySection.get(e.section) ?? []).filter((b) => b === changelogText(e.description)).length
    if (n !== group.length) {
      const shas = group.map((g) => g.sha.slice(0, 9)).join(', ')
      problems.push(`${e.type} commit ${shas} "${e.description}" appears ${n}× under "### ${e.section}" in ${version} (expected exactly ${group.length})`)
    }
  }
  return problems
}

function gitLog(range: string, cwd: string = ROOT): Commit[] {
  return applyRetitles(rawGitLog(range, cwd), loadRetitles())
}

function rawGitLog(range: string, cwd: string = ROOT): Commit[] {
  // --no-renames: a file moved out of the product into tests/ is a product change.
  const r = Bun.spawnSync(['git', 'log', '--no-renames', '--name-only', '--format=%x01%H%x00%P%x00%B%x02', range], {
    cwd,
    stderr: 'pipe',
  })
  if (r.exitCode !== 0) throw new Error(`git log ${range} failed: ${r.stderr.toString().trim()}`)
  return r.stdout
    .toString()
    .split('\x01')
    .slice(1)
    .flatMap((record) => {
      const [header, paths = ''] = record.split('\x02')
      const [sha, parents, message] = header.split('\0')
      const commit: Commit = { sha, message: message.trim(), paths: paths.split('\n').filter(Boolean) }
      return isListableCommit(commit, parents.includes(' ')) ? [commit] : []
    })
}

/**
 * A merge commit whose subject is conventional counts, exactly as it did when
 * knope read commits: a branch merged as `feat: x` is that feature. Every other
 * merge is a `Merge pull request …` line, not a change anyone needs listed.
 */
export function isListableCommit(commit: Commit, isMerge: boolean): boolean {
  return !isMerge || parseMessage(commit.message) !== null
}

function gitOut(...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd: ROOT, stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString().trim()}`)
  return r.stdout.toString()
}

function configSnapshot(ref: string): ConfigSnapshot {
  const paths = gitOut('ls-tree', '-r', '--name-only', ref).split('\n').filter(isConfigFile)
  return { files: new Map(paths.map((p) => [p, gitOut('show', `${ref}:${p}`)])) }
}

function semver(json: string, where: string): string {
  const version = (JSON.parse(json) as { version?: unknown }).version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`${where} has no semver "version" (got ${JSON.stringify(version)})`)
  }
  return version
}

/**
 * The release HEAD is built on: the highest `v<semver>` tag reachable from it,
 * which is what knope builds on too. Platform tags (`v0.21.8-desktop`) are not
 * bare semver, so they do not count. This is not `v<package.json version>`: for a
 * few minutes after a release PR merges, main holds a version whose tag does not
 * exist yet, and the release workflow must not fail on that.
 */
function lastReleaseTag(): string {
  const r = Bun.spawnSync(['git', 'tag', '--merged', 'HEAD', '--list', 'v*'], { cwd: ROOT, stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`git tag --merged HEAD failed: ${r.stderr.toString().trim()}`)
  const tag = highestReleaseTag(r.stdout.toString().split('\n'))
  if (tag === null) throw new Error('no v<semver> release tag is reachable from HEAD')
  return tag
}

export function highestReleaseTag(tags: readonly string[]): string | null {
  const parts = (t: string): number[] => t.slice(1).split('.').map(Number)
  const newerFirst = (a: string, b: string): number => {
    const [x, y] = [parts(a), parts(b)]
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]
  }
  return tags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t)).sort(newerFirst)[0] ?? null
}

/**
 * The release before `version`: the highest bare `v<semver>` tag strictly below it. Not
 * `highestReleaseTag`: the tag for `version` itself exists by the time the client
 * releases run, and it must not be its own baseline.
 */
export function previousReleaseTag(tags: readonly string[], version: string): string | null {
  const core = (v: string): number[] => v.replace(/^v/, '').split('-')[0].split('.').map(Number)
  const [major, minor, patch] = core(version)
  const below = (t: string): boolean => {
    const [a, b, c] = core(t)
    return (a - major || b - minor || c - patch) < 0
  }
  return highestReleaseTag(tags.filter(below))
}

/**
 * The branch every release boundary must be reachable from. Releases are cut from `main`,
 * so a boundary that is not an ancestor of it was never part of the history being released.
 */
export const RELEASE_MAIN_REFS = ['refs/remotes/origin/main', 'refs/heads/main'] as const

/**
 * Fail unless `ref` is an ancestor of `main` (#3430). Release boundaries are read from local
 * tags, and a long-lived clone can hold tags the remote no longer has, or tags that share a
 * name with a real release and point at another commit (a version reset leaves both). Neither
 * shows up as an error: the log is simply taken from a commit that was never on `main`, and
 * the notes are wrong. Reachability from `main` is the one property that tells a good ref from
 * every such bad one, whatever its name. This never deletes or moves a ref: the operator's
 * local state is theirs to fix.
 */
export function assertOnMain(role: 'previous release' | 'release target', ref: string, cwd: string = ROOT, mainRefs: readonly string[] = RELEASE_MAIN_REFS): void {
  const run = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd, stderr: 'pipe' })
  const mainRef = mainRefs.find((m) => run('rev-parse', '-q', '--verify', m).exitCode === 0)
  if (mainRef === undefined) {
    throw new Error(
      `cannot check that the ${role} ${ref} is on main: none of ${mainRefs.join(', ')} exists in this clone. ` +
        'Run `git fetch origin main` (CI checks out with fetch-depth: 0, which fetches it).',
    )
  }
  const r = run('merge-base', '--is-ancestor', `${ref}^{commit}`, mainRef)
  if (r.exitCode === 0) return
  if (r.exitCode !== 1) throw new Error(`git merge-base --is-ancestor ${ref} ${mainRef} failed: ${r.stderr.toString().trim()}`)
  const sha = run('rev-parse', '--short', `${ref}^{commit}`).stdout.toString().trim()
  throw new Error(
    `the ${role} ${ref} (${sha}) is not an ancestor of ${mainRef}, so release notes taken from it would describe commits that were never on main. ` +
      'This clone holds a tag the remote does not have, or one that shares a name with a real release but points at another commit ' +
      '(typical of a clone made before the version reset). Refresh the tags: `git fetch --force --prune --prune-tags origin` ' +
      `(--force is what moves a tag that points at the wrong commit), then re-run. If ${ref} is a ref you made on purpose, it cannot be a release boundary. ` +
      'Nothing was deleted or moved.',
  )
}

/**
 * The commits of the release `version`: from the release before it to `toRef`, which
 * defaults to the `v<version>` tag (the client releases check that tag out) or, when it
 * does not exist yet, HEAD. Newest first, like `gitLog`. Both ends must be reachable from
 * `main` (`assertOnMain`); the failure names the offending ref.
 */
export function releaseCommits(version: string, toRef?: string, cwd: string = ROOT, mainRefs: readonly string[] = RELEASE_MAIN_REFS): Commit[] {
  const git = (...args: string[]): string => {
    const r = Bun.spawnSync(['git', ...args], { cwd, stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString().trim()}`)
    return r.stdout.toString()
  }
  const previous = previousReleaseTag(git('tag', '--list', 'v*').split('\n'), version)
  if (previous === null) throw new Error(`no v<semver> release tag below ${version}: nothing to take the release notes from`)
  const target = toRef ?? (Bun.spawnSync(['git', 'rev-parse', '-q', '--verify', `refs/tags/v${version}`], { cwd }).exitCode === 0 ? `v${version}` : 'HEAD')
  assertOnMain('previous release', previous, cwd, mainRefs)
  assertOnMain('release target', target, cwd, mainRefs)
  return gitLog(`${previous}..${target}`, cwd)
}

/**
 * What a pull request will leave on main, as one commit. This repository squash-merges with
 * the PR title as the subject and the PR body as the body (repo setting, `PR_TITLE`/`PR_BODY`),
 * so the commit messages on the branch never land: the title and body are the message
 * `check` will judge on main, and the diff against the merge base is its path list. Judging the
 * branch's own commits instead would flag intermediate commits that are squashed away and pass
 * a title the branch commits never mention.
 */
export function landingCommit(sha: string, title: string, body: string, paths: readonly string[]): Commit {
  const text = body.trim()
  return { sha, message: text === '' ? title.trim() : `${title.trim()}\n\n${text}`, paths: [...paths] }
}

/**
 * The gate of `check`, applied before the merge, while the author can still edit the title
 * (#3424). It cannot pass vacuously: it throws, instead of returning no violations, when it
 * has nothing to judge (no merge base, no commits or changed paths in `<merge-base>..<head>`,
 * an empty title), so a shallow clone or a bad ref is a red job.
 */
export function pullRequestViolations(
  base: string,
  head: string,
  title: string,
  body: string,
  config: GateConfig,
  cwd: string = ROOT,
): { range: string; violations: TypeViolation[] } {
  const git = (...args: string[]): string => {
    const r = Bun.spawnSync(['git', ...args], { cwd, stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString().trim()}`)
    return r.stdout.toString().trim()
  }
  const mergeBase = git('merge-base', base, head)
  const range = `${mergeBase.slice(0, 9)}..${head}`
  if (title.trim() === '') throw new Error('the pull request has no title, so there is no commit message to judge')
  if (Number(git('rev-list', '--count', `${mergeBase}..${head}`)) === 0) {
    throw new Error(`${range} holds no commits: nothing to judge, and a check that judges nothing must not pass. Is the checkout shallow, or is ${head} already on ${base}?`)
  }
  // --no-renames, as in `gitLog`: a file moved out of the product is a product change.
  const paths = git('diff', '--no-renames', '--name-only', mergeBase, head).split('\n').filter(Boolean)
  if (paths.length === 0) throw new Error(`${range} changes no files: nothing to judge, and a check that judges nothing must not pass.`)
  const landing = landingCommit(git('rev-parse', head), title, body, paths)
  return { range, violations: typeViolations([landing], config, 'pull-request') }
}

/** The version PrepareRelease just bumped the working tree to. */
function preparedVersion(): string {
  return semver(readFileSync(join(ROOT, 'package.json'), 'utf8'), 'package.json')
}

function main(): void {
  const [command, fromArg, to = 'HEAD'] = process.argv.slice(2)
  const usage = (): never => {
    console.error(
      'usage: bun scripts/release/notes-scope.ts excluded <from-ref> [<to-ref>]\n' +
        '       bun scripts/release/notes-scope.ts check|changesets|verify|admitted|config-removed [<from-ref> [<to-ref>]]\n' +
        '       PR_TITLE=… PR_BODY_FILE=… bun scripts/release/notes-scope.ts check-pr <base-ref> [<head-ref>]\n' +
        '       bun scripts/release/notes-scope.ts last-tag\n' +
        '       bun scripts/release/notes-scope.ts surface-notes <api|desktop|android|ios> <version> [<to-ref>]\n' +
        '       bun scripts/release/notes-scope.ts updater-notes <version> [<to-ref>]',
    )
    process.exit(2)
  }
  const noteSections = loadNoteSections()
  const gate: GateConfig = { noteSections, releaseFiles: loadReleaseFiles() }
  const report = (violations: readonly TypeViolation[]): void => {
    for (const v of violations) console.error(`::error title=Release notes scope violation::release notes: ${describeViolation(v, noteSections)}`)
  }

  if (command === 'excluded') {
    if (!fromArg) usage()
    const range = `${fromArg}..${to}`
    console.log(renderExcluded(excludedCommits(gitLog(range), noteSections), range, noteSections))
  } else if (command === 'config-removed') {
    const from = fromArg ?? lastReleaseTag()
    console.log(renderConfigRemoved(removedConfigNames(configSnapshot(from), configSnapshot(to)), `${from}..${to}`))
  } else if (command === 'check-pr') {
    if (!fromArg) usage()
    const title = process.env.PR_TITLE ?? ''
    const bodyFile = process.env.PR_BODY_FILE
    if (!bodyFile) throw new Error('PR_BODY_FILE must name the file holding the pull request description (empty if it has none)')
    const { range, violations } = pullRequestViolations(fromArg, to, title, readFileSync(bodyFile, 'utf8'), gate)
    if (violations.length > 0) {
      report(violations)
      console.error(
        `This pull request would merge as "${title.trim()}", and that title does not fit what ${range} changes. ` +
          'Squash merging uses the PR title as the commit message, so edit the title now: ' +
          'once it is on main the message cannot change and only a `[package.retitled_commits]` entry in knope.toml can correct it.',
      )
      process.exit(1)
    }
    console.log(`"${title.trim()}" has a type that fits what it changes (${range}).`)
  } else if (command === 'last-tag') {
    console.log(lastReleaseTag())
  } else if (command === 'surface-notes' || command === 'updater-notes') {
    const [surface, version, toRef] = command === 'updater-notes' ? ['desktop', ...process.argv.slice(3)] : process.argv.slice(3)
    if (!SURFACES.includes(surface as Surface) || !version || !/^\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/.test(version)) usage()
    const entries = attributedEntries(releaseCommits(version, toRef).reverse(), noteSections)
    const url = `https://github.com/${process.env.GITHUB_REPOSITORY ?? 'Llamenos-Hotline/llamenos-platform'}/releases/tag/v${version}`
    console.log(command === 'updater-notes' ? renderUpdaterNotes(entries, url) : renderSurfaceNotes(entries, surface as Surface, url))
  } else if (command === 'check' || command === 'changesets' || command === 'verify' || command === 'admitted') {
    const from = fromArg ?? lastReleaseTag()
    const range = `${from}..${to}`
    // Fail closed before any changeset is written: a change the notes would drop silently
    // stops the release PR instead (#3424).
    const violations = command === 'verify' || command === 'admitted' ? [] : typeViolations(gitLog(range), gate, 'merged')
    if (violations.length > 0) {
      report(violations)
      console.error(
        `${violations.length} commit${violations.length === 1 ? '' : 's'} in ${range} would be dropped from the notes by accident. ` +
          'The message is immutable: correct its type in `[package.retitled_commits]` in knope.toml; see scripts/release/notes-scope.ts.',
      )
      process.exit(1)
    }
    if (command === 'check') {
      console.log(`No commit in ${range} would drop a shipped change from the release notes.`)
      process.exit(0)
    }
    // git log is newest-first; the changeset file names fix the order in the notes.
    const entries = noteEntries(gitLog(range).reverse(), noteSections)
    if (command === 'admitted') {
      console.log(entries.length)
    } else if (command === 'changesets') {
      const dir = join(ROOT, '.changeset')
      if (entries.length > 0) mkdirSync(dir, { recursive: true })
      entries.forEach((e, index) => {
        const file = join(dir, changesetFileName(e, index))
        writeFileSync(file, renderChangeset(e))
        console.log(`${e.section}: ${e.description} (${e.sha.slice(0, 9)}) → ${file}`)
      })
      console.log(`${entries.length} changeset(s) written for ${range}.`)
    } else {
      const problems = verifyEntries(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), preparedVersion(), entries)
      if (problems.length > 0) {
        for (const p of problems) console.error(`::error::release notes: ${p}`)
        console.error(
          `${problems.length} release-note entr${problems.length === 1 ? 'y is' : 'ies are'} missing or duplicated in CHANGELOG.md. ` +
            'A self-hoster decides whether to upgrade from these notes — the release must not go out without them. ' +
            'See scripts/release/notes-scope.ts for how the notes are built.',
        )
        process.exit(1)
      }
      console.log(`All ${entries.length} release-note entr${entries.length === 1 ? 'y is' : 'ies are'} in CHANGELOG.md exactly as expected (${range}).`)
    }
  } else {
    usage()
  }
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // `%0A` is a line break inside a workflow annotation; a bare one would end it.
    console.error(`::error title=Release notes scope did not run::${reason.replaceAll('%', '%25').replaceAll('\n', '%0A')}`)
    process.exit(2)
  }
}
