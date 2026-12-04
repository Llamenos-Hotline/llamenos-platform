/**
 * The review volley's expert roster, and the decision of which experts a PR
 * needs (spec §8, §9, amendment A3).
 *
 * The roster is config (`orchestrator/volley/roster.json`, read from
 * origin/main, never from the PR head). Selection is a pure function of the
 * PR's facts and the roster. It reuses today's gate rules by import, never by
 * copy: the tier rule is `tierFor` (impact.ts), bot provenance is
 * `REVIEW_SKIP_AUTHORS` + `commitsAllBotAuthored` (ci.ts), and the release PR
 * is whatever `releasePrShape` (release-shape.ts) decided for the caller.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { REVIEW_SKIP_AUTHORS, commitsAllBotAuthored, loginOf, type PrCommitIdentity } from '../ci.js'
import { agentInstructionHit, isAgentInstructionFile, isGeneratedArtifactPath, tierFor, tierForFile } from '../impact.js'
import { VOLLEY_DIR, resolveFleetHomePath } from '../paths.js'
import { isCryptoDescription } from '../review.js'

/** The harnesses an expert can run in (spec §2.4). Wider than config.ts's
 *  `EngineId`, which names only the worker engines. */
export const VOLLEY_ENGINES = ['claude', 'codex', 'kimi', 'opencode'] as const
export type VolleyEngine = (typeof VOLLEY_ENGINES)[number]

export const EXEMPTIONS = ['bot-authored', 'release-pr', 'low-tier', 'review-and-merge'] as const
/**
 * Why a PR passes, or passes on a reduced review, without the full selection.
 * `selectExperts` decides the first three; `review-and-merge` is the
 * operator's escape hatch and is posted by that skill, never selected here.
 */
export type Exemption = (typeof EXEMPTIONS)[number]

/**
 * The expert that still runs, in its lite budget, on a `low-tier` PR (§8:
 * "`engineering` runs in its lite budget"). `loadRoster` refuses a roster
 * without it, so a low-tier selection can never name a missing expert.
 */
export const LOW_TIER_EXPERT = 'engineering'

/**
 * The expert a PR's crypto CONTENT summons: its crypto globs, or its own
 * prose through today's description trigger (`isCryptoDescription`,
 * review.ts). Like today's content-derived crypto profile, it outranks the
 * `bot-authored` and `low-tier` exemptions.
 */
export const CRYPTO_EXPERT = 'crypto'

/**
 * The expert every change to what an agent OBEYS summons: agent-instruction
 * files (impact.ts: `agentInstructionHit`, `isAgentInstructionFile`) and
 * the volley's own reviewer config, both prompt-injection surfaces. Also
 * forced onto a bot PR that crypto content pulls out of its exemption.
 */
export const SECURITY_EXPERT = 'security'

/** The volley's reviewer config: expert prompts, the roster, the skill lock. */
export const REVIEWER_CONFIG_DIR = 'orchestrator/volley/'

/** Experts `loadRoster` insists on, because selection names them in code. */
const REQUIRED_EXPERTS = [
  [LOW_TIER_EXPERT, 'the expert a low-tier PR still gets'],
  [CRYPTO_EXPERT, 'the expert crypto content summons'],
  [SECURITY_EXPERT, 'the expert agent-instruction changes summon'],
] as const

/** The label that summons an expert by hand (spec §3): `review:<expert>`. */
export const SUMMON_LABEL_PREFIX = 'review:'

/**
 * Glob syntax, one dialect for every runtime: `**` is any number of whole
 * path segments (zero included) and must stand as a whole segment; `*` and
 * `?` stay inside one segment; dotfiles are not special; no segment may be
 * empty (`docs/`, `/src/**`, `a//b` are refused, never guessed at).
 * `path.matchesGlob` is not used because node and bun disagree
 * on dotfiles (`.github/x` against `**`), and the tests run on one while the
 * daemon runs on the other.
 */
function globToRegExp(glob: string): RegExp {
  const segments = glob.split('/')
  if (segments.some((s) => s === '')) {
    throw new Error(`glob ${JSON.stringify(glob)}: empty path segment (a leading, trailing or doubled "/")`)
  }
  if (segments.some((s) => s.includes('**') && s !== '**')) {
    throw new Error(`glob ${JSON.stringify(glob)}: "**" must be a whole path segment`)
  }
  let re = ''
  segments.forEach((seg, i) => {
    const last = i === segments.length - 1
    if (seg === '**') {
      re += last ? '.*' : '(?:[^/]+/)*'
      return
    }
    re += seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    if (!last) re += '/'
  })
  return new RegExp(`^${re}$`)
}

export function globMatches(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path)
}

function inGlobs(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => globMatches(path, g))
}

const Glob = z.string().min(1).superRefine((g, ctx) => {
  try {
    globToRegExp(g)
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : String(e) })
  }
})

const GlobList = z.array(Glob).min(1)

const ExpertSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/)
    .refine((n) => !(EXEMPTIONS as readonly string[]).includes(n), { message: 'an expert may not share a name with an exemption' }),
  /** The env var holding this expert's GitHub App id. */
  appIdEnv: z.string().min(1),
  /** The App's private key; only ever used to mint installation tokens. */
  keyFile: z.string().min(1),
  engine: z.enum(VOLLEY_ENGINES),
  fallback: z.enum(VOLLEY_ENGINES).optional(),
  model: z.string().min(1).optional(),
  /** Selected when the PR touches a matching path and, when set,
   *  `minChangedLines` lines change across those paths. */
  globs: GlobList,
  /** Only files `tierForFile` (impact.ts) rates at this tier or above count
   *  toward `globs`. 2 means "reviewable code": the tier rule's own
   *  ordering keeps trust anchors, high-impact paths, secrets and agent
   *  instructions at Tier 2 even when they are `.md` or under `docs/`. */
  minTier: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  /** Selected when the PR touches a matching path, whatever its size. */
  alwaysGlobs: GlobList.optional(),
  minChangedLines: z.number().int().nonnegative().optional(),
  skills: z.array(z.string().min(1)).min(1),
  turnCap: z.strictObject({ review: z.number().int().positive(), followup: z.number().int().positive() }),
  tokenBudgetPerPr: z.number().int().positive(),
})

export type Expert = z.infer<typeof ExpertSchema>

/**
 * The gate App's id variables, as `github-app.ts` names them. Spelled here
 * rather than imported: the credential rail (forgery-rails.ts) admits only
 * the volley client to that module. roster.test.ts pins the prefix against
 * github-app.ts. Expert keys must live under `VOLLEY_DIR`, which the gate
 * App's key never does (roster.test.ts pins that too); `expertApp`
 * (github.ts) also refuses the gate key at its resolved, overridable path.
 */
export const GATE_APP_ENV_PREFIX = 'FLEET_REVIEW_APP_'

const keyPathOf = (e: { keyFile: string }): string => resolve(resolveFleetHomePath(e.keyFile))

/** A path's real location when it exists, so two spellings of one file compare equal. */
function canonical(p: string): string {
  const abs = resolve(p)
  return existsSync(abs) ? realpathSync(abs) : abs
}

/**
 * The roster's Apps, resolved against `env`: no two experts may hold the same
 * App id (two variables with one value included) or the same key file, and
 * none may hold the gate App's id or its (possibly overridden) key. An unset
 * id is left to `expertToken`, which refuses it at mint time.
 */
function resolvedAppProblems(experts: readonly Expert[], env: Record<string, string | undefined>): string[] {
  const problems: string[] = []
  const gateId = (env[`${GATE_APP_ENV_PREFIX}ID`] ?? '').trim()
  const gateKeyOverride = (env[`${GATE_APP_ENV_PREFIX}KEY_PATH`] ?? '').trim()
  const ids = new Map<string, string>()
  const keys = new Map<string, string>()
  for (const e of experts) {
    const id = (env[e.appIdEnv] ?? '').trim()
    if (id !== '') {
      if (id === gateId) problems.push(`expert ${e.name}: ${e.appIdEnv} holds the gate App's id`)
      const other = ids.get(id)
      if (other !== undefined) problems.push(`expert ${e.name}: its App id is ${other}'s too`)
      ids.set(id, e.name)
    }
    const key = canonical(keyPathOf(e))
    if (gateKeyOverride !== '' && key === canonical(gateKeyOverride)) problems.push(`expert ${e.name}: its key file is the gate App's key`)
    const otherKey = keys.get(key)
    if (otherKey !== undefined) problems.push(`expert ${e.name}: its key file is ${otherKey}'s too`)
    keys.set(key, e.name)
  }
  return problems
}

/**
 * Which harness engines have been verified live in the sandbox
 * (`orchestrator/volley/engines.json`): lockdown, tool restriction, egress
 * and usage parsing probed against the real binary while logged in. codex is
 * implemented from its docs but has never run logged in here.
 */
const EngineStatusSchema = z.strictObject(
  Object.fromEntries(VOLLEY_ENGINES.map((e) => [e, z.strictObject({ verified: z.boolean() })])) as Record<VolleyEngine, z.ZodObject<{ verified: z.ZodBoolean }>>,
)
export type EngineStatus = Readonly<Record<VolleyEngine, { verified: boolean }>>
export const ENGINE_STATUS_FILE = fileURLToPath(new URL('../../volley/engines.json', import.meta.url))

/** Validates `engines.json`. Every engine must be listed. */
export function loadEngineStatus(raw: unknown): EngineStatus {
  return EngineStatusSchema.parse(raw)
}

const defaultEngineStatus = (): EngineStatus => loadEngineStatus(JSON.parse(readFileSync(ENGINE_STATUS_FILE, 'utf8')))

const RosterSchema = z.strictObject({
  experts: z.array(ExpertSchema).min(1),
  /**
   * The explicit override for an engine `engines.json` marks unverified: a
   * roster may name it (as an expert's engine or fallback) only when it is
   * listed here. The harness still refuses an engine it cannot confine.
   */
  allowUnverifiedEngines: z.array(z.enum(VOLLEY_ENGINES)).optional(),
})
  .refine((r) => new Set(r.experts.map((e) => e.name)).size === r.experts.length, { message: 'duplicate expert name' })
  .refine((r) => new Set(r.experts.map((e) => e.appIdEnv)).size === r.experts.length, { message: 'two experts share an App id variable' })
  .refine((r) => new Set(r.experts.map(keyPathOf)).size === r.experts.length, { message: 'two experts share a key file' })
  .superRefine((r, ctx) => {
    for (const e of r.experts) {
      if (e.appIdEnv.startsWith(GATE_APP_ENV_PREFIX)) ctx.addIssue({ code: 'custom', message: `expert ${e.name}: ${e.appIdEnv} is the gate App's variable` })
      if (!keyPathOf(e).startsWith(resolve(VOLLEY_DIR) + sep)) ctx.addIssue({ code: 'custom', message: `expert ${e.name}: its key file must live under ${VOLLEY_DIR}, never the gate App's key` })
    }
  })
  .superRefine((r, ctx) => {
    for (const [name, role] of REQUIRED_EXPERTS) {
      if (!r.experts.some((e) => e.name === name)) ctx.addIssue({ code: 'custom', message: `the roster must include "${name}", ${role}` })
    }
  })

/** Experts naming an unverified engine that the roster does not explicitly allow. */
function unverifiedEngineProblems(experts: readonly Expert[], allowed: readonly VolleyEngine[], status: EngineStatus): string[] {
  return experts.flatMap((e) => [['engine', e.engine] as const, ['fallback', e.fallback] as const].flatMap(([role, engine]) =>
    engine === undefined || status[engine].verified || allowed.includes(engine)
      ? []
      : [`expert ${e.name}: its ${role} ${engine} is unverified (engines.json); list it in allowUnverifiedEngines to use it anyway`]))
}

/** Parse `roster.json` and resolve its Apps against `env`. Throws, naming
 *  every problem, on anything malformed, any App the rules above refuse, or
 *  an unverified engine (`engines`, default `engines.json`) not explicitly allowed. */
export function loadRoster(json: unknown, env: Record<string, string | undefined> = process.env, engines: EngineStatus = defaultEngineStatus()): Expert[] {
  const parsed = RosterSchema.safeParse(json)
  if (!parsed.success) throw new Error(`invalid volley roster: ${z.prettifyError(parsed.error)}`)
  const problems = [
    ...unverifiedEngineProblems(parsed.data.experts, parsed.data.allowUnverifiedEngines ?? [], engines),
    ...resolvedAppProblems(parsed.data.experts, env),
  ]
  if (problems.length > 0) throw new Error(`invalid volley roster: ${problems.join('; ')}`)
  return parsed.data.experts
}

/** What selection needs to know about a PR. */
export interface PrFacts {
  author: string
  labels: readonly string[]
  /** The PR's title and body, concatenated; `''` when none is available. */
  body: string
  /** Every changed path, with its added + deleted line count. */
  files: readonly { path: string; changes: number }[]
  /** `releasePrShape(...).ok` from the caller: knope's branch AND a
   *  version-only diff over the files knope.toml lists. */
  isRelease: boolean
  /** The PR's commits as GitHub reports them; `undefined` when the read failed. */
  commits: readonly PrCommitIdentity[] | undefined
  /** The head the selection is for; the commit list must include it. */
  headSha: string
}

export interface Selection {
  /** Expert names, in roster order. */
  experts: string[]
  exemption?: Exemption
  /** Why each selected expert is in, keyed by name; the exemption's reason
   *  under the exemption's own name when one applies; and each unknown
   *  `review:x` label under the label itself. Expert names cannot contain
   *  `:` and may not equal an exemption, so the keys never collide. */
  reasons: Record<string, string>
}

/**
 * Is this PR's provenance automated: knope's release PR, or a Dependabot PR
 * whose every commit is the bot's?
 *
 * The adapter for the scope guard's automated-provenance predicate, which
 * #3318 adds. Until that lands, it is today's gate rule from `decideReviewGate`
 * (ci.ts): the author is in `REVIEW_SKIP_AUTHORS` and `commitsAllBotAuthored`
 * holds for the judged head. When #3318 lands, this body becomes a call to its
 * predicate, and nothing else in the volley changes.
 */
export function isAutomatedProvenance(pr: Pick<PrFacts, 'author' | 'isRelease' | 'commits' | 'headSha'>): 'release-pr' | 'bot-authored' | undefined {
  if (pr.isRelease) return 'release-pr'
  const author = loginOf(pr.author)
  if (author === undefined || !REVIEW_SKIP_AUTHORS.some((a) => a.toLowerCase() === author)) return undefined
  return commitsAllBotAuthored(pr.commits, pr.headSha).ok ? 'bot-authored' : undefined
}

/**
 * The experts named by `review:<expert>` labels. A label naming no expert is
 * not a summons, but it is never dropped without a word: it comes back in
 * `unknown`, keyed by the label, for the check summary. A typo must not wedge
 * the PR's routing, and must not vanish either.
 */
function summonedByLabel(labels: readonly string[], roster: readonly Expert[]): { summoned: Set<string>; unknown: Record<string, string> } {
  const names = new Set(roster.map((e) => e.name))
  const summoned = new Set<string>()
  const unknown: Record<string, string> = {}
  for (const label of labels) {
    if (!label.toLowerCase().startsWith(SUMMON_LABEL_PREFIX)) continue
    const name = label.slice(SUMMON_LABEL_PREFIX.length).trim().toLowerCase()
    if (names.has(name)) summoned.add(name)
    else unknown[label] = 'unknown expert label'
  }
  return { summoned, unknown }
}

function inAlwaysGlobs(path: string, expert: Expert): boolean {
  return expert.alwaysGlobs !== undefined && inGlobs(path, expert.alwaysGlobs)
}

/** `globs`, counting only files `tierForFile` rates at `minTier` or above. */
function inTieredGlobs(path: string, expert: Expert): boolean {
  return inGlobs(path, expert.globs) && tierForFile(path).tier >= (expert.minTier ?? 0)
}

/**
 * Does a change to `path` concern `expert`: does the path match its
 * always-globs, or its globs at `minTier` or above? Exactly the per-path test
 * glob selection makes, without the `minChangedLines` size threshold, which
 * is about a whole PR, not one path.
 */
export function concernsExpert(path: string, expert: Expert): boolean {
  return inAlwaysGlobs(path, expert) || inTieredGlobs(path, expert)
}

/** Why `expert` is selected by its globs, or `undefined` when it is not. */
function globReason(expert: Expert, files: PrFacts['files']): string | undefined {
  const always = files.find((f) => inAlwaysGlobs(f.path, expert))
  if (always !== undefined) return `${always.path} matches its always-globs`
  const matched = files.filter((f) => inTieredGlobs(f.path, expert))
  if (matched.length === 0) return undefined
  const first = matched[0]?.path ?? ''
  const more = matched.length > 1 ? ` and ${matched.length - 1} more` : ''
  if (expert.minChangedLines === undefined) return `${first}${more} match its globs`
  // Generated artifacts are not reviewable lines (impact.ts); they never
  // push a PR over a size threshold.
  const lines = matched.filter((f) => !isGeneratedArtifactPath(f.path)).reduce((n, f) => n + f.changes, 0)
  if (lines < expert.minChangedLines) return undefined
  return `${lines} changed lines in its globs (${first}${more}), at least ${expert.minChangedLines}`
}

/** Why the PR's content summons experts regardless of exemptions: crypto
 *  content, and changes to agent instructions or reviewer config. */
function contentSummons(pr: PrFacts, roster: readonly Expert[]): Map<string, string> {
  const summons = new Map<string, string>()
  const crypto = roster.find((e) => e.name === CRYPTO_EXPERT)
  const cryptoPaths = crypto === undefined ? undefined : globReason(crypto, pr.files)
  if (cryptoPaths !== undefined) summons.set(CRYPTO_EXPERT, cryptoPaths)
  else if (isCryptoDescription(pr.body)) summons.set(CRYPTO_EXPERT, 'the PR description describes a crypto change')
  const instruction = pr.files.find((f) =>
    agentInstructionHit(f.path) !== undefined || isAgentInstructionFile(f.path) || f.path.startsWith(REVIEWER_CONFIG_DIR))
  if (instruction !== undefined) summons.set(SECURITY_EXPERT, `${instruction.path} is agent instructions or reviewer config`)
  return summons
}

/**
 * Which experts review this PR, or which exemption lets it pass.
 *
 * Order follows today's `decideReviewGate`:
 *  1. A `review:<expert>` label outranks every exemption, as a reviewer label
 *     does today. An unknown `review:x` label summons nobody and is reported
 *     in `reasons` under the label.
 *  2. With no label summons, knope's release PR passes with no experts. Its
 *     content cannot lift that (today's rule: a release PR's version bump in
 *     `packages/crypto/Cargo.toml` or its changelog prose is noise).
 *  3. Content summons (`contentSummons`) are computed BEFORE the remaining
 *     exemptions and outrank them, like today's content-derived crypto
 *     profile.
 *  4. With no summons of either kind, an all-bot Dependabot PR passes with no
 *     experts (A3). A bot PR that crypto content summons gets `security` too.
 *  5. With no summons of either kind, `tierFor` below Tier 2 is `low-tier`,
 *     and only `LOW_TIER_EXPERT` runs, in its lite budget. This is today's
 *     exact condition, `tier < 2 && set.profiles.length === 0`.
 *  6. Otherwise: every summons, plus glob selection.
 */
export function selectExperts(pr: PrFacts, roster: readonly Expert[]): Selection {
  const { summoned, unknown } = summonedByLabel(pr.labels, roster)
  const forced = new Map<string, string>([...summoned].map((n) => [n, `summoned by label ${SUMMON_LABEL_PREFIX}${n}`]))
  const automated = forced.size === 0 ? isAutomatedProvenance(pr) : undefined

  if (automated === 'release-pr') {
    return { experts: [], exemption: 'release-pr', reasons: { ...unknown, 'release-pr': 'knope\'s version-only release PR — no review' } }
  }

  for (const [name, why] of contentSummons(pr, roster)) if (!forced.has(name)) forced.set(name, why)

  if (forced.size === 0 && automated === 'bot-authored') {
    return {
      experts: [], exemption: 'bot-authored',
      reasons: { ...unknown, 'bot-authored': `authored by ${pr.author}, every commit a bot's — no LLM review` },
    }
  }
  if (automated === 'bot-authored' && !forced.has(SECURITY_EXPERT)) {
    forced.set(SECURITY_EXPERT, 'a bot PR that crypto content pulled out of its exemption gets a supply-chain review')
  }

  if (forced.size === 0) {
    const { tier, reasons } = tierFor(pr.files.map((f) => f.path))
    if (tier < 2) {
      return {
        experts: [LOW_TIER_EXPERT], exemption: 'low-tier',
        reasons: {
          ...unknown,
          [LOW_TIER_EXPERT]: `tier ${tier}: runs in its lite budget`,
          'low-tier': reasons.join('; ') || 'no changed files',
        },
      }
    }
  }

  const experts: string[] = []
  const reasons: Record<string, string> = { ...unknown }
  for (const expert of roster) {
    const why = forced.get(expert.name) ?? globReason(expert, pr.files)
    if (why === undefined) continue
    experts.push(expert.name)
    reasons[expert.name] = why
  }
  return { experts, reasons }
}
