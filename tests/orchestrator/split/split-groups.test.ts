import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { orchestratorConfig } from './config'
import { WIDE_TEST_FILES } from './groups'
import { NARROW_INPUTS, NARROW_UNTRACKED_INPUTS } from './narrow-inputs'
import { covered, gitCallsOf, ReadFence } from './read-fence'

/**
 * Rail for #3817: the orchestrator tests run in two groups, and the narrow one is
 * skipped when its inputs did not change. A skip is only sound if four things hold,
 * and none of them is trusted:
 *
 *   1. The groups PARTITION the suite. Run through `vitest list`, not read off the
 *      config: every test file is in exactly one group, and a file nobody classified
 *      is narrow, so it is fenced rather than dropped.
 *   2. The change flag covers every input the narrow group may read. The real
 *      classifier runs as a process on a probe under each declared input.
 *   3. What the narrow group actually reads is the declared set: the runtime fence
 *      (proved here by running it on probes that break it), plus the static import
 *      closure, which an `fs` hook cannot see because vite loads source in another
 *      process.
 *   4. The CI steps run the right group on the right flag, fail closed on a flag
 *      that is missing or garbage, and leave `backend-unit` exactly as required as
 *      before — a skipped STEP passes the job, only a skipped JOB needs a rail.
 *
 * Each section ends in a case that breaks the property and proves the check goes red.
 */

const ROOT = join(__dirname, '..', '..', '..')
const SCRIPT = '.github/scripts/detect-changed-platforms.sh'
const CI = '.github/workflows/ci.yml'
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

type Flags = Record<string, string>

function classify(files: string[], script = join(ROOT, SCRIPT)): Flags {
  const r = spawnSync('bash', [script], { input: files.join('\n'), encoding: 'utf8' })
  expect(r.status, `classifier failed: ${r.stderr}`).toBe(0)
  return Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split('=') as [string, string]))
}

/** A changed-file path that falls under a declared input (a directory input is probed with a file inside it). */
const probeOf = (input: string): string => (input.endsWith('/') ? `${input}__probe__.txt` : input)

/** The classifier with `needle` struck out of the `<varName>=` line only. */
function classifierWithout(varName: string, needle: string): string {
  const lines = read(SCRIPT).split('\n')
  const idx = lines.findIndex((l) => l.startsWith(`${varName}=`))
  expect(idx, `${varName} line exists`).toBeGreaterThanOrEqual(0)
  const line = lines[idx] as string
  expect(line, `${varName} contains ${needle}`).toContain(needle)
  lines[idx] = line.replace(needle, '')
  const path = join(mkdtempSync(join(tmpdir(), 'split-groups-')), 'detect-changed-platforms.sh')
  writeFileSync(path, lines.join('\n'))
  chmodSync(path, 0o755)
  return path
}

/** Declared inputs the classifier does not flag `orchestrator=true` for. */
function uncoveredInputs(script = join(ROOT, SCRIPT)): string[] {
  return NARROW_INPUTS.filter((i) => classify([probeOf(i)], script)['orchestrator'] !== 'true')
}

// ---------------------------------------------------------------------------
// 1. The groups partition the suite
// ---------------------------------------------------------------------------

/** Repo-relative modules a config would execute in vitest's main process. */
function relativeExecutionSpecifiers(source: string): string[] {
  const file = ts.createSourceFile('vitest.config.ts', source, ts.ScriptTarget.Latest, true)
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      specifiers.push(node.moduleReference.expression.text)
    } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteral(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      specifiers.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return specifiers.filter((s) => s.startsWith('.'))
}

describe('the trusted orchestrator config is self-contained (#3820)', () => {
  it('executes no repo-relative module outside the trusted root bytes', () => {
    expect(relativeExecutionSpecifiers(read('vitest.orchestrator.config.ts'))).toEqual([])
  })

  it('rejects static, re-exported and dynamic delegation to PR-controlled code', () => {
    const delegated = [
      "import './exit-hook.ts'",
      "export { default } from './tests/orchestrator/split/config.ts'",
      "await import('./tests/orchestrator/split/groups.ts')",
      "require('./forge.cjs')",
    ].join('\n')
    expect(relativeExecutionSpecifiers(delegated)).toEqual([
      './exit-hook.ts',
      './tests/orchestrator/split/config.ts',
      './tests/orchestrator/split/groups.ts',
      './forge.cjs',
    ])
  })
})

/**
 * The config under test, loaded from its module rather than from the root file:
 * `fleet/verify` installs the trusted base's `vitest.orchestrator.config.ts` over the
 * PR's, so for the PR that adds the projects the root file has none (see `config.ts`).
 * The root carries a self-contained copy for execution; CI's `--project` steps fail
 * loudly on a root config that lacks the projects.
 */
const CONFIG_MODULE = join(ROOT, 'tests/orchestrator/split/config.ts')
const ROOT_CONFIG = join(ROOT, 'vitest.orchestrator.config.ts')
const mirrorConfig = join(mkdtempSync(join(tmpdir(), 'split-config-')), 'vitest.config.mjs')
writeFileSync(mirrorConfig, `export { default } from ${JSON.stringify(CONFIG_MODULE)}\n`)
// A fleet run replaces the root with the trusted base's copy, which can predate
// the split. Everywhere else the executable root is the config under test.
const headDir = process.env.FLEET_CI_HEAD_DIR
const exportedHead = headDir !== undefined && resolve(headDir) === ROOT
const configForSplitAudit = (isExportedHead: boolean, rootConfig: string): string =>
  isExportedHead ? mirrorConfig : rootConfig
const configUnderTest = configForSplitAudit(exportedHead, ROOT_CONFIG)

/** A copy of the environment with the parent run's vitest state removed, so a spawned run is its own. */
function childEnv(dropPrefixes: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, VITE_CONFIG_NATIVE_IGNORE_WARNING: 'true' }
  for (const k of Object.keys(env)) if (dropPrefixes.some((p) => k.startsWith(p))) delete env[k]
  return env
}

function listedFiles(project?: string, config = configUnderTest): string[] {
  const args = [join(ROOT, 'node_modules/vitest/vitest.mjs'), 'list', '--root', ROOT, '--config', config, '--filesOnly', '--json']
  if (project) args.push('--project', project)
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env: childEnv(['VITEST']) })
  expect(r.status, r.stderr).toBe(0)
  return (JSON.parse(r.stdout) as { file: string }[]).map((e) => e.file.slice(ROOT.length + 1)).sort()
}

const expectedWideFiles = WIDE_TEST_FILES.map((f) => `tests/orchestrator/${f}`).sort()
function expectWideGroupMatchesManifest(config: string): void {
  expect(listedFiles('fleet-wide', config)).toEqual(expectedWideFiles)
}

interface ProjectConfig { test: { name: string; include?: string[]; exclude?: string[]; setupFiles?: string[] } }
const projectNamed = (name: string): ProjectConfig['test'] => {
  const projects = (orchestratorConfig.test?.projects ?? []) as ProjectConfig[]
  const found = projects.find((p) => p.test.name === name)
  expect(found, `the config has no project ${name}`).toBeDefined()
  return (found as ProjectConfig).test
}

describe('the two groups partition the orchestrator suite (#3817)', () => {
  const onDisk = (readdirSync(join(ROOT, 'tests/orchestrator'), { recursive: true }) as string[])
    .filter((f) => f.endsWith('.test.ts')).map((f) => `tests/orchestrator/${f}`).sort()
  const wide = listedFiles('fleet-wide')
  const narrow = listedFiles('fleet-narrow')
  const whole = listedFiles()

  it('every test file is in exactly one group, and a bare run is the whole suite', () => {
    expect(onDisk.length, 'no test files found — the rail would be vacuous').toBeGreaterThan(100)
    expect([...wide, ...narrow].sort()).toEqual(onDisk)
    expect(wide.filter((f) => narrow.includes(f))).toEqual([])
    // `bun run test:fleet` and `fleet/verify` give no --project, and must get both.
    expect(whole).toEqual(onDisk)
  })

  it('the wide group is exactly the files groups.ts names, each of which exists', () => {
    expectWideGroupMatchesManifest(configUnderTest)
    expect(new Set(WIDE_TEST_FILES).size, 'a file is named twice').toBe(WIDE_TEST_FILES.length)
    for (const f of WIDE_TEST_FILES) expect(onDisk, `${f} is named wide but does not exist`).toContain(`tests/orchestrator/${f}`)
  })

  it('a missing root entry fails the ordinary-CI assertion instead of selecting the mirror', () => {
    const omitted = WIDE_TEST_FILES[0] as string
    const entry = `  '${omitted}',\n`
    const rootConfigSource = read('vitest.orchestrator.config.ts')
    expect(rootConfigSource).toContain(entry)
    const driftedRoot = join(mkdtempSync(join(tmpdir(), 'split-root-drift-')), 'vitest.orchestrator.config.ts')
    const driftedSource = rootConfigSource
      .replace(entry, '')
      .replace("from 'vitest/config'", `from ${JSON.stringify(join(ROOT, 'node_modules/vitest/dist/config.js'))}`)
    writeFileSync(driftedRoot, driftedSource)

    const ordinaryConfig = configForSplitAudit(false, driftedRoot)
    expect(ordinaryConfig).toBe(driftedRoot)
    expect(listedFiles('fleet-wide', ordinaryConfig)).toEqual(
      listedFiles('fleet-wide', ROOT_CONFIG).filter((f) => f !== `tests/orchestrator/${omitted}`),
    )
    expect(() => expectWideGroupMatchesManifest(ordinaryConfig)).toThrowError()
  })

  it('runs the real-codegen integration test wide when its protocol inputs change', () => {
    const file = 'tests/orchestrator/review-generated-code.test.ts'
    expect(wide).toContain(file)
    expect(narrow).not.toContain(file)
    for (const input of ['packages/protocol/tools/codegen.ts', 'packages/protocol/schemas/notes.ts']) {
      const flags = classify([input])
      expect(flags['backend'], input).toBe('true')
      expect(flags['orchestrator'], input).toBe('false')
    }
  })

  it('a test file nobody classified is narrow, so it is fenced rather than dropped', () => {
    const newcomer = 'tests/orchestrator/a-brand-new-file.test.ts'
    expect(WIDE_TEST_FILES).not.toContain('a-brand-new-file.test.ts')
    expect(narrow.length + wide.length).toBe(onDisk.length)
    // The narrow project is "include everything, exclude the wide list".
    expect(projectNamed('fleet-narrow').include).toEqual(['tests/orchestrator/**/*.test.ts'])
    for (const f of WIDE_TEST_FILES) expect(projectNamed('fleet-narrow').exclude, f).toContain(`tests/orchestrator/${f}`)
    expect(narrow.includes(newcomer)).toBe(false) // it does not exist; the rule is what matters
  })

  it('only the narrow group carries the fence', () => {
    expect(projectNamed('fleet-narrow').setupFiles).toEqual(['./tests/orchestrator/split/read-fence.setup.ts'])
    expect(projectNamed('fleet-wide').setupFiles).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// 2. The change flag covers every declared input
// ---------------------------------------------------------------------------

describe('the `orchestrator` flag covers every input the narrow group may read (#3817)', () => {
  it('flags every declared input, run through the real classifier', () => {
    expect(NARROW_INPUTS.length, 'no inputs — the rail would be vacuous').toBeGreaterThan(20)
    expect(uncoveredInputs()).toEqual([])
  })

  it('flags the orchestrator itself and the agents, on top of the narrow inputs', () => {
    for (const f of ['orchestrator/src/tick.ts', 'tests/orchestrator/guards.test.ts', 'vitest.orchestrator.config.ts', '.claude/agents/fragments/infra-supervisor.md', '.github/workflows/new-workflow.yml']) {
      expect(classify([f])['orchestrator'], f).toBe('true')
    }
  })

  it.each([
    'apps/worker/routes/calls.ts',
    'apps/worker/db/schema/users.ts',
    'drizzle/migrations/20260101000000_x.sql',
    'deploy/ansible/site.yml',
    'packages/i18n/locales/de.json',
    'scripts/some-other-helper.sh',
    'docs/runbooks/a-runbook-no-test-reads.md',
    'src/client/lib/platform.ts',
  ])('does not flag %s — a change there cannot reach the narrow group', (f) => {
    expect(classify([f])['orchestrator']).toBe('false')
  })

  it('a backend-only change sets backend and not orchestrator: the wide group runs, the narrow group does not', () => {
    const flags = classify(['apps/worker/routes/calls.ts'])
    expect(flags['backend']).toBe('true')
    expect(flags['orchestrator']).toBe('false')
  })

  it('a change to a declared input sets orchestrator even when no backend file changed', () => {
    const flags = classify(['docs/runbooks/trust-signoff.md'])
    expect(flags['orchestrator']).toBe('true')
    expect(flags['backend']).toBe('false')
  })

  it('the gitignored inputs are really ignored — no diff can contain them, so the flag needs no entry', () => {
    const ignore = read('.gitignore').split('\n').map((l) => l.trim())
    for (const p of NARROW_UNTRACKED_INPUTS) expect(ignore, `${p} must be named in .gitignore`).toContain(p)
    for (const p of NARROW_UNTRACKED_INPUTS) expect(classify([`${p}__probe__.txt`])['orchestrator'], p).toBe('false')
  })

  describe('the rail can fail', () => {
    it('goes red when an input is dropped from the classifier', () => {
      const without = classifierWithout('ORCHESTRATOR_NARROW_INPUTS_RE', 'knope\\.toml$|')
      expect(uncoveredInputs(without)).toEqual(['knope.toml'])
    })
    it('goes red when a directory input loses its prefix', () => {
      const without = classifierWithout('ORCHESTRATOR_NARROW_INPUTS_RE', '\\.github/(workflows|scripts)/|')
      expect(uncoveredInputs(without)).toEqual(['.github/workflows/', '.github/scripts/'])
    })
  })
})

// ---------------------------------------------------------------------------
// 3a. The fence's own matching
// ---------------------------------------------------------------------------

describe('the read fence (#3817)', () => {
  const root = '/repo'
  const fence = (inputs: string[]): ReadFence => new ReadFence({ root, ownTrees: ['orchestrator/', 'tests/orchestrator/'], inputs })
  const bad = (f: ReadFence): string[] => f.violations.map((v) => `${v.kind} ${v.path}`)

  it('allows a declared file, a declared directory prefix and anything in the group\'s own trees', () => {
    const f = fence(['CODEOWNERS', '.github/workflows/'])
    f.check('t', 'content', '/repo/CODEOWNERS')
    f.check('t', 'content', '/repo/.github/workflows/ci.yml')
    f.check('t', 'listing', '/repo/.github/workflows')
    f.check('t', 'content', '/repo/orchestrator/src/tick.ts')
    f.check('t', 'listing', '/repo/tests/orchestrator')
    expect(bad(f)).toEqual([])
  })

  it('fails a read of anything undeclared, with its kind', () => {
    const f = fence(['CODEOWNERS'])
    f.check('fs.readFileSync', 'content', '/repo/apps/worker/app.ts')
    f.check('fs.existsSync', 'exists', '/repo/drizzle')
    f.check('fs.readdirSync', 'listing', '/repo/deploy/docker')
    expect(bad(f)).toEqual(['content apps/worker/app.ts', 'exists drizzle', 'listing deploy/docker'])
  })

  it('does not let an exact file entry cover a LISTING of its directory (a sibling can be added)', () => {
    expect(covered('scripts', 'listing', ['scripts/dev-bun.sh'])).toBe(false)
    expect(covered('scripts', 'listing', ['scripts/'])).toBe(true)
    // …but it does answer an existence question about the directory that holds it.
    expect(covered('scripts', 'exists', ['scripts/dev-bun.sh'])).toBe(true)
    expect(covered('scripts', 'content', ['scripts/dev-bun.sh'])).toBe(false)
  })

  it('does not treat a longer name as inside a declared tree', () => {
    expect(covered('.github/workflows-old/x.yml', 'content', ['.github/workflows/'])).toBe(false)
    expect(covered('CODEOWNERS.bak', 'content', ['CODEOWNERS'])).toBe(false)
  })

  it('ignores what is outside the repo and tool boilerplate at any depth', () => {
    const f = fence([])
    f.check('t', 'content', '/tmp/scratch/file')
    f.check('t', 'content', '/repo/node_modules/vitest/package.json')
    f.check('t', 'exists', '/repo/packages/protocol/node_modules/x')
    expect(bad(f)).toEqual([])
  })

  it('resolves a relative path against the current directory, where the read really lands', () => {
    const f = fence([])
    const before = process.cwd()
    process.chdir(tmpdir())
    try { f.check('t', 'content', 'relative-to-tmp.txt') } finally { process.chdir(before) }
    expect(bad(f), 'a read inside a scratch directory is not a repo read').toEqual([])
    f.check('t', 'content', 'knope.toml') // cwd is the repo root here
    expect(bad(new ReadFence({ root: ROOT, ownTrees: [], inputs: [] }))).toEqual([])
  })

  it('counts the explicit repo paths a child process is handed, but not its working directory', () => {
    const f = new ReadFence({ root: ROOT, ownTrees: ['tests/orchestrator/'], inputs: ['CODEOWNERS'] })
    f.checkSpawn('child_process.spawn', ROOT, ['bash', 'CODEOWNERS', '-c', 'echo a b', join(ROOT, 'knope.toml'), 'tests/orchestrator/guards.test.ts'])
    expect(bad(f)).toEqual(['content knope.toml'])
  })

  describe('git run in the repo is a tree read no declaration can cover (#3817)', () => {
    // `trackedFiles()` is `git ls-files` over the whole tracked tree: the fence cannot
    // see which paths git covered, so the only sound answer is that the test is wide.
    const spawn = (file: string, argv: string[], opts: { cwd?: string; shell?: boolean } = {}): string[] => {
      const f = new ReadFence({ root: ROOT, ownTrees: ['orchestrator/', 'tests/orchestrator/'], inputs: ['CODEOWNERS', '.github/'] })
      const shell = Boolean(opts.shell)
      const line = shell ? file.split(/\s+/) : [file]
      f.checkSpawn('child_process.test', opts.cwd ?? ROOT, [...line, ...argv], { program: file, argv, shell })
      return f.violations.map((v) => `${v.kind} ${v.path}`)
    }
    const scratch = mkdtempSync(join(tmpdir(), 'fence-git-'))

    it('fails `git ls-files`, however it is spawned, and even over declared paths', () => {
      expect(spawn('git', ['ls-files', '-z'])).toEqual(['tree git ls-files (in .)'])
      expect(spawn('git', ['ls-files', '-z', 'CODEOWNERS'])).toEqual(['tree git ls-files (in .)'])
      expect(spawn('git', ['ls-files'], { cwd: join(ROOT, 'apps') })).toEqual(['tree git ls-files (in apps)'])
      expect(spawn('git', ['-C', ROOT, 'diff', '--name-only'], { cwd: scratch })).toEqual(['tree git diff (in .)'])
      expect(spawn('git', [`--git-dir=${join(ROOT, '.git')}`, 'log'], { cwd: scratch })).toEqual(['tree git log (in .git)'])
      expect(spawn('git ls-files', [], { shell: true })).toEqual(['tree git ls-files (in .)'])
      expect(spawn('bash', ['-c', 'set -e\ncd x && git grep -n foo | head'])).toEqual(['tree git grep (in .)'])
      expect(spawn('sh', ['-c', 'echo $(git ls-files)'])).toEqual(['tree git ls-files (in .)'])
      expect(spawn('git', ['-c', 'core.quotepath=off', 'ls-files'])).toEqual(['tree git ls-files (in .)'])
    })

    it('does not fail git run in a scratch directory the test built', () => {
      expect(spawn('git', ['init', '-q'], { cwd: scratch })).toEqual([])
      expect(spawn('git', ['-C', scratch, 'commit', '-q', '-m', 'x'])).toEqual([])
      expect(spawn('git', ['init', '-q', '--bare', '-b', 'main', scratch])).toEqual([])
      expect(spawn('git', ['clone', '-q', scratch, join(scratch, 'copy')])).toEqual([])
      expect(spawn('git', ['clone', '-q', 'https://example.invalid/r.git', join(scratch, 'copy')])).toEqual([])
      expect(spawn('git', [`--git-dir=${scratch}`, 'merge-tree', '--write-tree', 'a', 'b'])).toEqual([])
      expect(spawn('bash', ['-c', `cd ${scratch} && git status`], { cwd: scratch })).toEqual([])
    })

    it('still fails what a scratch-looking call can reach in the repo', () => {
      // Copying FROM the repo reads it; a `--git-dir` that is not an object-store command leaves the work tree at the cwd.
      expect(spawn('git', ['clone', '-q', ROOT, join(scratch, 'copy')])).toEqual(['tree git clone (in .)'])
      expect(spawn('git', [`--git-dir=${scratch}`, 'status'])).toEqual(['tree git status (in .)'])
      expect(spawn('git', [`--git-dir=${scratch}`, '--work-tree', ROOT, 'status'], { cwd: scratch })).toEqual(['tree git status (in .)'])
    })

    it('does not mistake the word `git` in a script\'s text for a git run', () => {
      expect(spawn('bash', ['-c', 'echo "Push a git commit"\nprintf \'%s\' git'])).toEqual([])
      expect(gitCallsOf('bash', ['-c', 'echo git ls-files'], false, ROOT)).toEqual([])
      expect(gitCallsOf('node', ['git', 'ls-files'], false, ROOT)).toEqual([])
    })

    it('lets the repository metadata read through (`git remote`: .git/config, never a tracked file)', () => {
      expect(spawn('git', ['remote', 'get-url', 'origin'])).toEqual([])
    })

    it('never covers a tree read, whatever is declared', () => {
      expect(covered('', 'tree', [''])).toBe(false)
      expect(covered('CODEOWNERS', 'tree', ['CODEOWNERS', '.github/'])).toBe(false)
    })
  })
})

// ---------------------------------------------------------------------------
// 3b. The fence, run for real on probes that break it
// ---------------------------------------------------------------------------

describe('the read fence fails a narrow test that reads further, end to end (#3817)', () => {
  it('fails each probe that reads an undeclared path, and passes the ones that stay inside', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fence-probe-'))
    const probes: Record<string, string> = {
      'declared-file': `readFileSync(${JSON.stringify(join(ROOT, 'CODEOWNERS'))})`,
      'declared-listing': `readdirSync(${JSON.stringify(join(ROOT, '.github/scripts'))})`,
      'own-tree': `readFileSync(${JSON.stringify(join(ROOT, 'orchestrator/src/config.ts'))})`,
      'undeclared-file': `readFileSync(${JSON.stringify(join(ROOT, 'apps/worker/app.ts'))})`,
      'undeclared-listing': `readdirSync(${JSON.stringify(join(ROOT, 'scripts'))})`,
      'undeclared-exists': `existsSync(${JSON.stringify(join(ROOT, 'drizzle'))})`,
      'swallowed-by-try': `try { readFileSync(${JSON.stringify(join(ROOT, 'apps/worker/app.ts'))}) } catch {}`,
      // The whole-tree readers (#3817): git's output is invisible to an fs hook, so the fence
      // must refuse the spawn itself. `trackedFiles` is the helper five narrow tests used.
      'tracked-files-helper': `trackedFiles(${JSON.stringify(ROOT)})`,
      'git-ls-files': `execFileSync('git', ['ls-files', '-z'], { cwd: ${JSON.stringify(ROOT)} })`,
      'git-ls-files-shell-line': `execSync('git ls-files', { cwd: ${JSON.stringify(ROOT)} })`,
      'git-ls-files-bash-c': `spawnSync('bash', ['-c', 'cd ${ROOT} && git ls-files | head -1'], { cwd: ${JSON.stringify(ROOT)} })`,
      'git-in-scratch-repo': `{ const d = mkdtempSync(join(tmpdir(), 'probe-repo-')); execFileSync('git', ['init', '-q', d]); execFileSync('git', ['-C', d, 'status'], { cwd: ${JSON.stringify(ROOT)} }) }`,
    }
    for (const [name, body] of Object.entries(probes)) {
      writeFileSync(join(dir, `${name}.test.ts`), [
        "import { execFileSync, execSync, spawnSync } from 'node:child_process'",
        "import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'",
        "import { tmpdir } from 'node:os'",
        "import { join } from 'node:path'",
        `import { trackedFiles } from ${JSON.stringify(join(ROOT, 'tests/orchestrator/codeowners.ts'))}`,
        `void [existsSync, readdirSync, readFileSync, execFileSync, execSync, spawnSync, mkdtempSync, tmpdir, join, trackedFiles]`,
        `it('reads', () => { ${body} })`,
      ].join('\n') + '\n')
    }
    writeFileSync(join(dir, 'vitest.config.mjs'), `export default { test: { globals: true, include: ['*.test.ts'], setupFiles: [${JSON.stringify(join(ROOT, 'tests/orchestrator/split/read-fence.setup.ts'))}] } }\n`)
    const env = childEnv(['VITEST', 'FLEET_READ_FENCE'])
    const out = join(dir, 'result.json')
    spawnSync(process.execPath, [join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', '--root', dir, '--config', join(dir, 'vitest.config.mjs'), '--reporter=json', `--outputFile=${out}`], { cwd: dir, encoding: 'utf8', env })
    expect(existsSync(out), 'the probe run produced no report').toBe(true)
    const report = JSON.parse(readFileSync(out, 'utf8')) as { testResults: { name: string; status: string; message: string }[] }
    const byName = Object.fromEntries(report.testResults.map((r) => [r.name.split('/').pop()?.replace('.test.ts', ''), r]))
    expect(Object.keys(byName).sort()).toEqual(Object.keys(probes).sort())
    for (const ok of ['declared-file', 'declared-listing', 'own-tree', 'git-in-scratch-repo']) expect(byName[ok]?.status, ok).toBe('passed')
    const expectViolation = (name: string, text: string): void => {
      expect(byName[name]?.status, name).toBe('failed')
      expect(byName[name]?.message, name).toContain(text)
    }
    expectViolation('undeclared-file', 'content apps/worker/app.ts')
    expectViolation('undeclared-listing', 'listing scripts')
    expectViolation('undeclared-exists', 'exists drizzle')
    // The test caught the read itself: the fence still fails the file.
    expectViolation('swallowed-by-try', 'content apps/worker/app.ts')
    expectViolation('tracked-files-helper', 'tree git ls-files (in .)')
    expectViolation('git-ls-files', 'tree git ls-files (in .)')
    expectViolation('git-ls-files-shell-line', 'tree git ls-files (in .)')
    expectViolation('git-ls-files-bash-c', 'tree git ls-files (in .)')
  })
})

// ---------------------------------------------------------------------------
// 3c. The static import closure (what an fs hook in the worker cannot see)
// ---------------------------------------------------------------------------

/** Repo-relative source files outside `ownTrees` that `entries` import, transitively, by relative specifier. */
export function importClosureOutside(root: string, entries: string[], ownTrees: string[]): string[] {
  const seen = new Set<string>()
  const outside = new Set<string>()
  const stack = [...entries]
  const resolveSpec = (from: string, spec: string): string | undefined => {
    const base = resolve(dirname(join(root, from)), spec).slice(root.length + 1)
    // `./x.js` is `./x.ts` here; only probe what an import of that shape can mean.
    const candidates = [`${base.replace(/\.(js|ts)$/, '')}.ts`, ...(/\.[a-z]+$/.test(base) ? [base] : [`${base}/index.ts`])]
    return candidates.find((c) => existsSync(join(root, c)))
  }
  while (stack.length > 0) {
    const file = stack.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    if (!ownTrees.some((t) => file.startsWith(t))) outside.add(file)
    if (!/\.tsx?$/.test(file)) continue
    const text = readFileSync(join(root, file), 'utf8')
    for (const imp of ts.preProcessFile(text, true, true).importedFiles) {
      if (!imp.fileName.startsWith('.')) continue // a package or a node builtin: outside the repo's tracked inputs
      const next = resolveSpec(file, imp.fileName)
      if (next) stack.push(next)
    }
  }
  return [...outside].sort()
}

/**
 * Does this source import a `codeowners.ts` helper that runs `git ls-files` over the whole
 * tracked tree? Read off the syntax tree, so a mention in a comment or a string is not one.
 */
function importsWholeTreeReader(source: string): boolean {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true)
  return file.statements.some((st) =>
    ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && /(^|\/)codeowners(\.js|\.ts)?$/.test(st.moduleSpecifier.text) &&
    st.importClause?.namedBindings !== undefined && ts.isNamedImports(st.importClause.namedBindings) &&
    st.importClause.namedBindings.elements.some((e) => ['trackedFiles', 'trackedFilesUnder'].includes((e.propertyName ?? e.name).text)))
}

describe('the narrow group imports only declared source (#3817)', () => {
  const narrowTests = (readdirSync(join(ROOT, 'tests/orchestrator'), { recursive: true }) as string[])
    .filter((f) => f.endsWith('.test.ts') && !WIDE_TEST_FILES.includes(f)).map((f) => `tests/orchestrator/${f}`)
  const own = ['orchestrator/', 'tests/orchestrator/']

  it('every source file a narrow test imports, outside its own trees, is a declared input', () => {
    const outside = importClosureOutside(ROOT, narrowTests, own)
    expect(outside, 'the closure found nothing outside — the walk is broken').toContain('packages/protocol/tools/trust-snapshot.ts')
    const undeclared = outside.filter((f) => !covered(f, 'content', [...NARROW_INPUTS, ...NARROW_UNTRACKED_INPUTS]))
    expect(undeclared, 'declare it in narrow-inputs.ts and ORCHESTRATOR_NARROW_INPUTS_RE, or move the importing test to the wide group').toEqual([])
  })

  // The runtime fence refuses a `git` run in the repo, but only on a run that reaches it.
  // This is the same property read off the source, so a guard that is skipped, swallowed
  // or never executed (a `describe.skipIf`) still cannot leave a whole-tree reader narrow.
  it('no narrow test, or file it imports, calls the whole-tree readers of codeowners.ts', () => {
    // One walk over every narrow test: an offender is a narrow test or a helper one imports.
    const offenders = importClosureOutside(ROOT, narrowTests, [])
      .filter((f) => f !== 'tests/orchestrator/codeowners.ts' && importsWholeTreeReader(read(f)))
    expect(offenders, 'a test that lists the tracked tree is wide: add it to WIDE_TEST_FILES').toEqual([])
  })

  it('the tests that list the tracked tree are exactly the wide ones named for it', () => {
    const callers = (readdirSync(join(ROOT, 'tests/orchestrator')) as string[])
      .filter((f) => f.endsWith('.test.ts') && importsWholeTreeReader(read(`tests/orchestrator/${f}`)))
    expect(callers.length, 'the scan found no caller — the pattern is broken').toBeGreaterThanOrEqual(5)
    expect(callers.filter((f) => !WIDE_TEST_FILES.includes(f))).toEqual([])
  })

  describe('the rail can fail', () => {
    it('finds an import that walks out of the group, through a file the group owns', () => {
      const root = mkdtempSync(join(tmpdir(), 'closure-'))
      mkdirSync(join(root, 'tests/orchestrator'), { recursive: true })
      mkdirSync(join(root, 'orchestrator/src'), { recursive: true })
      mkdirSync(join(root, 'apps/worker/lib'), { recursive: true })
      writeFileSync(join(root, 'tests/orchestrator/a.test.ts'), "import { x } from '../../orchestrator/src/x.js'\n")
      writeFileSync(join(root, 'orchestrator/src/x.ts'), "export { y } from '../../apps/worker/lib/y.js'\n")
      writeFileSync(join(root, 'apps/worker/lib/y.ts'), "import 'node:fs'\nimport { z } from './z'\nexport const y = 1\n")
      writeFileSync(join(root, 'apps/worker/lib/z.ts'), 'export const z = 1\n')
      expect(importClosureOutside(root, ['tests/orchestrator/a.test.ts'], own)).toEqual(['apps/worker/lib/y.ts', 'apps/worker/lib/z.ts'])
    })

    it('finds a whole-tree reader a test reaches through a helper it imports', () => {
      const root = mkdtempSync(join(tmpdir(), 'closure-'))
      mkdirSync(join(root, 'tests/orchestrator'), { recursive: true })
      writeFileSync(join(root, 'tests/orchestrator/a.test.ts'), "import { all } from './helper.js'\n")
      writeFileSync(join(root, 'tests/orchestrator/helper.ts'), "import { trackedFiles } from './codeowners.js'\nexport const all = () => trackedFiles()\n")
      writeFileSync(join(root, 'tests/orchestrator/codeowners.ts'), 'export function trackedFiles() { return [] }\n')
      const hit = importClosureOutside(root, ['tests/orchestrator/a.test.ts'], []).filter((f) => f !== 'tests/orchestrator/codeowners.ts' && importsWholeTreeReader(readFileSync(join(root, f), 'utf8')))
      expect(hit).toEqual(['tests/orchestrator/helper.ts'])
    })
  })
})

// ---------------------------------------------------------------------------
// 4. The CI steps and the required contexts
// ---------------------------------------------------------------------------

interface Step { name?: string; if?: string; run?: string }
interface Job { if?: string; needs?: string | string[]; steps: Step[] }

describe('backend-unit runs the right group on the right flag (#3817)', () => {
  const workflow = parseYaml(read(CI)) as { jobs: Record<string, Job> }
  const job = workflow.jobs['backend-unit'] as Job
  const wideStep = job.steps.find((s) => s.run?.includes('--project fleet-wide'))
  const narrowStep = job.steps.find((s) => s.run?.includes('--project fleet-narrow'))

  it('runs the wide group on every run of the job, with no condition of its own', () => {
    expect(wideStep, 'no step runs --project fleet-wide').toBeDefined()
    expect(wideStep?.if).toBeUndefined()
    expect(wideStep?.run).toContain('--config vitest.orchestrator.config.ts')
  })

  it('runs the narrow group only when the orchestrator flag is not "false"', () => {
    expect(narrowStep, 'no step runs --project fleet-narrow').toBeDefined()
    expect(narrowStep?.if).toBe("needs.changes.outputs.orchestrator != 'false'")
    expect(narrowStep?.run).toContain('--config vitest.orchestrator.config.ts')
  })

  it.each([
    ['false', false],
    ['true', true],
    ['', true], // a flag renamed in the detector and not here
    ['garbage', true],
    [undefined, true], // the output is missing altogether
  ])('narrow-step condition for flag %j: runs=%s', (value, runs) => {
    // `needs.changes.outputs.orchestrator != 'false'` — an absent or empty output is not the string 'false'.
    expect((value ?? '') !== 'false').toBe(runs)
    expect(narrowStep?.if).not.toContain("== 'true'")
  })

  it('no step reads the orchestrator flag as == true — a skip is only ever the detector saying false', () => {
    for (const s of job.steps) if (s.if?.includes('outputs.orchestrator')) expect(s.if).toContain("!= 'false'")
  })

  it('the job itself still starts for backend OR orchestrator, and is still a required dependency', () => {
    expect(job.if).toBe("needs.changes.outputs.backend == 'true' || needs.changes.outputs.orchestrator == 'true'")
    const status = workflow.jobs['ci-status'] as Job
    expect(([] as string[]).concat(status.needs ?? [])).toContain('backend-unit')
  })

  it('a bare vitest run of the config is the whole suite: no step selects the groups any other way', () => {
    const runs = job.steps.map((s) => s.run ?? '').filter((r) => r.includes('vitest.orchestrator.config.ts'))
    expect(runs.length).toBe(2)
    for (const r of runs) expect(r).not.toMatch(/tests\/orchestrator\//) // no filename filter
  })

  describe('the rail can fail', () => {
    it('would notice a narrow step gated on == true', () => {
      expect("needs.changes.outputs.orchestrator == 'true'").not.toBe(narrowStep?.if)
      expect('').not.toBe(narrowStep?.if)
    })
  })
})
