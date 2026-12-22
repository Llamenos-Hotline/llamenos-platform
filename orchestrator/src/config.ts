import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isGrantExcluded, laneScopesFrom, laneScopeViolations, loadLaneScopes, readFragmentSources,
  type FragmentSource, type GrantException, type LaneScope,
} from './fragments.js'
import { FLEET_DIR } from './paths.js'
import type { Limits } from './circuit.js'
import { DISPATCH_LABEL, VETO_LABELS } from './hold-labels.js'

export type LaneMode = 'off' | 'shadow' | 'live'
export type EngineId = 'claude' | 'opencode'

export interface Lane {
  id: string
  mode: LaneMode
  cap: number
  engine: EngineId
  model?: string
  requireLabel: string
  vetoLabels: string[]
  /**
   * Optional milestone the lane's source selects on IN ADDITION to
   * `requireLabel` (#1813). Unset by default: which milestone a lane scopes
   * to is a runtime dial (`lanes.json`), not source — the same rail-8
   * argument as lane modes. Advancing the fleet from M1 to M2 is turning a
   * dial, and a dial must not sit behind a human-gated PR to `orchestrator/`.
   */
  milestone?: string
  /** Filled by loadLanes() from .claude/agents/fragments/<id>-supervisor.md.source */
  scope: LaneScope
  /**
   * Set only on a SCOPE-ONLY lane (`SCOPE_ONLY_LANE_IDS`): a fragment that
   * owns paths and so REVIEWS a PR touching them (`reviewLanesFor`, #3056; it
   * was a `scope:<id>` grant target before then), but which is not a lane — no
   * dispatch, no `fleet/<id>/<item>` branch, no `lanes.json` mode. See
   * `loadGrantableLanes` (#2867).
   */
  scopeOnly?: true
}

/**
 * The GitHub account the fleet MUST author as (#2966). Pull requests are
 * opened by this bot and reviewed by the codeowner; GitHub forbids an author
 * from reviewing their own pull request, and the codeowner is a
 * `bypass_actors` entry, so a pull request the codeowner authored clears the
 * code-owner rule by bypass and merges with no review recorded at all — and
 * nothing anywhere reads as a failure. `identity.ts` checks the credential
 * against this login before the fleet acts; nothing else compares to it.
 *
 * A fleet-wide constant rather than an environment variable on purpose: an
 * env override lives in `~/.llamenos-fleet/env` beside the very credential it
 * is meant to police, so one wrong edit there would move both and the check
 * would agree with itself. Changing the bot is a reviewed change to this file.
 */
export const FLEET_BOT_LOGIN = 'llamenos-auto'

export const LANE_IDS = ['backend', 'shared', 'desktop', 'ios', 'android', 'infra'] as const

/**
 * The id of the lane a PR gets when its branch names none (`UNSCOPED_LANE` in
 * ci.ts). Never a real lane id — it cannot be spelled as one, and `LANE_IDS`
 * does not hold it — so `verifyMechanical` can tell a lane-less PR from a lane
 * PR by identity, with no flag a caller could set.
 */
export const UNSCOPED_LANE_ID = '(no lane — not a fleet branch)'

/**
 * Fragments that own paths but are NOT lanes (#2600): `mac-supervisor` owns a
 * machine, not a workstream, so nothing is ever dispatched to it and a
 * `fleet/mac/<item>` branch stays "unknown lane".
 *
 * Owning paths and being grantable are different things, and treating the
 * first as "not a lane, therefore owns nothing" was the gap #2867 measured:
 * `docs/runbooks/mac-ci-runner-disk.md` is `mac`'s, infra's own `scripts/ci/`
 * change needs to update it in the same commit, and because `mac` was not in
 * the lane list the runbook read as owned by NO lane — so it could name no
 * reviewer (then: no `scope:mac` grant could be made, and the gate told the
 * author to delete the documentation).
 *
 * Listed explicitly rather than "every fragment outside LANE_IDS": a fragment
 * becoming a reviewer lane decides who the gate asks, and that decision
 * belongs in this human-gated file, not in whichever fragment is added next.
 */
export const SCOPE_ONLY_LANE_IDS = ['mac'] as const

/**
 * What a scope-only fragment is routed review of — a SUBSET of the fragment's
 * owned paths, never all of them.
 *
 * `mac` also owns `scripts/ci/mac-runner-disk-guard.sh` and `scripts/mac-run.sh`:
 * code that executes on the shared, self-hosted Mac runner. Those were
 * unreachable by any grant (owned by no real lane), and a grant that merely
 * "honours the fragment" would have quietly made them reachable by a
 * self-applicable label. The measured need is the runbook, so the runbook is
 * all that is granted; `ios-e2e.yml` is separately `SUPPLY_CHAIN_PATHS`.
 * Entries must appear verbatim in the fragment's `**Owned paths:**` — a path
 * the fragment stops owning drops out here, and the "grants something" test
 * fails rather than the grant silently going empty.
 */
export const SCOPE_ONLY_GRANT_PATHS: Readonly<Record<(typeof SCOPE_ONLY_LANE_IDS)[number], readonly string[]>> = {
  mac: ['docs/runbooks/mac-ci-runner-disk.md'],
}

/**
 * The contract owner (#2979 point 1). It owns the cross-platform contract —
 * the Rust crypto crate, the protocol schemas and codegen, the shared types,
 * the cross-platform test vectors and the generated bindings committed into
 * the client trees (its fragment lists them) — and authors a contract change
 * TOGETHER with its consumers, as one PR. The consumer lanes review that PR;
 * they do not each author a slice of it. `route.ts` routes an issue to this
 * lane when it cites the contract and two or more consumer lanes.
 *
 * A constant in this human-gated file, not a fragment field: which lane may
 * author every consumer's half of a change is an authority decision.
 */
export const CONTRACT_LANE_ID: (typeof LANE_IDS)[number] = 'shared'

/** The lanes whose code consumes what the contract owner regenerates — the
 *  server and the three clients. Infra consumes no schema or binding, so an
 *  issue citing the contract plus a runbook is not a cross-platform change. */
export const CONTRACT_CONSUMER_LANE_IDS: readonly (typeof LANE_IDS)[number][] = ['backend', 'desktop', 'ios', 'android']

/**
 * Lane order is claim priority: the first lane to claim an item owns it, so two
 * workers never race the same issue. `shared` sits high because protocol and
 * crypto changes block the client lanes that consume their codegen.
 */
export const LANES: Lane[] = LANE_IDS.map((id) => ({
  id,
  mode: 'off',                       // DEFAULT only — real mode comes from readLaneModes()
  cap: 1,
  engine: 'claude',
  requireLabel: DISPATCH_LABEL,
  // #1815: every hold label vetoes, `agent-proposed` included — see hold-labels.ts.
  vetoLabels: [...VETO_LABELS],
  scope: { owned: [], notOwned: [] },
}))

export const LANE_MODES_FILE = join(FLEET_DIR, 'lanes.json')

/**
 * One lane's operator override, parsed from `lanes.json`. `mode` is always
 * present; `engine`/`model` are only meaningful for lanes that should run on
 * a non-default engine (e.g. `opencode` with a Kimi subscription while the
 * Anthropic account is exhausted). `milestone` scopes the lane's source to
 * one GitHub milestone in addition to its require label (#1813).
 */
export interface LaneOverride {
  mode: LaneMode
  engine?: EngineId
  model?: string
  milestone?: string
}

/** Keys a per-lane override object may carry. Anything else is rejected. */
const OVERRIDE_KEYS: ReadonlySet<string> = new Set(['mode', 'engine', 'model', 'milestone'])

function isLaneMode(v: unknown): v is LaneMode {
  return v === 'off' || v === 'shadow' || v === 'live'
}

function isEngineId(v: unknown): v is EngineId {
  return v === 'claude' || v === 'opencode'
}

/**
 * Parses one lane's file entry into an override, or returns a rejection
 * reason. Two shapes are accepted, backward compatible:
 *   "backend": "live"
 *   "backend": {"mode":"live","engine":"opencode","model":"kimi-code-plan-global/k3-256k"}
 *
 * Fail CLOSED, never throw: any malformed entry — unknown keys, an invalid
 * mode or engine, a non-string model — rejects that one lane (the caller
 * treats it as `off`) and reports the reason through `onReject`. A bad dial
 * must never crash the tick, and must never silently take effect.
 */
function parseLaneOverride(id: string, v: unknown): { override: LaneOverride } | { reason: string } {
  if (typeof v === 'string') {
    if (isLaneMode(v)) return { override: { mode: v } }
    return { reason: `lane "${id}": invalid mode ${JSON.stringify(v)} (expected off|shadow|live)` }
  }
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>
    const unknown = Object.keys(obj).filter((k) => !OVERRIDE_KEYS.has(k))
    if (unknown.length > 0) {
      return { reason: `lane "${id}": unknown override key(s): ${unknown.join(', ')} (allowed: mode, engine, model, milestone)` }
    }
    if (!isLaneMode(obj['mode'])) {
      return { reason: `lane "${id}": invalid mode ${JSON.stringify(obj['mode'])} (expected off|shadow|live)` }
    }
    const override: LaneOverride = { mode: obj['mode'] }
    if (obj['engine'] !== undefined) {
      if (!isEngineId(obj['engine'])) {
        return { reason: `lane "${id}": invalid engine ${JSON.stringify(obj['engine'])} (expected claude|opencode)` }
      }
      override.engine = obj['engine']
    }
    if (obj['model'] !== undefined) {
      if (typeof obj['model'] !== 'string' || obj['model'].length === 0) {
        return { reason: `lane "${id}": invalid model ${JSON.stringify(obj['model'])} (expected a non-empty string)` }
      }
      override.model = obj['model']
    }
    if (obj['milestone'] !== undefined) {
      if (typeof obj['milestone'] !== 'string' || obj['milestone'].length === 0) {
        return { reason: `lane "${id}": invalid milestone ${JSON.stringify(obj['milestone'])} (expected a non-empty string)` }
      }
      override.milestone = obj['milestone']
    }
    return { override }
  }
  return { reason: `lane "${id}": unrecognized entry ${JSON.stringify(v)} (expected a mode string or an override object)` }
}

/** Lane ids the modes file may name — any other key is ignored and reported. */
const LANE_ID_SET: ReadonlySet<string> = new Set(LANE_IDS)

/**
 * Modes live in runtime state, NOT in this source file. Two reasons: a dial
 * meant to be turned must not sit behind the merge gate (orchestrator/ is
 * high-impact, so editing it would require a human-gated PR to change a lane
 * from off to shadow), and a mode baked into source makes the "every lane
 * starts off" test false the moment anyone turns one on.
 *
 * Unknown lane ids and unreadable files both yield the default: off. Unknown
 * ids — including `__proto__`, `constructor`, and `prototype` — are rejected
 * against the LANE_IDS allowlist and reported through `onReject`, never
 * silently kept: a key that is not a real lane can never take effect, so it
 * must surface in the fleet log rather than sit inert in the file.
 *
 * The result map is a null-prototype object (`Object.create(null)`), so a
 * lookup for an unlisted lane can never inherit an override through the
 * prototype chain. This is belt and braces with the allowlist: the allowlist
 * stops a poisoned key from being assigned, and the null prototype means that
 * even if one ever were, `modes[unlistedLane]` still could not find it. A
 * `"__proto__": "live"` entry in lanes.json must fail CLOSED (every lane
 * stays off), not silently turn every lane live.
 *
 * `file` defaults to the real operator state (`LANE_MODES_FILE`, under
 * `~/.llamenos-fleet/`) but is injectable so callers — tests in particular —
 * can point it at a fixture instead of depending on whatever the machine
 * running the test happens to have turned on.
 *
 * `onReject` receives one `(laneId, reason)` call per malformed entry. The
 * entry is excluded from the result either way (fail closed: the lane stays
 * `off`); the callback exists so operators see WHY their lanes.json edit did
 * not take effect, in the fleet log, instead of the file being silently
 * ignored.
 */
export function readLaneModes(
  file: string = LANE_MODES_FILE,
  onReject?: (laneId: string, reason: string) => void,
): Record<string, LaneOverride> {
  if (!existsSync(file)) return {}
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
    const out: Record<string, LaneOverride> = Object.create(null)
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!LANE_ID_SET.has(k)) {
        onReject?.(k, `unknown lane id ${JSON.stringify(k)} (expected one of: ${LANE_IDS.join(', ')}) — entry ignored`)
        continue
      }
      const parsed = parseLaneOverride(k, v)
      if ('override' in parsed) out[k] = parsed.override
      else onReject?.(k, parsed.reason)
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Rail 8, ENFORCED rather than merely tested. A live lane with an empty owned
 * list gives the scope breaker nothing to compare a diff against — it is not a
 * lane with wide permissions, it is a lane with no permission check at all.
 * Throwing at load is the safe direction: a startup failure beats a silent
 * unscoped dispatch.
 */
export function assertLiveLanesHaveScope(lanes: Lane[]): void {
  for (const l of lanes) {
    if (l.mode !== 'off' && l.scope.owned.length === 0) {
      throw new Error(
        `lane "${l.id}" is ${l.mode} but parsed no owned paths from ` +
        `.claude/agents/fragments/${l.id}-supervisor.md.source — refusing to run without a write scope`,
      )
    }
  }
}

/**
 * The structural limits on what a fragment may grant (#3537), ENFORCED at load:
 * no lane owns a never-write path, and no lane owns a fragment
 * (`laneScopeViolations`). These hold whatever a reviewer approved — the
 * backstop that does not depend on human attention. A violation throws, so a
 * bad fragment stops every consumer of the lanes (the gate included) rather
 * than running with the authority it claims; `fleet/verify` also refuses a PR
 * whose head fragments violate them, so one cannot reach `main` that way.
 */
export function assertLaneScopeLimits(sources: readonly FragmentSource[]): void {
  const violations = laneScopeViolations(sources, NEVER_WRITE_PATHS)
  if (violations.length > 0) {
    throw new Error(`refusing to load lane scope — a fragment grants what no lane may own:\n${violations.map((v) => `  - ${v}`).join('\n')}`)
  }
}

export async function loadLanes(
  repoRoot: string,
  modesFile: string = LANE_MODES_FILE,
  onReject?: (laneId: string, reason: string) => void,
): Promise<Lane[]> {
  const sources = await readFragmentSources(repoRoot)
  assertLaneScopeLimits(sources)
  const scopes = laneScopesFrom(sources)
  const modes = readLaneModes(modesFile, onReject)
  const lanes = LANES.map((l) => {
    // Object.hasOwn, never `modes[l.id]` unguarded: a lane's override must be
    // an OWN property of the modes map, never something inherited through a
    // (poisoned) prototype chain. readLaneModes already returns a
    // null-prototype map allowlisted to LANE_IDS; this is the second fence.
    const override = Object.hasOwn(modes, l.id) ? modes[l.id] : undefined
    return {
      ...l,
      mode: override?.mode ?? l.mode,
      engine: override?.engine ?? l.engine,
      model: override?.model ?? l.model,
      milestone: override?.milestone ?? l.milestone,
      scope: scopes[l.id] ?? { owned: [], notOwned: [] },
    }
  })
  assertLiveLanesHaveScope(lanes)
  return lanes
}

/** The fragment's scope narrowed to `allowed`: only owned entries named verbatim survive. */
function grantableScope(declared: LaneScope | undefined, allowed: readonly string[]): LaneScope {
  if (declared === undefined) return { owned: [], notOwned: [] }
  return { owned: declared.owned.filter((p) => allowed.includes(p)), notOwned: declared.notOwned }
}

/**
 * Every lane the gate may route review to: the real lanes (`loadLanes`) plus
 * the scope-only fragments (`SCOPE_ONLY_LANE_IDS`). Used by everything that
 * JUDGES a scope or names reviewing lanes; dispatch, digests and `doctor` keep `loadLanes`,
 * so a scope-only fragment never shows up as an `off` lane or gets work.
 */
export async function loadGrantableLanes(
  repoRoot: string,
  modesFile: string = LANE_MODES_FILE,
  onReject?: (laneId: string, reason: string) => void,
): Promise<Lane[]> {
  const lanes = await loadLanes(repoRoot, modesFile, onReject)
  const scopes = await loadLaneScopes(repoRoot)
  const scopeOnly: Lane[] = SCOPE_ONLY_LANE_IDS.map((id) => ({
    id,
    mode: 'off',
    cap: 0,
    engine: 'claude',
    requireLabel: DISPATCH_LABEL,
    vetoLabels: [],
    scope: grantableScope(scopes[id], SCOPE_ONLY_GRANT_PATHS[id]),
    scopeOnly: true,
  }))
  return [...lanes, ...scopeOnly]
}

/**
 * Binds every lane, including one with an empty owned list.
 *
 * `deploy/` and `.github/workflows/` are deliberately NOT here, unlike the
 * original brief. Never-write is for paths a worker must never write AT ALL;
 * those two instead rely on the impact gate — `classifyImpact` already marks
 * both high-impact, so a change touching them can never auto-merge and always
 * reaches a human. As drafted, the ios and android lane fragments declared CI
 * workflow paths (`.github/workflows/ios*.yml`, `.github/workflows/*android*`)
 * as their OWN, but a blanket `.github/workflows/` never-write entry made
 * those paths unwritable regardless — the fleet could never fix its own CI,
 * which is a large share of the near-term work. The merge gate, not the write
 * gate, is what keeps a bad workflow off `main`; verification runs tests in
 * the worktree, so a worker cannot weaken the gate that judges it.
 *
 * Entries with no `/` are basename patterns (see `matchesPath`): `.env`
 * matches `apps/worker/config/.env` at any depth, `keystore.properties`
 * matches `apps/android/keystore.properties`, and `*.pem`/`id_rsa`/
 * `id_ed25519` catch key material wherever a worker might create it.
 *
 * The bare-filename entries are PREFIX matches on the basename, so `.env`
 * also covers `.env.local` and `.env.production` — any environment name,
 * including one nobody has invented yet. The one thing they do NOT cover is
 * a committed template: the never-write gate compares with
 * `matchesSecretPath`, which subtracts `SECRET_TEMPLATE_SUFFIXES`
 * (`.example`/`.sample`/`.template`) from the match — and does so ONLY for
 * the patterns in `TEMPLATED_SECRET_PATTERNS` (`.env`,
 * `keystore.properties`), the two a tracked template actually justifies. A
 * pattern added below inherits NO carve-out; it gets one only if a tracked
 * template proves it needs one. `.npmrc.example` and `id_rsa.example` stay
 * forbidden. This repo tracks five
 * such files on purpose — `.env.example`, `.env.live.example`,
 * `apps/ios/fastlane/.env.example`, `deploy/docker/.env.example`,
 * `apps/android/keystore.properties.example` — and without that subtraction
 * every one of them is unwritable by every lane forever, which is how a
 * deploy-enabling PR came to fail the review gate for "touched never-write
 * paths: deploy/docker/.env.example". A template is exempt from the WRITE
 * gate only; `classifyImpact` below still rates it high-impact, so it can
 * never auto-merge unreviewed, and `gitleaks` (a required status check)
 * remains the gate that reads its CONTENTS.
 *
 * This list is NOT a mirror of `.claude/settings.json`'s PreToolUse hook —
 * that regex (`\.env$|\.dev\.vars|\.pem$|id_rsa$|id_ed25519$`) is a fast,
 * best-effort bail-out for interactive editing and has already drifted from
 * this one (it does not know about `keystore.properties` or any of the
 * signing-key extensions below). This list is the authoritative, exhaustive
 * one the scope checker enforces; the two are independent defenses and must
 * each be kept correct on their own, not assumed to track each other.
 *
 * `keystore.properties` holds the Android signing key's *password*, not the
 * key itself — `*.jks`/`*.keystore` are the actual Android keystore files.
 * `*.p8`/`*.p12`/`*.pfx`/`*.mobileprovision` cover iOS/macOS signing
 * (App Store Connect API keys, PKCS#12 export, provisioning profiles).
 * `.npmrc`/`.pgpass`/`authorized_keys` cover registry auth tokens, Postgres
 * credentials, and SSH access — none of which are recoverable secrets a
 * revert can undo once exfiltrated.
 *
 * SINGLE SOURCE OF TRUTH for two independent gates: `NEVER_WRITE_PATHS`
 * below (checked by `checkScope` at write/diff time) and `classifyImpact`
 * in `impact.ts` (checked at merge time). A secret pattern that is
 * never-write but not also high-impact is a gap the moment a secret reaches
 * a diff by any route the write gate did not cover — a rename, a symlink, a
 * path the write gate missed — because the merge gate would then wave it
 * through unreviewed. Add new secret patterns here ONLY; both gates pick
 * them up automatically.
 *
 * These patterns are the PATH half of the secret class only (#2556). A path
 * is a guess about what a file holds, and it was wrong both ways: it refused
 * public Let's Encrypt chains named `*.pem`, and it said nothing about a
 * private key pasted into a `.ts` test or saved as `testdata/key.der`. The
 * CONTENT half — `findPrivateKeyMaterial` (key-material.ts), applied to
 * every changed file by `secretFinding` (write-gate.ts) — is what makes "a
 * file holding a private key is never agent-writable" true wherever the file
 * sits. Neither half replaces the other: a `.env` holds no PEM block and is
 * still a secret, and a key in `fixture.ts` matches no pattern and is still
 * a secret.
 *
 * A file that decides what a shipped client TRUSTS is a different class
 * again, with a different remedy — see `TRUST_ANCHOR_FILES` below.
 */
export const SECRET_PATH_PATTERNS: readonly string[] = [
  '.env',
  '.dev.vars',
  'keystore.properties',
  '*.pem',
  'id_rsa',
  'id_ed25519',
  '*.jks',
  '*.keystore',
  '*.p8',
  '*.p12',
  '*.pfx',
  '*.key',
  '*.mobileprovision',
  '.npmrc',
  '.pgpass',
  'authorized_keys',
  // The REAL Ansible deployment inputs (#2556). `deploy/ansible/.gitignore`
  // names these as "never commit": the tracked `vars.yml` / `inventory.yml`
  // are placeholder templates the infra lane edits routinely, and real values
  // live in these files — the vault-encrypted vars, the inventory holding
  // host addresses this public repo must never carry, the vault password, and
  // the scratch inventory a killed job once left behind. `.gitignore` only
  // stops an accidental `git add`; `git add -f` sails past it, and until now
  // no pattern here covered any of them. Basename-prefix matches, so
  // `vars-production.yml.orig` is caught too — while the tracked
  // `vars-production.example.yml` template (a different prefix) is not.
  'vars-production.yml',
  'vars-staging.yml',
  'inventory-production.yml',
  'inventory-staging.yml',
  '.roundtrip-inventory.yml',
  '.vault-pass',
  '*.vault-pass',
]

export const NEVER_WRITE_PATHS: readonly string[] = SECRET_PATH_PATTERNS

/** One file that implements the trust control itself. */
export interface TrustAnchorFile {
  /** Exact repo-relative path — no globs, no prefixes. */
  path: string
  client: 'shared'
  /** What a wrong edit here changes. Rendered verbatim in the gate's refusal,
   *  in every fleet brief and in the worker rules, so it is written for the
   *  operator who has to decide whether to approve. */
  anchors: string
}

/**
 * The files that ARE the trust control — not the files that merely carry a
 * pin (#2556, reshaped by #3069).
 *
 * This list used to name the nine files that held a shipped client's TLS
 * trust decision and demand a human signature whenever a PR touched any of
 * them. Six of those nine were ordinary development surfaces — the whole
 * Android HTTP surface, the manifest, `project.yml` (every source file in the
 * iOS app) — so most signatures were demanded for diffs that changed no trust
 * decision, which trains the one human in the loop to sign without reading.
 * Trust now points at VALUES: `packages/protocol/tools/trust-snapshot.ts`
 * extracts the effective trust configuration of the tree into
 * `packages/protocol/trust.snapshot.json`, a PR that changes it shows the
 * change (`VerifyReport.trustSnapshot`) without demanding a signature, and the
 * human sign-off moves to where the artifact is produced: a client release
 * whose snapshot differs from the last one's is refused without a recorded
 * sign-off naming its digest (`bun run trust:release-check`).
 *
 * What stays named is the control itself. A change that weakens the extractor,
 * the release check, the tests that break them on purpose, or that writes the
 * sign-off ledger is not visible in any snapshot — the thing that would show
 * it is the thing that changed. It is no longer HELD per PR (#3189): the
 * release check runs from the LAST release's tree, so a candidate that
 * weakens these files never runs its own weakened check, and the baseline's
 * tool demands a sign-off naming the digest of the cumulative change to these
 * files (plus `scripts/release/**`, which calls the check) — `anchors-sha256`
 * (`trustAnchorDigest`, #3155, computed from the baseline to the candidate by
 * `controlDelta` in trust-snapshot.ts; a test pins the two together). Until M3
 * (`"enforcement": "record"` in the ledger) the release only RECORDS that
 * change and passes; from M3 it refuses. Per PR these files are shown with
 * that digest and never refused.
 * Each of these is anchor-only: nothing else lives in them to make a
 * signature routine. `guards.test.ts` pins that every entry is a tracked file
 * CODEOWNERS owns, and `trust-snapshot.test.ts` that `RELEASE_CONTROL_FILES`
 * (packages/protocol/tools/trust-snapshot.ts) lists exactly these paths.
 */
export const TRUST_ANCHOR_FILES: readonly TrustAnchorFile[] = [
  {
    path: 'docs/security/trust-signoffs.json',
    client: 'shared',
    anchors: 'the ledger of release sign-offs — an entry here IS the authorisation that lets a changed trust snapshot ship in a client',
  },
  {
    path: 'packages/protocol/tools/trust-snapshot.ts',
    client: 'shared',
    anchors: 'the trust snapshot extractor and release verdict — what it cannot read, no gate can see',
  },
  {
    path: 'packages/protocol/tools/trust-snapshot-cli.ts',
    client: 'shared',
    anchors: 'the trust snapshot CLI the local release path calls (trust:release-check)',
  },
  {
    path: 'packages/protocol/tools/trust-release.test.ts',
    client: 'shared',
    anchors: 'the test that makes the release PR and the release tag fail without a sign-off',
  },
  {
    path: 'packages/protocol/tools/trust-snapshot.test.ts',
    client: 'shared',
    anchors: 'the tests that break the trust snapshot on purpose — and name which roots are pinned',
  },
]

/**
 * The codeowner's login — the account `CODEOWNERS` names and
 * `RELEASE_REVIEW_REQUEST_LOGIN` (ci.ts) means, and the one `assert-identity`
 * refuses to open a fleet PR as (identity.ts). No longer read by the per-PR
 * gate (#3189: a trust-anchor change is not held on a PR). It mirrors
 * `TRUST_SIGNOFF_APPROVERS` in packages/protocol/tools/trust-snapshot.ts, the
 * list whose ledger entry lets a release ship — `trust-snapshot.test.ts` fails
 * if the two drift.
 *
 * Never a fleet identity: `llamenos-auto` reviews AS the fleet, and a sign-off
 * it could give would be the fleet clearing its own trust change.
 * `tests/orchestrator/write-gate-properties.test.ts` pins that.
 */
export const TRUST_ANCHOR_APPROVERS: readonly string[] = ['rhonda-rodododo']

/**
 * The supply chain: what decides how the app is built, tested, signed and
 * shipped, and what the scanners and reviewers see. Any PR may write these;
 * one that does needs a supply-chain-reviewer PASS (Opus) on its current head
 * (`decideReviewSet`, over the review-profiles table), and `fleet/verify`
 * names them (#3860). The two standing no-review rulings still hold: knope's
 * version-only release PR (#1944) and a bot-only dependency PR. Renamed from
 * `GRANT_EXCLUDED_PATHS` (#3866): lanes and grants no longer decide anything
 * about these paths; the list is the supply-chain reviewer's scope, shared
 * by both gates.
 *
 * This is NOT a never-write list and must not be confused with one:
 * `NEVER_WRITE_PATHS` is `SECRET_PATH_PATTERNS`, covers secrets only and
 * refuses outright.
 *
 * `.github/ci/` is intentionally absent: those are lint/tsc baseline files,
 * not part of the supply chain.
 */
export const SUPPLY_CHAIN_PATHS: readonly string[] = [
  '.github/workflows/',
  // The helper scripts the workflows run — the action-pinning guard, the failure
  // classifier, the changed-platform detector. Supply chain for the same reason
  // the workflows are, and infra owns them outright (#2875) the same way it owns
  // the workflows: its own PR writes them, a label on someone else's cannot.
  '.github/scripts/',
  '.github/actions/',
  // The rest of what decides what CI, the scanners and the labels will accept
  // (#2935). `.github/labels.yml` defines the labels the fleet reads (the
  // `-reviewer` profiles, the hold labels), so a PR able to edit it could
  // change what the fleet does with a label. The scanner suppressions and the audit allowlist are the files a
  // PR edits to make a finding disappear.
  // Prefixes, not one spelling each: GitHub accepts `.yml` and `.yaml` for the
  // dependabot config, and an alternate spelling must not be a way around the
  // exclusion.
  '.github/labels.',
  '.github/dependabot.',
  '.github/actionlint.',
  '.github/codeql/',
  '.github/ci/audit-allowlist.txt',
  '/.gitleaks.toml',
  '/.gitleaksignore',
  '/.trivyignore',
  '/.codeqlignore',
  '/deny.toml',
  // Tool-version pins and the MCP server list: both decide what code runs on a
  // contributor's or a runner's machine.
  '/.mise.toml',
  '/.mcp.json',
  // The human gate itself — in every location GitHub reads it from. `.github/`
  // is searched BEFORE the root, so a new `.github/CODEOWNERS` would silently
  // replace the one in force. The basename pattern covers all three locations
  // (root, `.github/`, `docs/`) at any depth, including ones not yet tracked.
  'CODEOWNERS',
  // Agent configuration, as a whole (#2935). Settings and hooks execute code and
  // the agent definitions steer every worker. This is also what makes the
  // fragments that DECLARE lane scope unreachable by a grant: they are owned by
  // no lane (infra's `Does NOT own`), so the gate reports a touch of one as
  // grant-excluded — a lane able to edit the scope judging it could widen its
  // own authority inside a branch, before any reviewer sees the diff. The one
  // way a fragment changes is the fragment route (#3537, `fragment-route.ts`):
  // a LANE-LESS PR whose only grant-excluded files are fragments and their
  // byte-identical rendered definitions. Nothing else under `.claude/` rides it.
  '.claude/',
  // Mac CI host code (#2867/#2935/#2723). Infra AUTHORS these — `mac` is a
  // fragment, not a lane, and reviews them — and a grant is refused them on
  // purpose: they execute on the shared self-hosted runner, or are the rail
  // judging it, so only infra's own PR may write them.
  'scripts/ci/mac-runner-disk-guard.sh',
  'scripts/mac-run.sh',
  'tests/runner-boundary.spec.ts',
  'deploy/',
  'Dockerfile*',
  'Caddyfile*',
  'knope.toml',
  // Dependency manifests. This same PR grants these to every lane so a worker
  // can PROPOSE adding a dependency rather than deleting the feature that
  // needed it (#1171 removed desktop call audio for exactly that reason).
  // That grant is for a lane writing the manifest on its OWN PR. It must not
  // also let an UNRELATED worker's PR write it: install-time code execution is
  // the most direct supply-chain reach there is. CODEOWNERS still puts a human
  // on any PR touching these either way — this keeps the automated gate from
  // being the weaker of the two. Caught by the fleet review on #1172.
  'package.json',
  // #3866: the orchestrator is the machinery that judges every PR, and the
  // release/CI scripts and toolchain manifests decide what builds and ships
  // — none of these matched before, so a `Cargo.lock` bump got no
  // supply-chain review. Basename patterns (no `/`) match the file NAME at
  // any depth: `Cargo.toml` is every crate's manifest, `Gemfile` also
  // `Gemfile.lock`.
  'orchestrator/',
  'scripts/release/',
  'scripts/ci/',
  'scripts/verify-build.sh',
  'bun.lock',
  // `bun patch` diffs: code the frozen install writes into a dependency (#3996).
  'patches/',
  'Cargo.toml',
  'Cargo.lock',
  'Package.swift',
  'Package.resolved',
  'Gemfile',
  'build.gradle.kts',
  'settings.gradle.kts',
  'libs.versions.toml',
  'gradle-wrapper.properties',
  // #3866 gate F6: the rest of the build's trust base the list missed. The
  // wrapper JAR is executable code the build runs; `gradlew` (and `gradlew.bat`)
  // is the entry point; `gradle.properties` carries JVM/build flags. Basename
  // patterns, so they match at any depth like the manifests above.
  'gradle-wrapper.jar',
  'gradlew',
  'gradle.properties',
  // Rust toolchain pins at any depth (root, apps/desktop, packages/crypto) —
  // they decide which compiler builds the shipped artifacts.
  'rust-toolchain',
  // Alternate Dockerfile spellings (`foo.Dockerfile`) the `Dockerfile*`
  // basename prefix does not catch.
  '*.Dockerfile',
]

/**
 * Carve-outs from `SUPPLY_CHAIN_PATHS` (#3213): files under an excluded
 * prefix that are not the supply chain the prefix protects, so a full-stack PR
 * from another lane may write them and the owning lane reviews, exactly as for
 * `.github/ci/` (which is carved out by never being listed).
 *
 * `deploy/` is excluded because it holds what provisions, builds and ships the
 * server: the Ansible roles and inventories, the compose files, the
 * Dockerfiles, the Helm charts. It also holds `deploy/docker/tests/`, whose
 * TypeScript sources are Playwright specs and their helpers, driven by the
 * `run-*-e2e.sh` runners against a live Asterisk, plus `*.test.ts` unit specs
 * that `vitest.unit.config.ts` collects and CI runs. They RUN in CI, as every
 * test in the repo does (`apps/worker/__tests__/` is writable by any lane for
 * the same reason), but none builds, signs, publishes or deploys anything and
 * none is part of what ships to a host, so a cross-lane PR adding one grants no
 * reach the lane's own test directories do not already grant. With the bare `deploy/` prefix a cross-lane fix
 * that removed an API route could not also migrate the e2e that called it, so
 * the test migration split off into a stacked PR that could not merge first
 * (#3133 / #3212) — a split that protected nothing.
 *
 * The discriminator is deliberately BOTH halves: under `deploy/docker/tests/`
 * AND a `.ts` file. The same directory holds compose overlays, shell runners,
 * pjsip/extensions configs and an awk script, which run, provision or are fed
 * to the carrier simulator, so they stay excluded. Do not widen this to
 * `deploy/**` `*.ts`, to a whole tests directory, or to any path that runs
 * during a deploy. A tighter rule, "referenced by no workflow", was
 * considered and rejected: the unit specs ARE reached by CI through the vitest
 * include glob rather than a workflow reference, so it would exclude the very
 * files the incident needed, and a PR could add a reference in the same diff
 * anyway (`.github/workflows/` stays excluded for that).
 *
 * `tests/orchestrator/grant-exclusion-exceptions.test.ts` pins both
 * directions: these files pass, every neighbour is still refused.
 */
export const GRANT_EXCLUSION_EXCEPTIONS: readonly GrantException[] = [
  {
    under: 'deploy/docker/tests/',
    extension: '.ts',
    reason:
      'Playwright and unit test sources and their helpers: they run as tests (by hand via run-*-e2e.sh, or in CI via the vitest unit include) and are never built into, shipped to or run during a deploy',
  },
]

/** The changed files that are supply chain: writable on every branch, and always security-reviewed (#3860). */
export function supplyChainFiles(changedFiles: readonly string[]): string[] {
  return changedFiles.filter((file) => isGrantExcluded(file, SUPPLY_CHAIN_PATHS, GRANT_EXCLUSION_EXCEPTIONS))
}

export const MAX_ATTEMPTS_PER_ITEM = 3

export const LIMITS: Limits = {
  maxDispatchesPerHour: 8,
  consecutiveFailuresToHalt: 3,
  quotaCooldownMs: 3_600_000,
}

export const PROJECT_COLUMNS = {
  next: 'Next-up',
  inProgress: 'In Progress',
  inReview: 'In Review',
  blocked: 'Blocked',
  done: 'Done',
} as const

export const MIN_BODY_CHARS = 200
