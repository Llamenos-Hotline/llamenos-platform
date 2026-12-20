import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  CRYPTO_SECURITY_REVIEWER_AGENT, SUPPLY_CHAIN_REVIEWER_AGENT, DIFF_SCOPE_CONTRACT, READ_ONLY_CONTRACT, VERDICT_CONTRACT,
  prClaimSection, reviewFilesSection,
  type PrClaim, type invokeVerifierEngine,
} from './review.js'
import { reviewDiffSection, type ReviewDiffPlan } from './review-diff.js'
import { readValidatedReviewLessons, reviewLessonSection, type ReviewLesson } from './review-lessons.js'

/**
 * Reviewer PROFILES — the registry half of `fleet/review` (#1158).
 *
 * One check, one job. `fleet-review.yml` fires when a review is REQUESTED
 * from `llamenos-auto` (or `rhonda-rodododo` on a release PR), works out
 * which reviews to run, runs them concurrently inside that one job, and
 * reports a single `fleet/review`. There is no `fleet/review/<agent>` check
 * any more and no label fires anything: #1092's per-specialist checks were
 * N jobs and N required-looking contexts for one decision, and a PR could
 * sit unmergeable behind `fleet/review/<agent> has no PASS for this diff`
 * with no path forward (#1086).
 *
 * This module resolves a PROFILE NAME to the agent definition that gives it
 * its expertise. A profile gets into the review set two ways:
 *   - a PR label naming it (`crypto-security-reviewer`) — the explicit ask,
 *     and the thing the job clears once that review has passed;
 *   - the PR's own content — a crypto diff gets the crypto review whether or
 *     not anyone remembered the label (`profilesFromContent`, ci.ts).
 *
 * A PROFILE NAME SELECTS CODE TO RUN, so it is untrusted wherever it comes
 * from and is resolved against the agent registry of the trusted BASE
 * checkout — fail closed:
 *   - it must match `REVIEWER_NAME_RE` exactly (lowercase `[a-z0-9-]`,
 *     ending `-reviewer`, bounded length): no path separator, no `.`, no
 *     traversal, nothing a shell could interpret;
 *   - it must equal, byte for byte, the stem of a regular file in the
 *     registry directory LISTING (the path is never built from the name
 *     until the listing has produced a matching entry, and a symlink is
 *     refused);
 *   - that file's own frontmatter `name:` must equal the name too.
 * Anything else FAILS `fleet/review` with the rule it broke — never a skip,
 * and never silently "no review needed". A reviewer that quietly does not
 * run is worse than one that errors, because the PR looks reviewed.
 */

export const REVIEWER_LABEL_SUFFIX = '-reviewer'

/** Relative to the trusted BASE checkout — never the head export, which has
 *  `.claude/` stripped anyway (`REVIEWER_CONTROL_NAMES`, review.ts). A PR that
 *  ADDS a reviewer profile cannot use it until that definition has merged. */
export const AGENT_REGISTRY_DIR = '.claude/agents'

const REVIEWER_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-reviewer$/
const REVIEWER_NAME_MAX = 64

/**
 * Whether a PR label is asking for a reviewer profile at all. Deliberately
 * case-INSENSITIVE: `Crypto-Security-REVIEWER` is a request here, and then
 * fails `resolveReviewerLabel`'s lowercase-only grammar, loudly. A label the
 * repo uses for anything else (`crypto`, `security`, `lane:infra`) is simply
 * not a reviewer request and is left alone.
 */
export function isReviewerLabel(label: string): boolean {
  return label.toLowerCase().endsWith(REVIEWER_LABEL_SUFFIX)
}

export interface ReviewerProfile {
  agent: string
  /** The agent definition's body, frontmatter removed — the profile's own
   *  instructions, read from the trusted base checkout. */
  instructions: string
  /**
   * The CLAUDE model this profile's definition pins in its frontmatter
   * `model:` line, or `undefined` when it pins none. This is the only
   * per-profile model dial the review engine has: it replaces
   * `FLEET_REVIEW_MODEL` for this profile, and only on a run where claude is
   * the engine (always the first choice for the crypto profile, see
   * `profileEngineInputs`) — kimi never receives a claude model id (see
   * `invokeVerifierEngine`). Read from the trusted BASE registry like the
   * rest of the definition, and held to `REVIEWER_MODEL_RE` because it
   * reaches `claude --model` as an argv element.
   */
  model?: string
}

/** A pinned model is an alias (`opus`) or a full id (`claude-fable-5-2`):
 *  lowercase `[a-z0-9._-]`, starting alphanumeric so it can never read as a
 *  flag. Anything else is refused rather than passed to a CLI. */
const REVIEWER_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

export type ReviewerResolution = { ok: true; profile: ReviewerProfile } | { ok: false; reason: string }

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/

/**
 * Resolves a reviewer profile NAME (a label, or one derived from the PR's
 * content) to an agent definition in `registryDir`, or refuses with a
 * reason. See the module comment for every rule; each one is a separate
 * refusal so the failing check says exactly which rule the name broke.
 */
export async function resolveReviewerLabel(label: string, registryDir: string): Promise<ReviewerResolution> {
  if (!isReviewerLabel(label)) {
    return { ok: false, reason: `"${label}" does not end in "${REVIEWER_LABEL_SUFFIX}" — not a reviewer profile` }
  }
  if (label.length > REVIEWER_NAME_MAX || !REVIEWER_NAME_RE.test(label)) {
    return {
      ok: false,
      reason: `"${label}" is not a well-formed reviewer profile name (lowercase [a-z0-9-], ending "${REVIEWER_LABEL_SUFFIX}", ` +
        `at most ${REVIEWER_NAME_MAX} characters) — refusing to derive an agent from it`,
    }
  }
  let entries: import('node:fs').Dirent[]
  try {
    entries = await readdir(registryDir, { withFileTypes: true })
  } catch (e) {
    return { ok: false, reason: `the agent registry ${registryDir} could not be read: ${e instanceof Error ? e.message : String(e)}` }
  }
  const fileName = `${label}.md`
  const entry = entries.find((e) => e.name === fileName)
  if (entry === undefined) {
    return {
      ok: false,
      reason: `no agent definition "${fileName}" in the base checkout's ${registryDir} — unknown reviewer profile "${label}". ` +
        'A new profile must merge its agent definition before anything can run it.',
    }
  }
  if (!entry.isFile()) {
    return { ok: false, reason: `${registryDir}/${fileName} is not a regular file (a symlink or directory) — refusing it` }
  }
  let text: string
  try {
    text = await readFile(join(registryDir, entry.name), 'utf8')
  } catch (e) {
    return { ok: false, reason: `${registryDir}/${fileName} could not be read: ${e instanceof Error ? e.message : String(e)}` }
  }
  const match = FRONTMATTER_RE.exec(text.replace(/\r\n/g, '\n'))
  if (match === null) {
    return { ok: false, reason: `${registryDir}/${fileName} has no frontmatter block — not an agent definition` }
  }
  const nameLine = (match[1] ?? '').split('\n').find((l) => l.startsWith('name:'))
  const declared = nameLine?.slice('name:'.length).trim()
  if (declared !== label) {
    return {
      ok: false,
      reason: `${registryDir}/${fileName} declares name "${declared ?? '(none)'}", not "${label}" — refusing a mismatched definition`,
    }
  }
  const instructions = (match[2] ?? '').trim()
  if (instructions.length === 0) {
    return { ok: false, reason: `${registryDir}/${fileName} has an empty body — a reviewer with no instructions is not a review` }
  }
  // Claude Code's own `inherit` means "no override"; it is not a model id.
  const modelLine = (match[1] ?? '').split('\n').find((l) => l.startsWith('model:'))
  const declaredModel = modelLine?.slice('model:'.length).trim()
  if (declaredModel !== undefined && declaredModel !== 'inherit' && !REVIEWER_MODEL_RE.test(declaredModel)) {
    return {
      ok: false,
      reason: `${registryDir}/${fileName} declares model "${declaredModel}", which is not a well-formed model id ` +
        '(lowercase [a-z0-9._-], starting alphanumeric, at most 64 characters) — refusing to pass it to the engine',
    }
  }
  const model = declaredModel === undefined || declaredModel === 'inherit' ? undefined : declaredModel
  return { ok: true, profile: { agent: label, instructions, ...(model === undefined ? {} : { model }) } }
}

/**
 * A profile's prompt: its own agent definition first (the expertise), then
 * the SAME read-only, diff-scope and verdict contracts the general reviewer
 * gets (review.ts), then the PR, the export path as data, and the diff.
 *
 * `DIFF_SCOPE_CONTRACT` is not optional here and it is the same copy the
 * generalist reads (#1664): the reviewer that rejected #1653 on two UNCHANGED
 * lines was a profile, not the generalist, and a profile told only "FAIL on
 * any defect in that scope" with no attribution rule reads its own expertise
 * as the whole scope. A specialist is MORE likely to hit this than the
 * generalist, not less — its checklist is written against the codebase rather
 * than against the diff, so everything its eye lands on looks in bounds.
 *
 * `prClaimSection` is the SAME copy the generalist reads (#1696), and this
 * is the half that was load-bearing: the reviewer that rejected #1653 — a
 * type rename whose body said exactly that — was a PROFILE, not the
 * generalist. The stated intent is what makes an in-scope change recognisable
 * as in-scope. It carries its own untrusted-input framing with it, so the body
 * can never be fenced on one path and bare on the other.
 */
export function buildProfileReviewPrompt(
  profile: ReviewerProfile, pr: string, diff: ReviewDiffPlan, changedFiles: readonly string[], exportDir: string,
  claim?: PrClaim, baseDir?: string, lessons?: readonly ReviewLesson[],
): string {
  const lessonText = reviewLessonSection(lessons ?? readValidatedReviewLessons(), changedFiles)
  return `${profile.instructions}\n\n` +
    '## How this review runs\n\n' +
    `You are the \`${profile.agent}\` reviewer for this pull request. You run CONCURRENTLY WITH, and ` +
    'never instead of, the general non-author review: judge only what your expertise covers, and report ' +
    'a `(blocking)` finding for any defect in that scope THAT THIS DIFF IS RESPONSIBLE FOR — a blocking ' +
    'finding from you requests changes on the PR even when every other reviewer passed, so the scope rule ' +
    'below is as binding on you as your checklist is.\n\n' +
    `${READ_ONLY_CONTRACT}\n\n${DIFF_SCOPE_CONTRACT}\n\n${VERDICT_CONTRACT}\n\n` +
    `${lessonText === '' ? '' : `${lessonText}\n`}` +
    `${prClaimSection(pr, claim)}\n\n${reviewFilesSection(changedFiles, exportDir, baseDir)}\n\n` +
    `${reviewDiffSection(diff)}\n`
}

/**
 * What a profile decides about the engine that runs it — spread into
 * `invokeVerifierEngine` by both profile paths (the CI gate and
 * `review-and-merge`), so the two cannot disagree.
 *
 * Decided here, where the profile is known: `crypto-security-reviewer` and
 * `supply-chain-reviewer` require the claude engine whatever
 * `FLEET_REVIEW_PRIMARY` says — both pin a claude model (Fable and Opus
 * respectively), which kimi cannot honour. The engine is chosen per reviewer
 * session, so every other reviewer in the same run (the general one included)
 * still follows the dial.
 *
 * The pinned model travels as a PIN, so a run on an engine that cannot honour
 * it says so (`EngineRun.modelPinNotice`).
 */
export function profileEngineInputs(
  profile: ReviewerProfile,
): Pick<Parameters<typeof invokeVerifierEngine>[0], 'modelPin' | 'requiredEngine'> {
  return {
    ...(profile.model === undefined ? {} : { modelPin: profile.model }),
    ...(profile.agent === CRYPTO_SECURITY_REVIEWER_AGENT || profile.agent === SUPPLY_CHAIN_REVIEWER_AGENT
      ? { requiredEngine: 'claude' } : {}),
  }
}
