// @suite: repo
/**
 * Rails for scripts/ci/check-raw-crypto-labels.ts (#3920, #3965).
 *
 * The scan used to be a `grep ... 2>/dev/null || true` in ci.yml: a renamed or
 * missing source directory produced an empty result and a green step. These
 * cases hold that "read nothing" is never "found nothing". It then matched only
 * `"llamenos:`, so a single-quoted label sat on main unseen (#3965); the
 * quoting cases below hold that every literal form a language has is read.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnGit } from './lib/git-ancestry'
import { findViolations, isTestPath, REQUIRED_ROOTS, run, scan, stringLiterals } from './ci/check-raw-crypto-labels'
import { tmpDir, cleanupTmpDirs } from '../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const REPO = join(import.meta.dir, '..')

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

  test.each([
    ['single-quoted', "seal(x, 'llamenos:planted:v1')"],
    ['template', 'seal(x, `llamenos:planted:v1`)'],
    ['template with a substitution', 'hkdf(k, `llamenos:planted:${hubId}`)'],
  ])('a %s label in the worker fails the real entry point', (_kind, line) => {
    const path = 'apps/worker/lib/planted.ts'
    const r = output(fixture({ [path]: `import x from 'y'\n${line}\n` }))
    expect(r.code).toBe(1)
    expect(r.text).toContain(`${path}:2:${line}`)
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

describe('what counts as a label literal', () => {
  test.each([
    ['apps/worker/a.ts', 'const e = "llamenos:event"'],
    ['apps/worker/a.ts', "const e = 'llamenos:event'"],
    ['apps/worker/a.ts', 'const e = `llamenos:x:v1`'],
    ['apps/worker/a.ts', 'const e = `${a}` + `llamenos:x:${b}`'],
    ['apps/worker/a.ts', 'f(`a ${g("llamenos:x:v1")} b`)'],
    ['apps/worker/a.ts', 'const u = "http://x"; seal(k, "llamenos:x:v1")'],
    ['apps/worker/a.ts', 'const r = a / b; seal(k, "llamenos:x:v1")'],
    ['src/client/a.tsx', '<p>{x}</p>{seal("llamenos:x:v1")}'],
    ['packages/crypto/src/a.rs', 'let a = b"llamenos:x:v1";'],
    ['packages/crypto/src/a.rs', 'let a = r#"llamenos:x:v1"#;'],
    ['packages/crypto/src/a.rs', "fn f<'a>(x: &'a str) { let q = '\"'; seal(\"llamenos:x:v1\") }"],
    ['apps/ios/Sources/A.swift', 'let a = #"llamenos:x:v1"#'],
    ['apps/ios/Sources/A.swift', 'let a = """\n    llamenos:x:v1\n    """'],
    ['apps/android/app/src/main/A.kt', 'val a = """llamenos:x:v1"""'],
    ['apps/android/app/src/main/A.kt', "val q = '\"'; val a = \"llamenos:x:v1\""],
  ])('%s flags %s', (path, line) => {
    expect(findViolations(path, line)).toHaveLength(1)
  })

  test.each([
    ['apps/worker/a.ts', 'const u = "llamenos://hub-invite"'],
    ['apps/worker/a.ts', "if (url.protocol === 'llamenos:') return true"],
    ['apps/worker/a.ts', 'const u = `llamenos://hub-invite?code=${code}`'],
    ['apps/worker/a.ts', "const m = 'not a label: llamenos:x:v1'"],
    ['apps/worker/a.ts', "// the label 'llamenos:x:v1' is defined in the registry"],
    ['apps/worker/a.ts', '/**\n * the label `llamenos:x:v1`\n */'],
    ['apps/worker/a.ts', "const re = /'/; const s = 'ok' // 'llamenos:x:v1'"],
    ['apps/worker/a.ts', 'const re = /[/"]llamenos:x/'],
    ['packages/crypto/src/a.rs', '/* outer /* nested */ "llamenos:x:v1" */'],
    ['packages/crypto/src/a.rs', '#[cfg(test)]\nmod tests {\n    fn t() { assert_eq!(x, b"llamenos:x:v1"); }\n}'],
    ['apps/ios/Sources/A.swift', '/// `SHA-256("llamenos:x:v1")`'],
    ['packages/crypto/src/labels.rs', 'pub const LABEL_X: &str = "llamenos:x:v1";'],
    ['packages/shared/crypto-labels.ts', "export const LABEL_X = 'llamenos:x:v1'"],
  ])('%s allows %s', (path, line) => {
    expect(findViolations(path, line)).toEqual([])
  })

  test('code after a Rust test module is read again', () => {
    const src = '#[cfg(test)]\nmod tests {\n    fn t() { let s = "{"; }\n}\nfn f() { seal("llamenos:x:v1") }'
    expect(findViolations('packages/crypto/src/a.rs', src)).toEqual([
      'packages/crypto/src/a.rs:5:fn f() { seal("llamenos:x:v1") }',
    ])
  })

  test('a template literal yields its head text and the strings inside its substitutions', () => {
    expect(stringLiterals('const a = `x${f(\'y\', `z`)}w`', 'ts').map((l) => l.text)).toEqual(['x', 'y', 'z'])
  })
})

describe('path filters', () => {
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
