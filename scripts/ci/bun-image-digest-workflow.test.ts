// @suite: repo
// bun-image-digest-check.yml's reporting contract (#3904).
//
// The steps' own `run:` scripts are extracted from the workflow and executed:
// the check step against a stub checker script (controlled stdout/stderr/exit
// code), the report step against a stub `gh` that records every call. The
// properties that matter:
//   - the report carries the checker's stderr, not only its stdout;
//   - a registry failure (exit 2) fails the run and files NO issue — an open
//     [bun-image-digest] issue must always mean "a pinned digest is stale";
//   - a stale verdict (exit 1) keeps the exact issue idempotency it had;
//   - permissions, concurrency and step conditions are unchanged.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

interface Step {
  name?: string
  id?: string
  run?: string
  if?: string
  'continue-on-error'?: boolean
}
interface Workflow {
  permissions: Record<string, unknown>
  concurrency: { group: string; 'cancel-in-progress': boolean }
  jobs: Record<string, { permissions: Record<string, string>; steps: Step[] }>
}

const WORKFLOW = join(import.meta.dir, '..', '..', '.github', 'workflows', 'bun-image-digest-check.yml')
const wf = Bun.YAML.parse(readFileSync(WORKFLOW, 'utf8')) as Workflow
const steps = wf.jobs.check.steps
const checkStep = steps.find((s) => s.id === 'check')!
const reportStep = steps.find((s) => s.name === 'Report a stale digest')!
const closeStep = steps.find((s) => s.name === 'Close the stale-digest issue when the pins are current')!

const CURRENT = '1'.repeat(64)
const STALE = '3'.repeat(64)
const STALE_REPORT = `::error::stale oven/bun image digest(s) for the pinned Bun 1.5.0\noven/bun:1.5.0 Dockerfile:1 pinned sha256:${STALE}, registry now sha256:${CURRENT}\n`
const REGISTRY_REPORT = '::error::registry unreachable: docker pull oven/bun:1.5.0 failed — no staleness verdict (#3904)\nError response from daemon: dial tcp: lookup registry-1.docker.io: no such host\n'

let dir: string
let runnerTemp: string
let fixture: string
let bin: string
let ghCalls: string

beforeEach(() => {
  dir = tmpDir('bun-digest-workflow-test-')
  runnerTemp = join(dir, 'runner-temp')
  fixture = join(dir, 'fixture')
  bin = join(dir, 'bin')
  ghCalls = join(dir, 'gh-calls')
  mkdirSync(runnerTemp, { recursive: true })
  mkdirSync(join(fixture, 'scripts', 'ci'), { recursive: true })
  mkdirSync(bin, { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function runStep(script: string, cwd: string): { code: number; out: string } {
  const r = spawnSync('bash', ['-c', script], {
    cwd,
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, REPO: 'o/r', RUN_URL: 'https://example.test/run/1', RUNNER_TEMP: runnerTemp },
  })
  return { code: r.status ?? -1, out: `${r.stdout}\n${r.stderr}` }
}

/** Stand in for scripts/ci/check-bun-image-digests.sh inside the fixture checkout. */
function stubChecker(body: string): void {
  const p = join(fixture, 'scripts', 'ci', 'check-bun-image-digests.sh')
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(p, 0o755)
}

/** A stub gh: list/view answer from canned files; create/comment/close are recorded with their body. */
function stubGh(listOut: string, viewOut: string): void {
  writeFileSync(join(dir, 'gh-list'), listOut)
  writeFileSync(join(dir, 'gh-view'), viewOut)
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
printf 'CALL %s\\n' "$*" >> "${ghCalls}"
case "$1/$2" in
  issue/list) cat "${join(dir, 'gh-list')}" ;;
  issue/view) cat "${join(dir, 'gh-view')}" ;;
  issue/create|issue/comment|issue/close)
    prev=""
    for a in "$@"; do
      if [ "$prev" = "--body-file" ]; then printf 'BODY %s\\n' "$(cat "$a")" >> "${ghCalls}"; fi
      prev="$a"
    done
    ;;
esac
exit 0
`,
  )
  chmodSync(join(bin, 'gh'), 0o755)
}

function writeReport(text: string): void {
  writeFileSync(join(runnerTemp, 'digest-report.txt'), text)
}
function writeExitCode(code: string): void {
  writeFileSync(join(runnerTemp, 'digest-exit-code'), `${code}\n`)
}
function calls(): string {
  return existsSync(ghCalls) ? readFileSync(ghCalls, 'utf8') : ''
}

describe('bun-image-digest-check.yml reporting (#3904)', () => {
  test('the check step tees stdout AND stderr into the report and passes the exit code through', () => {
    stubChecker('echo "pin report line"\necho "docker: registry unreachable" >&2\nexit 2')
    const { code } = runStep(checkStep.run!, fixture)
    expect(code).toBe(2)
    const report = readFileSync(join(runnerTemp, 'digest-report.txt'), 'utf8')
    expect(report).toContain('pin report line')
    expect(report).toContain('docker: registry unreachable')
    expect(readFileSync(join(runnerTemp, 'digest-exit-code'), 'utf8').trim()).toBe('2')
  })

  test('a green check passes through as success', () => {
    stubChecker('echo "oven/bun digests current"\nexit 0')
    const { code } = runStep(checkStep.run!, fixture)
    expect(code).toBe(0)
    expect(readFileSync(join(runnerTemp, 'digest-exit-code'), 'utf8').trim()).toBe('0')
  })

  test('a registry failure (exit 2) fails the run and files NO issue', () => {
    writeReport(REGISTRY_REPORT)
    writeExitCode('2')
    stubGh('', '')
    const { code, out } = runStep(reportStep.run!, fixture)
    expect(code).toBe(1)
    expect(out).toContain('no staleness verdict')
    expect(calls()).not.toContain('issue create')
    expect(calls()).not.toContain('issue comment')
  })

  test('a stale verdict (exit 1) files the issue with the report in its body', () => {
    writeReport(STALE_REPORT)
    writeExitCode('1')
    stubGh('', '')
    const { code } = runStep(reportStep.run!, fixture)
    expect(code).toBe(1) // the run itself is red too
    expect(calls()).toContain('issue create')
    expect(calls()).toContain('stale oven/bun image digest for the pinned Bun')
    expect(calls()).toContain(`sha256:${STALE}`)
    expect(calls()).toContain(`sha256:${CURRENT}`)
  })

  test('an unchanged stale set adds no comment (idempotency preserved)', () => {
    writeReport(STALE_REPORT)
    writeExitCode('1')
    stubGh('', '')
    runStep(reportStep.run!, fixture)
    const signature = calls().match(/<!-- bun-image-digest-signature: [0-9a-f]+ -->/)![0]
    // Second run: the issue is open and its last signature matches.
    writeFileSync(ghCalls, '')
    stubGh('7', signature)
    const { code, out } = runStep(reportStep.run!, fixture)
    expect(code).toBe(1)
    expect(out).toContain('not commenting again')
    expect(calls()).not.toContain('issue comment')
    expect(calls()).not.toContain('issue create')
  })

  test('a changed stale set comments on the open issue instead of opening a second', () => {
    writeReport(STALE_REPORT)
    writeExitCode('1')
    stubGh('7', '<!-- bun-image-digest-signature: deadbeef -->')
    const { code } = runStep(reportStep.run!, fixture)
    expect(code).toBe(1)
    expect(calls()).toContain('issue comment 7')
    expect(calls()).not.toContain('issue create')
  })

  test('permissions, concurrency and step conditions are unchanged', () => {
    expect(wf.permissions).toEqual({})
    expect(wf.concurrency).toEqual({ group: 'bun-image-digest-check', 'cancel-in-progress': false })
    expect(wf.jobs.check.permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(checkStep['continue-on-error']).toBe(true)
    expect(reportStep.if).toBe("steps.check.outcome == 'failure'")
    expect(closeStep.if).toBe("steps.check.outcome == 'success'")
  })
})
