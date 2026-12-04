/**
 * Host git for the review volley: every git call the daemon itself makes on
 * the host (its clone, job worktrees, the author side's commit and push).
 * Reads of PR objects for patch ids and context bundles go through
 * rangediff.ts's own pinned, env-stripped `git` (plan Task 13, contract 24).
 *
 * Every call here carries `HOST_GIT_OPTIONS` (no hooks, no fsmonitor, no
 * replace objects, no submodule recursion) and runs with no `GIT_*` from the
 * daemon's env and `LEFTHOOK=0`. A call that writes or commits PR content
 * also passes `isolated` (no global or system git config: no filters, hooks,
 * aliases or attributes the operator configured), and a worktree call names
 * the worktree as its only `safe.directory`. A network call takes its token
 * through a credential helper reading the child's env, never its argv, and
 * the token is scrubbed from any error.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { REPO } from '../gh.js'
import { patchIds } from './rangediff.js'

/** The daemon's own clone: objects for every head it judges. */
export interface VolleyRepo {
  /** Make `shas` available locally, fetching the PR's head ref (and anything else) as needed. */
  ensure(pr: number | undefined, shas: readonly string[]): Promise<void>
  /** Per-path own-diff ids of `base...head` (rangediff.ts `patchIds`). */
  patchIds(base: string, head: string): Promise<Record<string, string>>
  /** Check `sha` out at `dir` (which must not exist), detached. */
  addWorktree(dir: string, sha: string): Promise<void>
  removeWorktree(dir: string): Promise<void>
}

/**
 * Options every host git call carries (contract 24): no hooks, no fsmonitor,
 * no replace objects. A worktree also gets `safe.directory` for itself. With
 * `LEFTHOOK=0` and no `GIT_*` from the daemon's env, nothing the PR wrote
 * (a hook, an fsmonitor command) can run on the host.
 */
export const HOST_GIT_OPTIONS = [
  '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.useReplaceRefs=false',
  '-c', 'submodule.recurse=false', '-c', 'push.recurseSubmodules=no',
] as const

/** The credential helper a network git call uses: the token comes from the child's env, never its argv. */
const CREDENTIAL_OPTIONS = [
  '-c', 'credential.helper=',
  '-c', 'credential.helper=!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$VOLLEY_GIT_TOKEN"; }; f',
] as const

export const REMOTE_URL = `https://github.com/${REPO}.git`

const HOST_GIT_ENV = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  LEFTHOOK: '0',
  GIT_TERMINAL_PROMPT: '0',
})

export interface HostGitOptions {
  cwd?: string
  /** Turns on the credential helper for a network call; the token rides in the child's env. */
  token?: string
  /** A worktree git may treat as safe (`safe.directory`). */
  safeDirectory?: string
  /** No global or system git config at all (filters, hooks, aliases, attributes): for a worktree holding PR content. */
  isolated?: boolean
}

/** One host git call (contract 24 options always on). */
export function hostGit(args: readonly string[], opts: HostGitOptions = {}): Promise<string> {
  const argv = [
    ...HOST_GIT_OPTIONS,
    ...(opts.safeDirectory === undefined ? [] : ['-c', `safe.directory=${opts.safeDirectory}`]),
    ...(opts.token === undefined ? [] : CREDENTIAL_OPTIONS),
    ...args,
  ]
  const env = {
    ...HOST_GIT_ENV(),
    ...(opts.token === undefined ? {} : { VOLLEY_GIT_TOKEN: opts.token }),
    ...(opts.isolated === true ? { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } : {}),
  }
  return new Promise((resolve, reject) => {
    execFile('git', argv, { cwd: opts.cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 }, (err, stdout, stderr) => {
      if (err === null) resolve(stdout)
      else reject(new Error(`git ${args[0] ?? ''} failed: ${scrubToken(String(stderr || err.message), opts.token)}`))
    })
  })
}

const scrubToken = (text: string, token: string | undefined): string =>
  (token === undefined || token === '' ? text : text.split(token).join('[token]')).slice(-2000)

/** How a clone gets (and keeps) its objects: the one place the token-bearing and token-free repos differ. */
interface RepoSource {
  /** Create the clone at `dir`, which has no `.git` yet. */
  clone(dir: string): Promise<void>
  /** Fetch what `need` (PR number, shas not yet present) names into `dir`; may leave some missing. */
  fetch(dir: string, pr: number | undefined, need: readonly string[]): Promise<void>
}

/** The daemon's clone at `dir` (cloned on first use), fetching with `token`: the daemon's down-scoped read token. */
export function gitRepo(dir: string, token: () => Promise<string>): VolleyRepo {
  return repoOver(dir, {
    clone: async (d) => { await hostGit(['clone', '--no-checkout', '--no-recurse-submodules', REMOTE_URL, d], { token: await token() }) },
    fetch: async (d, pr, need) => {
      const refs = ['+refs/heads/main:refs/remotes/origin/main', ...(pr === undefined ? [] : [`+refs/pull/${pr}/head:refs/volley/pr/${pr}`])]
      await hostGit(['-C', d, 'fetch', '--no-tags', '--no-recurse-submodules', 'origin', ...refs], { token: await token() })
      const direct = [...new Set((await missingIn(d, need)).map((s) => s.replace(/\^\d*$/, '')))].filter((s) => /^[0-9a-f]{40}$/.test(s))
      if (direct.length > 0) await hostGit(['-C', d, 'fetch', '--no-tags', '--no-recurse-submodules', 'origin', ...direct], { token: await token() })
    },
  })
}

/**
 * A clone at `dir` that takes its objects from the local repository at
 * `source` and never touches the network or a token: for the offline bench,
 * which replays commits that already exist on this host. A sha the source
 * lacks is refused, naming the source to fetch it into.
 */
export function localRepo(dir: string, source: string): VolleyRepo {
  return repoOver(dir, {
    clone: async (d) => { await hostGit(['clone', '--no-checkout', '--no-recurse-submodules', source, d]) },
    fetch: async (d, _pr, need) => {
      for (const sha of new Set(need.map((s) => s.replace(/\^\d*$/, '')))) {
        if (!/^[0-9a-f]{40}$/.test(sha)) continue
        // allowAnySHA1InWant: the source's upload-pack must serve a commit no ref names (a PR head).
        // gc.auto=0: a background repack must not delete a pack a concurrent `git archive` is streaming.
        await hostGit(['-c', 'uploadpack.allowAnySHA1InWant=true', '-c', 'gc.auto=0', '-C', d, 'fetch', '--no-tags', '--no-recurse-submodules', source, sha]).catch(() => undefined)
      }
    },
    notFetchable: (need) => `volley bench repo: ${need.join(', ')} not in ${source}: fetch it into the source first (git -C ${source} fetch origin)`,
  })
}

const hasCommit = async (dir: string, sha: string): Promise<boolean> => hostGit(['-C', dir, 'cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false)
async function missingIn(dir: string, shas: readonly string[]): Promise<string[]> {
  const out: string[] = []
  for (const s of shas) if (!(await hasCommit(dir, s))) out.push(s)
  return out
}

function repoOver(dir: string, src: RepoSource & { notFetchable?: (need: string[]) => string }): VolleyRepo {
  let lock: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.catch(() => undefined).then(fn)
    lock = next
    return next
  }
  const ready = async (): Promise<void> => {
    if (existsSync(join(dir, '.git'))) return
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    await src.clone(dir)
  }
  return {
    ensure: (pr, shas) => serial(async () => {
      await ready()
      let need = await missingIn(dir, shas)
      if (need.length === 0) return
      await src.fetch(dir, pr, need)
      need = await missingIn(dir, shas)
      if (need.length > 0) throw new Error(src.notFetchable?.(need) ?? `volley repo: not fetchable: ${need.join(', ')}`)
    }),
    patchIds: (base, head) => patchIds(dir, base, head),
    // A checkout writes PR content: no operator config (a global smudge filter a PR's .gitattributes could select).
    addWorktree: (wt, sha) => serial(() => hostGit(['-C', dir, 'worktree', 'add', '--detach', wt, sha], { isolated: true }).then(() => undefined)),
    removeWorktree: (wt) => serial(async () => {
      await hostGit(['-C', dir, 'worktree', 'remove', '--force', wt]).catch(() => undefined)
      await hostGit(['-C', dir, 'worktree', 'prune'])
    }),
  }
}
