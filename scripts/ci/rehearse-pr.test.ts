// @suite: repo
// scripts/ci/rehearse-pr.sh (#3688): the tree it would rehearse is the PR head
// MERGED with the base, built in a throwaway repo; nothing is pushed or dispatched.
import { afterEach, beforeEach, describe, expect, test, afterAll } from 'bun:test'
import { chmodSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const SCRIPT = join(import.meta.dir, 'rehearse-pr.sh')

let repo: string
const git = (...args: string[]): string => {
  const p = Bun.spawnSync(['git', ...args], {
    cwd: repo,
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
  })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}
const commit = (file: string, body: string, msg: string): void => {
  writeFileSync(join(repo, file), body)
  git('add', file)
  git('commit', '-q', '-m', msg)
}
const run = (args: string[], env: Record<string, string> = {}) => {
  const p = Bun.spawnSync(['bash', SCRIPT, ...args], {
    cwd: repo,
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', ...env },
  })
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() }
}

beforeEach(() => {
  repo = tmpDir('rehearse-pr-')
  git('init', '-q', '-b', 'main')
  commit('a.txt', 'a\n', 'root')
  git('checkout', '-q', '-b', 'pr')
  commit('pr.txt', 'pr\n', 'pr change')
  git('checkout', '-q', 'main')
  commit('main.txt', 'main\n', 'main moved on after the PR forked')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

describe('rehearse-pr.sh', () => {
  test('builds head-merged-with-base: two parents, both changes present', () => {
    const { code, out } = run(['42', '--dry-run'], { REHEARSE_BASE_REF: 'main', REHEARSE_HEAD_REF: 'pr' })
    expect(code).toBe(0)
    expect(git('rev-parse', `${out}^1`)).toBe(git('rev-parse', 'main'))
    expect(git('rev-parse', `${out}^2`)).toBe(git('rev-parse', 'pr'))
    const files = git('ls-tree', '-r', '--name-only', out).split('\n')
    expect(files.sort()).toEqual(['a.txt', 'main.txt', 'pr.txt'])
  })

  test('the diff against the base is exactly the PR change, which is what `changes` judges', () => {
    const { out } = run(['42', '--dry-run'], { REHEARSE_BASE_REF: 'main', REHEARSE_HEAD_REF: 'pr' })
    expect(git('diff', '--name-only', 'main', out)).toBe('pr.txt')
  })

  test('refuses a PR that conflicts with its base', () => {
    git('checkout', '-q', 'pr')
    commit('x.txt', 'from pr\n', 'pr touches x')
    git('checkout', '-q', 'main')
    commit('x.txt', 'from main\n', 'main touches x')
    const { code, err } = run(['42', '--dry-run'], { REHEARSE_BASE_REF: 'main', REHEARSE_HEAD_REF: 'pr' })
    expect(code).toBe(1)
    expect(err).toContain('does not merge cleanly')
  })

  test('the test seam is refused without --dry-run, so a real run cannot rehearse an unfetched tree', () => {
    const { code, err } = run(['42'], { REHEARSE_BASE_REF: 'main', REHEARSE_HEAD_REF: 'pr' })
    expect(code).toBe(2)
    expect(err).toContain('require --dry-run')
  })

  // `gh` is stubbed on PATH and logs every call. A refusal must happen before
  // anything is fetched, pushed or dispatched.
  test.each([
    ['a closed PR', 'MERGED main false', 'only an open PR'],
    ['a fork PR', 'OPEN main true', 'comes from a fork'],
  ])('refuses %s before fetching, pushing or dispatching', async (_n, ghAnswer, message) => {
    const bin = tmpDir('rehearse-bin-')
    const calls = join(bin, 'calls')
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "gh $*" >> "${calls}"\necho "${ghAnswer}"\n`)
    chmodSync(join(bin, 'gh'), 0o755)
    try {
      const { code, err } = run(['42'], { PATH: `${bin}:${process.env.PATH}` })
      expect(code).toBe(1)
      expect(err).toContain(message)
      expect(await Bun.file(calls).text()).not.toContain('workflow run')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  test.each([[[]], [['abc']], [['42', '--go']], [['42', '--dry-run', 'x']]])('bad arguments %p print usage', (args) => {
    const { code, err } = run(args as string[])
    expect(code).toBe(2)
    expect(err).toContain('usage:')
  })
})
