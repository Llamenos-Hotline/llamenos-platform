import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CI_PUSH_MESSAGE, SKIP_CI_MARKER, applyFixes, authorSide, ciPush, commitMessage, withFixSha, type AuthorGitDeps,
} from '../../../orchestrator/src/volley/author.js'
import { Daemon, MODE_GATES, parseDaemonConfig, type DaemonDeps } from '../../../orchestrator/src/volley/daemon.js'
import { hostGit } from '../../../orchestrator/src/volley/host-git.js'
import type { JobResult, JobSpec } from '../../../orchestrator/src/volley/harness.js'
import { snapshotDiff, type Identities, type Snapshot } from '../../../orchestrator/src/volley/poller.js'
import { fileSink } from '../../../orchestrator/src/volley/poster.js'
import type { AuthorResult } from '../../../orchestrator/src/volley/protocol.js'
import { loadRoster } from '../../../orchestrator/src/volley/roster.js'
import { openStore, type Store } from '../../../orchestrator/src/volley/store.js'
import { throwawayPrivateKeyPem } from '../pem-fixtures.js'
import { assertScratchPath } from './scratch-guard.js'

const ids: Identities = { experts: { 'volley-engineering[bot]': 'engineering', 'volley-crypto[bot]': 'crypto', 'volley-security[bot]': 'security' }, author: 'fleet-author', operator: 'the-operator' }
const BRANCH = 'fleet/x/7'
const TEST_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']

const roots: string[] = []
afterEach(() => { for (const r of roots.splice(0)) rmSync(assertScratchPath(r), { recursive: true, force: true }) })

const git = (cwd: string, ...args: string[]): string => execFileSync('git', [...ID, ...args], { cwd, env: TEST_ENV, encoding: 'utf8' }).trim()

interface Repo { root: string; remote: string; head: string; clone(dir: string, sha?: string): string; remoteHead(): string }

/** A bare remote with the PR branch at one commit; temp dirs only, made inside each test. */
function repo(): Repo {
  const root = assertScratchPath(mkdtempSync(join(tmpdir(), 'volley-author-')))
  roots.push(root)
  const remote = join(root, 'remote.git')
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  const seed = join(root, 'seed')
  git(root, 'clone', '-q', remote, seed)
  writeFileSync(join(seed, 'a.ts'), 'export const a = 1\n')
  git(seed, 'add', '-A')
  git(seed, 'commit', '-q', '-m', 'seed')
  git(seed, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`)
  const head = git(seed, 'rev-parse', 'HEAD')
  return {
    root, remote, head,
    clone(dir, sha = head) {
      git(root, 'clone', '-q', remote, dir)
      git(dir, 'checkout', '-q', '--detach', sha)
      return dir
    },
    remoteHead: () => git(root, '--git-dir', remote, 'rev-parse', `refs/heads/${BRANCH}`),
  }
}

function snap(head: string, author = ids.author): Snapshot {
  return {
    pr: 7, updatedAt: 'x', closed: false, author, title: 'T', body: '', headRef: BRANCH, head, base: head, draft: false,
    labels: [], labelActors: {}, queued: false, reviews: [], threads: [
      { id: 'T1', path: 'a.ts', resolved: false, outdated: false, resolvedByLogin: null, truncated: false,
        comments: [{ id: 1, by: 'volley-engineering[bot]', body: 'issue: a is wrong', at: 't', reviewId: 1, thumbsDown: [] }] },
    ],
    comments: [], files: [{ path: 'a.ts', changes: 1 }], commits: [{ sha: head, authorLogin: ids.author, committerLogin: ids.author, verified: true, message: 'seed' }],
    isRelease: false, releaseBase: head, threadReviewIds: [], threadReviewsTruncated: false, deferredReviews: [],
  }
}

function deps(store: Store, r: Repo, over: Partial<AuthorGitDeps> = {}): AuthorGitDeps {
  return {
    store, identities: ids, queued: async () => false, token: async () => 'not-a-real-token', now: () => 5, log: () => undefined,
    remote: r.remote, committer: async () => ({ name: 'fleet-author', email: 'fleet-author@example.invalid' }),
    laneScope: async () => ({ owned: [], notOwned: [] }), gitleaks: { bin: undefined, config: '' }, ...over,
  }
}

const result = (over: Partial<AuthorResult> = {}): AuthorResult => ({
  replies: [{ thread: 'T1', label: 'resolved', body: 'fixed' }], commitMessage: 'fix: correct a', ...over,
})

describe('applyFixes', () => {
  it('skipCi: one commit whose message ends with [skip ci], the thread map recorded, pushed onto the PR branch', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head))
    const wt = r.clone(join(r.root, 'wt'))
    writeFileSync(join(wt, 'a.ts'), 'export const a = 2\n')
    const out = await applyFixes(deps(store, r), 7, wt, result(), { skipCi: true })
    expect(out.status).toBe('pushed')
    if (out.status !== 'pushed') return
    expect(out.sha).toMatch(/^[0-9a-f]{40}$/)
    expect(out.threadMap).toEqual({ T1: out.sha })
    expect(git(wt, 'rev-list', '--count', `${r.head}..${out.sha}`)).toBe('1')
    expect(git(wt, 'log', '-1', '--format=%B', out.sha).trim().endsWith(SKIP_CI_MARKER)).toBe(true)
    expect(r.remoteHead()).toBe(out.sha)
    expect(store.ownPushes(7).get(out.sha)).toEqual({ T1: out.sha })
    expect(store.isManaged(7)).toBe(true)
    // The lock is released after the push.
    expect(store.tryLockPr(7, 'integrator', 999_999, 6, () => true)).toBe(true)
  })

  it('records {sha, threadMap} in the store before the push (A6)', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head))
    const wt = r.clone(join(r.root, 'wt'))
    writeFileSync(join(wt, 'a.ts'), 'export const a = 3\n')
    let recordedAtPush: boolean | undefined
    const out = await applyFixes(deps(store, r, {
      git: async (args, opts) => {
        if (args.includes('push')) recordedAtPush = store.ownPushes(7).size === 1
        return hostGit(args, opts)
      },
    }), 7, wt, result(), { skipCi: true })
    expect(out.status).toBe('pushed')
    expect(recordedAtPush).toBe(true)
  })

  it('with a live merge-queue entry pushes nothing and returns queued (A4)', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head))
    const wt = r.clone(join(r.root, 'wt'))
    writeFileSync(join(wt, 'a.ts'), 'export const a = 4\n')
    const out = await applyFixes(deps(store, r, { queued: async () => true }), 7, wt, result(), { skipCi: true })
    expect(out).toEqual({ status: 'queued' })
    expect(r.remoteHead()).toBe(r.head)
    expect(store.ownPushes(7).size).toBe(0)
  })

  it('strips every skip-CI marker the model wrote, so only the daemon decides', async () => {
    const stripped = commitMessage('fix: x [skip ci] [CI SKIP] [no ci]\n\nskip-checks: true\nbody', false)
    expect(stripped).not.toMatch(/skip|no ci/i)
    expect(stripped.startsWith('fix: x')).toBe(true)
    expect(stripped.endsWith('body')).toBe(true)
    expect(commitMessage('fix: x [skip ci]', false)).not.toMatch(/skip/i)
    expect(commitMessage('', true)).toBe(`fix: address review threads\n\n${SKIP_CI_MARKER}`)
    // A marker spliced together by removing an inner one never survives.
    for (const raw of ['fix: x [skip [skip ci]ci]', 'fix: x [sk[skip ci]ip ci]', 'fix: [ci [no ci]skip] y', 'skip-checks: true\nfix']) {
      const out = commitMessage(raw, false)
      expect(out, raw).not.toMatch(/\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/i)
      expect(out, raw).not.toMatch(/^\s*skip-checks\s*:/im)
    }
    expect(commitMessage('a\u0007b', false)).toBe('ab')
  })

  it('an operator-authored PR never gets applyFixes: nothing committed, nothing pushed', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head, ids.operator))
    const wt = r.clone(join(r.root, 'wt'))
    writeFileSync(join(wt, 'a.ts'), 'export const a = 5\n')
    const out = await applyFixes(deps(store, r), 7, wt, result(), { skipCi: true })
    expect(out).toMatchObject({ status: 'refused', reason: expect.stringContaining('operator-authored') })
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(r.head)
    expect(r.remoteHead()).toBe(r.head)
  })

  it('refuses a staged gitlink and a nested repository; neither is committed or pushed', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head))
    // A PR head holding a gitlink; the author's change touches it (removes its checkout dir).
    const seed = join(r.root, 'seed')
    git(seed, 'update-index', '--add', '--cacheinfo', `160000,${r.head},vendor/sub`)
    git(seed, 'commit', '-q', '-m', 'add a gitlink')
    git(seed, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`)
    const withLink = git(seed, 'rev-parse', 'HEAD')
    store.putSnapshot(snap(withLink))
    const wt = r.clone(join(r.root, 'wt'), withLink)
    rmSync(join(wt, 'vendor', 'sub'), { recursive: true, force: true })
    writeFileSync(join(wt, 'vendor', 'sub'), 'now a file\n')
    const linked = await applyFixes(deps(store, r), 7, wt, result(), { skipCi: true })
    expect(linked).toMatchObject({ status: 'refused', reason: expect.stringContaining('gitlink') })
    const wt2 = r.clone(join(r.root, 'wt2'))
    mkdirSync(join(wt2, 'evil', '.git'), { recursive: true })
    store.putSnapshot(snap(r.head))
    const nested = await applyFixes(deps(store, r), 7, wt2, result(), { skipCi: true })
    expect(nested).toMatchObject({ status: 'refused', reason: expect.stringContaining('worktree-git-shape') })
    expect(r.remoteHead()).toBe(withLink)
  })

  it('runs no hook the PR or the repo config names (core.hooksPath, .git/hooks)', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head))
    const wt = r.clone(join(r.root, 'wt'))
    const marker = join(r.root, 'hook-ran')
    const hook = `#!/bin/sh\ntouch ${marker}\n`
    mkdirSync(join(wt, 'hooks'))
    for (const h of ['pre-commit', 'commit-msg', 'post-commit', 'pre-push']) {
      writeFileSync(join(wt, 'hooks', h), hook, { mode: 0o755 })
      writeFileSync(join(wt, '.git', 'hooks', h), hook, { mode: 0o755 })
    }
    git(wt, 'config', 'core.hooksPath', join(wt, 'hooks'))
    writeFileSync(join(wt, 'a.ts'), 'export const a = 6\n')
    // The PR's lane owns hooks/, so the write gate lets the new files through to the commit.
    const out = await applyFixes(deps(store, r, { laneScope: async () => ({ owned: ['hooks/'], notOwned: [] }) }), 7, wt, result(), { skipCi: true })
    expect(out.status).toBe('pushed')
    expect(existsSync(marker)).toBe(false)
  })

  describe('the write gate before any push (I5)', () => {
    const attempt = async (write: (wt: string) => void, over: Partial<AuthorGitDeps> = {}): Promise<{ out: Awaited<ReturnType<typeof applyFixes>>; r: Repo; store: Store }> => {
      const r = repo()
      const store = openStore(':memory:')
      store.putSnapshot(snap(r.head))
      const wt = r.clone(join(r.root, 'wt'))
      write(wt)
      const out = await applyFixes(deps(store, r, over), 7, wt, result(), { skipCi: true })
      return { out, r, store }
    }
    const put = (wt: string, rel: string, body: string): void => {
      mkdirSync(dirname(join(wt, rel)), { recursive: true })
      writeFileSync(join(wt, rel), body)
    }

    it.each<[string, string, string, RegExp]>([
      ['a workflow', '.github/workflows/ci.yml', 'on: push\n', /supply-chain path/],
      ['the volley roster', 'orchestrator/volley/roster.json', '{}\n', /review volley's own configuration/],
      ['a private key under a harmless name', 'notes.txt', throwawayPrivateKeyPem(), /PEM "PRIVATE KEY" block/],
      ['a path outside the PR and its (empty) lane', 'apps/other.ts', 'export {}\n', /not a path this PR changes/],
    ])('refuses %s: nothing pushed, nothing recorded, the reason given', async (_, rel, body, why) => {
      const { out, r, store } = await attempt((wt) => {
        writeFileSync(join(wt, 'a.ts'), 'export const a = 10\n')
        put(wt, rel, body)
      })
      expect(out.status).toBe('blocked')
      if (out.status === 'blocked') expect(out.reasons.join('\n')).toMatch(why)
      expect(r.remoteHead()).toBe(r.head)
      expect(store.ownPushes(7).size).toBe(0)
    })

    it('refuses a credential-shaped string in a file the PR already changes', async () => {
      const { out, r } = await attempt((wt) => writeFileSync(join(wt, 'a.ts'), `export const token = "ghp_${'A1b2C3d4'.repeat(5)}"\n`))
      expect(out).toMatchObject({ status: 'blocked', reasons: [expect.stringMatching(/GitHub token/)] })
      expect(r.remoteHead()).toBe(r.head)
    })

    it('scans full file contents, not the diff: a token on a line the diff shows as `+++ …` is refused', async () => {
      // The content line `++ ghp_…` is the diff line `+++ ghp_…`, which a diff-text filter takes for a file header.
      const { out, r } = await attempt((wt) => writeFileSync(join(wt, 'a.ts'), `export const a = 12\n++ ghp_${'Z9y8X7w6'.repeat(5)}\n`))
      expect(out).toMatchObject({ status: 'blocked', reasons: [expect.stringMatching(/a\.ts: secret \(it contains a GitHub token\)/)] })
      expect(r.remoteHead()).toBe(r.head)
    })

    it('scans the staged blob, not the worktree bytes: a working-tree-encoding attribute cannot hide a token', async () => {
      // On disk the file is UTF-16LE (the token's bytes interleave with NULs); `git add` re-encodes it to UTF-8.
      const token = `ghp_${'Q1w2E3r4'.repeat(5)}`
      const { out, r } = await attempt((wt) => {
        put(wt, '.gitattributes', 'a.ts working-tree-encoding=UTF-16LE\n')
        writeFileSync(join(wt, 'a.ts'), Buffer.from(`export const t = "${token}"\n`, 'utf16le'))
      }, { laneScope: async () => ({ owned: ['.gitattributes'], notOwned: [] }) })
      expect(out).toMatchObject({ status: 'blocked', reasons: [expect.stringMatching(/a\.ts: secret \(it contains a GitHub token\)/)] })
      expect(r.remoteHead()).toBe(r.head)
    })

    it('reads each staged blob by object id: a path that looks like revision syntax cannot redirect the scan', async () => {
      // `:0:a.ts` is git's "stage 0 of a.ts", so building `:${path}` would scan a.ts instead of the file "0:a.ts".
      const { out, r } = await attempt((wt) => {
        writeFileSync(join(wt, 'a.ts'), 'export const a = 13\n')
        writeFileSync(join(wt, '0:a.ts'), `export const t = "ghp_${'P0o9I8u7'.repeat(5)}"\n`)
      }, { laneScope: async () => ({ owned: ['0:a.ts'], notOwned: [] }) })
      expect(out).toMatchObject({ status: 'blocked', reasons: [expect.stringMatching(/0:a\.ts: secret \(it contains a GitHub token\)/)] })
      expect(r.remoteHead()).toBe(r.head)
    })

    it('runs gitleaks over the staged files when a binary is there, and refuses on its finding', async () => {
      const bin = join(assertScratchPath(mkdtempSync(join(tmpdir(), 'volley-gitleaks-'))), 'gitleaks')
      roots.push(dirname(bin))
      writeFileSync(bin, '#!/bin/sh\nexit 3\n', { mode: 0o755 })
      const { out, r } = await attempt((wt) => writeFileSync(join(wt, 'a.ts'), 'export const a = 11\n'), { gitleaks: { bin, config: '/nonexistent' } })
      expect(out).toMatchObject({ status: 'blocked', reasons: ['gitleaks found a secret in a staged file'] })
      expect(r.remoteHead()).toBe(r.head)
    })

    it('lets a path in the PR\'s lane scope through', async () => {
      const { out } = await attempt((wt) => put(wt, 'apps/worker/new.ts', 'export {}\n'), { laneScope: async () => ({ owned: ['apps/worker/'], notOwned: [] }) })
      expect(out.status).toBe('pushed')
    })
  })

  it('refuses to commit when the PR head moved since the job\'s head', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap('9'.repeat(40)))
    const wt = r.clone(join(r.root, 'wt'))
    writeFileSync(join(wt, 'a.ts'), 'export const a = 7\n')
    expect(await applyFixes(deps(store, r), 7, wt, result(), { skipCi: true })).toMatchObject({ status: 'refused', reason: expect.stringContaining('moved') })
  })

  it('a daemon push is author_pushed to the poller; a foreign push to the same PR is head_moved (A6)', async () => {
    const r = repo()
    const store = openStore(':memory:')
    const before = snap(r.head)
    store.putSnapshot(before)
    const wt = r.clone(join(r.root, 'wt'))
    writeFileSync(join(wt, 'a.ts'), 'export const a = 8\n')
    const out = await applyFixes(deps(store, r), 7, wt, result(), { skipCi: true })
    if (out.status !== 'pushed') throw new Error(out.status)
    expect(snapshotDiff(before, { ...before, head: out.sha }, ids, store.ownPushes(7)))
      .toContainEqual({ kind: 'author_pushed', old: r.head, sha: out.sha, threads: ['T1'] })
    const foreign = 'f'.repeat(40)
    expect(snapshotDiff(before, { ...before, head: foreign }, ids, store.ownPushes(7)))
      .toContainEqual({ kind: 'head_moved', old: r.head, new: foreign })
  })
})

describe('ciPush', () => {
  it('makes one empty commit with no skip marker and pushes it under the same fences', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head))
    const wt = r.clone(join(r.root, 'wt'))
    const out = await ciPush(deps(store, r), 7, wt)
    if (out.status !== 'pushed') throw new Error(out.status)
    expect(git(wt, 'rev-parse', `${out.sha}^{tree}`)).toBe(git(wt, 'rev-parse', `${r.head}^{tree}`))
    const msg = git(wt, 'log', '-1', '--format=%B', out.sha)
    expect(msg).toBe(CI_PUSH_MESSAGE)
    expect(msg).not.toMatch(/skip/i)
    expect(r.remoteHead()).toBe(out.sha)
    expect(store.ownPushes(7).get(out.sha)).toEqual({})
    store.putSnapshot(snap(out.sha))
    expect(await ciPush(deps(store, r, { queued: async () => true }), 7, r.clone(join(r.root, 'wt2'), out.sha))).toEqual({ status: 'queued' })
    expect(r.remoteHead()).toBe(out.sha)
  })
})

describe('the author token (contract 28, token scope)', () => {
  it('is GH_TOKEN from the fleet env file, as workers push today, else the env; refused when absent', async () => {
    const { authorTokenFrom } = await import('../../../orchestrator/src/volley/author-token.js')
    const r = repo()
    const file = join(r.root, 'env')
    writeFileSync(file, 'export GH_TOKEN="from-the-file"\n')
    expect(authorTokenFrom(file, {})).toBe('from-the-file')
    expect(authorTokenFrom(join(r.root, 'absent'), { GH_TOKEN: 'from-env' })).toBe('from-env')
    expect(() => authorTokenFrom(join(r.root, 'absent'), {})).toThrow(/no author token/)
  })

  it('the daemon passes the operator home as the sandbox host home, never the test override (contract 20)', () => {
    const src = readFileSync(join(import.meta.dirname, '../../../orchestrator/src/volley/daemon.ts'), 'utf8')
    expect(src).toMatch(/hostHome: homedir\(\)/)
    expect(src).not.toMatch(/VOLLEY_SANDBOX_HOST_HOME|HOST_HOME_ENV|allowedHostHomes/)
  })
})

describe('withFixSha (contract 25)', () => {
  it('fills the full 40-character fix sha into resolved replies only, and refuses an abbreviation', () => {
    const sha = 'a1'.repeat(20)
    expect(withFixSha([{ thread: 'T1', label: 'resolved', body: '' }, { thread: 'T2', label: 'disagree', body: 'no' }], sha))
      .toEqual([{ thread: 'T1', label: 'resolved', body: '', ref: sha }, { thread: 'T2', label: 'disagree', body: 'no' }])
    expect(() => withFixSha([], 'a1b2c3d')).toThrow(/full commit sha/)
  })
})

describe('the author side through the daemon', () => {
  function daemonFor(r: Repo, store: Store, sinkDir: string, edit: (spec: JobSpec) => JobResult): { daemon: Daemon; jobs: JobSpec[] } {
    const roster = loadRoster({
      experts: ['engineering', 'crypto', 'security'].map((name) => ({
        name, appIdEnv: `VOLLEY_${name.toUpperCase()}_APP_ID`, keyFile: `~/.llamenos-fleet/volley/${name}.pem`, engine: 'claude',
        globs: ['**'], skills: ['x'], turnCap: { review: 5, followup: 5 }, tokenBudgetPerPr: 1_000_000,
      })),
    }, {})
    const jobs: JobSpec[] = []
    const jobsDir = join(r.root, 'jobs')
    const d: DaemonDeps = {
      cfg: parseDaemonConfig({ mode: 'shadow', gateName: MODE_GATES.shadow, authorOptIn: new Set([7]), concurrency: 1, pollMs: 60_000 }),
      store, roster, identities: ids, sink: fileSink(sinkDir, roster),
      fetchers: { mergeQueue: async () => [], openPrs: async () => [] } as unknown as DaemonDeps['fetchers'],
      repo: {
        ensure: async () => undefined,
        patchIds: async () => ({}),
        addWorktree: async (dir, sha) => { r.clone(dir, sha) },
        removeWorktree: async (dir) => { rmSync(dir, { recursive: true, force: true }) },
      },
      runJob: async (spec) => { jobs.push(spec); return edit(spec) },
      packRoot: async () => { const p = join(r.root, 'pack'); mkdirSync(p, { recursive: true }); return p },
      writeContext: async (o) => { writeFileSync(o.out, 'bundle'); return { path: o.out, bytes: 6, files: 1 } },
      renderPrompt: (kind, expert) => `${kind}:${expert === undefined ? 'author' : expert.name}`,
      brief: async () => ({ body: '' }),
      halted: async () => false,
      now: () => 10,
      log: () => undefined,
      jobsDir,
    }
    const daemon = new Daemon(d)
    void daemon.refreshHeads()
    d.author = authorSide(daemon, {
      remote: r.remote, token: async () => 'not-a-real-token', committer: async () => ({ name: 'fa', email: 'fa@example.invalid' }),
      laneScope: async () => ({ owned: [], notOwned: [] }), gitleaks: { bin: undefined, config: '' },
    })
    return { daemon, jobs }
  }

  const authorOk = (out: AuthorResult): JobResult => ({ ok: true, result: out, usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 }, turns: 1, skillsRead: [], wallMs: 1, engine: 'claude', attempts: [] })

  it('runs the author job writable, pushes one [skip ci] commit, and posts resolved: with the full fix sha as the author', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head))
    const sinkDir = join(r.root, 'sink')
    const { daemon, jobs } = daemonFor(r, store, sinkDir, (spec) => {
      writeFileSync(join(spec.worktree, 'a.ts'), 'export const a = 42\n')
      return authorOk(result())
    })
    await daemon.execute({ d: daemon.d, pr: 7, event: { kind: 'queue_left' } }, { kind: 'author_respond', expert: 'engineering', threads: ['T1'] })
    expect(jobs.map((j) => [j.kind, j.expert, j.engine, j.prompt])).toEqual([['author', undefined, 'claude', 'author:author']])
    const pushed = r.remoteHead()
    expect(pushed).not.toBe(r.head)
    expect(store.ownPushes(7).get(pushed)).toEqual({ T1: pushed })
    const recs = readdirSync(sinkDir).map((f) => JSON.parse(readFileSync(join(sinkDir, f), 'utf8')) as { as: unknown; body: string })
    expect(recs.map((x) => x.as)).toEqual([{ kind: 'author' }])
    expect(recs[0]?.body).toContain(`resolved: fixed in ${pushed}`)
  })

  it('a retried author event posts no reply twice, through the push path and the no-changes path', async () => {
    const r = repo()
    const store = openStore(':memory:')
    const s0 = snap(r.head)
    s0.threads.push({ id: 'T2', path: 'a.ts', resolved: false, outdated: false, resolvedByLogin: null, truncated: false,
      comments: [{ id: 2, by: 'volley-engineering[bot]', body: 'question: why?', at: 't', reviewId: 1, thumbsDown: [] }] })
    store.putSnapshot(s0)
    const sinkDir = join(r.root, 'sink')
    const out: AuthorResult = { replies: [{ thread: 'T1', label: 'resolved', body: 'fixed' }, { thread: 'T2', label: 'disagree', body: 'it is needed' }], commitMessage: 'fix: a' }
    const { daemon } = daemonFor(r, store, sinkDir, (spec) => {
      writeFileSync(join(spec.worktree, 'a.ts'), 'export const a = 99\n')
      return authorOk(out)
    })
    // The first run: the push lands, T1's reply posts, then T2's fails.
    const sink = daemon.d.sink
    let fail = true
    daemon.d.sink = { ...sink, reply: async (t, as, body, scope) => {
      if (t === 'T2' && fail) throw new Error('HTTP 502')
      return sink.reply(t, as, body, scope)
    } }
    const ctx = { d: daemon.d, pr: 7, event: { kind: 'queue_left' as const }, eventId: 31 }
    await expect(daemon.execute(ctx, { kind: 'author_respond', expert: 'engineering', threads: ['T1', 'T2'] })).rejects.toThrow(/502/)
    const pushed = r.remoteHead()
    expect(pushed).not.toBe(r.head)
    // The poller sees the push; the retry's job finds nothing left to change (the no-changes path).
    store.putSnapshot({ ...s0, head: pushed })
    fail = false
    await daemon.execute(ctx, { kind: 'author_respond', expert: 'engineering', threads: ['T1', 'T2'] })
    const recs = readdirSync(sinkDir).sort().map((f) => JSON.parse(readFileSync(join(sinkDir, f), 'utf8')) as { body: string })
    const threadsPosted = recs.map((x) => (JSON.parse(x.body) as { variables: { thread: string } }).variables.thread)
    expect(threadsPosted).toEqual(['T1', 'T2'])
    expect(r.remoteHead()).toBe(pushed)
  })

  it('I5: an author change the write gate refuses escalates the expert with a notice to the operator, and pushes nothing', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head))
    const sinkDir = join(r.root, 'sink')
    const { daemon } = daemonFor(r, store, sinkDir, (spec) => {
      mkdirSync(join(spec.worktree, '.github', 'workflows'), { recursive: true })
      writeFileSync(join(spec.worktree, '.github', 'workflows', 'ci.yml'), 'on: push\n')
      return authorOk(result())
    })
    const notices: string[] = []
    daemon.d.sink = { ...daemon.d.sink, notice: async (_pr, n) => { notices.push(n.reason); return 'n' }, label: async () => undefined, check: async () => undefined }
    await daemon.execute({ d: daemon.d, pr: 7, event: { kind: 'queue_left' } }, { kind: 'author_respond', expert: 'engineering', threads: ['T1'] })
    expect(r.remoteHead()).toBe(r.head)
    expect(store.ownPushes(7).size).toBe(0)
    expect(notices).toEqual(['author push refused'])
    expect(store.prState(7, ids)?.experts['engineering']?.escalated).toBe(true)
  })

  it('never runs the author job on an operator-authored PR', async () => {
    const r = repo()
    const store = openStore(':memory:')
    store.putSnapshot(snap(r.head, ids.operator))
    const { daemon, jobs } = daemonFor(r, store, join(r.root, 'sink'), () => authorOk(result()))
    await daemon.execute({ d: daemon.d, pr: 7, event: { kind: 'queue_left' } }, { kind: 'author_respond', expert: 'engineering', threads: ['T1'] })
    expect(jobs).toEqual([])
    expect(r.remoteHead()).toBe(r.head)
  })
})
