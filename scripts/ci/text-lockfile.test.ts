// @suite: repo
/**
 * The root lockfile is the text bun.lock (#3865, text-lockfile migration).
 *
 * Newer Bun defaults to the text lockfile, and a stray binary bun.lockb beside
 * it is the drift vector: two root lockfiles can disagree, and a frozen install
 * judges only one of them. The text form is also the point of the migration —
 * a dependency change is reviewable in the diff instead of opaque bytes.
 *
 * The second rail is the one the rename actually needs: every LIVE consumer of
 * the lockfile path must name bun.lock. A CI cache key, a Dockerfile COPY or a
 * supply-chain write-gate list left naming bun.lockb does not fail loudly — it
 * silently stops matching, so the cache never hits, the image build copies
 * nothing, or a lockfile edit escapes the gate. `docs/` holds historical
 * planning prose and is exempt; the guard itself is exempt.
 *
 * The root CHANGELOG.md is exempt too (#4216): knope writes each entry from a
 * merged commit subject, so the line recording this very migration names
 * bun.lockb for as long as the history exists. Nothing consumes the changelog
 * as a lockfile path; it cannot go stale the way a cache key can, and a release
 * PR cannot edit it to satisfy the guard.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { cleanupTmpDirs, tmpDir } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const ROOT = join(import.meta.dir, '..', '..')

/** Generated history: it records what was named, it does not consume it. */
const HISTORY = new Set(['CHANGELOG.md'])

/** Tracked files under `root` that still name bun.lockb and are neither history, docs/ nor this guard. */
function staleConsumers(root: string): string[] {
  const r = spawnSync('git', ['grep', '-I', '-n', '-F', 'bun.lockb'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  expect(r.status === 0 || r.status === 1, 'git grep must succeed').toBe(true)
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(0, line.indexOf(':')))
    .filter((file) => !file.startsWith('docs/'))
    .filter((file) => !HISTORY.has(file))
    .filter((file) => file !== 'scripts/ci/text-lockfile.test.ts')
}

/** A throwaway repo whose tracked files are `files`, so `git grep` sees exactly them. */
function fixture(files: Record<string, string>): string {
  const root = tmpDir('text-lockfile-')
  const git = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  }
  git('init', '-q')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  git('add', '-A')
  git('commit', '-qm', 'fixture')
  return root
}

// The line knope wrote into release 0.24.0 (#3844) from #3883's commit subject.
const CHANGELOG_ENTRY = '- text-lockfile migration — bun.lockb → bun.lock (#3865 follow-up) (#3883)\n'

describe('the root lockfile is the text bun.lock (#3865)', () => {
  it('bun.lock exists and no binary bun.lockb sits beside it', () => {
    expect(existsSync(join(ROOT, 'bun.lock')), 'root bun.lock must exist').toBe(true)
    expect(existsSync(join(ROOT, 'bun.lockb')), 'bun.lockb is retired (#3865) — the text bun.lock is the only root lockfile').toBe(false)
  })

  it('no live consumer of the lockfile path still names bun.lockb', () => {
    expect(staleConsumers(ROOT), 'these files still name the retired binary lockfile — point them at bun.lock (historical prose belongs in docs/)').toEqual([])
  })
})

describe('what the guard can and cannot act on (#4216)', () => {
  it('a changelog entry naming bun.lockb passes', () => {
    expect(staleConsumers(fixture({ 'CHANGELOG.md': CHANGELOG_ENTRY, 'README.md': 'clean\n' }))).toEqual([])
  })

  it('a live file naming bun.lockb still fails', () => {
    const root = fixture({
      'CHANGELOG.md': CHANGELOG_ENTRY,
      '.github/workflows/ci.yml': 'key: ${{ hashFiles(\'bun.lockb\') }}\n',
      'Dockerfile': 'COPY bun.lockb ./\n',
    })
    expect(staleConsumers(root).sort()).toEqual(['.github/workflows/ci.yml', 'Dockerfile'])
  })

  it('only the root changelog is history: a nested CHANGELOG.md is a live file', () => {
    expect(staleConsumers(fixture({ 'site/CHANGELOG.md': CHANGELOG_ENTRY }))).toEqual(['site/CHANGELOG.md'])
  })

  it("the release 0.24.0 changelog's entry is the shape the guard now passes", () => {
    expect(staleConsumers(fixture({ 'CHANGELOG.md': `## 0.24.0\n\n${CHANGELOG_ENTRY}` }))).toEqual([])
  })
})
