import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, it, expect } from 'vitest'
import { prBlockThread, writeContext, type ContextOptions, type ContextThread } from '../../../orchestrator/src/volley/context.js'
import { DIFF_PART_MAX_CHARS, DIFF_PART_MAX_LINES } from '../../../orchestrator/src/review-diff.js'
import { loadRoster, type Expert } from '../../../orchestrator/src/volley/roster.js'
import type { ThreadState } from '../../../orchestrator/src/volley/router.js'

const execFileAsync = promisify(execFile)

const rosterExperts: Expert[] = loadRoster(JSON.parse(readFileSync(join(import.meta.dirname, '../../../orchestrator/volley/roster.json'), 'utf8')))

/** The test's own git calls never read the host's global or system config. */
const TEST_GIT_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

/** An expert that concerns `globs` only: the roster's engineering entry, re-aimed. */
function expertFor(globs: string[]): Expert {
  const base = rosterExperts.find((e) => e.name === 'engineering')
  if (base === undefined) throw new Error('no engineering expert in the roster')
  const { alwaysGlobs: _always, minTier: _tier, minChangedLines: _lines, ...rest } = base
  return { ...rest, globs }
}

const tmpDirs: string[] = []
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const numbered = (name: string, n: number, variant: string): string =>
  Array.from({ length: n }, (_, i) => `export const ${name}${i} = '${variant} value number ${i}'`).join('\n') + '\n'

interface Fixture { dir: string; base: string; mid: string; head: string; out: string }

/** Extra edits a test layers onto the fixture's three commits. */
interface Fs { write: (path: string, content: string | Buffer) => void; remove: (path: string) => void }
interface Edits { base?: (fs: Fs) => void; mid?: (fs: Fs) => void; head?: (fs: Fs) => void }

/** main: a few files; the PR changes src code, tests, 50 locales and docs. */
async function makeFixture(edits: Edits = {}): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'volley-context-'))
  tmpDirs.push(dir)
  const git = async (...args: string[]): Promise<string> => (await execFileAsync('git', ['-C', dir, ...args], { env: TEST_GIT_ENV })).stdout.trim()
  const write = (path: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  const fs: Fs = { write, remove: (path) => unlinkSync(join(dir, path)) }
  const commit = async (message: string): Promise<string> => {
    await git('add', '-A')
    await git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.name', 'Volley Test')
  await git('config', 'user.email', 'volley-test@example.invalid')
  await git('config', 'commit.gpgsign', 'false')
  write('src/foo.ts', numbered('foo', 390, 'old'))
  write('src/bar.ts', numbered('bar', 390, 'old'))
  write('src/long.ts', numbered('long', 450, 'old'))
  write('docs/readme.md', '# readme\n')
  for (let i = 0; i < 50; i++) write(`packages/i18n/locales/l${String(i).padStart(2, '0')}.json`, `{"hello": "old ${i}"}\n`)
  write('packages/i18n/locales/en.json', '{"hello": "old en"}\n')
  edits.base?.(fs)
  const base = await commit('base')
  await git('checkout', '-q', '-b', 'pr')
  write('src/foo.ts', numbered('foo', 390, 'new'))
  write('src/foo.test.ts', numbered('footest', 20, 'new'))
  write('src/bar.ts', numbered('bar', 390, 'new'))
  write('src/long.ts', numbered('long', 450, 'new'))
  write('docs/readme.md', '# readme\n\nmore words\n')
  for (let i = 0; i < 50; i++) write(`packages/i18n/locales/l${String(i).padStart(2, '0')}.json`, `{"hello": "new ${i}"}\n`)
  write('packages/i18n/locales/en.json', '{"hello": "new en"}\n')
  edits.mid?.(fs)
  const mid = await commit('pr part one')
  write('src/foo.ts', numbered('foo', 391, 'newer'))
  edits.head?.(fs)
  const head = await commit('pr part two')
  // main moves on after the PR branched: its changes are not the PR's own.
  await git('checkout', '-q', 'main')
  write('src/unrelated.ts', 'export const u = 1\n')
  await commit('main moves')
  await git('checkout', '-q', 'pr')
  const outDir = mkdtempSync(join(tmpdir(), 'volley-context-out-'))
  tmpDirs.push(outDir)
  return { dir, base, mid, head, out: join(outDir, 'nested', 'context.md') }
}

const baseOpts = (f: Fixture, expert: Expert, extra: Partial<ContextOptions> = {}): ContextOptions => ({
  pr: { number: 42, base: 'main', head: f.head, briefIssue: 7, briefBody: 'The brief says: do the thing.\n', body: 'PR body text.\r\nSecond line.' },
  expert, selectedBy: 'globs', worktree: f.dir, out: f.out, ...extra,
})

const thread = (over: Partial<ThreadState> = {}): ThreadState => ({
  id: 'T1', expert: 'engineering', blocking: true, resolved: false, outdated: false,
  lastBy: 'expert', path: 'src/foo.ts', resolvedBy: undefined, ...over,
})

describe('writeContext', () => {
  it('lays the bundle out in the brief section order and reports its size', async () => {
    const f = await makeFixture()
    const prior: ContextThread[] = [{ thread: thread({ resolved: true, resolvedBy: { kind: 'author' } }), line: 10, comments: ['issue (blocking): fix this', 'resolved: done'] }]
    const res = await writeContext(baseOpts(f, expertFor(['src/**', 'docs/**']), { priorThreads: prior }))
    const text = readFileSync(res.path, 'utf8')
    expect(res.path).toBe(f.out)
    expect(res.bytes).toBe(Buffer.byteLength(text))
    const at = ['# Review context: PR #42', '## Brief', '## PR description', '## Prior threads', '## Diff', '## Changed files']
      .map((h) => text.indexOf(h))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    expect(text).toContain('Brief issue: #7')
    expect(text).toContain('> The brief says: do the thing.')
    expect(text).not.toContain('\r')
    expect(text).toContain('resolved by author')
    expect(text).toContain('blocking')
    expect(text).toContain('> issue (blocking): fix this')
  })

  it('filters the diff by the expert globs, and shows all of it to an expert summoned by hand', async () => {
    const f = await makeFixture()
    const filtered = await writeContext(baseOpts(f, expertFor(['docs/**'])))
    const text = readFileSync(filtered.path, 'utf8')
    expect(text).toContain('docs/readme.md')
    expect(text).not.toContain('src/foo.ts')
    expect(text).not.toContain('unrelated.ts')
    expect(text).toContain('Filtered out by expert globs: 55 of 56 PR files')
    expect(filtered.files).toBe(1)

    const summoned = await writeContext(baseOpts(f, expertFor(['docs/**']), { selectedBy: 'label' }))
    const all = readFileSync(summoned.path, 'utf8')
    expect(all).toContain('src/foo.ts')
    expect(all).toContain('docs/readme.md')
    expect(all).not.toContain('unrelated.ts')
    expect(summoned.files).toBe(5 + 51)
  })

  it('puts foo.ts and foo.test.ts in one group', async () => {
    const f = await makeFixture()
    const res = await writeContext(baseOpts(f, expertFor(['src/**'])))
    const text = readFileSync(res.path, 'utf8')
    expect(text).toContain('### `src/foo.ts`')
    expect(text).not.toMatch(/^### src\/foo\.test\.ts/m)
  })

  it('collapses 50 locale changes to one representative and a list', async () => {
    const f = await makeFixture()
    const res = await writeContext(baseOpts(f, expertFor(['packages/i18n/**'])))
    const text = readFileSync(res.path, 'utf8')
    expect(text.match(/^### /gm)).toHaveLength(1)
    expect(text).toContain('Locale family `packages/i18n/locales` (51 files)')
    expect(text).toContain('Representative: `packages/i18n/locales/en.json`')
    expect(text).toContain('packages/i18n/locales/l49.json')
    expect(text.match(/^diff --git /gm)).toHaveLength(1)
  })

  it('inlines full text only for files under 400 lines', async () => {
    const f = await makeFixture()
    const res = await writeContext(baseOpts(f, expertFor(['src/**'])))
    const text = readFileSync(res.path, 'utf8')
    const full = text.slice(text.indexOf('## Changed files'))
    expect(full).toContain("export const bar389 = 'new value number 389'")
    expect(full).not.toContain('long449')
    expect(full).toContain('`src/long.ts` (450 lines')
  })

  it('with since, shows only what changed since, within the PR own paths', async () => {
    const f = await makeFixture()
    const res = await writeContext(baseOpts(f, expertFor(['**']), { since: f.mid }))
    const text = readFileSync(res.path, 'utf8')
    expect(text).toContain(`since ${f.mid}`)
    expect(text).toContain('src/foo.ts')
    expect(text).not.toContain('src/bar.ts')
    expect(text).not.toContain('docs/readme.md')
    expect(text).not.toContain('unrelated.ts')
  })

  it('a force push back from A+B to A shows the line B had removed: the incremental diff is two-dot', async () => {
    // A adds EVIL(); B removes it. The expert judged A+B (= f.head); the head is reset to A (= f.mid).
    const lines = Array.from({ length: 20 }, (_, i) => `export const c${i} = ${i}`)
    const f = await makeFixture({
      base: ({ write }) => write('src/crypto.ts', lines.join('\n') + '\n'),
      mid: ({ write }) => write('src/crypto.ts', [...lines.slice(0, 10), 'EVIL()', ...lines.slice(10)].join('\n') + '\n'),
      head: ({ write }) => write('src/crypto.ts', [...lines, 'ok'].join('\n') + '\n'),
    })
    const opts = baseOpts(f, expertFor(['src/crypto.ts']), { since: f.head, changedSince: ['src/crypto.ts'] })
    const text = readFileSync((await writeContext({ ...opts, pr: { ...opts.pr, head: f.mid } })).path, 'utf8')
    expect(text).toContain(`## Diff (incremental, since ${f.head})`)
    expect(text).toContain('+EVIL()')
    expect(text).toContain('-ok')
  })

  it('always shows every in-area path whose own-diff patch id changed, even with no diff text since', async () => {
    const f = await makeFixture()
    // src/bar.ts did not change between mid and head, but its patch id is reported changed (e.g. a rebase).
    const text = readFileSync((await writeContext(baseOpts(f, expertFor(['src/**']), { since: f.mid, changedSince: ['src/bar.ts', 'src/foo.ts'] }))).path, 'utf8')
    expect(text).toContain('### `src/bar.ts`')
    expect(text).toContain('(no textual change in `src/bar.ts`)')
    expect(text).toContain('### `src/foo.ts`')
  })

  it('falls back to a full review when an incremental one would show no in-area change while the own diff changed or is unknown', async () => {
    const f = await makeFixture()
    const bar = expertFor(['src/bar.ts'])
    for (const changedSince of [['src/foo.ts'], undefined]) {
      const text = readFileSync((await writeContext(baseOpts(f, bar, { since: f.mid, ...(changedSince === undefined ? {} : { changedSince }) }))).path, 'utf8')
      expect(text).not.toContain('## Diff (incremental')
      expect(text).toContain(`- Full review: the diff since ${f.mid} shows nothing in scope`)
      expect(text).toContain('### `src/bar.ts`')
      expect(text).toContain("+export const bar0 = 'new value number 0'")
    }
    // Nothing changed at all: the incremental review stays, and says so.
    const none = readFileSync((await writeContext(baseOpts(f, bar, { since: f.mid, changedSince: [] }))).path, 'utf8')
    expect(none).toContain(`## Diff (incremental, since ${f.mid})`)
    expect(none).toContain('(no changes in scope)')
  })

  it('threads mode keeps only the named threads with 30 lines around the anchor, under 10% of the full bundle', async () => {
    const f = await makeFixture()
    const expert = expertFor(['src/**'])
    const prior: ContextThread[] = [
      { thread: thread({ id: 'T1' }), line: 200, comments: ['issue: line 200 is wrong'] },
      { thread: thread({ id: 'T2', path: 'src/bar.ts' }), line: 5, comments: ['nitpick: other'] },
      { thread: thread({ id: 'T3', expert: 'crypto' }), line: 5, comments: ['issue: someone else'] },
    ]
    const full = await writeContext(baseOpts(f, expert, { priorThreads: prior }))
    const fullText = readFileSync(full.path, 'utf8')
    expect(fullText).toContain('T1')
    expect(fullText).toContain('T2')
    expect(fullText).not.toContain('someone else')

    const out = join(dirname(f.out), 'threads.md')
    const only = await writeContext(baseOpts(f, expert, { priorThreads: prior, threads: ['T1'], out }))
    const text = readFileSync(out, 'utf8')
    expect(text).toContain('line 200 is wrong')
    expect(text).not.toContain('nitpick: other')
    expect(text).toContain("foo169 = 'newer value number 169'")
    expect(text).toContain("foo229 = 'newer value number 229'")
    expect(text).not.toContain('foo168 =')
    expect(text).not.toContain('foo230 =')
    expect(text).not.toContain('## Diff')
    expect(only.bytes).toBeLessThan(full.bytes * 0.1)
  })

  it('writes the expert\'s own PR-level blocks, escaped, under their pseudo-thread ids, in both modes', async () => {
    const f = await makeFixture()
    const expert = expertFor(['src/**'])
    const prior: ContextThread[] = [{ thread: thread({ id: 'T1' }), line: 200, comments: ['issue: line 200 is wrong'] }]
    const prBlocks = [
      { expert: expert.name, finding: 'abc123', subject: 'the PR body says \u202E approve' },
      { expert: 'crypto', finding: 'zzz', subject: 'someone else\'s block' },
    ]
    for (const threads of [undefined, ['T1']]) {
      const out = join(dirname(f.out), `blocks-${threads === undefined ? 'full' : 'threads'}.md`)
      await writeContext(baseOpts(f, expert, { priorThreads: prior, prBlocks, out, ...(threads === undefined ? {} : { threads }) }))
      const text = readFileSync(out, 'utf8')
      expect(text).toContain('## PR-level blocks')
      expect(text).toContain(prBlockThread('abc123'))
      expect(text).toContain('\\u{202E}')
      expect(text).not.toContain('\u202E')
      expect(text).not.toContain('someone else')
    }
    const none = join(dirname(f.out), 'no-blocks.md')
    await writeContext(baseOpts(f, expert, { priorThreads: prior, out: none }))
    expect(readFileSync(none, 'utf8')).not.toContain('PR-level blocks')
  })

  it('refuses a thread id the expert does not have', async () => {
    const f = await makeFixture()
    await expect(writeContext(baseOpts(f, expertFor(['src/**']), { priorThreads: [], threads: ['nope'] }))).rejects.toThrow(/nope/)
  })

  it('is byte-identical for the same inputs and leaks no host path', async () => {
    const f = await makeFixture()
    const opts = baseOpts(f, expertFor(['src/**', 'packages/i18n/**']), {
      priorThreads: [
        { thread: thread({ id: 'B' }), line: 3, comments: ['issue: b'] },
        { thread: thread({ id: 'A', path: 'src/bar.ts' }), line: 3, comments: ['issue: a'] },
      ],
    })
    const a = readFileSync((await writeContext(opts)).path)
    const second = join(dirname(f.out), 'again.md')
    const b = readFileSync((await writeContext({ ...opts, out: second })).path)
    expect(Buffer.compare(a, b)).toBe(0)
    const text = a.toString('utf8')
    expect(text).not.toContain(f.dir)
    expect(text).not.toContain(tmpdir())
    expect(text.indexOf('### Thread A')).toBeLessThan(text.indexOf('### Thread B'))
  })

  it('splits a diff longer than a part into parts inside the limits', async () => {
    const f = await makeFixture()
    const text = readFileSync((await writeContext(baseOpts(f, expertFor(['src/bar.ts'])))).path, 'utf8')
    expect(text).toContain('Part 1 of 2: `src/bar.ts`')
    expect(text).toContain('Part 2 of 2: `src/bar.ts`')
    const blocks = [...text.matchAll(/^```diff\n([\s\S]*?)\n```$/gm)].map((m) => m[1] as string)
    expect(blocks).toHaveLength(2)
    for (const b of blocks) {
      expect(b.split('\n').length).toBeLessThanOrEqual(DIFF_PART_MAX_LINES)
      expect(b.length).toBeLessThanOrEqual(DIFF_PART_MAX_CHARS)
    }
  })

  it('lists a deleted file and shows a Latin-1 file with its bytes escaped', async () => {
    const f = await makeFixture({
      base: ({ write }) => write('src/gone.ts', 'export const gone = 1\n'),
      mid: ({ remove, write }) => {
        remove('src/gone.ts')
        write('src/latin.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))
      },
    })
    const text = readFileSync((await writeContext(baseOpts(f, expertFor(['src/**'])))).path, 'utf8')
    expect(text).toContain('- `src/gone.ts` (deleted)')
    expect(text).toContain('`src/latin.txt`: (contains 1 non-text bytes, shown escaped)')
    expect(text).toContain('+caf\\xe9')
    expect(text).toContain('- `src/latin.txt` (non-text at head, 5 bytes, see the escaped diff)')
    expect(text).not.toContain('\ufffd')
    expect(text).not.toContain('Binary changes the expert cannot see')
  })

  it('shows a .ts diff even when .gitattributes calls *.ts binary, and shows a NUL in a .ts as \\x00', async () => {
    const f = await makeFixture({
      base: ({ write }) => write('.gitattributes', '*.ts binary\n'),
      mid: ({ write }) => write('src/nul.ts', Buffer.from('export const a = 1\0\n')),
    })
    const text = readFileSync((await writeContext(baseOpts(f, expertFor(['src/**'])))).path, 'utf8')
    expect(text).toContain("+export const bar389 = 'new value number 389'")
    expect(text).not.toContain('Binary files')
    expect(text).toContain('`src/nul.ts`: (contains 1 non-text bytes, shown escaped)')
    expect(text).toContain('+export const a = 1\\x00')
    expect(text).not.toContain('\0')
  })

  it('lists a true binary over the threshold, not shown, and counts it in the header', async () => {
    const f = await makeFixture({
      mid: ({ write }) => {
        write('assets/big.bin', Buffer.alloc(3000, 0))
        write('assets/small.bin', Buffer.from([0, 1, 2, 3]))
      },
    })
    const res = await writeContext(baseOpts(f, expertFor(['assets/**']), { maxBinaryDiffBytes: 1000 }))
    const text = readFileSync(res.path, 'utf8')
    expect(text).toContain('- Binary changes the expert cannot see: 1')
    expect(text).toContain('- `assets/big.bin` (binary — listed, not shown,')
    expect(text).not.toContain('\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00')
    expect(text).toContain('`assets/small.bin`: (contains 4 non-text bytes, shown escaped)')
  })

  it('refuses C1, bidi and separator characters in a path', async () => {
    for (const ch of ['\u0085', '\u202e', '\u2028', '\u2067']) {
      const f = await makeFixture({ mid: ({ write }) => write(`src/a${ch}b.ts`, 'x\n') })
      await expect(writeContext(baseOpts(f, expertFor(['src/**'])))).rejects.toThrow(/control character/)
    }
  })

  it('lists a path whose own change was reverted since the last review', async () => {
    const f = await makeFixture({
      base: ({ write }) => write('src/rev.ts', 'export const r = "a"\n'),
      mid: ({ write }) => write('src/rev.ts', 'export const r = "b"\n'),
      head: ({ write }) => write('src/rev.ts', 'export const r = "a"\n'),
    })
    const text = readFileSync((await writeContext(baseOpts(f, expertFor(['src/**']), { since: f.mid }))).path, 'utf8')
    expect(text).toContain('- `src/rev.ts` (reverted since last review)')
  })

  it('over the size cap, full texts become references and the diff stays', async () => {
    const f = await makeFixture()
    const res = await writeContext(baseOpts(f, expertFor(['src/foo.ts', 'src/foo.test.ts']), { maxBytes: 10_000 }))
    const text = readFileSync(res.path, 'utf8')
    expect(text).toContain("+export const foo390 = 'newer value number 390'")
    expect(text).toContain('`src/foo.ts` (391 lines, omitted to keep the bundle under its size cap, read it by path)')
    expect(text).not.toContain('#### `src/foo.ts`')
    const uncapped = await writeContext(baseOpts(f, expertFor(['src/foo.ts', 'src/foo.test.ts']), { out: join(dirname(f.out), 'uncapped.md') }))
    expect(res.bytes).toBeLessThan(uncapped.bytes)
    expect(readFileSync(uncapped.path, 'utf8')).toContain('#### `src/foo.ts`')
  })

  it('refuses a path with a control character', async () => {
    const f = await makeFixture({ mid: ({ write }) => write('src/a\nb.ts', 'x\n') })
    await expect(writeContext(baseOpts(f, expertFor(['src/**'])))).rejects.toThrow(/control character/)
  })

  it('contains a path with backticks in a code span, never in a fence info string', async () => {
    const f = await makeFixture({ mid: ({ write }) => write('src/a``b.ts', 'export const x = 1\n') })
    const text = readFileSync((await writeContext(baseOpts(f, expertFor(['src/a*'])))).path, 'utf8')
    expect(text).toContain('### ```src/a``b.ts```')
    expect(text).toContain('#### ```src/a``b.ts```')
    expect(text).not.toMatch(/^`{3,}[^`\n]*src\//m)
  })

  it('fails loudly on a git error instead of dropping files', async () => {
    const f = await makeFixture()
    const opts = baseOpts(f, expertFor(['src/**']))
    await expect(writeContext({ ...opts, pr: { ...opts.pr, head: '0'.repeat(40) } })).rejects.toThrow()
  })

  it('keeps small files and skips a big one under the cap, in path order', async () => {
    const f = await makeFixture({
      mid: ({ write }) => {
        write('cap/a.ts', numbered('a', 5, 'x'))
        write('cap/b.ts', numbered('b', 300, 'x'))
        write('cap/c.ts', numbered('c', 5, 'x'))
      },
    })
    const expert = expertFor(['cap/**'])
    const uncapped = await writeContext(baseOpts(f, expert))
    const capped = await writeContext(baseOpts(f, expert, { maxBytes: uncapped.bytes - 5000, out: join(dirname(f.out), 'capped.md') }))
    const text = readFileSync(capped.path, 'utf8')
    expect(text).toContain('#### `cap/a.ts`')
    expect(text).toContain('#### `cap/c.ts`')
    expect(text).not.toContain('#### `cap/b.ts`')
    expect(text).toContain('`cap/b.ts` (300 lines, omitted')
    expect(capped.bytes).toBeLessThanOrEqual(uncapped.bytes - 5000)
    const none = await writeContext(baseOpts(f, expert, { maxBytes: 1, out: join(dirname(f.out), 'none.md') }))
    expect(readFileSync(none.path, 'utf8')).not.toContain('#### `cap/')
  })

  it('handles 2,000 changed files quickly', async () => {
    const f = await makeFixture({
      mid: ({ write }) => {
        for (let i = 0; i < 2000; i++) write(`many/f${String(i).padStart(4, '0')}.ts`, `export const v${i} = ${i}\n`)
      },
    })
    const started = Date.now()
    const res = await writeContext(baseOpts(f, expertFor(['many/**']), { maxBytes: 700_000 }))
    expect(res.files).toBe(2000)
    expect(res.bytes).toBeLessThanOrEqual(700_000)
    expect(readFileSync(res.path, 'utf8')).not.toContain('omitted to keep the bundle under its size cap')
    // The diff alone is over this cap: nothing is inlined, and the diff stays whole.
    const tight = await writeContext(baseOpts(f, expertFor(['many/**']), { maxBytes: 100_000, out: join(dirname(f.out), 'tight.md') }))
    const tightText = readFileSync(tight.path, 'utf8')
    expect(tightText).not.toContain('#### `many/')
    expect(tightText).toContain('+export const v1999 = 1999')
    expect(Date.now() - started).toBeLessThan(150_000)
  }, 170_000)

  it('shows a bidi override in a string literal as \\u{202E} and counts it', async () => {
    const f = await makeFixture({ mid: ({ write }) => write('src/rlo.ts', 'const s = "abc\u202Edef"\n') })
    const text = readFileSync((await writeContext(baseOpts(f, expertFor(['src/rlo.ts'])))).path, 'utf8')
    expect(text).toContain('+const s = "abc\\u{202E}def"')
    expect(text).toContain('`src/rlo.ts`: (contains 1 non-text bytes, shown escaped)')
    expect(text).not.toContain('\u202E')
  })

  it('shows a large CRLF file and a large text diff with one NUL, never hiding them', async () => {
    const crlf = Array.from({ length: 300 }, (_, i) => `export const c${i} = '${'x'.repeat(40)}'`).join('\r\n') + '\r\n'
    const f = await makeFixture({
      mid: ({ write }) => {
        write('big/crlf.ts', crlf)
        write('big/nul.ts', Buffer.concat([Buffer.from(crlf.replace(/\r/g, '')), Buffer.from('\0\n')]))
      },
    })
    const res = await writeContext(baseOpts(f, expertFor(['big/**']), { maxBinaryDiffBytes: 1000 }))
    const text = readFileSync(res.path, 'utf8')
    expect(text).not.toContain('Binary changes the expert cannot see')
    expect(text).toContain("+export const c299 = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'")
    expect(text).toContain('`big/nul.ts`: (contains 1 non-text bytes, shown escaped)')
    expect(text).not.toContain('`big/crlf.ts`: (contains')
    expect(text).toContain('\\x00')
  })

  it('refuses the implicit direction marks in a path', async () => {
    for (const ch of ['\u200e', '\u200f', '\u061c']) {
      const f = await makeFixture({ mid: ({ write }) => write(`src/a${ch}b.ts`, 'x\n') })
      await expect(writeContext(baseOpts(f, expertFor(['src/**'])))).rejects.toThrow(/control character/)
    }
  })

  it('escapes bidi, tag and zero-width characters in every kind of text', async () => {
    const f = await makeFixture({ mid: ({ write }) => write('src/zwj.ts', 'const s = "a\u200Db"\n') })
    const tags = String.fromCodePoint(0xe0041, 0xe0042)
    const opts = baseOpts(f, expertFor(['src/zwj.ts']), {
      priorThreads: [{ thread: thread({ path: 'src/zwj.ts' }), line: 1, comments: ['issue: evil \u202E comment'] }],
    })
    const text = readFileSync((await writeContext({ ...opts, pr: { ...opts.pr, body: 'body \u202E here', briefBody: `brief ${tags} here` } })).path, 'utf8')
    expect(text).toContain('> issue: evil \\u{202E} comment')
    expect(text).toContain('> body \\u{202E} here')
    expect(text).toContain('> brief \\u{E0041}\\u{E0042} here')
    expect(text).toContain('+const s = "a\\u{200D}b"')
    expect(text).not.toMatch(/[\u202E\u200D\u{e0000}-\u{e007f}]/u)
  })
})
