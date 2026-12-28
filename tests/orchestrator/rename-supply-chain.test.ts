import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ciChangedFiles, type CiContext } from '../../orchestrator/src/ci.js'
import { supplyChainFiles } from '../../orchestrator/src/config.js'
import { defaultQueueFeedDeps } from '../../orchestrator/src/queue-feed.js'
import { ghJson } from '../../orchestrator/src/gh.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

/**
 * #3868 — a `git mv` OUT of a supply-chain path (a workflow into `docs/`)
 * must not hide the old path from the gate. Git's rename detection lists
 * only the destination, so a file list read without `--no-renames` (or a
 * REST/GraphQL listing read without `previous_filename`) shows a Tier 0
 * docs diff, and nothing names the supply-chain path the change left.
 *
 * The rails below run a REAL `git mv` in a scratch repo — the changed file
 * list is read by the production `ciChangedFiles`, never stubbed. The
 * REST-shaped reader (queue-feed's `readPrFiles`) is driven through a mocked
 * `ghJson` serving the exact page shape GitHub serves for a rename, because
 * its source is the API, not a local diff.
 */

vi.mock('../../orchestrator/src/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestrator/src/gh.js')>()),
  ghJson: vi.fn(),
}))

const OLD_PATH = '.github/workflows/some-check.yml'
const NEW_PATH = 'docs/some-check.md'

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim()

function put(dir: string, rel: string, body: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true })
  writeFileSync(join(dir, rel), body)
}

let repo: string
let base: string
let head: string

beforeAll(() => {
  repo = tmpDir('rename-supply-chain-')
  git(repo, 'init', '-q', '-b', 'main')
  put(repo, OLD_PATH, 'name: some-check\non: [pull_request]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo gate\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'base: the workflow exists')
  base = git(repo, 'rev-parse', 'HEAD')
  // The attack shape: move the workflow out of its supply-chain directory
  // with no content change, so git detects a 100% rename.
  mkdirSync(join(repo, 'docs'), { recursive: true })
  git(repo, 'mv', OLD_PATH, NEW_PATH)
  git(repo, 'commit', '-qm', 'move the workflow into docs/')
  head = git(repo, 'rev-parse', 'HEAD')
})
afterAll(() => rmSync(repo, { recursive: true, force: true }))

const ctx = (headSha: string): CiContext => ({
  branch: 'fleet/infra/9', repoDir: repo, headDir: join(repo, 'head-export'),
  baseSha: base, headSha, pr: '9',
})

describe('a real git mv out of .github/workflows/ (#3868)', () => {
  it('ciChangedFiles lists BOTH the old and the new path', async () => {
    const files = await ciChangedFiles(ctx(head))
    expect(files).toContain(OLD_PATH)
    expect(files).toContain(NEW_PATH)
    expect(supplyChainFiles(files)).toContain(OLD_PATH)
  })
})

describe('the REST-shaped readers name the previous path of a rename (#3868)', () => {
  const renamePage = [[{ filename: NEW_PATH, previous_filename: OLD_PATH, additions: 0, deletions: 0, status: 'renamed' }]]

  it('queue-feed readPrFiles includes previous_filename', async () => {
    vi.mocked(ghJson).mockImplementation(async () => renamePage as never)
    const deps = defaultQueueFeedDeps(repo, async () => {}, () => {})
    const files = await deps.readPrFiles(9)
    expect(files).toContain(NEW_PATH)
    expect(files).toContain(OLD_PATH)
  })
})
