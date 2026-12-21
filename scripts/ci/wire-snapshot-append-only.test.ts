// @suite: repo
/**
 * Rails for scripts/ci/wire-snapshot-append-only.ts (#3641): a pinned-index
 * snapshot is judged against its MERGE BASE, so a renumber cannot be silenced by
 * regenerating the snapshot in the same change.
 *
 * Every failing case asserts on the MESSAGE — which index, what it was, what it
 * became, and what to do instead — never only on the exit code, so a refactor
 * cannot quietly turn a named failure into a bare "snapshot differs".
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnGit } from '../lib/git-ancestry'
import {
  CannotJudge,
  compareSnapshot,
  parseSnapshot,
  report,
  run,
  WIRE_SNAPSHOTS,
  type WireSnapshot,
} from './wire-snapshot-append-only'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const REPO = join(import.meta.dir, '..', '..')
const FIXTURES = join(import.meta.dir, 'fixtures', 'wire-snapshot')
const REGISTRY = WIRE_SNAPSHOTS[0]

const SPEC: WireSnapshot = {
  path: 'fixture.wire.snapshot',
  source: 'FIXTURE_REGISTRY',
  tombstone: '<TOMBSTONE>',
  retireHow: 'replace its FIXTURE_REGISTRY entry with "" in place',
}

function pair(name: string): { base: string; head: string } {
  return {
    base: readFileSync(join(FIXTURES, name, 'base.snapshot'), 'utf8'),
    head: readFileSync(join(FIXTURES, name, 'head.snapshot'), 'utf8'),
  }
}

function judge(name: string) {
  const { base, head } = pair(name)
  return compareSnapshot(SPEC, base, head)
}

describe('the snapshot list', () => {
  test('guards the label registry, and the registry is its first entry', () => {
    expect(REGISTRY.path).toBe('packages/crypto/label-registry.wire.snapshot')
    expect(REGISTRY.tombstone).toBe('<TOMBSTONE>')
  })

  test('every listed snapshot exists on disk and parses cleanly', () => {
    for (const spec of WIRE_SNAPSHOTS) {
      const parsed = parseSnapshot(readFileSync(join(REPO, spec.path), 'utf8'))
      expect(parsed.errors).toEqual([])
      expect(parsed.entries.length).toBeGreaterThan(0)
      // Contiguous from 0: the format the append rule assumes.
      expect(parsed.entries.map((e) => e.index)).toEqual(parsed.entries.map((_, i) => i))
    }
  })
})

describe('fixture pairs', () => {
  test('append: passes, and reports what was appended', () => {
    const cmp = judge('append')
    expect(cmp.violations).toEqual([])
    expect(cmp.appended.map((e) => [e.index, e.value])).toEqual([
      [6, 'llamenos:user-name-seal:v1'],
      [7, 'llamenos:invite-contact-seal:v1'],
    ])
  })

  test('untouched: passes with nothing to report', () => {
    const cmp = judge('untouched')
    expect(cmp).toEqual({ violations: [], appended: [], retired: [] })
  })

  test('renumber (snapshot regenerated to match): fails and names both indices', () => {
    const cmp = judge('renumber')
    expect(cmp.violations.map((v) => [v.kind, v.index])).toEqual([
      ['changed', 4],
      ['changed', 5],
    ])
    expect(cmp.violations[0].message).toBe(
      'index 4 CHANGED: it was "llamenos:user-phone-seal:v1" and is now "llamenos:device-push-token-seal:v1" ' +
        '("llamenos:user-phone-seal:v1" now sits at index 5 — a RENUMBER; ' +
        '"llamenos:device-push-token-seal:v1" was index 5 at the base).',
    )
    expect(cmp.violations[1].message).toContain('index 5 CHANGED: it was "llamenos:device-push-token-seal:v1"')
    expect(cmp.violations[1].message).toContain('now sits at index 4 — a RENUMBER')
  })

  test('changed label string at an existing index: fails, names the index and both strings', () => {
    const cmp = judge('changed-string')
    expect(cmp.violations).toHaveLength(1)
    expect(cmp.violations[0].kind).toBe('changed')
    expect(cmp.violations[0].index).toBe(3)
    expect(cmp.violations[0].message).toContain('index 3 CHANGED: it was "llamenos:hub-key-wrap" and is now "llamenos:hub-key-wrap:v2"')
    // The old string vanished entirely, so the message must steer to a tombstone.
    expect(cmp.violations[0].message).toContain('is no longer in the snapshot at all — that is a REMOVAL; use a TOMBSTONE instead')
  })

  test('removal: fails, names the index, and says to tombstone instead', () => {
    const cmp = judge('removal')
    expect(cmp.violations).toHaveLength(1)
    const [v] = cmp.violations
    expect(v.kind).toBe('removed')
    expect(v.index).toBe(5)
    expect(v.message).toContain('index 5 REMOVED: it was "llamenos:device-push-token-seal:v1" and is gone at the head')
    expect(v.message).toContain('Use a TOMBSTONE instead')
    expect(v.message).toContain('replace its FIXTURE_REGISTRY entry with "" in place')
  })

  test('gap after the final index: fails and names the missing index', () => {
    const cmp = judge('gap')
    expect(cmp.violations).toHaveLength(1)
    const [v] = cmp.violations
    expect(v.kind).toBe('gap')
    expect(v.index).toBe(6)
    expect(v.message).toContain('the base ends at index 5, so the next entry must be index 6, but the head jumps to index 7')
    expect(cmp.appended).toEqual([])
  })
})

describe('the cases a regenerate-and-renumber could hide behind', () => {
  const base = pair('untouched').base

  test('retiring an index in place to the tombstone passes, and is reported', () => {
    const head = base.replace('5\tllamenos:device-push-token-seal:v1', '5\t<TOMBSTONE>')
    const cmp = compareSnapshot(SPEC, base, head)
    expect(cmp.violations).toEqual([])
    expect(cmp.retired).toEqual([{ index: 5, was: 'llamenos:device-push-token-seal:v1' }])
    expect(report(SPEC, cmp, 'abc', base)).toContain('retired index 5 in place (was "llamenos:device-push-token-seal:v1")')
  })

  test('reusing a tombstoned index fails', () => {
    const head = base.replace('2\t<TOMBSTONE>', '2\tllamenos:brand-new')
    const cmp = compareSnapshot(SPEC, base, head)
    expect(cmp.violations.map((v) => [v.kind, v.index])).toEqual([['tombstone-reused', 2]])
    expect(cmp.violations[0].message).toContain('index 2 is a TOMBSTONE at the base and is now "llamenos:brand-new": a retired index was REUSED')
  })

  test('tombstoning an index and appending the same value is a renumber, and fails', () => {
    const head = base.replace('4\tllamenos:user-phone-seal:v1', '4\t<TOMBSTONE>') + '6\tllamenos:user-phone-seal:v1\n'
    const cmp = compareSnapshot(SPEC, base, head)
    expect(cmp.violations.map((v) => [v.kind, v.index])).toEqual([['repinned', 6]])
    expect(cmp.violations[0].message).toContain('index 6 appends "llamenos:user-phone-seal:v1", which the base already pins at index 4')
  })

  test('inserting in the middle (everything after shifts) fails at the first shifted index', () => {
    const lines = base.split('\n')
    const at = lines.findIndex((l) => l.startsWith('3\t'))
    const shifted = [
      ...lines.slice(0, at),
      '3\tllamenos:inserted',
      ...lines.slice(at).map((l) => l.replace(/^(\d+)\t/, (_, n) => `${Number(n) + 1}\t`)),
    ].join('\n')
    const cmp = compareSnapshot(SPEC, base, shifted)
    expect(cmp.violations[0].kind).toBe('changed')
    expect(cmp.violations[0].index).toBe(3)
    expect(cmp.violations[0].message).toContain('"llamenos:hub-key-wrap" now sits at index 4 — a RENUMBER')
    // The value pushed off the end re-pins a base value at a new index.
    expect(cmp.violations.at(-1)?.kind).toBe('repinned')
  })

  test('a duplicated index at the head is malformed and fails', () => {
    const cmp = compareSnapshot(SPEC, base, base + '5\tllamenos:other\n')
    expect(cmp.violations.some((v) => v.kind === 'malformed' && v.message.includes('index 5 appears twice'))).toBe(true)
  })

  test('deleting the whole file fails and says to tombstone instead', () => {
    const cmp = compareSnapshot(SPEC, base, null)
    expect(cmp.violations.map((v) => v.kind)).toEqual(['file-removed'])
    expect(cmp.violations[0].message).toContain('fixture.wire.snapshot was DELETED. The base pins 6 index(es) (0..5)')
  })

  test('a file new at the head is all additions, but must still start at 0 with no gaps', () => {
    expect(compareSnapshot(SPEC, null, '0\ta\n1\tb\n').violations).toEqual([])
    const gapped = compareSnapshot(SPEC, null, '0\ta\n2\tb\n')
    expect(gapped.violations.map((v) => [v.kind, v.index])).toEqual([['gap', 1]])
  })

  test('a file that exists at neither revision cannot be judged (exit 2, never a pass)', () => {
    expect(() => compareSnapshot(SPEC, null, null)).toThrow(CannotJudge)
  })

  test('a malformed BASE cannot be judged', () => {
    expect(() => compareSnapshot(SPEC, 'not a line\n', base)).toThrow(CannotJudge)
  })

  test('the failing report explains why and what to do, and that regenerating will not help', () => {
    const { base: b, head } = pair('renumber')
    const text = report(SPEC, compareSnapshot(SPEC, b, head), 'deadbeef', b)
    expect(text).toContain('is a pinned identity in FIXTURE_REGISTRY, not a wire field')
    expect(text).toContain('APPEND new entries at the END (the next free index is 6)')
    expect(text).toContain('Never reuse a tombstoned index.')
    expect(text).toContain('Regenerating fixture.wire.snapshot will NOT silence this check')
  })
})

// End to end, through git, against the REAL registry snapshot: the base is
// main's file; the head renumbers two indices main already pins and
// "regenerates" the snapshot to match — exactly what
// label_registry_indices_are_append_only lets through, because it compares the
// registry with that very file.
describe('through git, on the real label-registry snapshot', () => {
  const dir = tmpDir('wire-snapshot-')
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const git = spawnGit(dir)
  const must = (args: string[]) => {
    const r = git(args)
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const real = readFileSync(join(REPO, REGISTRY.path), 'utf8')
  const write = (text: string) => {
    const p = join(dir, REGISTRY.path)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, text)
  }
  const commit = (msg: string) => {
    must(['add', '-A'])
    must(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--no-verify', '-m', msg])
    return must(['rev-parse', 'HEAD'])
  }

  must(['init', '-q', '-b', 'main'])
  write(real)
  const base = commit('base')

  // Swap two pinned indices and rewrite the snapshot consistently.
  const entries = parseSnapshot(real).entries
  const a = entries.at(-2)
  const b = entries.at(-1)
  if (!a || !b) throw new Error(`${REGISTRY.path} has fewer than two entries to renumber`)
  const renumbered = real
    .replace(`${a.index}\t${a.value}\n`, `${a.index}\t${b.value}\n`)
    .replace(new RegExp(`\\n${b.index}\\t${b.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`), `\n${b.index}\t${a.value}\n`)
  write(renumbered)
  const head = commit('renumber + regenerate')

  test('the regenerated snapshot is self-consistent (what the in-tree test compares against)', () => {
    expect(parseSnapshot(renumbered).errors).toEqual([])
    expect(renumbered).not.toBe(real)
  })

  test('exit 1, naming each renumbered index', () => {
    const r = run(git, base, head)
    expect(r.exitCode).toBe(1)
    expect(r.output).toContain(`index ${a.index} CHANGED: it was "${a.value}" and is now "${b.value}"`)
    expect(r.output).toContain(`index ${b.index} CHANGED: it was "${b.value}" and is now "${a.value}"`)
    expect(r.output).toContain('a RENUMBER')
    expect(r.output).toContain('Regenerating packages/crypto/label-registry.wire.snapshot will NOT silence this check')
  })

  test('the CLI itself exits 1 with the same named failure', () => {
    const p = Bun.spawnSync(['bun', join(REPO, 'scripts/ci/wire-snapshot-append-only.ts'), '--base', base, '--head', head], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: '' },
    })
    const out = p.stdout.toString()
    expect(p.exitCode).toBe(1)
    expect(out).toContain(`index ${a.index} CHANGED`)
    expect(out).toContain(`::error file=packages/crypto/label-registry.wire.snapshot,title=packages/crypto/label-registry.wire.snapshot: index ${a.index} changed::`)
  })

  test('an honest append on top of the base passes', () => {
    must(['checkout', '-q', '-b', 'append', base])
    write(`${real}${entries.length}\tllamenos:appended-label:v1\n`)
    const appended = commit('append')
    const r = run(git, base, appended)
    expect(r.exitCode).toBe(0)
    expect(r.output).toContain(`appended index ${entries.length}: "llamenos:appended-label:v1"`)
  })

  test('an unknown base revision is DID NOT RUN (exit 2), never a pass', () => {
    const r = run(git, '0123456789abcdef0123456789abcdef01234567', head)
    expect(r.exitCode).toBe(2)
    expect(r.output).toContain('DID NOT RUN')
  })
})
