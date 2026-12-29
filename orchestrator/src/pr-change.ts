import { commitSha, gh, ghJson, REPO } from './gh.js'

/**
 * What a review reads from GitHub, and the head it waits for (#4171).
 *
 * A review names one commit, so everything it judges must be of that commit.
 * `gh pr diff` answers for whatever the PR's head is at the moment of the call,
 * which can be neither the commit that was verified nor the one the PR has when
 * the review is submitted. These reads are pinned to a SHA instead, and say
 * which one.
 */

/** One commit's change against the PR's base, as GitHub has it. */
export interface PrChange {
  /** The commit `diff` and `files` belong to: the PR's head when it was read. */
  commit: string
  /** The branch the change was compared against: the PR's base when it was read. */
  base: string
  diff: string
  /** Every path the change touches, a renamed file's old path included. */
  files: string[]
  /** False when GitHub did not hand over the whole change, so `diff` or `files`
   *  may be missing something the PR contains. */
  complete: boolean
}

type RunGh = (args: string[]) => Promise<string>

/** GitHub's compare endpoint lists at most this many files, without saying so. */
const COMPARE_FILE_CAP = 300

/**
 * The PR's change at its current head. The head is read once; the diff and the
 * file list are then both read for that SHA (`compare/<base>...<sha>`, the same
 * three-dot range the PR shows), so a push in between cannot mix two commits.
 */
export async function readPrChange(pr: string, run: RunGh = gh): Promise<PrChange> {
  const view = JSON.parse(await run(['pr', 'view', pr, '--json', 'headRefOid,baseRefName'])) as {
    headRefOid?: string; baseRefName?: string
  }
  const commit = commitSha(view.headRefOid ?? '')
  if (!view.baseRefName) throw new Error(`PR ${pr} names no base branch, so its change cannot be read`)
  const range = `repos/${REPO}/compare/${encodeURIComponent(view.baseRefName)}...${commit}`
  const [diff, listed] = await Promise.all([
    run(['api', '-H', 'Accept: application/vnd.github.diff', range]),
    run(['api', range, '--jq', '[.files[] | {filename, previous_filename}]']),
  ])
  const entries = JSON.parse(listed) as { filename: string; previous_filename?: string | null }[]
  // Only a file header starts a line with `diff --git`: content lines carry a
  // ' ', '+' or '-' first. Split on '\n' alone, as git writes it: a regex `^`
  // also matches after a carriage return or a Unicode line separator, which file
  // content can carry, and would count a header that is not one.
  const inDiff = diff.split('\n').filter((l) => l.startsWith('diff --git ')).length
  return {
    commit,
    base: view.baseRefName,
    diff,
    files: [...new Set(entries.flatMap((e) => e.previous_filename ? [e.filename, e.previous_filename] : [e.filename]))],
    complete: entries.length < COMPARE_FILE_CAP && inDiff === entries.length,
  }
}

/**
 * How long a rejected PR's worker gets to push a revision before the loop ends
 * with the rejection standing. Part of the pass's arithmetic: see
 * `MAX_PASS_LIVE_DISPATCH_START_MS` (tick.ts).
 */
export const REVISION_WAIT_MS = 20 * 60_000
const REVISION_POLL_MS = 30_000

export interface HeadWaitIo {
  /** The PR's head, or `undefined` when it could not be read. */
  readHead(pr: string): Promise<string | undefined>
  now(): number
  sleep(ms: number): Promise<void>
}

const realHeadWaitIo: HeadWaitIo = {
  readHead: async (pr) => (await ghJson<{ headRefOid?: string }>(['pr', 'view', pr, '--json', 'headRefOid']))?.headRefOid,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms) }),
}

/**
 * Resolves true once the PR's head is a commit other than `rejected`, false when
 * the wait runs out. A head that cannot be read is not a new one.
 */
export async function waitForNewHead(pr: string, rejected: string, io: HeadWaitIo = realHeadWaitIo): Promise<boolean> {
  const deadline = io.now() + REVISION_WAIT_MS
  for (;;) {
    const head = await io.readHead(pr)
    if (head !== undefined && head !== rejected) return true
    if (io.now() >= deadline) return false
    await io.sleep(REVISION_POLL_MS)
  }
}
