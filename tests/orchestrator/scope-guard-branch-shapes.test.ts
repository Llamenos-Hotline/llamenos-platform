import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  runVerifyCi, automatedProvenance, laneIdFromBranch, UNSCOPED_LANE,
  type CiContext, type PrCommitIdentity, type VerifyCiDeps,
} from '../../orchestrator/src/ci.js'
import { verifyMechanical, type AutomatedProvenance } from '../../orchestrator/src/verify.js'
import { loadGrantableLanes, LANE_MODES_FILE, type Lane } from '../../orchestrator/src/config.js'

/**
 * #3308. `fleet/verify` refused a protected CI/deploy diff on `fleet/desktop/3181`
 * and passed the same five files on `unit9-1770`: the lane was read out of the
 * branch NAME, and a name that parsed to no lane got a lane that owned nothing
 * and was then skipped by the supply-chain comparison. A protected path was
 * protected only for authors who happened to name their branch like a lane.
 *
 * Every case here injects the write the guard claims to catch and runs it
 * through `runVerifyCi` over a real git repository, with the real `verifyMechanical`
 * and the real lane fragments — never a stub that returns a canned report, which
 * is how a test that "passed while the bug was live" would be written. The same
 * diff is judged under every SHAPE of branch name: a lane, no lane, and names that
 * only resemble one.
 */

const repos: string[] = []
afterEach(() => { for (const d of repos.splice(0)) rmSync(d, { recursive: true, force: true }) })

const git = (dir: string, ...args: string[]): string => execFileSync('git', args, { cwd: dir }).toString().trim()

type Files = Record<string, string>

/** What one gate run judges: the diff range `baseSha...headSha` in `dir`. */
type Judged = { dir: string; baseSha: string; headSha: string }

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'llamenos-scope-shapes-'))
  repos.push(dir)
  return dir
}

/** Writes `files` and commits them; the new commit's sha. */
function commit(dir: string, files: Files, message: string): string {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true })
    writeFileSync(join(dir, p), c)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', message)
  return git(dir, 'rev-parse', 'HEAD')
}

/** A new repo whose first commit on `main` holds `base`. */
function repoWith(base: Files): { dir: string; baseSha: string } {
  const dir = tempDir()
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  return { dir, baseSha: commit(dir, { 'README.md': 'base\n', ...base }, 'base') }
}

/** A repo with `base` committed and then `head` applied, left parked on the base. */
function judged(base: Files, head: Files): Judged {
  const { dir, baseSha } = repoWith(base)
  const headSha = commit(dir, head, 'head')
  git(dir, 'checkout', '-q', '--detach', baseSha)
  return { dir, baseSha, headSha }
}

/** Two bumps far enough apart that git merges edits to either independently. */
const workflow = (first: string, last: string): string =>
  `name: ci\nuses: a@${first}\n${'# step\n'.repeat(8)}uses: b@${last}\n`

/**
 * A queued PR the way the merge queue builds it (squash): the PR's commits on
 * their own branch, `main` moved on since they forked, and a group commit that
 * is NOT one of them. `earlier` are queue entries stacked between `main` and
 * this PR; `smuggled` is content the group commit holds that the PR does not.
 */
function queued(
  prFiles: Files[],
  opts: { earlier?: Files; smuggled?: Files } = {},
): { dir: string; forkSha: string; prShas: string[]; mainSha: string; entryBaseSha: string; groupSha: string } {
  const { dir, baseSha: forkSha } = repoWith({ '.github/workflows/ci.yml': workflow('v1', 'v1') })
  git(dir, 'checkout', '-q', '-b', 'pr')
  const prShas = prFiles.map((files, i) => commit(dir, files, `pr ${i}`))
  git(dir, 'checkout', '-q', 'main')
  const mainSha = commit(dir, { 'docs/ahead.md': 'main moved on\n' }, 'main moved on')
  git(dir, 'checkout', '-q', '-b', 'group')
  const entryBaseSha = opts.earlier === undefined ? mainSha : commit(dir, opts.earlier, 'the entry ahead')
  git(dir, 'merge', '-q', '--squash', 'pr')
  const groupSha = commit(dir, opts.smuggled ?? {}, 'squashed pr')
  git(dir, 'checkout', '-q', '--detach', forkSha)
  return { dir, forkSha, prShas, mainSha, entryBaseSha, groupSha }
}

/** Paths that decide what CI, the scanners and the deploy accept. Each is in
 *  `GRANT_EXCLUDED_PATHS`; none is a secret, so only the supply-chain class can refuse it. */
const PROTECTED: Files = {
  '.github/workflows/ci.yml': 'name: ci\n',
  '.github/scripts/pin-guard.sh': '#!/bin/sh\n',
  '.github/codeql/codeql-config.yml': 'paths-ignore: []\n',
  '.gitleaks.toml': '[allowlist]\n',
  'deploy/ansible/playbooks/deploy.yml': '- hosts: all\n',
  'deploy/docker/docker-compose.yml': 'services: {}\n',
  'knope.toml': '[package]\n',
  '.claude/settings.json': '{}\n',
}
const PROTECTED_FILES = Object.keys(PROTECTED)

// The branch names a PR author can pick. What each one claims about its lane is
// the thing under test; none of them may change what the guard protects.
const NOT_THE_OWNING_LANE: Array<[shape: string, branch: string]> = [
  ['a lane that does not own the path', 'fleet/desktop/3181'],
  ['no lane at all', 'unit9-1770'],
  ['no lane, an ordinary feature name', 'feat/tighten-ci'],
  ['no lane, the default branch name', 'main'],
  ['the release branch name carrying a non-release diff', 'release'],
  ['a dependabot-looking name from a human', 'dependabot/npm_and_yarn/left-pad-2'],
  ['the pre-#812 fleet spelling', 'fleet-infra-3308'],
  ['a lane with no item', 'fleet/infra'],
  ['a lane and an item and one segment more', 'fleet/infra/3308/extra'],
  ['a lane with an empty item', 'fleet/infra/'],
  ['a lane glued onto a prefix', 'xfleet/infra/3308'],
  ['a lane under a ref prefix', 'refs/heads/fleet/infra/3308'],
  ['a lane in other case', 'Fleet/infra/3308'],
]

describe('the supply-chain scope guard does not depend on the branch name (#3308)', () => {
  let lanes: Lane[]
  beforeAll(async () => { lanes = await loadGrantableLanes(process.cwd(), LANE_MODES_FILE) })

  const fixture = (head: Files) => judged({}, head)

  const run = async (
    branch: string,
    r: { dir: string; baseSha: string; headSha: string },
    over: Partial<VerifyCiDeps> = {},
  ) => {
    const ctx: CiContext = { branch, repoDir: r.dir, headDir: '/nonexistent/head', baseSha: r.baseSha, headSha: r.headSha, pr: '1' }
    return runVerifyCi({
      ctx,
      lanes: async () => lanes,
      // The REAL gate, tests skipped: this proves scope, and phase 2 would otherwise run vitest.
      verify: (v) => verifyMechanical({ ...v, skipTests: true }),
      pathExists: () => false,
      log: () => {},
      ...over,
    })
  }

  describe('refused: the same protected-path diff, every branch shape', () => {
    it('is not a hollow fixture — every protected path really is supply chain to a lane that does not own it', async () => {
      const verdict = await run('fleet/desktop/3181', fixture(PROTECTED))
      expect(verdict.ok).toBe(false)
      for (const f of PROTECTED_FILES) expect(verdict.summary, f).toContain(f)
    })

    it.each(NOT_THE_OWNING_LANE)('%s (%s)', async (_shape, branch) => {
      const verdict = await run(branch, fixture(PROTECTED))
      expect(verdict.ok, `${branch}: ${verdict.summary}`).toBe(false)
      for (const f of PROTECTED_FILES) expect(verdict.summary, `${branch} must be refused ${f}`).toContain(f)
      expect(verdict.summary).toContain('only their owning lane')
    })

    it.each(PROTECTED_FILES)('%s alone is refused on a lane-less branch', async (file) => {
      const verdict = await run('unit9-1770', fixture({ [file]: PROTECTED[file] as string }))
      expect(verdict.ok).toBe(false)
      expect(verdict.summary).toContain(file)
    })

    // The comparison, not the lookup: whatever the name, the verdict is the one
    // a lane that owns nothing would get. A name never narrows the set of refused files.
    it('refuses exactly the same files whatever the branch is called', async () => {
      const refused = async (branch: string) => {
        const v = await run(branch, fixture({ ...PROTECTED, 'apps/worker/a.ts': 'export {}\n' }))
        return PROTECTED_FILES.filter((f) => v.summary.includes(f)).sort()
      }
      const reference = await refused('unit9-1770')
      expect(reference).toEqual([...PROTECTED_FILES].sort())
      for (const [, branch] of NOT_THE_OWNING_LANE) expect(await refused(branch), branch).toEqual(reference)
    })

    it('a lane-less branch resolves to the lane that owns nothing, and `laneIdFromBranch` names none of the lookalikes', () => {
      for (const [, branch] of NOT_THE_OWNING_LANE.filter(([, b]) => b !== 'fleet/desktop/3181')) {
        expect(laneIdFromBranch(branch), branch).toBeUndefined()
      }
      expect(UNSCOPED_LANE.scope.owned).toEqual([])
    })
  })

  // Not a lane-less case: the name parses as a lane, the lane is unknown, and the
  // gate refuses before any path is read. Pinned so it can never become a quiet
  // fall-through to the lane-less rule's wider cousin.
  it('a fleet branch naming a lane that does not exist is refused outright', async () => {
    const verdict = await run('fleet/nonexistent/1', fixture(PROTECTED))
    expect(verdict.ok).toBe(false)
    expect(verdict.summary).toContain('unknown lane')
  })

  describe('positive control: the owning lane still writes its own supply chain', () => {
    it('fleet/infra/<n> may write CI and deploy files infra owns', async () => {
      const verdict = await run('fleet/infra/3308', fixture({
        '.github/workflows/ci.yml': 'name: ci\n',
        'deploy/ansible/playbooks/deploy.yml': '- hosts: all\n',
        'deploy/docker/docker-compose.yml': 'services: {}\n',
      }))
      expect(verdict.ok, verdict.summary).toBe(true)
    })

    it('a lane that does not own them is refused the very same diff', async () => {
      const verdict = await run('fleet/backend/3308', fixture({ '.github/workflows/ci.yml': 'name: ci\n' }))
      expect(verdict.ok).toBe(false)
    })
  })

  describe('what a lane-less branch still may write', () => {
    it('code outside the supply chain is routed for review, not refused', async () => {
      const verdict = await run('unit9-1770', fixture({ 'apps/worker/a.ts': 'export {}\n', 'docs/x.md': 'x\n' }))
      expect(verdict.ok, verdict.summary).toBe(true)
    })

    it('deploy test sources stay writable under #3213 — the carve-out is a path rule, not a branch rule', async () => {
      const verdict = await run('unit9-1770', fixture({ 'deploy/docker/tests/telephony/a.e2e.ts': 'export {}\n' }))
      expect(verdict.ok, verdict.summary).toBe(true)
    })

    it('a secret is refused on every shape of branch regardless', async () => {
      for (const branch of ['fleet/infra/3308', 'unit9-1770', 'fleet-infra-3308']) {
        const verdict = await run(branch, fixture({ 'apps/worker/.env': 'K=v\n' }))
        expect(verdict.ok, branch).toBe(false)
        expect(verdict.summary).toContain('apps/worker/.env')
      }
    })
  })

  describe('automation is admitted on evidence the sender cannot pick, never on a name', () => {
    const bot = (sha: string, over: Partial<PrCommitIdentity> = {}): PrCommitIdentity => ({
      sha, authorLogin: 'dependabot[bot]', committerLogin: 'web-flow', verified: true, ...over,
    })
    type Over = Partial<Parameters<typeof automatedProvenance>[0]>
    const depFiles: Files = { '.github/workflows/ci.yml': 'name: ci\nuses: a@v2\n', 'package.json': '{"name":"x"}\n' }
    const automated = (over: Over = {}) =>
      (r: Judged, branch: string) => () => automatedProvenance({
        ctx: { branch, repoDir: r.dir, baseSha: r.baseSha, headSha: r.headSha },
        eventName: 'pull_request', prHead: r.headSha,
        diff: async () => '', changedFiles: async () => [],
        prAuthor: 'dependabot[bot]',
        prCommits: async () => [bot(r.headSha)],
        log: () => {},
        ...over,
      })

    it('a Dependabot PR — author and every commit a verified bot — may write CI and manifests', async () => {
      const r = fixture(depFiles)
      const verdict = await run('dependabot/github_actions/a-2', r, { automated: automated()(r, 'dependabot/github_actions/a-2') })
      expect(verdict.ok, verdict.summary).toBe(true)
      expect(verdict.summary).toContain('supply-chain refusal lifted: bot-authored')
    })

    const REFUSED: Array<[string, (headSha: string) => Over]> = [
      ['a human author on a dependabot-looking branch', () => ({ prAuthor: 'someone' })],
      ['one commit by a human on a bot PR', (h) => ({ prCommits: async () => [bot(h), bot('c0ffee11', { authorLogin: 'someone', committerLogin: 'someone' })] })],
      ['an unverified bot commit', (h) => ({ prCommits: async () => [bot(h, { verified: false })] })],
      ['a commit list that omits the judged head', () => ({ prCommits: async () => [bot('0ldsha00')] })],
      ['no commit list', () => ({ prCommits: async () => undefined })],
      ['a commit lookup that is not wired', () => ({ prCommits: undefined })],
      ['a commit lookup that throws', () => ({ prCommits: async () => { throw new Error('boom') } })],
      ['no author', () => ({ prAuthor: undefined })],
    ]
    it.each(REFUSED)('is refused: %s', async (_name, tweak) => {
      const r = fixture(depFiles)
      const branch = 'dependabot/github_actions/a-2'
      const verdict = await run(branch, r, { automated: automated(tweak(r.headSha))(r, branch) })
      expect(verdict.ok, verdict.summary).toBe(false)
      expect(verdict.summary).toContain('only their owning lane')
    })

    it('an unwired or throwing lookup is the strict case', async () => {
      const r = fixture(depFiles)
      expect((await run('dependabot/x', r)).ok).toBe(false)
      expect((await run('dependabot/x', r, { automated: async () => { throw new Error('boom') } })).ok).toBe(false)
    })

    it('a bot author cannot smuggle a secret: never-write binds automation absolutely', async () => {
      const r = fixture({ 'apps/worker/.env': 'K=v\n' })
      const verdict = await run('dependabot/x', r, { automated: automated()(r, 'dependabot/x') })
      expect(verdict.ok).toBe(false)
      expect(verdict.summary).toContain('apps/worker/.env')
    })

    it('a lane branch never consults the automation lookup', async () => {
      const r = fixture({ '.github/workflows/ci.yml': 'name: ci\n' })
      const lookup = vi.fn(async (): Promise<AutomatedProvenance | undefined> => ({ kind: 'bot-authored', reason: 'forged' }))
      const verdict = await run('fleet/backend/3308', r, { automated: lookup })
      expect(verdict.ok).toBe(false)
      expect(lookup).not.toHaveBeenCalled()
    })

    // #3599. In a merge group the judged head is the commit the QUEUE built, which
    // is in no PR's commit list, so the waiver could never be given there: green on
    // `pull_request`, refused on `merge_group`, for every Dependabot PR.
    describe('in a merge group as on pull_request', () => {
      const BRANCH = 'dependabot/github_actions/a-2'
      const bump: Files = { '.github/workflows/ci.yml': workflow('v2', 'v1') }
      const second: Files = { 'package.json': '{"name":"x"}\n' }
      const human = { authorLogin: 'someone', committerLogin: 'someone' }

      type Queued = ReturnType<typeof queued>
      type EventName = 'pull_request' | 'merge_group'
      type Overrides = { commits?: PrCommitIdentity[]; prHead?: string | undefined; range?: Judged }

      /** Runs the gate as the named event would, with the real git proof, and keeps the log. */
      const gate = async (event: EventName, q: Queued, over: Overrides = {}) => {
        const prHead = q.prShas.at(-1) as string
        const range = over.range ?? (event === 'merge_group'
          ? { dir: q.dir, baseSha: q.entryBaseSha, headSha: q.groupSha }
          : { dir: q.dir, baseSha: q.forkSha, headSha: prHead })
        const logged: string[] = []
        const verdict = await run(BRANCH, range, {
          automated: () => automatedProvenance({
            ctx: { branch: BRANCH, repoDir: range.dir, baseSha: range.baseSha, headSha: range.headSha },
            eventName: event,
            prHead: 'prHead' in over ? over.prHead : prHead,
            diff: async () => '', changedFiles: async () => [],
            prAuthor: 'dependabot[bot]',
            prCommits: async () => over.commits ?? q.prShas.map((sha) => bot(sha)),
            log: (m) => logged.push(m),
          }),
        })
        return { ...verdict, log: logged.join('\n') }
      }
      const admitted = (v: { ok: boolean; summary: string; log: string }) => {
        expect(v.ok, `${v.summary}\n${v.log}`).toBe(true)
        expect(v.summary).toContain('supply-chain refusal lifted: bot-authored')
      }
      const refused = (v: { ok: boolean; summary: string; log: string }, why: string | RegExp) => {
        expect(v.ok, v.summary).toBe(false)
        expect(v.summary).toContain('only their owning lane')
        expect(v.log).toMatch(why)
      }

      it('merge_group: an all-bot PR gets the waiver although the judged head is none of its commits', async () => {
        const q = queued([bump, second])
        expect(q.prShas).not.toContain(q.groupSha)
        admitted(await gate('merge_group', q))
      })

      it('pull_request: the same PR still gets it', async () => {
        admitted(await gate('pull_request', queued([bump, second])))
      })

      describe.each<EventName>(['pull_request', 'merge_group'])('%s', (event) => {
        it('refuses a PR whose commit is not a bot\'s', async () => {
          const q = queued([bump])
          refused(await gate(event, q, { commits: [bot(q.prShas[0] as string, human)] }),
            /commit \w{8} is authored by someone, not a bot/)
        })

        it('refuses a bot commit followed by a non-bot commit', async () => {
          const q = queued([bump, second])
          const [first, later] = q.prShas as [string, string]
          refused(await gate(event, q, { commits: [bot(first), bot(later, human)] }),
            `commit ${later.slice(0, 8)} is authored by someone, not a bot`)
        })

        it('refuses a commit that only CLAIMS the bot\'s name: no GitHub-verified signature', async () => {
          const q = queued([bump])
          refused(await gate(event, q, { commits: [bot(q.prShas[0] as string, { verified: false })] }),
            'has no GitHub-verified signature')
        })
      })

      it('merge_group: an entry stacked on the one ahead of it is judged against that base and admitted', async () => {
        admitted(await gate('merge_group', queued([bump], { earlier: { 'apps/worker/a.ts': 'export {}\n' } })))
      })

      it('merge_group: a group holding a non-bot change as well is refused, naming the file', async () => {
        const q = queued([bump], { smuggled: { '.github/workflows/evil.yml': 'name: evil\n' } })
        refused(await gate('merge_group', q), /is not PR head \w{8} merged onto its base \w{8}.*\.github\/workflows\/evil\.yml/)
      })

      it('merge_group: a group of several entries is refused — another PR\'s supply chain inherits nothing', async () => {
        const q = queued([bump], { earlier: { '.github/workflows/other.yml': 'name: other\n' } })
        const several = { dir: q.dir, baseSha: q.mainSha, headSha: q.groupSha }
        refused(await gate('merge_group', q, { range: several }), '.github/workflows/other.yml')
      })

      it('merge_group: another change to the SAME file is refused, though the file list is identical', async () => {
        const q = queued([bump], { earlier: { '.github/workflows/ci.yml': workflow('v1', 'v9') } })
        const several = { dir: q.dir, baseSha: q.mainSha, headSha: q.groupSha }
        expect(git(q.dir, 'diff', '--name-only', `${q.mainSha}...${q.groupSha}`))
          .toBe(git(q.dir, 'diff', '--name-only', `${q.forkSha}...${q.prShas[0]}`))
        refused(await gate('merge_group', q, { range: several }), /is not PR head .*\.github\/workflows\/ci\.yml/)
      })

      it('merge_group: a PR head that could not be read is refused', async () => {
        refused(await gate('merge_group', queued([bump]), { prHead: undefined }), 'the PR\'s head could not be read')
      })

      it('merge_group: a PR head the group was not built from is refused', async () => {
        const q = queued([bump])
        git(q.dir, 'checkout', '-q', 'pr')
        const pushedLater = commit(q.dir, second, 'pushed after the group was built')
        refused(await gate('merge_group', q, { prHead: pushedLater, commits: [bot(pushedLater)] }),
          /is not PR head .*package\.json/)
      })

      it('merge_group: a PR head that no longer merges onto the group base is refused', async () => {
        const q = queued([bump], { earlier: { 'apps/worker/a.ts': 'export {}\n' } })
        git(q.dir, 'checkout', '-q', 'main')
        const conflicting = commit(q.dir, { '.github/workflows/ci.yml': workflow('v3', 'v1') }, 'main bumps a too')
        refused(await gate('merge_group', q, { range: { dir: q.dir, baseSha: conflicting, headSha: q.groupSha } }),
          'could not be merged onto the group base')
      })

      it('merge_group: fetches a PR head the base checkout does not have yet', async () => {
        const q = queued([bump])
        // The checkout holds `main` and the group, as the runner's does; the PR's
        // own commits are reachable only on the remote.
        git(q.dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
        const checkout = tempDir()
        git(checkout, 'clone', '-q', '--no-local', '--single-branch', '--branch', 'group', q.dir, '.')
        expect(() => git(checkout, 'cat-file', '-e', `${q.prShas[0]}^{commit}`)).toThrow()
        admitted(await gate('merge_group', q, { range: { dir: checkout, baseSha: q.entryBaseSha, headSha: q.groupSha } }))
      })
    })

    describe("knope's release PR", () => {
      const KNOPE = '[package]\nversioned_files = [\n    "package.json",\n]\nchangelog = "CHANGELOG.md"\n'
      const base: Files = { 'package.json': '{\n  "name": "x",\n  "version": "1.0.0"\n}\n', 'CHANGELOG.md': '# log\n' }
      const bump: Files = { 'package.json': '{\n  "name": "x",\n  "version": "1.0.1"\n}\n', 'CHANGELOG.md': '# log\n\n## 1.0.1\n- a\n' }
      const release = (r: Judged, branch: string) => () => automatedProvenance({
        ctx: { branch, repoDir: r.dir, baseSha: r.baseSha, headSha: r.headSha },
        eventName: 'pull_request', prHead: r.headSha,
        diff: async () => git(r.dir, 'diff', '--full-index', '--no-color', `${r.baseSha}...${r.headSha}`),
        changedFiles: async () => git(r.dir, 'diff', '--name-only', `${r.baseSha}...${r.headSha}`).split('\n'),
        knopeConfig: async () => KNOPE,
        log: () => {},
      })

      it('a pure version swap on the `release` branch may write the manifest', async () => {
        const r = judged(base, bump)
        const verdict = await run('release', r, { automated: release(r, 'release') })
        expect(verdict.ok, verdict.summary).toBe(true)
        expect(verdict.summary).toContain('supply-chain refusal lifted: release-pr')
      })

      it('the identical diff on any other branch name is refused — the name alone grants nothing', async () => {
        const r = judged(base, bump)
        for (const branch of ['unit9-1770', 'release-2', 'fleet-infra-1', 'feat/release']) {
          const verdict = await run(branch, r, { automated: release(r, branch) })
          expect(verdict.ok, branch).toBe(false)
          expect(verdict.summary, branch).toContain('package.json')
        }
      })

      it('the `release` branch carrying anything beyond a version swap is refused', async () => {
        const r = judged(base, { ...bump, '.github/workflows/ci.yml': 'name: ci\n' })
        const verdict = await run('release', r, { automated: release(r, 'release') })
        expect(verdict.ok).toBe(false)
        expect(verdict.summary).toContain('.github/workflows/ci.yml')
      })

      it('a dependency smuggled into the manifest on the `release` branch is refused', async () => {
        const r = judged(base, { ...bump, 'package.json': '{\n  "name": "x",\n  "version": "1.0.1",\n  "dependencies": {"evil": "1"}\n}\n' })
        const verdict = await run('release', r, { automated: release(r, 'release') })
        expect(verdict.ok).toBe(false)
      })
    })
  })
})
