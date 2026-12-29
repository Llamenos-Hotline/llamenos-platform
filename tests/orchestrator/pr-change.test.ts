import { describe, expect, it, vi } from 'vitest'
import { readPrChange, REVISION_WAIT_MS, waitForNewHead } from '../../orchestrator/src/pr-change.js'
import { REPO } from '../../orchestrator/src/gh.js'

const HEAD = 'a'.repeat(40)
const header = (f: string): string => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n-x\n+diff --git is content here\n`

/** Answers in the shapes GitHub's compare endpoint and `gh pr view` returned for PR 4187. */
function fakeGh(over: { head?: string; base?: string; files?: { filename: string; previous_filename?: string | null }[]; diff?: string } = {}) {
  const files = over.files ?? [{ filename: 'src/a.ts', previous_filename: null }, { filename: 'src/b.ts', previous_filename: null }]
  return vi.fn(async (args: string[]) => {
    if (args[0] === 'pr') return JSON.stringify({ headRefOid: over.head ?? HEAD, baseRefName: over.base ?? 'main' })
    if (args.includes('--jq')) return JSON.stringify(files)
    return over.diff ?? files.map((f) => header(f.filename)).join('')
  })
}

describe('readPrChange', () => {
  it('reads the diff and the file list for one commit, and names it', async () => {
    const run = fakeGh()
    const change = await readPrChange('42', run)
    expect(change).toMatchObject({ commit: HEAD, base: 'main', files: ['src/a.ts', 'src/b.ts'], complete: true })
    // The head is read once; both content reads are pinned to it, never to "the PR".
    const [view, ...reads] = run.mock.calls.map(([args]) => args)
    expect(view?.slice(0, 3)).toEqual(['pr', 'view', '42'])
    expect(reads).toHaveLength(2)
    for (const args of reads) expect(args).toContain(`repos/${REPO}/compare/main...${HEAD}`)
  })

  it('counts a renamed file under both names, so a move out of a class keeps it', async () => {
    const change = await readPrChange('42', fakeGh({ files: [{ filename: 'src/x.ts', previous_filename: 'apps/worker/lib/auth.ts' }] }))
    expect(change.files).toEqual(['src/x.ts', 'apps/worker/lib/auth.ts'])
  })

  it('keeps a slash in a stacked PR\'s base inside its path segment', async () => {
    const run = fakeGh({ base: 'fleet/infra/1' })
    await readPrChange('42', run)
    expect(run.mock.calls[1]?.[0]).toContain(`repos/${REPO}/compare/fleet%2Finfra%2F1...${HEAD}`)
  })

  it('is not complete when the diff lacks a listed file, or the list is at GitHub\'s cap', async () => {
    expect((await readPrChange('42', fakeGh({ diff: header('src/a.ts') }))).complete).toBe(false)
    // Content that would read as a header to a regex `^` stands in for the missing file.
    for (const sep of ['\r', '\u2028', '\u2029']) {
      const diff = `${header('src/a.ts')}+x${sep}diff --git a/src/b.ts b/src/b.ts\n`
      expect((await readPrChange('42', fakeGh({ diff }))).complete, JSON.stringify(sep)).toBe(false)
    }
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts` }))
    expect((await readPrChange('42', fakeGh({ files }))).complete).toBe(false)
  })

  it.each(['', 'main', '../x'])('refuses a head that is not a commit (%j)', async (head) => {
    await expect(readPrChange('42', fakeGh({ head }))).rejects.toThrow(/40-hex commit SHA/)
  })
})

describe('waitForNewHead', () => {
  const io = (heads: (string | undefined)[]) => {
    let clock = 0
    const readHead = vi.fn(async () => heads.length > 1 ? heads.shift() : heads[0])
    return { readHead, now: () => clock, sleep: async (ms: number) => { clock += ms }, elapsed: () => clock }
  }

  it('resolves true as soon as the head is another commit', async () => {
    const t = io([HEAD, HEAD, 'b'.repeat(40)])
    expect(await waitForNewHead('42', HEAD, t)).toBe(true)
    expect(t.readHead).toHaveBeenCalledTimes(3)
  })

  it.each([['the head never moves', HEAD], ['the head cannot be read', undefined]])('gives up after the bounded wait when %s', async (_what, head) => {
    const t = io([head])
    expect(await waitForNewHead('42', HEAD, t)).toBe(false)
    expect(t.elapsed()).toBe(REVISION_WAIT_MS)
  })
})
