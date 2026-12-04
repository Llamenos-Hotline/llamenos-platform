import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, chmodSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, it, expect } from 'vitest'
import { patchIds, changedSince, changedBetweenHeads, carries } from '../../../orchestrator/src/volley/rangediff.js'
import { loadRoster, type Expert } from '../../../orchestrator/src/volley/roster.js'

const execFileAsync = promisify(execFile)

const roster: Expert[] = loadRoster(JSON.parse(readFileSync(join(import.meta.dirname, '../../../orchestrator/volley/roster.json'), 'utf8')))
const expert = (name: string): Expert => {
  const e = roster.find((x) => x.name === name)
  if (e === undefined) throw new Error(`no expert ${name}`)
  return e
}

/** The test's own git calls never read the host's global or system config. */
const TEST_GIT_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

/** A throwaway repo; every git call it makes runs inside the calling test. */
interface Repo {
  dir: string
  git: (...args: string[]) => Promise<string>
  write: (path: string, content: string | Buffer) => void
  commit: (message: string) => Promise<string>
}

async function makeRepo(): Promise<Repo> {
  const dir = mkdtempSync(join(tmpdir(), 'volley-rangediff-'))
  const git = async (...args: string[]): Promise<string> => (await execFileAsync('git', ['-C', dir, ...args], { env: TEST_GIT_ENV })).stdout.trim()
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.name', 'Volley Test')
  await git('config', 'user.email', 'volley-test@example.invalid')
  await git('config', 'commit.gpgsign', 'false')
  const write = (path: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  const commit = async (message: string): Promise<string> => {
    await git('add', '-A')
    await git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  return { dir, git, write, commit }
}

const lines = (n: number, edit: Record<number, string> = {}): string =>
  Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join('\n') + '\n'

/** main with a.ts, b.ts and shared.ts; branch `pr` edits a.ts and b.ts. */
async function prRepo(): Promise<Repo & { oldHead: string }> {
  const repo = await makeRepo()
  repo.write('a.ts', lines(30))
  repo.write('b.ts', lines(5))
  repo.write('shared.ts', lines(5))
  await repo.commit('init')
  await repo.git('checkout', '-q', '-b', 'pr')
  repo.write('a.ts', lines(30, { 25: 'pr edit' }))
  repo.write('b.ts', lines(5, { 2: 'pr edit' }))
  const oldHead = await repo.commit('pr')
  return { ...repo, oldHead }
}

describe('patchIds', () => {
  it('maps every path the PR changes, and only those', async () => {
    const repo = await prRepo()
    const ids = await patchIds(repo.dir, 'main', 'pr')
    expect(Object.keys(ids).sort()).toEqual(['a.ts', 'b.ts'])
    expect(ids['a.ts']).toMatch(/^[0-9a-f]{64}$/)
  })

  it('takes paths literally: spaces, brackets and glob characters', async () => {
    const repo = await prRepo()
    repo.write('dir/my file[1]*.ts', 'x\n')
    await repo.commit('odd name')
    expect(Object.keys(await patchIds(repo.dir, 'main', 'pr')).sort()).toEqual(['a.ts', 'b.ts', 'dir/my file[1]*.ts'])
  })
})

describe('changedBetweenHeads', () => {
  it('the author edits a.ts: a.ts changed', async () => {
    const repo = await prRepo()
    repo.write('a.ts', lines(30, { 25: 'pr edit, take two' }))
    const newHead = await repo.commit('author edit')
    expect(await changedBetweenHeads(repo.dir, 'main', repo.oldHead, newHead)).toEqual(['a.ts'])
  })

  it('the integrator merges main bringing an unrelated z.ts: nothing changed (Review Focus 3)', async () => {
    const repo = await prRepo()
    await repo.git('checkout', '-q', 'main')
    repo.write('z.ts', 'unrelated\n')
    await repo.commit('another PR lands')
    await repo.git('checkout', '-q', 'pr')
    await repo.git('merge', '-q', '--no-edit', 'main')
    const merged = await repo.git('rev-parse', 'HEAD')
    expect(await changedBetweenHeads(repo.dir, 'main', repo.oldHead, merged)).toEqual([])
  })

  it('a rebase onto a base that changed a different file: nothing changed', async () => {
    const repo = await prRepo()
    await repo.git('checkout', '-q', 'main')
    repo.write('z.ts', 'unrelated\n')
    await repo.commit('another PR lands')
    await repo.git('rebase', '-q', 'main', 'pr')
    const rebased = await repo.git('rev-parse', 'pr')
    expect(rebased).not.toBe(repo.oldHead)
    expect(await changedBetweenHeads(repo.dir, 'main', repo.oldHead, rebased)).toEqual([])
  })

  it('a rebase onto a base that changed far-off lines of the SAME file: changed (R17\'s accepted cost)', async () => {
    const repo = await prRepo()
    await repo.git('checkout', '-q', 'main')
    repo.write('a.ts', ['top 1', 'top 2', ...lines(30).trimEnd().split('\n')].join('\n') + '\n')
    await repo.commit('another PR edits the top of a.ts')
    await repo.git('rebase', '-q', 'main', 'pr')
    const rebased = await repo.git('rev-parse', 'pr')
    expect(await changedBetweenHeads(repo.dir, 'main', repo.oldHead, rebased)).toEqual(['a.ts'])
  })

  it('the same edit moved to another block with identical surroundings: changed', async () => {
    const block = (name: string, enabled: boolean): string[] =>
      [`section: ${name}`, '  x: 0', '  a: 1', '  b: 2', '  c: 3', `  enabled: ${enabled}`, '  d: 4', '  e: 5', '  f: 6']
    const config = (prod: boolean, test: boolean): string => [...block('prod', prod), ...block('test', test)].join('\n') + '\n'
    const repo = await makeRepo()
    repo.write('config.yml', config(false, false))
    await repo.commit('init')
    await repo.git('checkout', '-q', '-b', 'pr')
    repo.write('config.yml', config(false, true))
    const enableTest = await repo.commit('enable in test')
    repo.write('config.yml', config(true, false))
    const enableProd = await repo.commit('enable in prod instead')
    expect(await changedBetweenHeads(repo.dir, 'main', enableTest, enableProd)).toEqual(['config.yml'])
  })

  it('the author reverts their own change to a.ts: a.ts changed', async () => {
    const repo = await prRepo()
    repo.write('a.ts', lines(30))
    const newHead = await repo.commit('revert a.ts')
    expect(await changedBetweenHeads(repo.dir, 'main', repo.oldHead, newHead)).toEqual(['a.ts'])
  })

  it('a binary change is detected', async () => {
    const repo = await prRepo()
    repo.write('img.bin', Buffer.from([0, 1, 2, 3]))
    const withBinary = await repo.commit('add binary')
    repo.write('img.bin', Buffer.from([0, 1, 2, 4]))
    const edited = await repo.commit('edit binary')
    expect(await changedBetweenHeads(repo.dir, 'main', withBinary, edited)).toEqual(['img.bin'])
  })

  it('a mode-only change is detected', async () => {
    const repo = await prRepo()
    chmodSync(join(repo.dir, 'b.ts'), 0o755)
    const newHead = await repo.commit('chmod b.ts')
    expect(await changedBetweenHeads(repo.dir, 'main', repo.oldHead, newHead)).toEqual(['b.ts'])
  })

  it('a rename counts as a delete plus an add', async () => {
    const repo = await prRepo()
    await repo.git('mv', 'b.ts', 'c.ts')
    const newHead = await repo.commit('rename')
    expect(await changedBetweenHeads(repo.dir, 'main', repo.oldHead, newHead)).toEqual(['b.ts', 'c.ts'])
  })
})

/** The PR's tip, then `edit` applied on top of it as one more commit. */
async function afterEdit(edit: (repo: Repo) => Promise<void> | void): Promise<string[]> {
  const repo = await prRepo()
  await edit(repo)
  const newHead = await repo.commit('edit')
  return changedBetweenHeads(repo.dir, 'main', repo.oldHead, newHead)
}

/** A PR whose first commit adds `setup`, then `edit` on top. */
async function afterSetupThenEdit(setup: (repo: Repo) => Promise<void> | void, edit: (repo: Repo) => Promise<void> | void): Promise<string[]> {
  const repo = await prRepo()
  await setup(repo)
  const before = await repo.commit('setup')
  await edit(repo)
  const after = await repo.commit('edit')
  return changedBetweenHeads(repo.dir, 'main', before, after)
}

describe('every byte of the PR\'s own patch counts', () => {
  it('whitespace inside a line: rm -rf /tmp /x vs rm -rf/tmp/x', async () => {
    expect(await afterSetupThenEdit((r) => r.write('run.sh', 'rm -rf /tmp /x\n'), (r) => r.write('run.sh', 'rm -rf/tmp/x\n')))
      .toEqual(['run.sh'])
  })
  it('a Python re-indent', async () => {
    expect(await afterSetupThenEdit(
      (r) => r.write('m.py', 'if x:\n    a()\n    b()\n'),
      (r) => r.write('m.py', 'if x:\n    a()\nb()\n'),
    )).toEqual(['m.py'])
  })
  it('a YAML re-indent', async () => {
    expect(await afterSetupThenEdit(
      (r) => r.write('c.yml', 'a:\n  b: 1\n  c: 2\n'),
      (r) => r.write('c.yml', 'a:\n  b: 1\nc: 2\n'),
    )).toEqual(['c.yml'])
  })
  it('trailing whitespace only', async () => {
    expect(await afterEdit((r) => r.write('b.ts', lines(5, { 2: 'pr edit ' })))).toEqual(['b.ts'])
  })
  it('a non-UTF-8 byte (Latin-1 \\xe8 to \\xe7)', async () => {
    expect(await afterSetupThenEdit(
      (r) => r.write('l1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe8, 0x0a])),
      (r) => r.write('l1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe7, 0x0a])),
    )).toEqual(['l1.txt'])
  })
  it('a symlink retargeted', async () => {
    expect(await afterSetupThenEdit(
      (r) => symlinkSync('a.ts', join(r.dir, 'link')),
      (r) => { unlinkSync(join(r.dir, 'link')); symlinkSync('b.ts', join(r.dir, 'link')) },
    )).toEqual(['link'])
  })
  it('a submodule pointer moved', async () => {
    // A gitlink with an empty, unpopulated checkout, as a fresh clone has.
    const gitlink = (sha: string) => async (r: Repo): Promise<void> => {
      mkdirSync(join(r.dir, 'sub'), { recursive: true })
      await r.git('update-index', '--add', '--cacheinfo', `160000,${sha},sub`)
    }
    expect(await afterSetupThenEdit(gitlink('1'.repeat(40)), gitlink('2'.repeat(40)))).toEqual(['sub'])
  })
  it('a file the PR edited is now deleted instead', async () => {
    expect(await afterEdit((r) => unlinkSync(join(r.dir, 'b.ts')))).toEqual(['b.ts'])
  })
  it('a file the PR never touched is now deleted', async () => {
    expect(await afterEdit((r) => unlinkSync(join(r.dir, 'shared.ts')))).toEqual(['shared.ts'])
  })
  it('an empty file added', async () => {
    expect(await afterEdit((r) => r.write('empty.txt', ''))).toEqual(['empty.txt'])
  })
  it('an empty file given content', async () => {
    expect(await afterSetupThenEdit((r) => r.write('empty.txt', ''), (r) => r.write('empty.txt', '\n'))).toEqual(['empty.txt'])
  })
})

describe('paths named like Object.prototype members', () => {
  it.each(['__proto__', 'constructor', 'toString'])('an edit to a root file named %s is changed', async (name) => {
    expect(await afterSetupThenEdit((r) => r.write(name, 'one\n'), (r) => r.write(name, 'two\n'))).toEqual([name])
  })
  it.each(['__proto__', 'constructor', 'toString'])('%s is an own key of the id map', async (name) => {
    const repo = await prRepo()
    repo.write(name, 'x\n')
    await repo.commit('add')
    const ids = await patchIds(repo.dir, 'main', 'pr')
    expect(Object.hasOwn(ids, name)).toBe(true)
    expect(Object.keys(ids)).toContain(name)
  })
  it('changedSince reads only own keys, also from a JSON round-trip', () => {
    const recorded: Record<string, string> = JSON.parse('{"__proto__":"1","a":"2"}')
    expect(changedSince(recorded, JSON.parse('{"__proto__":"x","a":"2"}'))).toEqual(['__proto__'])
    expect(changedSince(recorded, JSON.parse('{"a":"2"}'))).toEqual(['__proto__'])
    expect(changedSince({ a: '1' }, { a: '1', constructor: '2' })).toEqual(['constructor'])
    expect(changedSince({ toString: '1' }, { toString: '1' })).toEqual([])
  })
})

describe('a binary delta', () => {
  it('the same delta against a changed base is changed (R18)', async () => {
    // Two 4 KiB binary bodies of equal length; the PR changes only the last byte.
    const body = (k: number): Buffer => Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * k) % 251))
    const file = (k: number, last: string): Buffer => Buffer.concat([body(k), Buffer.from(last)])
    const repo = await makeRepo()
    repo.write('f.bin', file(3, 'A'))
    const oldBase = await repo.commit('base')
    repo.write('f.bin', file(3, 'B'))
    const oldHead = await repo.commit('pr: last byte')
    const recorded = await patchIds(repo.dir, oldBase, oldHead)
    expect((await repo.git('diff', '--binary', oldBase, oldHead)).split('\n')).toContain('GIT binary patch')

    // Another PR rewrites the body; the author redoes the same one-byte edit.
    await repo.git('checkout', '-q', '-b', 'main2', oldBase)
    repo.write('f.bin', file(7, 'A'))
    const newBase = await repo.commit('another PR rewrites the body')
    repo.write('f.bin', file(7, 'B'))
    const newHead = await repo.commit('pr: last byte, redone')
    expect(changedSince(recorded, await patchIds(repo.dir, newBase, newHead))).toEqual(['f.bin'])
  })
})

describe('changedSince, from recorded ids alone (spec A5)', () => {
  it('a rebase after another PR lands on a file outside this PR\'s patch, with the old head gc\'d: nothing changed', async () => {
    const repo = await prRepo()
    const recorded = await patchIds(repo.dir, 'main', 'pr')

    // Another PR lands on shared.ts, which this PR's patch does not touch.
    await repo.git('checkout', '-q', 'main')
    repo.write('shared.ts', lines(5, { 3: 'another PR' }))
    await repo.commit('another PR edits shared.ts')
    await repo.git('rebase', '-q', 'main', 'pr')
    const newHead = await repo.git('rev-parse', 'pr')

    // The force-push left the old head unreachable: expire it and prune it.
    await repo.git('reflog', 'expire', '--expire=now', '--all')
    await repo.git('gc', '-q', '--prune=now')
    await expect(repo.git('cat-file', '-e', `${repo.oldHead}^{commit}`)).rejects.toThrow()

    expect(changedSince(recorded, await patchIds(repo.dir, 'main', newHead))).toEqual([])
  })

  it('reports added, removed and different paths, sorted', () => {
    expect(changedSince({ a: '1', b: '2', c: '3' }, { a: '1', b: 'x', d: '4' })).toEqual(['b', 'c', 'd'])
    expect(changedSince({}, {})).toEqual([])
  })
})

describe('carries', () => {
  it('security\'s approval carries over a docs-only change', () => {
    expect(carries(['docs/x.md'], expert('security'))).toBe(true)
  })
  it('security\'s does not carry over a code change', () => {
    expect(carries(['docs/x.md', 'apps/worker/routes/calls.ts'], expert('security'))).toBe(false)
  })
  it('always-globs are not tier-filtered', () => {
    expect(carries(['bun.lock'], expert('security'))).toBe(false)
  })
  it('crypto\'s approval carries over code outside its globs', () => {
    expect(carries(['apps/worker/routes/calls.ts'], expert('crypto'))).toBe(true)
    expect(carries(['packages/crypto/src/lib.rs'], expert('crypto'))).toBe(false)
  })
  it('nothing changed carries every approval', () => {
    expect(roster.every((e) => carries([], e))).toBe(true)
  })
})
