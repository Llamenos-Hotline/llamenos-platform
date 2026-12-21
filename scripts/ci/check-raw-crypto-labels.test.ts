// @suite: repo
/**
 * Rails for scripts/ci/check-raw-crypto-labels.ts (#3920).
 *
 * The scan used to be a `grep ... 2>/dev/null || true` in ci.yml: a renamed or
 * missing source directory produced an empty result and a green step. These
 * cases hold that "read nothing" is never "found nothing".
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnGit } from '../lib/git-ancestry'
import { findViolations, isTestPath, REQUIRED_ROOTS, run, scan } from './check-raw-crypto-labels'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const REPO = join(import.meta.dir, '..', '..')

function git(cwd: string, ...args: string[]): void {
  const res = spawnGit(cwd)(args)
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`)
}

/** A git repo with one clean tracked source file under every required root, plus `extra`. */
function fixture(extra: Record<string, string> = {}): string {
  const root = tmpDir('raw-labels-')
  const files: Record<string, string> = Object.fromEntries(
    REQUIRED_ROOTS.map((dir) => [`${dir}clean.ts`, 'export const x = 1\n']),
  )
  Object.assign(files, extra)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  return root
}

function output(root: string): { code: number; text: string } {
  const lines: string[] = []
  const code = run(root, (line) => lines.push(line))
  return { code, text: lines.join('\n') }
}

describe('the real tree', () => {
  test('has no violation, and every tracked source file is either scanned or test code', () => {
    const result = scan(REPO)
    expect(result.violations).toEqual([])
    expect(result.missingRoots).toEqual([])

    const tracked = spawnGit(REPO)(['ls-files', '-z'])
      .stdout.split('\0')
      .filter((p) => /\.(ts|tsx|mts|cts|rs|swift|kt|kts)$/.test(p))
    expect(tracked.length).toBeGreaterThan(1000)
    expect([...result.scanned, ...result.excluded].sort()).toEqual(tracked.sort())
  })

  test('reads the .tsx client, the shared types and both sidecars', () => {
    const { scanned } = scan(REPO)
    for (const prefix of ['packages/shared/', 'sip-bridge/src/', 'signal-notifier/src/']) {
      expect(scanned.some((p) => p.startsWith(prefix))).toBe(true)
    }
    expect(scanned.some((p) => p.startsWith('src/client/') && p.endsWith('.tsx'))).toBe(true)
  })
})

describe('a planted raw label fails', () => {
  test.each([
    'src/client/components/Planted.tsx',
    'apps/android/app/src/main/java/Planted.kt',
    'some-new-package/src/planted.rs',
  ])('%s', (path) => {
    const r = output(fixture({ [path]: 'const label = "llamenos:planted:v1"\n' }))
    expect(r.code).toBe(1)
    expect(r.text).toContain(`${path}:1:`)
  })

  test('a clean fixture passes and says how much it read', () => {
    const r = output(fixture())
    expect(r.code).toBe(0)
    expect(r.text).toContain(`Scanned ${REQUIRED_ROOTS.length} of ${REQUIRED_ROOTS.length} tracked source files`)
  })
})

describe('reading nothing is a failure, not a pass', () => {
  test.each([...REQUIRED_ROOTS])('renaming %s exits 2 and names it', (dir) => {
    const root = fixture()
    const moved = `renamed-${REQUIRED_ROOTS.indexOf(dir)}`
    renameSync(join(root, dir), join(root, moved))
    git(root, 'add', '-A')
    const r = output(root)
    expect(r.code).toBe(2)
    expect(r.text).toContain(dir)
  })

  test('a tracked file that cannot be read exits 2', () => {
    const root = fixture()
    unlinkSync(join(root, REQUIRED_ROOTS[0], 'clean.ts'))
    const r = output(root)
    expect(r.code).toBe(2)
    expect(r.text).toContain('clean.ts')
  })

  test('outside a git repository exits 2', () => {
    expect(output(tmpDir('raw-labels-nogit-')).code).toBe(2)
  })
})

describe('line and path filters', () => {
  test.each([
    'const e = "llamenos:event"',
    'const u = "llamenos://hub-invite"',
    'pub const LABEL_X: &str = "llamenos:x:v1";',
    '// the label "llamenos:x:v1" is defined in the registry',
    ' * the label "llamenos:x:v1"',
    'private let LABEL_X = "llamenos:x:v1"',
  ])('allows %s', (line) => {
    expect(findViolations('apps/worker/a.ts', line)).toEqual([])
  })

  test('reports path, line number and text', () => {
    expect(findViolations('apps/worker/a.ts', 'ok\nseal(x, "llamenos:x:v1")')).toEqual([
      'apps/worker/a.ts:2:seal(x, "llamenos:x:v1")',
    ])
  })

  test.each([
    'tests/mocks/crypto.ts',
    'apps/ios/Tests/Unit/A.swift',
    'apps/android/app/src/test/java/A.kt',
    'apps/android/app/src/androidTest/java/A.kt',
    'packages/shared/__tests__/a.ts',
    'apps/worker/a.test.ts',
    'apps/worker/a.spec.ts',
  ])('%s is test code', (path) => {
    expect(isTestPath(path)).toBe(true)
  })

  test.each(['packages/test-specs/tools/a.ts', 'apps/worker/routes/test-helpers.ts'])('%s is not', (path) => {
    expect(isTestPath(path)).toBe(false)
  })
})
