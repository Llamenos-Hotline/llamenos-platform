// @suite: repo
/**
 * The `lint` job of ci.yml, its two `run:` blocks executed against a real repository (#3730).
 *
 * The changed-file list travelled from the diff step to ESLint in one environment variable.
 * Linux limits one environment string to 128 KiB, so on a large enough change the step could
 * not start at all ("Argument list too long"): red, with nothing linted.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
// Without GIT_*: run from a git hook, an inherited GIT_DIR would aim the fixture at this repository.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

interface Step {
  id?: string
  name?: string
  if?: string
  env?: Record<string, string>
  run?: string
}

const workflow = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as { jobs: { lint: { steps: Step[] } } }
const steps = workflow.jobs.lint.steps
const diffStep = steps.find((s) => s.id === 'changed')
const eslintStep = steps.find((s) => s.run?.includes('bunx eslint'))

/** `${{ name }}` replaced from `values`; a name that is not given is empty, as on the runner. */
const expand = (text: string, values: Record<string, string>): string =>
  text.replace(/\$\{\{\s*([\w.-]+)\s*\}\}/g, (_match, name: string) => values[name] ?? '')

/** A `$GITHUB_OUTPUT` file: `name=value` lines and `name<<DELIMITER` blocks. */
function outputs(file: string): Record<string, string> {
  const out: Record<string, string> = {}
  const lines = readFileSync(file, 'utf8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const block = /^([\w-]+)<<(.+)$/.exec(lines[i])
    if (block) {
      const end = lines.indexOf(block[2], i + 1)
      out[block[1]] = lines.slice(i + 1, end).join('\n')
      i = end
      continue
    }
    const pair = /^([\w-]+)=(.*)$/.exec(lines[i])
    if (pair) out[pair[1]] = pair[2]
  }
  return out
}

/** Runs the job on a pull request adding `paths`; `linted` is what ESLint was given, or null when it was skipped. */
function lint(paths: readonly string[]): { linted: string[] | null } {
  const dir = mkdtempSync(join(tmpdir(), 'lint-job-'))
  dirs.push(dir)
  const [repo, bin, temp] = ['repo', 'bin', 'temp'].map((name) => join(dir, name))
  for (const d of [repo, bin, temp]) mkdirSync(d)
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const git = (...args: string[]): string => {
    const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: ENV, stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
    return r.stdout.toString().trim()
  }
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'base')
  const base = git('rev-parse', 'HEAD')
  for (const path of paths) write(join(repo, path), 'export {}\n')
  git('add', '.')
  git('commit', '-q', '-m', 'change')

  const log = join(dir, 'linted')
  write(join(bin, 'bunx'), `#!/usr/bin/env bash\n[[ "$1" == eslint ]] || exit 64\nshift\nprintf '%s\\n' "$@" >> '${log}'\n`)
  chmodSync(join(bin, 'bunx'), 0o755)

  const output = join(temp, 'output')
  writeFileSync(output, '')
  const event: Record<string, string> = {
    'github.event_name': 'pull_request',
    'github.event.pull_request.base.sha': base,
    'github.event.pull_request.head.sha': git('rev-parse', 'HEAD'),
  }
  const run = (step: Step, values: Record<string, string>): void => {
    const file = join(temp, 'step.sh')
    writeFileSync(file, expand(step.run ?? '', values))
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => [key, expand(value, values)]))
    // `bash -e {0}`, the runner's shell for a `run:` step.
    const r = Bun.spawnSync(['bash', '-e', file], {
      cwd: repo,
      env: { ...ENV, ...env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output, RUNNER_TEMP: temp },
      stderr: 'pipe',
    })
    if (r.exitCode !== 0) throw new Error(`${step.name}: exit ${r.exitCode}\n${r.stderr.toString()}`)
  }

  if (!diffStep || !eslintStep) throw new Error('the lint job no longer has its diff and ESLint steps')
  run(diffStep, event)
  const stepOutputs = Object.fromEntries(Object.entries(outputs(output)).map(([key, value]) => [`steps.changed.outputs.${key}`, value]))
  // The ESLint step's `if:`, which skips it when its output is empty.
  const guard = /^(steps\.changed\.outputs\.[\w-]+) != ''$/.exec(eslintStep.if ?? '')
  if (!guard) throw new Error(`unexpected ESLint step condition: ${eslintStep.if}`)
  if (!stepOutputs[guard[1]]) return { linted: null }
  run(eslintStep, { ...event, ...stepOutputs })
  return { linted: readFileSync(log, 'utf8').split('\n').filter(Boolean) }
}

describe('the lint job hands ESLint every changed file, however many there are', () => {
  test('4,000 changed files, far past one environment string, all reach ESLint with their names intact', () => {
    const paths = [
      'src/client/routes/users_.$pubkey.tsx',
      ...Array.from({ length: 4000 }, (_, i) => `apps/worker/services/a-large-generated-change-set/case-${String(i).padStart(5, '0')}.ts`),
    ]
    const { linted } = lint(paths)
    expect([...(linted ?? [])].sort()).toEqual([...paths].sort())
  })

  test('a change with nothing lintable skips ESLint rather than linting the whole repository', () => {
    expect(lint(['README.md', 'dist/bundle.ts']).linted).toBeNull()
  })
})
