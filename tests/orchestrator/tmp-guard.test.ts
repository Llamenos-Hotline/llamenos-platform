import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it, afterAll } from 'vitest'
import ts from 'typescript'
import { cleanupTmpDirs } from '../helpers/tmp'

afterAll(cleanupTmpDirs)

/**
 * Rail for #3893: a test may not create a temp directory it does not remove.
 *
 * The suites used to call `mkdtempSync(join(tmpdir(), 'prefix-'))` and leave the
 * directory behind. One `test:fleet` run leaked 249 directories; the shared
 * dev/review host reached ~118,000 of them (~100 GB) and filled its root disk,
 * which broke every worker and CI job on the box. The fix is one helper,
 * `tests/helpers/tmp.ts`, whose `tmpDir()` registers the removal with whichever
 * runner loaded it. This rail is what stops the next test from reaching for
 * `mkdtemp` directly instead.
 *
 * It reads the SYNTAX TREE, not the text: `split/split-groups.test.ts` writes probe
 * sources that call `mkdtempSync` inside string literals, and a grep would fail a
 * file that creates nothing.
 *
 * Scope is the trees whose suites leaked and whose tests this repo can run
 * end-to-end: `tests/`, the self-tests of `scripts/` and the package tools, and the
 * root vitest config. The platform suites (`apps/worker`, `deploy/`, `sip-bridge`,
 * `.github/scripts`) each already remove their own directories and run inside their
 * own containers or fixtures; they are not scanned here.
 */
const ROOT = join(__dirname, '..', '..')

/** Trees every file of which is test-side code. */
const TEST_TREES = ['tests']
/** Trees where only the suites themselves are test-side code. */
const SUITE_TREES = ['scripts', 'packages/protocol/tools', 'packages/test-specs/tools', 'packages/i18n/tools', 'packages/shared/__tests__']
/** Root configs that build a scratch directory before any test loads. */
const ROOT_CONFIGS = ['vitest.orchestrator.config.ts']

const SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', 'target', 'dist', 'build', '.gradle', 'Pods', 'DerivedData',
  'generated', 'test-results', 'playwright-report',
])

/**
 * The only files allowed to call `mkdtemp` themselves, each for a stated reason.
 * An entry is a deliberate exception, not a place to park a leaking test.
 */
export const ALLOWED: Readonly<Record<string, string>> = {
  'tests/helpers/tmp.ts': 'the helper itself — it is the one place that calls mkdtemp and registers the removal',
  'tests/orchestrator/reviewer-home-isolation.test.ts':
    'mkdtempSync(join(scratch, ...)) makes a unique subdirectory of a scratch dir the helper already owns; it is removed with it',
  'tests/orchestrator/split/config.ts':
    'vitest config: removes its FLEET_HOME on process exit. Inline because it mirrors the root config, which must stay self-contained',
  'vitest.orchestrator.config.ts':
    'vitest config: removes its FLEET_HOME on process exit. A repo-relative import here would execute PR-controlled code outside the trusted bytes fleet/verify installs',
}

/**
 * Suites with no test-runner hook to register with. Playwright drives these in a
 * plain node process, which does run `process.on('exit')` — the helper's exit hook
 * is their cleanup.
 */
const NO_RUNNER: Readonly<Record<string, string>> = {
  'tests/tauri-macos-signing-skip.spec.ts': 'a Playwright spec: no vitest/bun:test hooks exist there, so the helper removes its dirs on process exit',
}

/** Every `.ts` file the rail judges, repo-relative and `/`-separated. */
export function scannedFiles(root: string): string[] {
  const found = new Set<string>()
  const rel = (p: string): string => relative(root, p).split(sep).join('/')
  const walk = (dir: string, keep: (file: string) => boolean): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path, keep)
      } else if (entry.isFile() && entry.name.endsWith('.ts') && keep(rel(path))) {
        found.add(rel(path))
      }
    }
  }
  for (const tree of TEST_TREES) walk(join(root, tree), () => true)
  for (const tree of SUITE_TREES) walk(join(root, tree), (f) => /\.(test|spec)\.ts$/.test(f))
  for (const config of ROOT_CONFIGS) found.add(config)
  return [...found].sort()
}

/** The helper, and every source file that creates a temp dir through it, transitively. */
export function tmpUsers(root: string, files: readonly string[]): Set<string> {
  const source = new Map(files.map((f) => [f, readFileSync(join(root, f), 'utf8')]))
  const importsOf = (f: string): string[] => {
    const out: string[] = []
    for (const m of (source.get(f) ?? '').matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const stem = join(root, f, '..', m[1] as string).replace(/\.(js|ts)$/, '')
      for (const cand of [`${stem}.ts`, `${stem}/index.ts`]) {
        const rel = relative(root, cand).split(sep).join('/')
        if (source.has(rel)) { out.push(rel); break }
      }
    }
    return out
  }
  const users = new Set<string>()
  const visiting = new Set<string>()
  const mark = (f: string): boolean => {
    if (users.has(f)) return true
    if (visiting.has(f)) return false
    visiting.add(f)
    const hit = /\btmpDir\(/.test(source.get(f) ?? '') || importsOf(f).some(mark)
    if (hit) users.add(f)
    return hit
  }
  for (const f of files) mark(f)
  return users
}

/** Does this source register the cleanup with its runner at module scope? */
export function registersCleanup(source: string): boolean {
  const tree = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true)
  return tree.statements.some((st) => {
    if (!ts.isExpressionStatement(st) || !ts.isCallExpression(st.expression)) return false
    const call = st.expression
    return ts.isIdentifier(call.expression) && call.expression.text === 'afterAll'
      && call.arguments.some((a) => ts.isIdentifier(a) && a.text === 'cleanupTmpDirs')
  })
}

export interface DirectCall {
  file: string
  line: number
  callee: string
}

/** `mkdtemp` / `mkdtempSync` call expressions in one source, read off its syntax tree. */
export function directCalls(file: string, source: string): DirectCall[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const hits: DirectCall[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ''
      if (name === 'mkdtemp' || name === 'mkdtempSync') {
        hits.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, callee: name })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return hits
}

describe('no test creates a temp directory it does not remove (#3893)', () => {
  const files = scannedFiles(ROOT)

  it('the scan reaches the suites that leaked — a vacuous rail proves nothing', () => {
    expect(files.length).toBeGreaterThan(100)
    expect(files).toContain('tests/helpers/tmp.ts')
    expect(files).toContain('tests/orchestrator/verify.test.ts')
    expect(files).toContain('scripts/worktree-db.test.ts')
    expect(files).toContain('vitest.orchestrator.config.ts')
  })

  it('the detector fires on a direct call, in both the sync and async spelling', () => {
    const probe = [
      "import { mkdtemp, mkdtempSync } from 'node:fs'",
      "const a = mkdtempSync(join(tmpdir(), 'leak-'))",
      "const b = await mkdtemp(join(tmpdir(), 'leak-'))",
      "const c = fs.mkdtempSync(join(tmpdir(), 'leak-'))",
      "const text = \"mkdtempSync(join(tmpdir(), 'not-a-call-'))\"",
    ].join('\n')
    expect(directCalls('probe.ts', probe).map((h) => h.callee)).toEqual(['mkdtempSync', 'mkdtemp', 'mkdtempSync'])
  })

  it('every allowlisted file exists and really does call mkdtemp itself', () => {
    for (const [file, reason] of Object.entries(ALLOWED)) {
      expect(reason.length, `${file}: an exception needs a reason`).toBeGreaterThan(20)
      expect(directCalls(file, readFileSync(join(ROOT, file), 'utf8')).length, `${file} no longer calls mkdtemp — drop the exception`)
        .toBeGreaterThan(0)
    }
  })

  it('every suite that creates a temp dir registers the cleanup at module scope', () => {
    const users = tmpUsers(ROOT, files)
    expect(users.size, 'no suite uses the helper — the walk is broken').toBeGreaterThan(50)
    const unregistered: string[] = []
    for (const file of [...users].sort()) {
      if (!/\.(test|spec)\.ts$/.test(file)) continue
      if (file in NO_RUNNER) continue
      if (!registersCleanup(readFileSync(join(ROOT, file), 'utf8'))) {
        unregistered.push(`${file} creates temp dirs but never calls afterAll(cleanupTmpDirs) at module scope`)
      }
    }
    expect(unregistered).toEqual([])
  })

  it('the registration detector does not credit a cleanup that is never registered', () => {
    expect(registersCleanup("import { afterAll } from 'bun:test'\nafterAll(cleanupTmpDirs)\n")).toBe(true)
    expect(registersCleanup("afterAll(() => rmSync(dir))\n")).toBe(false)
    expect(registersCleanup("describe('x', () => { afterAll(cleanupTmpDirs) })\n")).toBe(false)
    expect(registersCleanup("// afterAll(cleanupTmpDirs)\n")).toBe(false)
  })

  it('no test file outside the allowlist calls mkdtemp directly', () => {
    const offenders: string[] = []
    for (const file of files) {
      if (file in ALLOWED) continue
      for (const hit of directCalls(file, readFileSync(join(ROOT, file), 'utf8'))) {
        offenders.push(`${hit.file}:${hit.line} calls ${hit.callee} — use tmpDir() from tests/helpers/tmp.ts, which registers the removal`)
      }
    }
    expect(offenders).toEqual([])
  })
})
