// check-github-owners.ts (#3582): a github.com/<owner>/ link under deploy/, docs/ or
// site/ must name an owner on the allowlist. The cases that matter are the ones that must
// FAIL: a guard that cannot fail is not a guard.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const REPO = resolve(import.meta.dir, '../..')
const CHECK = join(REPO, '.github/scripts/check-github-owners.ts')

// Assembled so that no refused link is itself a literal anywhere in the repo.
const HOST = ['github', 'com'].join('.')
const BAD = 'not-an-allowed-owner'
const GOOD = `https://${HOST}/Llamenos-Hotline/llamenos-platform`

const trees: string[] = []
afterEach(() => {
  for (const dir of trees.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A git repository holding one clean file in each guarded directory, plus `files`. */
function tree(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'github-owners-'))
  trees.push(dir)
  const all = { 'deploy/a.md': GOOD, 'docs/a.md': GOOD, 'site/a.md': GOOD, ...files }
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  for (const args of [['init', '-q'], ['add', '-A']]) Bun.spawnSync(['git', ...args], { cwd: dir })
  return dir
}

function run(root: string) {
  const p = Bun.spawnSync(['bun', CHECK, '--root', root], { cwd: REPO })
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
}

describe('check-github-owners', () => {
  test('the real tree passes, having read links in all three directories', () => {
    const r = run(REPO)
    expect(r.out).toContain('every owner is on the allowlist')
    expect(r.code).toBe(0)
    const links = Number(/checked (\d+) link/.exec(r.out)?.[1])
    expect(links).toBeGreaterThan(100)
  })

  for (const dir of ['deploy', 'docs', 'site']) {
    test(`refuses an owner not on the allowlist under ${dir}/, naming the file and line`, () => {
      const r = run(tree({ [`${dir}/x/bad.md`]: `intro\n[releases](https://${HOST}/${BAD}/repo/releases)\n` }))
      expect(r.code).toBe(1)
      expect(r.out).toContain(`${dir}/x/bad.md:2: owner not on the allowlist: ${BAD}`)
    })
  }

  for (const [form, link] of Object.entries({
    clone: `git clone https://${HOST}/${BAD}/repo.git /opt/app`,
    'no scheme': `see ${HOST}/${BAD}/repo`,
    www: `https://www.${HOST}/${BAD}/repo`,
    scp: `git@${HOST}:${BAD}/repo.git`,
    ssh: `ssh://git@${HOST}:22/${BAD}/repo.git`,
    token: `https://x-access-token:\${TOKEN}@${HOST}/${BAD}/repo.git`,
    'upper-case host': `https://${HOST.toUpperCase()}/${BAD}/repo`,
    'owner only': `https://${HOST}/${BAD}`,
    redirect: `redir https://${HOST}/${BAD}/repo/releases/latest permanent`,
    'second on a line': `${GOOD} and https://${HOST}/${BAD}/repo`,
  })) {
    test(`sees the ${form} form`, () => {
      const r = run(tree({ 'deploy/bad.conf': link }))
      expect(r.out).toContain(`deploy/bad.conf:1: owner not on the allowlist: ${BAD}`)
      expect(r.code).toBe(1)
    })
  }

  test('owners compare without regard to case, as GitHub does', () => {
    expect(run(tree({ 'docs/b.md': `https://${HOST}/llamenos-hotline/x` })).code).toBe(0)
  })

  test('other hosts and placeholders are not owners', () => {
    const body = [
      `https://docs.${HOST}/en/actions`,
      `https://not${HOST}/${BAD}/x`,
      `https://${HOST}/<owner>/<repo>`,
      `https://${HOST}/\${REPO}/releases`,
      `"url": "https://${HOST}/..."`,
    ].join('\n')
    const r = run(tree({ 'docs/b.md': body }))
    expect(r.out).toContain('every owner is on the allowlist')
    expect(r.code).toBe(0)
  })

  test('files outside the guarded directories are not read', () => {
    expect(run(tree({ 'apps/bad.md': `https://${HOST}/${BAD}/x` })).code).toBe(0)
  })

  test('a guarded directory with no tracked file is an error, never a pass', () => {
    const dir = tree()
    Bun.spawnSync(['git', 'rm', '-q', '--cached', 'site/a.md'], { cwd: dir })
    const r = run(dir)
    expect(r.code).toBe(2)
    expect(r.out).toContain('no tracked files under site/')
  })

  test('outside a git repository is an error, never a pass', () => {
    const dir = mkdtempSync(join(tmpdir(), 'github-owners-bare-'))
    trees.push(dir)
    expect(run(dir).code).toBe(2)
  })

  // Break it on the real file: put a wrong owner back into the clone command.
  test('a wrong owner in a copy of the real QUICKSTART clone command fails', () => {
    const src = readFileSync(join(REPO, 'docs/QUICKSTART.md'), 'utf8')
    const mutated = src.replace('Llamenos-Hotline/llamenos-platform.git', `${BAD}/llamenos-platform.git`)
    expect(mutated).not.toBe(src)
    const r = run(tree({ 'docs/QUICKSTART.md': mutated }))
    expect(r.code).toBe(1)
    expect(r.out).toMatch(new RegExp(`docs/QUICKSTART\\.md:\\d+: owner not on the allowlist: ${BAD}`))
  })
})
