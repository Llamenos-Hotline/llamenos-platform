import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultReviewAndMergeDeps, localChangedFileStats, parseNumstatZ } from '../../orchestrator/src/review-and-merge.js'

// #3481 — `gh pr diff` and `gh pr view --json files` both give out above a
// PR's size (406 `too_large` / a 100-file page). The diff and the file list are
// built from the objects `exportHead` fetched, from the MERGE BASE.

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim()

function put(dir: string, rel: string, body: string): void {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), body)
}

describe('a PR whose base has moved', () => {
  let repo: string
  let forkPoint: string
  let movedBase: string
  let head: string
  const BIG = 394

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'ram-large-'))
    git(repo, 'init', '-q', '-b', 'main')
    put(repo, 'README.md', 'one\n')
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'root')
    forkPoint = git(repo, 'rev-parse', 'HEAD')
    // The PR: BIG files, far above the diff API's 300-file ceiling.
    git(repo, 'checkout', '-q', '-b', 'pr')
    for (let i = 0; i < BIG; i++) put(repo, `pr/f${i}.txt`, `pr file ${i}\n`)
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'pr')
    head = git(repo, 'rev-parse', 'HEAD')
    // Main moves on, touching a file the PR never did.
    git(repo, 'checkout', '-q', 'main')
    put(repo, 'only-on-main.txt', 'main moved\n')
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'main moves')
    movedBase = git(repo, 'rev-parse', 'HEAD')
  })
  afterAll(() => rmSync(repo, { recursive: true, force: true }))

  it('builds the diff from the merge base: no file the PR never touched, every file it did', async () => {
    const deps = defaultReviewAndMergeDeps(repo, () => {})
    const diff = await deps.prDiff(head, movedBase)
    expect(diff).not.toContain('only-on-main.txt')
    expect(diff.match(/^diff --git /gm)).toHaveLength(BIG)
    expect(diff).toContain('diff --git a/pr/f393.txt b/pr/f393.txt')
    // Same bytes the CI gate hashes: full-index, so the text does not depend on the clone's size.
    expect(diff).toMatch(/^index 0{40}\.\.[0-9a-f]{40}/m)
  })

  it('reads the whole file list, not the first API page', async () => {
    const stats = await localChangedFileStats(repo, movedBase, head)
    expect(stats).toHaveLength(BIG)
    expect(stats.map((s) => s.path)).not.toContain('only-on-main.txt')
    expect(stats.every((s) => s.additions === 1)).toBe(true)
    expect(forkPoint).not.toBe(movedBase)
  })
})

describe('parseNumstatZ', () => {
  it('reads plain, binary and renamed entries (both rename paths kept, #3868)', () => {
    const out = [
      '3\t1\ta.ts', '-\t-\timg.png', '0\t0\t', 'old/name.ts', 'new/name.ts', '7\t0\tweird name\twith tab.ts',
    ].join('\0') + '\0'
    expect(parseNumstatZ(out)).toEqual([
      { path: 'a.ts', additions: 3 },
      { path: 'img.png', additions: 0 },
      { path: 'old/name.ts', additions: 0 },
      { path: 'new/name.ts', additions: 0 },
      { path: 'weird name\twith tab.ts', additions: 7 },
    ])
  })
  it('is empty for no output', () => {
    expect(parseNumstatZ('')).toEqual([])
  })
})
