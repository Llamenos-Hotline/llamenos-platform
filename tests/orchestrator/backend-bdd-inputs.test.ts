import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { describe, it, expect } from 'vitest'

/**
 * Rail for #3788: `backend-bdd` runs on pull requests as well as in the merge
 * queue, gated on the `backend` flag. A suite that is only as good as its gate
 * silently stops verifying the first time a file it executes stops waking it.
 *
 * Before this, `BACKEND_RE` named `tests/steps/backend/` and nothing else under
 * `tests/`, but the Playwright `backend-bdd` project executes far more than that:
 * every step file imports `tests/api-helpers.ts` (107 files), `db-helpers.ts`,
 * `hub-chain-helpers.ts` and the rest, and `tests/global-setup.ts` runs before
 * any scenario.
 * Each of those matched only `DESKTOP_RE` (`^tests/`), so a change that could
 * break the suite classified `desktop=true backend=false` and the suite skipped.
 *
 * So the regex is not what is trusted here. The suite's `tests/` inputs are
 * DERIVED from its real entry points (the steps glob and `globalSetup` named by
 * playwright.config.ts) by walking their import closure, and each is asserted to
 * set `backend=true` through the real classifier, run as a process. A helper
 * added to the closure tomorrow turns this red until it is matched.
 */

const ROOT = join(__dirname, '..', '..')
const SCRIPT = join(ROOT, '.github/scripts/detect-changed-platforms.sh')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

function classify(files: string[]): Record<string, string> {
  const r = spawnSync('bash', [SCRIPT], { input: files.join('\n') + '\n', encoding: 'utf8' })
  expect(r.status, `classifier exited ${r.status}: ${r.stderr}`).toBe(0)
  return Object.fromEntries(
    r.stdout.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
}

// ---------------------------------------------------------------------------
// Derivation: the tests/ files the backend-bdd Playwright project executes
// ---------------------------------------------------------------------------

function walk(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((e) => {
    const p = `${dir}/${e}`
    return statSync(join(ROOT, p)).isDirectory() ? walk(p) : [p]
  })
}

function tsAliases(): [prefix: string, target: string][] {
  const paths = (JSON.parse(read('tsconfig.json')) as { compilerOptions: { paths: Record<string, string[]> } })
    .compilerOptions.paths
  return Object.entries(paths).map(([k, v]) => [k.replace(/\*$/, ''), normalize((v[0] as string).replace(/\*$/, ''))])
}

function resolveTs(spec: string, fromFile: string): string | undefined {
  let base: string | undefined
  if (spec.startsWith('.')) base = normalize(join(dirname(fromFile), spec))
  else {
    const alias = tsAliases().find(([p]) => spec.startsWith(p) && p.endsWith('/'))
    if (alias !== undefined) base = normalize(join(alias[1], spec.slice(alias[0].length)))
  }
  if (base === undefined) return undefined
  const stem = base.replace(/\.js$/, '')
  for (const cand of [base, `${stem}.ts`, `${stem}.tsx`, `${base}.ts`, `${base}.tsx`, `${base}.json`, join(base, 'index.ts')]) {
    if (existsSync(join(ROOT, cand)) && statSync(join(ROOT, cand)).isFile()) return cand
  }
  return undefined
}

/** Comment-stripped: a path a comment merely mentions is not an import. */
const code = (text: string): string => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')

function importClosure(entries: string[]): string[] {
  const seen = new Set<string>()
  const queue = [...entries]
  while (queue.length > 0) {
    const file = queue.shift() as string
    if (seen.has(file)) continue
    seen.add(file)
    if (!/\.(ts|tsx)$/.test(file)) continue
    for (const m of code(read(file)).matchAll(/(?:from\s+|import\s*\(\s*|require\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)) {
      const r = resolveTs(m[1] as string, file)
      if (r !== undefined) queue.push(r)
    }
  }
  return [...seen].sort()
}

/** The entry points playwright.config.ts gives the `backend-bdd` project, read
 *  from the config rather than assumed, so a moved steps directory fails here. */
function entryPoints(): string[] {
  const config = read('playwright.config.ts')
  const project = config.match(/name:\s*"backend-bdd",[\s\S]*?steps:\s*"([^"]+)"/)
  expect(project, 'playwright.config.ts has a backend-bdd project with a steps glob').not.toBeNull()
  expect(project?.[1]).toBe('tests/steps/backend/**/*.ts')
  const setup = config.match(/globalSetup:\s*['"]\.\/([^'"]+)['"]/)
  expect(setup, 'playwright.config.ts names a globalSetup').not.toBeNull()
  return [...walk('tests/steps/backend').filter((f) => f.endsWith('.ts')), setup?.[1] as string]
}

const testsInputs = (): string[] =>
  importClosure(entryPoints()).filter((f) => f.startsWith('tests/') && !f.startsWith('tests/steps/backend/'))

// ---------------------------------------------------------------------------

describe('backend-bdd is gated on every tests/ file it executes (#3788)', () => {
  it('the derivation finds the helper classes the measurement named — it is not vacuously empty', () => {
    const inputs = testsInputs()
    for (const expected of [
      'tests/api-helpers.ts',
      'tests/hub-chain-helpers.ts',
      'tests/db-helpers.ts',
      'tests/global-setup.ts',
      'tests/crypto-helpers.ts',
      'tests/simulation-helpers.ts',
      'tests/dev-surface-secret.ts',
      'tests/integrity-helpers.ts',
      'tests/identity-helpers.ts',
    ]) expect(inputs, `${expected} is imported by backend-bdd`).toContain(expected)
    expect(inputs.some((f) => f.startsWith('tests/mocks/')), 'tests/mocks/ is reached').toBe(true)
    expect(inputs.some((f) => f.startsWith('tests/helpers/')), 'tests/helpers/ is reached').toBe(true)
  })

  it('EVERY tests/ file backend-bdd imports sets backend=true — derived from the imports, not from the regex', () => {
    const missed = testsInputs().filter((f) => classify([f]).backend !== 'true')
    expect(missed, 'these files change what backend-bdd executes but classify backend=false, so the suite would skip').toEqual([])
  })

  // One row per input class the measurement named. Each was `desktop=true
  // backend=false` before the fix. `tests/steps/common/` is named by the
  // measurement as shared with the suite although no backend step imports it
  // today, so the derivation above does not reach it: it is gated on the
  // measurement's word, and this row is the only thing holding it.
  it.each([
    ['api helpers', 'tests/api-helpers.ts'],
    ['hub-chain helpers', 'tests/hub-chain-helpers.ts'],
    ['db helpers', 'tests/db-helpers.ts'],
    ['global setup', 'tests/global-setup.ts'],
    ['crypto helpers', 'tests/crypto-helpers.ts'],
    ['simulation helpers', 'tests/simulation-helpers.ts'],
    ['dev-surface secret', 'tests/dev-surface-secret.ts'],
    ['integrity helpers', 'tests/integrity-helpers.ts'],
    ['identity helpers', 'tests/identity-helpers.ts'],
    ['common steps', 'tests/steps/common/x.ts'],
    ['step fixtures', 'tests/steps/fixtures.ts'],
    ['mocks', 'tests/mocks/hpke-mock.ts'],
    ['shared helpers dir', 'tests/helpers/relay-capture.ts'],
  ])('a change to the %s (%s) wakes backend-bdd and still wakes desktop', (_class, file) => {
    const out = classify([file])
    expect(out.backend, `${file} must set backend; outputs=${JSON.stringify(out)}`).toBe('true')
    expect(out.desktop, `${file} must keep setting desktop`).toBe('true')
  })

  // The over-trigger direction: backend-bdd is ~11 hosted minutes, so a test
  // directory it never reads must not wake it.
  it.each([
    'tests/orchestrator/guards.test.ts',
    'tests/smoke.spec.ts',
    'tests/load/calls.js',
    'tests/iso-builder/x.ts',
    'tests/eslint/x.ts',
  ])('%s does not wake backend-bdd', (file) => {
    expect(classify([file]).backend).toBe('false')
  })
})

// ---------------------------------------------------------------------------
// The other input classes #3788 names: what the moved jobs must still wake on.
// ---------------------------------------------------------------------------

describe('input classes for the two jobs moved onto pull_request (#3788)', () => {
  it('apps/android wakes android and not backend', () => {
    const out = classify(['apps/android/app/src/main/java/X.kt'])
    expect(out.android).toBe('true')
    expect(out.backend).toBe('false')
  })

  it.each(['packages/shared/types.ts', 'packages/protocol/schemas/x.ts', 'packages/crypto/src/lib.rs', 'packages/i18n/locales/en.json'])(
    '%s wakes android and backend',
    (file) => {
      const out = classify([file])
      expect(out.android).toBe('true')
      expect(out.backend).toBe('true')
    },
  )

  it('packages/test-specs wakes backend; only the mobile corpus wakes android', () => {
    expect(classify(['packages/test-specs/features/security/x.feature'])).toMatchObject({ backend: 'true', android: 'false' })
    expect(classify(['packages/test-specs/features/platform/mobile/x.feature'])).toMatchObject({ backend: 'true', android: 'true' })
  })

  it('a docs-only change wakes neither job', () => {
    const out = classify(['docs/runbooks/x.md', 'README.md'])
    expect(out).toMatchObject({ android: 'false', backend: 'false', docs_only: 'true' })
  })
})
