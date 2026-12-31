import { describe, it, expect, afterEach, afterAll } from 'vitest'
import {
  LANES, NEVER_WRITE_PATHS, SECRET_PATH_PATTERNS, TRUST_ANCHOR_APPROVERS, TRUST_ANCHOR_FILES, loadLanes, readLaneModes,
  assertLiveLanesHaveScope,
} from '../../orchestrator/src/config.js'
import { matchesSecretPath, TEMPLATED_SECRET_PATTERNS } from '../../orchestrator/src/fragments.js'
import { throwawayPrivateKeyPem } from './pem-fixtures.js'
import { classifyImpact, HIGH_IMPACT_PATHS } from '../../orchestrator/src/impact.js'
import { classesFromFiles, pathWords } from '../../orchestrator/src/review-classes.js'
import { checkScope } from '../../orchestrator/src/scope.js'
import { haltedOnGitHubFrom } from '../../orchestrator/src/killswitch.js'
import {
  catchAllViolations, codeownersMatcher, codeownersMatcherOf, codeownersRules, isCatchAllPattern, namedCodeownersMatcher,
  namedCodeownersMatcherOf, trackedFiles, trackedFilesUnder,
} from './codeowners.js'
import { codeOwnersOf, parseCodeOwners } from '../../orchestrator/src/board.js'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import ts from 'typescript'
import {
  approvalSources, approveEventViolations, bypassViolations, checkRunsViolations, orchestratorSources, REVIEW_SUBMIT_FILE,
  statusesViolations, submissionSiteViolations, trackedCodeSources,
  MISSING_CHECKS_FILE,
} from './forgery-rails.js'
import { commitSha as commitShaOf } from '../../orchestrator/src/gh.js'
import { asksForSelfHostedMac, firstStepIsForkGuard, isSchedulableOnMacs, jobMergeGatingEvents, loadWorkflows as loadRunnerWorkflows, MAC_RUNNER_LABELS, needsClosure, resolveAll, resolveJob, type RawJob } from './workflow-runners.js'
import { DEFAULT_MAX_TURNS, HIGH_IMPACT_MAX_TURNS, DEFAULT_TIMEOUT_MS, HIGH_IMPACT_TIMEOUT_MS } from '../../orchestrator/src/review.js'
import { workspaceAliases } from '../../orchestrator/src/verify.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'
import './client-smoke-tier.js'

afterAll(cleanupTmpDirs)

describe('rail: a live lane must have a write scope', () => {
  // Asserted against a synthetic lane, not the live config: every configured
  // lane defaults to `off`, so looping over them would execute no assertion at
  // all — a test that passes by never running its check.
  it('throws rather than running a live lane with an empty scope', () => {
    expect(() => assertLiveLanesHaveScope([{
      id: 'ios', mode: 'live', cap: 1, engine: 'claude',
      requireLabel: 'agent-dispatchable', vetoLabels: [],
      scope: { owned: [], notOwned: [] },
    }])).toThrow()
  })

  it('parses a non-empty scope for every configured lane', async () => {
    // Point lane modes at a fixture that cannot exist, rather than the real
    // ~/.llamenos-fleet/lanes.json: this test asserts fragment PARSING, not
    // anything about live/shadow state, and reading the operator's actual
    // runtime state would make the test's outcome depend on whatever that
    // machine happens to have turned on (e.g. assertLiveLanesHaveScope
    // throwing for a real live lane, for reasons unrelated to what this test
    // checks).
    const lanes = await loadLanes(process.cwd(), '/nonexistent/fixture-lanes.json')
    for (const l of lanes) {
      expect(l.scope.owned.length, `lane ${l.id} parsed no owned paths from its fragment`).toBeGreaterThan(0)
    }
  })
})

describe('rail: the fleet cannot merge its own changes', () => {
  it('classifies orchestrator source as high impact', () => {
    expect(classifyImpact(['orchestrator/src/tick.ts'], 1).impact).toBe('high')
  })
  it('classifies its own tests as high impact', () => {
    expect(classifyImpact(['tests/orchestrator/guards.test.ts'], 1).impact).toBe('high')
  })

  // `classifyImpact` only DESCRIBES a diff now — it gated nothing that
  // anything outside this process ever saw. The gate is GitHub's own
  // "require review from Code Owners" rule over CODEOWNERS, so the property
  // that has to hold is about REAL FILES, not about two lists of strings
  // agreeing with each other.
  //
  // The previous version of this test compared patterns with `startsWith`,
  // and passed on a CODEOWNERS in which sixteen of the auth/session/identity
  // rules matched nothing whatsoever: CODEOWNERS is gitignore syntax, where
  // `apps/worker/lib/auth` means a file NAMED `auth`, not `auth.ts`. The
  // string check could not see that, because a string check can only tell you
  // two lists agree — never that either one means anything. These two assert
  // against `git ls-files` with the same matcher GitHub uses.
  it('every HIGH_IMPACT_PATH matches at least one tracked file — a gate over nothing is not a gate', () => {
    const files = trackedFiles()
    for (const p of HIGH_IMPACT_PATHS) {
      expect(trackedFilesUnder(p, files).length, `HIGH_IMPACT_PATHS entry "${p}" matches no tracked file`)
        .toBeGreaterThan(0)
    }
  })

  it('CODEOWNERS owns every tracked file under every HIGH_IMPACT_PATH, by gitignore semantics', () => {
    const files = trackedFiles()
    const owner = namedCodeownersMatcher()
    const unowned: string[] = []
    for (const p of HIGH_IMPACT_PATHS) {
      for (const f of trackedFilesUnder(p, files)) {
        if (!owner.owns(f)) unowned.push(`${f} (under ${p})`)
      }
    }
    expect(unowned, `high-impact files with no CODEOWNERS owner:\n${unowned.join('\n')}`).toEqual([])
  })

  // fleet/verify's judge is vitest's MAIN process, and that process executes
  // the config. A root vitest config added later must be owned and described
  // as high-impact from its first commit — not once someone remembers.
  it('every root vitest config is code-owned and high impact', () => {
    const configs = trackedFiles().filter((f) => /^vitest\.[^/]+\.config\.ts$/.test(f))
    expect(configs).toContain('vitest.orchestrator.config.ts')
    expect(configs).toContain('vitest.unit.config.ts')
    const owner = namedCodeownersMatcher()
    for (const f of configs) {
      expect(owner.owns(f), `${f} has no CODEOWNERS owner`).toBe(true)
      expect(HIGH_IMPACT_PATHS, `${f} is missing from HIGH_IMPACT_PATHS`).toContain(f)
    }
  })

  // fleet-verify.yml and release-notes-scope.yml run from the BASE, but each
  // sparse-checks-out a named path from the head side of the diff and runs it
  // before that: the retry helper (#2483) and the pinned Bun installer (#4111).
  // An edit to one of those is an edit to the gate, so it must earn the review
  // the same edit inside the workflow file would. Derived from the workflows, so
  // a third fetched path fails here until it is protected as well.
  it('everything a base-side gate fetches from the head and runs is code-owned by name and high impact', () => {
    const HEAD_REFS = ['${{ github.sha }}', '${{ github.event.merge_group.head_sha }}']
    const fetched = new Map<string, string[]>()
    for (const file of ['fleet-verify.yml', 'release-notes-scope.yml']) {
      const jobs = loadRunnerWorkflows(join(process.cwd(), '.github', 'workflows')).get(file)?.jobs ?? {}
      const paths = Object.values(jobs)
        .flatMap((job) => (job.steps ?? []) as { uses?: string; with?: Record<string, unknown> }[])
        .filter((s) => s.uses?.startsWith('actions/checkout@') && HEAD_REFS.includes(String(s.with?.['ref'])))
        .flatMap((s) => {
          const sparse = String(s.with?.['sparse-checkout'] ?? '').split('\n').map((p) => p.trim()).filter(Boolean)
          expect(sparse, `${file} checks out the whole head: a gate may fetch named paths only`).not.toEqual([])
          return sparse
        })
      fetched.set(file, paths)
    }
    expect(fetched.get('fleet-verify.yml')?.sort()).toEqual(['.github/actions/setup-bun', '.github/scripts/gh-read.sh'])
    expect(fetched.get('release-notes-scope.yml')).toEqual(['.github/actions/setup-bun'])

    const files = trackedFiles()
    const owner = namedCodeownersMatcher()
    for (const path of new Set([...fetched.values()].flat())) {
      const under = files.filter((f) => f === path || f.startsWith(`${path}/`))
      expect(under, `${path} holds no tracked file`).not.toEqual([])
      for (const f of under) {
        expect(owner.owns(f), `${f} has no CODEOWNERS entry of its own`).toBe(true)
        expect(classifyImpact([f], 1).impact, `${f} is not under a HIGH_IMPACT_PATHS entry`).toBe('high')
      }
    }
  })

  // #1525. `prepareTestRoot` re-points every workspace package at the test
  // root by DERIVING the list from the trusted install, so a sixth package
  // needs no edit anywhere. This is the rail that keeps it derived: the
  // expected set is re-derived here, independently, from the root
  // `package.json` workspaces, and every one of them must come back with an
  // alias. A future edit that replaces the scan with a hardcoded list passes
  // only until the next package is added — at which point this fails.
  //
  // `trustedCheckout` is NOT the cwd: under fleet/verify this suite runs
  // inside a `git archive` export whose `node_modules` is a symlink to the
  // BASE checkout's install. Following it to its realpath names the checkout
  // that actually holds the workspace links, in both environments.
  it('every workspace package in the install is re-pointed at the test root — none enumerated', async () => {
    const trustedCheckout = dirname(realpathSync(join(process.cwd(), 'node_modules')))
    const manifest = JSON.parse(readFileSync(join(trustedCheckout, 'package.json'), 'utf8')) as {
      workspaces?: string[]
    }
    const patterns = manifest.workspaces ?? []
    expect(patterns.length, 'root package.json declares no workspaces').toBeGreaterThan(0)

    const dirs: string[] = []
    for (const pattern of patterns) {
      if (pattern.endsWith('/*')) {
        const parent = pattern.slice(0, -2)
        for (const name of readdirSync(join(trustedCheckout, parent))) dirs.push(posix.join(parent, name))
      } else {
        dirs.push(pattern)
      }
    }
    const expected = dirs
      .map((rel) => {
        const pkg = join(trustedCheckout, rel, 'package.json')
        if (!existsSync(pkg)) return undefined
        const name = (JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string }).name
        return name === undefined ? undefined : { find: name, replacement: join('/export', rel) }
      })
      .filter((e): e is { find: string; replacement: string } => e !== undefined)
    expect(expected.length, 'no workspace package has a name').toBeGreaterThan(0)

    const aliases = await workspaceAliases(trustedCheckout, '/export')
    const missing = expected.filter((e) => !aliases.some((a) => a.find === e.find && a.replacement === e.replacement))
    expect(missing, `workspace packages with no alias into the test root: ${JSON.stringify(missing)}`).toEqual([])
  })

  // The generated entries land in `resolve.alias`. Vitest's own `test.alias`
  // merges into the same list with a precedence this gate does not control,
  // so a root config that starts declaring one must be a deliberate decision
  // made while reading this comment — not a silent re-opening of #1525.
  it('no root vitest config declares test.alias, which would merge ahead of the generated entries', () => {
    const configs = trackedFiles().filter((f) => /^vitest\.[^/]+\.config\.ts$/.test(f))
    expect(configs.length).toBeGreaterThan(0)
    for (const f of configs) {
      const src = readFileSync(join(process.cwd(), f), 'utf8')
      // The `test: { … }` block, brace-matched rather than regex-spanned: a
      // lazy `[\s\S]*?` runs straight past the block's closing brace and
      // finds the `alias:` in the sibling `resolve: { … }`, which every one
      // of these configs has. Read, never imported — this gate does not
      // execute the configs it judges.
      const open = src.indexOf('{', src.search(/\btest\s*:/))
      if (open < 0) continue
      let depth = 0
      let close = open
      for (; close < src.length; close++) {
        const ch = src[close]
        if (ch === '{') depth++
        else if (ch === '}' && --depth === 0) break
      }
      const block = src.slice(open, close)
      expect(/\balias\s*:/.test(block), `${f} declares test.alias — see #1525 before allowing it`).toBe(false)
    }
  })

  // #1087: `scripts/` is the infra lane's to write, so every script that
  // ENFORCES a check must still reach a human — a lane that can weaken the
  // gate judging it can widen its own authority. CODEOWNERS owns the
  // `check-*` and `test-*.sh` families as globs so a new one is owned from its
  // first commit; this pins that each such file is also described as high
  // impact, and that the named gates stay owned by name.
  it('every scripts/ gate — check-*, test-*.sh and the named gates — is code-owned and high impact', () => {
    const files = trackedFiles()
    const family = files.filter((f) => /^scripts\/(check-[^/]+|test-[^/]+\.sh)$/.test(f))
    expect(family).toContain('scripts/check-ipc-allowlist.sh')
    expect(family).toContain('scripts/test-orchestrator.sh')
    const named = [
      'scripts/typecheck-tests-gate.ts',
      'scripts/run-migrations.ts',
      'scripts/eslint-rules/no-inline-api-shape.js',
      'scripts/db-generate.ts',
      'scripts/image-smoke.sh',
      'scripts/verify-runtime.ts',
      'scripts/lib/test-reporter.sh',
    ]
    const owner = namedCodeownersMatcher()
    for (const f of [...family, ...named]) {
      expect(files, `${f} is not a tracked file`).toContain(f)
      expect(owner.owns(f), `${f} has no CODEOWNERS owner`).toBe(true)
      expect(classifyImpact([f], 1).impact, `${f} is not high impact`).toBe('high')
    }
    for (const f of family) {
      expect(HIGH_IMPACT_PATHS, `${f} is missing from HIGH_IMPACT_PATHS`).toContain(f)
    }
  })

  // #2825. A path no rule owns gets no auto-requested reviewer, and GitHub
  // refuses to request a PR's own author (`llamenos-auto` on every worker PR),
  // so nothing asks a code owner to approve it: #2805 (`deploy/docker/`) and
  // #2824 (root `CLAUDE.md`, zero pending reviewers) sat BLOCKED that way. Every tracked file must resolve
  // to an owner by GitHub's own last-match rule — which also catches a later
  // rule that names nobody, the CODEOWNERS spelling of "un-own this".
  it('every tracked file has a CODEOWNERS owner — an unowned path never gets a code-owner review requested', () => {
    const owner = codeownersMatcher()
    const unowned = trackedFiles().filter((f) => !owner.owns(f))
    expect(
      unowned,
      `${unowned.length} tracked file(s) resolve to no CODEOWNERS owner, so a PR touching only them gets no ` +
      `review request and its fleet/review can never go green (#2825):\n${unowned.slice(0, 40).join('\n')}`,
    ).toEqual([])
  })

  // GitHub resolves CODEOWNERS by the LAST matching rule. A catch-all
  // anywhere but first overrides every named entry above it — the secret
  // globs, the trust anchors, the gates — and with one owner today that
  // would change nothing visible, which is exactly how it would survive
  // until the day a second owner appears. First, exactly once, with an owner.
  it('the catch-all is the FIRST rule, appears once, and names an owner — so every named entry still wins', () => {
    expect(catchAllViolations(codeownersRules())).toEqual([])
  })

  // The all-path spellings the matcher (the `ignore` package, gitignore
  // semantics — the one board.ts resolves ownership with) treats as matching
  // EVERY path. Enumerated here so a change of matcher semantics shows up as
  // a diff; the detector itself does not read this list, it asks the matcher.
  const ALL_PATH_SPELLINGS = [
    '*', '**', '/**', '**/*', '/**/*', '/*', '**/**', '/**/**', '**/**/*', '***', '/***', '?*', '[!/]*',
  ]
  // Look like catch-alls and are not: each misses root-level files (a trailing
  // `/` means directories only) or is narrower than every path. Recognising
  // one as a catch-all would reject a legitimate named entry.
  const NOT_ALL_PATH_SPELLINGS = [
    '*/', '**/', '/**/', '*/**', '/*/**', '*/*', '**/*/', '**/*.*', '*.*', '**/.*', '**/*.pem', 'apps/', '/CODEOWNERS',
  ]

  it.each(ALL_PATH_SPELLINGS)('%s is recognised as a catch-all', (spelling) => {
    expect(isCatchAllPattern(spelling)).toBe(true)
  })

  it.each(NOT_ALL_PATH_SPELLINGS)('%s is not mistaken for a catch-all', (spelling) => {
    expect(isCatchAllPattern(spelling)).toBe(false)
  })

  // The reviewer's scenario (#2826): the catch-all re-added at the BOTTOM,
  // where last-match-wins lets it override every named entry. Run against the
  // real file's rules for every spelling and every position but the first —
  // the guard must fail, and the override must be real (the secret-shaped
  // glob's owner really does change), so this proves the failure is a
  // control failing rather than a hypothetical.
  describe.each(ALL_PATH_SPELLINGS)('a `%s` rule anywhere but first', (spelling) => {
    const real = codeownersRules()
    const [intruder] = parseCodeOwners(`${spelling} @intruder`)
    if (intruder === undefined) throw new Error(`${spelling} did not parse as a rule`)
    const positions = [1, Math.floor(real.length / 2), real.length]

    it.each(positions)('at index %i fails the placement guard', (at) => {
      const rules = [...real.slice(0, at), intruder, ...real.slice(at)]
      expect(catchAllViolations(rules).length, 'a displaced catch-all passed the guard').toBeGreaterThan(0)
    })

    it('overrides every named entry under last-match-wins — the hazard is real', () => {
      const rules = [...real, intruder]
      const secret = 'apps/worker/.env'
      expect(codeownersMatcherOf(real).owns(secret)).toBe(true)
      expect(codeOwnersOf(rules, secret)).toEqual(['intruder'])
      expect(codeOwnersOf(real, secret)).not.toContain('intruder')
    })

    it('does not leave the named matcher vacuous: it still excludes the intruder and keeps named entries', () => {
      const named = namedCodeownersMatcherOf([...real, intruder])
      expect(named.owns('apps/worker/.env'), 'named entries were lost').toBe(true)
      expect(named.owns('README.md'), 'the intruder was treated as a named entry').toBe(false)
    })
  })

  // The named-entry rails above use `namedCodeownersMatcher`, which drops
  // the catch-all. If it ever stopped dropping it, every one of them would
  // pass with the named entry deleted. Proved on the real file: some tracked
  // file must be owned ONLY through the catch-all.
  it('the named-entry rails are not answered by the catch-all', () => {
    const all = codeownersMatcher()
    const named = namedCodeownersMatcher()
    const onlyViaCatchAll = trackedFiles().filter((f) => all.owns(f) && !named.owns(f))
    expect(onlyViaCatchAll, 'no tracked file is owned only via the catch-all — the named matcher is not excluding it')
      .toContain('README.md')
  })
})

/**
 * A grep, deliberately, and the ONE place in this suite where that is the
 * right instrument: it guards a property of the ARGV, of which there is no
 * behaviour to assert beyond "nobody wrote the flag".
 *
 * Two invariants, both true of this repo today:
 *   - the fleet never bypasses a PR's checks. No `--admin`, no `--force`, no
 *     `--bypass`, anywhere under `orchestrator/`. The operator's standing
 *     rule is per-command: nothing bypasses checks unless they say so, for
 *     that command.
 *   - the fleet submits a PR review from ONE site (#4171): the advisory loop's
 *     one review per pass, as the code-owner reviewer, in review-submit.ts.
 *     Merging still needs a code owner's approval on the last push. Any other
 *     approval, review-event or review-POST site fails the rail below.
 *
 * `--match-head-commit` is not mentioned here at all any more: `mergePr` and
 * its pin are gone, because the fleet no longer merges anything. What
 * replaced the pin is a property of the platform — a review attaches to ONE
 * commit, and `require_last_push_approval` makes a push need a fresh
 * approval. See the merge-call block below for what does remain.
 */
/**
 * F3 of the #4187 gate review. A passing advisory review approves a PR whose
 * files are in no review class, so a sensitive file in none is an approval no
 * one decided to allow. Three independent questions of every tracked file, none
 * of which reads the class table: is it high impact, does its NAME say it
 * belongs to a family, and does its CODE do the thing whatever it is called?
 * A file that fails one belongs in review-classes.ts, not in an exception here.
 */
describe('rail: a sensitive file always has a review class (#4171)', () => {
  const files = trackedFiles()
  const unclassed = files.filter((f) => classesFromFiles([f]).length === 0)
  const CODE = /\.(?:ts|tsx|js|mjs|cjs|swift|kt|kts|rs|py|sh|sql|xml|plist|entitlements|pro|ya?ml|toml)$/

  it('leaves ordinary files unclassed — the rail must not pass because everything is held', () => {
    expect(files.length).toBeGreaterThan(5000)
    expect(unclassed.length).toBeGreaterThan(1000)
    expect(unclassed.some((f) => f.startsWith('src/client/components/'))).toBe(true)
  })

  it('classes every file under a HIGH_IMPACT_PATH', () => {
    const high = HIGH_IMPACT_PATHS.flatMap((p) => trackedFilesUnder(p, files))
    expect(high.length).toBeGreaterThan(100)
    expect(high.filter((f) => classesFromFiles([f]).length === 0)).toEqual([])
  })

  it('classes every file whose name puts it in a family', () => {
    const FAMILY = new Set(['key', 'keys', 'keyring', 'keychain', 'keystore', 'rekeying', 'chain', 'sigchain', 'crypto', 'envelope', 'envelopes',
      'pinning', 'pinner', 'pins', 'certificate', 'cert', 'tls', 'trust', 'wipe', 'lock', 'unlock', 'biometric', 'auth', 'permission', 'permissions'])
    const inFamily = files.filter((f) => CODE.test(f) && pathWords(posix.basename(f)).some((w) => FAMILY.has(w)))
    expect(inFamily.length).toBeGreaterThan(200)
    expect(inFamily.filter((f) => classesFromFiles([f]).length === 0)).toEqual([])
  })

  it('classes every shipped file whose code handles keys, chains, pinning, transport trust or wipe, whatever its name', () => {
    const PLATFORM_API = /\b(?:SecItem\w+|SecTrust\w*|SecKey\w*|SecCertificate\w*|kSec\w+|LAContext|URLAuthenticationChallenge|import CryptoKit|NSPinnedDomains|NSAppTransportSecurity|KeyStore|KeyGenParameterSpec|CertificatePinner|X509\w+|TrustManager\w*|SSLContext|HostnameVerifier|BiometricPrompt|EncryptedSharedPreferences|loadLibrary)\b|javax\.crypto|pin-set|usesCleartextTraffic|crypto\.subtle|@noble\/|bun:ffi|rejectUnauthorized/
    const DECLARES = /\b(?:func|fun|fn|function|class|object|struct|interface|enum|protocol|actor)\s+\w*(?:wipe|sigchain|userChain|hubChain|pinn(?:er|ing)|keyring|keychain|keystore|(?:hub|group|thread|device|epoch|note)Keys?(?![a-z])|unwrap|unseal|biometric)\w*/i
    const shipped = files.filter((f) => CODE.test(f) && /^(?:apps|packages|src|sip-bridge|signal-notifier)\//.test(f) && !/test|spec/i.test(f))
    const handles = shipped.filter((f) => {
      const text = readFileSync(f, 'utf8')
      return PLATFORM_API.test(text) || DECLARES.test(text)
    })
    expect(handles.length).toBeGreaterThan(50)
    expect(handles.filter((f) => classesFromFiles([f]).length === 0)).toEqual([])
  })
})

describe('rail: the fleet never bypasses a PR\'s checks, and submits a review from one site only', () => {
  it('finds orchestrator sources to scan at all — the grep must not pass vacuously', () => {
    expect(orchestratorSources().length).toBeGreaterThan(10)
  })

  const GH_CALL = /gh\(\s*\[[^\]]*\]/g
  const ghCalls = (text: string): string[] => text.match(GH_CALL) ?? []

  /**
   * Whole-file, NOT scoped to a `gh([...])` literal. A scan that only reads
   * literal argv arrays is evaded by hoisting one:
   *
   *     const args = ['pr', 'merge', pr, '--admin']
   *     await gh(args)
   *
   * Neither flag has any legitimate reason to appear in any tracked code or
   * config file — not in argv, not in a variable, and under `orchestrator/src`
   * not in prose either — so the file text is the right granularity and there
   * is no false positive to trade away for it. `--request-changes` is refused with the other review
   * shortcuts below: the one review site sends its event through the API.
   */
  it('contains no bypass flag anywhere, however the argv is built', () => {
    const tracked = trackedCodeSources()
    expect(tracked.length).toBeGreaterThan(1000)
    // The orchestrator's tree is also walked, so a file git does not know yet counts.
    expect(bypassViolations([...orchestratorSources(), ...tracked])).toEqual([])
  })

  it.each([
    ['--admin in an argv array', 'orchestrator/src/x.ts', "const args = ['pr', 'merge', pr, '--admin']\n"],
    ['--bypass in a variable', 'orchestrator/src/x.ts', "const flag = '--bypass'\n"],
    ['--admin in a script', 'scripts/x.sh', 'gh pr merge "$PR" --admin\n'],
    ['--admin in a workflow', '.github/workflows/x.yml', '        run: gh pr merge "$PR" --squash --admin\n'],
    ['--admin in an orchestrator bin script', 'orchestrator/bin/x', 'gh pr merge "$PR" --admin\n'],
    ['--admin outside those trees', 'deploy/scripts/x.sh', 'gh pr merge "$PR" --admin\n'],
  ])('FAILS when %s is added', (_what, file, text) => {
    expect(bypassViolations([{ file: join(process.cwd(), file), text }]).length).toBeGreaterThan(0)
  })

  it.each(['scripts/x.sh', '.github/workflows/x.yml', 'orchestrator/bin/x', 'lefthook.yml', 'package.json', 'deploy/scripts/x.sh'])(
    'the scan reaches files like %s', (file) => {
      const dir = dirname(file)
      const extension = /\.[^.]+$/.exec(file)?.[0] ?? ''
      expect(trackedCodeSources().map((s) => relative(process.cwd(), s.file))
        .some((f) => (dir === '.' ? f === file : f.startsWith(`${dir}/`) && (extension === '' ? !/\.[^/]+$/.test(f) : f.endsWith(extension))))).toBe(true)
    })

  describe('one review-submission site (#4171)', () => {
    it('finds the sources to scan — the scan must not pass vacuously', () => {
      expect(approvalSources().length).toBeGreaterThan(100)
    })

    it('has no review site but review-submit.ts in orchestrator/, scripts/ or .github/', () => {
      expect(approveEventViolations(approvalSources())).toEqual([])
    })

    const real = (): { file: string; text: string }[] => approvalSources()
    const withExtra = (file: string, text: string) => [...real(), { file: join(process.cwd(), file), text }]
    const siteText = (): string => readFileSync(REVIEW_SUBMIT_FILE, 'utf8')
    const withSite = (text: string) => [
      ...real().filter((s) => s.file !== REVIEW_SUBMIT_FILE),
      { file: REVIEW_SUBMIT_FILE, text },
    ]

    // The #4171 ruling on F5 of the #4187 gate review: the loop submits through the
    // operator's approver command and never reads a stored gh login. A worker on the
    // same OS user could read anything the fleet can.
    const KEYRING_READ = /['"]auth['"]\s*,\s*['"]token['"]|\bgh\s+auth\s+token\b|\bkeytar\b|\bsecret-tool\b|find-generic-password/
    const keyringReads = (sources: readonly { file: string; text: string }[]): string[] => sources
      .filter((s) => relative(process.cwd(), s.file).startsWith('orchestrator/'))
      .flatMap((s) => s.text.split('\n').flatMap((l, i) => !/^\s*(?:#|\/\/|\*|\/\*)/.test(l) && KEYRING_READ.test(l) ? [`${relative(process.cwd(), s.file)}:${i + 1}`] : []))

    it('reads no stored gh login or keyring token anywhere in orchestrator/', () => {
      expect(keyringReads(real())).toEqual([])
    })

    it.each([
      ['an argv keyring read', 'orchestrator/src/x.ts', "await execFileAsync('gh', ['auth', 'token', '--user', login])\n"],
      ['a shell keyring read', 'orchestrator/bin/x', 'TOKEN=$(gh auth token --user "$OWNER")\n'],
      ['a libsecret read', 'orchestrator/bin/x', 'secret-tool lookup service gh\n'],
    ])('FAILS when %s is added', (_what, file, text) => {
      expect(keyringReads(withExtra(file, text)).length).toBeGreaterThan(0)
    })

    it('ADMITS the one site: a single APPROVE in reviewEventFor, a single endpoint, an event decided by reviewEventFor', () => {
      expect(real().some((s) => s.file === REVIEW_SUBMIT_FILE), 'the site is among the scanned sources').toBe(true)
      expect(submissionSiteViolations(REVIEW_SUBMIT_FILE, siteText())).toEqual([])
      expect(siteText().match(/'APPROVE'/g)).toHaveLength(1)
      expect(siteText().match(/\/reviews\b/g)?.length).toBeGreaterThanOrEqual(1)
    })

    it.each([
      ['the CLI flag', 'scripts/x.sh', 'gh pr review "$PR" --approve\n'],
      ['the request-changes flag', 'scripts/x.sh', 'gh pr review "$PR" --request-changes\n'],
      ['the short CLI flag', 'scripts/x.sh', 'gh pr review "$PR" -a --body ok\n'],
      ['gh pr review with a comment', 'scripts/x.sh', 'gh pr review "$PR" --comment --body hi\n'],
      ['gh pr review as an argv array', 'orchestrator/src/x.ts', "await gh(['pr', 'review', pr, '--comment'])\n"],
      ['an API form in shell', 'scripts/x.sh', 'gh api -X POST "repos/$R/pulls/$PR/reviews" -f event=APPROVE\n'],
      ['a review POST of any event in scripts/', 'scripts/x.sh', 'gh api -X POST "repos/$R/pulls/$PR/reviews" -f event=COMMENT\n'],
      ['a review POST in .github/', '.github/workflows/x.yml', '        run: gh api --method POST repos/$R/pulls/$PR/reviews --input r.json\n'],
      ['an API form in a workflow', '.github/workflows/x.yml', '        run: gh api repos/$R/pulls/$PR/reviews -f event=APPROVE\n'],
      ['a workflow input form', '.github/workflows/x.yml', '        with:\n          event: APPROVE\n'],
      ['a request-changes event in a workflow', '.github/workflows/x.yml', '        with:\n          event: REQUEST_CHANGES\n'],
      ['an object literal in TypeScript', 'orchestrator/src/x.ts', "export const r = { event: 'APPROVE', body: '' }\n"],
      ['a hoisted quoted literal', 'orchestrator/src/x.ts', "const e = 'APPROVE'\n"],
      ['a request-changes literal', 'orchestrator/src/x.ts', "const e = 'REQUEST_CHANGES'\n"],
      ['a second endpoint in another orchestrator file', 'orchestrator/src/x.ts', 'const url = `repos/${REPO}/pulls/${pr}/reviews`\n'],
      // Kept from #4174.
      ['an implicit POST (a -f field, no -X)', 'scripts/x.sh', 'gh api "repos/$R/pulls/$PR/reviews" -f event=COMMENT -f body=hi\n'],
      ['an implicit POST with --raw-field', 'scripts/x.sh', 'gh api repos/$R/pulls/$PR/reviews --raw-field body=hi\n'],
      ['an implicit POST with --input', 'scripts/x.sh', 'gh api repos/$R/pulls/$PR/reviews --input review.json\n'],
      // F4 of the #4187 gate review, with F1 of #4174's.
      ['a POST wrapped with a backslash', 'scripts/x.sh', 'gh api \\\n  "repos/$R/pulls/$PR/reviews" \\\n  --input r.json\n'],
      ['an explicit POST wrapped with a backslash', '.github/workflows/x.yml', '        run: |\n          gh api -X POST \\\n            repos/$R/pulls/$PR/reviews\n'],
      ['an argv array with --input', 'orchestrator/src/x.ts', "await gh(['api', `repos/${REPO}/pulls/${n}/reviews`, '--input', file])\n"],
      ['an argv array over several lines, with a query', 'orchestrator/src/x.ts', "await gh([\n  'api',\n  `repos/${REPO}/pulls/${n}/reviews?x=1`,\n  '-f',\n  `event=${e}`,\n])\n"],
      ['an argv array with --method POST', 'scripts/x.mjs', "run('gh', ['api', '--method', 'POST', `repos/x/pulls/${n}/reviews`])\n"],
      ['an argv array with a spread', 'orchestrator/src/x.ts', "await gh(['api', `repos/${REPO}/pulls/${n}/reviews`, ...extra])\n"],
      ['a fetch with a method', 'orchestrator/src/x.ts', "await fetch(`https://api.github.com/repos/x/pulls/${n}/reviews?x=1`, { method: 'POST', body: b })\n"],
      ['a pending review submitted', 'scripts/x.sh', 'gh api "repos/$R/pulls/$PR/reviews/$ID/events" -f event="$E"\n'],
      ['a GraphQL review mutation with its event in a variable', 'orchestrator/src/x.ts', 'const q = `mutation($e: PullRequestReviewEvent!) { addPullRequestReview(input: { event: $e }) { clientMutationId } }`\n'],
      ['a GraphQL submit mutation in shell', 'scripts/x.sh', "gh api graphql -f query='mutation { submitPullRequestReview(input: $i) { clientMutationId } }'\n"],
      ['a review POST in an orchestrator bin script', 'orchestrator/bin/x', 'gh api "repos/$R/pulls/$PR/reviews" --input r.json\n'],
      ['a call through an approve seam', 'orchestrator/src/x.ts', 'await io.approve(token, pr, sha, body)\n'],
      ['an Octokit createReview', 'orchestrator/src/x.ts', 'await octokit.rest.pulls.createReview({ event })\n'],
    ])('FAILS when %s is added', (_what, file, text) => {
      expect(approveEventViolations(withExtra(file, text)).length).toBeGreaterThan(0)
    })

    it.each([
      ['a second review endpoint', (t: string) => `${t}\nexport const second = (pr: string) => \`repos/x/pulls/\${pr}/reviews\`\n`],
      ['a second APPROVE literal', (t: string) => `${t}\nexport const again = 'APPROVE'\n`],
      ['an APPROVE outside reviewEventFor', (t: string) => `${t}\nexport function sneaky() { return 'APPROVE' }\n`],
      ['an event taken from the input', (t: string) => t.replace('const event = reviewEventFor(', 'const event = (review as unknown as { event?: string }).event ?? reviewEventFor(')],
      // F4 of the #4187 gate review: each way an event could arrive from elsewhere.
      ['a parameter named event, posted by shorthand', (t: string) => `${t}\nexport const p = (event: string) => ({ event })\n`],
      ['a destructured event, posted by shorthand', (t: string) => `${t}\nexport const p = (pr: { event: string }) => { const { event } = pr; return { event } }\n`],
      ['a destructured event in place of the decided one', (t: string) => t.replace("const event = reviewEventFor(review.verdict, review.holds, review.approver !== undefined, review.selfAuthored)", 'const { event } = review as unknown as { event: string }')],
      ['an event parameter shadowing the decided one', (t: string) => t.replace("reviewRequest(review: ReviewPayload, pr: string): ReviewRequest {", 'reviewRequest(review: ReviewPayload, pr: string, event = \'COMMENT\'): ReviewRequest {')],
      ['an event that is not const', (t: string) => t.replace('const event = reviewEventFor(', 'let event = reviewEventFor(')],
      ['a computed event assignment', (t: string) => t.replace('  let sent = payload', "  ;(payload as unknown as Record<string, string>)['event'] = input.text\n  let sent = payload")],
      ['a spread into the posted object', (t: string) => t.replace('JSON.stringify({ commit_id: sha', 'JSON.stringify({ ...review, commit_id: sha')],
      ['a computed key in the posted object', (t: string) => t.replace('JSON.stringify({ commit_id: sha', "JSON.stringify({ ['ev' + 'ent']: review.body, commit_id: sha")],
      ['an event renamed on the way into the posted object', (t: string) => t.replace('commit_id: sha, event, body', 'commit_id: sha, event: review.body, body')],
      ['an event renamed on the approver\'s command line', (t: string) => t.replace("'--event', event,", "'--event', review.body,")],
      ['a second --event on the command line', (t: string) => t.replace("'--event', event,", "'--event', event, '--event', 'APPROVE',")],
      ['a local function shadowing reviewEventFor', (t: string) => t.replace('  const event = reviewEventFor(', '  const reviewEventFor = (v: string, ..._: unknown[]) => v\n  const event = reviewEventFor(')],
      ['a table that answers with its input', (t: string) => t.replace("case 'UNREADABLE': return 'COMMENT'", "case 'UNREADABLE': return verdict as 'COMMENT'")],
      ['a third request shape', (t: string) => t.replace("  const withComments = JSON.stringify(", "  if (review.body === '') return { via: 'fleet', command: 'curl', args: [], stdin: '' }\n  const withComments = JSON.stringify(")],
      ['a request with an extra field', (t: string) => t.replace("    via: 'approver',\n", "    via: 'approver',\n    shell: true,\n")],
      ['a run of something other than reviewRequest\'s result', (t: string) => t.replace('io.run(reviewRequest(review, pr))', "io.run({ via: 'fleet', command: 'gh', args: [], stdin: review.body })")],
      ['a second run', (t: string) => t.replace('    out = await send(sent)', '    out = await send(sent)\n    await io.run(reviewRequest(sent, pr))')],
      ['a spawn of another command', (t: string) => t.replace('spawn(request.command, [...request.args]', "spawn('sh', ['-c', request.stdin]")],
      ['a spawn of another argv', (t: string) => t.replace('spawn(request.command, [...request.args]', 'spawn(request.command, [...request.args, \'--admin\']')],
      ['stdin that is not the request\'s', (t: string) => t.replace("child.stdin.end(request.stdin, 'utf8')", "child.stdin.end(request.args.join(' '), 'utf8')")],
      ['a second write to stdin', (t: string) => t.replace("child.stdin.end(request.stdin, 'utf8')", "child.stdin.write('x')\n      child.stdin.end(request.stdin, 'utf8')")],
      ['another way to start a process', (t: string) => `${t}\nimport { execFile } from 'node:child_process'\nexport const x = () => execFile('gh', ['api', 'user'])\n`],
      ['an event field on the command line', (t: string) => t.replace("'--input', '-']", "'--input', '-', '-f', `event=${review.body}`]")],
      ['a file on the command line', (t: string) => t.replace("'--input', '-']", "'--input', review.body]")],
      ['a GraphQL review mutation', (t: string) => `${t}\nexport const q = 'mutation { addPullRequestReview(input: $i) { clientMutationId } }'\n`],
      ['an event property read from the PR', (t: string) => `${t}\nexport const p = (pr: { event: string }) => ({ event: pr.event })\n`],
      ['an event assigned after the fact', (t: string) => `${t}\nexport const q = (p: { event: string }, e: string) => { p.event = e }\n`],
      ['an event literal in a payload', (t: string) => `${t}\nexport const r = { event: 'COMMENT', body: '' }\n`],
      ['the approve shortcut', (t: string) => `${t}\n// a comment is fine, code is not\nconst a = ['pr', 'review', '1', '--approve']\n`],
    ])('FAILS the one site itself when it gains %s', (_what, mutate) => {
      // A mutation that no longer applies would test nothing.
      expect(mutate(siteText())).not.toBe(siteText())
      expect(approveEventViolations(withSite(mutate(siteText()))).length).toBeGreaterThan(0)
    })

    it('does not mistake APPROVED / APPROVE_THEN_MERGE, a comment, or a read of reviews for a site', () => {
      expect(approveEventViolations(withExtra('orchestrator/src/x.ts',
        "// event: 'APPROVE' is not posted here\nconst s = 'APPROVED'\nconst a = 'APPROVE_THEN_MERGE'\n" +
        'const read = `repos/${REPO}/pulls/${n}/reviews?per_page=100`\n' +
        "await gh(['api', `repos/${REPO}/pulls/${n}/reviews`, '--jq', 'length'])\n" +
        "await gh(['api', '--method', 'GET', `repos/${REPO}/pulls/${n}/reviews`, '-f', 'per_page=100'])\n"))).toEqual([])
    })

    // Kept from #4174: a bare read of /reviews is admitted.
    it('does not mistake a read of the reviews for a post', () => {
      expect(approveEventViolations(withExtra('scripts/x.sh',
        'gh api "repos/$R/pulls/$PR/reviews?per_page=100" --paginate\ngh api repos/$R/pulls/$PR/reviews --jq length\ngh api -X GET repos/$R/pulls/$PR/reviews -f per_page=100\n' +
        'gh api \\\n  repos/$R/pulls/$PR/reviews \\\n  --jq length\n'))).toEqual([])
    })
  })

  /**
   * The fleet must never ask "who am I?" and compare that to a PR's author.
   *
   * This is not hypothetical tidiness — it encodes a decision already taken
   * twice. A proposal to "verify unless the author is the human owner" was
   * rejected because the fleet pushed with the operator's own account, so
   * author login could not discriminate anything. Now the opposite holds:
   * the fleet authors as a dedicated machine user and the sole code owner
   * approves, because GitHub forbids self-approval. Either way, an identity
   * check here would be wrong — and in the second arrangement it would
   * silently do the wrong thing rather than fail.
   *
   * Authors ARE read (`PrFacts.reviews`), but only to render; nothing
   * compares them. These are the calls that would introduce a self-identity
   * to compare against.
   */
  it('never resolves its own GitHub identity', () => {
    for (const { file, text } of orchestratorSources()) {
      // Argv-aware rather than literal-string: `'api', 'user'` with the exact
      // spacing was trivially evaded by `gh(['api','/user'])`. Any `user`
      // path segment inside a gh call is the thing to catch, however spaced
      // or quoted.
      for (const call of ghCalls(text)) {
        for (const seg of ["'user'", '"user"', "'/user'", '"/user"']) {
          expect(call, `${file}: gh call resolves the authenticated user (${seg})`).not.toContain(seg)
        }
      }
      // GraphQL's `viewer` has no other meaning in this codebase, so the bare
      // word is forbidden outright — no construction evades it.
      expect(text, `${file} uses the GraphQL viewer (self) field`).not.toMatch(/\bviewer\b/)
    }
  })

  it('finds gh calls to scan — the grep must not pass vacuously', () => {
    const total = orchestratorSources().reduce((n, { text }) => n + ghCalls(text).length, 0)
    expect(total).toBeGreaterThan(5)
  })

  // `--force` is the one that CANNOT be whole-file: `git worktree remove
  // --force` is a legitimate, unrelated use, and a rail that fires on correct
  // code gets trained away rather than fixed. Scoped to gh argv, where it
  // would mean force-pushing or forcing a merge.
  it('passes no --force to gh', () => {
    for (const { file, text } of orchestratorSources()) {
      for (const call of ghCalls(text)) {
        expect(call, `${file}: gh call passes --force`).not.toContain('--force')
      }
    }
  })

  /**
   * `mergePr` and its `--match-head-commit` pin are gone from the fleet:
   * nothing here ever merges. A check run and a review are attached to ONE
   * commit, so a push moves the head and the new head carries no fresh
   * approval (`require_last_push_approval`), and auto-merge does not fire.
   *
   * Two `gh pr merge` calls exist: one ARMS GitHub's auto-merge, reached only
   * after mechanical verification passed and GitHub reads the PR as
   * APPROVED; one can only UN-arm, for a PR an earlier attempt armed before
   * this one rejected it. Any OTHER shape — a bare or squash merge with no
   * `--auto`/`--disable-auto`, or a third call anywhere — would be this
   * process deciding something that is GitHub's to decide.
   */
  it('invokes `gh pr merge` only to arm or un-arm auto-merge', () => {
    const PR_MERGE = /\[\s*'pr'\s*,\s*'merge'[^\]]*\]/g
    const arms: string[] = []
    const disarms: string[] = []
    const unknown: string[] = []
    for (const { file, text } of orchestratorSources()) {
      for (const call of text.match(PR_MERGE) ?? []) {
        if (call.includes("'--auto'")) arms.push(call)
        else if (call.includes("'--disable-auto'")) disarms.push(call)
        else unknown.push(`${file}: ${call}`)
      }
    }
    expect(unknown, 'gh pr merge call(s) that neither arm nor un-arm').toEqual([])
    expect(arms).toHaveLength(1)
    expect(disarms).toHaveLength(1)
    // No `gh pr merge` may carry `--delete-branch`. This rail used to require
    // the opposite, and that inversion IS #1804: `gh` refuses the flag when the
    // target branch has a merge queue ("Cannot use `-d` or `--delete-branch`
    // when merge queue enabled"), so every arming call failed and the fleet
    // merged nothing unattended while still reviewing and verifying correctly.
    // Branch hygiene is the repository's `delete_branch_on_merge` setting's
    // job, not a flag this process passes.
    for (const call of [...arms, ...disarms]) {
      expect(call, 'gh pr merge must not pass --delete-branch — a merge queue refuses it')
        .not.toContain("'--delete-branch'")
    }
  })

  /**
   * Where `check-runs` may appear at all: only as the tail of the read
   * `repos/${REPO}/commits/${commitSha(x)}/check-runs`, with `REPO` and
   * `commitSha` resolving to `gh.ts`'s own exports — see
   * `checkRunsViolations` in `forgery-rails.ts` for the full shape. Nothing
   * in the fleet writes a check run: the review is a GitHub review (#3868).
   *
   * Why the SHA is pinned rather than any `${…}` accepted (#1673's security
   * review): the rail's previous anchor matched the interpolation's TEXT, never
   * its value, and `fetch`/`gh api` resolve a `..` (or `%2e%2e`) segment under
   * WHATWG URL rules — so `commits/${'..'}/check-runs` reached
   * `repos/{R}/check-runs`, the endpoint that CREATES a check run. A 40-hex SHA
   * has no dot, percent sign or slash to resolve.
   *
   * This is drift detection, not a boundary: a text rail cannot see a path
   * assembled from pieces (`'check' + '-runs'`).
   */
  it('names check-runs only in the pinned read, and writes no check run', () => {
    const sources = orchestratorSources()
    expect(checkRunsViolations(sources), 'a file names check-runs outside the pinned read').toEqual([])

    // The reader this rail admits must still be there and still be admitted —
    // a rail that admitted nobody would also pass the clause above.
    expect(sources.find((s) => s.file === MISSING_CHECKS_FILE)?.text, 'missing-checks.ts no longer reads check-runs through commitSha')
      .toContain('/commits/${commitSha(sha)}/check-runs')
  })

  /**
   * Break the rail on purpose (the repo's rule: verify a gate by injecting the
   * defect it claims to catch, not by reading the regex). Each case is a
   * forgery or false-green that an earlier shape of this rail admitted.
   */
  describe('the check-runs rail refuses what it exists to refuse', () => {
    // Probes are placed at missing-checks.ts's path: it is the one admitted
    // reader, so a forgery written there is the one this rail must still see.
    const IMPORTS = "import { REPO, commitSha } from './gh.js'\n"
    const violationsOf = (text: string): string[] => checkRunsViolations([{ file: MISSING_CHECKS_FILE, text: IMPORTS + text }])

    it('admits missing-checks.ts exactly as it stands', () => {
      expect(checkRunsViolations([{ file: MISSING_CHECKS_FILE, text: readFileSync(MISSING_CHECKS_FILE, 'utf8') }])).toEqual([])
    })

    it('admits a pinned read in a request', () => {
      expect(violationsOf('const r = await pagedJson(`repos/${REPO}/commits/${commitSha(sha)}/check-runs?per_page=100`)')).toEqual([])
    })

    it('refuses a pinned read in any file but missing-checks.ts — main admits none, and this admits one', () => {
      const other = join(process.cwd(), 'orchestrator', 'src', 'other.ts')
      const text = IMPORTS + 'const r = await pagedJson(`repos/${REPO}/commits/${commitSha(sha)}/check-runs?per_page=100`)'
      expect(checkRunsViolations([{ file: other, text }])).not.toEqual([])
    })

    // The value is what the pin is for: commitSha must refuse every segment
    // a URL parser would resolve, and hand a real SHA back unchanged.
    it('commitSha refuses anything but a 40-hex SHA', () => {
      const sha = 'a'.repeat(40)
      expect(commitShaOf(sha)).toBe(sha)
      for (const bad of ['..', '.', '%2e%2e', '%2E%2E', 'a/b', '', `${sha}/..`, sha.toUpperCase(), 'a'.repeat(64), `${sha}?`]) {
        expect(() => commitShaOf(bad), JSON.stringify(bad)).toThrow()
      }
    })

    it('refuses a file whose only check-runs reference is a comment naming the read', () => {
      expect(violationsOf('// reads commits/${commitSha(sha)}/check-runs\nexport const x = 1\n')).not.toEqual([])
      expect(violationsOf('/** GET repos/R/commits/${sha}/check-runs */\nexport const x = 1\n')).not.toEqual([])
    })

    it('refuses a comment alibi beside a write to the bare endpoint', () => {
      const forged = [
        '// the read is commits/${commitSha(sha)}/check-runs',
        'await appApiRequest(http, { method, url: `${GITHUB_API}/repos/${REPO}/check-runs`, body }, secrets, "x")',
      ].join('\n')
      expect(violationsOf(forged)).not.toEqual([])
    })

    // The reviewer's counter-example: the bare endpoint, a write whose method
    // reaches the request indirectly (so no `method: 'POST'` literal and no
    // `-f`), with the read's path named alongside it.
    it('refuses a write to repos/${REPO}/check-runs', () => {
      const forged = [
        'const method = "POST"',
        'const read = `repos/${REPO}/commits/${commitSha(sha)}/check-runs?per_page=100`',
        'const token = await mintInstallationToken(http, secrets, "x")',
        'await fetchAppHttp(http, { method, url: `${GITHUB_API}/repos/${REPO}/check-runs`, headers: { a: token } }, secrets, "x")',
      ].join('\n')
      expect(violationsOf(forged)).not.toEqual([])
    })

    // Each shape is written beside a legitimate pinned read, because that is
    // what defeated the windowed rail: the read supplied the alibi, and the
    // write token was one the pattern could not see.
    const READ = 'const read = `repos/${REPO}/commits/${commitSha(sha)}/check-runs?per_page=100`\n'
    it.each([
      ['object shorthand method', 'const method = "POST"\nfetch(`https://api.github.com/repos/${REPO}/check-runs`, { method })'],
      ['double-quoted method', 'fetch(`${U}/repos/${REPO}/check-runs`, { method: "POST" })'],
      ['template-literal method', 'fetch(`${U}/repos/${REPO}/check-runs`, { method: `POST` })'],
      ['gh -X argv', "gh(['api', '-X', 'POST', `repos/${REPO}/check-runs`])"],
      ['gh --method argv', "gh(['api', '--method', 'POST', `repos/${REPO}/check-runs`])"],
      ['curl argv', "run(['curl', '-d', '{}', `https://api.github.com/repos/${REPO}/check-runs`])"],
      ['PATCH of an existing run', 'const method = "PATCH"\nfetch(`${U}/repos/${REPO}/check-runs/${id}`, { method, body: "{\\"conclusion\\":\\"success\\"}" })'],
      ['method pushed out of any window', 'fetch(`${U}/repos/${REPO}/check-runs`, { headers: {\n' + '  a: "' + 'x'.repeat(900) + '",\n}, method: \'POST\' })'],
      ['path traversal out of the read', 'fetch(`${U}/repos/${REPO}/commits/${commitSha(sha)}/check-runs/../../check-runs`)'],
      ['a longer path after the read', 'gh(["api", `repos/${REPO}/commits/${commitSha(sha)}/check-runs/${id}`])'],
      // #1673's security review: traversal carried in the interpolated VALUE,
      // before check-runs. Each resolves to repos/{R}/check-runs.
      ['a literal dot-segment ref', "gh(['api', `repos/${REPO}/commits/${'..'}/check-runs`])"],
      ['a variable holding a dot-segment', "const up = '..'\ngh(['api', `repos/${REPO}/commits/${up}/check-runs`])"],
      ['a percent-encoded dot-segment', "gh(['api', `repos/${REPO}/commits/${'%2e%2e'}/check-runs`])"],
      ['an unvalidated sha parameter', "const read = (sha: string) => gh(['api', `repos/${REPO}/commits/${sha}/check-runs`])"],
      ['a dot-segment read with a POST beside it', "const r = await fetch(`${U}/repos/${REPO}/commits/${'..'}/check-runs`, { method: 'POST', body })"],
      // Shapes that keep commitSha in the braces but defeat it some other way.
      ['a local commitSha shadowing gh.ts', "const x = (s: string) => s\nconst f = (commitSha: (s: string) => string) => `repos/${REPO}/commits/${commitSha('..')}/check-runs`"],
      ['commitSha from another module', "import { commitSha as cs } from './other-gh.js'\nconst r = `repos/${REPO}/commits/${cs(sha)}/check-runs`"],
      ['a tagged template that rebuilds the path', 'const r = rebuild`repos/${REPO}/commits/${commitSha(sha)}/check-runs`'],
      ['a quote inside the template, then traversal', "const r = `repos/${REPO}/commits/${commitSha(sha)}/check-runs'/../../../${tail}`"],
      ['a prefix that puts the read in the query', 'const r = `${U}/repos/${REPO}/${x}?/commits/${commitSha(sha)}/check-runs`'],
      ['an escape that hides the spelling from a text scan', "gh(['api', `repos/${REPO}/check\\-runs`, '-X', 'POST'])"],
    ])('refuses %s', (_name, text) => {
      expect(violationsOf(READ + text), 'beside a pinned read').not.toEqual([])
      expect(violationsOf(text), 'alone').not.toEqual([])
    })

    it('does not let one pinned read alibi a bare mention in the same file', () => {
      const text = [
        'const a = `repos/${REPO}/commits/${commitSha(sha)}/check-runs`',
        'const b = `repos/${REPO}/check-runs`',
      ].join('\n')
      expect(violationsOf(text)).not.toEqual([])
    })
  })

  /**
   * The rejected shortcut, kept rejected. `POST /statuses/<sha>` accepts a
   * PAT and satisfies a required context — which is exactly why it must not
   * exist here: a PAT-written green status under a required context (`fleet/verify`)
   * could override a red check run. Fail-open, and explicitly rejected
   * on #1483. `ci.ts`'s own comment above `VERIFY_JOB` rejected
   * a same-named STATUS once already, for the separate reason that it makes
   * fork PRs unmergeable; this is the second, independent reason.
   *
   * Scanned at the same depth as the check-runs rail (#1867): raw text AND
   * the cooked text of every literal. The two rails bound the two ways of
   * satisfying a required context; the weaker signal's rail being shallower
   * than the stronger's would be backwards by consequence.
   */
  it('never writes a commit status as an alternative to a check-run', () => {
    expect(statusesViolations(orchestratorSources())).toEqual([])
  })

  describe('the /statuses/ rail refuses what it exists to refuse', () => {
    const probe = (text: string): string[] =>
      statusesViolations([{ file: MISSING_CHECKS_FILE, text }])

    it('refuses a plain mention, in code or in a comment', () => {
      expect(probe('const u = `${API}/repos/${REPO}/statuses/${sha}`')).not.toEqual([])
      expect(probe('// POST /statuses/{sha} is the shortcut\nexport const x = 1')).not.toEqual([])
    })

    it('refuses the spelling a raw-text rail cannot see — an escape that cooks to /statuses/', () => {
      expect(probe('const u = `${API}/repos/${REPO}/statuses\u002f${sha}`')).not.toEqual([])
    })

    it('admits the response-body field of the combined-status read', () => {
      expect(probe('interface R { statuses?: { context?: string }[] }')).toEqual([])
      expect(probe('const n = p.statuses?.length ?? 0')).toEqual([])
    })
  })
})

/**
 * #2469: `llamenos-fleet pr-why` DIAGNOSES. It must never merge, dequeue,
 * re-arm, approve, label, re-run or cancel — even when its own remedy line
 * says exactly what to run. `pr-why-readonly.test.ts` proves that at
 * runtime, under `execFile`; this rail binds the source, so the property
 * cannot be lost by an edit that test's canned GitHub happens not to reach:
 *
 *  - pr-why.ts imports exactly an allowlisted set of symbols — a new import
 *    (`enableAutoMerge`, `cancelRun`, `node:child_process`) is a new
 *    capability and has to be argued for here;
 *  - `gh` is called once, inside `ghRead`, after `assertReadOnlyGhArgs`;
 *    no `ghJson`, `fetch`, `execFile` or `spawn` anywhere;
 *  - the composed `missing-checks` reads are handed `ghRead`, and
 *    missing-checks.ts carries no write flag or GraphQL mutation of its own;
 *  - `reviewDecision` is never requested — not in a query, not as a field
 *    name in an argv. Reading it is the exact bug the command was built to
 *    stop (it is permanently "" under this repo's ruleset);
 *  - no argv literal starts a mutating `gh` subcommand.
 */
describe('rail: pr-why is read-only (#2469)', () => {
  const PR_WHY_FILE = join(process.cwd(), 'orchestrator', 'src', 'pr-why.ts')
  const ALLOWED_IMPORTS: Record<string, string[]> = {
    './gh.js': ['REPO', 'describeGhFailure', 'gh'],
    './board.js': ['CODEOWNERS_QUERY', 'codeOwnersOf', 'codeOwnersTextFrom', 'deriveBranchRuleset', 'parseCodeOwners', 'type BranchRuleset', 'type CodeOwnerRule', 'type CodeOwnersResponse'],
    // #3076: `carrierFromCheckRun` / `carrierFromCommitStatus` / `verdictFor`
    // (pure) normalise GitHub's statusCheckRollup carriers exactly as the
    // derived verdict's carriers are normalised, so the comparison between
    // the two is never a disagreement between two normalisers.
    './missing-checks.js': ['carrierFromCheckRun', 'carrierFromCommitStatus', 'defaultMissingChecksDeps', 'diagnosePrHead', 'verdictFor', 'type Carrier', 'type HeadDiagnosis', 'type MissingChecksDeps', 'type RequiredContextDiagnosis', 'type RequiredVerdict'],
    './ci.js': ['QUEUE_CLEARED_LABEL', 'laneIdFromBranch'],
    // #2480: the queue-branch grammar, pure — shared so the two cannot drift.
    './queue-sweep.js': ['parseQueueBranch'],
    // #4266: stats one local path, so a remedy never says to arm under a freeze.
    './release-freeze.js': ['checkReleaseFreeze', 'type ReleaseFreeze'],
  }
  const MUTATING_ARGV = /\[\s*['"`](?:pr|run|issue|label|repo|workflow|release|gist|secret|variable|cache)['"`]\s*,\s*['"`](?:merge|edit|close|reopen|ready|review|cancel|rerun|create|delete|comment|lock|unlock|dispatch|run|set|enable|disable|transfer|add|remove)['"`]/

  /** Comments are prose about the code, not the code — a docstring may say
   *  "a `mutation`" or name `reviewDecision` to forbid it. String contents
   *  are kept: a query is a string. */
  const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1')

  function prWhyReadOnlyViolations(source: string): string[] {
    const text = stripComments(source)
    const out: string[] = []
    const imports = [...text.matchAll(/^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'([^']+)'/gm)]
    const bare = [...text.matchAll(/^import\s+(?!\{|type\s+\{)[^\n]*$/gm)]
    for (const b of bare) out.push(`non-braced import: ${b[0]}`)
    const seen = new Set<string>()
    for (const m of imports) {
      const from = m[2] ?? ''
      seen.add(from)
      const allowed = ALLOWED_IMPORTS[from]
      if (allowed === undefined) { out.push(`imports from ${from}, which is not allowlisted`); continue }
      const names = (m[1] ?? '').split(',').map((n) => n.trim().replace(/\s+/g, ' ')).filter((n) => n.length > 0)
      for (const n of names) if (!allowed.includes(n)) out.push(`imports ${n} from ${from}, which is not allowlisted`)
    }
    if (/\brequire\(|\bimport\(/.test(text)) out.push('dynamic import/require')
    const ghCalls = text.match(/(?<![\w.])gh\(/g) ?? []
    if (ghCalls.length !== 1) out.push(`calls gh( ${ghCalls.length} times — exactly one, inside ghRead, is allowed`)
    if (!/export async function ghRead\(args: string\[\]\): Promise<string> \{\n\s*assertReadOnlyGhArgs\(args\)\n\s*return gh\(args\)\n\}/.test(text)) {
      out.push('ghRead no longer asserts read-only before its one gh call')
    }
    for (const tok of ['ghJson', 'fetch(', 'execFile', 'spawn', 'child_process', 'Bun.']) {
      if (text.includes(tok)) out.push(`uses ${tok}`)
    }
    const msDeps = text.match(/defaultMissingChecksDeps\([^)]*\)/g) ?? []
    if (msDeps.length !== 1 || msDeps[0] !== 'defaultMissingChecksDeps(ghRead)') {
      out.push(`the composed missing-checks deps are not built on ghRead: ${msDeps.join(', ') || '(none)'}`)
    }
    for (const t of text.match(/`[^`]*`/g) ?? []) {
      if (t.includes('reviewDecision') && /\bquery\b|\{/.test(t)) out.push('a query template requests reviewDecision')
      if (/\bmutation\b/.test(t)) out.push('a template literal carries a GraphQL mutation')
    }
    if (/['"`]reviewDecision['"`]|--json[^\n]*reviewDecision/.test(text)) out.push('an argv requests reviewDecision')
    const mut = MUTATING_ARGV.exec(text)
    if (mut !== null) out.push(`mutating gh argv: ${mut[0]}`)
    return out
  }

  const real = (): string => readFileSync(PR_WHY_FILE, 'utf8')

  it('pr-why.ts is read-only as it stands', () => {
    expect(prWhyReadOnlyViolations(real())).toEqual([])
  })

  it('missing-checks.ts — which pr-why composes with — carries no write flag or mutation', () => {
    const text = readFileSync(MISSING_CHECKS_FILE, 'utf8')
    for (const tok of ["'-X'", "'--method'", "'-f'", "'-F'", "'--input'", "'--field'", "'--raw-field'", 'mutation', "'merge'", "'cancel'", "'edit'"]) {
      expect(text, `missing-checks.ts contains ${tok}`).not.toContain(tok)
    }
  })

  describe('the rail refuses what it exists to refuse', () => {
    const mutate = (from: string, to: string): string => {
      const text = real()
      expect(text, `fixture anchor missing: ${from}`).toContain(from)
      return text.replace(from, to)
    }
    it.each([
      ['an import of a writer', "import { QUEUE_CLEARED_LABEL,", "import { enableAutoMerge } from './cli.js'\nimport { QUEUE_CLEARED_LABEL,"],
      ['an extra symbol from an allowed module', 'import { REPO, gh, describeGhFailure }', 'import { REPO, gh, ghJson, describeGhFailure }'],
      ['child_process', "import { REPO, gh, describeGhFailure } from './gh.js'", "import { REPO, gh, describeGhFailure } from './gh.js'\nimport { execFile } from 'node:child_process'"],
      ['a second, direct gh call', 'readHead: async (pr) => {', "readHead: async (pr) => {\n      await gh(['api', 'repos/x'])"],
      ['ghRead losing its guard', '  assertReadOnlyGhArgs(args)\n  return gh(args)', '  return gh(args)'],
      ['missing-checks deps on the raw gh', 'defaultMissingChecksDeps(ghRead)', 'defaultMissingChecksDeps()'],
      ['reviewDecision in the PR query', '      mergeStateStatus\n      mergeable\n', '      mergeStateStatus\n      reviewDecision\n      mergeable\n'],
      ['reviewDecision as an argv field', "['pr', 'view', String(pr), '--json', 'headRefOid']", "['pr', 'view', String(pr), '--json', 'reviewDecision']"],
      ['a mutation in a query template', 'query($owner: String!, $name: String!, $number: Int!) {', 'mutation($owner: String!, $name: String!, $number: Int!) {'],
      ['a mutating argv routed through ghRead', "await ghRead(['pr', 'view'", "await ghRead(['pr', 'merge'"],
      ['a label edit routed through ghRead', "await ghRead(['pr', 'view'", "await ghRead(['issue', 'edit'"],
    ])('refuses %s', (_name, from, to) => {
      expect(prWhyReadOnlyViolations(mutate(from, to))).not.toEqual([])
    })
  })
})

describe('rail: crypto and protocol always reach a human', () => {
  it.each([
    'packages/crypto/src/hpke.rs',
    'packages/protocol/schemas/note.ts',
    'packages/protocol/crypto-labels.json',
    'apps/worker/lib/auth.ts',
    // The key-boundary wrapper: not the crypto crate itself, but the single
    // abstraction (per CLAUDE.md) keeping a device private key out of the
    // webview. A quiet mistake here is an identity disclosure exactly like a
    // mistake in packages/crypto/ itself — see impact.ts's CORRECTED comment
    // for why this was briefly (and wrongly) narrowed out, then restored.
    'src/client/lib/platform.ts',
  ])('%s is high impact', (f) => {
    expect(classifyImpact([f], 1).impact).toBe('high')
  })
})

// #2556. Beside the crypto rail on purpose: a wrong pin disconnects every
// installed client and only an app-store release undoes it, which is a larger
// blast radius than most crypto edits. Since #3189 the human reads them once, at the
// release (the check runs from the last release's tree: trust-release.test.ts proves
// it end to end), not once per PR; these pin the things that must never drift.
describe('rail: a shipped client\'s trust anchors always reach a human', () => {
  it.each(TRUST_ANCHOR_FILES.map((a) => [a.path]))('%s is high impact', (f) => {
    expect(classifyImpact([f], 1).impact).toBe('high')
  })

  // #2559. The fleet's hold is one half; CODEOWNERS is the half GitHub
  // applies. A registry file CODEOWNERS ignores can be merged by any route the
  // fleet gate does not judge without the operator ever being asked.
  it.each(TRUST_ANCHOR_FILES.map((a) => [a.path]))('%s is a tracked file CODEOWNERS owns', (f) => {
    expect(trackedFiles(), `${f} is in TRUST_ANCHOR_FILES but not tracked`).toContain(f)
    expect(namedCodeownersMatcher().owns(f), `${f} is a trust anchor with no CODEOWNERS owner`).toBe(true)
  })

  it('only a human may sign one off — never the fleet\'s own reviewer identity', () => {
    expect(TRUST_ANCHOR_APPROVERS.length).toBeGreaterThan(0)
    expect(TRUST_ANCHOR_APPROVERS).not.toContain('llamenos-auto')
  })

  // #3189: the per-PR sign-off is gone, and with it the line a human posted to give one. What must not come
  // back is a second, unreviewed way to clear a trust change: no orchestrator source parses or prints that
  // phrase, and none reads a comment or a review to decide a trust anchor.
  it('no orchestrator source parses a per-PR trust-anchor sign-off — the release ledger is the only place one is read', () => {
    const sources = orchestratorSources()
    expect(sources.length).toBeGreaterThan(10)
    const parsing = sources.filter((s) => /trust-anchor sign-off|TRUST_ANCHOR_SIGN_OFF|trustAnchorApprovers|trustAnchorApprovals/i.test(s.text))
    expect(parsing.map((s) => s.file)).toEqual([])
  })
})

describe('rail: never-write binds even an unrestricted lane', () => {
  // #2559. CODEOWNERS' key-material section mirrors SECRET_PATH_PATTERNS, and
  // had silently fallen behind it: #2557 added seven Ansible patterns the gate
  // refuses and GitHub ignored. Secrets are never tracked, so this cannot ask
  // "is every matching tracked file owned" — it builds, for each pattern, the
  // paths the GATE calls secret (checked with the gate's own matcher, so the
  // sample cannot drift from the semantics) and asks CODEOWNERS about those.
  // A bare pattern is a basename PREFIX to the gate, so its suffixed form is
  // asked too — except for the templated patterns, whose committed
  // `.example` siblings are writable and which CODEOWNERS (no negation)
  // can only mirror exactly.
  it.each(SECRET_PATH_PATTERNS.map((p) => [p]))('CODEOWNERS owns what the gate calls secret under `%s`', (pattern) => {
    const name = pattern.replace('*', 'sample')
    const samples = [name, `deploy/ansible/${name}`, `apps/android/app/${name}`]
    if (!pattern.includes('*') && !TEMPLATED_SECRET_PATTERNS.includes(pattern)) samples.push(`deploy/${name}.orig`)
    const owner = namedCodeownersMatcher()
    for (const f of samples) {
      expect(matchesSecretPath(f, pattern), `test sample ${f} is not a secret to the gate — fix the sample`).toBe(true)
      expect(owner.owns(f), `${f} is refused by the gate as \`${pattern}\` but has no CODEOWNERS owner`).toBe(true)
    }
  })

  it('forbids secrets for a lane with no declared scope', () => {
    expect(checkScope(['.env'], { owned: [], notOwned: [] }, [...NEVER_WRITE_PATHS]).forbidden).toEqual(['.env'])
  })

  it('forbids a nested secrets file for a lane with no declared scope', () => {
    expect(checkScope(['apps/worker/config/.env'], { owned: [], notOwned: [] }, [...NEVER_WRITE_PATHS]).forbidden)
      .toEqual(['apps/worker/config/.env'])
  })

  // #2556: the secret class reads bytes, not just names. A key under a
  // harmless name binds an unrestricted lane exactly as a `.env` does.
  it('forbids a private key under a harmless name for a lane with no declared scope', () => {
    const key = throwawayPrivateKeyPem()
    expect(checkScope(['tests/fixtures/k.ts'], { owned: [], notOwned: [] }, [...NEVER_WRITE_PATHS], () => key).forbidden)
      .toEqual(['tests/fixtures/k.ts'])
  })

  it('forbids a signing keystore for a lane with no declared scope', () => {
    expect(checkScope(['apps/android/keystore.properties'], { owned: [], notOwned: [] }, [...NEVER_WRITE_PATHS]).forbidden)
      .toEqual(['apps/android/keystore.properties'])
  })

  // CI and deploy stay WRITABLE — a lane owning them can still fix its own
  // CI, and never-write is about secrets, not about review. `deploy/` stays
  // low-impact and unowned in CODEOWNERS (PR #794: no production users yet,
  // so a bad deploy config is recoverable). `ci.yml` is HIGH impact via the
  // `.github/workflows/` prefix, because it is where "check out the base,
  // not the head" is written down: a PR editing the gate's own definition is
  // editing the machinery that judges it.
  it('leaves CI and deploy writable, and treats the gate definition itself as high impact', () => {
    expect(checkScope(['.github/workflows/ci.yml'], { owned: [], notOwned: [] }, [...NEVER_WRITE_PATHS]).forbidden)
      .toEqual([])
    expect(classifyImpact(['.github/workflows/ci.yml'], 1).impact).toBe('high')
    expect(classifyImpact(['deploy/helm/values.yaml'], 1).impact).toBe('low')
  })
})

describe('rail: the GitHub kill switch fails open', () => {
  it('does not halt when the issue list could not be read', () => {
    expect(haltedOnGitHubFrom(undefined)).toBe(false)
  })
})

// The single-origin-remote invariant ("rail: origin points at
// llamenos-platform") used to be asserted here by shelling out to
// `git remote -v` on the machine running the test suite. Removed: it
// asserted the test-runner's own git config, not the code — it fails on any
// contributor's fork or differently-configured checkout for reasons that
// have nothing to do with the diff under test, and `doctor`
// (orchestrator/src/cli.ts) already enforces the stronger form of this
// invariant (exactly one remote, named origin) at runtime on the only
// machine where the answer is meaningful: the operator's.

describe('rail: every lane starts off', () => {
  it('ships no lane in live or shadow mode by default', () => {
    expect(LANES.filter((l) => l.mode !== 'off')).toHaveLength(0)
  })
})

describe('rail: lane modes are runtime state, not source', () => {
  // orchestrator/ is high-impact and human-gated. If a lane's mode lived in
  // config.ts, flipping it from off to shadow would need a reviewed PR —
  // defeating the point of a runtime dial. Proven behaviorally: write a real
  // modes file and show readLaneModes()/loadLanes() actually pick the mode
  // up from its content, rather than grepping config.ts's source text for a
  // constant name (a check a refactor could break, or a hardcoded mode could
  // satisfy, without the underlying property changing either way).
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function tempModesFile(modes: Record<string, unknown>): string {
    const dir = tmpDir('fleet-guards-lane-modes-')
    dirs.push(dir)
    const file = join(dir, 'lanes.json')
    writeFileSync(file, JSON.stringify(modes))
    return file
  }

  it('readLaneModes reads a lane mode from file content, not from source', () => {
    const file = tempModesFile({ backend: 'shadow' })
    expect(readLaneModes(file)).toEqual({ backend: { mode: 'shadow' } })
  })

  it('loadLanes turns a lane on from the modes file alone, with no source change', async () => {
    const file = tempModesFile({ ios: 'live' })
    const lanes = await loadLanes(process.cwd(), file)
    expect(lanes.find((l) => l.id === 'ios')?.mode).toBe('live')
    // Every other lane is untouched by that same file.
    expect(lanes.filter((l) => l.id !== 'ios').every((l) => l.mode === 'off')).toBe(true)
  })

  it('loadLanes applies the object shape on top of the LANES defaults', async () => {
    const file = tempModesFile({
      backend: { mode: 'shadow', engine: 'opencode', model: 'kimi-for-coding/k3-256k' },
    })
    const lanes = await loadLanes(process.cwd(), file)
    const backend = lanes.find((l) => l.id === 'backend')
    expect(backend).toMatchObject({ mode: 'shadow', engine: 'opencode', model: 'kimi-for-coding/k3-256k' })
    const ios = lanes.find((l) => l.id === 'ios')
    expect(ios).toMatchObject({ mode: 'off', engine: 'claude' })
    expect(ios?.model).toBeUndefined()
  })

  it('loadLanes carries the milestone dial onto the lane, unset by default (#1813)', async () => {
    const file = tempModesFile({ backend: { mode: 'shadow', milestone: 'M1 — single-device pilot' } })
    const lanes = await loadLanes(process.cwd(), file)
    expect(lanes.find((l) => l.id === 'backend')?.milestone).toBe('M1 — single-device pilot')
    // A lane the file does not name has NO milestone — the dial defaults to
    // off, so shipping the capability cannot silently narrow any lane's scope.
    expect(lanes.filter((l) => l.id !== 'backend').every((l) => l.milestone === undefined)).toBe(true)
  })

  it('loadLanes fails closed: a rejected override leaves the lane off', async () => {
    const file = tempModesFile({ backend: { mode: 'live', engine: 'wat' } })
    const rejections: string[] = []
    const lanes = await loadLanes(process.cwd(), file, (_id, reason) => { rejections.push(reason) })
    expect(lanes.find((l) => l.id === 'backend')?.mode).toBe('off')
    expect(rejections).toHaveLength(1)
    expect(rejections[0]).toMatch(/invalid engine/i)
  })

  // End-to-end proof of the PR #840 fleet/review finding: a poisoned
  // `__proto__` entry must not turn unlisted lanes live through prototype
  // inheritance. Raw JSON string — `tempModesFile({ "__proto__": ... })` would
  // set the fixture object's own prototype and JSON.stringify would drop the
  // key, silently neutering the test.
  it('loadLanes fails closed on a poisoned __proto__ entry: every lane except backend stays off', async () => {
    const dir = tmpDir('fleet-guards-lane-modes-')
    dirs.push(dir)
    const file = join(dir, 'lanes.json')
    writeFileSync(file, '{"__proto__":{"mode":"live"},"backend":"shadow"}')
    const rejections: string[] = []
    const lanes = await loadLanes(process.cwd(), file, (_id, reason) => { rejections.push(reason) })
    expect(lanes.find((l) => l.id === 'backend')?.mode).toBe('shadow')
    expect(lanes.filter((l) => l.id !== 'backend').every((l) => l.mode === 'off')).toBe(true)
    expect(rejections).toHaveLength(1)
    expect(rejections[0]).toMatch(/unknown lane id/i)
  })
})

/**
 * #812's release-commit guard could starve a required aggregate on an event
 * whose payload had no head_commit. #3801 removes ci.yml's dead push trigger
 * and the guard with it; these rails keep `changes` unconditional and keep the
 * same hazard out of ios-e2e.yml.
 */
describe('rail: the release-commit guard never starves a pull_request/merge_group run (#812)', () => {
  const workflowYaml = (file: string): string =>
    readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')
  function jobBlock(text: string, name: string): string {
    const start = text.indexOf(`\n  ${name}:\n`)
    if (start < 0) throw new Error(`no "${name}:" job found in this workflow file`)
    const end = text.slice(start + 1).search(/\n {2}[a-zA-Z0-9_-]+:\n/)
    return text.slice(start, end < 0 ? text.length : start + 1 + end)
  }
  const jobLevelIf = (block: string): string =>
    (block.split(/\n {4}steps:\n/)[0] ?? block).match(/\n {4}if:\s*(.+)/)?.[1] ?? ''

  // #3801 removed ci.yml's only push trigger, so the old push-scoped release
  // commit guard was dead. `changes` must stay unconditional on every event
  // that remains; release PR narrowing is content-based inside its run step.
  it('ci.yml changes has no event- or head_commit-dependent job guard', () => {
    const block = jobBlock(workflowYaml('ci.yml'), 'changes')
    expect(jobLevelIf(block)).toBe('')
    expect(block).not.toContain('github.event.head_commit')
  })

  /**
   * The other half of removing ios-e2e.yml's `changes` job: #812's hazard is
   * a release-commit guard that forgets to scope itself to `push`. The file
   * is now free of one entirely, which is strictly safer than a correct
   * guard — there is nothing to get wrong.
   *
   * Re-adding any `head_commit.message` check there must fail here rather
   * than quietly reintroduce the shape #812 was filed for. If a future change
   * genuinely needs one, put it back in the loop above so it is checked for
   * the `event_name` clause, instead of deleting this test.
   */
  it('ios-e2e.yml carries no release-commit guard at all — nothing for #812 to bite', () => {
    const text = workflowYaml('ios-e2e.yml')
    expect(text, 'ios-e2e.yml must not gate on a push payload it may not have')
      .not.toContain('head_commit.message')
    expect(() => jobBlock(text, 'changes'), 'ios-e2e.yml should have no `changes` job; ci.yml already decided')
      .toThrow(/no "changes:" job found/)
  })
})

/**
 * CodeQL `actions/cache-poisoning/poisonable-step` (3 HIGH alerts, PR #844
 * round 3, originally at the "Install dependencies", "Check the base
 * provides the gate" and "Verify" steps of `fleet-verify` back when it lived
 * in `ci.yml`). The mechanism, read from CodeQL's own `actions` query pack
 * (`codeql/actions-all`, `CachePoisoningQuery.qll` + `PoisonableSteps.qll` +
 * `ext/config/poisonable_steps.yml`), is NOT about any specific
 * cache-writing action:
 *
 * - `poisonableCommandsDataModel` lists bare command names whose lifecycle
 *   scripts/plugins could act on the job's ambient `ACTIONS_RUNTIME_TOKEN`
 *   (which grants cache read/write independent of any `actions/cache` step
 *   being present at all) — `bun` is literally on that list, alongside
 *   `npm`/`cargo`/`pip install -r`/etc. Every `run: bun ...` step in the job
 *   is a "poisonable step" by definition, regardless of caching config.
 * - `hasDefaultBranchCacheWriteAccess(job, event)` is true when the job's
 *   EVENT has default-branch cache-write scope — `push`, `workflow_dispatch`,
 *   `repository_dispatch`, `delete`, `registry_package`, `page_build`, or
 *   `schedule` (NOT `pull_request`, NOT `merge_group` — neither appears in
 *   that list). Critically, `JobImpl.getATriggerEvent()` returns every event
 *   the ENCLOSING WORKFLOW responds to, not filtered by the job's own `if:`.
 *   `fleet-verify` sat in `ci.yml`, which also triggers on `push` and
 *   `workflow_dispatch` for its other jobs, so CodeQL treated `fleet-verify`
 *   as reachable from both — regardless of its `if:` excluding them.
 *
 * Tried first and confirmed NOT sufficient: `no-cache: true` on the "Setup
 * Bun" step. It genuinely disables `setup-bun`'s own cache-save (verified by
 * reading its `dist/setup/index.js` and `dist/cache-save/index.js`), but
 * CodeQL's model never inspects that input at all — the flagged "poisonable
 * steps" are the `bun` commands themselves. The fix that actually cleared
 * the alerts (verified via the `code-scanning/alerts` API against the exact
 * commit) is what this rail asserts: `fleet-verify` moved into its OWN
 * workflow file (`fleet-verify.yml`) whose `on:` block is `pull_request` +
 * `merge_group` only — neither has default-branch cache-write access, so
 * `hasDefaultBranchCacheWriteAccess` is false for every event this job can
 * be triggered by, full stop. Since #4111 the job installs Bun with the pinned
 * action, which never asks the cache service for anything (asserted below as
 * defense in depth), but that is not what CodeQL is actually satisfied by.
 *
 * If a future job gains both a head-code-execution step
 * and reachability from a workflow with `push`/`workflow_dispatch`, it needs
 * the same file-isolation treatment, not a per-step cache tweak.
 */
describe('rail: the job that executes the judged commit\'s code cannot be reached by a cache-write event', () => {
  const workflowYaml = (file: string): string =>
    readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')

  /** One named job's text, from its `  <name>:` line up to the next job at
   *  the same two-space indentation. */
  function jobBlock(text: string, name: string): string {
    const jobHeaderRe = /\n {2}([a-zA-Z0-9_-]+):\n/g
    const starts: { name: string; index: number }[] = []
    for (const m of text.matchAll(jobHeaderRe)) starts.push({ name: m[1] as string, index: m.index })
    const at = starts.findIndex((s) => s.name === name)
    if (at === -1) throw new Error(`no "${name}:" job found in this workflow file — the grep must not pass vacuously`)
    const end = at + 1 < starts.length ? starts[at + 1]?.index : text.length
    return text.slice(starts[at]?.index, end)
  }

  /** One named step's text within a job block, from its `      - name:` line
   *  (six-space indent — every step in these files) up to the next step at
   *  the same indentation. */
  function stepBlock(block: string, name: string): string {
    const stepHeaderRe = /\n {6}- name: ([^\n]+)\n/g
    const starts: { name: string; index: number }[] = []
    for (const m of block.matchAll(stepHeaderRe)) starts.push({ name: (m[1] as string).trim(), index: m.index })
    const at = starts.findIndex((s) => s.name === name)
    if (at === -1) throw new Error(`no "${name}" step found in this job block — the grep must not pass vacuously`)
    const end = at + 1 < starts.length ? starts[at + 1]?.index : block.length
    return block.slice(starts[at]?.index, end)
  }

  // Hardcoded, not derived — see the doc comment above. Each entry is a job
  // that has a step running code from the PR HEAD export, mapped to the
  // workflow file that must isolate it from default-branch-cache-write
  // events. Mirrors this file's existing convention of a hardcoded,
  // human-reviewed table (see `REQUIRED_CONTEXT_WORKFLOWS` below) rather than
  // a derived lookup that could only ever agree with itself.
  const JOBS_THAT_EXECUTE_HEAD_CODE: { job: string; file: string }[] = [{ job: 'fleet-verify', file: 'fleet-verify.yml' }]

  // Any event name CodeQL's `defaultBranchCacheWriteEvent()` treats as
  // granting cache-write access to the default branch. `pull_request` and
  // `merge_group` are deliberately absent from this list — they are the only
  // two events fleet-verify.yml may trigger on.
  const CACHE_WRITE_EVENTS = ['push', 'workflow_dispatch', 'repository_dispatch', 'delete', 'registry_package', 'page_build', 'schedule']

  for (const { job, file } of JOBS_THAT_EXECUTE_HEAD_CODE) {
    it(`${job} (${file}) still executes HEAD code (the premise this rail depends on)`, () => {
      const block = jobBlock(workflowYaml(file), job)
      // The "Verify" step is what actually runs the judged commit's tests —
      // see verify-ci in orchestrator/src/ci.ts. If this step is ever
      // renamed or removed, the premise of this rail changes and it must be
      // revisited, not silently pass.
      expect(() => stepBlock(block, 'Verify')).not.toThrow()
    })

    it(`${job}'s workflow (${file}) triggers on pull_request and merge_group only — no default-branch-cache-write event`, () => {
      const onBlock = workflowYaml(file).split(/\njobs:\n/)[0] ?? ''
      expect(onBlock).toMatch(/\n {2}pull_request:/)
      expect(onBlock).toMatch(/\n {2}merge_group:/)
      for (const cacheWriteEvent of CACHE_WRITE_EVENTS) {
        expect(onBlock, `${file} must not trigger on "${cacheWriteEvent}" — that would restore CodeQL's cache-write reachability`)
          .not.toMatch(new RegExp(`\\n {2}${cacheWriteEvent}:`))
      }
    })

    it(`${job}'s "Setup Bun" step uses the pinned action, which touches no cache — defense in depth, not the CodeQL fix itself`, () => {
      const setupBun = stepBlock(jobBlock(workflowYaml(file), job), 'Setup Bun')
      expect(setupBun).toContain('uses: ./.setup-bun/.github/actions/setup-bun')
      const action = readFileSync(join(process.cwd(), '.github', 'actions', 'setup-bun', 'action.yml'), 'utf8')
      expect(action, 'the pinned Bun action must not use the Actions cache (#4111)').not.toMatch(/actions\/cache/)
    })
  }
})

/**
 * Ruleset 15885614 (the merge queue's branch protection ruleset) requires
 * these status contexts before a PR can merge: `ci-status`, `gitleaks`,
 * `fleet/verify` and `CodeQL`. A required context that never reports on the
 * queue's own `merge_group` ref blocks the merge queue forever — GitHub waits
 * indefinitely for a check that will never appear, rather than failing
 * loudly. `CodeQL` is GitHub default-setup, not a workflow file in this repo,
 * so it is deliberately excluded from this table.
 *
 * The mapping below is hardcoded rather than derived, on purpose: this rail
 * exists to catch a workflow file quietly losing its `merge_group` trigger
 * (as `secret-scan.yml` had, until #844), and a derived lookup would only
 * ever tell you the code agrees with itself.
 *
 * `fleet/verify` moved from `ci.yml` to its own `fleet-verify.yml` in round 3
 * of #844 (CodeQL cache-poisoning isolation — see the rail above), updated
 * here to match, or this rail would itself start failing vacuously against a
 * job that no longer exists in `ci.yml`.
 *
 * `fleet/review` is NOT in this table. It was, from #1187, until #3868 made
 * review a GitHub review; since #4145 review is a code owner's approval on
 * the last push (CODEOWNERS plus the ruleset), and no review check exists.
 */
describe('rail: every required context triggers on merge_group', () => {
  // The table pins that every required context that reports on the queue
  // keeps its trigger: a required context that cannot report stalls the queue
  // forever (#1185).
  const REQUIRED_CONTEXT_WORKFLOWS: Record<string, string> = {
    'ci-status': 'ci.yml',
    'fleet/verify': 'fleet-verify.yml',
    gitleaks: 'secret-scan.yml',
  }

  const workflowYaml = (file: string): string =>
    readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')

  /** Scoped to the workflow's own top-level `on:` block, before `jobs:` —
   *  `merge_group` also shows up in prose comments and job bodies (env vars,
   *  context field names), and this must only match the trigger itself. */
  function triggersOnMergeGroup(yaml: string): boolean {
    const onBlock = yaml.split(/\njobs:\n/)[0] ?? ''
    return /\n {2}merge_group:/.test(onBlock)
  }

  it('the mapping table itself is non-empty and covers the three workflow-produced required contexts', () => {
    expect(Object.keys(REQUIRED_CONTEXT_WORKFLOWS).sort()).toEqual(
      ['ci-status', 'fleet/verify', 'gitleaks'].sort(),
    )
  })

  for (const [context, workflowFile] of Object.entries(REQUIRED_CONTEXT_WORKFLOWS)) {
    it(`"${context}" is produced by ${workflowFile}, which triggers on merge_group`, () => {
      expect(triggersOnMergeGroup(workflowYaml(workflowFile))).toBe(true)
    })
  }
})

/**
 * The review engine's own turn/timeout budget (review.ts). #812's original
 * `DEFAULT_MAX_TURNS = 2` / `HIGH_IMPACT_MAX_TURNS = 3` (5-minute /
 * 8-minute wall clock) was sized for a THIN API CALL against a metered,
 * weekly-quota'd provider — a 20-turn/25-minute allowance was enough for one
 * review to explore the export at length rather than read the diff and file
 * list it was already handed, which burned quota faster per call than
 * moving off every-push saved per PR.
 *
 * The reviewer is now a full `claude` SESSION on a dedicated self-hosted
 * runner, on the operator's own Max subscription — the provider-quota
 * pressure that justified a 2-3-turn budget is gone, and a session that can
 * actually use its tools reviews better than one starved for turns. The
 * budget widened accordingly, and widened AGAIN at #1485 (an operator
 * decision, a straight doubling): 20 turns / 10-minute wall clock by
 * default, 40 turns / 20-minute wall clock for a high-impact diff. The case
 * behind the second raise is why the turn count moved and the wall clock did
 * not — #1485 exhausted 10 turns on TEN files (+137/-63) while a
 * 50-file/+3933 PR reached a verdict the same day, so what spends the budget
 * is exploration, not size, and 20/40 turns inside 10/20 minutes still
 * allows ~30s per turn. Pinned to the
 * actual exported numbers, not a description of them: a PR that quietly
 * raises or lowers these must fail THIS test, not just read wrong in a
 * comment.
 */
describe('rail: the reviewer gets a full session\'s budget, not a thin API call\'s', () => {
  it('caps turns at the full-session budget (20 default / 40 high-impact)', () => {
    expect(DEFAULT_MAX_TURNS).toBe(20)
    expect(HIGH_IMPACT_MAX_TURNS).toBe(40)
    // High impact always gets AT LEAST as much room as the default —
    // pinned as an inequality too, so a mutation that flips the two values
    // relative to each other still fails even if it kept both numbers
    // individually "reasonable".
    expect(HIGH_IMPACT_MAX_TURNS).toBeGreaterThanOrEqual(DEFAULT_MAX_TURNS)
  })

  it('sets the wall-clock budget to 10 minutes default / 20 minutes high-impact', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(10 * 60_000)
    expect(HIGH_IMPACT_TIMEOUT_MS).toBe(20 * 60_000)
    expect(HIGH_IMPACT_TIMEOUT_MS).toBeGreaterThanOrEqual(DEFAULT_TIMEOUT_MS)
  })
})

/**
 * #664: "a PR's changes should shape which checks matter." Before this fix,
 * every heavy ci.yml job (ios-build-test, crypto-tests, e2e, backend-bdd,
 * backend-unit, desktop-unit, android-build-test, migration-drift) ran on
 * every non-docs PR regardless of what it touched — an orchestrator-only or
 * Helm-only change spent a macOS runner on an iOS build (see the "Problem"
 * section of #664 for the real dependabot/#848/#851/#855/#857 incidents this
 * caused). The fix: one classification script
 * (.github/scripts/detect-changed-platforms.sh) computes per-platform flags
 * from the changed-file list, ci.yml's `changes` job feeds it the correct
 * diff range, and every heavy job gates on the platform(s) it actually needs.
 *
 * This rail has three parts:
 *  1. Run the classification script itself against the three scenarios the
 *     #664 PR body documents (a workflows-only change, an apps/ios/-only
 *     change, a packages/protocol/-only change) and, through it, assert
 *     which ci.yml jobs actually run vs. skip for each — the property the
 *     issue is about, not just "the script returns some string".
 *  2. Pin every gated job's job-level `if:` to its exact expected text —
 *     the mutation this exists to catch is deleting the `if:` entirely
 *     (making the job unconditional again), which part 1 alone would NOT
 *     catch for jobs whose flag happens to be true in every scenario tested.
 *  3. Confirm the `changes` job diffs against the real PR/merge-group base
 *     rather than `HEAD^`, and that all three workflows that need the path
 *     map call the same script rather than re-deriving their own copy.
 *
 * `ci-status` itself already has its own rail above (every required job
 * must report on merge_group) — that rail is about REPORTING, and is
 * satisfied equally by a job that runs and a job that is cleanly skipped.
 * This rail is about the separate property that #664 is actually for:
 * which of those two things happens for a given change.
 */
describe("rail: a PR's changes decide which ci.yml platform jobs run (#664)", () => {
  const CI_YAML_PATH = join(process.cwd(), '.github', 'workflows', 'ci.yml')
  const SCRIPT_PATH = join(process.cwd(), '.github', 'scripts', 'detect-changed-platforms.sh')

  function ciYaml(): string {
    return readFileSync(CI_YAML_PATH, 'utf8')
  }

  function workflowText(file: string): string {
    return readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')
  }

  /** Same job-block-slicing convention as the rail above — from a job's own
   *  `  <name>:` line up to (but not including) the next job at the same
   *  two-space indentation. */
  function jobBlock(text: string, name: string): string {
    const jobHeaderRe = /\n {2}([a-zA-Z0-9_-]+):\n/g
    const starts: { name: string; index: number }[] = []
    for (const m of text.matchAll(jobHeaderRe)) starts.push({ name: m[1] as string, index: m.index })
    const at = starts.findIndex((s) => s.name === name)
    if (at === -1) throw new Error(`no "${name}:" job found in ci.yml — the grep must not pass vacuously`)
    const end = at + 1 < starts.length ? starts[at + 1]?.index : text.length
    return text.slice(starts[at]?.index, end)
  }

  /** The JOB-level `if:` — same convention as the rail above (four-space
   *  indentation, before `steps:`). */
  function jobLevelIf(block: string): string {
    const beforeSteps = block.split(/\n {4}steps:\n/)[0] ?? block
    return beforeSteps.match(/\n {4}if:\s*(.+)/)?.[1] ?? ''
  }

  /** Runs the REAL classification script against a synthetic changed-file
   *  list — the exact script ci.yml's `changes` job pipes its diff into. This is what makes the
   *  scenarios below assertions about the actual shipped script, not a
   *  reimplementation of it that could drift from what CI runs. */
  function classify(files: string[]): Record<string, string> {
    const stdout = execFileSync('bash', [SCRIPT_PATH], {
      input: files.join('\n') + '\n',
      encoding: 'utf8',
    })
    const outputs: Record<string, string> = {}
    for (const line of stdout.split('\n')) {
      const eq = line.indexOf('=')
      if (eq === -1) continue
      outputs[line.slice(0, eq)] = line.slice(eq + 1)
    }
    // `revalidate` is published by ci.yml's `changes` job, not by the path
    // classifier — it answers "does this EVENT need the heavy suites at all",
    // which has nothing to do with which files changed. Default it to the
    // pull_request/merge_group answer so the path-scope cases below read as
    // pure path tests; the push case is asserted separately and explicitly.
    outputs.revalidate = 'true'
    return outputs
  }

  /** Evaluates a ci.yml job-level `if:` of the exact shape every gated job
   *  in this file uses today: empty (always runs), or one or more
   *  `needs.changes.outputs.<flag> == 'true'` terms OR'd together. Anything
   *  else throws rather than guessing — an unrecognized condition must fail
   *  loudly, not silently evaluate to "always runs" or "always skips". */
  function evalJobIf(ifExpr: string, outputs: Record<string, string>): boolean {
    if (ifExpr.trim() === '') return true

    // Recursive descent over the subset ci.yml actually uses:
    //   expr    := or
    //   or      := and ('||' and)*
    //   and     := primary ('&&' primary)*
    //   primary := '(' or ')' | term
    //   term    := needs.changes.outputs.<flag> == 'true'
    // `&&` binds tighter than `||`, matching GitHub's own precedence — which
    // is the whole reason this is a parser and not a `split('||')`. Written
    // flat, `revalidate && backend || orchestrator` means
    // `(revalidate && backend) || orchestrator`, so an orchestrator change
    // would bypass the revalidate gate entirely. That exact mistake was made
    // while writing this change and caught here.
    //
    // Anything outside the grammar still throws rather than being guessed at:
    // an unrecognized condition must fail loudly, never silently evaluate to
    // "always runs" or "always skips".
    const tokens = ifExpr.match(/\(|\)|\|\||&&|needs\.changes\.outputs\.[a-z_]+ == '[a-z]+'/g) ?? []
    if (tokens.join(' ').replace(/\s+/g, '') !== ifExpr.replace(/\s+/g, '')) {
      throw new Error(`unrecognized if: "${ifExpr}" — evalJobIf must not guess`)
    }
    let i = 0
    const peek = () => tokens[i]
    const parseOr = (): boolean => {
      let v = parseAnd()
      while (peek() === '||') { i++; v = parseAnd() || v }
      return v
    }
    const parseAnd = (): boolean => {
      let v = parsePrimary()
      while (peek() === '&&') { i++; v = parsePrimary() && v }
      return v
    }
    const parsePrimary = (): boolean => {
      if (peek() === '(') {
        i++
        const v = parseOr()
        if (tokens[i] !== ')') throw new Error(`unbalanced parens in if: "${ifExpr}"`)
        i++
        return v
      }
      const term = tokens[i++]
      const m = term?.match(/^needs\.changes\.outputs\.([a-z_]+) == '([a-z]+)'$/)
      if (!m) throw new Error(`unrecognized if: term "${term}" — evalJobIf must not guess`)
      return outputs[m[1] as string] === m[2]
    }
    const result = parseOr()
    if (i !== tokens.length) throw new Error(`trailing tokens in if: "${ifExpr}"`)
    return result
  }

  // `repo-tests` is deliberately absent: it gates on `docs_only`, not on a
  // platform flag, so "runs for this diff" is not a path question for it and
  // the scenario rows below would all have to special-case it.
  const ALL_GATED_JOBS = [
    'ios-build-test', 'android-build-test', 'android-release-logcat', 'android-e2e', 'desktop-unit',
    'desktop-rust', 'e2e', 'backend-bdd', 'backend-unit', 'backend-integration',
    'sidecar-tests', 'crypto-tests', 'migration-drift', 'ansible-validate',
    'audit', 'site-tests',
  ]

  it.each([
    [
      'a workflows-only change (not ci.yml itself)',
      ['.github/workflows/fleet-verify.yml'],
      // `audit` runs on every non-docs-only change (#3796): shipped-code advisories and
      // an expired tooling-only deadline block every merge, so any code change wakes it.
      //
      // `backend-unit` RUNS here too (#3817): its fleet-orchestrator tests read the
      // workflow files (carrier-refresh, release-*), so a diff confined to
      // `.github/workflows/` must run them. Before the narrow group's inputs were part of
      // the `orchestrator` flag it skipped, and those tests judged nothing on such a diff.
      ['audit', 'backend-unit'],
      ALL_GATED_JOBS.filter((j) => j !== 'audit' && j !== 'backend-unit'),
    ],
    [
      // `crypto-tests` RUNS here: packages/crypto/tests/envelope_aad_cross_platform.rs
      // reads apps/ios/Sources and apps/android/app/src/main, so a mobile-only
      // diff that drifts from the registry is exactly what it exists to catch.
      // It used to be listed as skipped, which pinned the #1941 gap in place.
      'an apps/ios/-only change',
      ['apps/ios/Sources/App/Foo.swift'],
      ['ios-build-test', 'crypto-tests', 'audit'],
      ALL_GATED_JOBS.filter((j) => j !== 'ios-build-test' && j !== 'crypto-tests' && j !== 'audit'),
    ],
    [
      'an apps/android/-only change (CryptoService.kt label-id table)',
      ['apps/android/app/src/main/java/org/llamenos/hotline/crypto/CryptoService.kt'],
      ['android-build-test', 'android-release-logcat', 'crypto-tests', 'audit'],
      ['ios-build-test'],
    ],
    [
      'a src/client/-only change (hub-key-manager.ts is read by the AAD cross-platform test)',
      ['src/client/lib/hub-key-manager.ts'],
      ['crypto-tests', 'audit'],
      ['ios-build-test', 'android-build-test', 'android-release-logcat', 'android-e2e'],
    ],
    [
      'a packages/protocol/-only change',
      ['packages/protocol/schemas/foo.ts'],
      ['ios-build-test', 'android-build-test', 'android-release-logcat', 'android-e2e', 'desktop-unit', 'desktop-rust', 'e2e', 'backend-bdd', 'backend-unit', 'backend-integration', 'sidecar-tests', 'crypto-tests', 'audit'],
      // `audit` used to be the one job a shared-dep change skipped (it was scoped to
      // dependency manifests). It now runs on any non-docs-only change (#3796), so it is
      // in the run list and nothing is expected to skip. `migration-drift` and
      // `ansible-validate` run too (both gate on `backend`, which a shared-dep change sets).
      [],
    ],
    [
      // Round 2 of #664's review (fleet/review on PR #862): a
      // packages/test-specs/-only change (the shared BDD feature corpus)
      // must RUN e2e and backend-bdd — not skip them. Before #664, none of
      // the platform regexes matched packages/test-specs/, so a PR that broke
      // a feature file (or added one with no matching step) merged with those
      // suites silently skipped and ci-status green.
      //
      // Android does not run its unit/build job for this file, but the backend
      // half of the shared corpus earns its bounded server-contract smoke tier.
      'a packages/test-specs/-only change, outside the mobile corpus',
      ['packages/test-specs/features/security/foo.feature'],
      ['desktop-unit', 'desktop-rust', 'e2e', 'backend-bdd', 'backend-unit', 'backend-integration', 'sidecar-tests', 'migration-drift', 'ansible-validate', 'audit', 'android-e2e'],
      // `ios-build-test` and `crypto-tests` correctly skip — iOS doesn't
      // consume packages/test-specs/ yet (ios-e2e.yml stays dispatch-only
      // pending #661) and this touches no Rust. `audit` RUNS: it wakes on any
      // non-docs-only change (#3796). Android's unit/build job skips because
      // this feature is not one Android ships; its backend smoke tier runs.
      ['ios-build-test', 'crypto-tests', 'android-build-test', 'android-release-logcat'],
    ],
    [
      // The mobile half of the same corpus DOES reach Android: ci.yml's
      // android-e2e step finds its features under
      // packages/test-specs/features/platform/mobile, and
      // apps/android/app/build.gradle.kts copies that directory into
      // androidTest assets. Deleting the android arm of the split makes this
      // row fail, so the narrowing cannot be over-applied either.
      'a packages/test-specs/ change INSIDE the mobile corpus',
      ['packages/test-specs/features/platform/mobile/hubs/hub-self-service.feature'],
      ['android-build-test', 'android-release-logcat', 'android-e2e', 'desktop-unit', 'desktop-rust', 'e2e', 'backend-bdd', 'backend-unit', 'backend-integration', 'sidecar-tests', 'migration-drift', 'ansible-validate', 'audit'],
      ['ios-build-test', 'crypto-tests'],
    ],
    [
      // The marketing site is built and tested by `site-tests` and by nothing else; a
      // site-only diff wakes that job and none of the platform suites. Its two oracles
      // outside site/ are CHANGELOG.md (read by pages/changelog.astro and a site test) and
      // ci.yml (the job's own definition).
      'a site/-only change (a docs page, a translation)',
      ['site/src/i18n/translations/common.ts', 'site/src/content/docs/en/deploy/docker.md'],
      ['site-tests'],
      ALL_GATED_JOBS.filter((j) => j !== 'site-tests'),
    ],
    [
      'a CHANGELOG.md-only change (the site renders it)',
      ['CHANGELOG.md'],
      ['site-tests'],
      ALL_GATED_JOBS.filter((j) => j !== 'site-tests'),
    ],
    [
      // PR #1284's real diff (#1170): 32 jobs ran on it, including all four
      // `e2e` shards and the E2E (Linux) chromium tier, because DESKTOP_RE's
      // blanket `tests/` prefix set `desktop` for tests/orchestrator/. The
      // fleet's own tests run in backend-unit and nowhere else.
      "PR #1284's shape (orchestrator/, tests/orchestrator/, one non-ci.yml workflow, a doc)",
      [
        '.github/workflows/fleet-verify.yml',
        'docs/superpowers/specs/2026-09-11-llamenos-fleet-orchestrator-design.md',
        'orchestrator/src/ci.ts',
        'orchestrator/src/cli.ts',
        'tests/orchestrator/ci.test.ts',
        'tests/orchestrator/guards.test.ts',
      ],
      ['backend-unit', 'audit'],
      ALL_GATED_JOBS.filter((j) => j !== 'backend-unit' && j !== 'audit'),
    ],
  ])('%s: the right ci.yml jobs run and skip', (_name, files, expectRun, expectSkip) => {
    const outputs = classify(files as string[])
    const yaml = ciYaml()
    for (const job of expectRun as string[]) {
      const runs = evalJobIf(jobLevelIf(jobBlock(yaml, job)), outputs)
      expect(runs, `expected "${job}" to RUN for ${JSON.stringify(files)}; outputs=${JSON.stringify(outputs)}`).toBe(true)
    }
    for (const job of expectSkip as string[]) {
      const runs = evalJobIf(jobLevelIf(jobBlock(yaml, job)), outputs)
      expect(runs, `expected "${job}" to SKIP for ${JSON.stringify(files)}; outputs=${JSON.stringify(outputs)}`).toBe(false)
    }
  })

  // The mutation this rail exists to catch: delete a job's `if:` entirely
  // (so it runs unconditionally again). `evalJobIf('', outputs)` always
  // returns true, which the scenario table above would NOT catch for a job
  // whose flag happens to already be true in every scenario tested — this
  // pins the exact if: text instead, independent of any scenario.
  it.each([
    ['ios-build-test', "needs.changes.outputs.revalidate == 'true' && needs.changes.outputs.ios == 'true'"],
    ['ios-e2e', "needs.changes.outputs.revalidate == 'true' && (needs.changes.outputs.ios == 'true' || needs.changes.outputs.ios_forced_full == 'true')"],
    // #3788: the Android unit tests and lint report on the PR head too, not only
    // in the merge group. Dropping `pr_gate` puts them back in the queue alone.
    ['android-build-test', "(needs.changes.outputs.revalidate == 'true' || needs.changes.outputs.pr_gate == 'true') && needs.changes.outputs.android == 'true'"],
    // The release APK scan runs on the same events and paths as android-build-test.
    ['android-release-logcat', "(needs.changes.outputs.revalidate == 'true' || needs.changes.outputs.pr_gate == 'true') && needs.changes.outputs.android == 'true'"],
    ['android-e2e', "needs.changes.outputs.revalidate == 'true' && (needs.changes.outputs.android == 'true' || needs.changes.outputs.backend == 'true' || needs.changes.outputs.android_forced_full == 'true')"],
    ['desktop-unit', "needs.changes.outputs.desktop == 'true'"],
    // #1641's four newly-wired tiers. Each ran in no workflow at all before
    // it, so the mutation that matters most here is the reverse of the usual
    // one: not "the if: was deleted" but "the job was deleted" — jobBlock()
    // throws when the job is gone, and ci-status's `needs` names all four.
    ['desktop-rust', "needs.changes.outputs.desktop == 'true'"],
    ['backend-integration', "needs.changes.outputs.backend == 'true'"],
    ['sidecar-tests', "needs.changes.outputs.backend == 'true'"],
    // The second term runs the release trust check on the knope release PR,
    // the one run where it can execute (#3077). Dropping it skips that gate
    // without failing anything. The `site` term runs the consumer routing rail
    // for site/package.json, which `docs_only` alone would miss (#3898).
    ['repo-tests', "needs.changes.outputs.docs_only != 'true' || needs.changes.outputs.site == 'true' || needs.changes.outputs.release_only == 'true'"],
    ['crypto-tests', "needs.changes.outputs.crypto == 'true'"],
    ['migration-drift', "needs.changes.outputs.backend == 'true'"],
    // #3788: as android-build-test above. Its signed-webhook step stays queue-only (#3801).
    ['backend-bdd', "(needs.changes.outputs.revalidate == 'true' || needs.changes.outputs.pr_gate == 'true') && needs.changes.outputs.backend == 'true'"],
    ['e2e', "needs.changes.outputs.revalidate == 'true' && (needs.changes.outputs.desktop == 'true' || needs.changes.outputs.backend == 'true' || needs.changes.outputs.desktop_forced_full == 'true')"],
    ['backend-unit', "needs.changes.outputs.backend == 'true' || needs.changes.outputs.orchestrator == 'true'"],
    // Deliberately NOT revalidate-gated, unlike backend-bdd and e2e: one
    // postgres service container on a hosted runner, contending for nothing
    // scarce, covering server boot and client-visible response shapes. Adding
    // `revalidate` here moves that signal out of the PR and into the serial
    // merge queue — fail this test rather than let that happen quietly (#1167).
    ['backend-integration', "needs.changes.outputs.backend == 'true'"],
    ['ansible-validate', "needs.changes.outputs.ansible == 'true' || needs.changes.outputs.backend == 'true'"],
    // Every non-docs-only change, not only manifest changes (#3796): shipped-code advisories
    // and an expired tooling-only deadline block every merge. Narrowing it back to `audit`
    // alone would let a PR with no manifest change merge past either rule.
    ['audit', "needs.changes.outputs.app == 'true' || needs.changes.outputs.audit == 'true'"],
    // Runs only for site/ (and CHANGELOG.md, and this file). `docs_only` is no substitute:
    // site/ is exempt from it so that a site change counts as "not docs-only", which
    // names no suite — before this job, no workflow ran site/'s tests at all (#3455).
    ['site-tests', "needs.changes.outputs.site == 'true'"],
  ])('"%s" carries exactly the expected job-level if: — removing it must fail this test', (job, expected) => {
    expect(jobLevelIf(jobBlock(ciYaml(), job))).toBe(expected)
  })

  /**
   * #1426: the heavy integration suites must not re-run on a `push` to main.
   *
   * main cannot move except through the merge queue, and a merge group's tree
   * IS main's next tree — the queue ran these suites against that exact commit
   * and merged because they passed. Re-running them validates nothing and, since
   * #1407 put ios-e2e on two self-hosted Mac runners, actively starves the NEXT
   * entry's gating merge_group run of the runners it needs.
   *
   * These rails pin both directions. Dropping `revalidate` from a job's `if:`
   * fails the pinned-text test above; dropping the OUTPUT, or inverting its
   * sense, fails here.
   */
  describe('the BDD corpus only wakes the platforms that can read it', () => {
    /**
     * Android's direct flag follows copyFeatureFiles' actual sources, rather
     * than the whole shared corpus. Other feature changes still earn the
     * backend smoke route, but do not run Android's unit/build job. Reverting
     * the direct-input split makes these rows fail.
     */
    it.each([
      ['packages/test-specs/features/core/call-routing.feature', false],
      ['packages/test-specs/features/admin/erasure.feature', false],
      ['packages/test-specs/features/platform/desktop/misc/setup-wizard.feature', false],
      ['packages/test-specs/features/platform/mobile/hubs/hub-self-service.feature', true],
      ['.github/actions/bootstrap-backend/action.yml', true],
    ])('%s → android=%s', (file, wantsAndroid) => {
      expect(classify([file]).android).toBe(String(wantsAndroid))
    })

    it('every BDD corpus change still wakes desktop and backend', () => {
      // The narrowing is android-only; desktop (bdd project) and backend
      // (backend-bdd project) both read the whole corpus.
      for (const f of [
        'packages/test-specs/features/core/call-routing.feature',
        'packages/test-specs/features/platform/mobile/hubs/hub-self-service.feature',
      ]) {
        const out = classify([f])
        expect(out.desktop, `${f} stopped waking desktop`).toBe('true')
        expect(out.backend, `${f} stopped waking backend`).toBe('true')
      }
    })

    it('the mobile directory the split trusts actually exists', () => {
      // A typo in the regex would silently make android=false for everything,
      // and every row above would still pass. Pin the path to the filesystem.
      expect(
        existsSync(join(process.cwd(), 'packages/test-specs/features/platform/mobile')),
        'features/platform/mobile moved — E2E_INFRA_ANDROID_RE now matches nothing and android-e2e will never run on a corpus change',
      ).toBe(true)
    })
  })

  describe('heavy suites run only where their verdict gates a merge (#1426)', () => {
    /** Heavy suites that stay in the merge queue alone: every UI e2e tier and
     *  the iOS unit tests (the Macs cannot take them yet, #3788's measurement). */
    const QUEUE_ONLY = ['e2e', 'desktop-e2e', 'android-e2e', 'ios-build-test', 'ios-e2e']
    /** Heavy suites that ALSO report on the PR head (#3788): hosted Linux, no
     *  secrets, and the two cheapest avoidable queue ejections measured. */
    const PR_AND_QUEUE = ['backend-bdd', 'android-build-test', 'android-release-logcat']
    const HEAVY = [...QUEUE_ONLY, ...PR_AND_QUEUE]
    /** Cheap, and deliberately still run on push so `ci-status` on main keeps
     *  a real signal for `docker-canary` rather than a near-vacuous one. */
    const STILL_RUNS_EVERYWHERE = ['backend-unit', 'desktop-unit', 'crypto-tests', 'migration-drift']

    /** Everything true: isolates the EVENT dimension from the PATH dimension.
     *  `event` mirrors ci.yml's `changes` outputs: `revalidate` is merge_group or
     *  workflow_dispatch, `pr_gate` is pull_request, and push is neither. */
    const allPathsTrue = (event: 'push' | 'pull_request' | 'merge_group') => ({
      revalidate: String(event === 'merge_group'), pr_gate: String(event === 'pull_request'),
      app: 'true', ios: 'true', ios_tier: 'full', ios_compile: 'true', android: 'true',
      desktop: 'true', backend: 'true', crypto: 'true', ansible: 'true',
      audit: 'true', site: 'true', orchestrator: 'true', docs_only: 'false',
    })
    const runsOn = (job: string, event: 'push' | 'pull_request' | 'merge_group') =>
      evalJobIf(jobLevelIf(jobBlock(ciYaml(), job)), allPathsTrue(event))

    it.each(HEAVY)('"%s" SKIPS on a push even with every path flag set', (job) => {
      expect(runsOn(job, 'push'), `"${job}" ran on a push, where its verdict gates nothing`).toBe(false)
    })

    it.each(QUEUE_ONLY)('"%s" SKIPS on a pull_request even with every path flag set', (job) => {
      expect(runsOn(job, 'pull_request'), `"${job}" ran on a pull_request; only ${PR_AND_QUEUE.join(', ')} are allowed to (#3788)`).toBe(false)
    })

    it.each(PR_AND_QUEUE)('"%s" RUNS on a pull_request when its paths changed (#3788)', (job) => {
      expect(runsOn(job, 'pull_request'), `"${job}" stopped reporting on the PR head, so a unit failure is first seen in the queue`).toBe(true)
    })

    it.each(HEAVY)('"%s" RUNS in the merge queue when its paths changed', (job) => {
      expect(runsOn(job, 'merge_group'), `"${job}" stopped running in the one place it actually gates a merge`).toBe(true)
    })

    it.each(PR_AND_QUEUE)('"%s" still SKIPS on a pull_request whose paths did not change it — a docs-only PR (#3788)', (job) => {
      const docsOnly = {
        ...allPathsTrue('pull_request'),
        app: 'false', ios: 'false', ios_tier: 'none', ios_compile: 'false', android: 'false', desktop: 'false',
        backend: 'false', crypto: 'false', ansible: 'false', audit: 'false', site: 'false', orchestrator: 'false', docs_only: 'true',
      }
      expect(evalJobIf(jobLevelIf(jobBlock(ciYaml(), job)), docsOnly), `"${job}" ran on a PR that changed no platform path`).toBe(false)
    })

    it.each(STILL_RUNS_EVERYWHERE)('"%s" is NOT suppressed — cheap, and keeps PRs and main a real signal', (job) => {
      expect(runsOn(job, 'push'), `"${job}" was swept into the revalidate gate; only the heavy suites belong there`).toBe(true)
    })

    it('`revalidate` is derived from the event, never from a path flag', () => {
      const block = jobBlock(ciYaml(), 'changes')
      const line = block.match(/\n {6}revalidate: (.+)/)?.[1] ?? ''
      expect(line, 'ci.yml `changes` must publish a `revalidate` output').not.toBe('')
      // merge_group is the ONLY event where a heavy suite's verdict gates
      // anything; workflow_dispatch is somebody explicitly asking for a run.
      expect(line).toContain("github.event_name == 'merge_group'")
      expect(line).toContain("github.event_name == 'workflow_dispatch'")
      // A path-derived revalidate would make it a second, redundant copy of the
      // platform map — the thing detect-changed-platforms.sh exists to prevent.
      expect(line).not.toContain('steps.filter.outputs')
    })

    // #3688: the on-demand rehearsal is a `workflow_dispatch` of this same
    // workflow, so "limited to the platforms the change detection selects" holds
    // only if no heavy suite can be selected any other way. A dispatch input, or
    // an event-name term in a suite's own gate, would be a second selector that
    // could drift from the queue's. Pinned so nobody "simplifies" the rehearsal
    // into running everything, or into choosing platforms by hand.
    it.each(HEAVY)('"%s" is selected by the change outputs alone: the dispatch run and the queue judge it identically', (job) => {
      const gate = jobLevelIf(jobBlock(ciYaml(), job))
      expect(gate, `"${job}" must not branch on the event in its own gate`).not.toContain('github.event_name')
      expect(gate, `"${job}" must not be selectable by a dispatch input`).not.toContain('inputs.')
      expect(evalJobIf(gate, { ...allPathsTrue('merge_group'), ios: 'false', android: 'false', desktop: 'false', backend: 'false' }),
        `"${job}" runs on a dispatch/queue that selected no platform`).toBe(false)
    })

    it('the dispatch trigger carries no inputs, so the platforms cannot be chosen by hand', () => {
      const on = ciYaml().slice(ciYaml().indexOf('\non:'), ciYaml().indexOf('\nconcurrency:'))
      expect(on).toMatch(/\n {2}workflow_dispatch:\n/)
      expect(on).not.toMatch(/\n {4}inputs:/)
    })

    // #3688: on a pull_request a skipped E2E job reads as green. The PR must say
    // it did NOT run, in both the coverage audit and ci-status, and a rehearsal
    // dispatch must not be reported as a deferral. Run the audit step's own
    // script rather than reading its text.
    describe('a PR says E2E did not run (#3688)', () => {
      const auditScript = (): string => {
        const block = jobBlock(ciYaml(), 'platform-suite-coverage')
        const at = block.indexOf('        run: |\n')
        if (at === -1) throw new Error('platform-suite-coverage audit step has no run block')
        return block.slice(at + '        run: |\n'.length).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n')
      }
      const audit = (env: Record<string, string>): { notRun: string; summary: string; code: number | null } => {
        const dir = tmpDir('psc-')
        try {
          const out = join(dir, 'out'), summary = join(dir, 'summary')
          writeFileSync(out, ''); writeFileSync(summary, '')
          const base = {
            IOS: 'false', IOS_COMPILE: 'false', ANDROID: 'false', DESKTOP: 'false', BACKEND: 'false', CRYPTO: 'false',
            DESKTOP_FORCED_FULL: 'false', ANDROID_FORCED_FULL: 'false', IOS_FORCED_FULL: 'false',
            R_IOS_COMPILE: 'skipped', R_IOS_BUILD: 'skipped', R_ANDROID_BUILD: 'skipped', R_ANDROID_LOGCAT: 'skipped',
            R_IOS_E2E: 'skipped', R_ANDROID_E2E: 'skipped', R_E2E: 'skipped', R_DESKTOP_E2E: 'skipped', R_BACKEND_BDD: 'skipped', R_CRYPTO: 'skipped',
          }
          const r = spawnSync('bash', ['-c', auditScript()], {
            env: { PATH: process.env.PATH ?? '', ...base, ...env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary },
            encoding: 'utf8',
          })
          const m = readFileSync(out, 'utf8').match(/^not_run=(.*)$/m)
          return { notRun: m?.[1] ?? '<no output>', summary: readFileSync(summary, 'utf8'), code: r.status }
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }

      it('names every skipped E2E suite for the selected platforms and says NOT RUN, never passed', () => {
        // The Android jobs and backend-bdd report on the PR head too (#3788),
        // so they are successes here, not deferrals: naming them as NOT RUN
        // would be a lie in the other direction.
        const r = audit({
          EVENT_NAME: 'pull_request', IOS: 'true', IOS_COMPILE: 'true', ANDROID: 'true', DESKTOP: 'true', BACKEND: 'true',
          R_IOS_COMPILE: 'success', R_ANDROID_BUILD: 'success', R_ANDROID_LOGCAT: 'success', R_BACKEND_BDD: 'success',
        })
        expect(r.code).toBe(0)
        for (const suite of ['ios-e2e', 'android-e2e', 'e2e', 'desktop-e2e']) expect(r.notRun.split(' ')).toContain(suite)
        for (const ran of ['android-build-test', 'android-release-logcat', 'backend-bdd']) expect(r.notRun.split(' ')).not.toContain(ran)
        expect(r.summary).toContain('E2E: NOT RUN on this PR')
        expect(r.summary).toContain('merge queue')
        expect(r.summary).not.toMatch(/E2E: (passed|green)/i)
      })

      it('calls a skipped PR-head suite wiring drift, not a deferral (#3788)', () => {
        const skippedPrHead: Array<Record<string, string>> = [{ ANDROID: 'true' }, { BACKEND: 'true' }]
        for (const skipped of skippedPrHead) {
          const r = audit({ EVENT_NAME: 'pull_request', ...skipped })
          expect(r.code).toBe(1)
          expect(r.summary).not.toContain('E2E: NOT RUN on this PR')
        }
      })

      it('states "not applicable" rather than staying silent when no platform with a queue-only suite is selected', () => {
        const r = audit({ EVENT_NAME: 'pull_request' })
        expect(r.code).toBe(0)
        expect(r.notRun).toBe('')
        expect(r.summary).toContain('E2E: not applicable')
      })

      it.each(['merge_group', 'workflow_dispatch'])('reports nothing as not run on %s, where the suites ran', (event) => {
        const r = audit({
          EVENT_NAME: event, IOS: 'true', ANDROID: 'true', DESKTOP: 'true', BACKEND: 'true',
          R_IOS_BUILD: 'success', R_IOS_E2E: 'success', R_ANDROID_BUILD: 'success', R_ANDROID_LOGCAT: 'success', R_ANDROID_E2E: 'success',
          R_E2E: 'success', R_DESKTOP_E2E: 'success', R_BACKEND_BDD: 'success',
        })
        expect(r.code).toBe(0)
        expect(r.notRun).toBe('')
        expect(r.summary).not.toContain('NOT RUN')
      })

      it('still fails, rather than calling it a deferral, when a suite is skipped on the queue or a dispatch', () => {
        for (const event of ['merge_group', 'workflow_dispatch']) {
          expect(audit({ EVENT_NAME: event, ANDROID: 'true' }).code, event).toBe(1)
          // A forced-full platform is a gap even when its own flag is false (#3840).
          expect(audit({ EVENT_NAME: event, DESKTOP_FORCED_FULL: 'true' }).code, `${event} forced-full`).toBe(1)
        }
      })

      it('hands the list to ci-status, whose last line then cannot read as a bare pass', () => {
        expect(jobBlock(ciYaml(), 'platform-suite-coverage')).toMatch(/outputs:\n\s+not_run: \$\{\{ steps\.audit\.outputs\.not_run \}\}/)
        const status = jobBlock(ciYaml(), 'ci-status')
        expect(status).toContain('SUITES_NOT_RUN: ${{ needs.platform-suite-coverage.outputs.not_run }}')
        const notRunBranch = status.slice(status.indexOf('if [[ -n "$SUITES_NOT_RUN" ]]'))
        expect(notRunBranch).toContain('NOT RUN (they run in the merge queue)')
        expect(notRunBranch.indexOf('exit 0')).toBeLessThan(notRunBranch.indexOf('echo "All checks passed!"'))
      })
    })

    it('`ci-status` treats a skipped job as success, so suppressing these does not fail main', () => {
      const block = jobBlock(ciYaml(), 'ci-status')
      // Without this, every push to main would fail ci-status and block
      // docker-canary — the suppression above depends on it entirely.
      // (#2446 turned the if/else into a case; the behaviour is also run, not just read, in
      // "rail: ci-status reports a cancelled job as infrastructure" below.)
      expect(block).toContain('success|skipped) ;;')
      for (const job of HEAVY) expect(block, `ci-status must still NEED "${job}"`).toContain(`check_job "${job}"`)
    })

    it('evalJobIf honours && over || — the precedence bug this change nearly shipped', () => {
      // `revalidate && backend || orchestrator` parsed left-to-right would let
      // an orchestrator-only change bypass the revalidate gate. It must not.
      const expr = "needs.changes.outputs.revalidate == 'true' && needs.changes.outputs.backend == 'true' || needs.changes.outputs.orchestrator == 'true'"
      expect(evalJobIf(expr, { revalidate: 'false', backend: 'true', orchestrator: 'true' })).toBe(true)
      expect(evalJobIf(expr, { revalidate: 'false', backend: 'true', orchestrator: 'false' })).toBe(false)
      expect(evalJobIf(expr, { revalidate: 'true', backend: 'true', orchestrator: 'false' })).toBe(true)
      // and parenthesised grouping, which is what `e2e` actually uses
      const grouped = "needs.changes.outputs.revalidate == 'true' && (needs.changes.outputs.desktop == 'true' || needs.changes.outputs.backend == 'true')"
      expect(evalJobIf(grouped, { revalidate: 'false', desktop: 'true', backend: 'true' })).toBe(false)
      expect(evalJobIf(grouped, { revalidate: 'true', desktop: 'false', backend: 'true' })).toBe(true)
      expect(evalJobIf(grouped, { revalidate: 'true', desktop: 'false', backend: 'false' })).toBe(false)
    })

    /**
   * #1428 routes some ui shards to the self-hosted Mac and the rest to GitHub.
   * WHICH classes land in a given shard is decided by `ui-tests.py shard`,
   * which packs by cost from ci-timings.json — so the routing is positional and
   * a timings change silently re-targets it.
   *
   * It already did. #1428's own comment justified sending shard 3 to the Mac
   * because SecurityUITests' PIN test takes 313s on a hosted runner, while
   * SecurityUITests actually sat in shard 2, which goes to GitHub. The routing
   * never did what it claimed, and ShiftFlowUITests then failed 3 of 3 merge
   * groups on hosted shards, blocking every iOS-touching PR.
   *
   * `--mac-shards` fixes that by confining ci-mac-shards.txt's classes to the
   * routed indices. These rails hold the two halves together: the indices
   * passed to the packer must be exactly the matrix entries routed to the Mac.
   * Changing one without the other is the silent mismatch this prevents.
   */
  describe('Mac-pinned classes land only on Mac-routed shards (#1428, #1424)', () => {
    const iosYaml = () => readFileSync(join(process.cwd(), '.github', 'workflows', 'ios-e2e.yml'), 'utf8')

    /** The shard indices the `ui` matrix routes to the self-hosted Mac. */
    function macShardsFromMatrix(): number[] {
      const m = iosYaml().match(/inputs\.tier == 'smoke'\s*\n\s*&& '(.+?)'\s*\n\s*\|\| '(.+?)'/s)
      if (m === null) throw new Error('could not find the ui matrix include expression')
      return (JSON.parse(m[2] as string) as Array<{ shard: number; host: string }>)
        .filter((e) => e.host === 'mac').map((e) => e.shard).sort((a, b) => a - b)
    }

    /** The indices actually handed to `ui-tests.py shard`. */
    function macShardsPassedToPacker(): number[] {
      const m = iosYaml().match(/--mac-shards ([0-9,]+)/)
      if (m === null) throw new Error('ios-e2e.yml does not pass --mac-shards to ui-tests.py')
      return (m[1] as string).split(',').map(Number).sort((a, b) => a - b)
    }

    it('the indices passed to the packer are exactly the matrix entries routed to the Mac', () => {
      expect(macShardsPassedToPacker()).toEqual(macShardsFromMatrix())
    })

    it('ci-mac-shards.txt names at least one class, each with its evidence', () => {
      const text = readFileSync(join(process.cwd(), 'apps', 'ios', 'Tests', 'UI', 'ci-mac-shards.txt'), 'utf8')
      const entries = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
      expect(entries.length, 'an empty pin list silently returns every class to hosted runners').toBeGreaterThan(0)
      for (const e of entries) {
        expect(e, `"${e}" must carry a comment giving the measured evidence`).toMatch(/\S\s+#\s+\S/)
      }
    })

    it('every pinned class is actually selected by the packer onto a Mac shard', () => {
      const macShards = macShardsFromMatrix()
      const text = readFileSync(join(process.cwd(), 'apps', 'ios', 'Tests', 'UI', 'ci-mac-shards.txt'), 'utf8')
      const pinned = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
        .map((l) => (l.split('#')[0] as string).trim())
      const onMac = new Set<string>()
      for (const i of macShards) {
        const out = execFileSync('python3', [
          join(process.cwd(), 'apps', 'ios', 'scripts', 'ui-tests.py'),
          'shard', '--index', String(i), '--total', '4', '--mac-shards', macShards.join(','),
        ], { encoding: 'utf8' })
        for (const line of out.split('\n')) {
          const cls = line.trim().split('/').pop()
          if (cls) onMac.add(cls)
        }
      }
      for (const cls of pinned) {
        expect(onMac.has(cls), `${cls} is pinned to the Mac but the packer did not place it on shards ${macShards}`).toBe(true)
      }
    })
  })

  /**
   * ios-e2e must not depend on the GitHub-hosted macOS pool (merge group
   * 43208716793). `ui (1)` and `ui (2)` were routed to `macos-15`, never got a
   * runner (runner_name="", steps=0) and were abandoned after ~15 minutes, while
   * `ui (0)` and `ui (3)` — queued for the self-hosted Macs at the same second —
   * waited 28 minutes and passed. `ci-status` read "ios-e2e(abandoned) produced
   * NO VERDICT" and ejected four innocent PRs. These two rails pin ios-e2e.yml's
   * own matrix shape; the repo-wide rail below is what covers every runs-on.
   */
  describe('ios-e2e depends only on the self-hosted Macs, which queue rather than abandon', () => {
    const iosYaml = () => readFileSync(join(process.cwd(), '.github', 'workflows', 'ios-e2e.yml'), 'utf8')

    /** Every `host` the build and ui matrices can produce, in both tiers. */
    function matrixHosts(): string[] {
      const text = iosYaml()
      const hosts: string[] = []
      for (const m of text.matchAll(/^\s+host: (\[.*\]|\S+)\s*$/gm)) hosts.push(m[1] as string)
      const include = text.match(/inputs\.tier == 'smoke'\s*\n\s*&& '(.+?)'\s*\n\s*\|\| '(.+?)'/s)
      if (include === null) throw new Error('could not find the ui matrix include expression')
      for (const raw of [include[1], include[2]]) {
        for (const e of JSON.parse(raw as string) as Array<{ host: string }>) hosts.push(e.host)
      }
      return hosts
    }

    it('names no hosted host in either matrix, in either tier', () => {
      const hosts = matrixHosts().join(' ')
      expect(hosts, 'a shard routed to a hosted runner is abandoned whenever GitHub\'s arm64 macOS pool is out of capacity — our own cap need not be spent (#3495)').not.toMatch(/hosted/)
      expect(matrixHosts().length, 'the host scan found nothing, so this rail proves nothing').toBeGreaterThanOrEqual(4)
    })

    it('runs the full tier on more shards than there are runners, all of them Mac shards', () => {
      const full = (iosYaml().match(/\|\| '(\[\{"shard".+?\])'\)\) \}\}/s)?.[1]) as string
      const entries = JSON.parse(full) as Array<{ shard: number; host: string }>
      expect(entries.map((e) => e.shard).sort()).toEqual([0, 1, 2, 3])
      expect(entries.every((e) => e.host === 'mac')).toBe(true)
    })
  })

  /**
   * #2544 — the same class, in every workflow. #2748's rail above read
   * ios-e2e.yml alone, and it passed while PR #2749 was BLOCKED by ci.yml's
   * `ios-compile-check` on `macos-15`: job 131373494457, labels `macos-15`,
   * created 17:45:59, cancelled 18:02:04, runner_name="", 0 steps, and
   * `ci-status`: "ios-compile-check(abandoned) produced NO VERDICT". A guard
   * narrower than the class it protects against reports safety it does not
   * provide, so this one resolves `runs-on` for EVERY job in EVERY workflow
   * (workflow-runners.ts) — literal, label list, matrix, fromJSON, expression —
   * and refuses any job it cannot resolve.
   *
   * A job may stay on a hosted macOS image only if it is listed here with the
   * reason it needs one, AND it provably cannot gate a merge: no merge-gating
   * trigger reaches it and no required check's verdict depends on it. Then an
   * abandonment is a cancelled release or scheduled run, loud in its own
   * workflow, and never a silent NO VERDICT on ci-status.
   */
  describe('no job that can gate a merge can land on a GitHub-hosted macOS image (#2544)', () => {
    const HOSTED_MACOS_ALLOWED: Record<string, string> = {
      'tauri-release.yml:build':
        'imports the Apple signing certificate into a temporary keychain and makes it the default keychain; on the shared, persistent Macs that would swap the keychain under a running ios-e2e job and leave Developer ID material on a host that executes merge-queue code from every PR',
      'mobile-release.yml:build-ios':
        'creates build.keychain, imports the iOS distribution certificate and sets it as the default keychain — the same objection as tauri-release.yml:build',
      'codeql.yml:analyze-swift':
        'a capacity decision, not a technical one: a 45-90 minute traced build that would hold one of the only two runners that gate every iOS merge; staged and non-required, it runs on schedule/workflow_dispatch only',
    }
    /** The jobs that carry a required status check (ruleset on main: ci-status, CodeQL, gitleaks, fleet/verify). */
    const REQUIRED_CARRIERS: Array<[file: string, job: string, name: string]> = [
      ['ci.yml', 'ci-status', 'ci-status'],
      ['codeql.yml', 'codeql', 'CodeQL'],
    ]
    const workflows = loadRunnerWorkflows()
    const all = resolveAll(workflows)

    it('resolves runs-on for every job in every workflow, and refuses to guess at any it cannot', () => {
      expect(all.length, 'the scan found too few jobs, so this rail proves nothing').toBeGreaterThanOrEqual(50)
      expect(all.filter((j) => j.unresolved !== undefined).map((j) => `${j.where}: ${j.unresolved}`)).toEqual([])
      // Non-vacuous: the scan must see the Mac jobs, including the two this
      // rail was written for, through a literal list AND through a matrix.
      const onMacs = all.filter((j) => j.placements.some(asksForSelfHostedMac)).map((j) => j.where)
      expect(onMacs).toEqual(expect.arrayContaining([
        'ci.yml:ios-build-test', 'ci.yml:ios-compile-check', 'ios-e2e.yml:build', 'ios-e2e.yml:ui', 'desktop-voice.yml:artifacts',
      ]))
    })

    it('every job that can resolve to a hosted macOS image is allowlisted with a reason, and no allowlist entry is stale', () => {
      const hosted = all.filter((j) => j.placements.some((p) => p.kind === 'hosted-macos'))
      const offenders = hosted.filter((j) => !(j.where in HOSTED_MACOS_ALLOWED)).map((j) =>
        `${j.where} -> ${j.placements.filter((p) => p.kind === 'hosted-macos').map((p) => (p as { image: string }).image).join(',')}`)
      expect(offenders, 'route it to [self-hosted, macOS, ARM64, ios-e2e] so it WAITS instead of being abandoned after ~15 min').toEqual([])
      for (const where of Object.keys(HOSTED_MACOS_ALLOWED)) {
        expect(hosted.map((j) => j.where), `${where} is allowlisted but no longer runs on hosted macOS — remove the exemption`).toContain(where)
      }
    })

    it('no allowlisted hosted-macOS job runs under a merge-gating event', () => {
      for (const where of Object.keys(HOSTED_MACOS_ALLOWED)) {
        const [file, job] = where.split(':') as [string, string]
        expect(jobMergeGatingEvents(file, job, workflows), `${where} can run under a merge-gating event, so its abandonment is a NO VERDICT on a PR or merge group`).toEqual([])
      }
    })

    it('no required check depends on a hosted-macOS job, through needs or a called workflow', () => {
      const hosted = new Set(all.filter((j) => j.placements.some((p) => p.kind === 'hosted-macos')).map((j) => j.where))
      for (const [file, job, name] of REQUIRED_CARRIERS) {
        const carrier = workflows.get(file)?.jobs?.[job]
        expect(carrier, `${file}:${job} is gone — this rail would check nothing`).toBeDefined()
        expect(carrier?.name ?? job).toBe(name)
        const closure = needsClosure(file, job, workflows)
        // ios-e2e.yml reached via ci.yml's `uses:` — proves the expansion works.
        if (file === 'ci.yml') expect(closure.has('ios-e2e.yml:ui'), 'the closure did not expand the called workflow').toBe(true)
        expect([...closure].filter((w) => hosted.has(w)), `${name} would read an abandoned hosted job as NO VERDICT`).toEqual([])
      }
    })

    it('every self-hosted macOS job requests only labels the two registered Macs carry', () => {
      for (const j of all) {
        for (const p of j.placements.filter(asksForSelfHostedMac)) {
          expect(isSchedulableOnMacs(p), `${j.where} asks for ${JSON.stringify((p as { labels: string[] }).labels)}; the self-hosted Macs carry only ${MAC_RUNNER_LABELS.join(',')} — it would wait forever`).toBe(true)
        }
      }
    })

    it('every job that can land on the Macs refuses a fork PR as its literal first step', () => {
      for (const j of all.filter((x) => x.placements.some(asksForSelfHostedMac))) {
        expect(firstStepIsForkGuard(workflows.get(j.file)?.jobs?.[j.job]), `${j.where} runs on a machine the operator owns without the fork-PR guard first`).toBe(true)
      }
    })

    it('the resolver sees through every runs-on shape a hosted image can hide in', () => {
      const r = (job: RawJob) => resolveJob('x.yml', 'j', job).placements.filter((p) => p.kind === 'hosted-macos')
      expect(r({ 'runs-on': 'macos-15' })).toHaveLength(1)
      expect(r({ 'runs-on': ['macos-14-large'] })).toHaveLength(1)
      expect(r({ 'runs-on': { group: 'g', labels: 'macos-latest' } })).toHaveLength(1)
      expect(r({ 'runs-on': '${{ matrix.os }}', strategy: { matrix: { os: ['ubuntu-latest', 'macos-15'] } } })).toHaveLength(1)
      expect(r({ 'runs-on': '${{ matrix.os }}', strategy: { matrix: { include: [{ os: 'macos-latest' }] } } })).toHaveLength(1)
      expect(r({ 'runs-on': '${{ matrix.os }}', strategy: { matrix: { include: `\${{ fromJSON('[{"os":"macos-15"}]') }}` } } })).toHaveLength(1)
      expect(r({ 'runs-on': "${{ matrix.host == 'mac' && fromJSON('[\"self-hosted\",\"macOS\"]') || 'macos-15' }}", strategy: { matrix: { host: ['mac'] } } })).toHaveLength(1)
      expect(r({ 'runs-on': "${{ inputs.fast && 'ubuntu-latest' || 'macos-15' }}" })).toHaveLength(1)
      // GitHub's Xcode-named images (GA 2026-10-15) are the same hosted arm64
      // macOS pool under a name that does not start with `macos-` (#3495).
      expect(r({ 'runs-on': 'xcode-27' }), 'xcode-27 is a hosted macOS image').toHaveLength(1)
      expect(r({ 'runs-on': ['xcode-27-xlarge'] }), 'xcode-27-xlarge is a hosted macOS image').toHaveLength(1)
      expect(r({ 'runs-on': "${{ matrix.host == 'mac' && fromJSON('[\"self-hosted\",\"macOS\"]') || 'xcode-27' }}", strategy: { matrix: { host: ['mac'] } } })).toHaveLength(1)
      expect(r({ 'runs-on': [ 'self-hosted', 'macOS', 'ARM64', 'ios-e2e' ] })).toHaveLength(0)
      expect(resolveJob('x.yml', 'j', { 'runs-on': '${{ inputs.runner }}' }).unresolved, 'an unresolvable runs-on must be refused, not passed').toBeDefined()
    })
  })

  it('evalJobIf still refuses to guess at a condition outside its grammar', () => {
      expect(() => evalJobIf("github.ref == 'refs/heads/main'", {})).toThrow(/must not guess/)
      expect(() => evalJobIf("!cancelled() && needs.changes.outputs.ios == 'true'", {})).toThrow(/must not guess/)
    })
  })

  /**
   * Round 2 of #664's own review (fleet/review on PR #862): "the new path
   * map omits inputs that decide real checks." The scenario table above
   * only exercises three specific diffs — a path could be missing from the
   * map and still pass every scenario there, as long as none of the three
   * happened to touch it. This rail is narrower and more direct: for every
   * (job, file) pair below, that exact file is the ONLY change, and the
   * job must run. Each pair names a file a real PR would plausibly touch on
   * its own — a migration, a BDD feature, a step definition, the server
   * entry point, the Playwright config, the shared bootstrap action — and
   * pins it to the job whose verdict it can silently invalidate if skipped.
   * Removing any one of these paths from its regex in
   * detect-changed-platforms.sh makes the corresponding row fail.
   */
  it.each([
    ['migration-drift', 'drizzle.config.ts'],
    ['migration-drift', 'drizzle/migrations/0001_add_foo/migration.sql'],
    ['backend-bdd', 'drizzle.config.ts'],
    ['backend-bdd', 'tests/steps/backend/foo.steps.ts'],
    ['backend-bdd', 'packages/test-specs/features/security/foo.feature'],
    ['backend-bdd', 'src/server/index.ts'],
    ['backend-bdd', '.github/actions/bootstrap-backend/action.yml'],
    ['e2e', 'playwright.config.ts'],
    ['e2e', 'packages/test-specs/features/security/foo.feature'],
    ['e2e', 'src/server/index.ts'],
    ['android-e2e', 'packages/test-specs/features/platform/mobile/foo.feature'],
    ['android-e2e', '.github/actions/bootstrap-backend/action.yml'],
  ])('"%s" runs when its own input "%s" changes alone', (job, file) => {
    const outputs = classify([file])
    const runs = evalJobIf(jobLevelIf(jobBlock(ciYaml(), job)), outputs)
    expect(runs, `expected "${job}" to RUN when only "${file}" changes; outputs=${JSON.stringify(outputs)}`).toBe(true)
  })

  /**
   * #1170: the NEGATIVE direction. The rails above prove a job runs when its
   * own input changes; nothing proved a job does NOT run when only something it
   * cannot observe changes. That gap let DESKTOP_RE's blanket `tests/` prefix
   * send every orchestrator-only PR through four `e2e` shards and E2E (Linux)
   * — five Docker Compose stacks for a change no Playwright project loads.
   *
   * Every job gated on `desktop`, all three now in ci.yml: `e2e`
   * (bootstrap + bdd projects, sharded x4), `desktop-e2e` (bootstrap +
   * chromium projects, reported as `E2E (Linux)`) and `desktop-unit`. The two
   * e2e tiers also run on `backend`: they drive the app against a PR-built
   * server. `desktop-e2e` arrived here from the standalone desktop-e2e.yml
   * workflow, which this file's gate-equality rail below used to compare
   * across two files and now pins inside one.
   */
  const DESKTOP_GATED: Array<[string, string]> = [
    ['ci.yml', 'e2e'],
    ['ci.yml', 'desktop-e2e'],
    ['ci.yml', 'desktop-unit'],
  ]

  /** The flags a workflow's `changes` job actually exports, or `undefined`
   *  for a workflow that has no `changes` job at all (ios-e2e.yml, since
   *  #1420/#1428 removed its own filter). A job can only observe the
   *  declared flags: `needs.changes.outputs.<flag>` for any other flag is ''
   *  at runtime, even when the script printed `<flag>=true`. */
  function declaredOutputs(text: string): Set<string> | undefined {
    if (!/\n {2}changes:\n/.test(text)) return undefined
    const block = jobBlock(text, 'changes')
    const outputsBlock = block.match(/\n {4}outputs:\n((?: {6}.*\n| *#.*\n)+)/)?.[1] ?? ''
    return new Set([...outputsBlock.matchAll(/^ {6}([a-z_]+):/gm)].map((m) => m[1] as string))
  }

  /** Evaluates `job` in `file` the way Actions does: against only the flags
   *  that workflow's `changes` job declares, not everything the script printed. */
  function runsIn(file: string, job: string, outputs: Record<string, string>): boolean {
    const text = workflowText(file)
    const declared = declaredOutputs(text)
    if (declared === undefined) throw new Error(`${file} has no "changes" job — runsIn cannot model its gate`)
    const visible = Object.fromEntries(Object.entries(outputs).filter(([k]) => declared.has(k)))
    return evalJobIf(jobLevelIf(jobBlock(text, job)), visible)
  }

  it.each([
    ['tests/orchestrator/guards.test.ts'],
    ['tests/live/telephony.spec.ts'],
    ['tests/load/burst.js'],
    ['tests/iso-builder/build-iso.bats'],
    ['tests/eslint/no-inline-api-shape.test.ts'],
  ])('"%s" alone runs no desktop-gated job — no Playwright project or desktop-unit loads it', (file) => {
    const outputs = classify([file])
    for (const [wf, job] of DESKTOP_GATED) {
      expect(runsIn(wf, job, outputs), `${wf} "${job}" ran for ${file}; outputs=${JSON.stringify(outputs)}`).toBe(false)
    }
  })

  // The other half of the same carve-out: DESKTOP_EXCLUDE_RE is an exclude
  // list precisely so it cannot swallow real e2e input. Widening it to all of
  // tests/, or to any of these, must fail here.
  it.each([
    ['tests/steps/fixtures.ts'],
    ['tests/steps/auth/login.steps.ts'],
    ['tests/mocks/tauri-core.ts'],
    ['tests/pages/index.ts'],
    ['tests/fixtures/auth.ts'],
    ['tests/helpers/relay-capture.ts'],
    ['tests/e2e/recovery-group.spec.ts'],
    ['tests/smoke.spec.ts'],
    ['tests/bootstrap.spec.ts'],
    ['tests/global-setup.ts'],
    ['tests/desktop/specs/launch.wdio.ts'],
  ])('"%s" alone still runs every desktop-gated job', (file) => {
    const outputs = classify([file])
    for (const [wf, job] of DESKTOP_GATED) {
      expect(runsIn(wf, job, outputs), `${wf} "${job}" skipped for ${file}; outputs=${JSON.stringify(outputs)}`).toBe(true)
    }
  })

  /**
   * The script's own comment names the evidence for each carved-out directory.
   * This makes that evidence load-bearing: a directory stays excluded only while
   * Playwright's chromium project ignores every spec/test file in it, no path in
   * playwright.config.ts points into it, and nothing an e2e run loads imports
   * from it. Change any of those and this fails, rather than the exclusion
   * silently hiding a directory that became e2e.
   */
  it('every directory DESKTOP_EXCLUDE_RE carves out of tests/ is one no Playwright project collects and no e2e code imports', () => {
    const listed = readFileSync(SCRIPT_PATH, 'utf8').match(/^DESKTOP_EXCLUDE_RE='\^tests\/\(([a-z0-9|-]+)\)\/'$/m)?.[1]
    expect(listed, 'DESKTOP_EXCLUDE_RE is no longer a single ^tests/(a|b|…)/ alternation — this rail cannot read it').toBeDefined()
    const prefixes = (listed as string).split('|').map((d) => `tests/${d}/`)

    const pw = readFileSync(join(process.cwd(), 'playwright.config.ts'), 'utf8')
    const chromiumIgnore = pw.match(/name: "chromium",[\s\S]*?testIgnore: \[([^\]]*)\]/)?.[1]
    expect(chromiumIgnore, 'playwright.config.ts has no chromium testIgnore to check against').toBeDefined()
    const ignored = [...(chromiumIgnore as string).matchAll(/"([^"]+)"/g)].map((m) => m[1] as string)
    // Step globs, feature roots, globalSetup — every tests/ path the config loads.
    const configPaths = [...pw.matchAll(/["'`](?:\.\/)?(tests\/[^"'`]*)["'`]/g)].map((m) => m[1] as string)
    expect(configPaths.length, 'found no tests/ paths in playwright.config.ts — this rail would pass vacuously').toBeGreaterThan(0)

    const files = trackedFiles()
    for (const prefix of prefixes) {
      const dir = prefix.slice('tests/'.length, -1)
      const under = files.filter((f) => f.startsWith(prefix))
      expect(under.length, `${prefix} tracks no files — a stale exclusion; drop it from DESKTOP_EXCLUDE_RE`).toBeGreaterThan(0)
      // Playwright's default testMatch, which the chromium project keeps.
      for (const f of under.filter((x) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(x))) {
        const isIgnored = ignored.includes(`**/${dir}/**`) || (/\.test\.ts$/.test(f) && ignored.includes('**/*.test.ts'))
        expect(isIgnored, `${f} is collected by Playwright's chromium project (E2E (Linux)) — ${prefix} is e2e and must not be excluded`).toBe(true)
      }
      for (const p of configPaths) {
        expect(p.startsWith(prefix), `playwright.config.ts loads "${p}" — ${prefix} is e2e and must not be excluded`).toBe(false)
      }
    }

    // What an e2e run loads: the rest of tests/, the app under test, and the
    // configs that assemble them (vite.config.ts aliases tests/mocks/ in).
    const e2eSources = files
      .filter((f) => /\.(ts|tsx|js|mjs)$/.test(f) && (f.startsWith('tests/') || f.startsWith('src/')))
      .filter((f) => !prefixes.some((p) => f.startsWith(p)))
      .concat(['playwright.config.ts', 'vite.config.ts'])
    expect(e2eSources.length).toBeGreaterThan(100)
    for (const src of e2eSources) {
      const text = readFileSync(join(process.cwd(), src), 'utf8')
      const specifiers = [...text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'`]([^"'`]+)["'`]/g)].map((m) => m[1] as string)
      for (const spec of specifiers) {
        const target = spec.startsWith('.') ? posix.normalize(posix.join(posix.dirname(src), spec)) : spec
        for (const prefix of prefixes) {
          expect(`${target}/`.startsWith(prefix), `${src} imports "${spec}" from ${prefix} — an e2e run loads it`).toBe(false)
        }
      }
      for (const prefix of prefixes) {
        expect(new RegExp(`["'\`](?:\\./)?${prefix}`).test(text), `${src} names a path under ${prefix} — an e2e run loads it`).toBe(false)
      }
    }
  })

  // vitest files map to the one job that loads them, not to SHARED_DEPS_RE's
  // whole matrix. Derived from ci.yml, not listed here: whatever config a job
  // passes to `--config`, and whatever that config lists in `setupFiles`, must
  // run that job when changed alone — and must not run a platform that never
  // loads a vitest file.
  it('every vitest config a ci.yml job runs, and each of its setupFiles, runs that job when changed alone — and no iOS/Android-build/crypto job', () => {
    const yaml = ciYaml()
    const pkgScripts: Record<string, string> =
      JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).scripts ?? {}

    // A job need not spell `--config` out on the command line.
    // `backend-integration` runs `bun scripts/test-worker-integration.ts`, which
    // passes the config as separate argv entries so it can assert afterwards that
    // the suite actually ran (#1167). So a job's configs are resolved from three
    // places: the literal flag, any scripts/ file the job EXECUTES, and any
    // `bun run <script>` resolved through package.json (which may itself name a
    // scripts/ file). Without this the rail goes blind precisely when a job stops
    // naming the flag inline.
    const configsNamedIn = (text: string): string[] =>
      [...stripComments(text).matchAll(/(vitest\.[a-z0-9-]+\.config\.ts)/g)].map((m) => m[1] as string)

    const configsInScriptsNamedBy = (text: string): string[] => {
      const out: string[] = []
      for (const m of text.matchAll(/(scripts\/[A-Za-z0-9._/-]+\.(?:ts|sh))/g)) {
        const file = join(process.cwd(), m[1] as string)
        if (existsSync(file)) out.push(...configsNamedIn(readFileSync(file, 'utf8')))
      }
      return out
    }

    // Comment lines are stripped before matching, in the workflow AND in any
    // script it runs. A comment that merely DESCRIBES the command
    // ("# Runs `vitest run --config vitest.x.config.ts`") otherwise satisfies
    // this rail on its own: replacing the real step with `run: echo skipped`
    // left the pin green, which is the same class of false-green the rail
    // exists to prevent.
    const stripComments = (text: string): string =>
      text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')

    const bound: Array<[string, string]> = []
    for (const job of ALL_GATED_JOBS) {
      const block = stripComments(jobBlock(yaml, job))
      const seen = new Set<string>()
      for (const m of block.matchAll(/--config\s+(vitest\.[a-z0-9-]+\.config\.ts)/g)) seen.add(m[1] as string)
      for (const c of configsInScriptsNamedBy(block)) seen.add(c)
      for (const m of block.matchAll(/bun run ([A-Za-z0-9:_-]+)/g)) {
        const cmd = pkgScripts[m[1] as string]
        if (!cmd) continue
        for (const c of configsNamedIn(cmd)) seen.add(c)
        for (const c of configsInScriptsNamedBy(cmd)) seen.add(c)
      }
      for (const c of seen) bound.push([job, c])
    }
    // Pinned so a renamed job or a moved step cannot make the loop vacuous.
    expect(bound).toEqual(expect.arrayContaining([
      ['backend-unit', 'vitest.unit.config.ts'],
      ['backend-unit', 'vitest.orchestrator.config.ts'],
      ['desktop-unit', 'vitest.desktop.config.ts'],
      ['backend-integration', 'vitest.integration.config.ts'],
    ]))
    for (const [job, config] of bound) {
      const setupList = readFileSync(join(process.cwd(), config), 'utf8').match(/setupFiles:\s*\[([^\]]*)\]/)?.[1] ?? ''
      const setups = [...setupList.matchAll(/["']([^"']+)["']/g)].map((m) => (m[1] as string).replace(/^\.\//, ''))
      for (const file of [config, ...setups]) {
        const outputs = classify([file])
        expect(evalJobIf(jobLevelIf(jobBlock(yaml, job)), outputs),
          `"${job}" loads ${file} but does not run when it changes alone; outputs=${JSON.stringify(outputs)}`).toBe(true)
        for (const other of ['ios-build-test', 'android-build-test', 'crypto-tests']) {
          expect(evalJobIf(jobLevelIf(jobBlock(yaml, other)), outputs),
            `"${other}" never loads ${file} but runs when it changes alone; outputs=${JSON.stringify(outputs)}`).toBe(false)
        }
        const androidSmoke = evalJobIf(jobLevelIf(jobBlock(yaml, 'android-e2e')), outputs)
        expect(androidSmoke).toBe(outputs['android_tier'] === 'smoke')
        if (androidSmoke) expect(outputs['android_tier']).toBe('smoke')
      }
    }
  })

  it.each([['vitest.newsuite.config.ts'], ['vitest.newsuite.setup.ts']])(
    'an unrecognised vitest file "%s" still runs every platform — the carve-out is a named list, never a prefix',
    (file) => {
      const outputs = classify([file])
      for (const flag of ['ios', 'android', 'desktop', 'backend', 'crypto']) {
        expect(outputs[flag], `${flag} for ${file}; outputs=${JSON.stringify(outputs)}`).toBe('true')
      }
    },
  )

  // ci-status reads `skipped` as success, so crypto-tests vanishing from a diff
  // that set the crypto flag would stay green. platform-suite-coverage is the
  // job that turns that skip fatal (#1941, #1954) — but only if it can SEE the
  // result, which needs both the `needs` edge and the check.
  it('platform-suite-coverage needs crypto-tests and fails when it is skipped with the crypto flag set', () => {
    const block = jobBlock(ciYaml(), 'platform-suite-coverage')
    expect(block).toMatch(/needs:\s*\[[^\]]*\bcrypto-tests\b[^\]]*\]/)
    expect(block).toContain('CRYPTO: ${{ needs.changes.outputs.crypto }}')
    expect(block).toContain('R_CRYPTO: ${{ needs.crypto-tests.result }}')
    expect(block).toContain('if [ "$CRYPTO" = "true" ] && [ "$R_CRYPTO" = "skipped" ]; then gap="$gap crypto-tests"; fi')
  })

  // The two e2e tiers both run Playwright against a backend built from the PR
  // (`bootstrap-backend` runs `up --build`) and both are heavy, so they carry
  // ONE gate between them. They used to live in two workflows under two
  // different gates: `e2e` here gained the `revalidate` term and became
  // queue-only, while `E2E (Linux)` sat in desktop-e2e.yml gated on `desktop`
  // alone and ran on every desktop-touching PR. Nothing could see the drift,
  // because nothing compared the two files. `desktop-e2e` is now that job, in
  // this file, and this pins the gates character-identical in both
  // directions: dropping `revalidate` from either, dropping either path term,
  // or deleting an `if:` outright must fail here.
  const E2E_GATE = "needs.changes.outputs.revalidate == 'true' && (needs.changes.outputs.desktop == 'true' || needs.changes.outputs.backend == 'true' || needs.changes.outputs.desktop_forced_full == 'true')"

  it.each([['e2e'], ['desktop-e2e']])('ci.yml "%s" carries exactly the shared e2e gate — changing either term must fail this test', (job) => {
    expect(jobLevelIf(jobBlock(ciYaml(), job))).toBe(E2E_GATE)
  })

  it('both e2e tiers are governed by the same gate, and no e2e tier runs on pull_request', () => {
    expect(jobLevelIf(jobBlock(ciYaml(), 'desktop-e2e'))).toBe(jobLevelIf(jobBlock(ciYaml(), 'e2e')))
    // The property the `revalidate` term exists for, asserted rather than
    // read off the text: on a `pull_request` event neither tier runs, even
    // with every path flag on.
    const everyPath = { revalidate: 'false', desktop: 'true', backend: 'true' }
    for (const job of ['e2e', 'desktop-e2e']) {
      expect(evalJobIf(jobLevelIf(jobBlock(ciYaml(), job)), everyPath), `${job} runs on pull_request`).toBe(false)
    }
  })

  // The consolidation's failure mode is losing a surface while calling the
  // job "moved". These two tiers partition the Playwright projects: `e2e`
  // runs bdd sharded x4, `desktop-e2e` runs chromium in one job. Neither
  // covers the other's specs, and `desktop-e2e` keeps the matrix it arrived
  // with — `os_label` included, so the check still reports as `E2E (Linux)`
  // and re-adding an OS is an added row rather than a rewritten job.
  it('the two e2e tiers still partition the Playwright projects, with the shard count and the OS matrix intact', () => {
    const e2e = jobBlock(ciYaml(), 'e2e')
    const chromium = jobBlock(ciYaml(), 'desktop-e2e')

    expect(e2e, '`e2e` must still run the bdd projects, sharded').toContain('--project=bootstrap --project=bdd --shard=${{ matrix.shard }}/${{ strategy.job-total }}')
    expect(e2e.match(/\n {8}shard: \[([0-9, ]+)\]/)?.[1], '`e2e` shard count changed').toBe('1, 2, 3, 4')
    expect(e2e, '`e2e` must not absorb the chromium project').not.toContain('--project=chromium')

    expect(chromium, '`desktop-e2e` must still run the chromium project').toContain('--project=bootstrap --project=chromium')
    expect(chromium, '`desktop-e2e` must not absorb the bdd project').not.toContain('--project=bdd')

    // The matrix, by value: every os_label present must stay present.
    const labels = [...chromium.matchAll(/^ {12}os_label: (.+)$/gm)].map((m) => (m[1] as string).trim())
    expect(labels, 'an os_label disappeared from the desktop-e2e matrix — that is lost coverage, not a simplification').toEqual(['Linux'])
    expect(chromium, 'the check must keep reporting as `E2E (<os_label>)`').toContain('name: E2E (${{ matrix.os_label }})')
    expect(chromium.match(/\n {4}timeout-minutes: (.+)/)?.[1], '`desktop-e2e` timeout changed')
      .toBe("${{ needs.changes.outputs.desktop_tier == 'smoke' && 18 || 45 }}")

    // It consumes `build`'s artifact rather than building its own — the
    // second `build` job desktop-e2e.yml carried is gone, and the artifact
    // name both sides agree on is the contract.
    expect(jobBlock(ciYaml(), 'build')).toContain('name: app-build')
    expect(chromium).toContain('name: app-build')
    expect(chromium.match(/\n {4}needs: (.+)/)?.[1]).toBe('[changes, build, backend-images]')
  })

  // desktop-e2e.yml is gone: its chromium tier moved into ci.yml above. The
  // consolidation is the fix for (b) below — there is no longer a second
  // workflow file whose edits could skip the jobs it defines — so this pins
  // the file's absence rather than leaving a dead rail that reads as green.
  it('desktop-e2e.yml no longer exists — its tier is ci.yml\'s `desktop-e2e` job', () => {
    expect(trackedFiles()).not.toContain('.github/workflows/desktop-e2e.yml')
    expect(jobBlock(ciYaml(), 'desktop-e2e')).toContain('--project=bootstrap --project=chromium')
  })

  // `desktop-e2e` is only a real gate if `ci-status` fails on it. desktop-e2e.yml
  // was never a required check and nothing aggregated it; folding it in here is
  // what makes a chromium failure block the merge (the #664 follow-up).
  it('ci-status needs `desktop-e2e` and fails on it', () => {
    const block = jobBlock(ciYaml(), 'ci-status')
    expect(block).toMatch(/\n {4}needs: \[[^\]]*\bdesktop-e2e\b[^\]]*\]/)
    expect(block).toContain('check_job "desktop-e2e" "${{ needs.desktop-e2e.result }}"')
  })

  /**
   * The same property as the ci.yml table above, for jobs in any workflow —
   * evaluated through `runsIn`, so a flag the workflow's `changes` job never
   * exports reads as '' exactly as it does on a runner.
   *  (a) a server-only change runs the chromium tier — #1160 changed only
   *      apps/worker/** and src/server/index.ts and E2E (Linux) skipped while
   *      ci.yml's `e2e` ran;
   *  (b) editing the workflow that defines a job runs that job — #910 changed
   *      only desktop-e2e.yml and merged without ever running them. ci.yml is
   *      in SHARED_DEPS_RE, so with the job living here this holds by
   *      construction;
   *  (c) a .claude/agents/** change runs backend-unit, where the fleet tests
   *      that parse the agent fragments live — #981 changed only
   *      .claude/agents/*.md and backend-unit skipped.
   */
  it.each([
    ['ci.yml', 'desktop-e2e', 'apps/worker/app.ts'],
    ['ci.yml', 'desktop-e2e', 'src/server/index.ts'],
    ['ci.yml', 'desktop-e2e', '.github/workflows/ci.yml'],
    ['ci.yml', 'e2e', '.github/workflows/ci.yml'],
    ['ci.yml', 'backend-unit', '.claude/agents/fragments/backend-supervisor.md.source'],
    ['ci.yml', 'backend-unit', '.claude/agents/backend-supervisor.md'],
    ['ci.yml', 'backend-unit', '.claude/agents/build-agents.sh'],
  ])('%s "%s" runs when "%s" changes alone', (wf, job, file) => {
    const outputs = classify([file])
    expect(runsIn(wf, job, outputs), `expected ${wf} "${job}" to RUN when only "${file}" changes; outputs=${JSON.stringify(outputs)}`).toBe(true)
  })

  // (c)'s mechanism, stated directly: an agents change is fleet input, so it
  // sets `orchestrator`. `docs_only` deliberately stays true for the .md files
  // — its one consumer, crypto-guardrails, cannot observe them — so the job
  // decision rests on `orchestrator` alone and must not regress to "no flag".
  it.each([
    ['.claude/agents/fragments/backend-supervisor.md.source'],
    ['.claude/agents/backend-supervisor.md'],
  ])('"%s" alone sets orchestrator', (file) => {
    expect(classify([file]).orchestrator, file).toBe('true')
  })

  // An `if:` that names a flag its own `changes` job does not export compares
  // '' to 'true' and skips forever, while every script-level check stays green.
  // desktop-e2e.yml exported only `desktop`, so gating it on `backend` alone
  // would have shipped as a silent no-op — the near-miss this rail is for.
  //
  // The workflow list is DERIVED, not written down: every workflow that
  // references `needs.changes.outputs.*` must have a `changes` job declaring
  // every flag it names. A workflow with no such reference (ios-e2e.yml today
  // — #1420/#1428 removed its filter, so ci.yml gates the `uses:` call
  // instead) has nothing to check and is correctly out of scope, while one
  // that GAINS a reference is pulled in automatically.
  it('every needs.changes.outputs.* flag any workflow references is declared by that workflow\'s changes job', () => {
    const dir = join(process.cwd(), '.github', 'workflows')
    const gated = readdirSync(dir)
      .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
      .map((f) => [f, workflowText(f)] as const)
      .filter(([, text]) => /needs\.changes\.outputs\./.test(text))
    // ci.yml is the one workflow that must always be in this set; if the
    // derivation ever returns nothing, the rail would pass vacuously.
    expect(gated.map(([f]) => f), 'no workflow references needs.changes.outputs.* — this rail would pass vacuously').toContain('ci.yml')
    for (const [wf, text] of gated) {
      const declared = declaredOutputs(text)
      expect(declared, `${wf} gates on needs.changes.outputs.* but has no "changes" job to declare them`).toBeDefined()
      expect((declared as Set<string>).size, `${wf}: its changes job declares no outputs`).toBeGreaterThan(0)
      const referenced = new Set([...text.matchAll(/needs\.changes\.outputs\.([a-z_]+)/g)].map((m) => m[1] as string))
      expect(referenced.size).toBeGreaterThan(0)
      for (const flag of referenced) {
        expect((declared as Set<string>).has(flag), `${wf} gates on needs.changes.outputs.${flag}, which its changes job never exports`).toBe(true)
      }
    }
  })

  it('the changes job diffs against the PR base and the QUEUE TARGET, not HEAD^ and not the group base', () => {
    const block = jobBlock(ciYaml(), 'changes')
    expect(block).toContain('github.event.pull_request.base.sha')
    // #1594: `merge_group.base_sha` is the PREVIOUS queue entry's head, so
    // for any entry but the first it already contains the earlier entries'
    // files — and platform detection against it filters away the suites
    // those files require while the group still lands them. The right base
    // is the branch the group lands ON (`base_ref`). This assertion is the
    // inverse of what it used to say, deliberately: it used to require the
    // defect.
    expect(block).toContain('github.event.merge_group.base_ref')
    expect(block, 'the changes job must not diff platform scope against the group base')
      .not.toContain('github.event.merge_group.base_sha }}')
    // `lint` is the opposite case and keeps base_sha: eslint's verdict is
    // per file, so every entry's own group lints exactly its own files.
    expect(jobBlock(ciYaml(), 'lint')).toContain('github.event.merge_group.base_sha')
  })

  // #664's original point: ONE copy of the path map. It used to be stated as
  // "each of these three workflows calls the script", which three workflows
  // satisfied with a comment mentioning the filename. Both of the other two
  // have since lost their own `changes` job — ios-e2e.yml to #1420/#1428,
  // desktop-e2e.yml to the consolidation above — so the property worth
  // pinning is the stronger one: the classifier is only ever EXECUTED, never
  // re-derived. ci.yml is its owner; main-canary.yml's `gate` job (#3799) is the
  // one other caller, because "skip the scheduled canary when nothing the
  // queue's desktop scope covers has changed" is the same question and must not
  // get its own path list (its old `paths-ignore` was exactly that second copy,
  // and had drifted: it ran on CI-tooling-only pushes the queue skips). A third
  // caller, or any copy of the map, fails here.
  it('only ci.yml and the main-canary gate execute the shared classification script — no second copy of the path map', () => {
    const dir = join(process.cwd(), '.github', 'workflows')
    // readdirSync order is filesystem-defined (main-canary.yml can precede ci.yml), so sort before comparing.
    const callers = readdirSync(dir)
      .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
      .filter((f) => /bash \.github\/scripts\/detect-changed-platforms\.sh/.test(workflowText(f)))
      .sort()
    expect(callers).toEqual(['ci.yml', 'main-canary.yml'])
  })

  /**
   * The iOS TIER (#1225 made ios-e2e a required check; the tier landed after).
   * `ios` stays a blast-radius flag — true for every SHARED_DEPS_RE hit — and
   * the tier only decides HOW MUCH of the suite runs. These rails exist because
   * the failure mode is silent: a tier that wrongly says `smoke`, or a default
   * that resolves to `smoke`, shrinks a merge gate without turning it red.
   */
  it.each([
    ['apps/ios/Sources/App.swift', 'full'],
    ['apps/ios/Tests/UI/AuthFlowUITests.swift', 'full'],
    ['packages/crypto/src/lib.rs', 'full'],
    ['packages/protocol/schemas/foo.ts', 'full'],
    ['packages/i18n/locales/en.json', 'full'],
    ['.github/workflows/ci.yml', 'full'],
    ['.github/workflows/ios-e2e.yml', 'full'],
    ['.github/scripts/detect-changed-platforms.sh', 'full'],
    ['.github/actions/setup-bun/install.sh', 'full'],
    ['.github/actions/setup-bun/action.yml', 'full'],
    // The other actions the Mac jobs use are not where the Bun pin lives.
    ['.github/actions/bun-install/action.yml', 'smoke'],
    // Shared scripts/ files (the server image's migrator, and anything the
    // classifier has not been told about) reach iOS; tooling does not (#3888).
    ['scripts/run-migrations.ts', 'smoke'],
    ['scripts/a-new-script.sh', 'smoke'],
    ['scripts/supervisors.sh', 'none'],
    ['package.json', 'smoke'],
    ['tsconfig.json', 'smoke'],
    ['vitest.newsuite.config.ts', 'smoke'],
    ['vitest.orchestrator.config.ts', 'none'],
    ['apps/worker/routes/foo.ts', 'none'],
    ['README.md', 'none'],
  ])('"%s" alone earns iOS tier "%s"', (file, tier) => {
    const outputs = classify([file as string])
    expect(outputs['ios_tier'], `outputs=${JSON.stringify(outputs)}`).toBe(tier)
    // The tier never contradicts the flag the job's `if:` actually gates on.
    expect(outputs['ios']).toBe(tier === 'none' ? 'false' : 'true')
  })

  // #4111 moved the Bun pin out of ci.yml's and ios-e2e.yml's `env:` into the
  // pinned action. A bump used to edit those two files; it must still schedule
  // exactly what it did then, every flag, not only the iOS tier.
  it.each(['install.sh', 'action.yml'])('a change to the pinned Bun %s earns every flag an unclassified ci.yml change earns', (file) => {
    const pin = `.github/actions/setup-bun/${file}`
    expect(classify([pin])).toEqual(classify(['.github/workflows/ci.yml']))
    expect(classify([pin, '.mise.toml'])).toEqual(
      classify(['.github/workflows/ci.yml', '.github/workflows/ios-e2e.yml', '.mise.toml']),
    )
  })

  it('a full-tier file anywhere in the diff wins over smoke-tier files', () => {
    expect(classify(['scripts/run-migrations.ts', 'apps/ios/Sources/App.swift'])['ios_tier']).toBe('full')
    expect(classify(['apps/ios/Sources/App.swift', 'scripts/run-migrations.ts'])['ios_tier']).toBe('full')
  })

  it('ci.yml hands ios-e2e.yml the tier the script chose, and gates on `ios`, not on the tier', () => {
    const block = jobBlock(ciYaml(), 'ios-e2e')
    expect(block, 'ci.yml does not pass ios_tier through').toContain('needs.changes.outputs.ios_tier')
    expect(jobLevelIf(block), 'ios-e2e must run whenever iOS is reachable at all')
      .toContain("needs.changes.outputs.ios == 'true'")
  })

  it('ios-e2e.yml defaults its tier to full — an unset or unknown tier must never narrow the gate', () => {
    const yaml = readFileSync(join(process.cwd(), '.github', 'workflows', 'ios-e2e.yml'), 'utf8')
    // Assert the default on the `workflow_call` input SPECIFICALLY — that is
    // the one ci.yml uses. A bare `toContain('default: full')` is satisfied by
    // the unrelated workflow_dispatch input and passes while workflow_call
    // silently defaults to smoke (verified: that injection went undetected).
    // Same string-slicing convention the rails above use, rather than pulling
    // in a YAML parser: take the `  workflow_call:` block up to the next
    // two-space key, then that block's `tier:` input up to the next input.
    const callBlock = yaml.match(/\n {2}workflow_call:\n((?: {4,}.*\n|\n)*)/)?.[1] ?? ''
    expect(callBlock, 'ios-e2e.yml has no workflow_call block').not.toBe('')
    const tierBlock = callBlock.match(/\n? {6}tier:\n((?: {8,}.*\n|\n)*)/)?.[1] ?? ''
    expect(tierBlock, 'workflow_call declares no `tier` input').not.toBe('')
    expect(tierBlock, 'the workflow_call tier default must be full').toMatch(/^ {8}default: full$/m)
    // Only the literal string `smoke` may select the reduced matrix or --only-smoke.
    expect(yaml).toMatch(/inputs\.tier == 'smoke'/)
    expect(yaml).toContain('if [ "$IOS_TIER" = "smoke" ]; then extra+=(--only-smoke); fi')
  })

  it('the smoke tier is a declared whitelist that still covers the day-one flows', () => {
    const list = readFileSync(join(process.cwd(), 'apps', 'ios', 'Tests', 'UI', 'ci-smoke.txt'), 'utf8')
    const classes = list.split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => l.split(/\s+/)[0])
    for (const required of ['AuthFlowUITests', 'ActiveCallUITests', 'NoteFlowUITests', 'ShiftFlowUITests']) {
      expect(classes, `smoke tier must cover ${required} — onboarding, calls, notes and shifts are the day-one flows`)
        .toContain(required)
    }
  })

})

// #2742 — a verification never starts another one. On 2026-11-11, twice, a
// verification that recursed into itself reached 44,158 bun processes. The
// nesting guard (verification-guards.ts) only works if every route into a
// verification carries the marker; this pins that wiring.
describe('rail: every process a verification starts carries the nesting marker (#2742)', () => {
  const src = (name: string): string => readFileSync(join(process.cwd(), 'orchestrator', 'src', name), 'utf8')
  const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  it('the test runner, the reviewer engine and the CI command are marked', () => {
    expect(withoutComments(src('verify.ts')), 'the test runner does not mark its child').toMatch(/env:\s*withVerificationMarker\((?:env)?\)/)
    expect(withoutComments(src('review.ts')), 'the reviewer engine env does not carry the marker').toContain("env[IN_VERIFICATION_ENV] = '1'")
    const cli = withoutComments(src('cli.ts'))
    for (const cmd of ['verify-ci']) {
      expect(cli, `${cmd} is not wrapped as a verification`).toMatch(new RegExp(`'${cmd}':\\s*asVerification\\(`))
    }
  })
})

// #3029. A hand-written `vi.mock('@/lib/platform', () => ({ ...listed exports }))`
// factory is a latent trap: the next export added to platform.ts is silently
// `undefined` in that suite, and the red surfaces as an unrelated assertion
// mismatch far from the cause (#3000 was ejected from the merge queue twice
// that way, and a false "main is broken" alarm followed). A factory must derive
// from the real module — `async importOriginal => ({ ...(await importOriginal()),
// <the stubs> })` — so an added export flows through and a removed one fails
// loudly at import.
const PLATFORM_MODULE = /(^|\/)platform$/
const MOCK_CALLEES = new Set(['mock', 'doMock'])

/** The `vi.mock`/`vi.doMock` calls in `text` that replace a `platform` module
 *  with a factory that does not call its `importOriginal`/`importActual`
 *  parameter — as `file:line` strings. */
function handWrittenPlatformMocks(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const bad: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'vi'
      && MOCK_CALLEES.has(node.expression.name.text)
    ) {
      const [spec, factory] = node.arguments
      if (spec && ts.isStringLiteralLike(spec) && PLATFORM_MODULE.test(spec.text)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        const hasParam = factory !== undefined && (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory))
          && factory.parameters.length > 0 && ts.isIdentifier(factory.parameters[0].name)
        let derives = false
        if (hasParam) {
          const fn = factory as ts.ArrowFunction | ts.FunctionExpression
          const param = (fn.parameters[0].name as ts.Identifier).text
          const find = (n: ts.Node): void => {
            if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === param) derives = true
            ts.forEachChild(n, find)
          }
          find(fn.body)
        }
        if (!derives) bad.push(`${file}:${line}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return bad
}

describe('rail: a platform mock derives from the real module (#3029)', () => {
  it('flags a hand-written factory, in every spelling', () => {
    for (const hand of [
      "vi.mock('@/lib/platform', () => ({ a: 1 }))",
      "vi.mock('./platform', () => platform)",
      "vi.doMock('../platform', () => ({ a: 1 }))",
      "vi.mock('./platform', async importOriginal => ({ a: 1 }))",
      "vi.mock('./platform')",
    ]) {
      expect(handWrittenPlatformMocks('x.test.ts', hand), hand).toHaveLength(1)
    }
  })

  it('accepts a factory that spreads the real module', () => {
    for (const derived of [
      "vi.mock('@/lib/platform', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/platform')>()), a: 1 }))",
      "vi.mock('./platform', async (orig) => ({ ...(await orig<object>()), a: 1 }))",
      "vi.mock('./platform', async function (importActual) { return { ...(await importActual()), a: 1 } })",
      "vi.mock('./not-a-platform-module', () => ({ a: 1 }))",
    ]) {
      expect(handWrittenPlatformMocks('x.test.ts', derived), derived).toEqual([])
    }
  })

  it('no test hand-writes a platform mock factory', () => {
    const tests = trackedFiles().filter((f) => /^(src|tests)\/.*\.test\.tsx?$/.test(f))
    expect(tests.length, 'found no test files to scan').toBeGreaterThan(50)
    const bad = tests.flatMap((f) => handWrittenPlatformMocks(f, readFileSync(f, 'utf8')))
    expect(bad, 'derive these from `importOriginal`, overriding only what the test stubs (#3029)').toEqual([])
  })
})

/**
 * Rail for #3893: a test may not create a temp directory it does not remove.
 *
 * The suites used to call `mkdtempSync(join(tmpdir(), 'prefix-'))` and leave the
 * directory behind. One `test:fleet` run leaked 249 directories; the shared
 * dev/review host reached ~118,000 of them (~100 GB) and filled its root disk,
 * which broke every worker and CI job on the box. The fix is one helper,
 * `tests/helpers/tmp.ts`, whose `tmpDir()` registers the removal with whichever
 * runner loaded it. This rail is what stops the next test from reaching for
 * `mkdtemp` directly instead.
 *
 * It lives HERE because `guards.test.ts` is already in `WIDE_TEST_FILES` on main
 * (#3894 F1): fleet/verify runs the PR's tests under the trusted base's config,
 * so a brand-new wide file would land in the fenced narrow group and its tree
 * walk would be refused before any test ran. A rail that walks the whole tree
 * belongs in a file the base already runs wide.
 *
 * It reads the SYNTAX TREE, not the text: `split/split-groups.test.ts` writes probe
 * sources that call `mkdtempSync` inside string literals, and a grep would fail a
 * file that creates nothing. Aliased imports (`import { mkdtempSync as mk }`) are
 * resolved to the name they bind (#3894 F2), and the scan follows a suite's
 * relative imports into the NON-test helpers of the tooling trees, so a scratch
 * dir created one level down is still seen (#3894 F2).
 *
 * Scope is the trees whose suites leaked and whose tests this repo can run
 * end-to-end: `tests/`, the self-tests of `scripts/` and the package tools, and the
 * root vitest config. The platform suites (`apps/worker`, `deploy/`, `sip-bridge`,
 * `.github/scripts`) each already remove their own directories and run inside their
 * own containers or fixtures; they are not scanned here.
 */
const ROOT = join(__dirname, '..', '..')

/** Trees every file of which is test-side code. */
const TEST_TREES = ['tests']
/** Trees where only the suites themselves are test-side code. */
const SUITE_TREES = ['scripts', 'packages/protocol/tools', 'packages/test-specs/tools', 'packages/i18n/tools', 'packages/shared/__tests__']
/** Root configs that build a scratch directory before any test loads. */
const ROOT_CONFIGS = ['vitest.orchestrator.config.ts']

const SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', 'target', 'dist', 'build', '.gradle', 'Pods', 'DerivedData',
  'generated', 'test-results', 'playwright-report',
])

/**
 * The only files allowed to call `mkdtemp` themselves, each for a stated reason.
 * An entry is a deliberate exception, not a place to park a leaking test.
 */
export const ALLOWED: Readonly<Record<string, string>> = {
  'tests/helpers/tmp.ts': 'the helper itself — it is the one place that calls mkdtemp and registers the removal',
  'tests/orchestrator/reviewer-home-isolation.test.ts':
    'mkdtempSync(join(scratch, ...)) makes a unique subdirectory of a scratch dir the helper already owns; it is removed with it',
  'vitest.orchestrator.config.ts':
    'vitest config: removes its FLEET_HOME on process exit. A repo-relative import here would execute PR-controlled code outside the trusted bytes fleet/verify installs',
  'scripts/check-migration-order.ts':
    'operational tooling its self-test imports: every mkdtempSync is removed in a finally, and it also runs standalone outside any test runner',
  'scripts/inject-cert-pins.ts':
    'operational tooling its self-test imports: the mkdtempSync dir is removed in a finally, and it also runs standalone outside any test runner',
  'scripts/ci/check-container-configs.ts':
    'operational tooling its self-test imports: the mkdtempSync dir is removed in a finally, and it also runs standalone outside any test runner',
  'scripts/release/check-desktop-voice-artifact.ts':
    'operational tooling its self-test imports: every mkdtempSync is removed in a finally (cleanupScratch retries on Windows), and it also runs standalone',
}

/**
 * Suites with no test-runner hook to register with. Playwright drives these in a
 * plain node process, which does run `process.on('exit')` — the helper's exit hook
 * is their cleanup.
 */
const NO_RUNNER: Readonly<Record<string, string>> = {
  'tests/tauri-macos-signing-skip.spec.ts': 'a Playwright spec: no vitest/bun:test hooks exist there, so the helper removes its dirs on process exit',
}

/** Every `.ts` file the rail judges, repo-relative and `/`-separated. */
export function scannedFiles(root: string): string[] {
  const found = new Set<string>()
  const rel = (p: string): string => relative(root, p).split(sep).join('/')
  const walk = (dir: string, keep: (file: string) => boolean): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path, keep)
      } else if (entry.isFile() && entry.name.endsWith('.ts') && keep(rel(path))) {
        found.add(rel(path))
      }
    }
  }
  for (const tree of TEST_TREES) walk(join(root, tree), () => true)
  for (const tree of SUITE_TREES) walk(join(root, tree), (f) => /\.(test|spec)\.ts$/.test(f))
  for (const config of ROOT_CONFIGS) found.add(config)
  return [...found].sort()
}

/** The helper, and every source file that creates a temp dir through it, transitively. */
export function tmpUsers(root: string, files: readonly string[]): Set<string> {
  const source = new Map(files.map((f) => [f, readFileSync(join(root, f), 'utf8')]))
  const importsOf = (f: string): string[] => {
    const out: string[] = []
    for (const m of (source.get(f) ?? '').matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const stem = join(root, f, '..', m[1] as string).replace(/\.(js|ts)$/, '')
      for (const cand of [`${stem}.ts`, `${stem}/index.ts`]) {
        const rel = relative(root, cand).split(sep).join('/')
        if (source.has(rel)) { out.push(rel); break }
      }
    }
    return out
  }
  const users = new Set<string>()
  const visiting = new Set<string>()
  const mark = (f: string): boolean => {
    if (users.has(f)) return true
    if (visiting.has(f)) return false
    visiting.add(f)
    const hit = /\btmpDir\(/.test(source.get(f) ?? '') || importsOf(f).some(mark)
    if (hit) users.add(f)
    return hit
  }
  for (const f of files) mark(f)
  return users
}

/**
 * The NON-test helpers under the tooling trees that a scanned file reaches
 * through relative imports (#3894 F2). A suite that makes its scratch dir through
 * a helper is still making one, and a scan of suites alone never sees the
 * helper's `mkdtemp`. Maps each reached helper to one scanned file that reaches
 * it, for the offender message. Imports are read off the syntax tree, so probe
 * sources written inside string literals are not followed.
 *
 * Each file is parsed and its imports resolved once, and one visited set is
 * shared across origins: the closure is the same whichever origin reaches a
 * file first, so re-walking it per origin only re-parses the tree (#3894 N1 —
 * the per-origin walk took ~6.5s per call and blew the 30s timeout under load).
 */
export function reachedHelpers(root: string, files: readonly string[]): Map<string, string> {
  const scanned = new Set(files)
  const inToolingTree = (f: string): boolean => SUITE_TREES.some((t) => f.startsWith(`${t}/`))
  const edgesCache = new Map<string, string[]>()
  const edgesOf = (f: string): string[] => {
    let edges = edgesCache.get(f)
    if (edges !== undefined) return edges
    const tree = ts.createSourceFile(f, readFileSync(join(root, f), 'utf8'), ts.ScriptTarget.Latest, true)
    edges = []
    for (const st of tree.statements) {
      const spec = ts.isImportDeclaration(st) ? st.moduleSpecifier
        : ts.isExportDeclaration(st) ? st.moduleSpecifier : undefined
      if (!spec || !ts.isStringLiteral(spec) || !spec.text.startsWith('.')) continue
      const stem = join(root, f, '..', spec.text).replace(/\.(js|ts)$/, '')
      for (const cand of [`${stem}.ts`, `${stem}/index.ts`]) {
        const rel = relative(root, cand).split(sep).join('/')
        if (!rel.startsWith('..') && existsSync(join(root, rel))) { edges.push(rel); break }
      }
    }
    edgesCache.set(f, edges)
    return edges
  }
  const out = new Map<string, string>()
  const seen = new Set<string>()
  const walk = (f: string, origin: string): void => {
    for (const rel of edgesOf(f)) {
      if (seen.has(rel)) continue
      seen.add(rel)
      if (scanned.has(rel)) { walk(rel, origin); continue }
      if (rel.endsWith('.ts') && inToolingTree(rel)) {
        if (!out.has(rel)) out.set(rel, origin)
        walk(rel, origin)
      }
    }
  }
  for (const f of files) {
    if (seen.has(f)) continue
    seen.add(f)
    walk(f, f)
  }
  return out
}

/** Does this source register the cleanup with its runner at module scope? */
export function registersCleanup(source: string): boolean {
  const tree = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true)
  return tree.statements.some((st) => {
    if (!ts.isExpressionStatement(st) || !ts.isCallExpression(st.expression)) return false
    const call = st.expression
    return ts.isIdentifier(call.expression) && call.expression.text === 'afterAll'
      && call.arguments.some((a) => ts.isIdentifier(a) && a.text === 'cleanupTmpDirs')
  })
}

export interface DirectCall {
  file: string
  line: number
  callee: string
}

/** `mkdtemp` / `mkdtempSync` call expressions in one source, read off its syntax tree. */
export function directCalls(file: string, source: string): DirectCall[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  // `import { mkdtempSync as mk } from 'node:fs'` binds `mk` to the same call (#3894 F2).
  const bound = new Map<string, string>()
  for (const st of tree.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue
    if (!/^(node:)?fs(\/promises)?$/.test(st.moduleSpecifier.text)) continue
    const bindings = st.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = (el.propertyName ?? el.name).text
        if (imported === 'mkdtemp' || imported === 'mkdtempSync') bound.set(el.name.text, imported)
      }
    }
  }
  const hits: DirectCall[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression)
        ? bound.get(node.expression.text) ?? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ''
      if (name === 'mkdtemp' || name === 'mkdtempSync') {
        hits.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, callee: name })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return hits
}

describe('no test creates a temp directory it does not remove (#3893)', () => {
  const files = scannedFiles(ROOT)
  // One closure for both closure tests (#3894 N1): it is a pure function of the
  // tree, and computing it per test doubled the parse cost for no new evidence.
  const helpers = reachedHelpers(ROOT, files)

  it('the scan reaches the suites that leaked — a vacuous rail proves nothing', () => {
    expect(files.length).toBeGreaterThan(100)
    expect(files).toContain('tests/helpers/tmp.ts')
    expect(files).toContain('tests/orchestrator/verify.test.ts')
    expect(files).toContain('scripts/worktree-db.test.ts')
    expect(files).toContain('vitest.orchestrator.config.ts')
  })

  it('the detector fires on a direct call, in both the sync and async spelling, and through an import alias', () => {
    const probe = [
      "import { mkdtemp, mkdtempSync } from 'node:fs'",
      "const a = mkdtempSync(join(tmpdir(), 'leak-'))",
      "const b = await mkdtemp(join(tmpdir(), 'leak-'))",
      "const c = fs.mkdtempSync(join(tmpdir(), 'leak-'))",
      "const text = \"mkdtempSync(join(tmpdir(), 'not-a-call-'))\"",
      "import { mkdtempSync as mk, mkdtemp as mkt } from 'node:fs'",
      "const d = mk(join(tmpdir(), 'leak-'))",
      "const e = await mkt(join(tmpdir(), 'leak-'))",
      "import { readFileSync as notMkdtemp } from 'node:fs'",
      "notMkdtemp('x')",
    ].join('\n')
    expect(directCalls('probe.ts', probe).map((h) => h.callee)).toEqual(['mkdtempSync', 'mkdtemp', 'mkdtempSync', 'mkdtempSync', 'mkdtemp'])
  })

  it('every allowlisted file exists and really does call mkdtemp itself', () => {
    for (const [file, reason] of Object.entries(ALLOWED)) {
      expect(reason.length, `${file}: an exception needs a reason`).toBeGreaterThan(20)
      expect(directCalls(file, readFileSync(join(ROOT, file), 'utf8')).length, `${file} no longer calls mkdtemp — drop the exception`)
        .toBeGreaterThan(0)
    }
  })

  it('every suite that creates a temp dir registers the cleanup at module scope', () => {
    const users = tmpUsers(ROOT, files)
    expect(users.size, 'no suite uses the helper — the walk is broken').toBeGreaterThan(50)
    const unregistered: string[] = []
    for (const file of [...users].sort()) {
      if (!/\.(test|spec)\.ts$/.test(file)) continue
      if (file in NO_RUNNER) continue
      if (!registersCleanup(readFileSync(join(ROOT, file), 'utf8'))) {
        unregistered.push(`${file} creates temp dirs but never calls afterAll(cleanupTmpDirs) at module scope`)
      }
    }
    expect(unregistered).toEqual([])
  })

  it('the registration detector does not credit a cleanup that is never registered', () => {
    expect(registersCleanup("import { afterAll } from 'bun:test'\nafterAll(cleanupTmpDirs)\n")).toBe(true)
    expect(registersCleanup("afterAll(() => rmSync(dir))\n")).toBe(false)
    expect(registersCleanup("describe('x', () => { afterAll(cleanupTmpDirs) })\n")).toBe(false)
    expect(registersCleanup("// afterAll(cleanupTmpDirs)\n")).toBe(false)
  })

  it('no test file outside the allowlist calls mkdtemp directly', () => {
    const offenders: string[] = []
    for (const file of files) {
      if (file in ALLOWED) continue
      for (const hit of directCalls(file, readFileSync(join(ROOT, file), 'utf8'))) {
        offenders.push(`${hit.file}:${hit.line} calls ${hit.callee} — use tmpDir() from tests/helpers/tmp.ts, which registers the removal`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the helper closure reaches the tooling scripts the suites import — a vacuous closure proves nothing', () => {
    expect(helpers.has('scripts/check-migration-order.ts')).toBe(true)
    expect(helpers.has('scripts/inject-cert-pins.ts')).toBe(true)
    expect(helpers.has('scripts/release/check-desktop-voice-artifact.ts')).toBe(true)
  })

  it('no non-test helper a suite reaches calls mkdtemp directly outside the allowlist', () => {
    const offenders: string[] = []
    for (const [helper, origin] of [...helpers].sort()) {
      if (helper in ALLOWED) continue
      for (const hit of directCalls(helper, readFileSync(join(ROOT, helper), 'utf8'))) {
        offenders.push(`${hit.file}:${hit.line} calls ${hit.callee} (reached from ${origin}) — use tmpDir() from tests/helpers/tmp.ts, which registers the removal`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the helper closure can fail — mkdtemp behind a non-test helper is caught', () => {
    const root = tmpDir('tmp-guard-closure-')
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(join(root, 'scripts', 'leaky.test.ts'), "import { scratch } from './helper.js'\nscratch()\n")
    writeFileSync(join(root, 'scripts', 'helper.ts'), "import { mkdtempSync } from 'node:fs'\nexport const scratch = () => mkdtempSync('/tmp/leak-')\n")
    const helpers = reachedHelpers(root, ['scripts/leaky.test.ts'])
    expect([...helpers.keys()]).toEqual(['scripts/helper.ts'])
    expect(helpers.get('scripts/helper.ts')).toBe('scripts/leaky.test.ts')
    expect(directCalls('scripts/helper.ts', readFileSync(join(root, 'scripts/helper.ts'), 'utf8')).map((h) => h.callee)).toEqual(['mkdtempSync'])
  })
})
