/**
 * The review volley's author side (spec §5.2, §5.3, §11; plan Task 13): the
 * author-respond job, `applyFixes` and the CI-bearing push.
 *
 * The author harness edits files in a writable worktree and has no git.
 * The daemon commits for it, on the host, under these rules:
 *  - never on an operator- or bot-authored PR (§5.2): fleet PRs only;
 *  - after the git-shape gate (`assertWorktreeGitShape`, contract 21), and
 *    with every host git call run with no hooks, no fsmonitor, the worktree
 *    as its only `safe.directory`, `LEFTHOOK=0` and no global or system git
 *    config, so nothing the PR wrote runs on the host (contract 24);
 *  - no gitlinks: a staged gitlink (mode 160000) refuses the commit, and no
 *    call recurses into a submodule;
 *  - one commit per round, `[skip ci]` on intermediate rounds (§11); the
 *    model's message is stripped of every skip-CI marker, so only the daemon
 *    decides whether CI runs;
 *  - the queue fence (A4, contract 14): the merge queue is re-read before
 *    any push, and a live entry aborts with `queued` (the router resumes
 *    the threads on `queue_left`);
 *  - own pushes (A6, contract 26): `{sha, threadMap}` is recorded in the
 *    store BEFORE the push, so the poller sees `author_pushed`;
 *  - the write fence: the PR joins the managed set and the push holds its
 *    per-PR lock;
 *  - the write gate (push-scope.ts, I5): a change touching a secret, a
 *    supply-chain path, the volley's own configuration, a trust anchor, or
 *    a path outside the PR's own paths and its lane is refused before any
 *    push, and the expert escalates;
 *  - a plain push of the new commit onto the PR branch, never a force push,
 *    with the author identity's existing token (contract 28).
 *
 * `resolved` replies carry no ref from the model; the full 40-character
 * sha of the commit is filled in before they are posted (contract 25).
 */
import { join } from 'node:path'
import { laneIdFromBranch } from '../ci.js'
import { loadLanes } from '../config.js'
import type { LaneScope } from '../fragments.js'
import { fleetRuntimeRoot } from '../provenance.js'
import { assertWorktreeGitShape } from './sandbox.js'
import { authorTokenFrom } from './author-token.js'
import { AUTHOR_ENGINE, guardPost, replyKey, type AuthorSide, type Daemon, type ExecContext } from './daemon.js'
import { REMOTE_URL, hostGit, type HostGitOptions } from './host-git.js'
import { authorKindOf, threadStates, type Identities } from './poller.js'
import { postAuthorReplies, threadScope, type Sink } from './poster.js'
import type { AuthorResult } from './protocol.js'
import type { PollFetchers } from './poller.js'
import type { Store } from './store.js'
import { gitleaksFinding, localGitleaks, pushRefusals } from './push-scope.js'

/** The commit-message markers that make GitHub skip workflow runs, and its `skip-checks` trailer. */
const SKIP_MARKERS = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/gi
const SKIP_TRAILER = /^\s*skip-checks\s*:.*$/gim
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g
const MESSAGE_MAX = 4000

export const SKIP_CI_MARKER = '[skip ci]'
export const CI_PUSH_MESSAGE = 'chore: run CI on the reviewed head\n\nEvery volley expert approved; this empty commit carries the one CI run (spec §11).'
const LOCK_HOLDER = 'volley-daemon'
const DEFAULT_MESSAGE = 'fix: address review threads'

/** Any skip-CI marker or trailer, for the final check. */
const ANY_SKIP = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|^\s*skip-checks\s*:/im

/**
 * The model's commit message made safe: no control characters, bounded,
 * never empty, and no skip-CI marker. Each marker found is replaced by a
 * space (so removing one cannot splice a new one together), to a fixpoint;
 * if a marker or trailer still matches after that, a fixed message is used.
 * `[skip ci]` is appended only when the daemon asks.
 */
export function commitMessage(raw: string, skipCi: boolean): string {
  let text = raw.replace(/\r\n?/g, '\n').replace(CONTROL, '')
  for (let prev = ''; prev !== text;) {
    prev = text
    text = text.replace(SKIP_MARKERS, ' ').replace(SKIP_TRAILER, ' ')
  }
  text = text.trim().slice(0, MESSAGE_MAX).trim()
  const body = text === '' || ANY_SKIP.test(text) ? DEFAULT_MESSAGE : text
  return skipCi ? `${body}\n\n${SKIP_CI_MARKER}` : body
}

export interface AuthorGitDeps {
  store: Store
  identities: Identities
  /** Is the PR in the merge queue right now? Read fresh before every push. */
  queued(pr: number): Promise<boolean>
  /** The author identity's token (fleet env `GH_TOKEN`, `authorTokenFrom` by default): spent on the push alone. */
  token?: () => Promise<string>
  now(): number
  log(line: string): void
  /** The push remote (`REMOTE_URL`); tests point it at a local bare repo. */
  remote?: string
  git?: (args: readonly string[], opts?: HostGitOptions) => Promise<string>
  /** The committer identity; default the host's global git identity, else the author login. */
  committer?: () => Promise<{ name: string; email: string }>
  /** The lane scope of a PR branch (`fleet/<lane>/…`); default the runtime checkout's lane fragments, none for another branch. */
  laneScope?: (headRef: string) => Promise<LaneScope>
  /** The gitleaks binary and the TRUSTED config it runs with; default a local gitleaks and the runtime checkout's `.gitleaks.toml`. */
  gitleaks?: { bin: string | undefined; config: string }
}

const NO_SCOPE: LaneScope = { owned: [], notOwned: [] }

async function defaultLaneScope(headRef: string): Promise<LaneScope> {
  const id = laneIdFromBranch(headRef)
  if (id === undefined) return NO_SCOPE
  return (await loadLanes(fleetRuntimeRoot())).find((l) => l.id === id)?.scope ?? NO_SCOPE
}

/** A staged gitlink: the commit is refused (contract 24). */
export class GitlinkError extends Error {}

/** The write gate refused the staged change (I5): nothing is committed or pushed, and the expert escalates. */
export class PushScopeError extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`volley author: the change is refused: ${reasons.join('; ')}`)
    this.name = 'PushScopeError'
  }
}

export type ApplyFixesResult =
  | { status: 'pushed'; sha: string; threadMap: Record<string, string> }
  | { status: 'queued' }
  | { status: 'no-changes' }
  | { status: 'refused'; reason: string }
  /** The write gate refused the change (I5): escalate, push nothing. */
  | { status: 'blocked'; reasons: readonly string[] }

async function defaultCommitter(identities: Identities): Promise<{ name: string; email: string }> {
  const get = (key: string): Promise<string> => hostGit(['config', '--global', '--get', key]).then((v) => v.trim(), () => '')
  const [name, email] = await Promise.all([get('user.name'), get('user.email')])
  return { name: name || identities.author, email: email || `${identities.author}@users.noreply.github.com` }
}

/** Why the PR must not get author commits, or undefined. */
function refusal(deps: AuthorGitDeps, pr: number): string | undefined {
  const snap = deps.store.getSnapshot(pr)
  if (snap === undefined || snap.closed) return `PR #${pr} is not open`
  const kind = authorKindOf(snap.author, deps.identities)
  if (kind !== 'fleet') return `PR #${pr} is ${kind}-authored: the daemon never commits to it`
  return undefined
}

/**
 * Commit (in `worktree`, whose HEAD is the PR head the job ran on) and push,
 * fenced as the module doc says. `commit` stages and commits; it returns
 * the new sha, or undefined for nothing to commit.
 */
async function commitAndPush(
  deps: AuthorGitDeps, pr: number, worktree: string,
  commit: (git: (args: readonly string[]) => Promise<string>) => Promise<string | undefined>,
  threadMapOf: (sha: string) => Record<string, string>,
): Promise<ApplyFixesResult> {
  const why = refusal(deps, pr)
  if (why !== undefined) return { status: 'refused', reason: why }
  const snap = deps.store.getSnapshot(pr)
  if (snap === undefined) return { status: 'refused', reason: `PR #${pr} is not open` }
  try {
    assertWorktreeGitShape(worktree)
  } catch (e) {
    return { status: 'refused', reason: `worktree-git-shape: ${e instanceof Error ? e.message : String(e)}` }
  }
  const run = deps.git ?? hostGit
  const git = (args: readonly string[]): Promise<string> => run(['-C', worktree, ...args], { safeDirectory: worktree, isolated: true })
  // The commit goes on the head the job ran on, and only while it is still the PR's head.
  const base = (await git(['rev-parse', 'HEAD'])).trim()
  if (base !== snap.head) return { status: 'refused', reason: `PR #${pr} moved to ${snap.head.slice(0, 7)} since the job's head ${base.slice(0, 7)}` }
  let sha: string | undefined
  try {
    sha = await commit(git)
  } catch (e) {
    if (e instanceof GitlinkError) return { status: 'refused', reason: e.message }
    if (e instanceof PushScopeError) return { status: 'blocked', reasons: e.reasons }
    throw e
  }
  if (sha === undefined) return { status: 'no-changes' }
  deps.store.setManaged(pr, true)
  if (!deps.store.tryLockPr(pr, LOCK_HOLDER, process.pid, deps.now())) {
    return { status: 'refused', reason: `PR #${pr}'s push lock is held by another pusher` }
  }
  try {
    // The queue fence sits inside the lock, read last before the push.
    if (await deps.queued(pr)) {
      deps.log(`volley author: PR #${pr} has a live merge-queue entry: nothing pushed (resumes on queue_left)`)
      return { status: 'queued' }
    }
    const threadMap = threadMapOf(sha)
    deps.store.recordPush(pr, sha, threadMap, deps.now())
    await run(['-C', worktree, 'push', '--no-recurse-submodules', deps.remote ?? REMOTE_URL, `${sha}:refs/heads/${snap.headRef}`],
      { safeDirectory: worktree, isolated: true, token: deps.token === undefined ? authorTokenFrom() : await deps.token() })
    return { status: 'pushed', sha, threadMap }
  } finally {
    deps.store.unlockPr(pr, LOCK_HOLDER)
  }
}

/**
 * The author's fixes as one commit and one push (§11: one push per round).
 * `skipCi` puts `[skip ci]` on the commit. The thread map names, for each
 * thread the result marks `resolved`, the commit that fixes it.
 */
export async function applyFixes(deps: AuthorGitDeps, pr: number, worktree: string, result: AuthorResult, opts: { skipCi: boolean }): Promise<ApplyFixesResult> {
  const committer = await (deps.committer ?? (() => defaultCommitter(deps.identities)))()
  const resolved = result.replies.filter((r) => r.label === 'resolved').map((r) => r.thread)
  return commitAndPush(deps, pr, worktree, async (git) => {
    await git(['add', '-A', '--', '.'])
    const raw = await git(['diff', '--cached', '--raw', '--no-renames', '-z', '--ignore-submodules=none'])
    if ([...raw.matchAll(/:(\d{6}) (\d{6}) /g)].some((m) => m[1] === '160000' || m[2] === '160000')) {
      throw new GitlinkError('volley author: the change stages a gitlink (submodule): refused')
    }
    const paths = (await git(['diff', '--cached', '--name-only', '--no-renames', '-z'])).split('\0').filter((p) => p !== '')
    if (paths.length === 0) return undefined
    await gateStaged(deps, pr, git, paths)
    await git(['-c', `user.name=${committer.name}`, '-c', `user.email=${committer.email}`, 'commit', '--no-verify', '-q', '-m', commitMessage(result.commitMessage, opts.skipCi)])
    return (await git(['rev-parse', 'HEAD'])).trim()
  }, (sha) => Object.fromEntries(resolved.map((t) => [t, sha])))
}

/**
 * The write gate over the staged change (I5): throws `PushScopeError` with
 * every reason when any path or added line is refused.
 */
async function gateStaged(deps: AuthorGitDeps, pr: number, git: (args: readonly string[]) => Promise<string>, paths: readonly string[]): Promise<void> {
  const snap = deps.store.getSnapshot(pr)
  if (snap === undefined) throw new PushScopeError([`PR #${pr} is not open`])
  const present = new Set((await git(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=d', '-z'])).split('\0').filter((p) => p !== ''))
  const contents = new Map<string, Uint8Array>()
  // Every staged blob's full content is scanned, never the diff text, and read from the INDEX, not the
  // worktree: a repo `.gitattributes` (working-tree-encoding, eol) makes `git add` rewrite the bytes, so
  // the worktree file is not what gets pushed. A symlink's blob is its target. The secret patterns are
  // ASCII, which survive the helper's UTF-8 decoding of a binary blob. Each blob is read by its OBJECT ID
  // from the index listing, never by a `:<path>` revision: a path such as `0:a.ts` would read another file.
  // `--literal-pathspecs` stops a path from being taken as a glob or magic pathspec.
  const staged = new Map<string, string>()
  for (const entry of (await git(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', ...present])).split('\0')) {
    const m = /^\d{6} ([0-9a-f]{40,64}) 0\t([\s\S]+)$/.exec(entry)
    if (m !== null) staged.set(m[2] ?? '', m[1] ?? '')
  }
  for (const p of present) {
    const oid = staged.get(p)
    if (oid === undefined) throw new PushScopeError([`${p}: its staged blob could not be found in the index`])
    contents.set(p, Buffer.from(await git(['cat-file', 'blob', oid])))
  }
  const scope = await (deps.laneScope ?? defaultLaneScope)(snap.headRef)
  const reasons = pushRefusals({ paths, contentOf: (p) => contents.get(p) }, snap.files.map((f) => f.path), scope)
  const leaks = await gitleaksFinding([...contents.values()], deps.gitleaks ?? { bin: localGitleaks(), config: join(fleetRuntimeRoot(), '.gitleaks.toml') })
  if (leaks !== undefined) reasons.push(leaks)
  if (reasons.length > 0) throw new PushScopeError(reasons)
}

/** The one empty CI-bearing commit, no skip marker (§11), pushed under the same fences. */
export async function ciPush(deps: AuthorGitDeps, pr: number, worktree: string): Promise<ApplyFixesResult> {
  const committer = await (deps.committer ?? (() => defaultCommitter(deps.identities)))()
  return commitAndPush(deps, pr, worktree, async (git) => {
    await git(['-c', `user.name=${committer.name}`, '-c', `user.email=${committer.email}`, 'commit', '--allow-empty', '--no-verify', '-q', '-m', CI_PUSH_MESSAGE])
    return (await git(['rev-parse', 'HEAD'])).trim()
  }, () => ({}))
}

/** `resolved` replies with the full fix sha as their ref (contract 25); others as they are. */
export function withFixSha(replies: AuthorResult['replies'], sha: string): AuthorResult['replies'] {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`volley author: not a full commit sha: ${sha}`)
  return replies.map((r) => (r.label === 'resolved' ? { ...r, ref: sha } : r))
}

/** Is `pr` in the merge queue right now (a fresh GraphQL read)? */
export function queueReader(fetchers: Pick<PollFetchers, 'mergeQueue'>): (pr: number) => Promise<boolean> {
  return async (pr) => (await fetchers.mergeQueue()).some((e) => e.pr === pr)
}

/** Post the author's replies as the author identity, idempotently per reply (contract 8). */
async function postReplies(ctx: ExecContext, sink: Sink, jobId: string, replies: AuthorResult['replies']): Promise<void> {
  const { d, pr } = ctx
  const snap = d.store.getSnapshot(pr)
  if (snap === undefined) return
  const scope = threadScope(pr, threadStates(snap, d.identities))
  for (const reply of replies) {
    // The fix sha is left out: a rerun commits a new sha for the same reply.
    const id = replyKey(ctx, jobId, 'author', reply.thread, [reply.label, reply.body])
    if (d.store.claimReply(id, pr, d.now()) === 'posted') continue
    await guardPost(d)
    const out = await postAuthorReplies([reply], sink, scope, d.log)
    if (!out.ok) {
      d.log(`volley author: PR #${pr}: reply refused: ${out.refused.map((r) => `${r.thread}: ${r.reason}`).join('; ')}`)
      continue
    }
    d.store.markReplyPosted(id)
  }
}

/** The author side for the daemon. `git` deps default to the production ones. */
export function authorSide(daemon: Daemon, over: Partial<AuthorGitDeps> = {}): AuthorSide {
  const { d } = daemon
  const deps = (): AuthorGitDeps => ({
    store: d.store, identities: d.identities, queued: queueReader(d.fetchers),
    now: d.now, log: d.log, ...over,
  })
  return {
    async respond(ctx, expertName, threads) {
      const { pr } = ctx
      const why = refusal(deps(), pr)
      if (why !== undefined) {
        d.log(`volley author: ${why}`)
        return
      }
      const snap = d.store.getSnapshot(pr)
      const expert = d.roster.find((e) => e.name === expertName)
      if (snap === undefined || expert === undefined) return
      await guardPost(d)
      await daemon.harnessJob({ pr, kind: 'author', expert, head: snap.head, snap, threads }, async ({ jobId, result, worktree }) => {
        if (!result.ok) {
          d.log(`volley author: PR #${pr}: author job on ${AUTHOR_ENGINE} failed: ${result.reason}: ${result.detail}${result.reason === 'worktree-git-shape' ? ' (worktree discarded)' : ''}`)
          return
        }
        const out = result.result as AuthorResult
        await guardPost(d)
        const applied = await applyFixes(deps(), pr, worktree, out, { skipCi: true })
        if (applied.status === 'queued') return
        if (applied.status === 'blocked') {
          // Recorded in the log, the expert stops, and the operator is told; nothing was pushed.
          d.log(`volley author: PR #${pr}: the author's change for ${expertName} was refused before any push: ${applied.reasons.join('; ')}`)
          await daemon.execute(ctx, { kind: 'escalate', expert: expertName, reason: 'author push refused' })
          return
        }
        if (applied.status === 'refused') {
          d.log(`volley author: PR #${pr}: fixes not applied: ${applied.reason}`)
          return
        }
        if (applied.status === 'no-changes') {
          const dropped = out.replies.filter((r) => r.label === 'resolved').map((r) => r.thread)
          if (dropped.length > 0) d.log(`volley author: PR #${pr}: no change to commit; resolved replies not posted for ${dropped.join(', ')}`)
          await postReplies(ctx, d.sink, jobId, out.replies.filter((r) => r.label !== 'resolved'))
          return
        }
        await postReplies(ctx, d.sink, jobId, withFixSha(out.replies, applied.sha))
      })
    },

    async ciPush(ctx) {
      const { pr } = ctx
      const snap = d.store.getSnapshot(pr)
      if (snap === undefined) return
      await guardPost(d)
      const root = await daemon.scratchWorktree(pr, snap)
      try {
        const out = await ciPush(deps(), pr, root.worktree)
        d.log(`volley author: PR #${pr}: CI push ${out.status}${out.status === 'pushed' ? ` ${out.sha}` : out.status === 'refused' ? `: ${out.reason}` : ''}`)
      } finally {
        await root.remove()
      }
    },
  }
}
