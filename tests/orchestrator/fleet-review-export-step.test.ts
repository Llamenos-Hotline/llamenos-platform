import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'

afterAll(cleanupTmpDirs)

/**
 * Rail for fleet-review.yml's "Fetch the PR base and head, and export the
 * head as data" step: the reviewer reads the PR head as DATA, so the export
 * must carry no agent configuration (a planted CLAUDE.md, `.claude/`,
 * AGENTS.md, opencode config), no symlink out of the tree, and no `.git`
 * object database — and a survivor must fail the step with a reason, never
 * pass quietly.
 *
 * Functional, not a regex over the YAML: the step's ACTUAL `run:` script is
 * read with a YAML parser and run unmodified against a real fixture — a bare
 * `origin` holding a base commit on `main` and a head at
 * `refs/pull/<n>/head`, exactly the refs GitHub serves.
 */

const FLEET_REVIEW_YML = join(process.cwd(), '.github', 'workflows', 'fleet-review.yml')
const JOB = 'review'
const STEP_NAME = 'Fetch the PR base and head, and export the head as data'
const PR = '7'

interface WorkflowDoc { jobs: Record<string, { steps: { name?: string; run?: string }[] }> }

function exportStepScript(): string {
  const doc = parseYaml(readFileSync(FLEET_REVIEW_YML, 'utf8')) as WorkflowDoc
  const step = doc.jobs[JOB]?.steps.find((s) => s.name === STEP_NAME)
  if (typeof step?.run !== 'string') throw new Error(`no "${STEP_NAME}" step in job "${JOB}" — the parser must not pass vacuously`)
  return step.run
}

const PLANTED = ['CLAUDE.md', '.claude/settings.json', 'sub/AGENTS.md', 'sub/CONTEXT.md', 'opencode.json', '.opencode/x', '.agents/y']

let scratch: string
let checkout: string
let runnerTemp: string
let baseSha: string
let headSha: string

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()

beforeEach(() => {
  scratch = tmpDir('llamenos-fleet-review-export-')
  const origin = join(scratch, 'origin.git')
  const work = join(scratch, 'work')
  checkout = join(scratch, 'checkout')
  runnerTemp = join(scratch, 'runner-temp')
  mkdirSync(runnerTemp)
  git(scratch, 'init', '-q', '--bare', origin)
  git(scratch, 'init', '-q', '-b', 'main', work)
  writeFileSync(join(work, 'README.md'), 'base\n')
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'base')
  baseSha = git(work, 'rev-parse', 'HEAD')
  mkdirSync(join(work, 'src'))
  writeFileSync(join(work, 'src', 'ok.ts'), 'export const ok = 1\n')
  for (const f of PLANTED) {
    mkdirSync(join(work, f, '..'), { recursive: true })
    writeFileSync(join(work, f), 'planted instructions\n')
  }
  symlinkSync('/etc/passwd', join(work, 'src', 'escape'))
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'head')
  headSha = git(work, 'rev-parse', 'HEAD')
  git(work, 'push', '-q', origin, `${baseSha}:refs/heads/main`, `${headSha}:refs/pull/${PR}/head`)
  git(scratch, 'clone', '-q', '--branch', 'main', origin, checkout)
})

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function runStep(script: string): { status: number | null; output: string } {
  const path = join(scratch, 'step.sh')
  writeFileSync(path, script)
  const r = spawnSync('bash', ['-e', path], {
    cwd: checkout,
    encoding: 'utf8',
    env: { ...process.env, RUNNER_TEMP: runnerTemp, BASE_SHA: baseSha, HEAD_SHA: headSha, PR },
  })
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` }
}

describe('rail: the reviewer reads the PR head as data, with no agent configuration in it', () => {
  it('exports the head\'s ordinary files and strips every planted control file, symlink and .git', () => {
    const { status, output } = runStep(exportStepScript())
    expect(status, output).toBe(0)
    const head = join(runnerTemp, 'head')
    expect(readFileSync(join(head, 'src', 'ok.ts'), 'utf8')).toContain('ok = 1')
    expect(readFileSync(join(head, 'README.md'), 'utf8')).toBe('base\n')
    for (const f of [...PLANTED, 'src/escape', '.git']) expect(existsSync(join(head, f)), `${f} survived the export`).toBe(false)
  })

  it('MUTATION: without the strip, the survivor check fails the step and names what survived', () => {
    const script = exportStepScript()
    const strip = /^\s*find "\$RUNNER_TEMP\/head" -mindepth 1 "\$\{control\[@\]\}" -prune -exec rm -rf \{\} \+\n/m
    const mutated = script.replace(strip, '')
    expect(mutated, 'the strip line was not found — this mutation is vacuous').not.toBe(script)
    const { status, output } = runStep(mutated)
    expect(status).toBe(1)
    expect(output).toMatch(/::error::agent configuration or git metadata survived the export strip: \S+/)
  })

  it('MUTATION: a .git entry in the export fails the step with a reason', () => {
    const script = exportStepScript().replace(
      /(git archive "\$HEAD_SHA" \| tar -x -C "\$RUNNER_TEMP\/head"\n)/,
      '$1mkdir -p "$RUNNER_TEMP/head/.git"\n',
    )
    expect(script, 'the archive line was not found — this mutation is vacuous').toContain('head/.git"\n')
    const { status, output } = runStep(script)
    expect(status).toBe(1)
    expect(output).toContain('survived the export strip: .git')
  })
})
