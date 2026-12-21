import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  runVerifyCi, laneIdFromBranch, UNSCOPED_LANE,
  type CiContext, type VerifyCiDeps,
} from '../../orchestrator/src/ci.js'
import { verifyMechanical } from '../../orchestrator/src/verify.js'
import { loadGrantableLanes, LANE_MODES_FILE, type Lane } from '../../orchestrator/src/config.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

/** Every branch shape gets the same mechanical verdict (#3860). */
const repos: string[] = []
afterEach(() => { for (const d of repos.splice(0)) rmSync(d, { recursive: true, force: true }) })

const git = (dir: string, ...args: string[]): string => execFileSync('git', args, { cwd: dir }).toString().trim()
type Files = Record<string, string>
type Judged = { dir: string; baseSha: string; headSha: string }

function tempDir(): string {
  const dir = tmpDir('llamenos-scope-shapes-')
  repos.push(dir)
  return dir
}

function commit(dir: string, files: Files, message: string): string {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true })
    writeFileSync(join(dir, p), c)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', message)
  return git(dir, 'rev-parse', 'HEAD')
}

function judged(base: Files, head: Files): Judged {
  const dir = tempDir()
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  const baseSha = commit(dir, { 'README.md': 'base\n', ...base }, 'base')
  const headSha = commit(dir, head, 'head')
  git(dir, 'checkout', '-q', '--detach', baseSha)
  return { dir, baseSha, headSha }
}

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

const BRANCH_SHAPES: Array<[shape: string, branch: string]> = [
  ['a lane that does not own the path', 'fleet/desktop/3181'],
  ['the owning lane', 'fleet/infra/3860'],
  ['a lane that does not exist', 'fleet/nonexistent/1'],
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

describe('supply-chain verification is lane independent (#3860)', () => {
  let lanes: Lane[]
  beforeAll(async () => { lanes = await loadGrantableLanes(process.cwd(), LANE_MODES_FILE) })

  const fixture = (head: Files) => judged({}, head)
  const run = async (branch: string, r: Judged, over: Partial<VerifyCiDeps> = {}) => {
    const ctx: CiContext = { branch, repoDir: r.dir, headDir: '/nonexistent/head', baseSha: r.baseSha, headSha: r.headSha, pr: '1' }
    return runVerifyCi({
      ctx,
      lanes: async () => lanes,
      verify: (v) => verifyMechanical({ ...v, skipTests: true }),
      pathExists: () => false,
      log: () => {},
      ...over,
    })
  }

  it('is not a hollow fixture — every protected path is listed for review', async () => {
    const verdict = await run('fleet/desktop/3860', fixture(PROTECTED))
    expect(verdict.ok, verdict.summary).toBe(true)
    expect(verdict.summary).toContain('supply-chain review required:')
    expect(verdict.summary).toContain('supply-chain-reviewer (Opus) on the requested head')
    expect(verdict.summary).not.toContain('needs-human')
    for (const f of PROTECTED_FILES) expect(verdict.summary, f).toContain(f)
  })

  it.each(BRANCH_SHAPES)('%s (%s)', async (_shape, branch) => {
    const verdict = await run(branch, fixture(PROTECTED))
    expect(verdict.ok, `${branch}: ${verdict.summary}`).toBe(true)
    expect(verdict.summary).not.toContain('only their owning lane')
    for (const f of PROTECTED_FILES) expect(verdict.summary, `${branch} must report ${f}`).toContain(f)
  })

  it.each(PROTECTED_FILES)('%s alone passes mechanical verification on a lane-less branch', async (file) => {
    const verdict = await run('unit9-3860', fixture({ [file]: PROTECTED[file] as string }))
    expect(verdict.ok, verdict.summary).toBe(true)
    expect(verdict.summary).toContain(file)
  })

  it('reports exactly the same files whatever the branch is called', async () => {
    const reported = async (branch: string) => {
      const v = await run(branch, fixture({ ...PROTECTED, 'apps/worker/a.ts': 'export {}\n' }))
      return PROTECTED_FILES.filter((f) => v.summary.includes(f)).sort()
    }
    const reference = await reported('unit9-3860')
    expect(reference).toEqual([...PROTECTED_FILES].sort())
    for (const [, branch] of BRANCH_SHAPES) expect(await reported(branch), branch).toEqual(reference)
  })

  it('a lane-less branch resolves to the lane that owns nothing, and laneIdFromBranch names none of the lookalikes', () => {
    for (const [, branch] of BRANCH_SHAPES.filter(([, b]) => !['fleet/desktop/3181', 'fleet/infra/3860', 'fleet/nonexistent/1'].includes(b))) {
      expect(laneIdFromBranch(branch), branch).toBeUndefined()
    }
    expect(UNSCOPED_LANE.scope.owned).toEqual([])
  })

  it('code outside the supply chain is routed for review, not refused', async () => {
    const verdict = await run('unit9-3860', fixture({ 'apps/worker/a.ts': 'export {}\n', 'docs/x.md': 'x\n' }))
    expect(verdict.ok, verdict.summary).toBe(true)
    expect(verdict.summary).not.toContain('supply-chain review required:')
  })

  it('deploy test sources keep their existing carve-out', async () => {
    const verdict = await run('unit9-3860', fixture({ 'deploy/docker/tests/telephony/a.e2e.ts': 'export {}\n' }))
    expect(verdict.ok, verdict.summary).toBe(true)
    expect(verdict.summary).not.toContain('supply-chain review required:')
  })

  it('a secret is refused on every shape of branch regardless', async () => {
    for (const branch of ['fleet/infra/3860', 'unit9-3860', 'fleet-infra-3860']) {
      const verdict = await run(branch, fixture({ 'apps/worker/.env': 'K=v\n' }))
      expect(verdict.ok, branch).toBe(false)
      expect(verdict.summary).toContain('apps/worker/.env')
      expect(verdict.summary).not.toContain('supply-chain review required:')
    }
  })

  it('a release-shaped manifest change passes verify but is still listed for the security review', async () => {
    const r = judged(
      { 'package.json': '{\n  "name": "x",\n  "version": "1.0.0"\n}\n' },
      { 'package.json': '{\n  "name": "x",\n  "version": "1.0.1"\n}\n' },
    )
    const verdict = await run('release', r)
    expect(verdict.ok, verdict.summary).toBe(true)
    expect(verdict.summary).toContain('supply-chain review required: package.json')
    expect(verdict.summary).not.toContain('refusal lifted')
  })
})
