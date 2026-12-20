import { describe, it, expect, beforeAll } from 'vitest'
import { checkScope, checkScopeRouting } from '../../orchestrator/src/scope.js'
import { loadLaneScopes, matchesPath, type LaneScope } from '../../orchestrator/src/fragments.js'
import { trackedFiles } from './codeowners.js'
import { readFileSync } from 'node:fs'
import { NEVER_WRITE_PATHS } from '../../orchestrator/src/config.js'
import { ISRG_ROOT_X1, ISRG_ROOT_X2, throwawayPrivateKeyPem } from './pem-fixtures.js'

const IOS: LaneScope = { owned: ['apps/ios/', '.github/workflows/ios*.yml'], notOwned: [] }
const NEVER = ['.env', 'deploy/', '.github/workflows/']

describe('checkScope', () => {
  it('passes a diff entirely inside the lane', () => {
    expect(checkScope(['apps/ios/Sources/App.swift'], IOS, [])).toEqual({ forbidden: [], strayed: [] })
  })

  it('flags a file outside the lane as strayed', () => {
    expect(checkScope(['apps/android/x.kt'], IOS, []).strayed).toEqual(['apps/android/x.kt'])
  })

  it('flags a never-write path as forbidden even when the lane owns it (via a glob match)', () => {
    const r = checkScope(['.github/workflows/ios-e2e.yml'], IOS, NEVER)
    expect(r.forbidden).toEqual(['.github/workflows/ios-e2e.yml'])
    expect(r.strayed).toEqual([])
  })

  it('enforces never-write even for an unrestricted lane', () => {
    const r = checkScope(['.env'], { owned: [], notOwned: [] }, NEVER)
    expect(r.forbidden).toEqual(['.env'])
  })

  it('reports every offending file, not just the first', () => {
    const r = checkScope(['apps/android/a.kt', 'src/client/b.ts'], IOS, [])
    expect(r.strayed).toHaveLength(2)
  })

  // --- Ruling 1: matchesPath (globs), not startsWith ---

  it('ios owns a glob workflow file (matchesPath, not startsWith)', () => {
    expect(checkScope(['.github/workflows/ios-e2e.yml'], IOS, []).strayed).toEqual([])
  })

  it('ios does not own an unrelated workflow file', () => {
    expect(checkScope(['.github/workflows/android.yml'], IOS, []).strayed).toEqual([
      '.github/workflows/android.yml',
    ])
  })

  it('infra owns a Dockerfile* glob', () => {
    const INFRA: LaneScope = { owned: ['deploy/', '.github/workflows/', 'site/', 'Dockerfile*', 'knope.toml', 'Caddyfile*'], notOwned: [] }
    expect(checkScope(['Dockerfile.build'], INFRA, []).strayed).toEqual([])
  })

  // --- Ruling 2: longest-match-wins overlap resolution, using REAL fragment data ---
  //
  // These scopes come straight from loadLaneScopes() against the real
  // .claude/agents/fragments/ sources, not synthetic fixtures — a previous
  // batch in this project shipped three bugs behind fixtures that didn't match
  // real data, and this is the guard against repeating that.

  describe('overlap resolution against real backend/desktop fragments', () => {
    let backend: LaneScope
    let desktop: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      if (!b || !d) throw new Error('expected backend and desktop lane fragments to exist')
      backend = b
      desktop = d
    })

    it('parses the real fragments into the expected owned/notOwned lists', () => {
      expect(backend.owned).toEqual([
        'apps/worker/',
        '/vitest.integration.config.ts',
        '/start-server.sh',
        'docs/api/',
        'docs/telephony/',
        'docs/runbooks/provider-webhook-rejections.md',
        'docs/runbooks/migrations.md',
        'sip-bridge/',
        'signal-notifier/',
        'src/server/',
        'tests/steps/backend/',
        'tests/steps/fixtures.ts',
        'tests/*.ts',
        'tests/helpers/',
        'tests/fixtures/',
        '.github/ci/*-baseline.json',
        'eslint.config.js',
        'lefthook.yml',
        'playwright.config.ts',
        'packages/test-specs/features/',
        'packages/i18n/locales/',
        'packages/i18n/deferred.json',
        'scripts/test-backend-bdd.sh',
        'drizzle/',
        'drizzle.config.ts',
        'package.json',
        'bun.lockb',
      ])
      expect(backend.notOwned).toEqual([
        'tests/',
        'tests/*.spec.ts',
        'tests/*.test.ts',
        'tests/mocks/',
        'packages/test-specs/',
        'packages/i18n/languages.ts',
        'packages/i18n/tools/',
      ])
      expect(desktop.owned).toEqual([
        'apps/desktop/',
        '/index.html',
        '/vite.config.ts',
        '/tsconfig.json',
        '/tsconfig.tests.json',
        '/vitest.desktop.config.ts',
        '/vitest.desktop.setup.ts',
        '/vitest.unit.config.ts',
        '/vitest.unit.setup.ts',
        '/playwright.docker.config.ts',
        '/playwright.live.config.ts',
        '/components.json',
        '/src/globals.d.ts',
        'public/',
        'flatpak/',
        'docs/DESKTOP_BUILD.md',
        'docs/runbooks/desktop-update-release.md',
        'src/client/',
        'tests/',
        'tests/mocks/',
        'playwright.config.ts',
        '.github/ci/*-baseline.json',
        'eslint.config.js',
        'lefthook.yml',
        'packages/test-specs/features/',
        'packages/i18n/locales/',
        'packages/i18n/deferred.json',
        'package.json',
        'bun.lockb',
      ])
      expect(desktop.notOwned).toEqual([
        'tests/steps/backend/',
        'src/server/',
        'packages/test-specs/',
        'packages/i18n/languages.ts',
        'packages/i18n/tools/',
        'tests/runner-boundary.spec.ts',
      ])
    })

    it('backend may write tests/steps/backend/scope.steps.ts — owned tests/steps/backend/ (20 chars) beats notOwned tests/ (6 chars)', () => {
      expect(checkScope(['tests/steps/backend/scope.steps.ts'], backend, []).strayed).toEqual([])
    })

    it('backend may not write tests/mocks/* — no owned match at all', () => {
      expect(checkScope(['tests/mocks/tauri.ts'], backend, []).strayed).toEqual(['tests/mocks/tauri.ts'])
    })

    it('desktop may not write tests/steps/backend/scope.steps.ts — notOwned tests/steps/backend/ (20) beats owned tests/ (6)', () => {
      expect(checkScope(['tests/steps/backend/scope.steps.ts'], desktop, []).strayed).toEqual([
        'tests/steps/backend/scope.steps.ts',
      ])
    })

    it('desktop may write tests/helpers.ts — owned tests/ matches, no notOwned match', () => {
      expect(checkScope(['tests/helpers.ts'], desktop, []).strayed).toEqual([])
    })
  })

  // --- tests/steps/ ownership fix: only tests/steps/backend/ is backend's ---
  //
  // The fragment used to say backend owns the whole tests/steps/ tree ("Step
  // definitions organized by domain") and desktop does NOT own any of it.
  // That was wrong at the file-content level: of the 144 *.ts files under
  // tests/steps/, 139 import `@playwright/test` and drive a real browser
  // `page` fixture — Playwright is desktop-only tooling (CLAUDE.md: "E2E via
  // Playwright (desktop)"), and the two files under tests/steps/ that don't
  // import it but still live outside tests/steps/backend/ (common/before-hooks.ts,
  // config/test-backend-server.ts) turn out to be desktop-only too on inspection
  // (page.addInitScript / a harness proving desktop's net_fetch origin
  // handling). The only genuinely API-only, browser-free step code lives
  // under tests/steps/backend/ — and playwright.config.ts's own `backend-bdd`
  // project definition says so directly: `steps: "tests/steps/backend/**/*.ts"`,
  // while its `bdd` (desktop) project loads every other tests/steps/<dir>
  // via `desktopStepDirs`. Five separate PRs in the 2026-09-22 fleet/verify
  // triage (#853, #854, #897, #916, #917) were desktop E2E flake fixes
  // (isVisible()/.first() probe sweeps — a defect that can only exist in
  // browser-driving code) rejected as "outside lane desktop's scope" for
  // touching tests/steps/<domain>/*.ts files that are desktop's in every
  // way except this one stale ownership line.
  //
  // The fix narrows backend's grant from all of tests/steps/ down to
  // tests/steps/backend/ (mirroring desktop's existing notOwned carve-out,
  // now equally narrowed) — not a blanket grant of tests/steps/ to desktop;
  // desktop already owns everything under tests/ via its unchanged `tests/`
  // entry, once the over-broad backend notOwned/owned pair no longer shadows it.

  describe('tests/steps/ ownership fix: tests/steps/backend/ is backend-exclusive, everything else under tests/steps/ is desktop-exclusive', () => {
    let backend: LaneScope
    let desktop: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      if (!b || !d) throw new Error('expected backend and desktop lane fragments to exist')
      backend = b
      desktop = d
    })

    // (a) the actual files from the five rejected PRs are now in-scope for desktop.
    it.each([
      'tests/steps/cases/cms-cases-steps.ts', // #853, #917
      'tests/steps/cases/cms-events-steps.ts', // #854
      'tests/steps/calls/call-steps.ts', // #897
      'tests/steps/hub/hub-steps.ts', // #897
      'tests/steps/messaging/conversations-full-steps.ts', // #897
      'tests/steps/notes/note-steps.ts', // #897
      'tests/steps/reports/report-steps.ts', // #897
      'tests/steps/security/security-steps.ts', // #897
      'tests/steps/admin/admin-settings-steps.ts', // #916
      'tests/steps/common/interaction-steps.ts', // #916
      'tests/steps/notes/custom-fields-steps.ts', // #916
      'tests/steps/settings/erasure-steps.ts', // #916
    ])('desktop may write %s', (file) => {
      expect(checkScope([file], desktop, []).strayed).toEqual([])
    })

    // (b) backend keeps exactly its own subdirectory.
    it('backend may write a new file under tests/steps/backend/', () => {
      expect(checkScope(['tests/steps/backend/new-domain.steps.ts'], backend, []).strayed).toEqual([])
    })

    // (c) the boundary is not widened past tests/steps/backend/ in either direction.
    it('backend may NOT write into any other tests/steps/ directory', () => {
      const r = checkScope(
        ['tests/steps/cases/cms-cases-steps.ts', 'tests/steps/admin/admin-settings-steps.ts'],
        backend,
        [],
      )
      expect(r.strayed).toEqual([
        'tests/steps/cases/cms-cases-steps.ts',
        'tests/steps/admin/admin-settings-steps.ts',
      ])
    })

    it('desktop may NOT write into tests/steps/backend/ — backend keeps its exclusive subdirectory', () => {
      expect(checkScope(['tests/steps/backend/recovery-group.steps.ts'], desktop, []).strayed).toEqual([
        'tests/steps/backend/recovery-group.steps.ts',
      ])
    })

    // (d) adjacent grants this fix must NOT touch stay exactly as they were.
    // packages/test-specs/features/ itself became a shared-write grant for
    // backend and desktop in the lane-boundary fix below (#847/#908/#938-style
    // narrow carve-out) — that grant is exercised in the
    // "packages/test-specs/features/ lane-scope fix" describe block further
    // down. What must NOT have moved is packages/test-specs/tools/ (coverage
    // tooling) and tests/mocks/, neither of which this or that fix touches.
    it('backend still does not own tests/mocks/ or packages/test-specs/tools/', () => {
      expect(checkScope(['tests/mocks/tauri.ts'], backend, []).strayed).toEqual(['tests/mocks/tauri.ts'])
      expect(checkScope(['packages/test-specs/tools/validate-coverage.ts'], backend, []).strayed).toEqual([
        'packages/test-specs/tools/validate-coverage.ts',
      ])
    })

    it('desktop still does not own packages/test-specs/tools/ or the shared i18n files', () => {
      expect(checkScope(['packages/test-specs/tools/validate-coverage.ts'], desktop, []).strayed).toEqual([
        'packages/test-specs/tools/validate-coverage.ts',
      ])
      expect(checkScope(['packages/i18n/languages.ts'], desktop, []).strayed).toEqual([
        'packages/i18n/languages.ts',
      ])
    })
  })

  // --- .github/ci/*-baseline.json grant extended to backend (#887) ---
  //
  // Desktop already owned `.github/ci/*-baseline.json` (its own tsc/lint
  // baseline tracker). Backend doing the exact same kind of work — clearing
  // its own baselined tsc debt under tests/steps/backend/ — hit the same gap
  // desktop's grant already solved for desktop, just never extended to
  // backend. This mirrors PR #938's shape: a narrow, precedented grant, not
  // a new category of risk (desktop has held unrestricted write access to
  // this exact glob all along).

  describe('.github/ci/*-baseline.json grant extended to backend (#887)', () => {
    let backend: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      if (!b) throw new Error('expected backend lane fragment to exist')
      backend = b
    })

    it('backend may write .github/ci/tsc-tests-baseline.json', () => {
      expect(checkScope(['.github/ci/tsc-tests-baseline.json'], backend, []).strayed).toEqual([])
    })

    it('the grant is scoped to *-baseline.json — backend still may not write .github/ci/audit-allowlist.txt', () => {
      expect(checkScope(['.github/ci/audit-allowlist.txt'], backend, []).strayed).toEqual([
        '.github/ci/audit-allowlist.txt',
      ])
    })

    it('the grant does not widen into the rest of .github/ — backend still may not write .github/workflows/ci.yml', () => {
      expect(checkScope(['.github/workflows/ci.yml'], backend, []).strayed).toEqual([
        '.github/workflows/ci.yml',
      ])
    })
  })

  // --- i18n lane-scope fix: platform lanes may add localized strings, but
  // only under packages/i18n/locales/. The rest of packages/i18n/ (the locale
  // list, codegen, validators) stays exclusive to shared-supervisor. Before
  // this fix, none of the four platform lanes owned any part of
  // packages/i18n/, so a feature PR that added a string (mandatory per the
  // project's i18n rule — see CLAUDE.md/i18n-string-workflow) was structurally
  // unmergeable: fleet/verify rejected the locale file as out-of-lane no
  // matter which platform authored the feature (observed on PRs #920, #917).

  describe('i18n lane-scope fix: platform lanes may write packages/i18n/locales/ only', () => {
    let desktop: LaneScope
    let backend: LaneScope
    let ios: LaneScope
    let android: LaneScope
    let shared: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const d = scopes['desktop']
      const b = scopes['backend']
      const i = scopes['ios']
      const a = scopes['android']
      const s = scopes['shared']
      if (!d || !b || !i || !a || !s) throw new Error('expected desktop/backend/ios/android/shared lane fragments to exist')
      desktop = d
      backend = b
      ios = i
      android = a
      shared = s
    })

    // (a) a platform-lane diff touching packages/i18n/locales/ is in scope.
    it.each(['desktop', 'backend', 'ios', 'android'] as const)(
      '%s may add/update a localized string under packages/i18n/locales/',
      (lane) => {
        const scope = { desktop, backend, ios, android }[lane]
        expect(checkScope(['packages/i18n/locales/en.json'], scope, []).strayed).toEqual([])
      },
    )

    // (b) the same lane touching packages/i18n/languages.ts or
    // packages/i18n/tools/ is still out of scope — the narrow grant to
    // locales/ must not widen into the rest of packages/i18n/.
    it.each(['desktop', 'backend', 'ios', 'android'] as const)(
      '%s may not touch packages/i18n/languages.ts (shared-supervisor exclusive)',
      (lane) => {
        const scope = { desktop, backend, ios, android }[lane]
        expect(checkScope(['packages/i18n/languages.ts'], scope, []).strayed).toEqual([
          'packages/i18n/languages.ts',
        ])
      },
    )

    it.each(['desktop', 'backend', 'ios', 'android'] as const)(
      '%s may not touch packages/i18n/tools/ (shared-supervisor exclusive)',
      (lane) => {
        const scope = { desktop, backend, ios, android }[lane]
        expect(checkScope(['packages/i18n/tools/i18n-codegen.ts'], scope, []).strayed).toEqual([
          'packages/i18n/tools/i18n-codegen.ts',
        ])
      },
    )

    // (c) shared lane is unaffected — it still owns everything under
    // packages/i18n/, locales/ included, via its unchanged `packages/i18n/`
    // owned entry.
    it('shared lane still owns packages/i18n/locales/, packages/i18n/languages.ts, and packages/i18n/tools/', () => {
      expect(checkScope(['packages/i18n/locales/en.json'], shared, []).strayed).toEqual([])
      expect(checkScope(['packages/i18n/languages.ts'], shared, []).strayed).toEqual([])
      expect(checkScope(['packages/i18n/tools/i18n-codegen.ts'], shared, []).strayed).toEqual([])
    })
  })

  // packages/i18n/deferred.json is the record of which strings still carry
  // verbatim English. Since #1930 an unrecorded verbatim-English value is a
  // hard error, so EVERY PR that adds a user-facing string must rewrite this
  // file (`bun run i18n:codegen --sync-deferral`). With the file owned by the
  // shared lane alone, every string-adding PR on a platform lane was a
  // guaranteed scope=fail: #1785, #1811 and a third PR all needed an operator
  // `scope:shared` grant the same day.
  describe('i18n deferral record: platform lanes may write packages/i18n/deferred.json, and nothing else outside locales/', () => {
    let scopes: Record<'desktop' | 'backend' | 'ios' | 'android' | 'shared', LaneScope>

    beforeAll(async () => {
      const all = await loadLaneScopes(process.cwd())
      const d = all['desktop']
      const b = all['backend']
      const i = all['ios']
      const a = all['android']
      const s = all['shared']
      if (!d || !b || !i || !a || !s) throw new Error('expected desktop/backend/ios/android/shared lane fragments to exist')
      scopes = { desktop: d, backend: b, ios: i, android: a, shared: s }
    })

    const PLATFORM_LANES = ['desktop', 'backend', 'ios', 'android'] as const

    it.each(PLATFORM_LANES)('%s may rewrite packages/i18n/deferred.json', (lane) => {
      expect(checkScope(['packages/i18n/deferred.json'], scopes[lane], []).strayed).toEqual([])
    })

    // The realistic diff: a string-adding PR touches its platform code, the
    // locale sources, and the deferral record — all in one lane's scope.
    it.each([
      ['desktop', 'src/client/routes/settings.tsx'],
      ['backend', 'apps/worker/routes/hubs.ts'],
      ['ios', 'apps/ios/Sources/Views/Admin/TagsAdminView.swift'],
      ['android', 'apps/android/app/src/main/java/org/llamenos/ui/Foo.kt'],
    ] as const)('%s string-adding diff (code + locales + deferred.json) has no strays', (lane, codeFile) => {
      const diff = [codeFile, 'packages/i18n/locales/en.json', 'packages/i18n/locales/de.json', 'packages/i18n/deferred.json']
      expect(checkScope(diff, scopes[lane], []).strayed).toEqual([])
    })

    // Break-it: the grant is ONE FILE. If any of these stops straying, the
    // grant has been widened past what its justification covers (generated
    // bookkeeping that the i18n completeness gate validates independently).
    // (packages/i18n/package.json is deliberately absent: the lanes' bare
    // `package.json` dependency grant is a basename pattern and already
    // matches it at every depth, independent of this change.)
    it.each(PLATFORM_LANES)('%s still may not touch the rest of packages/i18n/ outside locales/', (lane) => {
      const stillShared = [
        'packages/i18n/languages.ts',
        'packages/i18n/index.ts',
        'packages/i18n/README.md',
        'packages/i18n/tools/i18n-codegen.ts',
        'packages/i18n/tools/validate-strings.ts',
        'packages/i18n/tools/deferral.ts',
        'packages/i18n/tools/validate-allowlist.json',
      ]
      expect(checkScope(stillShared, scopes[lane], []).strayed).toEqual(stillShared)
    })

    it('shared still owns packages/i18n/deferred.json', () => {
      expect(checkScope(['packages/i18n/deferred.json'], scopes.shared, []).strayed).toEqual([])
    })

    // The grant is a FILE grant: a platform lane that owns no other part of
    // packages/ is not given the file's directory.
    it.each(PLATFORM_LANES)('%s was not handed packages/i18n/ as a whole', (lane) => {
      expect(scopes[lane].owned).not.toContain('packages/i18n/')
      expect(scopes[lane].owned).toContain('packages/i18n/deferred.json')
    })
  })

  // docs/security/ was owned by NO lane, so a PR that changes crypto and
  // documents it in docs/security/CRYPTO_ARCHITECTURE.md was a guaranteed
  // scope=NO-VERDICT (#1811: one line of that file, no scope:* label could
  // reach it). Operator ruling: the shared lane owns it. Judged by authority
  // moved: documentation only, no code path, and a crypto architecture document
  // is squarely shared-domain.
  describe('docs/security/ is owned by the shared lane and no one else', () => {
    let all: Record<string, LaneScope>

    beforeAll(async () => {
      all = await loadLaneScopes(process.cwd())
    })

    const lane = (name: string): LaneScope => {
      const s = all[name]
      if (!s) throw new Error(`expected lane fragment for ${name}`)
      return s
    }

    it('shared may edit docs/security/CRYPTO_ARCHITECTURE.md', () => {
      expect(checkScope(['docs/security/CRYPTO_ARCHITECTURE.md'], lane('shared'), []).strayed).toEqual([])
    })

    it('shared owns every file that exists under docs/security/', () => {
      const files = trackedFiles().filter((f) => f.startsWith('docs/security/'))
      expect(files.length).toBeGreaterThan(0)
      expect(checkScope(files, lane('shared'), []).strayed).toEqual([])
    })

    // Break-it: the grant moves ONE directory to ONE lane. Every other lane
    // must still stray on it, and shared must still stray on unowned paths.
    it.each(['ios', 'android', 'desktop', 'backend', 'infra'])('%s still may not touch docs/security/', (name) => {
      const f = ['docs/security/CRYPTO_ARCHITECTURE.md', 'docs/security/THREAT_MODEL.md']
      expect(checkScope(f, lane(name), []).strayed).toEqual(f)
    })

    it('shared was not handed docs/ as a whole', () => {
      expect(lane('shared').owned).not.toContain('docs/')
      expect(lane('shared').owned).toContain('docs/security/')
      expect(checkScope(['docs/QUICKSTART.md', 'docs/epics/EP01.md', 'docs/superpowers/specs/x.md'], lane('shared'), []).strayed).toEqual([
        'docs/QUICKSTART.md',
        'docs/epics/EP01.md',
        'docs/superpowers/specs/x.md',
      ])
    })

    it('shared still strays on a genuinely unowned path', () => {
      expect(checkScope(['some-unowned-dir/file.md'], lane('shared'), []).strayed).toEqual(['some-unowned-dir/file.md'])
    })
  })

  // --- Lane boundary fix, 2026-09-22: four PRs blocked on the same
  // fleet/verify scope question across three lanes (#890 desktop, #887/#847/
  // #908 backend). Read from the repo's own configuration and structure
  // (root.package.json's `lint` script, each PR's actual diff, CLAUDE.md's
  // "129 .feature files tagged @backend/@desktop/@ios/@android"), not
  // invented — mirrors #938 (packages/i18n/locales/) and #943
  // (tests/steps/backend/) in shape: narrow, evidence-led grants, never a
  // blanket "everyone owns everything" widening.
  //
  // Four distinct fixes, each independently evidenced:
  //
  // 1. eslint.config.js / lefthook.yml — root tooling config, structurally a
  //    flat array of independent, path-scoped rule blocks (confirmed by
  //    reading #890's actual diff: its new block is `files: ['src/client/**/
  //    ...', 'tests/**/*.ts'], ignores: ['tests/steps/**/*.ts']` — scoped to
  //    exactly desktop's own trees). package.json's root `lint` script is
  //    `eslint src/ apps/worker/ orchestrator/ tests/orchestrator/` — of the
  //    four platform lanes, only desktop (src/, tests/) and backend
  //    (apps/worker/) are covered by it; android and iOS have no ESLint-
  //    relevant owned paths at all (Kotlin/Swift), and shared's #836 (the
  //    "shared third" of the same #647 split) landed clean without touching
  //    either file, confirming shared does not need this grant. Backend's own
  //    tracking issue #702 explicitly lists "apps/worker, sip-bridge,
  //    signal-notifier and tests/steps are added to the lefthook pre-commit
  //    ESLint glob" as an acceptance criterion — backend WILL need this grant
  //    even though #887/#847/#908 (the backend PRs on hand) happen not to
  //    exercise it yet.
  //
  // 2. src/server/ — NOT desktop's. It is the Bun server bootstrap that
  //    imports directly from apps/worker/{db,services,lib} and wires up the
  //    Hono app onto Bun's native HTTP — backend's domain by every import in
  //    the file. #890 touched it only incidentally (a mechanical lint fix,
  //    3 lines) while it was nobody's declared path at all. Moved to
  //    backend's owned list; deliberately NOT added to desktop's — #890
  //    keeps exactly one file strayed, and that is the correct outcome (see
  //    the PR-by-PR table in this fix's PR body).
  //
  // 3. tests/steps/fixtures.ts — genuinely shared: every directory under
  //    tests/steps/ imports it (grep confirms all 19, both backend's
  //    tests/steps/backend/ and every desktop-owned domain directory).
  //    #887's diff narrows RolesWorld.cachedRoles from `Array<Record<string,
  //    unknown>>` to a real `RoleDefinition[]` — a type backend needed
  //    tightened, that both lanes' consumers must then satisfy. Desktop
  //    already owns this file via its blanket `tests/` grant; only backend
  //    needed the explicit narrow add.
  //
  // 4. packages/test-specs/features/ — CLAUDE.md already states test-specs
  //    is "129 .feature files tagged @backend/@desktop/@ios/@android"; grep
  //    confirms real tag counts across all four (90/50/32/31 files
  //    respectively). #847 and #908 both add clean, single-tag `@backend`
  //    scenarios to files that already exist under packages/test-specs/
  //    features/security/ — no cross-tag edits, no touch to
  //    packages/test-specs/tools/ (the coverage checker, #836 confirms that
  //    stays shared-exclusive). Narrow carve-out granted to all four platform
  //    lanes, mirroring packages/i18n/locales/ exactly; packages/test-specs/
  //    tools/ and the repo docs at its root (README.md, STEP_VOCABULARY.md,
  //    package.json) stay shared-supervisor-exclusive.
  //
  // 5. playwright.config.ts — desktop already owns the whole file. #908 adds
  //    a `backend-bdd-global-setting` Playwright project object (additive,
  //    scoped to `steps: "tests/steps/backend/**/*.ts"`) alongside the
  //    existing `backend-bdd` project — both are backend's own test-project
  //    definitions inside a file desktop otherwise owns, the same shape
  //    #943 already established for this exact file. Narrow shared-write
  //    added for backend.
  //
  // 6. scripts/test-backend-bdd.sh — package.json's `test:backend:bdd` script
  //    target, already named as backend's own quality gate in this fragment's
  //    "Quality Gates" section before this fix. `scripts/` as a whole is a
  //    mixed bag (android-parallel-e2e.sh, ios-build.sh, release/, etc.) with
  //    no single owner and is NOT granted wholesale here — only the one file
  //    #908 actually touches.
  //
  // What was deliberately NOT done: tests/steps/admin/, tests/steps/auth/,
  // and tests/steps/cases/ (also touched by #887) are NOT granted to backend.
  // Those edits are genuine, unaccommodated strays — see this fix's PR body
  // for the verdict on #887 and #890.

  describe('root tooling config (eslint.config.js, lefthook.yml): backend and desktop shared-write, nobody else', () => {
    let backend: LaneScope
    let desktop: LaneScope
    let ios: LaneScope
    let android: LaneScope
    let shared: LaneScope
    let infra: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      const i = scopes['ios']
      const a = scopes['android']
      const s = scopes['shared']
      const inf = scopes['infra']
      if (!b || !d || !i || !a || !s || !inf) throw new Error('expected all six lane fragments to exist')
      backend = b
      desktop = d
      ios = i
      android = a
      shared = s
      infra = inf
    })

    it.each(['eslint.config.js', 'lefthook.yml'])('backend may write %s', (file) => {
      expect(checkScope([file], backend, []).strayed).toEqual([])
    })

    it.each(['eslint.config.js', 'lefthook.yml'])('desktop may write %s', (file) => {
      expect(checkScope([file], desktop, []).strayed).toEqual([])
    })

    it.each(['eslint.config.js', 'lefthook.yml'])('ios may NOT write %s — no ESLint-relevant owned paths', (file) => {
      expect(checkScope([file], ios, []).strayed).toEqual([file])
    })

    it.each(['eslint.config.js', 'lefthook.yml'])('android may NOT write %s — no ESLint-relevant owned paths', (file) => {
      expect(checkScope([file], android, []).strayed).toEqual([file])
    })

    it.each(['eslint.config.js', 'lefthook.yml'])('shared may NOT write %s — #836 landed without needing it', (file) => {
      expect(checkScope([file], shared, []).strayed).toEqual([file])
    })

    it.each(['eslint.config.js', 'lefthook.yml'])('infra may NOT write %s — not infra tooling', (file) => {
      expect(checkScope([file], infra, []).strayed).toEqual([file])
    })

    // The exact file #890 tripped on: confirms the grant resolves the red.
    it('desktop may write the actual lint-block diff shape from #890', () => {
      expect(
        checkScope(['eslint.config.js', 'lefthook.yml', 'src/client/main.tsx', 'tests/helpers.ts'], desktop, [])
          .strayed,
      ).toEqual([])
    })
  })

  describe('src/server/ ownership fix: backend, not desktop (#890)', () => {
    let backend: LaneScope
    let desktop: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      if (!b || !d) throw new Error('expected backend and desktop lane fragments to exist')
      backend = b
      desktop = d
    })

    it('backend may write src/server/index.ts — it wires apps/worker onto Bun HTTP', () => {
      expect(checkScope(['src/server/index.ts'], backend, []).strayed).toEqual([])
    })

    it('desktop may NOT write src/server/index.ts — genuine stray, not accommodated (#890 verdict)', () => {
      expect(checkScope(['src/server/index.ts'], desktop, []).strayed).toEqual(['src/server/index.ts'])
    })

    it('desktop keeps its unrelated src/client/ grant — the fix does not widen or narrow that', () => {
      expect(checkScope(['src/client/main.tsx'], desktop, []).strayed).toEqual([])
    })
  })

  describe('tests/steps/fixtures.ts lane-scope fix: backend shared-write added, desktop already had it (#887)', () => {
    let backend: LaneScope
    let desktop: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      if (!b || !d) throw new Error('expected backend and desktop lane fragments to exist')
      backend = b
      desktop = d
    })

    it('backend may write tests/steps/fixtures.ts', () => {
      expect(checkScope(['tests/steps/fixtures.ts'], backend, []).strayed).toEqual([])
    })

    it('desktop may write tests/steps/fixtures.ts — via its unchanged blanket tests/ grant', () => {
      expect(checkScope(['tests/steps/fixtures.ts'], desktop, []).strayed).toEqual([])
    })

    it('the grant is scoped to the one file — backend still may not write other desktop-owned tests/steps/ directories', () => {
      const r = checkScope(
        ['tests/steps/admin/admin-flow-steps.ts', 'tests/steps/auth/pin-lockout-steps.ts', 'tests/steps/cases/cms-events-steps.ts'],
        backend,
        [],
      )
      expect(r.strayed).toEqual([
        'tests/steps/admin/admin-flow-steps.ts',
        'tests/steps/auth/pin-lockout-steps.ts',
        'tests/steps/cases/cms-events-steps.ts',
      ])
    })
  })

  describe('shared test-helper lane-scope fix: backend shared-write on tests/api-helpers.ts and tests/simulation-helpers.ts (#1115)', () => {
    let backend: LaneScope
    let desktop: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      if (!b || !d) throw new Error('expected backend and desktop lane fragments to exist')
      backend = b
      desktop = d
    })

    // Same class of grant, and the same reason, as tests/steps/fixtures.ts above:
    // backend's own BDD suite imports these, so a lane that cannot write them
    // cannot fix its own tests. tests/api-helpers.ts has 108 importers across
    // tests/, tests/simulation-helpers.ts has 24, both heavily from
    // tests/steps/backend/. Before this grant, #1064 and #1072 were hard-blocked
    // at fleet/verify for touching test infrastructure they depend on.
    it('backend may write the shared test helpers its own suite imports', () => {
      expect(checkScope(['tests/api-helpers.ts', 'tests/simulation-helpers.ts'], backend, []).strayed).toEqual([])
    })

    it('desktop may write them too — via its unchanged blanket tests/ grant', () => {
      expect(checkScope(['tests/api-helpers.ts', 'tests/simulation-helpers.ts'], desktop, []).strayed).toEqual([])
    })

    it('the grant is scoped to those two files — backend still may not write tests/mocks/ or desktop step directories', () => {
      const r = checkScope(
        ['tests/mocks/tauri.ts', 'tests/steps/calls/multi-hub-call-steps.ts', 'tests/steps/hub/hub-steps.ts'],
        backend,
        [],
      )
      expect(r.strayed).toEqual([
        'tests/mocks/tauri.ts',
        'tests/steps/calls/multi-hub-call-steps.ts',
        'tests/steps/hub/hub-steps.ts',
      ])
    })
  })

  describe('packages/test-specs/features/ lane-scope fix: all four platform lanes shared-write, tools/ stays shared-exclusive (#847, #908)', () => {
    let backend: LaneScope
    let desktop: LaneScope
    let ios: LaneScope
    let android: LaneScope
    let shared: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      const i = scopes['ios']
      const a = scopes['android']
      const s = scopes['shared']
      if (!b || !d || !i || !a || !s) throw new Error('expected backend/desktop/ios/android/shared lane fragments to exist')
      backend = b
      desktop = d
      ios = i
      android = a
      shared = s
    })

    // (a) the actual files from #847 and #908 are now in scope for backend.
    it.each([
      'packages/test-specs/features/security/recovery-group.feature', // #847
      'packages/test-specs/features/security/webauthn-flow.feature', // #908
    ])('backend may write %s', (file) => {
      expect(checkScope([file], backend, []).strayed).toEqual([])
    })

    // (b) every platform lane gets the same carve-out, not just backend.
    it.each(['desktop', 'backend', 'ios', 'android'] as const)(
      '%s may add/update a scenario under packages/test-specs/features/',
      (lane) => {
        const scope = { desktop, backend, ios, android }[lane]
        expect(checkScope(['packages/test-specs/features/security/new-scenario.feature'], scope, []).strayed).toEqual([])
      },
    )

    // (c) the grant does not widen into packages/test-specs/tools/ or the
    // directory's root docs — those stay shared-supervisor-exclusive.
    it.each(['desktop', 'backend', 'ios', 'android'] as const)(
      '%s may NOT touch packages/test-specs/tools/ (shared-supervisor exclusive)',
      (lane) => {
        const scope = { desktop, backend, ios, android }[lane]
        expect(checkScope(['packages/test-specs/tools/validate-coverage.ts'], scope, []).strayed).toEqual([
          'packages/test-specs/tools/validate-coverage.ts',
        ])
      },
    )

    it.each(['desktop', 'backend', 'ios', 'android'] as const)(
      '%s may NOT touch packages/test-specs/ root docs (shared-supervisor exclusive)',
      (lane) => {
        const scope = { desktop, backend, ios, android }[lane]
        expect(checkScope(['packages/test-specs/README.md'], scope, []).strayed).toEqual([
          'packages/test-specs/README.md',
        ])
      },
    )

    // (d) shared lane is unaffected — it still owns everything under
    // packages/test-specs/, features/ included, via its unchanged blanket
    // `packages/test-specs/` owned entry.
    it('shared lane still owns packages/test-specs/features/, packages/test-specs/tools/, and the root docs', () => {
      expect(checkScope(['packages/test-specs/features/security/x.feature'], shared, []).strayed).toEqual([])
      expect(checkScope(['packages/test-specs/tools/validate-coverage.ts'], shared, []).strayed).toEqual([])
      expect(checkScope(['packages/test-specs/README.md'], shared, []).strayed).toEqual([])
    })
  })

  describe('playwright.config.ts lane-scope fix: backend narrow shared-write added, desktop keeps full ownership (#908)', () => {
    let backend: LaneScope
    let desktop: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      if (!b || !d) throw new Error('expected backend and desktop lane fragments to exist')
      backend = b
      desktop = d
    })

    it('backend may write playwright.config.ts', () => {
      expect(checkScope(['playwright.config.ts'], backend, []).strayed).toEqual([])
    })

    it('desktop still owns playwright.config.ts — the grant to backend does not remove it', () => {
      expect(checkScope(['playwright.config.ts'], desktop, []).strayed).toEqual([])
    })
  })

  describe('scripts/test-backend-bdd.sh lane-scope fix: backend only, not a scripts/ blanket grant (#908)', () => {
    let backend: LaneScope
    let desktop: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      const d = scopes['desktop']
      if (!b || !d) throw new Error('expected backend and desktop lane fragments to exist')
      backend = b
      desktop = d
    })

    it('backend may write scripts/test-backend-bdd.sh', () => {
      expect(checkScope(['scripts/test-backend-bdd.sh'], backend, []).strayed).toEqual([])
    })

    it('the grant is scoped to the one file — backend still may not write an unrelated scripts/ file', () => {
      expect(checkScope(['scripts/android-parallel-e2e.sh'], backend, []).strayed).toEqual([
        'scripts/android-parallel-e2e.sh',
      ])
    })

    it('desktop may not write scripts/test-backend-bdd.sh — it is not desktop\'s file', () => {
      expect(checkScope(['scripts/test-backend-bdd.sh'], desktop, []).strayed).toEqual([
        'scripts/test-backend-bdd.sh',
      ])
    })
  })

  describe('neverWrite stays untouched by the lane-boundary fix — every new grant is checked against the real secret patterns', () => {
    let backend: LaneScope

    beforeAll(async () => {
      const scopes = await loadLaneScopes(process.cwd())
      const b = scopes['backend']
      if (!b) throw new Error('expected backend lane fragment to exist')
      backend = b
    })

    // Real SECRET_PATH_PATTERNS from config.ts — pinned here rather than
    // imported so this test still catches a regression if config.ts's
    // NEVER_WRITE_PATHS export is ever accidentally narrowed.
    const NEVER = ['.env', '.dev.vars', 'keystore.properties', '*.pem', 'id_rsa', 'id_ed25519', '*.jks', '*.keystore', '*.p8', '*.p12', '*.pfx', '*.key', '*.mobileprovision', '.npmrc', '.pgpass', 'authorized_keys']

    it('none of the six new grants (eslint.config.js, lefthook.yml, src/server/, tests/steps/fixtures.ts, packages/test-specs/features/, playwright.config.ts, scripts/test-backend-bdd.sh) collide with a secret pattern', () => {
      const newlyGranted = [
        'eslint.config.js',
        'lefthook.yml',
        'src/server/index.ts',
        'tests/steps/fixtures.ts',
        'packages/test-specs/features/security/x.feature',
        'playwright.config.ts',
        'scripts/test-backend-bdd.sh',
      ]
      for (const f of newlyGranted) {
        expect(NEVER.some((p) => matchesPath(f, p)), `${f} unexpectedly matches a neverWrite pattern`).toBe(false)
      }
    })

    it('an unrestricted lane still cannot write a secret through one of the new shared files\' own directories', () => {
      // Sanity: neverWrite still wins even where a lane now has a broad new
      // owned entry (e.g. backend's packages/test-specs/features/) — a
      // hypothetical secret dropped into that tree is still forbidden, not
      // merely strayed.
      const r = checkScope(['packages/test-specs/features/.env'], backend, ['.env'])
      expect(r.forbidden).toEqual(['packages/test-specs/features/.env'])
      expect(r.strayed).toEqual([])
    })

    it('sanity: the never-write list itself is unchanged by this fix — deploy/ and .github/workflows/ remain the merge-gate\'s job, not the write gate\'s', () => {
      // This mirrors config.ts's own documented reasoning (see
      // assertLiveLanesHaveScope's doc comment) — restated here as a
      // regression guard specific to this fix, not a re-test of config.ts.
      expect(NEVER).not.toContain('deploy/')
      expect(NEVER).not.toContain('.github/workflows/')
    })
  })

  it('neverWrite is absolute and beats an owned match, even a longer one', () => {
    const scope: LaneScope = { owned: ['deploy/prod/'], notOwned: [] }
    const r = checkScope(['deploy/prod/values.yaml'], scope, ['deploy/'])
    expect(r.forbidden).toEqual(['deploy/prod/values.yaml'])
    expect(r.strayed).toEqual([])
  })

  it('neverWrite binds even a lane with an empty owned list', () => {
    const r = checkScope(['.env'], { owned: [], notOwned: [] }, ['.env'])
    expect(r.forbidden).toEqual(['.env'])
  })

  it('on an exact-length tie between owned and notOwned, notOwned (deny) wins', () => {
    const scope: LaneScope = { owned: ['apps/ios/'], notOwned: ['apps/ios/' /* same length as owned */] }
    expect(checkScope(['apps/ios/x.swift'], scope, []).strayed).toEqual(['apps/ios/x.swift'])
  })

  // --- G1 regression: bare-filename neverWrite patterns must catch nested secrets ---

  it('marks a nested .env file as forbidden — the case matchesPath used to miss via startsWith', () => {
    const r = checkScope(['apps/worker/config/.env'], { owned: ['apps/worker/'], notOwned: [] }, ['.env'])
    expect(r.forbidden).toEqual(['apps/worker/config/.env'])
    expect(r.strayed).toEqual([])
  })

  // --- G1 specificity check: does a short basename pattern ever outrank a
  // long owned directory pattern in a way that blocks legitimate work? ---
  //
  // neverWrite is checked first and unconditionally (see checkScope's doc
  // comment), so it is immune to this question by construction — it never
  // competes with owned/notOwned length at all. The question only applies to
  // owned-vs-notOwned overlap. Against the real fragments, every directory
  // pattern is at least 5 characters (`site/`) and no lane's `notOwned` list
  // currently contains a bare-filename pattern at all — so the risky
  // configuration (a `notOwned` basename pattern shorter than a competing
  // `owned` directory pattern for the same file) does not occur in the
  // current data. This test demonstrates the safe case holds when a bare
  // basename pattern IS mixed into `notOwned`.
  it('a long owned directory pattern beats a short notOwned basename pattern for the same file', () => {
    const scope: LaneScope = { owned: ['apps/worker/'], notOwned: ['config.ts'] }
    const r = checkScope(['apps/worker/config.ts'], scope, [])
    expect(r.strayed).toEqual([])
  })

  it('flags every already-passing scope case above still holds after the matchesPath fix', () => {
    expect(checkScope(['.github/workflows/ios-e2e.yml'], IOS, []).strayed).toEqual([])
    expect(checkScope(['.github/workflows/android.yml'], IOS, []).strayed).toEqual([
      '.github/workflows/android.yml',
    ])
  })
})

/**
 * #1066: no lane owned `scripts/`, so fleet/review rejected every PR touching
 * it as out-of-scope — which made #1040 (bootstrap-admin prints the secret
 * seed labelled as the public key) unfixable by any worker (#1060).
 *
 * These assert against REAL tracked files with the same `matchesPath` the
 * gate uses, never string-against-string: a scope rule that reads right but
 * matches no file is exactly how CODEOWNERS once guarded a file named `auth`
 * that did not exist.
 */
describe('scripts/ ownership (#1066): infra owns it, backend keeps its own gate script', () => {
  let scopes: Record<string, LaneScope>
  let infra: LaneScope
  let backend: LaneScope
  let files: string[]

  beforeAll(async () => {
    scopes = await loadLaneScopes(process.cwd())
    const inf = scopes['infra']
    const b = scopes['backend']
    if (!inf || !b) throw new Error('expected infra and backend lane fragments to exist')
    infra = inf
    backend = b
    files = trackedFiles()
  })

  it.each([
    'scripts/bootstrap-admin.ts',
    'scripts/lib/bootstrap-admin-keys.ts',
    'scripts/verify-build.sh',
    'scripts/build-iso.sh',
    'scripts/iso-builder/preseed.cfg.template',
    'scripts/release/promote-release.sh',
    'scripts/test-integration-full.sh',
  ])('infra may write %s', (file) => {
    expect(checkScope([file], infra, []).strayed).toEqual([])
  })

  it('the exact #1060 scripts/ diff is in scope for infra', () => {
    expect(checkScope(['scripts/bootstrap-admin.ts', 'scripts/lib/bootstrap-admin-keys.ts'], infra, []).strayed)
      .toEqual([])
  })

  it('scripts/test-backend-bdd.sh stays backend\'s: infra carves it out, backend may still write it', () => {
    expect(checkScope(['scripts/test-backend-bdd.sh'], infra, []).strayed).toEqual(['scripts/test-backend-bdd.sh'])
    expect(checkScope(['scripts/test-backend-bdd.sh'], backend, []).strayed).toEqual([])
  })

  it('every tracked file under scripts/ is owned by at least one lane', () => {
    const scriptFiles = files.filter((f) => f.startsWith('scripts/'))
    expect(scriptFiles).toContain('scripts/bootstrap-admin.ts')
    const unowned = scriptFiles.filter(
      (f) => !Object.values(scopes).some((s) => checkScope([f], s, []).strayed.length === 0 && s.owned.length > 0),
    )
    expect(unowned, `scripts/ files no lane may write:\n${unowned.join('\n')}`).toEqual([])
  })

  it('every owned and notOwned rule of every lane matches at least one tracked file', () => {
    const dead: string[] = []
    for (const [lane, s] of Object.entries(scopes)) {
      for (const p of [...s.owned, ...s.notOwned]) {
        if (!files.some((f) => matchesPath(f, p))) dead.push(`${lane}: ${p}`)
      }
    }
    expect(dead, `lane scope rules matching no tracked file:\n${dead.join('\n')}`).toEqual([])
  })
})

/**
 * #1235: the shared lane owns both ends of a crypto BDD scenario — the Rust
 * crate under `packages/crypto/` and the feature file under
 * `packages/test-specs/` — but not `tests/steps/crypto/`, the step
 * definitions that make the scenario execute. A scenario cannot be
 * implemented without them, so the lane that writes the scenario was
 * structurally barred from the middle of its own work, and `fleet/review`
 * refused the PR for straying.
 *
 * This is the scope-forced compromise #1181 exists to prevent: the failure
 * mode is not a red check, it is a worker quietly shipping the partial fix
 * that fits inside its lane. So the rail asserts the whole diff a crypto
 * scenario change requires is writable BY ONE LANE — three separate
 * per-file assertions would each pass under the very split that caused the
 * failure.
 */
describe('crypto BDD is writable end to end by the lane that owns the crypto domain (#1235)', () => {
  let scopes: Record<string, LaneScope>
  let shared: LaneScope
  let desktop: LaneScope
  let files: string[]

  // The exact file list of #1235, the PR this gap blocked.
  const CRYPTO_SCENARIO_DIFF = [
    'packages/crypto/tests/interop.rs',
    'packages/test-specs/features/security/crypto-interop.feature',
    'tests/steps/crypto/crypto-steps.ts',
  ]

  beforeAll(async () => {
    scopes = await loadLaneScopes(process.cwd())
    const s = scopes['shared']
    const d = scopes['desktop']
    if (!s || !d) throw new Error('expected shared and desktop lane fragments to exist')
    shared = s
    desktop = d
    files = trackedFiles()
  })

  it('the three files are real tracked files, not a scope rule guarding nothing', () => {
    for (const f of CRYPTO_SCENARIO_DIFF) expect(files, `${f} is not tracked`).toContain(f)
  })

  it('the exact #1235 diff is in scope for shared — crate, feature file and step definitions together', () => {
    expect(checkScope(CRYPTO_SCENARIO_DIFF, shared, []).strayed).toEqual([])
  })

  it('SOME single lane can write the whole diff — the property the split broke', () => {
    const capable = Object.entries(scopes)
      .filter(([, s]) => s.owned.length > 0 && checkScope(CRYPTO_SCENARIO_DIFF, s, []).strayed.length === 0)
      .map(([lane]) => lane)
    expect(capable, 'no lane may write a crypto scenario and its step definitions in one diff').toContain('shared')
  })

  it('desktop keeps tests/steps/crypto/ — the grant is shared-write, not a transfer', () => {
    // The steps are Playwright browser code loaded by the desktop bdd
    // project; desktop must still be able to change them, exactly as it
    // still owns tests/steps/fixtures.ts and playwright.config.ts alongside
    // backend's narrow grants on both.
    expect(checkScope(['tests/steps/crypto/crypto-steps.ts'], desktop, []).strayed).toEqual([])
  })

  it.each([
    'tests/steps/backend/hub-scoped-call-settings.steps.ts',
    'tests/steps/hub/hub-steps.ts',
    'tests/steps/fixtures.ts',
    'tests/mocks/tauri-core.ts',
    'tests/api-helpers.ts',
    'tests/global-setup.ts',
  ])('the grant does not widen into the rest of tests/ — shared may not write %s', (file) => {
    expect(checkScope([file], shared, []).strayed).toEqual([file])
  })

  it('shared owns exactly one path under tests/ — a blanket tests/ grant would hand it every platform\'s step code', () => {
    expect(shared.owned.filter((p) => p.startsWith('tests/'))).toEqual(['tests/steps/crypto/'])
  })
})

/**
 * The gate's scope half after #3056: lane write-scope is ROUTING, not a gate.
 * Only never-write (`forbidden`) and the supply chain (`supplyChain`) refuse;
 * every other path outside the PR's own lane lands in `outside`, which names
 * who should review and fails nothing. There is no grant input any more.
 */
describe('checkScopeRouting — stray-scope is routing, never-write is the gate (#3056)', () => {
  const backend: LaneScope = { owned: ['apps/worker/', 'tests/steps/backend/'], notOwned: ['tests/'] }
  const infra: LaneScope = { owned: ['deploy/', '.github/workflows/', 'scripts/'], notOwned: [] }
  const emptyLane: LaneScope = { owned: [], notOwned: [] }
  const never = ['deploy/secrets/']
  const excluded = ['.github/workflows/', '.github/actions/', 'deploy/', 'Dockerfile*', 'Caddyfile*', 'knope.toml', 'package.json', 'bun.lockb']

  it('a file outside the own lane is reported as outside, and is not refused', () => {
    const r = checkScopeRouting(['apps/worker/a.ts', 'src/client/b.ts', 'apps/ios/X.swift'], backend, never, excluded)
    expect(r.outside).toEqual(['src/client/b.ts', 'apps/ios/X.swift'])
    expect(r.forbidden).toEqual([])
    expect(r.supplyChain).toEqual([])
  })

  it('a diff wholly inside the own lane has nothing outside', () => {
    expect(checkScopeRouting(['apps/worker/a.ts', 'tests/steps/backend/a.steps.ts'], backend, never, excluded))
      .toEqual({ forbidden: [], supplyChain: [], outside: [] })
  })

  it('resolves the own lane by longest match, owned against notOwned', () => {
    // backend owns tests/steps/backend/ but disclaims the rest of tests/.
    expect(checkScopeRouting(['tests/steps/backend/a.steps.ts', 'tests/mocks/b.ts'], backend, never).outside)
      .toEqual(['tests/mocks/b.ts'])
  })

  // The security half, KEPT. No lane owns a never-write path and no amount of
  // cross-lane routing reaches one.
  it('never-write stays an absolute refusal, and is not also counted as outside', () => {
    const r = checkScopeRouting(['deploy/secrets/prod.pem'], backend, never, excluded)
    expect(r.forbidden).toEqual(['deploy/secrets/prod.pem'])
    expect(r.outside).toEqual([])
    expect(r.supplyChain).toEqual([])
  })

  it('never-write binds an unrestricted own lane too', () => {
    const r = checkScopeRouting(['anything/at/all.ts', 'deploy/secrets/k.pem'], emptyLane, never, excluded)
    expect(r.forbidden).toEqual(['deploy/secrets/k.pem'])
  })

  // An own lane that owns nothing (a branch that is not `fleet/<lane>/…`) has
  // every non-secret path outside it, so each is routed for review — and, since
  // it owns no supply-chain path either, the supply-chain ones are REFUSED (#3308).
  // This test used to assert `supplyChain` was empty here, which pinned the hole:
  // the same CI/deploy diff passed or failed on the author's choice of branch name.
  it('an own lane that owns nothing routes every path, refuses the supply chain and secrets, and nothing else', () => {
    const r = checkScopeRouting(['anything/at/all.ts', 'deploy/x.yml', '.github/workflows/ci.yml', 'package.json'], emptyLane, never, excluded)
    expect(r.outside).toEqual(['anything/at/all.ts', 'deploy/x.yml', '.github/workflows/ci.yml', 'package.json'])
    expect(r.supplyChain).toEqual(['deploy/x.yml', '.github/workflows/ci.yml', 'package.json'])
    expect(r.forbidden).toEqual([])
  })

  it('refuses the same supply-chain files to a lane that owns nothing as to a lane that owns something else', () => {
    const files = ['.github/workflows/ci.yml', 'deploy/docker/docker-compose.yml', 'Dockerfile.build', 'knope.toml']
    expect(checkScopeRouting(files, emptyLane, never, excluded).supplyChain)
      .toEqual(checkScopeRouting(files, backend, never, excluded).supplyChain)
  })

  it('a lane that owns nothing still gets the #3213 carve-out and the never-write rule, unchanged', () => {
    const carved = [{ under: 'deploy/docker/tests/', extension: '.ts', reason: 'test sources' }]
    const r = checkScopeRouting(['deploy/docker/tests/a.e2e.ts', 'deploy/secrets/k.pem', 'deploy/docker/tests/run.sh'], emptyLane, never, excluded, undefined, carved)
    expect(r.supplyChain).toEqual(['deploy/docker/tests/run.sh'])
    expect(r.forbidden).toEqual(['deploy/secrets/k.pem'])
  })

  describe('supply chain: the one outside-the-lane class that still refuses', () => {
    it('refuses CI and deploy paths a PR\'s own lane does not own', () => {
      const r = checkScopeRouting(['.github/workflows/ci.yml', 'deploy/docker/docker-compose.yml', 'apps/worker/a.ts'], backend, never, excluded)
      expect(r.supplyChain).toEqual(['.github/workflows/ci.yml', 'deploy/docker/docker-compose.yml'])
      // They are ALSO outside the lane — the report names the owner either way.
      expect(r.outside).toEqual(['.github/workflows/ci.yml', 'deploy/docker/docker-compose.yml'])
    })

    it('does not refuse a non-supply-chain path another lane owns', () => {
      // scripts/ is infra-owned and NOT excluded — #1060 legitimately needs
      // scripts/bootstrap-admin.ts from the backend lane.
      const r = checkScopeRouting(['scripts/bootstrap-admin.ts'], backend, never, excluded)
      expect(r.supplyChain).toEqual([])
      expect(r.outside).toEqual(['scripts/bootstrap-admin.ts'])
    })

    it('refuses the dependency manifest and lockfile to a lane that does not own them', () => {
      expect(checkScopeRouting(['package.json', 'bun.lockb'], backend, never, excluded).supplyChain)
        .toEqual(['package.json', 'bun.lockb'])
    })

    it('never refuses the owning lane its own supply-chain paths', () => {
      const deps: LaneScope = { owned: ['package.json', 'bun.lockb'], notOwned: [] }
      expect(checkScopeRouting(['package.json'], deps, never, excluded)).toEqual({ forbidden: [], supplyChain: [], outside: [] })
      expect(checkScopeRouting(['.github/workflows/ci.yml', 'deploy/x.yml'], infra, never, excluded).supplyChain).toEqual([])
    })

    it('defaults to no supply-chain list when it is omitted', () => {
      expect(checkScopeRouting(['.github/workflows/ci.yml'], backend, never).supplyChain).toEqual([])
    })
  })
})

/**
 * The two operator-facing setup documents (#1467), and the rail that keeps the
 * grant from being wider than it reads.
 *
 * `README.md` and `docs/QUICKSTART.md` were owned by no lane at all (#1115).
 * Because a `scope:<lane>` grant can only widen onto paths some real lane
 * owns, an unowned path is unreachable by label too — so no PR could write
 * either file without `fleet/verify` reporting `scope=fail`, which deadlocked
 * any fix to an operator entry point that changes its own documented output
 * (#1040 / #1472).
 *
 * The first attempt declared a bare `README.md`, which is a basename pattern
 * and silently matched all 20 tracked README files — handing infra self-merge
 * authority over other lanes' documentation, including the one the shared lane
 * owns exclusively. The review rejected it on that breadth, correctly, and the
 * fix was to give `matchesPath` a root-anchored form (#1473) rather than to
 * settle for a weaker grant.
 */
describe('operator-facing docs are infra-owned, and ONLY at the repo root (#1467)', () => {
  let infra: LaneScope
  let backend: LaneScope
  let shared: LaneScope
  let files: string[]

  const DOCS_DIFF = ['README.md', 'docs/QUICKSTART.md']

  beforeAll(async () => {
    const scopes = await loadLaneScopes(process.cwd())
    const i = scopes['infra']
    const b = scopes['backend']
    const s = scopes['shared']
    if (!i || !b || !s) throw new Error('expected infra, backend and shared lane fragments to exist')
    infra = i
    backend = b
    shared = s
    files = trackedFiles()
  })

  it('both are real tracked files, not a scope rule guarding nothing', () => {
    for (const f of DOCS_DIFF) expect(files, `${f} is not tracked`).toContain(f)
  })

  it('infra may write both — the deadlock this grant exists to break', () => {
    expect(checkScope(DOCS_DIFF, infra, []).strayed).toEqual([])
  })

  it('and the whole #1040 diff with them, since scripts/ and deploy/ are already infra', () => {
    expect(checkScope(
      [...DOCS_DIFF, 'scripts/bootstrap-admin.ts', 'deploy/ansible/playbooks/preflight.yml'],
      infra, [],
    ).strayed).toEqual([])
  })

  it('no other lane gained them — the grant did not leak sideways', () => {
    expect(checkScope(DOCS_DIFF, backend, []).strayed).toEqual(DOCS_DIFF)
    expect(checkScope(DOCS_DIFF, shared, []).strayed).toEqual(DOCS_DIFF)
  })

  /**
   * THE OVER-GRANT RAIL. This is the assertion whose absence got the first
   * attempt rejected: it fails against a bare `README.md` declaration and
   * passes only with the anchored `/README.md`. Asserted against every tracked
   * README other than the root one, so a future lane cannot quietly re-widen
   * the grant by dropping the slash.
   */
  it('the README grant adds NOTHING below the repo root', () => {
    const nested = files.filter((f) => f.endsWith('/README.md'))
    expect(nested.length, 'expected several nested READMEs in the tree').toBeGreaterThan(5)

    // Stated as "changes nothing", not "owns none of them", because a few
    // nested READMEs sit under deploy/ and scripts/ and were infra's long
    // before this grant. Comparing against the same scope with the README
    // entry removed isolates exactly what the entry contributes — and that is
    // the assertion a bare `README.md` cannot satisfy.
    const withoutRootReadme: LaneScope = {
      owned: infra.owned.filter((p) => p !== '/README.md'),
      notOwned: infra.notOwned,
    }
    expect(infra.owned, 'expected the anchored form in the fragment').toContain('/README.md')
    expect(checkScope(nested, infra, []).strayed)
      .toEqual(checkScope(nested, withoutRootReadme, []).strayed)
  })

  it('specifically: the READMEs of other lanes stay out of infra', () => {
    const otherLanes = [
      'apps/ios/README.md',
      'apps/android/README.md',
      'apps/desktop/README.md',
      'apps/worker/README.md',
      'packages/crypto/README.md',
      'packages/test-specs/README.md',
    ]
    for (const f of otherLanes) expect(files, `${f} is not tracked`).toContain(f)
    expect(checkScope(otherLanes, infra, []).strayed).toEqual(otherLanes)
  })

  /**
   * `orchestrator/README.md` used to be listed above. It is infra's now, but
   * NOT through the README grant — through the `orchestrator/` grant of #1836,
   * which hands the lane the tree whose dispatcher it has to be able to fix,
   * README included, so a change to the fleet that changes its own documented
   * behaviour can land in one commit. Asserted as "strays once the
   * orchestrator entry is removed" rather than dropped silently, because the
   * rail this suite exists for is that the ROOT README grant adds nothing
   * below the root, and that property is unchanged.
   */
  it('orchestrator/README.md is infra\'s via the orchestrator grant, not the README grant', () => {
    expect(files).toContain('orchestrator/README.md')
    expect(checkScope(['orchestrator/README.md'], infra, []).strayed).toEqual([])
    const withoutOrchestrator: LaneScope = {
      owned: infra.owned.filter((p) => p !== 'orchestrator/'),
      notOwned: infra.notOwned,
    }
    expect(checkScope(['orchestrator/README.md'], withoutOrchestrator, []).strayed)
      .toEqual(['orchestrator/README.md'])
  })

  it('and the lanes that owned those READMEs still do', () => {
    // packages/test-specs/README.md is shared-supervisor-exclusive and is
    // named in this suite's test-specs carve-out tests above; it must not have
    // changed hands.
    expect(checkScope(['packages/test-specs/README.md'], shared, []).strayed).toEqual([])
  })

  // #2935 widened this from the two named documents to the docs tree: lane
  // strictness that only produced PR churn (a fix and its runbook could not
  // land as one commit) was deliberately relaxed. What must NOT have moved is
  // the exclusive ownership the shared lane already held (#1811), so the
  // protocol and security documents stay carved out of infra.
  it('reaches the docs tree, but not the protocol or security documents shared owns exclusively', () => {
    const open = ['docs/epics/README.md', 'docs/runbooks/rollback.md', 'docs/superpowers/specs/x.md']
    expect(checkScope(open, infra, []).strayed).toEqual([])
    const shared = ['docs/protocol/PROTOCOL.md', 'docs/security/threat-model.md', 'docs/architecture/E2EE_ARCHITECTURE.md']
    expect(checkScope(shared, infra, []).strayed).toEqual(shared)
  })

  /**
   * `.claude/agents/fragments/` stays unowned by every lane, deliberately (and
   * grant-excluded, so the gate reports it as such — #2935): a
   * lane that could edit the scope judging it could widen its own authority.
   * That is why this grant had to be made on a non-fleet branch and reviewed
   * by a human, and the property is worth a rail of its own.
   */
  it('no lane owns the fragments that declare lane scope', () => {
    const self = ['.claude/agents/fragments/infra-supervisor.md.source']
    for (const [name, scope] of [['infra', infra], ['backend', backend], ['shared', shared]] as const) {
      expect(checkScope(self, scope, []).strayed, `${name} must not own the scope fragments`).toEqual(self)
    }
  })
})

/**
 * #1610 — the `*.pem` carve-out, exercised through the real gate rather than
 * through `matchesSecretPath` alone (`fragments.test.ts` covers the predicate
 * itself). These run `checkScope`/`checkScopeRouting` against the REAL
 * `NEVER_WRITE_PATHS`, so a narrowing of the constant, a mis-threaded
 * `contentOf`, or a carve-out that escaped `*.pem` all fail here.
 *
 * Verification is by BREAKING it (`feedback_audit_gates_by_breaking`): the
 * permitted case is one test, and everything else injects the defect the gate
 * claims to catch.
 */
describe('public certificates at *.pem paths (#1610)', () => {
  const UNRESTRICTED: LaneScope = { owned: [], notOwned: [] }
  const NEVER_ALL = [...NEVER_WRITE_PATHS]

  // The two fixtures #1608 could not land. Real paths, real bytes.
  const X1_PATH = 'apps/android/app/src/test/resources/certs/isrg-root-x1.pem'
  const X2_PATH = 'apps/android/app/src/test/resources/certs/isrg-root-x2.pem'

  const lookup = (contents: Record<string, string>) => (f: string) => contents[f]

  it('the bug: both #1608 fixtures are forbidden with no content lookup, and permitted with one', () => {
    const files = [X1_PATH, X2_PATH]
    // Before: the gate sees only paths, so a public root CA is a secret.
    expect(checkScope(files, UNRESTRICTED, NEVER_ALL).forbidden).toEqual(files)
    // After: the same gate, handed the same files' real bytes.
    const r = checkScope(files, UNRESTRICTED, NEVER_ALL, lookup({
      [X1_PATH]: ISRG_ROOT_X1,
      [X2_PATH]: ISRG_ROOT_X2,
    }))
    expect(r.forbidden).toEqual([])
    expect(r.strayed).toEqual([])
  })

  it('a private key at the SAME path is still forbidden', () => {
    // The name is identical; only the content differs. This is what makes
    // the carve-out a content rule and not a path rule.
    const r = checkScope([X1_PATH], UNRESTRICTED, NEVER_ALL, lookup({ [X1_PATH]: throwawayPrivateKeyPem() }))
    expect(r.forbidden).toEqual([X1_PATH])
  })

  it('a certificate with a private key appended at that path is still forbidden', () => {
    const mixed = `${ISRG_ROOT_X1}\n${throwawayPrivateKeyPem()}`
    expect(checkScope([X1_PATH], UNRESTRICTED, NEVER_ALL, lookup({ [X1_PATH]: mixed })).forbidden)
      .toEqual([X1_PATH])
  })

  it.each([
    ['truncated', ISRG_ROOT_X1.replace('-----END CERTIFICATE-----\n', '')],
    ['empty', ''],
    ['not PEM', 'hello\n'],
    ['mismatched labels', ISRG_ROOT_X1.replace('-----END CERTIFICATE-----', '-----END PUBLIC KEY-----')],
  ])('a %s .pem is still forbidden', (_name, content) => {
    expect(checkScope([X1_PATH], UNRESTRICTED, NEVER_ALL, lookup({ [X1_PATH]: content })).forbidden)
      .toEqual([X1_PATH])
  })

  it('a .pem absent from the lookup is still forbidden — "could not read" is never "is safe"', () => {
    // What `verifyMechanical` produces for a file deleted in the diff, or one
    // whose object could not be read.
    expect(checkScope([X1_PATH], UNRESTRICTED, NEVER_ALL, lookup({})).forbidden).toEqual([X1_PATH])
  })

  it('the exemption does not leak to another secret pattern whose content looks like a certificate', () => {
    const impostors = ['deploy/docker/.env', 'deploy/tls/server.key', 'apps/android/release.jks', '.npmrc']
    const contents = Object.fromEntries(impostors.map((f) => [f, ISRG_ROOT_X1]))
    expect(checkScope(impostors, UNRESTRICTED, NEVER_ALL, lookup(contents)).forbidden).toEqual(impostors)
  })

  it('a certificate is still OWNED by the lane that owns its directory, so it is writable rather than strayed', () => {
    // The template ruling, restated for certificates: ownership is a path
    // question, and the carve-out must not make a permitted file strayed.
    const android: LaneScope = { owned: ['apps/android/'], notOwned: [] }
    const r = checkScope([X1_PATH], android, NEVER_ALL, lookup({ [X1_PATH]: ISRG_ROOT_X1 }))
    expect(r).toEqual({ forbidden: [], strayed: [] })
    // …and a lane that does NOT own it gets `strayed`, not `forbidden`.
    const ios: LaneScope = { owned: ['apps/ios/'], notOwned: [] }
    expect(checkScope([X1_PATH], ios, NEVER_ALL, lookup({ [X1_PATH]: ISRG_ROOT_X1 })).strayed).toEqual([X1_PATH])
  })

  it('checkScopeRouting threads the lookup too — routing neither needs nor bypasses it', () => {
    const backendLane: LaneScope = { owned: ['apps/worker/'], notOwned: [] }
    const androidLane: LaneScope = { owned: ['apps/android/'], notOwned: [] }
    // Forbidden with no lookup, on the lane that owns the path.
    expect(checkScopeRouting([X1_PATH], androidLane, NEVER_ALL).forbidden).toEqual([X1_PATH])
    // Permitted with one.
    expect(checkScopeRouting([X1_PATH], androidLane, NEVER_ALL, [], lookup({ [X1_PATH]: ISRG_ROOT_X1 })))
      .toEqual({ forbidden: [], supplyChain: [], outside: [] })
    // A private key is forbidden even when the PR's lane does NOT own the
    // directory — never-write beats everything, routing included.
    expect(checkScopeRouting(
      [X1_PATH], backendLane, NEVER_ALL, [],
      lookup({ [X1_PATH]: throwawayPrivateKeyPem() }),
    ).forbidden).toEqual([X1_PATH])
  })

  it('every .pem tracked in this repo today is a public certificate, and all of them become writable', () => {
    // The three vendored bundler root CAs the issue names. Read from the real
    // tree, so this breaks the moment a tracked `.pem` stops being public —
    // which is exactly when the carve-out would need re-examining.
    const pems = trackedFiles().filter((f) => f.endsWith('.pem'))
    expect(pems.length, 'no tracked .pem files — this assertion would pass vacuously').toBeGreaterThan(0)
    const contents = Object.fromEntries(pems.map((f) => [f, readFileSync(f, 'utf8')]))
    expect(checkScope(pems, UNRESTRICTED, NEVER_ALL, lookup(contents)).forbidden).toEqual([])
    // And without the lookup every one of them is still refused — the state
    // this issue reports.
    expect(checkScope(pems, UNRESTRICTED, NEVER_ALL).forbidden).toEqual(pems)
  })
})

/**
 * #1836: the fleet could not modify itself. No lane's fragment declared
 * `orchestrator/`, so a worker handed an issue whose fix lived there did the
 * correct thing — reported BLOCKED for being out of scope — and the ledger
 * records #1826 and #1813 each doing it three times, exhausting their dispatch
 * attempts and being parked "for a human" permanently. Two more (#1512, #1322)
 * were parked the same way.
 *
 * The grant is to AUTHORING only. Merging stays human-gated exactly as before:
 * CODEOWNERS owns the orchestrator tree and `main` requires a code-owner
 * review, so these assertions deliberately say nothing about merge rights —
 * conflating the two is what kept the grant from being made for this long.
 *
 * The last assertion is the one that must never flip: the fragments directory
 * declaring lane scope stays unowned, because a lane able to edit its own
 * scope declaration could widen its authority inside a branch, before any
 * reviewer sees the diff.
 */
describe('orchestrator/ ownership (#1836): infra may author the fleet that dispatches it', () => {
  let scopes: Record<string, LaneScope>
  let infra: LaneScope

  beforeAll(async () => {
    scopes = await loadLaneScopes(process.cwd())
    const inf = scopes['infra']
    if (!inf) throw new Error('expected an infra lane fragment to exist')
    infra = inf
  })

  it.each([
    'orchestrator/src/board.ts',
    'orchestrator/src/tick.ts',
    'orchestrator/src/engines.ts',
    'orchestrator/src/config.ts',
    'orchestrator/reviewer-readonly.agent.md',
    'tests/orchestrator/board.test.ts',
    'tests/orchestrator/scope.test.ts',
  ])('infra may write %s', (file) => {
    expect(checkScope([file], infra, []).strayed).toEqual([])
  })

  it('the exact #1832 board diff is in scope for infra', () => {
    expect(
      checkScope(['orchestrator/src/board.ts', 'tests/orchestrator/board.test.ts'], infra, []).strayed,
    ).toEqual([])
  })

  it('every tracked file under orchestrator/ is owned by at least one lane', () => {
    const orchFiles = trackedFiles().filter((f) => f.startsWith('orchestrator/'))
    expect(orchFiles).toContain('orchestrator/src/tick.ts')
    const unowned = orchFiles.filter(
      (f) => !Object.values(scopes).some((s) => s.owned.length > 0 && checkScope([f], s, []).strayed.length === 0),
    )
    expect(unowned, `orchestrator/ files no lane may write:\n${unowned.join('\n')}`).toEqual([])
  })

  // Widens the narrower rail above (one fragment, three lanes) to every
  // tracked fragment against every lane that declares any scope at all.
  it('no lane may write the fragments that declare lane scope', () => {
    const fragments = trackedFiles().filter((f) => f.startsWith('.claude/agents/fragments/'))
    expect(fragments.length).toBeGreaterThan(0)
    const writable = fragments.filter(
      (f) => Object.values(scopes).some((s) => s.owned.length > 0 && checkScope([f], s, []).strayed.length === 0),
    )
    expect(writable, `lane-scope declarations a lane could rewrite:\n${writable.join('\n')}`).toEqual([])
  })
})
