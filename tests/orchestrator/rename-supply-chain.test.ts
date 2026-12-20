import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ciChangedFiles, decideReviewGate, decideReviewSet, type CiContext } from '../../orchestrator/src/ci.js'
import { supplyChainFiles } from '../../orchestrator/src/config.js'
import { defaultReviewAndMergeDeps, localChangedFileStats } from '../../orchestrator/src/review-and-merge.js'
import { defaultQueueFeedDeps } from '../../orchestrator/src/queue-feed.js'
import { ghJson } from '../../orchestrator/src/gh.js'
import type { ReviewerResolution } from '../../orchestrator/src/specialist.js'

/**
 * #3868 — a `git mv` OUT of a supply-chain path (a workflow into `docs/`)
 * must not hide the old path from the review gate. Git's rename detection
 * lists only the destination, so a file list read without `--no-renames`
 * (or a REST/GraphQL listing read without `previous_filename`) shows a
 * Tier 0 docs diff: `decideReviewSet` never adds crypto-security-reviewer,
 * `decideReviewGate` concludes `low-tier` — green with no model review —
 * while `fleet/verify` (which pins `--no-renames`) sees the deletion and
 * passes too.
 *
 * The gate rails below run a REAL `git mv` in a scratch repo — the changed
 * file list is read by the production `ciChangedFiles` / `localChangedFileStats`,
 * never stubbed. The REST-shaped readers (queue-feed's `readPrFiles`,
 * review-and-merge's `readPr`) are driven through a mocked `ghJson` serving
 * the exact page shape GitHub serves for a rename, because their source is
 * the API, not a local diff.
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

const resolveOk = (name: string): Promise<ReviewerResolution> =>
  Promise.resolve({ ok: true as const, profile: { agent: name, instructions: `you are ${name}` } })

let repo: string
let base: string
let head: string
let docsHead: string

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'rename-supply-chain-'))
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
  // Control: an ordinary docs-only branch off the same base.
  git(repo, 'checkout', '-q', '-b', 'docs-only', base)
  put(repo, 'docs/notes.md', 'just prose\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'docs only')
  docsHead = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'checkout', '-q', 'main')
})
afterAll(() => rmSync(repo, { recursive: true, force: true }))

const ctx = (headSha: string): CiContext => ({
  branch: 'fleet/infra/9', repoDir: repo, headDir: join(repo, 'head-export'),
  baseSha: base, headSha, pr: '9',
})

/** The gate with its file list and review set wired to the REAL readers —
 *  only the cache, the diff text (cache-key input) and the profile resolver
 *  are stood in. */
const gate = (headSha: string) => decideReviewGate({
  ctx: ctx(headSha),
  prDiff: async () => '',
  changedFiles: () => ciChangedFiles(ctx(headSha)),
  cacheFor: () => ({ async lookup() { return undefined }, async record() {} }),
  requested: true, republishOnly: false,
  reviewSet: (files) => decideReviewSet({ labels: [], changedFiles: files, description: '', resolve: resolveOk }),
  log: () => {},
})

describe('a real git mv out of .github/workflows/ (#3868)', () => {
  it('ciChangedFiles lists BOTH the old and the new path', async () => {
    const files = await ciChangedFiles(ctx(head))
    expect(files).toContain(OLD_PATH)
    expect(files).toContain(NEW_PATH)
    expect(supplyChainFiles(files)).toContain(OLD_PATH)
  })

  it('the gate requires the security review — never low-tier green', async () => {
    const o = await gate(head)
    expect(o.kind, 'a renamed workflow must not read as a Tier 0 docs diff').toBe('run-engine')
    expect(o.kind === 'run-engine' && o.profiles).toEqual(['crypto-security-reviewer'])
  })

  it('localChangedFileStats (review-and-merge) lists BOTH paths too', async () => {
    const stats = await localChangedFileStats(repo, base, head)
    expect(stats.map((s) => s.path)).toContain(OLD_PATH)
    expect(stats.map((s) => s.path)).toContain(NEW_PATH)
  })

  it('an ordinary docs-only diff still concludes low-tier — the heuristic is not disabled', async () => {
    const o = await gate(docsHead)
    expect(o.kind).toBe('low-tier')
  })
})

describe('the REST-shaped readers name the previous path of a rename (#3868)', () => {
  const view = {
    headRefOid: 'head111', baseRefOid: 'base000', headRefName: 'fleet/infra/9',
    author: { login: 'a-person', is_bot: false }, title: 't', body: 'b',
  }
  const renamePage = [[{ filename: NEW_PATH, previous_filename: OLD_PATH, additions: 0, deletions: 0, status: 'renamed' }]]

  it('queue-feed readPrFiles includes previous_filename', async () => {
    vi.mocked(ghJson).mockImplementation(async () => renamePage as never)
    const deps = defaultQueueFeedDeps(repo, async () => {}, () => {})
    const files = await deps.readPrFiles(9)
    expect(files).toContain(NEW_PATH)
    expect(files).toContain(OLD_PATH)
  })

  it('review-and-merge readPr builds its facts from both paths', async () => {
    vi.mocked(ghJson).mockImplementation(async (args: string[]) =>
      (args[0] === 'api' ? renamePage : view) as never)
    const deps = defaultReviewAndMergeDeps(repo, () => {})
    const facts = await deps.readPr('9')
    expect(facts?.changedFiles).toContain(NEW_PATH)
    expect(facts?.changedFiles).toContain(OLD_PATH)
    expect(facts && supplyChainFiles(facts.changedFiles)).toContain(OLD_PATH)
  })
})
