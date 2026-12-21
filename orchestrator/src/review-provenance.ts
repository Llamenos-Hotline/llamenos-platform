/**
 * What one review session ran on and was handed (#3575).
 *
 * A review verdict is one sample from a nondeterministic reviewer. Two runs on
 * one head that disagree mean something only if they were given the same
 * inputs: the engine comes from a dial, an engine can be replaced by its
 * fallback, and the brief carries a truncated copy of a description that can
 * be edited afterwards. Each session therefore records its engine, model and
 * the digests of its inputs (`EngineRun.sessions`, review.ts).
 *
 * HASHES ONLY: the brief holds the PR description, and a hash answers "same
 * prompt?" without repeating it.
 */
import { createHash } from 'node:crypto'
import type { ReviewRunEngine } from './review.js'
import type { ReviewDiffPlan } from './review-diff.js'

/** One engine session: what it ran on and what it was handed. */
export interface ReviewSession {
  engine: ReviewRunEngine
  /** The primary engine that could not run, when `engine` ran in its place. */
  fallbackFor?: ReviewRunEngine
  /**
   * claude: the id the session's own transcript names. kimi names none, so it
   * is the id its override or `config.toml` resolves — a configured alias, so a
   * provider changing what is behind it does not show here. `null` when it
   * could not be established; a `null` is never evidence of sameness.
   */
  model: string | null
  /** sha256 of the brief exactly as handed over — see `sessionInputDigests`. */
  brief: string
  /** sha256 of the diff part files this session was told to read. The brief
   *  only indexes them, so two different diffs can share a brief. */
  diff: string
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/**
 * The two digests of what one session is handed. `brief` is the finished
 * prompt string, after every truncation, with one substitution: the export and
 * diff-part directories are fresh random temp paths on every run, so each is
 * replaced by a fixed placeholder — without that no two runs could ever match.
 */
export function sessionInputDigests(
  brief: string, plan: ReviewDiffPlan, exportDir: string, baseDir?: string,
): Pick<ReviewSession, 'brief' | 'diff'> {
  const dirs: Array<readonly [string, string]> = [[plan.dir, '<diff>'], [exportDir, '<export>']]
  if (baseDir !== undefined && baseDir !== '') dirs.push([baseDir, '<base>'])
  // Longest first, so a directory nested in another is not half-replaced.
  const normalised = dirs
    .sort(([a], [b]) => b.length - a.length)
    .reduce((text, [dir, placeholder]) => text.replaceAll(dir, placeholder), brief)
  return { brief: sha256(normalised), diff: sha256(JSON.stringify(plan.parts.map((p) => p.text))) }
}
