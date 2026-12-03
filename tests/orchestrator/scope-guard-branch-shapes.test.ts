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

/** A repo with `base` committed and then `head` applied, left parked on the base. */
function judged(base: Files, head: Files): { dir: string; baseSha: string; headSha: string } {
  const dir = mkdtempSync(join(tmpdir(), 'llamenos-scope-shapes-'))
  repos.push(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  const put = (files: Files) => {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true })
      writeFileSync(join(dir, p), c)
    }
  }
  put({ 'README.md': 'base\n', ...base })
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  const baseSha = git(dir, 'rev-parse', 'HEAD')
  put(head)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'head')
  const headSha = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'checkout', '-q', '--detach', baseSha)
  return { dir, baseSha, headSha }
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
      (r: { headSha: string }, branch: string) => () => automatedProvenance({
        ctx: { branch, headSha: r.headSha },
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

    describe("knope's release PR", () => {
      const KNOPE = '[package]\nversioned_files = [\n    "package.json",\n]\nchangelog = "CHANGELOG.md"\n'
      const base: Files = { 'package.json': '{\n  "name": "x",\n  "version": "1.0.0"\n}\n', 'CHANGELOG.md': '# log\n' }
      const bump: Files = { 'package.json': '{\n  "name": "x",\n  "version": "1.0.1"\n}\n', 'CHANGELOG.md': '# log\n\n## 1.0.1\n- a\n' }
      const release = (r: { dir: string; baseSha: string; headSha: string }, branch: string) => () => automatedProvenance({
        ctx: { branch, headSha: r.headSha },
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
