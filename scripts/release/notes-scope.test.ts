// @suite: repo
/**
 * Rails for scripts/release/notes-scope.ts and the knope.toml tables it reads:
 * user-facing release notes contain only end-user-relevant changes, by commit
 * type and then the paths a commit touched (#3496). The scope decides nothing.
 *
 *   bun test scripts/release/notes-scope.test.ts
 *
 * The defect these exist for: release 0.21.x listed `feat(fleet): pr-why …`
 * under "### Features" and four fleet/board/test-infra fixes under "### Fixes"
 * (#2472, #2481, #2482, #2477, #2487, #2473, #2488).
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type AttributedEntry,
  assertOnMain,
  attributedEntries,
  attributeSurfaces,
  changesetFileName,
  type Commit,
  excludedCommits,
  highestReleaseTag,
  isListableCommit,
  loadNoteSections,
  loadReleaseFiles,
  loadRetitles,
  applyRetitles,
  commitTypes,
  type GateStage,
  shipsSomething,
  typeViolations,
  configNames,
  describeViolation,
  isConfigFile,
  landingCommit,
  pullRequestViolations,
  removedConfigNames,
  renderConfigRemoved,
  MAX_LISTED_OTHER_TYPES,
  MAX_UPDATER_NOTES_CHARS,
  noteEntries,
  parseMessage,
  parseSubject,
  placeCommit,
  previousReleaseTag,
  releaseCommits,
  changelogText,
  renderChangeset,
  renderExcluded,
  renderSurfaceNotes,
  renderUpdaterNotes,
  type Surface,
  SURFACES,
  touchesOnlyNonShippingPaths,
  verifyEntries,
} from './notes-scope'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const sections = loadNoteSections()
const gate = { noteSections: sections, releaseFiles: loadReleaseFiles() }

const SHIPPING = ['apps/worker/services/settings.ts']
/** `why` for each violation of one commit at one stage; `[]` is a pass. */
const refused = (message: string, paths: readonly string[] = SHIPPING, stage: GateStage = 'pull-request'): string[] =>
  typeViolations([commit(message, paths)], gate, stage).map((v) => v.why)
const commit = (message: string, paths: readonly string[] = SHIPPING, sha = 'a'.repeat(40)): Commit => ({ sha, message, paths })
const kindOf = (message: string, paths?: readonly string[]): string => {
  const p = placeCommit(commit(message, paths), sections)
  return p.kind === 'excluded' ? `excluded:${p.reason}` : p.kind
}
/** The `[type, section, description]` of each bullet a listed commit produces. */
const listedAs = (message: string, paths?: readonly string[]): string[][] => {
  const p = placeCommit(commit(message, paths), sections)
  if (p.kind !== 'listed') throw new Error(`${message} was excluded: ${p.reason}`)
  return p.entries.map((e) => [e.type, e.section, e.description])
}

describe('the commit types', () => {
  // @commitlint/config-conventional's 11 types, plus the two deviations the operator accepted.
  test('the list is pinned: adding a type is a deliberate edit here and in knope.toml', () => {
    expect(commitTypes(sections)).toEqual([
      'build', 'chore', 'ci', 'docs', 'feat', 'fix', 'perf', 'privacy', 'refactor', 'revert', 'security', 'style', 'test',
    ])
  })

  test('knope.toml keeps no list of scopes', () => {
    const toml = Bun.TOML.parse(readFileSync(join(import.meta.dir, '..', '..', 'knope.toml'), 'utf8')) as { package: Record<string, unknown> }
    expect(Object.keys(toml.package).filter((k) => /scopes/.test(k))).toEqual([])
  })

  // Product, former tooling, multi, unknown, mixed case and none: the same verdict for each.
  test.each(['(worker)', '(fleet)', '(ci)', '(infra)', '(phone)', '(users)', '(worker,newscope)', '(iOS)', ''])(
    'the scope %j never changes where a commit lands',
    (scope) => {
      expect(kindOf(`fix${scope}: x`)).toBe('listed')
      expect(kindOf(`feat${scope}: x`)).toBe('listed')
      expect(kindOf(`chore${scope}: x`)).toBe('excluded:type')
      expect(kindOf(`fix${scope}: x`, ['orchestrator/src/x.ts'])).toBe('excluded:non-shipping-paths')
      expect(refused(`fix${scope}: x`)).toEqual([])
    },
  )
})

describe('parseSubject', () => {
  test('scoped, unscoped, breaking and non-conventional subjects', () => {
    expect(parseSubject('feat(fleet): pr-why verdicts (#2472)')).toEqual({
      type: 'feat', scope: 'fleet', breaking: false, description: 'pr-why verdicts (#2472)',
    })
    expect(parseSubject('fix: org move (#1220)')?.scope).toBeNull()
    expect(parseSubject('feat!: remove demo mode (#1651)')).toMatchObject({ scope: null, breaking: true })
    expect(parseSubject('fix(desktop,worker): multi')?.scope).toBe('desktop,worker')
    expect(parseSubject('fix mechanical five (#1969)')).toBeNull()
    expect(parseSubject('a11y(worker): x')?.type).toBe('a11y')
  })

  // Each of these is what knope 0.22.4 did with the same subject.
  test('a space after the colon is optional, the type is case-insensitive, a space before it is not allowed', () => {
    expect(parseSubject('fix:no space')).toMatchObject({ type: 'fix', description: 'no space' })
    expect(parseSubject('FIX: upper')?.type).toBe('fix')
    expect(parseSubject('Feat(x): title')?.type).toBe('feat')
    expect(parseSubject('fix : spaced')).toBeNull()
  })
})

// Footer cases taken one-for-one from running knope 0.22.4 on these messages.
describe('parseMessage — BREAKING CHANGE footers', () => {
  const footers = (message: string): readonly string[] | undefined => parseMessage(message)?.breakingFooters

  test('a footer after a blank line, in either spelling, and with the hash separator', () => {
    expect(footers('fix: x\n\nsome body\n\nBREAKING CHANGE: the text')).toEqual(['the text'])
    expect(footers('fix: x\n\nBREAKING-CHANGE: hyphen')).toEqual(['hyphen'])
    expect(footers('fix: x\n\nprose\n\nBREAKING CHANGE #55')).toEqual(['55'])
  })

  test('among other footers, which end its value', () => {
    expect(footers('fix: x\n\nprose\n\nRefs: #1\nBREAKING CHANGE: after-refs')).toEqual(['after-refs'])
    expect(footers('fix: x\n\nBREAKING CHANGE: before\nCo-Authored-By: a <a@b>')).toEqual(['before'])
    expect(footers('fix: x\n\nBREAKING CHANGE: one\nBREAKING CHANGE: two')).toEqual(['one', 'two'])
    expect(footers('fix: x\n\nCloses #9\n\nprose\n\nBREAKING CHANGE: later')).toEqual(['later'])
    expect(footers('fix: x\n\nNote that this is: fine\n\nBREAKING CHANGE: later')).toEqual(['later'])
  })

  test('a multi-line footer becomes one line, because it is one bullet', () => {
    expect(footers('fix: x\n\nBREAKING CHANGE: first\nsecond')).toEqual(['first second'])
    expect(footers('fix: x\n\nBREAKING CHANGE: first\n\nsecond para')).toEqual(['first second para'])
  })

  test('not a footer: mid-paragraph, wrong case, indented', () => {
    expect(footers('fix: x\n\nprose\nBREAKING CHANGE: inline\nmore')).toEqual([])
    expect(footers('fix: x\n\nbreaking change: lower')).toEqual([])
    expect(footers('fix: x\n\nBreaking Change: mixed')).toEqual([])
    expect(footers('fix: x\n\n  BREAKING CHANGE: indented')).toEqual([])
  })

  test('a subject not followed by a blank line is not a conventional commit', () => {
    expect(parseMessage('fix: x\nBREAKING CHANGE: y')).toBeNull()
  })

  test('CRLF line endings are read like LF', () => {
    expect(footers('fix: x\r\n\r\nBREAKING CHANGE: y\r\n')).toEqual(['y'])
  })
})

describe('placeCommit — the type allowlist', () => {
  test('feat, fix and any breaking change under a product scope, or none, are listed', () => {
    expect(kindOf('feat(ios): x')).toBe('listed')
    expect(kindOf('fix(ios): x')).toBe('listed')
    expect(kindOf('fix: x')).toBe('listed')
    expect(kindOf('refactor(ios)!: x')).toBe('listed')
    expect(kindOf('security(crypto)!: drop v1 envelopes')).toBe('listed')
  })

  test.each(['test', 'ci', 'chore', 'build', 'docs', 'refactor', 'style', 'revert', 'wip', 'bugfix'])(
    '%s is excluded whatever its scope',
    (type) => {
      expect(kindOf(`${type}(worker): x`)).toBe('excluded:type')
      expect(kindOf(`${type}(ios): x`)).toBe('excluded:type')
      expect(kindOf(`${type}: x`)).toBe('excluded:type')
      expect(kindOf(`${type}(fleet): x`)).toBe('excluded:type')
      expect(sections.has(type)).toBe(false)
    },
  )

  test('the cases from the 2026-11-08 ruling', () => {
    expect(kindOf('test(ios): x', ['apps/ios/Tests/UI/FooTests.swift'])).toBe('excluded:type')
    expect(kindOf('ci: tier the iOS gate (#1272)', ['.github/workflows/ci.yml'])).toBe('excluded:type')
    expect(kindOf('chore(worker): bump', ['apps/worker/package.json'])).toBe('excluded:type')
    expect(kindOf('docs(release): runbooks', ['docs/runbooks/x.md'])).toBe('excluded:type')
    expect(kindOf('security: harden the relay', ['apps/worker/lib/relay.ts'])).toBe('listed')
  })

  // #3423: `privacy(...)` is a type for changes users feel directly, and it
  // never reached the notes until it was opted in beside `security`.
  test('privacy is a release-note type: listed under Privacy, left out only by paths', () => {
    const CLIENT_PATHS = ['apps/android/app/src/main/kotlin/org/llamenos/hotline/ui/Clipboard.kt', 'apps/desktop/src/lib.rs']
    expect(kindOf('privacy(clients): every clipboard write is sensitive, local-only and expiring (#3175)', CLIENT_PATHS)).toBe('listed')
    expect(listedAs('privacy(clients): keyboard/IME learning and dictation (#3221)', CLIENT_PATHS)).toEqual([
      ['privacy', 'Privacy', 'keyboard/IME learning and dictation (#3221)'],
    ])
    expect(kindOf('privacy(fleet): x', ['orchestrator/src/y.ts'])).toBe('excluded:non-shipping-paths')
    expect(kindOf('privacy(clients): harden the test harness', ['tests/helpers.ts'])).toBe('excluded:non-shipping-paths')
  })

  test('a non-conventional subject is excluded, not an error', () => {
    expect(kindOf('fix mechanical five (#1969)')).toBe('excluded:type')
  })

})

/**
 * One place: the extra types come only from `extra_changelog_sections`. Proved
 * with a config that drops perf and adds a type no code has heard of — a list
 * hardcoded anywhere in the script fails one of the two directions.
 */
describe('the extra types are configuration', () => {
  const toml = join(tmpDir('notes-scope-'), 'knope.toml')
  writeFileSync(toml, '[package]\nextra_changelog_sections = [{ name = "Accessibility", types = ["a11y"] }]\n')
  const customSections = loadNoteSections(toml)
  const place = (subject: string) => placeCommit(commit(subject), customSections)

  test('a type added to knope.toml is listed under the section it names, with no code change', () => {
    expect(place('a11y(worker): larger hit targets')).toEqual({
      kind: 'listed',
      entries: [{ type: 'a11y', section: 'Accessibility', description: 'larger hit targets' }],
    })
  })

  test('a type removed from knope.toml is excluded like any other', () => {
    expect(place('perf(worker): faster')).toEqual({ kind: 'excluded', reason: 'type', type: 'perf' })
    expect(place('security(worker): patched')).toMatchObject({ kind: 'excluded', reason: 'type' })
  })
})

// What each commit produces is what knope produced from it (0.22.4). The
// changeset types carry the version bump, so a wrong one here is a wrong release.
describe('placeCommit — the changesets a commit produces', () => {
  test('feat is minor, fix is patch, under the headings knope gives them', () => {
    expect(listedAs('feat(ios): a')).toEqual([['minor', 'Features', 'a']])
    expect(listedAs('fix(ios): a')).toEqual([['patch', 'Fixes', 'a']])
  })

  test('opted-in types keep their own type, which is a patch bump', () => {
    expect(listedAs('security(worker): a')).toEqual([['security', 'Security', 'a']])
    expect(listedAs('perf: a')).toEqual([['perf', 'Performance', 'a']])
  })

  test('a bang is one major entry and nothing else, whatever the type', () => {
    expect(listedAs('feat(ios)!: a')).toEqual([['major', 'Breaking Changes', 'a']])
    expect(listedAs('fix!: a')).toEqual([['major', 'Breaking Changes', 'a']])
    expect(listedAs('refactor(ios)!: a')).toEqual([['major', 'Breaking Changes', 'a']])
    expect(listedAs('security(crypto)!: a')).toEqual([['major', 'Breaking Changes', 'a']])
  })

  test('a footer adds a major entry with its own text, beside the usual entry', () => {
    expect(listedAs('fix(worker): a\n\nBREAKING CHANGE: b')).toEqual([
      ['major', 'Breaking Changes', 'b'],
      ['patch', 'Fixes', 'a'],
    ])
    expect(listedAs('feat(worker)!: a\n\nBREAKING CHANGE: b')).toEqual([
      ['major', 'Breaking Changes', 'b'],
      ['minor', 'Features', 'a'],
    ])
  })

  test('a footer admits a type that is otherwise out, with only the footer listed', () => {
    expect(listedAs('chore(worker): a\n\nBREAKING CHANGE: b')).toEqual([['major', 'Breaking Changes', 'b']])
  })

  test('two footers are two entries', () => {
    expect(listedAs('chore(worker): a\n\nBREAKING CHANGE: b\nBREAKING CHANGE: c').map((e) => e[2])).toEqual(['b', 'c'])
  })

  test('a footer does not get past the path check', () => {
    expect(kindOf('fix(fleet): a\n\nBREAKING CHANGE: b', ['orchestrator/src/x.ts'])).toBe('excluded:non-shipping-paths')
    expect(kindOf('ci: a\n\nBREAKING CHANGE: b', ['.github/workflows/ci.yml'])).toBe('excluded:non-shipping-paths')
  })
})

describe('placeCommit — test work under a product scope', () => {
  test('perf(ios) touching only XCUITest files is excluded', () => {
    expect(kindOf('perf(ios): parallelize XCUITests', ['apps/ios/Tests/UI/Helpers/BaseUITest.swift'])).toBe('excluded:non-shipping-paths')
  })

  // The real commit, whose paths reach past the test tree: a rule that only
  // looked for test files would have put this in the notes.
  test('the real perf(ios) commit 9bcdf2d32 is excluded', () => {
    expect(
      kindOf('perf(ios): parallelize XCUITests with per-hub isolation (4 workers) (#141)', [
        '.github/workflows/ci.yml',
        'apps/ios/Tests/UI/Helpers/BaseUITest.swift',
        'apps/ios/project.yml',
        'scripts/ios-build.sh',
      ]),
    ).toBe('excluded:non-shipping-paths')
  })

  test('perf(worker) touching apps/worker/services is included', () => {
    expect(kindOf('perf(worker): cache getRoles()', ['apps/worker/services/settings.ts'])).toBe('listed')
  })

  test('one shipping path is enough, alongside any number of tests', () => {
    expect(
      kindOf('security(worker): reject oversized bodies', [
        'apps/worker/__tests__/unit/limits.test.ts',
        'tests/steps/limits-steps.ts',
        'apps/worker/middleware/limits.ts',
      ]),
    ).toBe('listed')
  })

  test('an unscoped security commit is subject to the same path check', () => {
    expect(kindOf('security: harden the test harness', ['tests/helpers.ts'])).toBe('excluded:non-shipping-paths')
    expect(kindOf('security: pad payloads', ['packages/crypto/src/hpke.rs'])).toBe('listed')
  })

  test('a commit with no changed paths is not called test-only', () => {
    expect(touchesOnlyNonShippingPaths([])).toBe(false)
    expect(kindOf('security(worker): x', [])).toBe('listed')
  })

  // The hole the 2026-11-08 ruling closed: 85 of 1,266 historical feat/fix
  // commits were test, CI or test-tooling work under a product scope.
  test('feat, fix and breaking commits are subject to the path check too', () => {
    expect(kindOf('fix(ios): flaky XCUITest', ['apps/ios/Tests/UI/FooTests.swift'])).toBe('excluded:non-shipping-paths')
    expect(kindOf('feat(android): test helper', ['apps/android/app/src/androidTest/java/X.kt'])).toBe('excluded:non-shipping-paths')
    expect(kindOf('test(ios)!: new harness', ['apps/ios/Tests/UI/FooTests.swift'])).toBe('excluded:non-shipping-paths')
  })

  test('feat and fix touching something that ships are listed', () => {
    expect(kindOf('fix(worker): x', ['apps/worker/services/settings.ts'])).toBe('listed')
    expect(kindOf('fix(ios): x', ['apps/ios/Tests/UI/FooTests.swift', 'apps/ios/Sources/App/Foo.swift'])).toBe('listed')
  })

  test.each([
    'apps/ios/Tests/UI/Helpers/BaseUITest.swift',
    'apps/ios/Tests/Unit/CryptoServiceTests.swift',
    'apps/android/app/src/test/java/org/llamenos/FooTest.kt',
    'apps/android/app/src/androidTest/java/org/llamenos/FooTest.kt',
    'apps/worker/__tests__/unit/foo.test.ts',
    'apps/worker/lib/auth.test.ts',
    'signal-notifier/src/routes.test.ts',
    'src/client/components/__tests__/x.test.tsx',
    'packages/test-specs/features/core/notes.feature',
    'packages/crypto/tests/fixtures/vectors.json',
    'deploy/docker/tests/telephony/run.sh',
    'tests/steps/notes/note-steps.ts',
    'playwright.config.ts',
    'vitest.unit.config.ts',
    '.github/workflows/ci.yml',
    'scripts/ci/mac-runner-disk-guard.sh',
    'scripts/test-ios.sh',
    'scripts/ios-build.sh',
    'apps/ios/scripts/ui-tests.py',
    'apps/ios/project.yml',
    'orchestrator/src/ci.ts',
    'scripts/check-ecies-active.sh',
    'scripts/check-migration-order.ts',
    'scripts/lib/git-ancestry.ts',
    'deploy/ansible/ci-guards/consumed-env.toml',
    'deploy/ansible/scripts/run-ci-guards.py',
    'apps/android/app/src/debug/res/xml/network_security_config.xml',
    'packages/crypto/benches/hpke.rs',
    '.gitleaks.toml',
    'eslint.config.js',
    'apps/ios/Gemfile.lock',
    'apps/android/Gemfile',
    'scripts/prepush.ts',
    'scripts/prepush.test.ts',
  ])('%s does not ship', (path) => {
    expect(touchesOnlyNonShippingPaths([path])).toBe(true)
  })

  test.each([
    'apps/worker/services/settings.ts',
    'apps/worker/routes/test-reset-helpers.ts',
    'apps/ios/Sources/Services/CryptoService.swift',
    'apps/ios/Sources/App/Info.plist',
    // A near-miss of the Fastlane Gemfile exemption: the pattern is anchored to the
    // exact four paths, so a file that merely starts like one still ships.
    'apps/ios/Gemfile.lock.swift',
    // A near-miss of the pre-push command: anchored, so a neighbour or a nested file ships.
    'scripts/prepushX.ts',
    'scripts/sub/prepush.ts',
    'apps/android/app/src/main/java/org/llamenos/ApiService.kt',
    'apps/desktop/src/crypto.rs',
    'src/client/routes/notes.tsx',
    'packages/crypto/src/hpke.rs',
    'packages/protocol/schemas/notes.ts',
    'sip-bridge/src/client-factory.ts',
    'signal-notifier/src/routes.ts',
    'deploy/docker/docker-compose.yml',
    'deploy/ansible/roles/llamenos-caddy/templates/caddy.j2',
    'drizzle/0042_add_column.sql',
    // Scripts that reach a deployment: a fix in one of these is a real fix.
    'scripts/run-migrations.ts',
    'scripts/lib/migration-statements.ts',
    'scripts/check-migration-safety.ts',
    'deploy/ansible/scripts/check-required-env.py',
    'scripts/verify-runtime.ts',
    'scripts/provider-ref.ts',
    'scripts/lib/server-hash-keys.sh',
    'scripts/bootstrap-admin.ts',
    'scripts/inject-cert-pins.ts',
    'scripts/generate-update-manifest.sh',
    'scripts/verify-build.sh',
    'scripts/iso-builder/build.sh',
    'packages/crypto/scripts/build-server.sh',
    'packages/crypto/scripts/build-mobile.sh',
  ])('%s ships', (path) => {
    expect(touchesOnlyNonShippingPaths([path])).toBe(false)
  })
})

describe('excludedCommits — what the release PR body lists', () => {
  const commits: Commit[] = [
    commit('feat(fleet): llamenos-fleet pr-why <pr> — named verdicts (#2472)', ['orchestrator/src/x.ts'], 'a'.repeat(40)),
    commit('fix(db): notes always have a hub (#2464) (#2485)', ['apps/worker/db/x.ts'], 'b'.repeat(40)),
    commit('chore(deps): add a post-quantum library (#3079)', ['bun.lock', 'package.json'], 'c'.repeat(40)),
    commit('refactor(worker): split SettingsService (#2926)', ['apps/worker/services/settings.ts'], 'd'.repeat(40)),
    commit('test(worker): not a changelog type (#2561)', ['apps/worker/__tests__/x.test.ts'], 'e'.repeat(40)),
    commit('fix: unscoped whole-product (#1220)', ['apps/worker/x.ts'], 'f'.repeat(40)),
    commit('security(fleet): token scope (#1)', ['orchestrator/src/y.ts'], '1'.repeat(40)),
    commit('perf(ci): tier the iOS gate (#1272)', ['.github/workflows/ci.yml'], '2'.repeat(40)),
    commit('security(worker): upgrade hono (#922)', ['apps/worker/package.json'], '3'.repeat(40)),
    commit('perf(ios): parallelize XCUITests (#141)', ['apps/ios/Tests/UI/x.swift'], '4'.repeat(40)),
    commit('fix mechanical five (#1969)', ['apps/worker/x.ts'], '5'.repeat(40)),
    commit('fix(ios): flaky XCUITest (#6)', ['apps/ios/Tests/UI/x.swift'], '6'.repeat(40)),
  ]
  const excluded = excludedCommits(commits, sections)
  const md = renderExcluded(excluded, 'v0.21.7..HEAD', sections)
  const at = (text: string): number => {
    const i = md.indexOf(text)
    expect([text, i > -1]).toEqual([text, true])
    return i
  }

  test('lists everything the rule drops, each with its reason, and nothing it keeps', () => {
    expect(excluded.map((e) => [e.sha[0], e.reason])).toEqual([
      ['a', 'non-shipping-paths'],
      ['c', 'type'],
      ['d', 'type'],
      ['e', 'type'],
      ['1', 'non-shipping-paths'],
      ['2', 'non-shipping-paths'],
      ['4', 'non-shipping-paths'],
      ['5', 'type'],
      ['6', 'non-shipping-paths'],
    ])
  })

  test('a left-out feat/fix is listed visibly too, with its reason', () => {
    expect(md).toContain('- tests/CI/tooling only — fix(ios): flaky XCUITest (#6)')
    expect(at('fix(ios): flaky XCUITest')).toBeGreaterThan(at('**Nothing in them ships:**'))
    expect(at('fix(ios): flaky XCUITest')).toBeLessThan(at('<details>'))
  })

  test('the subject is listed, not the whole message', () => {
    const [e] = excludedCommits([commit('chore: a\n\nlong body text')], sections)
    expect(e.subject).toBe('chore: a')
  })

  test('renders left-out security/perf commits first, whichever check dropped them', () => {
    expect(md).toContain('- tests/CI/tooling only — feat(fleet): llamenos-fleet pr-why')
    expect(md).toContain('(aaaaaaaaa)')
    const flagged = at('**Security / Performance commits left out')
    const product = at('**Changed shipped files under a type that publishes nothing')
    expect(at('security(fleet): token scope')).toBeGreaterThan(flagged)
    expect(at('security(fleet): token scope')).toBeLessThan(product)
    expect(at('tests/CI/tooling only — perf(ios): parallelize XCUITests')).toBeGreaterThan(flagged)
    expect(at('tests/CI/tooling only — perf(ios): parallelize XCUITests')).toBeLessThan(product)
    expect(at('feat(fleet)')).toBeGreaterThan(product)
  })

  // The type now decides alone, so a drop that touched the product must not be folded away.
  test('a type that publishes nothing over shipped files is listed in the open', () => {
    for (const subject of ['chore(deps): add a post-quantum library', 'refactor(worker): split SettingsService', 'fix mechanical five']) {
      expect(at(subject)).toBeGreaterThan(at('**Changed shipped files under a type that publishes nothing'))
      expect(at(subject)).toBeLessThan(at('<details>'))
    }
  })

  test('other types go in a collapsed block, so they are listed but do not bury the review', () => {
    const details = at('<details><summary>Not a release-note type (1)</summary>')
    expect(details).toBeGreaterThan(at('feat(fleet)'))
    expect(at('test(worker): not a changelog type')).toBeGreaterThan(details)
    expect(md.trimEnd().endsWith('</details>')).toBe(true)
  })

  test.each([
    ['the collapsed tier', ['tests/x.ts']],
    ['the shipped-files tier', ['apps/worker/x.ts']],
  ])('the only output is a stated cut, never a silent one, when %s overflows', (_tier, paths) => {
    const chores = Array.from({ length: MAX_LISTED_OTHER_TYPES + 3 }, (_, i) => commit(`chore: bump ${i}`, paths, `${i}`.padEnd(40, '0')))
    const out = renderExcluded(excludedCommits(chores, sections), 'v0.19.18..v0.19.19', sections)
    expect(out).toContain('- …and 3 more: `git log --no-merges v0.19.18..v0.19.19`')
    expect(out).toContain(`chore: bump ${MAX_LISTED_OTHER_TYPES - 1} `)
    expect(out).not.toContain(`chore: bump ${MAX_LISTED_OTHER_TYPES} `)
  })

  test('says so when nothing was left out', () => {
    expect(renderExcluded([], 'v0.21.7..HEAD', sections)).toContain('_None._')
  })
})

/**
 * Every admitted commit becomes a changeset (knope reads no commits itself:
 * `[changes] ignore_conventional_commits`), and `verify` fails the release
 * unless each entry lands as many times as it should.
 */
describe('changesets and verify', () => {
  test('knope.toml turns knope\'s own commit reading off', () => {
    const toml = Bun.TOML.parse(readFileSync(join(import.meta.dir, '..', '..', 'knope.toml'), 'utf8')) as {
      changes?: { ignore_conventional_commits?: unknown }
    }
    expect(toml.changes?.ignore_conventional_commits).toBe(true)
  })

  test('knope.toml names the Security and Performance sections', () => {
    expect(sections.get('security')).toBe('Security')
    expect(sections.get('perf')).toBe('Performance')
  })

  const commits: Commit[] = [
    commit('security(worker): upgrade hono past GHSA-88fw-hqm2-52qc (#922)', ['apps/worker/package.json'], '1'.repeat(40)),
    commit('security: payload padding for traffic analysis resistance (#137)', ['packages/crypto/src/hpke.rs'], '2'.repeat(40)),
    commit('perf: add 30s TTL cache for getRoles()', ['apps/worker/services/settings.ts'], '3'.repeat(40)),
    commit('security(fleet): internal token scope (#1)', ['orchestrator/src/x.ts'], '4'.repeat(40)),
    commit('perf(ci): tier the iOS E2E gate (#1272)', ['.github/workflows/ci.yml'], '5'.repeat(40)),
    commit('security(crypto)!: drop v1 envelopes (#3)', ['packages/crypto/src/hpke.rs'], '6'.repeat(40)),
    commit('fix(worker): a plain product fix', ['apps/worker/x.ts'], '7'.repeat(40)),
    commit('perf(ios): parallelize XCUITests (#141)', ['apps/ios/Tests/UI/x.swift'], '8'.repeat(40)),
  ]
  const entries = noteEntries(commits, sections)

  test('every admitted commit, of every type, gets a changeset; what is excluded gets none', () => {
    expect(entries.map((e) => [e.type, e.section, e.description])).toEqual([
      ['security', 'Security', 'upgrade hono past GHSA-88fw-hqm2-52qc (#922)'],
      ['security', 'Security', 'payload padding for traffic analysis resistance (#137)'],
      ['perf', 'Performance', 'add 30s TTL cache for getRoles()'],
      ['major', 'Breaking Changes', 'drop v1 envelopes (#3)'],
      ['patch', 'Fixes', 'a plain product fix'],
    ])
  })

  test('file names keep commit order, and stay distinct for one commit with two entries', () => {
    const [a, b] = noteEntries([commit('fix(worker): a\n\nBREAKING CHANGE: b')], sections)
    expect(changesetFileName(a, 0)).toBe('commit-00000-major-aaaaaaaaaaaa.md')
    expect(changesetFileName(b, 1)).toBe('commit-00001-patch-aaaaaaaaaaaa.md')
    expect(changesetFileName(a, 9) < changesetFileName(a, 10)).toBe(true)
  })

  test('writes the changeset shape knope 0.22.4 reads', () => {
    expect(renderChangeset(entries[0])).toBe('---\ndefault: security\n---\n\n# upgrade hono past GHSA-88fw-hqm2-52qc (#922)\n')
  })

  // Other `## ` sections sit above the release being verified, so it must be
  // found by version, not by position.
  const changelog = (security: string[], perf: string[]): string =>
    [
      '# Changelog', '', '## [Unreleased]', '', '### Added', '- old', '', '## [0.19.2] - 2026-02-27', '',
      '## 0.21.8 (2026-11-08)', '',
      '### Breaking Changes', '', '- drop v1 envelopes (#3)', '',
      '### Security', '', ...security.map((s) => `- ${s}`), '',
      '### Performance', '', ...perf.map((s) => `- ${s}`), '',
      '### Fixes', '', '- a plain product fix', '',
      '## 0.21.7 (2026-11-07)', '', '### Security', '', '- upgrade hono past GHSA-88fw-hqm2-52qc (#922)', '',
    ].join('\n')
  const security = ['upgrade hono past GHSA-88fw-hqm2-52qc (#922)', 'payload padding for traffic analysis resistance (#137)']
  const perf = ['add 30s TTL cache for getRoles()']

  test('passes when every entry is under its heading exactly once', () => {
    expect(verifyEntries(changelog(security, perf), '0.21.8', entries)).toEqual([])
  })

  test('fails on a missing entry — the silent gap #2584 is about', () => {
    const problems = verifyEntries(changelog(security.slice(1), perf), '0.21.8', entries)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('appears 0× under "### Security" in 0.21.8')
  })

  test('two commits with the same description are two bullets, and that is correct', () => {
    const same = noteEntries(
      [commit('fix(ios): update strings', SHIPPING, '1'.repeat(40)), commit('fix(android): update strings', SHIPPING, '2'.repeat(40))],
      sections,
    )
    const notes = (n: number): string => ['## 0.21.8', '', '### Fixes', '', ...Array<string>(n).fill('- update strings'), ''].join('\n')
    expect(verifyEntries(notes(2), '0.21.8', same)).toEqual([])
    expect(verifyEntries(notes(1), '0.21.8', same)[0]).toContain('appears 1×')
    expect(verifyEntries(notes(3), '0.21.8', same)[0]).toContain('appears 3×')
  })

  test('fails on a duplicate — knope starting to read commit types itself', () => {
    const problems = verifyEntries(changelog([...security, security[0]], perf), '0.21.8', entries)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('appears 2×')
  })

  // #4193: knope drops every leading `#` of a changeset's summary, so `# #3729 rules` came out
  // as `- 3729 rules` and `verify` failed the release. Anything else it passes through.
  describe('descriptions that start with Markdown-significant characters (#4193)', () => {
    const LEADING = [
      '#3729 rules 1–3 — replay path (part of #3729) (#4037)', '## two hashes', '# hash space', '#',
      '- dash', '* star', '+ plus', '1. numbered', '> quote', '`code` first', '| pipe', '[link](x) first', '<tag> first',
      '***', '---', '===', '~~~ fence', '```fence', '_under_ first', '\\backslash first', '\\#already escaped', '!bang first',
      'trailing # hash', 'mid #3729 hash',
    ]

    test('only a leading # is rewritten, as \\#; everything else is written as it is', () => {
      expect(changelogText('#3729 rules')).toBe('\\#3729 rules')
      expect(changelogText('## two')).toBe('\\## two')
      expect(changelogText('\\#already')).toBe('\\#already')
      expect(changelogText('mid #3729 hash')).toBe('mid #3729 hash')
      for (const d of LEADING.filter((d) => !d.startsWith('#'))) expect(changelogText(d)).toBe(d)
    })

    test('the changeset keeps the escape after the heading marker', () => {
      const [e] = noteEntries([commit('feat: #3729 rules 1–3 (#4037)')], sections)
      expect(renderChangeset(e)).toBe('---\ndefault: minor\n---\n\n# \\#3729 rules 1–3 (#4037)\n')
    })

    // The bullet knope 0.22.4 wrote for each changeset, read off its real output.
    const knopeBullet = (summary: string): string => `- ${summary.replace(/^#+/, '').trim()}`

    test('verify accepts exactly the bullet knope writes for each of them', () => {
      for (const d of LEADING) {
        const [e] = noteEntries([commit(`feat: ${d}`)], sections)
        const summary = renderChangeset(e).split('\n')[4].slice(2) // the `# ` line after the frontmatter
        const notes = ['## 0.21.8', '', '### Features', '', knopeBullet(summary), ''].join('\n')
        expect(verifyEntries(notes, '0.21.8', [e])).toEqual([])
      }
    })

    test('verify still refuses the bullet knope wrote when the # was lost (the #4193 failure)', () => {
      const [e] = noteEntries([commit('feat: #3729 rules 1–3 (#4037)')], sections)
      const lost = ['## 0.21.8', '', '### Features', '', '- 3729 rules 1–3 (#4037)', ''].join('\n')
      expect(verifyEntries(lost, '0.21.8', [e])[0]).toContain('appears 0× under "### Features"')
    })
  })

  test('fails on an entry under the wrong heading, and on a missing release section', () => {
    expect(verifyEntries(changelog(security, []), '0.21.8', entries)[0]).toContain('"### Performance"')
    expect(verifyEntries(changelog(security, perf), '0.21.9', entries)[0]).toContain('no "## 0.21.9" section')
  })

  test('an entry in an OLDER release section does not satisfy the new one', () => {
    expect(verifyEntries(changelog(security.slice(1), perf), '0.21.8', entries)).toHaveLength(1)
  })

  // c0917426f `feat: EP05a channel configuration UI` was a merge commit knope
  // listed; a blanket --no-merges lost it.
  test('a merge counts only when its subject is conventional', () => {
    expect(isListableCommit(commit('feat: EP05a channel configuration UI'), true)).toBe(true)
    expect(isListableCommit(commit('Merge pull request #296 from x/y\n\nfeat: body text'), true)).toBe(false)
    expect(isListableCommit(commit('chore: a plain commit'), false)).toBe(true)
  })

  test('the release is built on the highest bare-semver tag; platform tags do not count', () => {
    expect(highestReleaseTag(['v0.21.7', 'v0.21.10', 'v0.21.9', 'v0.21.10-desktop', 'v0.21.10-ios', 'desktop-v0.30.0', ''])).toBe('v0.21.10')
    expect(highestReleaseTag(['v0.9.0', 'v0.10.0'])).toBe('v0.10.0')
    expect(highestReleaseTag(['desktop-v1.0.0'])).toBeNull()
  })

  test('nothing to verify passes, whatever the changelog holds', () => {
    expect(verifyEntries('', '0.21.8', [])).toEqual([])
  })
})

// #3343: each client release lists only what shipped in that client.
describe('attributeSurfaces — where a change ships', () => {
  const surfacesOf = (message: string, paths: readonly string[]): string[] => {
    const p = placeCommit(commit(message, paths), sections)
    if (p.kind !== 'listed') throw new Error(`${message} was excluded: ${p.reason}`)
    return [...attributeSurfaces(parseSubject(message)?.scope ?? null, paths)].sort()
  }

  const WORKER = 'apps/worker/routes/settings.ts'
  const DESKTOP = 'apps/desktop/src/lib.rs'
  const ANDROID = 'apps/android/app/src/main/kotlin/App.kt'
  const IOS = 'apps/ios/Sources/App/App.swift'
  const CRYPTO = 'packages/crypto/src/hpke_envelope.rs'

  test.each<[string, string, readonly string[], string[]]>([
    ['a desktop scope is the desktop', 'fix(desktop): tray icon', [DESKTOP], ['desktop']],
    ['mobile is android and ios', 'fix(mobile): push token refresh', [ANDROID, IOS], ['android', 'ios']],
    ['mobile stays mobile whatever the paths', 'fix(mobile): push token refresh', ['packages/i18n/locales/en.json'], ['android', 'ios']],
    ['the crypto crate is compiled into every client', 'feat(crypto): envelope v2', [CRYPTO, ANDROID, IOS], ['android', 'desktop', 'ios']],
    ['crypto alone is every client', 'fix(crypto): hpke label check', [CRYPTO], ['android', 'desktop', 'ios']],
    ['a worker scope is the server', 'fix(worker): settings route', [WORKER], ['api']],
    ['a worker fix that also changed a client is both', 'fix(worker): settings route', [WORKER, ANDROID], ['android', 'api']],
    ['an unscoped change goes by path', 'feat: offline queue', [ANDROID], ['android']],
    ['an unscoped change across two clients', 'feat: offline queue', [ANDROID, DESKTOP], ['android', 'desktop']],
    ['the desktop web UI is the desktop', 'fix(ui): contrast', ['src/client/components/Button.tsx'], ['desktop']],
    ['a client-wide scope is the clients it touched', 'fix(a11y): focus order', [IOS, 'src/client/routes/index.tsx'], ['desktop', 'ios']],
    ['a client-wide scope with no client path is every client', 'fix(ui): contrast', ['docs/design.md'], ['android', 'desktop', 'ios']],
    ['i18n locales alone reach every client', 'fix(i18n): missing string', ['packages/i18n/locales/es.json'], ['android', 'desktop', 'ios']],
    ['a protocol change is adopted by the clients that changed', 'feat(protocol): new field', ['packages/protocol/schemas/note.ts', IOS, WORKER], ['api', 'ios']],
    ['a protocol change nobody adopted is every client', 'feat(protocol): new field', ['packages/protocol/schemas/note.ts'], ['android', 'desktop', 'ios']],
    ['a product domain scope goes by path: server', 'fix(calls): ring group', [WORKER], ['api']],
    ['a product domain scope goes by path: client', 'fix(calls): ring group', [ANDROID], ['android']],
    ['a product domain scope goes by path: both', 'fix(calls): ring group', [WORKER, DESKTOP, IOS], ['api', 'desktop', 'ios']],
    ['deploy files are the server', 'fix(deploy): caddy header', ['deploy/ansible/roles/llamenos-caddy/templates/caddy.j2'], ['api']],
    ['the server cdylib of the crypto crate is the server', 'fix(crypto): ffi loader', ['packages/crypto/ffi.ts'], ['api']],
    ['a path nobody classified is the server', 'fix(settings): typo', ['README.md'], ['api']],
    ['tests beside the change say nothing', 'fix(android): crash', [ANDROID, 'apps/ios/Tests/AppTests.swift'], ['android']],
    ['an unknown scope is case-insensitive', 'fix(Desktop): tray icon', [DESKTOP], ['desktop']],
  ])('%s', (_name, message, paths, expected) => {
    expect(surfacesOf(message, paths)).toEqual(expected)
  })

  // The invariant the release notes depend on: an admitted entry is never dropped
  // from every surface. Scopes are free text, so: every hint, other words and none,
  // against paths that say something, say nothing, or contradict the scope.
  test('every admitted entry lands in at least one surface', () => {
    const pathSets: (readonly string[])[] = [
      [], ['README.md'], [WORKER], [DESKTOP], [ANDROID], [IOS], [CRYPTO], ['packages/protocol/x.ts'],
      ['packages/i18n/locales/en.json'], ['deploy/docker/docker-compose.yml'], [ANDROID, 'apps/ios/Tests/AppTests.swift'],
    ]
    const scopeWords = [
      null, 'desktop', 'android', 'ios', 'mobile', 'clients', 'ui', 'crypto', 'protocol', 'i18n', 'worker', 'deploy', 'calls',
      'phone', 'infra', 'desktop,worker', 'never-heard-of-it',
    ]
    for (const scope of scopeWords) {
      for (const paths of pathSets) expect([scope, paths, attributeSurfaces(scope, paths).size > 0]).toEqual([scope, paths, true])
    }
  })

  test('attributedEntries gives every entry of a commit the commit surfaces', () => {
    const entries = attributedEntries(
      [commit('fix(android): crash on resume!\n\nBREAKING CHANGE: the cache moved', [ANDROID], 'b'.repeat(40))],
      sections,
    )
    expect(entries.map((e) => [e.section, [...e.surfaces]])).toEqual([
      ['Breaking Changes', ['android']],
      ['Fixes', ['android']],
    ])
  })
})

describe('client release notes', () => {
  const URL = 'https://github.com/o/r/releases/tag/v1.2.3'
  const entry = (section: string, description: string, ...surfaces: Surface[]): AttributedEntry => ({
    type: 'patch', section, description, sha: 'c'.repeat(40), surfaces: new Set(surfaces),
  })
  const entries = [
    entry('Fixes', 'tray icon', 'desktop'),
    entry('Fixes', 'push token refresh', 'android', 'ios'),
    entry('Features', 'offline queue', 'desktop', 'android', 'ios'),
    entry('Security', 'pin the TLS roots', 'android'),
    entry('Fixes', 'settings route', 'api'),
    entry('Breaking Changes', 'the cache moved', 'desktop'),
  ]

  test('a client lists only its own entries, most important section first', () => {
    expect(renderSurfaceNotes(entries, 'desktop', URL)).toBe(
      ["## What's new", '', '### Breaking Changes', '', '- the cache moved', '', '### Features', '', '- offline queue', '', '### Fixes', '', '- tray icon', '', `Server and all-client notes: [full release notes](${URL}).`].join('\n'),
    )
    const android = renderSurfaceNotes(entries, 'android', URL)
    expect(android).toContain('- pin the TLS roots')
    expect(android).toContain('- push token refresh')
    expect(android).not.toContain('tray icon')
    expect(android).not.toContain('settings route')
    expect(android.indexOf('### Security')).toBeLessThan(android.indexOf('### Features'))
  })

  test('the server release keeps every entry', () => {
    const api = renderSurfaceNotes(entries, 'api', URL)
    for (const e of entries) expect(api).toContain(`- ${e.description}`)
  })

  test('a client with nothing in the release says so and links the full notes', () => {
    const none = renderSurfaceNotes([entry('Fixes', 'settings route', 'api')], 'ios', URL)
    expect(none).toBe(["## What's new", '', 'No changes to the iOS app in this release.', '', `Server and all-client notes: [full release notes](${URL}).`].join('\n'))
  })

  test('every surface name renders', () => {
    for (const surface of SURFACES) expect(renderSurfaceNotes([], surface, URL)).toContain("## What's new")
  })

  test('updater notes are the desktop section as plain text with a link', () => {
    expect(renderUpdaterNotes(entries, URL)).toBe(
      ['Breaking Changes', '- the cache moved', '', 'Features', '- offline queue', '', 'Fixes', '- tray icon', '', `Full release notes: ${URL}`].join('\n'),
    )
    expect(renderUpdaterNotes([entry('Fixes', 'x', 'android')], URL)).toBe(`No changes to the desktop app in this release.\n\nFull release notes: ${URL}`)
  })

  test('updater notes stop between entries at the cap and count what is left', () => {
    const many = Array.from({ length: 200 }, (_, i) => entry(i < 100 ? 'Features' : 'Fixes', `entry number ${String(i).padStart(3, '0')} with some descriptive text`, 'desktop'))
    const out = renderUpdaterNotes(many, URL)
    expect(out.length).toBeLessThanOrEqual(MAX_UPDATER_NOTES_CHARS)
    const shown = out.split('\n').filter((l) => l.startsWith('- ')).length
    expect(shown).toBeGreaterThan(0)
    expect(shown).toBeLessThan(200)
    expect(out).toContain(`…and ${200 - shown} more.`)
    expect(out.endsWith(`Full release notes: ${URL}`)).toBe(true)
    // Cut between entries: the last bullet shown is whole.
    expect(out).toContain(`entry number ${String(shown - 1).padStart(3, '0')} with some descriptive text\n`)
  })

  test('the baseline of a release is the tag below it, never itself or a platform tag', () => {
    const tags = ['v0.21.7', 'v0.21.9', 'v0.21.10', 'v0.21.10-desktop', 'v0.22.0', 'desktop-v0.30.0']
    expect(previousReleaseTag(tags, '0.21.10')).toBe('v0.21.9')
    expect(previousReleaseTag(tags, '0.22.0')).toBe('v0.21.10')
    expect(previousReleaseTag(tags, '0.21.7')).toBeNull()
    expect(previousReleaseTag(tags, '0.22.1-rc.1')).toBe('v0.22.0')
  })
})

/**
 * #3424, on the axis of #3496. A change that ships must not vanish from the notes by
 * accident: what used to hide it was an unlisted or tooling scope, and now only a wrong
 * type can. The gate refuses that, and the opposite mistake while a title can still be edited.
 */
describe('fail closed: the type must fit what changed', () => {
  const CLIENT = ['apps/ios/Sources/Services/SpeechService.swift', 'apps/android/app/src/main/java/org/llamenos/hotline/stt/Speech.kt']
  const DEPLOY = ['deploy/docker/kamailio/kamailio.cfg', 'deploy/ansible/roles/kamailio/templates/kamailio.cfg.j2']
  const CI = ['.github/workflows/ci.yml', 'scripts/ci/mac-runner-disk-guard.sh']

  test.each(['build', 'chore', 'ci', 'docs', 'test'])('%s over shipped code is refused on the pull request and once merged', (type) => {
    expect(refused(`${type}(worker): x`, SHIPPING, 'pull-request')).toEqual(['drops-shipped-change'])
    expect(refused(`${type}(worker): x`, SHIPPING, 'merged')).toEqual(['drops-shipped-change'])
  })

  test.each(['refactor', 'style', 'revert'])('%s may change anything', (type) => {
    expect(refused(`${type}(worker): x`, SHIPPING)).toEqual([])
    expect(refused(`${type}(worker): x`, SHIPPING, 'merged')).toEqual([])
  })

  test.each(['feat', 'fix', 'perf', 'security', 'privacy'])('%s over nothing that ships is refused on the pull request, and left out once merged', (type) => {
    expect(refused(`${type}(ci): x`, CI)).toEqual(['ships-nothing'])
    expect(refused(`${type}(ci): x`, CI, 'merged')).toEqual([])
    expect(kindOf(`${type}(ci): x`, CI)).toBe('excluded:non-shipping-paths')
  })

  test('a breaking marker is published for any type that touches what ships, and refused on a pull request that ships nothing', () => {
    expect(kindOf('chore(fleet)!: x')).toBe('listed')
    expect(kindOf('feat(newscope)!: x')).toBe('listed')
    expect(kindOf('docs: a\n\nBREAKING CHANGE: b')).toBe('listed')
    expect(refused('chore(fleet)!: x')).toEqual([])
    expect(refused('feat(fleet)!: x', ['orchestrator/src/x.ts'])).toEqual(['ships-nothing'])
    expect(refused('ci: x\n\nBREAKING CHANGE: y', CI)).toEqual(['ships-nothing'])
    // A break that touches only tests or CI ships nothing.
    expect(kindOf('feat(stt)!: x', ['apps/ios/Tests/UI/FooTests.swift'])).toBe('excluded:non-shipping-paths')
  })

  test('feat(stt)! on a client path is a breaking entry, and a major changeset is a minor bump on 0.x', () => {
    expect(listedAs('feat(stt)!: on-device speech recognition only', CLIENT)).toEqual([
      ['major', 'Breaking Changes', 'on-device speech recognition only'],
    ])
  })

  test('an unknown type or a non-conventional title is refused on the pull request, whatever it changes', () => {
    for (const paths of [SHIPPING, CI]) {
      expect(refused('deploy: x', paths)).toEqual(['unknown-type'])
      expect(refused('wip(worker): x', paths)).toEqual(['unknown-type'])
      expect(refused('Revert "feat: x"', paths)).toEqual(['not-conventional'])
    }
  })

  test('once merged, those are refused only when a shipped change would be lost', () => {
    expect(refused('deploy: x', SHIPPING, 'merged')).toEqual(['unknown-type'])
    expect(refused('not a conventional commit', SHIPPING, 'merged')).toEqual(['not-conventional'])
    expect(refused('deploy: x', CI, 'merged')).toEqual([])
    expect(refused('deploy!: x', SHIPPING, 'merged')).toEqual([])
  })

  test('documentation, dependencies and image definitions: each only for the types that describe them', () => {
    const docs = ['docs/QUICKSTART.md', 'README.md', 'site/src/content/docs/en/x.md']
    expect(refused('docs: x', docs)).toEqual([])
    expect(refused('chore: x', docs)).toEqual([])
    expect(refused('docs: x', ['bun.lock'])).toEqual(['drops-shipped-change'])
    for (const type of ['build', 'chore', 'ci', 'test']) {
      expect(refused(`${type}: x`, ['bun.lock', 'package.json', 'apps/desktop/Cargo.lock', 'packages/crypto/Cargo.toml'])).toEqual([])
    }
    expect(refused('build(docker): bump the base images', ['deploy/docker/Dockerfile', 'signal-notifier/Dockerfile'])).toEqual([])
    expect(refused('ci: bump the base images', ['deploy/docker/Dockerfile'])).toEqual(['drops-shipped-change'])
    expect(refused('build(docker): x', ['deploy/docker/docker-compose.yml'])).toEqual(['drops-shipped-change'])
  })

  // #3921: Fastlane's Gemfile/Gemfile.lock are the operator-run store upload tool, in no
  // app — but the exemption is exactly those four paths and nothing beside them.
  test('ci and chore pass over the four Fastlane Gemfile paths, at both stages', () => {
    const gemfiles = ['apps/ios/Gemfile', 'apps/ios/Gemfile.lock', 'apps/android/Gemfile', 'apps/android/Gemfile.lock']
    expect(touchesOnlyNonShippingPaths(gemfiles)).toBe(true)
    for (const type of ['ci', 'chore']) {
      expect(refused(`${type}(ios): bump fastlane`, gemfiles)).toEqual([])
      expect(refused(`${type}(ios): bump fastlane`, gemfiles, 'merged')).toEqual([])
    }
  })

  test.each(['ci', 'chore'])('%s over iOS/Android app source is still refused, Gemfile exemption or not', (type) => {
    expect(refused(`${type}(ios): x`, CLIENT)).toEqual(['drops-shipped-change'])
    expect(refused(`${type}(ios): x`, CLIENT, 'merged')).toEqual(['drops-shipped-change'])
    expect(refused(`${type}(ios): x`, ['apps/ios/Sources/Services/CryptoService.swift'])).toEqual(['drops-shipped-change'])
    expect(refused(`${type}(android): x`, ['apps/android/app/src/main/java/org/llamenos/ApiService.kt'])).toEqual(['drops-shipped-change'])
  })

  test('a near-miss of the Fastlane Gemfile paths ships, and ci/chore over it is refused', () => {
    const nearMisses = [
      'apps/ios/Gemfile.lock.swift',
      'apps/android/Gemfile.lock.kt',
      'apps/ios/fastlane/Gemfile',
      'apps/desktop/Gemfile',
    ]
    for (const path of nearMisses) {
      expect(touchesOnlyNonShippingPaths([path])).toBe(false)
      for (const type of ['ci', 'chore']) {
        expect(refused(`${type}: x`, [path])).toEqual(['drops-shipped-change'])
        expect(refused(`${type}: x`, [path], 'merged')).toEqual(['drops-shipped-change'])
      }
    }
  })

  // `.github/dependabot.yml` writes these titles, so the gate must accept what they change.
  test("every Dependabot prefix passes the gate on that ecosystem's files", () => {
    const config = Bun.YAML.parse(readFileSync(join(import.meta.dir, '../../.github/dependabot.yml'), 'utf8')) as {
      updates: { 'package-ecosystem': string; 'commit-message': { prefix: string } }[]
    }
    const changes: Record<string, readonly string[]> = {
      'github-actions': ['.github/workflows/ci.yml'],
      docker: ['deploy/docker/Dockerfile', 'sip-bridge/Dockerfile'],
      gradle: [
        'apps/android/gradle/libs.versions.toml',
        'apps/android/gradle/wrapper/gradle-wrapper.properties',
        'apps/android/gradle/wrapper/gradle-wrapper.jar',
        'apps/android/gradlew',
        'apps/android/gradlew.bat',
        // Dependabot does not write it, but a person taking the bump over adds it (#4259).
        'apps/android/gradle/verification-metadata.xml',
      ],
    }
    expect(config.updates.map((u) => u['package-ecosystem']).sort()).toEqual(Object.keys(changes).sort())
    for (const u of config.updates) {
      expect(refused(`${u['commit-message'].prefix}: bump x from 1 to 2`, changes[u['package-ecosystem']])).toEqual([])
    }
  })

  test("Gradle's checksum list is a lockfile, and only under a gradle directory", () => {
    expect(refused('build: record checksums', ['apps/android/gradle/verification-metadata.xml'])).toEqual([])
    expect(shipsSomething(['apps/android/gradle/verification-metadata.xml'])).toBe(true)
    expect(refused('build: x', ['apps/worker/verification-metadata.xml'])).toEqual(['drops-shipped-change'])
  })

  test('the release commit is the one chore that may change what ships, and only over the files knope versions', () => {
    const files = [...loadReleaseFiles(), '.changeset/commit-00000-patch-aaaaaaaaaaaa.md']
    expect(refused('chore: prepare release 0.22.1', files)).toEqual([])
    expect(refused('chore: prepare release 0.22.1 (#3539)', files, 'merged')).toEqual([])
    expect(refused('chore: prepare release 0.22.1', [...files, 'apps/worker/x.ts'])).toEqual(['drops-shipped-change'])
    expect(refused('chore: bump versions', ['deploy/helm/llamenos/Chart.yaml'])).toEqual(['drops-shipped-change'])
  })

  test('an Android version-catalog dependency fix ships alongside its tests', () => {
    const paths = [
      'apps/android/gradle/libs.versions.toml',
      'apps/android/app/src/test/java/org/llamenos/hotline/ToolchainContractTest.kt',
    ]
    expect(shipsSomething(paths)).toBe(true)
    expect(refused('fix(android): patch a shipped library', paths)).toEqual([])
  })

  test('manifests and documents riding along with tooling do not make it ship; a lockfile or product file does', () => {
    expect(shipsSomething(['orchestrator/src/x.ts', 'package.json', 'docs/operations/monitoring.md'])).toBe(false)
    expect(shipsSomething(['tests/x.ts', 'apps/worker/package.json'])).toBe(false)
    expect(shipsSomething(['apps/worker/package.json'])).toBe(true)
    expect(shipsSomething(['docs/QUICKSTART.md'])).toBe(true)
    expect(shipsSomething(['package.json', 'bun.lock', '.github/workflows/ci.yml'])).toBe(true)
    expect(shipsSomething(['orchestrator/src/x.ts', 'deploy/docker/.env.example'])).toBe(true)
    expect(shipsSomething([])).toBe(true)
  })

  test('the refusal names the file and the type to use', () => {
    const describe_ = (message: string, paths: readonly string[]): string =>
      describeViolation(typeViolations([commit(message, paths, 'c'.repeat(40))], gate, 'pull-request')[0], sections)
    const dropped = describe_('chore(worker): add a retry to the call router', ['apps/worker/lib/call-router.ts'])
    expect(dropped).toContain('ccccccccc "chore(worker): add a retry to the call router"')
    expect(dropped).toContain('this diff touches shipping code (`apps/worker/lib/call-router.ts`)')
    expect(dropped).toContain('`fix` or `feat`')
    expect(describe_('feat(x): y', ['.github/workflows/ci.yml'])).toContain('Use `ci`')
    expect(describe_('fix(x): y', ['tests/x.ts', 'package.json'])).toContain('Use `test`')
    expect(describe_('feat(x): y', ['orchestrator/src/x.ts', 'tests/x.ts'])).toContain('Use `chore`')
    expect(describe_('deploy: y', SHIPPING)).toContain('`fix(deploy): …`')
    expect(describe_('whatever', SHIPPING)).toContain('Types: build, chore, ci, docs, feat')
  })

  test('a range whose only commit is fix(sip-edge) on deploy paths produces a release', () => {
    const entries = noteEntries([commit('fix(sip-edge): authenticate the carrier at the edge (#3232)', DEPLOY)], sections)
    expect(entries.map((e) => [e.type, e.section])).toEqual([['patch', 'Fixes']])
  })

  // The motivating case of #3424: the real commit, the real file list. Under the scope rule it
  // was refused for saying `infra`; it is a correctly typed fix and now reaches the notes as is.
  test("#3403's real commit and file list is published as written", () => {
    const files = [
      '.github/workflows/ci.yml',
      'apps/worker/__tests__/unit/routes/health.test.ts',
      'apps/worker/routes/conversations.ts',
      'apps/worker/routes/health.ts',
      'apps/worker/types/infra.ts',
      'deploy/docker/.env.example',
      'deploy/docker/docker-compose.test.yml',
      'deploy/docker/docker-compose.yml',
      'deploy/docker/tests/signal-notifier-credential.test.ts',
      'docs/superpowers/plans/2026-04-27-signal-notification-service.md',
      'docs/superpowers/specs/2026-04-27-signal-notification-service.md',
      'scripts/check-consumed-env.py',
      'src/client/components/signal-notification-section.tsx',
      'src/server/index.ts',
    ]
    const message = 'fix(infra): retire NOTIFIER_URL; the sidecar address is SIGNAL_NOTIFIER_URL, pinned (#3403)\n\n## Summary\n\nThe sidecar address had two names.'
    expect(kindOf(message, files)).toBe('listed')
    expect(refused(message, files)).toEqual([])
    // The same change typed so that it would vanish is what the gate stops.
    expect(refused(message.replace('fix(', 'chore('), files, 'merged')).toEqual(['drops-shipped-change'])
  })

  test('the product commits of the areas #3424 found dropped are all admitted', () => {
    const table: [string, readonly string[]][] = [
      ['feat(admin): Test tools section to simulate a call, hang-up, voicemail and message (#3164)', ['src/client/routes/admin.tsx']],
      ['fix(admin): show no-hub notice when the active hub is dropped (#3183)', ['src/client/routes/admin.tsx']],
      ['fix(stt): on-device-only speech recognition on iOS/Android; bundled Whisper on desktop (#3099)', CLIENT],
      ['feat(retention): every table has a lifetime; defaults with no admin action (#3259)', ['apps/worker/services/retention.ts']],
      ['feat(migration-safety): a release can declare itself a reset release (#3272)', ['scripts/run-migrations.ts']],
      ['fix(sip-edge): authenticate the carrier at the edge (#3238)', DEPLOY],
      ['fix(uploads): idempotent chunk counting, limits, validated attachments (#3202)', ['apps/worker/routes/uploads.ts']],
      ['fix(hub-authority): role-grant guard (#3248)', ['apps/worker/services/hub-roles.ts']],
      ['fix(hub-chain): chain-derived writer (#3233)', ['apps/worker/services/hub-chain.ts']],
    ]
    for (const [message, paths] of table) expect([message, kindOf(message, paths)]).toEqual([message, 'listed'])
    expect(noteEntries(table.map(([m, p], i) => commit(m, p, String(i).repeat(40))), sections)).toHaveLength(table.length)
  })
})

describe('retitled_commits — correcting a commit that already merged', () => {
  const sha = 'd'.repeat(40)
  const wrong = commit('chore(infra)!: retire NOTIFIER_URL (#3403)', ['deploy/docker/docker-compose.yml'], sha)

  test('replaces the type and scope, keeps the bang and the body, and leaves other commits alone', () => {
    const other = commit('fix(infra): other', ['deploy/docker/docker-compose.yml'], 'e'.repeat(40))
    const [a, b] = applyRetitles([commit(`${wrong.message}\n\nbody`, wrong.paths, sha), other], new Map([[sha.slice(0, 12), 'fix(signal-notifier)']]))
    expect(a.message).toBe('fix(signal-notifier)!: retire NOTIFIER_URL (#3403)\n\nbody')
    expect(b).toBe(other)
  })

  // #3601 merged as `fix(docker): …` with no `!` and no footer, so only a retitle can say it breaks.
  test.each(['security(docker)!', 'security!'])('%s adds the bang a merged commit was missing', (to) => {
    const merged = commit('fix(docker): drop the distro store (#3601)', ['deploy/docker/Dockerfile'], sha)
    const toml = join(tmpDir('notes-scope-'), 'knope.toml')
    writeFileSync(toml, `[package]\nextra_changelog_sections = [{ name = "Security", types = ["security"] }]\n[package.retitled_commits]\n"${sha.slice(0, 12)}" = "${to}"\n`)
    const [retitled] = applyRetitles([merged], loadRetitles(toml))
    expect(retitled.message).toBe(`${to}: drop the distro store (#3601)`)
    expect(placeCommit(retitled, sections)).toEqual({
      kind: 'listed',
      entries: [{ type: 'major', section: 'Breaking Changes', description: 'drop the distro store (#3601)' }],
    })
  })

  test('a bang on both sides stays one bang', () => {
    const [a] = applyRetitles([wrong], new Map([[sha.slice(0, 12), 'fix(signal-notifier)!']]))
    expect(a.message).toBe('fix(signal-notifier)!: retire NOTIFIER_URL (#3403)')
  })

  test('not a way to silence a commit: the gate judges the corrected title', () => {
    const merged = commit('feat(x): y', SHIPPING, sha)
    const retitled = applyRetitles([merged], new Map([[sha.slice(0, 12), 'chore']]))
    expect(typeViolations(retitled, gate, 'merged').map((v) => v.why)).toEqual(['drops-shipped-change'])
  })

  test('knope.toml retitles merged commits, each to a known type', () => {
    expect([...loadRetitles()]).toEqual([
      ['8970ad807b21', 'fix(deploy)'],
      ['9d5fbd1622af', 'fix(signal-notifier)'],
      ['d9187bc9fc75', 'fix(deploy)'],
      ['5c4820d3bfcf', 'refactor(deploy)'],
      ['dcb1039d21bd', 'refactor'],
      ['973a9f6a582e', 'style'],
      ['bcb8b0f41fb5', 'security(docker)!'],
    ])
  })

  test.each([
    ['abc = "fix"'],
    ['aaaaaaaaaaaa = "deploy"'],
    ['aaaaaaaaaaaa = "fix(a)(b)"'],
    ['aaaaaaaaaaaa = "fix!!"'],
    ['aaaaaaaaaaaa = "fix!(a)"'],
    ['aaaaaaaaaaaa = "deploy!"'],
    ['aaaaaaaaaaaa = ""'],
  ])('a malformed entry is refused: %s', (entry) => {
    const toml = join(tmpDir('notes-scope-'), 'knope.toml')
    writeFileSync(toml, `[package]\nextra_changelog_sections = [{ name = "Security", types = ["security"] }]\n[package.retitled_commits]\n${entry}\n`)
    expect(() => loadRetitles(toml)).toThrow('at least 12 hex digits')
  })
})

describe('config names removed — the upgrade check on the release PR', () => {
  const snapshot = (files: Record<string, string>) => ({ files: new Map(Object.entries(files)) })

  test('names come from env files, compose entries and interpolations; commented examples count', () => {
    expect([...configNames('ADMIN_PUBKEY=\n# HTTP_PORT=80\n  - SIGNAL_NOTIFIER_URL=${SIGNAL_NOTIFIER_URL:-http://x}\n  NOTIFIER_TOKEN_SECRET: ${NOTIFIER_TOKEN_SECRET:-}\n- "SIGNAL_NOTIFIER_BEARER_TOKEN=${SIGNAL_NOTIFIER_BEARER_TOKEN:-}"\nnot_a_name=1\nAB=1\n')].sort()).toEqual([
      'ADMIN_PUBKEY',
      'HTTP_PORT',
      'NOTIFIER_TOKEN_SECRET',
      'SIGNAL_NOTIFIER_BEARER_TOKEN',
      'SIGNAL_NOTIFIER_URL',
    ])
  })

  test('#3403: the retired name is listed, the canonical one is not', () => {
    const removed = removedConfigNames(
      snapshot({ 'deploy/docker/docker-compose.yml': '  - NOTIFIER_URL=${NOTIFIER_URL:-http://signal-notifier:3100}\n', 'deploy/docker/.env.example': 'ADMIN_PUBKEY=\n' }),
      snapshot({ 'deploy/docker/docker-compose.yml': '  - SIGNAL_NOTIFIER_URL=${SIGNAL_NOTIFIER_URL:-http://signal-notifier:3100}\n', 'deploy/docker/.env.example': 'ADMIN_PUBKEY=\n' }),
    )
    expect(removed).toEqual([{ name: 'NOTIFIER_URL', files: ['deploy/docker/docker-compose.yml'] }])
    expect(renderConfigRemoved(removed, 'v1..v2')).toContain('### Config names removed — confirm an upgrade note')
    expect(renderConfigRemoved(removed, 'v1..v2')).toContain('- `NOTIFIER_URL` (was in `deploy/docker/docker-compose.yml`)')
  })

  test('a name that moved to another file, or a file that was added, removes nothing', () => {
    expect(removedConfigNames(snapshot({ '.env.example': 'FOO_BAR=1\n' }), snapshot({ 'deploy/docker/.env.example': 'FOO_BAR=1\nNEW_NAME=2\n' }))).toEqual([])
    expect(renderConfigRemoved([], 'v1..v2')).toContain('_None._')
  })

  test('a deleted file removes its names', () => {
    expect(removedConfigNames(snapshot({ '.env.live.example': 'LIVE_ONLY=1\n' }), snapshot({})).map((r) => r.name)).toEqual(['LIVE_ONLY'])
  })

  test('which files are config: env examples, compose files, Ansible env and compose templates; not test overlays', () => {
    for (const path of [
      '.env.example',
      '.env.live.example',
      'deploy/docker/.env.example',
      'deploy/docker/docker-compose.yml',
      'deploy/docker/docker-compose.production.yml',
      'deploy/ansible/roles/llamenos-app/templates/env/app.env.j2',
      'deploy/ansible/roles/llamenos-app/templates/compose/app.yml.j2',
      'deploy/ansible/templates/env/_worker-required-env.j2',
      'deploy/ansible/roles/llamenos/templates/env.j2',
    ]) expect([path, isConfigFile(path)]).toEqual([path, true])
    for (const path of [
      'deploy/docker/docker-compose.test.yml',
      'deploy/docker/tests/telephony/docker-compose.desktop-sip.yml',
      'deploy/docker/Caddyfile',
      'apps/worker/routes/health.ts',
    ]) expect([path, isConfigFile(path)]).toEqual([path, false])
  })
})

// #3430: a clone made before the version reset holds tags the remote does not have, and tags
// that share a name with a real release but point at another commit. Notes taken from either
// are silently wrong, so a boundary that is not on main must fail, naming the tag.
describe('release boundaries must be reachable from main', () => {
  const repos: string[] = []
  afterAll(() => {
    for (const dir of repos) rmSync(dir, { recursive: true, force: true })
  })

  /**
   * A real repository, so the guard is exercised against git, not a stub:
   *
   *   main:  c1(v0.20.1) ── c2(v0.21.26) ── c3 ── c4(HEAD, origin/main)
   *   stale: c1 ── s1 ── s2     (never merged; origin/main is not built on it)
   */
  function fixture() {
    const dir = tmpDir('notes-scope-main-')
    repos.push(dir)
    const git = (...args: string[]): string => {
      const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: dir, stderr: 'pipe' })
      if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
      return r.stdout.toString().trim()
    }
    const commit = (message: string): string => {
      git('commit', '--allow-empty', '-m', message)
      return git('rev-parse', 'HEAD')
    }
    git('init', '-q', '-b', 'main')
    commit('chore: c1')
    git('tag', 'v0.20.1')
    commit('fix(api): c2')
    git('tag', 'v0.21.26')
    commit('feat(api): c3')
    commit('fix(api): c4')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    git('checkout', '-q', '-b', 'stale', 'v0.20.1')
    const s1 = commit('feat(api): stale one')
    const s2 = commit('feat(api): stale two')
    git('checkout', '-q', 'main')
    return { dir, git, s1, s2 }
  }
  const messages = (cwd: string, version: string, toRef?: string): string[] => releaseCommits(version, toRef, cwd).map((c) => c.message)

  test('a clean clone produces the notes range', () => {
    const { dir } = fixture()
    expect(messages(dir, '0.21.27')).toEqual(['fix(api): c4', 'feat(api): c3'])
  })

  test('an extra tag that does not exist on the remote fails and is named', () => {
    const { dir, git, s2 } = fixture()
    git('tag', 'v0.42.0', s2)
    expect(() => releaseCommits('0.43.0', undefined, dir)).toThrow(/previous release v0\.42\.0 \(/)
    expect(() => releaseCommits('0.43.0', undefined, dir)).toThrow(/not an ancestor of refs\/remotes\/origin\/main/)
  })

  test('the failure says what to do, including --force for a same-name tag', () => {
    const { dir, git, s2 } = fixture()
    git('tag', 'v0.42.0', s2)
    expect(() => releaseCommits('0.43.0', undefined, dir)).toThrow('git fetch --force --prune --prune-tags origin')
  })

  // v0.20.0, v0.21.0 and v0.21.1 are names we really ship; only the commit differs. Pruning by
  // name could not express this, and counting tags would never see it.
  test('a same-name tag on a different commit fails as the baseline (v0.21.1)', () => {
    const { dir, git, s2 } = fixture()
    git('tag', '-d', 'v0.21.26')
    git('tag', 'v0.21.1', s2)
    expect(() => releaseCommits('0.21.2', undefined, dir)).toThrow(/previous release v0\.21\.1 \(/)
  })

  test('a same-name tag on a different commit fails as the baseline (v0.20.0)', () => {
    const { dir, git, s1 } = fixture()
    git('tag', '-d', 'v0.20.1')
    git('tag', '-d', 'v0.21.26')
    git('tag', 'v0.20.0', s1)
    expect(() => releaseCommits('0.20.1', undefined, dir)).toThrow(/previous release v0\.20\.0 \(/)
  })

  test('a same-name tag on a different commit fails as the target (v0.21.0)', () => {
    const { dir, git, s2 } = fixture()
    git('tag', 'v0.21.0', s2)
    // The baseline v0.20.1 is fine; the tag the client release checks out is the one that is wrong.
    expect(() => releaseCommits('0.21.0', undefined, dir)).toThrow(/release target v0\.21\.0 \(/)
  })

  test('a local target tag that points off main fails and is named', () => {
    const { dir, git, s2 } = fixture()
    git('tag', 'v0.22.0', s2)
    expect(() => releaseCommits('0.22.0', undefined, dir)).toThrow(/release target v0\.22\.0 \(/)
  })

  test('an explicit target ref off main fails', () => {
    const { dir, s2 } = fixture()
    expect(() => releaseCommits('0.21.27', s2, dir)).toThrow(/release target /)
  })

  // The case the guard makes safe rather than lucky: stale tags below the version exist, but a
  // newer real one wins, so they are never the boundary and must not break a good release.
  test('a divergent tag that is not selected does not fail the release', () => {
    const { dir, git, s2 } = fixture()
    git('tag', 'v0.21.1', s2)
    expect(messages(dir, '0.21.27')).toEqual(['fix(api): c4', 'feat(api): c3'])
  })

  test('the guard never deletes or moves the ref it rejects', () => {
    const { dir, git, s2 } = fixture()
    git('tag', 'v0.42.0', s2)
    expect(() => releaseCommits('0.43.0', undefined, dir)).toThrow()
    expect(git('rev-parse', 'v0.42.0^{commit}')).toBe(s2)
  })

  test('a clone that can be repaired generates notes again', () => {
    const { dir, git, s2 } = fixture()
    git('tag', 'v0.42.0', s2)
    expect(() => releaseCommits('0.43.0', undefined, dir)).toThrow()
    git('tag', '-d', 'v0.42.0')
    expect(messages(dir, '0.43.0')).toEqual(['fix(api): c4', 'feat(api): c3'])
  })

  test('without a main ref the boundary cannot be checked, and that is an error, not a pass', () => {
    const { dir, git } = fixture()
    git('update-ref', '-d', 'refs/remotes/origin/main')
    git('branch', '-m', 'main', 'trunk')
    expect(() => assertOnMain('previous release', 'v0.21.26', dir)).toThrow(/none of refs\/remotes\/origin\/main, refs\/heads\/main exists/)
  })
})

// The check that runs on the pull request, where the title can still be edited. The gate of
// `check` (typeViolations) on the squash commit the PR becomes.
describe('check-pr — the same gate, before the merge', () => {
  const repos: string[] = []
  afterAll(() => {
    for (const dir of repos) rmSync(dir, { recursive: true, force: true })
  })

  /** main (origin/main) with one commit, and a branch that adds `files`, one commit each. */
  function pr(files: Record<string, string>, messages: readonly string[] = ['wip']) {
    const dir = tmpDir('notes-scope-pr-')
    repos.push(dir)
    const git = (...args: string[]): string => {
      const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stderr: 'pipe' })
      if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
      return r.stdout.toString().trim()
    }
    git('init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'README.md'), 'x')
    git('add', '.')
    git('commit', '-m', 'chore: base')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    git('checkout', '-q', '-b', 'pr')
    Object.entries(files).forEach(([path, content], i) => {
      const full = join(dir, path)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
      git('add', '.')
      git('commit', '-m', messages[i] ?? messages[messages.length - 1])
    })
    // main moves on after the branch point: its commits are not the PR's.
    git('checkout', '-q', 'main')
    mkdirSync(join(dir, 'apps/worker'), { recursive: true })
    writeFileSync(join(dir, 'apps/worker/other.ts'), 'y')
    git('add', '.')
    git('commit', '-m', 'chore: someone else, already on main')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    git('checkout', '-q', 'pr')
    const run = (title: string, body = '') => {
      const { range, violations } = pullRequestViolations('origin/main', 'HEAD', title, body, gate, dir)
      return { range, violations, why: violations.map((v) => v.why) }
    }
    return { dir, git, run }
  }

  test('a mistyped title on a shipping path is refused, naming the range', () => {
    const { run } = pr({ 'deploy/docker/.env.example': 'A=1' })
    const { violations, why, range } = run('chore(deploy): a new required secret (#1)')
    expect(why).toEqual(['drops-shipped-change'])
    expect(describeViolation(violations[0], sections)).toContain('"chore(deploy): a new required secret (#1)"')
    expect(range).toMatch(/^[0-9a-f]{9}\.\.HEAD$/)
  })

  test('the same change typed as what it is passes, under any scope', () => {
    for (const scope of ['deploy', 'infra', 'newscope']) {
      expect(pr({ 'deploy/docker/.env.example': 'A=1' }).run(`fix(${scope}): a new required secret`).why).toEqual([])
    }
    expect(pr({ 'site/src/x.astro': 'a' }).run('feat(site): docs navigation').why).toEqual([])
    expect(pr({ '.github/workflows/x.yml': 'a' }).run('ci: pin the runner').why).toEqual([])
  })

  // Squash merging lands the title, not the branch commits: judging the branch's own messages
  // would flag a commit that is squashed away and pass a title no commit mentions.
  test('the title is judged, not the messages of the branch commits', () => {
    const { run } = pr({ 'deploy/docker/.env.example': 'A=1' }, ['chore: wip'])
    expect(run('fix(deploy): a new required secret').why).toEqual([])
    expect(run('chore(deploy): a new required secret').why).toEqual(['drops-shipped-change'])
  })

  test('the body is part of the message: a BREAKING CHANGE footer publishes a chore, and is refused over CI', () => {
    expect(pr({ 'apps/worker/x.ts': 'a' }).run('chore: tidy', '## Summary\n\nBREAKING CHANGE: the env var is renamed').why).toEqual([])
    expect(pr({ '.github/workflows/x.yml': 'a' }).run('ci: tidy', '## Summary\n\nBREAKING CHANGE: nothing').why).toEqual(['ships-nothing'])
  })

  // Only the PR's own paths count: apps/worker/other.ts landed on main after the branch point.
  test('the range is merge-base..HEAD, not main..HEAD, so commits already on main are not re-flagged', () => {
    const { run } = pr({ '.github/workflows/x.yml': 'a' })
    expect(run('feat: pin the runner').why).toEqual(['ships-nothing'])
    expect(run('ci: pin the runner').why).toEqual([])
  })

  test('it cannot pass vacuously: no commits, no changed files, no title, no merge base are errors', () => {
    const { dir, git, run } = pr({ 'apps/worker/x.ts': 'a' })
    expect(() => run('')).toThrow('no title')
    expect(() => pullRequestViolations('origin/main', 'origin/main', 'fix(infra): x', '', gate, dir)).toThrow('holds no commits')
    expect(() => pullRequestViolations('origin/nope', 'HEAD', 'fix(infra): x', '', gate, dir)).toThrow('merge-base')
    git('checkout', '-q', '-b', 'empty', 'origin/main')
    git('commit', '--allow-empty', '-m', 'fix(infra): nothing')
    expect(() => pullRequestViolations('origin/main', 'HEAD', 'fix(infra): x', '', gate, dir)).toThrow('changes no files')
  })

  test('landingCommit joins the title and a non-empty body', () => {
    expect(landingCommit('a', ' fix(x): t ', '', ['p']).message).toBe('fix(x): t')
    expect(landingCommit('a', 'fix(x): t', '\n body \n', ['p']).message).toBe('fix(x): t\n\nbody')
  })

  // The shapes that broke main (#3431's deploy files, #3455's site + lockfile), as pull requests.
  // Correctly typed they need no edit; typed so that they would vanish, they are refused.
  test.each([
    ['fix(infra): deploy SIGNAL_NOTIFIER_AT_REST_SECRET (#3431)', { 'deploy/docker/.env.example': 'A=1', 'deploy/PRODUCTION_CHECKLIST.md': 'a' }],
    ['feat(infra): docs navigation (#3455)', { 'site/src/components/Header.astro': 'a', 'bun.lock': 'b' }],
  ] as const)('%s', (title, files) => {
    expect(pr({ ...files }).run(title).why).toEqual([])
    expect(pr({ ...files }).run(title.replace(/^\w+/, 'chore')).why).toEqual(['drops-shipped-change'])
  })
})

describe('the pull request workflow runs the same script', () => {
  const read = (name: string) => readFileSync(join(import.meta.dir, '../../.github/workflows', name), 'utf8')
  const pullRequest = read('release-notes-scope.yml')
  const code = pullRequest.replace(/^\s*#.*$/gm, '')

  test('on pull_request, checking out the BASE (the checker), with the full history for the merge base', () => {
    expect(pullRequest).toMatch(/pull_request:\s*\n\s*types: \[[^\]]*synchronize[^\]]*edited[^\]]*\]/)
    expect(pullRequest).toContain('ref: ${{ github.event.pull_request.base.ref }}')
    expect(pullRequest).toContain('fetch-depth: 0')
  })

  // #3535: a gate that executes code supplied by the thing under test can be disarmed by it.
  test('the PR head is fetched as objects to judge and is never checked out or executed', () => {
    expect(code).not.toMatch(/github\.event\.pull_request\.head\.(sha|ref)/)
    expect(code).not.toMatch(/\bgit (checkout|switch|merge|rebase|reset)\b/)
    expect(code).toContain('+refs/pull/${PR}/head:refs/remotes/pull/${PR}/head')
  })

  test('it calls check-pr with the base ref, never $LAST_TAG, and the main job still calls check', () => {
    expect(pullRequest).toContain('bun scripts/release/notes-scope.ts check-pr "origin/${BASE_REF}" "$HEAD_SHA"')
    expect(code).not.toContain('LAST_TAG')
    expect(read('knope-release-pr.yml')).toContain('bun scripts/release/notes-scope.ts check "$LAST_TAG" HEAD')
  })

  test('the title is read live and never interpolated into a shell command', () => {
    expect(pullRequest).toContain('gh api "repos/$REPO/pulls/$PR" --jq \'.title\'')
    const runBlocks = pullRequest.split(/\n\s*run: \|\n/).slice(1).join('\n')
    expect(runBlocks).not.toMatch(/\$\{\{\s*github\.event\.pull_request\.(title|body)/)
  })
})
