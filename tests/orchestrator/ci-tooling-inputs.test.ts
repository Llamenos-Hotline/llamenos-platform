import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { describe, it, expect, afterAll, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { repoTestPaths } from '../../scripts/test-repo'
import { evalExpression, truthy, type ExprValue } from './helpers/github-expr'
import { makeConsumerWalker, type JobConsumption } from './helpers/script-consumers'
import playwrightConfig from '../../playwright.config'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'

afterAll(cleanupTmpDirs)

/** A BDD project's spec files are generated, so what it runs of the repo is its
 *  step globs — which `defineBddProject` does not hand back. Keep them. */
vi.mock('playwright-bdd', () => ({
  defineBddProject: (options: { name: string; steps: string | string[] }) => ({ name: options.name, bddSteps: options.steps }),
}))

/**
 * Rail for #3800: five merge-queue steps check CI tooling or deployment config
 * and used to run on every product change, where they cannot fail for a reason
 * that change introduced. Each is now behind a step-level path flag from
 * `.github/scripts/detect-changed-platforms.sh`:
 *
 *   deploy_config      ansible-validate: ansible-lint, the Caddy-adapt and ACME guards
 *   crypto_crate       crypto-tests: the crate's own tests (else only the envelope test)
 *   crypto             crypto-tests starts at all: the envelope test's reads (#4054; platform flag, audited here)
 *   migration_tooling  migration-drift: "Test the migration gates"
 *   ci_tooling         repo-tests: the scripts/ci tier
 *
 * A narrowed check that stops running on a change to one of its inputs is a gate
 * that goes green having measured nothing, so this file does four things and none
 * of them is trusting the regexes:
 *
 *   1. DERIVES each check's inputs from the tests and scripts themselves and fails
 *      when the real classifier (run as a process) does not set the flag for one —
 *      the audit the iOS compile-inputs rail does for ios_compile.
 *   2. Pins both boundaries of each flag: every input sets it, product-only
 *      changes do not.
 *   3. Pins that an unmatched skip fails closed: a skip can only be the detector
 *      saying "false". A flag that is missing, empty or garbage runs the step, and
 *      no consumer reads a flag as `== 'true'`. The step bodies are RUN, with a
 *      stand-in cargo/bun/python3, to prove it.
 *   4. Proves the required-context side: the jobs still start for their old reasons
 *      and stay in `ci-status`'s needs, where a legitimate skip passes and a failure
 *      does not.
 *
 * The break-it cases at the bottom drop an input from the classifier and prove the
 * derived check goes red — a guard that has never been seen to fail is not one.
 */

const ROOT = join(__dirname, '..', '..')
const SCRIPT = '.github/scripts/detect-changed-platforms.sh'
const CI = '.github/workflows/ci.yml'
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const isDir = (p: string): boolean => existsSync(join(ROOT, p)) && statSync(join(ROOT, p)).isDirectory()

type Flags = Record<string, string>
interface Input { path: string; via: string }

// ---------------------------------------------------------------------------
// The real classifier, run as a process
// ---------------------------------------------------------------------------

function parseFlags(out: string): Flags {
  return Object.fromEntries(out.trim().split('\n').map((l) => l.split('=') as [string, string]))
}

function classify(files: string[], script = join(ROOT, SCRIPT)): Flags {
  const r = spawnSync('bash', [script], { input: files.join('\n'), encoding: 'utf8' })
  expect(r.status, `classifier failed: ${r.stderr}`).toBe(0)
  return parseFlags(r.stdout)
}

function classifyAsync(files: string[], script: string): Promise<Flags> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [script])
    let out = ''
    let err = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { err += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(parseFlags(out)) : reject(new Error(`classifier exited ${code}: ${err}`))))
    child.stdin.end(files.join('\n'))
  })
}

/** A concrete changed-file path for an input: a directory input is probed with a file inside it. */
const probeOf = (path: string): string => (isDir(path) ? `${path}/__probe__` : path)

/** The inputs the classifier at `script` does NOT answer `true` to for `flag`. */
async function uncovered(inputs: Input[], flag: string, script = join(ROOT, SCRIPT)): Promise<Input[]> {
  const flags = await Promise.all(inputs.map((i) => classifyAsync([probeOf(i.path)], script)))
  return inputs.filter((_, n) => flags[n]?.[flag] !== 'true')
}

/** The classifier with `needle` struck out of the `<varName>=` line only. */
function classifierWithout(varName: string, needle: string): string {
  const lines = read(SCRIPT).split('\n')
  const idx = lines.findIndex((l) => l.startsWith(`${varName}=`))
  expect(idx, `${varName} line exists`).toBeGreaterThanOrEqual(0)
  const line = lines[idx] as string
  expect(line, `${varName} contains ${needle}`).toContain(needle)
  lines[idx] = line.replace(needle, '')
  const path = join(tmpDir('ci-tooling-guard-'), 'detect-changed-platforms.sh')
  writeFileSync(path, lines.join('\n'))
  chmodSync(path, 0o755)
  return path
}

// ---------------------------------------------------------------------------
// Derivation: what a TypeScript test file reads from the repo
// ---------------------------------------------------------------------------

/** Comment-stripped text: a path a comment merely mentions is not an input. */
function executable(text: string): string {
  return text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
}

const READ_CALL = /\b(?:read|readFileSync|readdirSync|existsSync|statSync|cpSync|readFile|readText|readJson|walk|loadWorkflow|Bun\.file|parseYaml\(read)\(\s*(['"`])([^'"`$]+)\1/g
const PATHISH = /^[\w@.][\w@./+-]*$/
const looksLikeRepoPath = (s: string): boolean =>
  s.length <= 150 && PATHISH.test(s) && !s.startsWith('..') && !s.startsWith('http') &&
  (s.includes('/') || /\.(ts|tsx|yml|yaml|json|sh|py|md|toml|kts|pins|patterns|snapshot|plist|txt)$/.test(s))

/** `join(BASE, 'a', 'b')` / `resolve(...)` calls whose arguments are a known base then string literals. */
function evaluatedJoins(text: string, file: string): string[] {
  const out: string[] = []
  const known = new Map<string, string>()
  const base = (arg: string): string | undefined => {
    if (arg === 'import.meta.dir' || arg === '__dirname') return dirname(file)
    if (/^(ROOT|REPO|REPO_ROOT)$/.test(arg)) return ''
    return known.get(arg)
  }
  const evalCall = (args: string): string | undefined => {
    const parts = args.split(',').map((a) => a.trim()).filter((a) => a !== '')
    const head = base(parts[0] ?? '')
    if (head === undefined) return undefined
    const segs: string[] = []
    for (const p of parts.slice(1)) {
      const m = /^(['"])([^'"$`]*)\1$/.exec(p)
      if (!m) return undefined
      segs.push(m[2] as string)
    }
    const joined = normalize(join(head, ...segs))
    return joined.startsWith('..') ? undefined : joined === '.' ? '' : joined
  }
  // Two passes so `const WORKFLOWS = join(ROOT, '.github/workflows')` feeds later joins.
  for (let pass = 0; pass < 2; pass++) {
    for (const m of text.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:join|resolve)\(([^()]*)\)/g)) {
      const v = evalCall(m[2] as string)
      if (v !== undefined) known.set(m[1] as string, v)
    }
  }
  for (const m of text.matchAll(/\b(?:join|resolve)\(([^()]*)\)/g)) {
    const v = evalCall(m[1] as string)
    if (v !== undefined && v !== '') out.push(v)
  }
  return out
}

function resolveRelativeImport(spec: string, from: string): string | undefined {
  const base = normalize(join(dirname(from), spec))
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.json`, join(base, 'index.ts')]) {
    if (existsSync(join(ROOT, cand)) && !isDir(cand)) return cand
  }
  return undefined
}

/** The test files, the relative modules they import, and every existing repo path they name or join. */
function tsInputs(entries: string[]): Input[] {
  const out = new Map<string, Input>()
  const add = (path: string, via: string): void => {
    if (path === '' || path.startsWith('node_modules') || out.has(path)) return
    out.set(path, { path, via })
  }
  const seen = new Set<string>()
  const queue = [...entries]
  while (queue.length > 0) {
    const file = queue.shift() as string
    if (seen.has(file)) continue
    seen.add(file)
    add(file, entries.includes(file) ? 'the test itself' : 'imported by a test')
    if (!/\.tsx?$/.test(file)) continue
    const text = executable(read(file))
    for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|require\(\s*)['"](\.[^'"]*)['"]/g)) {
      const r = resolveRelativeImport(m[1] as string, file)
      if (r !== undefined) queue.push(r)
    }
    const repoLiteral = (raw: string): string | undefined => {
      const lit = raw.replace(/^\.\//, '').replace(/\/$/, '')
      return lit !== '' && lit !== '.' && !lit.startsWith('..') && !/[\s$`*]/.test(lit) && existsSync(join(ROOT, lit)) ? lit : undefined
    }
    // A literal is an input when it is what a read is handed (read helpers, fs reads, a copy list), not merely
    // a string that happens to name a repo file: the audit tests also use paths as fixtures for a regex.
    for (const m of text.matchAll(READ_CALL)) {
      const lit = repoLiteral(m[2] as string)
      if (lit !== undefined) add(lit, `read by ${file}`)
    }
    // Any other existing multi-segment path literal counts too: a module's own `path:` property or a constant is
    // how most reads are spelled. Over-inclusion only widens a trigger; NOT_READS names the few that are only text.
    for (const m of text.matchAll(/(['"`])([^'"`\n$\\]+\/[^'"`\n$\\]+)\1/g)) {
      const lit = repoLiteral(m[2] as string)
      if (lit !== undefined && looksLikeRepoPath(lit)) add(lit, `named by ${file}`)
    }
    for (const m of text.matchAll(/\[\s*((?:(['"])[^'"\n$]+\2\s*,?\s*){2,})\]/g)) {
      const lits = [...(m[1] as string).matchAll(/(['"])([^'"\n$]+)\1/g)].map((x) => repoLiteral(x[2] as string))
      if (lits.every((l) => l !== undefined)) for (const l of lits) add(l as string, `a path list in ${file}`)
    }
    for (const p of evaluatedJoins(text, file)) {
      if (existsSync(join(ROOT, p))) add(p, `joined by ${file}`)
    }
  }
  return [...out.values()]
}

/**
 * Paths that exist in the repo and appear in a test or module the audit reads, but only as TEXT: a fixture for a
 * regex under test, or a pointer in an error message. Each says why, and a stale entry fails below, so this list
 * cannot grow into a way to dodge the audit.
 */
const NOT_READS: Record<string, string> = {
  'docs/runbooks/migrations.md': 'named in an error message of check-migration-safety.ts',
  'apps/worker/app.ts': 'a fixture path audit-dependency-trees.test.ts feeds to the audit-policy regex',
  'apps/worker': 'a workspace entry in a fixture package.json in audit-dependency-trees.test.ts (its real manifest is covered by the manifest pattern)',
  'signal-notifier/src/index.ts': 'a fixture path audit-dependency-trees.test.ts feeds to the audit-policy regex',
}
const withoutText = (inputs: Input[]): Input[] => inputs.filter((i) => !(i.path in NOT_READS))

const MIGRATION_GATE_TESTS = [
  'scripts/check-migration-drift.test.ts',
  'scripts/check-migration-safety.test.ts',
  'scripts/check-migration-claims.test.ts',
  'scripts/check-migration-order.test.ts',
  'scripts/db-generate.test.ts',
  'scripts/lib/migration-graph.test.ts',
  'scripts/lib/git-ancestry.test.ts',
  'scripts/ci-run-gate.test.ts',
  'scripts/ci/migration-base.test.ts',
]

/** The ci.yml step that runs them names exactly these files; the audit reads it back. */
function migrationStepTests(): string[] {
  const step = ciStep('migration-drift', 'Test the migration gates')
  return (step.run ?? '').split(/\s+/).filter((t) => /\.test\.ts$/.test(t))
}

const ciToolingTests = (): string[] => repoTestPaths(ROOT, 'ci-tooling')

// ---------------------------------------------------------------------------
// Derivation: the crate (Rust) and the deploy-config guards (Python)
// ---------------------------------------------------------------------------

function walkFiles(dir: string, ext: string, out: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    if (e.name === 'target' || e.name === 'node_modules') continue
    const p = `${dir}/${e.name}`
    if (e.isDirectory()) walkFiles(p, ext, out)
    else if (e.name.endsWith(ext)) out.push(p)
  }
  return out
}

const CRATE = 'packages/crypto'
/** The one test that reads the whole repo on purpose; it is what runs when the crate did not change. */
const ENVELOPE_TEST = 'packages/crypto/tests/envelope_aad_cross_platform.rs'

/** Repo paths outside the crate that the crate's own tests and sources read at build or run time. */
function crateExternalInputs(): Input[] {
  const out = new Map<string, Input>()
  for (const file of walkFiles(CRATE, '.rs')) {
    if (file === ENVELOPE_TEST) continue
    const text = read(file).split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
    const add = (rel: string, from: string, via: string): void => {
      const resolved = normalize(join(from, rel))
      if (resolved.startsWith(`${CRATE}/`) || resolved.startsWith('..')) return
      if (existsSync(join(ROOT, resolved))) out.set(resolved, { path: resolved, via: `${via} in ${file}` })
      else out.set(resolved, { path: resolved, via: `${via} in ${file} (does not exist: the audit would be wrong)` })
    }
    for (const m of text.matchAll(/(include_(?:str|bytes)!\(\s*)?"(\/?(?:\.\.\/)+[^"]*)"/g)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 12), m.index)
      if (/#\[path\s*=\s*$/.test(before)) continue
      if (m[1] !== undefined) add(m[2] as string, dirname(file), 'include')
      else add((m[2] as string).replace(/^\//, ''), CRATE, 'relative literal')
    }
  }
  return [...out.values()]
}

/** What the Rust-target derivation reads of the repo: the real tree, or an in-memory one in the unit test of the derivation. */
interface RepoFs { read: (path: string) => string; exists: (path: string) => boolean }
const realFs: RepoFs = { read, exists: (p) => existsSync(join(ROOT, p)) }

/** Rust source without comment lines: a path a comment merely mentions is not a read. */
function rustCode(text: string): string {
  return text.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
}

/** The sources of a Rust test target: the file, and every module it pulls in by `#[path = "..."]` or `mod x;`. */
function rustTargetSources(file: string, fs: RepoFs = realFs, seen = new Set<string>()): string[] {
  if (seen.has(file)) return []
  seen.add(file)
  const text = rustCode(fs.read(file))
  const modules = [
    ...[...text.matchAll(/#\[path\s*=\s*"([^"]+)"\]/g)].map((m) => normalize(join(dirname(file), m[1] as string))),
    ...[...text.matchAll(/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm)].map((m) => `${file.replace(/\.rs$/, '')}/${m[1] as string}.rs`),
  ]
  return [file, ...modules.filter((m) => fs.exists(m)).flatMap((m) => rustTargetSources(m, fs, seen))]
}

/**
 * Every repo path a Rust test target names in a string literal and that exists in the repo: the roots it walks
 * (`ROOTS`), the files it reads (`read("...")`, `repo_root().join("...")`), the files it exempts. A path is a read
 * the moment the test names it, so the next `ROOTS` entry or `read()` call is picked up here with no edit to
 * this file. `#[path]` values are module locations, not reads.
 */
function rustTargetReads(sources: string[], fs: RepoFs = realFs): Input[] {
  const out = new Map<string, Input>()
  for (const file of sources) {
    const text = rustCode(fs.read(file)).replace(/#\[path\s*=\s*"[^"]*"\]/g, '')
    for (const m of text.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
      const lit = m[1] as string
      if (!lit.includes('/') || !looksLikeRepoPath(lit)) continue
      const path = lit.replace(/\/$/, '')
      if (fs.exists(path)) out.set(path, { path, via: `named in ${file}` })
    }
  }
  return [...out.values()]
}

/** String constants of a Python file outside docstrings: what the script can actually read. */
function pythonStrings(file: string): string[] {
  const code = [
    'import ast, json, sys',
    'tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())',
    'doc = set()',
    'for n in ast.walk(tree):',
    '    if isinstance(n, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.body and isinstance(n.body[0], ast.Expr) and isinstance(getattr(n.body[0], "value", None), ast.Constant) and isinstance(n.body[0].value.value, str):',
    '        doc.add(id(n.body[0].value))',
    'print(json.dumps([n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str) and id(n) not in doc]))',
  ].join('\n')
  const r = spawnSync('python3', ['-I', '-c', code, join(ROOT, file)], { encoding: 'utf8' })
  expect(r.status, `could not parse ${file}: ${r.stderr}`).toBe(0)
  return JSON.parse(r.stdout) as string[]
}

/** Top-level repo directories that are NOT part of the deploy-config flag's inputs. */
const OUTSIDE_DEPLOY = /^(?:apps|packages|docs|scripts|\.github|src|site|tests|drizzle|orchestrator|sip-bridge|signal-notifier)\//

// ---------------------------------------------------------------------------
// ci.yml
// ---------------------------------------------------------------------------

interface Step { name?: string; if?: string; run?: string; env?: Record<string, string> }
interface Job { if?: string; steps: Step[]; needs?: string | string[] }
interface Workflow { jobs: Record<string, Job> }
const workflow = (): Workflow => parseYaml(read(CI)) as Workflow
function ciStep(job: string, name: string, wf = workflow()): Step {
  const s = wf.jobs[job]?.steps.find((x) => x.name === name)
  if (!s) throw new Error(`ci.yml has no step "${name}" in ${job}: the rail must not pass vacuously`)
  return s
}

const STEP_FLAGS = ['deploy_config', 'crypto_crate', 'migration_tooling', 'ci_tooling'] as const

// ---------------------------------------------------------------------------

describe('boundaries: each step flag is set by exactly its inputs (#3800)', () => {
  it('an empty change set answers `false` for every flag — never absent, so a skip is always an answer', () => {
    const flags = classify([])
    for (const f of STEP_FLAGS) expect(flags[f], f).toBe('false')
  })

  it.each<[flag: string, setBy: string[], notSetBy: string[]]>([
    ['deploy_config',
      ['deploy/ansible/roles/llamenos-caddy/templates/caddy.j2', 'deploy/ansible/playbooks/preflight.yml', 'deploy/docker/Caddyfile.production',
        'deploy/docker/tls-identity-check.sh', 'deploy/docker/docker-compose.yml', CI, SCRIPT],
      ['apps/worker/lib/config.ts', 'apps/worker/routes/hubs.ts', 'deploy/helm/llamenos/values.yaml', 'deploy/opentofu/main.tf',
        'deploy/PRODUCTION_CHECKLIST.md', 'scripts/check-consumed-env.py', 'docs/deployment/first-deploy.md', 'packages/crypto/src/lib.rs']],
    ['crypto_crate',
      ['packages/crypto/src/encryption.rs', 'packages/crypto/tests/interop.rs', 'packages/crypto/Cargo.toml', 'packages/crypto/Cargo.lock',
        'packages/crypto/label-registry.wire.snapshot', 'packages/protocol/crypto-labels.json', 'packages/protocol/crypto-formats.json',
        'packages/protocol/hub-chain-permissions.json', 'packages/protocol/payload-sizes.snapshot', CI, SCRIPT],
      ['apps/android/app/src/main/java/org/llamenos/hotline/crypto/CryptoService.kt', 'apps/ios/Sources/Services/CryptoService.swift',
        'src/client/lib/platform.ts', 'packages/protocol/schemas/hubs.ts', 'package.json', 'bun.lock', 'scripts/ci/foo.sh', 'apps/worker/app.ts']],
    ['migration_tooling',
      ['drizzle/migrations/20260101000000_x.sql', 'drizzle/migrations/meta/20260101000000_x_snapshot.json', 'drizzle.config.ts',
        'scripts/check-migration-safety.ts', 'scripts/lib/migration-graph.ts', 'scripts/ci/migration-base.ts', 'scripts/ci-run-gate.sh',
        'apps/worker/db/schema/users.ts', 'orchestrator/src/gh-pr-files.ts', 'packages/protocol/crypto-format.ts',
        'packages/protocol/crypto-formats.json', 'deploy/docker/docker-compose.dev.yml',
        'deploy/ansible/roles/backup-postgres/templates/backup-postgres.sh.j2', 'package.json', 'bun.lock', 'tsconfig.json', CI, SCRIPT],
      ['apps/worker/routes/hubs.ts', 'apps/worker/services/records.ts', 'apps/worker/lib/config.ts', 'src/client/lib/platform.ts',
        'apps/android/app/src/main/java/X.kt', 'packages/protocol/schemas/hubs.ts', 'deploy/docker/Caddyfile', 'docs/runbooks/migrations.md']],
    ['ci_tooling',
      ['scripts/ci/mac-rust-toolchain.sh', 'scripts/ci/audit-policy.ts', '.github/workflows/ios-e2e.yml', '.github/actions/bun-install/action.yml',
        'apps/ios/scripts/ui-tests.py', 'tests/orchestrator/helpers/github-expr.ts',
        '.github/ci/audit-allowlist.txt', 'scripts/release/sbom/package.json', 'apps/android/app/build.gradle.kts', 'apps/android/gradle/libs.versions.toml',
        'apps/android/app/src/test/java/X.kt', 'packages/crypto/label-registry.wire.snapshot', 'signal-notifier/package.json', 'sip-bridge/bun.lock',
        'package.json', 'bun.lock', 'deploy/scripts/deploy-self-hosted.sh', 'deploy/docker/Dockerfile', 'src/client/package.json',
        'Dockerfile.build', CI, SCRIPT],
      ['apps/worker/routes/hubs.ts', 'apps/worker/services/records.ts', 'apps/worker/lib/config.ts',
        'apps/android/app/src/main/java/X.kt', 'apps/ios/Sources/App/AppState.swift', 'apps/ios/scripts/other.py', 'packages/protocol/schemas/hubs.ts',
        'drizzle/migrations/20260101000000_x.sql', 'deploy/docker/Caddyfile', 'docs/runbooks/migrations.md']],
  ])('%s', (flag, setBy, notSetBy) => {
    for (const f of setBy) expect(classify([f])[flag], `${f} must set ${flag}`).toBe('true')
    for (const f of notSetBy) expect(classify([f])[flag], `${f} must NOT set ${flag}`).toBe('false')
  })

  it('a product change still starts the jobs: the platform flags are untouched by the step flags', () => {
    const f = classify(['apps/android/app/src/main/java/org/llamenos/hotline/crypto/CryptoService.kt'])
    expect(f['crypto']).toBe('true') // crypto-tests still starts, to run the envelope test
    expect(f['crypto_crate']).toBe('false')
    const w = classify(['apps/worker/lib/config.ts'])
    expect(w['backend']).toBe('true') // ansible-validate and migration-drift still start
    expect(w['deploy_config']).toBe('false')
    expect(w['migration_tooling']).toBe('false')
  })

  it('one input among product files still sets the flag', () => {
    const files = ['apps/worker/routes/hubs.ts', 'src/client/lib/platform.ts', 'deploy/docker/Caddyfile', 'packages/crypto/src/lib.rs']
    const f = classify(files)
    expect(f['deploy_config']).toBe('true')
    expect(f['crypto_crate']).toBe('true')
  })

  it('a release-bump-only diff (an empty change set) sets none, as every other flag', () => {
    for (const f of STEP_FLAGS) expect(classify([''])[f]).toBe('false')
  })
})

describe('input audit: every input a narrowed check reads sets its flag — derived from the check, not the regex', () => {
  it('migration gates: the tests ci.yml runs are the eight audited, and their derived inputs are all covered', async () => {
    expect(migrationStepTests().sort()).toEqual([...MIGRATION_GATE_TESTS].sort())
    const inputs = withoutText(tsInputs(MIGRATION_GATE_TESTS))
    const paths = inputs.map((i) => i.path)
    expect(paths).toEqual(expect.arrayContaining([
      'drizzle', 'scripts', 'apps/worker/db', 'orchestrator/src/gh-pr-files.ts', 'packages/protocol/crypto-formats.json',
      'packages/protocol/crypto-format.ts', 'deploy/docker/docker-compose.dev.yml', 'package.json', 'tsconfig.json',
      'deploy/ansible/roles/backup-postgres/templates/backup-postgres.sh.j2', 'scripts/lib/migration-graph.ts',
    ]))
    const missing = (await uncovered(inputs, 'migration_tooling')).map((i) => `${i.path}   (${i.via})`)
    expect(missing, 'inputs of the migration gate tests that migration_tooling does not match: add them to MIGRATION_TOOLING_RE').toEqual([])
  })

  it('CI-tooling tier: the scripts/ci tests and what they read are all covered', async () => {
    const tests = ciToolingTests()
    expect(tests.length).toBeGreaterThan(20)
    const inputs = withoutText(tsInputs(tests))
    const paths = inputs.map((i) => i.path)
    expect(paths).toEqual(expect.arrayContaining([
      '.github/workflows/ci.yml', '.github/workflows', 'scripts/ci/audit-policy.ts',
      'apps/android/app/build.gradle.kts', 'packages/crypto/label-registry.wire.snapshot', 'scripts/release/sbom/package.json',
      'deploy/docker/Dockerfile', 'src/client', 'Dockerfile.build',
    ]))
    const missing = (await uncovered(inputs, 'ci_tooling')).map((i) => `${i.path}   (${i.via})`)
    expect(missing, 'inputs of the scripts/ci tests that ci_tooling does not match: add them to CI_TOOLING_RE').toEqual([])
  })

  it('crypto crate: every repo file its own sources and tests read is covered; only the envelope test reads the wider repo', async () => {
    const inputs = crateExternalInputs()
    expect(inputs.map((i) => i.path)).toEqual(expect.arrayContaining([
      'packages/protocol/crypto-labels.json', 'packages/protocol/crypto-formats.json', 'packages/protocol/hub-chain-permissions.json',
      'packages/protocol/payload-sizes.snapshot',
    ]))
    const missing = (await uncovered(inputs, 'crypto_crate')).map((i) => `${i.path}   (${i.via})`)
    expect(missing, 'files outside packages/crypto the crate reads that crypto_crate does not match: add them to CRYPTO_CRATE_RE').toEqual([])
    // The envelope test is the ONE reader of the host sources (the part that runs regardless). Another file calling
    // repo_root() would be reading them under a flag that says the crate is unchanged.
    const readers = walkFiles(CRATE, '.rs').filter((f) => f !== ENVELOPE_TEST && /\brepo_root\s*\(|ancestors\(\)\s*\.nth\(/.test(read(f)))
    expect(readers, 'a second reader of the repo root: it would run only on the full crate run').toEqual([])
    expect(read(ENVELOPE_TEST)).toContain('fn repo_root()')
  })

  it('envelope target: every path it walks or reads sets the crypto flag, so a diff confined to one still runs crypto-tests', async () => {
    const sources = rustTargetSources(ENVELOPE_TEST)
    expect(sources[0]).toBe(ENVELOPE_TEST)
    const inputs = rustTargetReads(sources)
    expect(inputs.map((i) => i.path)).toEqual(expect.arrayContaining([
      'src/client', 'apps/worker', 'apps/desktop/src', 'apps/ios/Sources', 'apps/android/app/src/main', 'packages/shared',
      'packages/protocol/crypto-labels.json', 'packages/crypto/src/shape.rs',
    ]))
    const missing = (await uncovered(inputs, 'crypto')).map((i) => `${i.path}   (${i.via})`)
    expect(missing, 'paths the envelope test reads that the crypto flag does not match: add them to CRYPTO_RE').toEqual([])
  })

  it('rust target derivation: modules are followed; comments and #[path] values are not reads', () => {
    const files: Record<string, string> = {
      'p/t.rs': '// "apps/commented/out.rs"\n#[path = "t/m.rs"]\nmod m;\nmod n;\nconst R: &[&str] = &["apps/walked", "apps/gone"];\n',
      'p/t/m.rs': 'fn f() { read("apps/read/file.ts"); }\n',
      'p/t/n.rs': 'const X: &str = "apps/walked"; const Y: &str = "not a path";\n',
    }
    const present = new Set(['p/t.rs', 'p/t/m.rs', 'p/t/n.rs', 'apps/walked', 'apps/read/file.ts', 'apps/commented/out.rs'])
    const fs: RepoFs = { read: (p) => files[p] as string, exists: (p) => present.has(p) }
    const sources = rustTargetSources('p/t.rs', fs)
    expect(sources).toEqual(['p/t.rs', 'p/t/m.rs', 'p/t/n.rs'])
    expect(rustTargetReads(sources, fs).map((i) => i.path).sort()).toEqual(['apps/read/file.ts', 'apps/walked'])
  })

  it('every NOT_READS exemption is still named by an audited file, and still exists', () => {
    const named = new Set([...tsInputs(MIGRATION_GATE_TESTS), ...tsInputs(ciToolingTests())].map((i) => i.path))
    for (const path of Object.keys(NOT_READS)) {
      expect(existsSync(join(ROOT, path)), `${path} no longer exists: drop the exemption`).toBe(true)
      expect(named.has(path), `${path} is no longer named by an audited test: drop the exemption`).toBe(true)
    }
  })

  it('deploy-config guards: the scoped guards name no path outside the deploy trees, and the manifest scopes only them', () => {
    const scoped = readdirSync(join(ROOT, 'deploy/ansible/ci-guards'))
      .filter((f) => f.endsWith('.toml'))
      .map((f) => ({ f, text: read(`deploy/ansible/ci-guards/${f}`) }))
      .filter(({ text }) => /^scope\s*=\s*"deploy-config"/m.test(text))
    expect(scoped.map((s) => s.f).sort()).toEqual(['acme-email.toml', 'caddy-adapt.toml'])
    const scripts = ['deploy/ansible/scripts/check-caddy-adapt.py', 'deploy/ansible/scripts/check-acme-email-guard.py', 'deploy/ansible/scripts/check-caddy-compression.py']
    for (const s of scripts) {
      const outside = pythonStrings(s).filter((str) => OUTSIDE_DEPLOY.test(str) && existsSync(join(ROOT, str.replace(/\/$/, ''))))
      expect(outside, `${s} reads a path outside the deploy trees: it cannot be scope = "deploy-config"`).toEqual([])
    }
    for (const { text, f } of scoped) {
      const run = /^run\s*=\s*"([^"]*)"/m.exec(text)?.[1] ?? ''
      expect(run, f).toMatch(/^python3 deploy\/ansible\/scripts\/check-/)
    }
  })

  it('the unscoped worker-reading guards are not scoped: they keep running when only the worker changed', () => {
    for (const f of ['required-env', 'consumed-env']) {
      expect(read(`deploy/ansible/ci-guards/${f}.toml`)).not.toMatch(/^scope\s*=/m)
    }
  })
})

describe('an unmatched skip fails closed (#3800)', () => {
  const text = read(CI)
  const wf = workflow()
  const changesOutputs = (wf.jobs['changes'] as unknown as { outputs: Record<string, string> }).outputs

  it('every needs.changes.outputs.<flag> ci.yml reads is declared by `changes` and emitted by the detector', () => {
    const emitted = Object.keys(classify([]))
    const used = new Set([...text.matchAll(/needs\.changes\.outputs\.(\w+)/g)].map((m) => m[1] as string))
    expect(used.size).toBeGreaterThan(10)
    for (const flag of used) {
      expect(changesOutputs, `ci.yml reads needs.changes.outputs.${flag}, which the changes job does not declare: the condition is always false-y`).toHaveProperty(flag)
      const expr = changesOutputs[flag] as string
      if (expr.includes('steps.filter.outputs.')) {
        expect(expr, flag).toBe(`\${{ steps.filter.outputs.${flag} }}`)
        // Emitted by the detector, or written to $GITHUB_OUTPUT by the "Detect changes" step itself (release_only).
        const own = new RegExp(`echo "${flag}=[^"]*" >> "\\$GITHUB_OUTPUT"`).test(text)
        expect(emitted.includes(flag) || own, `nothing emits ${flag}`).toBe(true)
      }
    }
  })

  it('every step flag is declared, mapped to the detector output of the same name, and emitted', () => {
    const emitted = Object.keys(classify([]))
    for (const f of STEP_FLAGS) {
      expect(changesOutputs[f], f).toBe(`\${{ steps.filter.outputs.${f} }}`)
      expect(emitted).toContain(f)
    }
  })

  it('no consumer reads a step flag as `== true`: the only skip is the detector saying false', () => {
    for (const f of STEP_FLAGS) {
      expect(text, f).not.toMatch(new RegExp(`outputs\\.${f}\\s*==\\s*'true'`))
      expect(text, f).not.toMatch(new RegExp(`outputs\\.${f}\\s*!=\\s*'true'`))
    }
  })

  it.each([
    ['ansible-validate', 'Install ansible-lint', 'deploy_config'],
    ['ansible-validate', 'Run ansible-lint', 'deploy_config'],
    ['migration-drift', 'Test the migration gates', 'migration_tooling'],
  ])('%s / "%s" is skipped only on an explicit false of %s', (job, step, flag) => {
    expect(ciStep(job, step).if).toBe(`needs.changes.outputs.${flag} != 'false'`)
  })

  it.each([
    ['ansible-validate', 'Run ansible guards (deploy/ansible/ci-guards/)', 'DEPLOY_CONFIG', 'deploy_config'],
    ['crypto-tests', 'Run tests', 'CRYPTO_CRATE', 'crypto_crate'],
    ['repo-tests', 'Run repo-level bun tests', 'CI_TOOLING', 'ci_tooling'],
  ])('%s / "%s" reads %s as a plain value and narrows only on exactly "false"', (job, step, envVar, flag) => {
    const s = ciStep(job, step)
    expect(s.env?.[envVar]).toBe(`\${{ needs.changes.outputs.${flag} }}`)
    expect(s.run).toContain(`[ "$${envVar}" = "false" ]`)
    expect(s.run).not.toMatch(new RegExp(`"\\$${envVar}" = "true"`))
  })

  /** Runs a step's real `run:` with stand-in tools on PATH; returns what the tools were called with. */
  function runStep(job: string, step: string, env: Record<string, string>, tools: Record<string, string>): { status: number | null; calls: string; out: string } {
    const dir = tmpDir('ci-step-')
    const log = join(dir, 'calls.log')
    for (const [name, body] of Object.entries(tools)) {
      writeFileSync(join(dir, name), `#!/bin/bash\necho "${name} $*" >> "${log}"\n${body}\n`)
      chmodSync(join(dir, name), 0o755)
    }
    writeFileSync(log, '')
    const r = spawnSync('bash', ['-c', ciStep(job, step).run as string], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, ...env, PATH: `${dir}:${process.env['PATH']}` },
    })
    return { status: r.status, calls: readFileSync(log, 'utf8'), out: r.stdout + r.stderr }
  }

  describe('crypto-tests runs the whole crate unless the detector said the crate is unchanged', () => {
    const cargo = (v: string): string => runStep('crypto-tests', 'Run tests', { CRYPTO_CRATE: v }, { cargo: 'exit 0' }).calls
    it('false -> only the envelope test, by name', () => {
      const calls = cargo('false')
      expect(calls.trim().split('\n')).toHaveLength(1)
      expect(calls).toContain('--features mobile --test envelope_aad_cross_platform')
    })
    it.each(['true', '', 'garbage', 'False', 'FALSE', ' false'])('%j -> every test, no --test filter', (v) => {
      const calls = cargo(v)
      expect(calls).toContain('test --manifest-path packages/crypto/Cargo.toml --features mobile')
      expect(calls).not.toContain('--test ')
    })
    it('the envelope target the narrowed run names exists, so a rename fails the step instead of running nothing', () => {
      expect(existsSync(join(ROOT, ENVELOPE_TEST))).toBe(true)
    })
  })

  describe('the ansible guards step excludes the deploy-config scope only on an explicit false', () => {
    const python = (v: string): string => runStep('ansible-validate', 'Run ansible guards (deploy/ansible/ci-guards/)', { DEPLOY_CONFIG: v }, { python3: 'exit 0' }).calls
    it('false -> --exclude-scope deploy-config', () => {
      expect(python('false')).toContain('run-ci-guards.py --exclude-scope deploy-config')
    })
    it.each(['true', '', 'garbage', 'False'])('%j -> every guard', (v) => {
      const calls = python(v)
      expect(calls).toContain('run-ci-guards.py')
      expect(calls).not.toContain('--exclude-scope')
    })
  })

  describe('the repo-tests step drops the scripts/ci tier only on an explicit false, and still refuses an empty run', () => {
    const bun = (v: string, body = 'echo "Ran 5 tests across 2 files. [1ms]"'): ReturnType<typeof runStep> =>
      runStep('repo-tests', 'Run repo-level bun tests', { CI_TOOLING: v }, { bun: body })
    it('false -> --tier=rest', () => {
      const r = bun('false')
      expect(r.status).toBe(0)
      expect(r.calls).toContain('test-repo.ts --tier=rest')
    })
    it.each(['true', '', 'garbage', 'False'])('%j -> --tier=all', (v) => {
      const r = bun(v)
      expect(r.status).toBe(0)
      expect(r.calls).toContain('test-repo.ts --tier=all')
    })
    it('a tier that collects no tests fails the step, narrowed or not', () => {
      expect(bun('false', 'echo "Ran 0 tests across 0 files."').status).not.toBe(0)
      expect(bun('true', 'echo nothing').status).not.toBe(0)
    })
  })
})

describe('required contexts: a legitimate skip passes the aggregate, a failure does not, nothing starts for a new reason (#3800)', () => {
  const wf = workflow()
  const text = read(CI)

  it.each([
    ['ansible-validate', "needs.changes.outputs.ansible == 'true' || needs.changes.outputs.backend == 'true'"],
    ['crypto-tests', "needs.changes.outputs.crypto == 'true'"],
    ['migration-drift', "needs.changes.outputs.backend == 'true'"],
    ['repo-tests', "needs.changes.outputs.docs_only != 'true' || needs.changes.outputs.site == 'true' || needs.changes.outputs.release_only == 'true'"],
  ])('%s still starts for its original reason, so the step flags only narrow inside it', (job, expected) => {
    expect(wf.jobs[job]?.if).toBe(expected)
    for (const f of STEP_FLAGS) expect(wf.jobs[job]?.if ?? '', `${job} must not start on ${f}`).not.toContain(f)
  })

  it('all four jobs are in ci-status needs and are checked individually', () => {
    const needs = wf.jobs['ci-status']?.needs as string[]
    for (const job of ['ansible-validate', 'crypto-tests', 'migration-drift', 'repo-tests']) {
      expect(needs, job).toContain(job)
      expect(text, job).toContain(`check_job "${job}" "\${{ needs.${job}.result }}"`)
    }
  })

  it('ci-status: skipped and success pass, failure is a verdict, anything else is no-verdict (red)', () => {
    const body = (wf.jobs['ci-status']?.steps[0]?.run as string)
    expect(body).toMatch(/success\|skipped\) ;;/)
    expect(body).toMatch(/failure\) FAILED=/)
    expect(body).toMatch(/\*\) NO_VERDICT=/)
    // a step skipped inside a job leaves the job `success`; nothing in ci-status reads step results
    expect(body).not.toMatch(/steps\./)
  })

  it('the step flags are not part of any job-level `if:` (a flag cannot make a job disappear from the aggregate)', () => {
    for (const [name, job] of Object.entries(wf.jobs)) {
      for (const f of STEP_FLAGS) expect(job.if ?? '', `${name}.if`).not.toContain(f)
    }
  })
})

describe('break-it: the guards go red when an input is dropped from the classifier (#3800)', () => {
  const migration = withoutText(tsInputs(MIGRATION_GATE_TESTS))
  const tooling = withoutText(tsInputs(ciToolingTests()))
  const crate = crateExternalInputs()
  const envelope = rustTargetReads(rustTargetSources(ENVELOPE_TEST))

  it('the un-mutated classifier reports nothing, so the failures below are the mutation\'s', async () => {
    expect(await uncovered(migration, 'migration_tooling')).toEqual([])
    expect(await uncovered(tooling, 'ci_tooling')).toEqual([])
    expect(await uncovered(crate, 'crypto_crate')).toEqual([])
    expect(await uncovered(envelope, 'crypto')).toEqual([])
  })

  it.each<[flag: string, varName: string, needle: string, mustReport: string]>([
    ['migration_tooling', 'MIGRATION_TOOLING_RE', 'drizzle/|', 'drizzle'],
    ['migration_tooling', 'MIGRATION_TOOLING_RE', '|apps/worker/db/', 'apps/worker/db'],
    ['migration_tooling', 'MIGRATION_TOOLING_RE', '|deploy/docker/docker-compose\\.dev\\.yml$', 'deploy/docker/docker-compose.dev.yml'],
    ['migration_tooling', 'MIGRATION_TOOLING_RE', '|deploy/ansible/roles/backup-postgres/', 'deploy/ansible/roles/backup-postgres/templates/backup-postgres.sh.j2'],
    ['migration_tooling', 'MIGRATION_TOOLING_RE', '|orchestrator/src/gh-pr-files\\.ts$', 'orchestrator/src/gh-pr-files.ts'],
    ['ci_tooling', 'CI_TOOLING_RE', '|apps/android/(app/build\\.gradle\\.kts|gradle/|gradle\\.properties|app/src/test/)', 'apps/android/app/build.gradle.kts'],
    ['ci_tooling', 'CI_TOOLING_RE', '|apps/android/(app/build\\.gradle\\.kts|gradle/|gradle\\.properties|app/src/test/)', 'apps/android/gradle.properties'],
    ['ci_tooling', 'CI_TOOLING_RE', '|\\.github/', '.github/workflows'],
    ['ci_tooling', 'CI_TOOLING_RE', '|apps/ios/scripts/ui-tests\\.py$', 'apps/ios/scripts/ui-tests.py'],
    ['ci_tooling', 'CI_TOOLING_RE', '|tests/orchestrator/helpers/github-expr\\.ts$', 'tests/orchestrator/helpers/github-expr.ts'],
    ['ci_tooling', 'CI_TOOLING_RE', '|packages/crypto/label-registry\\.wire\\.snapshot$', 'packages/crypto/label-registry.wire.snapshot'],
    ['ci_tooling', 'CI_TOOLING_RE', '|deploy/scripts/', 'deploy/scripts'],
    ['ci_tooling', 'CI_TOOLING_RE', '|deploy/docker/Dockerfile$', 'deploy/docker/Dockerfile'],
    ['ci_tooling', 'CI_TOOLING_RE', '|src/client/', 'src/client'],
    ['ci_tooling', 'CI_TOOLING_RE', '|Dockerfile\\.build$', 'Dockerfile.build'],
    ['ci_tooling', 'CI_TOOLING_RE', 'scripts/|', 'scripts'],
    ['ci_tooling', 'CI_TOOLING_RE', '|orchestrator/', 'orchestrator'],
    ['crypto_crate', 'CRYPTO_CRATE_RE', '|packages/protocol/payload-sizes\\.snapshot$', 'packages/protocol/payload-sizes.snapshot'],
    ['crypto_crate', 'CRYPTO_CRATE_RE', '|hub-chain-permissions', 'packages/protocol/hub-chain-permissions.json'],
    ['crypto', 'CRYPTO_RE', 'apps/worker/|', 'apps/worker'],
    ['crypto', 'CRYPTO_RE', 'apps/desktop/|', 'apps/desktop/src'],
    ['crypto', 'CRYPTO_RE', 'apps/ios/|', 'apps/ios/Sources'],
    ['crypto', 'CRYPTO_RE', 'apps/android/|', 'apps/android/app/src/main'],
  ])('%s: dropping %s from %s reports %s', async (flag, varName, needle, mustReport) => {
    const inputs = flag === 'migration_tooling' ? migration : flag === 'ci_tooling' ? tooling : flag === 'crypto' ? envelope : crate
    // Probe the named boundary even when another branch in the merge group introduces
    // its reader; otherwise this break-it case passes vacuously on main alone.
    const reported = (await uncovered([...inputs, { path: mustReport, via: 'the break-it boundary' }], flag, classifierWithout(varName, needle))).map((i) => i.path)
    expect(reported, `the derived guard did not notice ${needle} was dropped`).toContain(mustReport)
  })

  it('a dependency added to a check but not to its filter is caught', async () => {
    const grown: Input[] = [{ path: 'apps/worker/db/schema/users.ts', via: 'real' }, { path: 'brand-new-dir/x.ts', via: 'a hypothetical new input' }]
    expect((await uncovered(grown, 'migration_tooling')).map((i) => i.path)).toEqual(['brand-new-dir/x.ts'])
  })

  it('a consumer that reads a flag the detector does not emit is caught', () => {
    const bogus = read(CI).replace("needs.changes.outputs.deploy_config != 'false'", "needs.changes.outputs.deploy_confg != 'false'")
    const used = new Set([...bogus.matchAll(/needs\.changes\.outputs\.(\w+)/g)].map((m) => m[1] as string))
    const outputs = (parseYaml(bogus) as { jobs: { changes: { outputs: Record<string, string> } } }).jobs.changes.outputs
    expect([...used].filter((f) => !(f in outputs))).toEqual(['deploy_confg'])
  })
})

// ---------------------------------------------------------------------------
// #3888: `scripts/` is shared with every platform unless the classifier names a
// file. A named (carved-out) file must still schedule every job that runs it.
// The consumers are derived from the build (helpers/script-consumers.ts), and
// each one is judged by the job's and step's own `if:` — so this needs no table
// of which job reads which flag.
// ---------------------------------------------------------------------------

const PLATFORM_FLAGS = ['ios', 'android', 'desktop', 'backend', 'crypto'] as const

/** The two events CI runs on, as the `changes` job describes them. */
const EVENTS: readonly { event: string; revalidate: string; pr_gate: string }[] = [
  { event: 'pull_request', revalidate: 'false', pr_gate: 'true' },
  { event: 'merge_group', revalidate: 'true', pr_gate: 'false' },
]

/** Every flag on, the FULL tiers: what a job would do if nothing were filtered. */
function everythingOn(flags: Flags): Flags {
  return Object.fromEntries(Object.keys(flags).map((k) =>
    [k, k === 'docs_only' ? 'false' : k.endsWith('_tier') ? 'full' : 'true']))
}

/** A job or step `if:` as GitHub evaluates it on a run where nothing has failed. */
function runs(condition: string | undefined, flags: Flags, e: (typeof EVENTS)[number]): boolean {
  if (condition === undefined) return true
  const source = condition.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
    .replace(/\b(?:always|success)\(\)/g, 'true')
    .replace(/\b(?:failure|cancelled)\(\)/g, 'false')
  const outputs: Record<string, ExprValue> = {
    ...flags, revalidate: e.revalidate, pr_gate: e.pr_gate, release_only: 'false',
    ios_forced_full: '', android_forced_full: '', desktop_forced_full: '',
  }
  const needs = new Proxy({} as Record<string, ExprValue>, {
    get: (_t, job) => (job === 'changes' ? { result: 'success', outputs } : { result: 'success', outputs: {} }),
  })
  return truthy(evalExpression(source, { needs, github: { event_name: e.event } }))
}

/** Each file's classification, one classifier process per distinct file, run together. */
async function classifyEach(files: readonly string[], script = join(ROOT, SCRIPT)): Promise<Map<string, Flags>> {
  return new Map(await Promise.all([...new Set(files)].map(async (f) => [f, await classifyAsync([f], script)] as const)))
}

/** `<script>: <step>` for each consumption a change to the script would not schedule. */
async function unscheduled(consumptions: readonly JobConsumption[], script = join(ROOT, SCRIPT)): Promise<string[]> {
  const flagsFor = await classifyEach(consumptions.map((c) => c.script), script)
  const out = new Set<string>()
  for (const c of consumptions) {
    const flags = flagsFor.get(c.script) as Flags
    for (const e of EVENTS) {
      const all = everythingOn(flags)
      if (!runs(c.jobIf, all, e) || !runs(c.stepIf, all, e)) continue
      // A command that switches on a tier runs less below `full`, so the file
      // must earn the full tier: smoke does not promise to reach it.
      if (!runs(c.jobIf, flags, e) || !runs(c.stepIf, flags, e) || c.tiers.some((t) => flags[t] !== 'full')) out.add(`${c.script}: ${c.step} on ${e.event} (via ${c.via})`)
    }
  }
  return [...out].sort()
}

describe('a change to a script or composite action schedules every job that consumes it (#3888, #3891)', () => {
  const walker = makeConsumerWalker(ROOT, playwrightConfig)
  const consumed = walker.jobConsumptions()
  const consumersOf = (script: string): string[] => [...new Set(consumed.filter((c) => c.script === script).map((c) => c.job))]

  it('the derivation finds the real consumers — it is not vacuously empty', () => {
    // One per way a job can reach a script.
    expect(consumersOf('scripts/ci/playwright-deps.sh'), 'a run: step').toContain('e2e')
    expect(consumersOf('scripts/ci/bun-install-bounded.sh'), 'a composite action').toContain('site-tests')
    expect(consumersOf('scripts/check-migration-order.ts'), 'a `bun run` package script').toContain('migration-drift')
    expect(consumersOf('scripts/run-migrations.ts'), 'a reusable workflow and the script it runs').toContain('ios-e2e')
    expect(consumersOf('scripts/verify-runtime.ts'), 'the server image\'s COPY lines').toContain('production-smoke')
    expect(consumersOf('scripts/ci/gradle-resolution.patterns'), 'a data file beside a script').toContain('android-build-test')
    expect(consumersOf('scripts/ci/mac-rustup-init.pins'), 'an iOS gate script\'s data').toContain('ios-compile-check')
    expect(consumersOf('scripts/lib/migration-graph.ts'), 'a TypeScript import').toContain('migration-drift')
    expect(consumersOf('scripts/lib/worktree-db.sh'), 'a spec a Playwright project runs').toContain('desktop-e2e')
    expect(consumersOf('scripts/check-consumed-env.py'), 'a ci-guards manifest the guard runner lists').toContain('ansible-validate')
    expect(consumersOf('scripts/update-image-digests.sh'), 'a guard that only names it in a message does not run it').toEqual([])
    expect(consumersOf('.github/actions/bun-install/action.yml'), 'a composite action is itself consumed').toContain('site-tests')
    expect(consumersOf('.github/actions/mac-rust-toolchain/action.yml'), 'an action a reusable workflow uses').toContain('ios-e2e')
    expect(walker.treeConsumptions().map((c) => `${c.flag}:${c.script}`)).toEqual(expect.arrayContaining([
      'android:scripts/ci/gradle-resolve-connected-test.init.gradle.kts',
      'backend:scripts/bootstrap-admin.ts',
    ]))
  })

  it('EVERY job and step that consumes a script runs when that script changes', async () => {
    expect(await unscheduled(consumed), 'consumed scripts left unrouted — fix the SCRIPTS_*_RE groups in the classifier').toEqual([])
  })

  it('EVERY platform source tree that names a script gets that platform\'s flag', async () => {
    const named = walker.treeConsumptions()
    const flags = await classifyEach(named.map((c) => c.script))
    const missed = named
      .filter((c) => flags.get(c.script)?.[c.flag] !== 'true')
      .map((c) => `${c.script} does not set ${c.flag} (named by ${c.via})`)
    expect(missed).toEqual([])
  })

  it('main-canary runs when a script one of its jobs consumes changes', async () => {
    const flags = await classifyEach(walker.jobConsumptions('.github/workflows/main-canary.yml').map((c) => c.script))
    expect(flags.size, 'the derivation found nothing in main-canary').toBeGreaterThan(5)
    // The canary's `gate` job: any of these four scopes.
    const skipped = [...flags].filter(([, f]) => !['desktop', 'backend', 'android', 'ios'].some((k) => f[k] === 'true'))
    expect(skipped.map(([file]) => file)).toEqual([])
  })

  it.each([
    'scripts/fleet-triage.ts',
    'scripts/supervisors.sh',
    'scripts/docs-sweep/inventory.ts',
    'scripts/ci/audit-policy.test.ts',
    'scripts/release/notes-scope.ts',
    'scripts/test-ios.sh',
  ])('%s is tooling: orchestrator and ci_tooling, and no platform', (file) => {
    const out = classify([file])
    expect(Object.fromEntries(PLATFORM_FLAGS.map((k) => [k, out[k]]))).toEqual({
      ios: 'false', android: 'false', desktop: 'false', backend: 'false', crypto: 'false',
    })
    expect(out).toMatchObject({ ios_tier: 'none', orchestrator: 'true', ci_tooling: 'true' })
  })

  it.each([
    'scripts/a-new-script.sh',
    'scripts/lib/a-new-helper.ts',
    'scripts/ci/a-new-step.sh',
    'scripts/a-new-dir/tool.py',
  ])('%s is unclassified, so it still runs every platform', (file) => {
    const out = classify([file])
    for (const k of PLATFORM_FLAGS) expect(out[k], `${k} for ${file}`).toBe('true')
  })

  describe('the rail can fail', () => {
    // Each case judges only the consumptions of the one file it is about.
    const of = (script: string, all: readonly JobConsumption[] = consumed): JobConsumption[] =>
      all.filter((c) => c.script === script)

    /** ci.yml with a step running `script` added at the top of `job`. */
    const withConsumer = (job: string, script: string): JobConsumption[] => {
      const lines = read(CI).split('\n')
      const at = lines.indexOf(`  ${job}:`)
      expect(at, `job ${job}`).toBeGreaterThanOrEqual(0)
      const steps = lines.indexOf('    steps:', at)
      lines.splice(steps + 1, 0, `      - run: bash ${script}`)
      return makeConsumerWalker(ROOT, playwrightConfig, { [CI]: lines.join('\n') }).jobConsumptions()
    }

    it.each([
      ['android-build-test', 'scripts/supervisors.sh'],
      ['desktop-rust', 'scripts/test-ios.sh'],
      ['ios-compile-check', 'scripts/ci/gradle-retry.sh'],
      ['crypto-tests', 'scripts/db-migrate.sh'],
    ])('a job (%s) that starts running an unrouted script (%s) is reported', async (job, script) => {
      const reported = await unscheduled(of(script, withConsumer(job, script)))
      expect(reported.some((r) => r.startsWith(`${script}: ${job} >`)), reported.join('\n')).toBe(true)
    })

    /** `file`'s reports after `needle` is struck from the one line containing `marker`. */
    const reportedWithout = (marker: string, needle: string, file: string): Promise<string[]> => {
      const lines = read(SCRIPT).split('\n')
      const hits = lines.flatMap((l, n) => (l.includes(marker) && l.includes(needle) ? [n] : []))
      expect(hits, `one line has both ${marker} and ${needle}`).toHaveLength(1)
      lines[hits[0] as number] = (lines[hits[0] as number] as string).replace(needle, '')
      const path = join(tmpDir('scripts-guard-'), 'detect-changed-platforms.sh')
      writeFileSync(path, lines.join('\n'))
      return unscheduled(of(file), path)
    }

    // A name dropped from a group that is its file's only one falls back to the
    // shared set, which is safe. The losses that matter are a group that stops
    // setting its flag, and a flag one consumer alone needs.
    it.each([
      ['$SCRIPTS_ANDROID_RE', ' android=true;', 'scripts/ci/gradle-retry.sh'],
      ['$SCRIPTS_BACKEND_RE', ' backend=true;', 'scripts/check-migration-order.ts'],
      ['$SCRIPTS_ANSIBLE_RE', ' ansible=true;', 'scripts/ci/apt-install-bounded.sh'],
      ['$SCRIPTS_ANSIBLE_RE', ' ansible=true;', 'scripts/check-consumed-env.py'],
      ['SITE_RE=', 'bun-install-bounded|', 'scripts/ci/bun-install-bounded.sh'],
    ])('striking the flag from the %s line reports %s', async (marker, needle, script) => {
      const reported = await reportedWithout(marker, needle, script)
      expect(reported.some((r) => r.startsWith(`${script}:`)), reported.join('\n')).toBe(true)
    })

    // The identity rail spec reads these, and only the full `chromium` project
    // runs it: `backend` alone schedules the desktop jobs at the smoke tier.
    it.each([
      ['check-db-identity|', 'scripts/check-db-identity.ts'],
      ['test-backend-bdd|', 'scripts/test-backend-bdd.sh'],
      ['|lib/worktree-db', 'scripts/lib/worktree-db.sh'],
    ])('dropping %s from the desktop group reports %s', async (needle, script) => {
      const reported = await reportedWithout('SCRIPTS_DESKTOP_RE=', needle, script)
      expect(reported.some((r) => r.startsWith(`${script}: desktop-e2e >`)), reported.join('\n')).toBe(true)
    })

    it('a consumed script moved into the no-platform group is reported', async () => {
      const lines = read(SCRIPT).replace("SCRIPTS_NO_PLATFORM_RE='^scripts/(", "SCRIPTS_NO_PLATFORM_RE='^scripts/(run-migrations\\.ts$|")
      const path = join(tmpDir('scripts-guard-'), 'detect-changed-platforms.sh')
      writeFileSync(path, lines)
      expect(await unscheduled(of('scripts/run-migrations.ts'), path)).not.toEqual([])
    })
  })
})

// ---------------------------------------------------------------------------
// #3898: the consumer guard above reads specs, guard manifests, source trees and
// more. A change to any of them can change what consumes a script, so the guard
// has to run for it — or it goes red on a later, unrelated PR. The input list is
// what the walker actually opens, never a list kept here.
// ---------------------------------------------------------------------------

const GUARD_TEST = 'tests/orchestrator/ci-tooling-inputs.test.ts'

/** A `run:` that executes this file: by name, or as part of the whole wide project. */
const runsGuard = (run: string): boolean =>
  run.includes('vitest.orchestrator.config.ts') &&
  (run.includes(GUARD_TEST) || (/--project[= ]fleet-wide\b/.test(run) && !/\.test\.ts\b/.test(run)))

/** A path no rule names: the fewest flags a file that is not docs-only can set. */
const UNNAMED = 'a-new-dir/thing.xyz'

/**
 * The files whose change would not run the guard anywhere, on either event.
 *
 * A job `if:` here only gains by a flag being set, so what runs for UNNAMED runs
 * for every file that is not docs-exempt; only the exempt ones can set less, and
 * each of those is classified itself. The exemption is the classifier's own.
 */
async function unguarded(files: readonly string[], wf = workflow()): Promise<string[]> {
  const steps = Object.values(wf.jobs).flatMap((job) =>
    (job.steps ?? []).filter((s) => runsGuard(s.run ?? '')).map((s) => ({ jobIf: job.if, stepIf: s.if })))
  const exemption = /^DOCS_ONLY_EXEMPT_RE='([^']+)'$/m.exec(read(SCRIPT))?.[1]
  expect(exemption, 'the classifier no longer declares its docs exemption: this shortcut is unfounded').toBeDefined()
  const exempt = new RegExp(exemption as string)
  const flagsFor = await classifyEach([UNNAMED, ...files.filter((f) => exempt.test(f))])
  return files.filter((file) => EVENTS.some((e) => {
    const flags = flagsFor.get(exempt.test(file) ? file : UNNAMED) as Flags
    return !steps.some((s) => runs(s.jobIf, flags, e) && runs(s.stepIf, flags, e))
  }))
}

describe('the consumer guard runs for everything it derives consumers from (#3898)', () => {
  const walker = makeConsumerWalker(ROOT, playwrightConfig)
  walker.jobConsumptions()
  walker.jobConsumptions('.github/workflows/main-canary.yml')
  walker.treeConsumptions()
  const inputs = walker.inputs()

  it('a spec-only or guard-manifest-only change runs it', async () => {
    expect(await unguarded(['tests/a-new.spec.ts', 'deploy/ansible/ci-guards/a-new.toml'])).toEqual([])
  })

  it('every file the derivation opens runs it when changed', async () => {
    expect(inputs).toEqual(expect.arrayContaining([
      'tests/smoke.spec.ts', 'deploy/ansible/ci-guards/consumed-env.toml', 'playwright.config.ts', 'site/package.json',
    ]))
    expect(inputs.some((f) => f.startsWith('apps/android/')), 'platform source trees are inputs').toBe(true)
    expect(await unguarded(inputs), 'inputs of the consumer guard that no job runs it for').toEqual([])
  })

  it('a path nobody has classified runs it, and really is the floor: docs_only=false and no other flag', async () => {
    expect(await unguarded([UNNAMED, 'a-new-file'])).toEqual([])
    const flags = classify([UNNAMED])
    expect(Object.entries(flags).filter(([k, v]) => v === 'true' && k !== 'app')).toEqual([])
    expect(flags).toMatchObject({ docs_only: 'false' })
  })

  it('break-it: without the repo-tests step, a spec-only change is reported', async () => {
    const wf = workflow()
    const job = wf.jobs['repo-tests'] as Job
    job.steps = job.steps.filter((s) => !runsGuard(s.run ?? ''))
    expect(await unguarded(['tests/a-new.spec.ts'], wf)).toEqual(['tests/a-new.spec.ts'])
  })

  it('break-it: without the site term, a site-only input is reported', async () => {
    const wf = workflow()
    const job = wf.jobs['repo-tests'] as Job
    const term = " || needs.changes.outputs.site == 'true'"
    expect(job.if).toContain(term)
    job.if = (job.if as string).replace(term, '')
    expect(await unguarded(['site/package.json'], wf)).toEqual(['site/package.json'])
  })
})
