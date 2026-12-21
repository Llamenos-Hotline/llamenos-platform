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
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'

const ROOT = join(import.meta.dir, '..', '..')

describe('the root lockfile is the text bun.lock (#3865)', () => {
  it('bun.lock exists and no binary bun.lockb sits beside it', () => {
    expect(existsSync(join(ROOT, 'bun.lock')), 'root bun.lock must exist').toBe(true)
    expect(existsSync(join(ROOT, 'bun.lockb')), 'bun.lockb is retired (#3865) — the text bun.lock is the only root lockfile').toBe(false)
  })

  it('no live consumer of the lockfile path still names bun.lockb', () => {
    const r = spawnSync('git', ['grep', '-I', '-n', '-F', 'bun.lockb'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    expect(r.status === 0 || r.status === 1, 'git grep must succeed').toBe(true)
    const stale = r.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(0, line.indexOf(':')))
      .filter((file) => !file.startsWith('docs/'))
      .filter((file) => file !== 'scripts/ci/text-lockfile.test.ts')
    expect(stale, 'these files still name the retired binary lockfile — point them at bun.lock (historical prose belongs in docs/)').toEqual([])
  })
})
