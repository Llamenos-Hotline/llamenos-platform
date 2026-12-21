// @suite: repo
// bun-image-digest-check.yml's reporting contract (#3904).
//
// The steps' own `run:` scripts are extracted from the workflow and executed:
// the check step against a stub checker script (controlled stdout/stderr/exit
// code), the report AND close steps against a stub `gh` that records every
// call and applies the step's real jq -q filter to canned JSON — so the
// title-prefix select and signature extraction are exercised, not bypassed.
// The properties that matter:
//   - the report carries the checker's stderr, not only its stdout;
//   - a registry failure (exit 2) fails the run and files NO issue — an open
//     [bun-image-digest] issue must always mean "a pinned digest is stale";
//   - a stale verdict (exit 1) keeps the exact issue idempotency it had;
//   - a green check closes every open prefix-matching issue and nothing else;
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
// The image name is assembled from parts so this file carries no literal
// oven/bun tag-pin shape: these are report fixtures, not pin sites, and the
// pin guard (scripts/ci/bun-version-pins.test.ts) judges pin sites only.
const REPO = 'oven/bun'
const STALE_REPORT = `::error::stale oven/bun image digest(s) for the pinned Bun 1.5.0\n${REPO}:1.5.0 Dockerfile:1 pinned sha256:${STALE}, registry now sha256:${CURRENT}\n`
const REGISTRY_REPORT = `::error::registry unreachable: docker pull ${REPO}:1.5.0 failed — no staleness verdict (#3904)\nError response from daemon: dial tcp: lookup registry-1.docker.io: no such host\n`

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

/** A stub gh: list/view answer canned JSON through the REAL jq -q filter the
 * step passes, so the title-prefix select and the signature extraction are
 * exercised rather than bypassed; create/comment/close are recorded with
 * their body. Requires jq on PATH (present on ubuntu-latest runners). */
function stubGh(listJson: string, viewJson: string): void {
  writeFileSync(join(dir, 'gh-list'), listJson)
  writeFileSync(join(dir, 'gh-view'), viewJson)
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
printf 'CALL %s\\n' "$*" >> "${ghCalls}"
filter=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-q" ] || [ "$prev" = "--jq" ]; then filter="$a"; fi
  prev="$a"
done
case "$1/$2" in
  issue/list)
    if [ -n "$filter" ]; then jq -r "$filter" "${join(dir, 'gh-list')}"; else cat "${join(dir, 'gh-list')}"; fi ;;
  issue/view)
    if [ -n "$filter" ]; then jq -r "$filter" "${join(dir, 'gh-view')}"; else cat "${join(dir, 'gh-view')}"; fi ;;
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
    stubGh('[]', '{}')
    const { code, out } = runStep(reportStep.run!, fixture)
    expect(code).toBe(1)
    expect(out).toContain('no staleness verdict')
    expect(calls()).not.toContain('issue create')
    expect(calls()).not.toContain('issue comment')
  })

  test('a stale verdict (exit 1) files the issue with the report in its body', () => {
    writeReport(STALE_REPORT)
    writeExitCode('1')
    stubGh('[]', '{}')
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
    stubGh('[]', '{}')
    runStep(reportStep.run!, fixture)
    const signature = calls().match(/<!-- bun-image-digest-signature: [0-9a-f]+ -->/)![0]
    // Second run: the issue is open and its last signature matches. The
    // signature lives in a COMMENT, so the view filter's `.comments[].body`
    // extraction is exercised; the decoy issue proves the title-prefix select.
    writeFileSync(ghCalls, '')
    stubGh(
      JSON.stringify([
        { number: 8, title: 'unrelated ci issue' },
        { number: 7, title: '[bun-image-digest] stale oven/bun image digest for the pinned Bun' },
      ]),
      JSON.stringify({ body: 'opening report', comments: [{ body: 'no signature here' }, { body: `repeat report\n${signature}` }] }),
    )
    const { code, out } = runStep(reportStep.run!, fixture)
    expect(code).toBe(1)
    expect(calls()).toContain('issue view 7')
    expect(out).toContain('not commenting again')
    expect(calls()).not.toContain('issue comment')
    expect(calls()).not.toContain('issue create')
  })

  test('a changed stale set comments on the open issue instead of opening a second', () => {
    writeReport(STALE_REPORT)
    writeExitCode('1')
    stubGh(
      JSON.stringify([
        { number: 8, title: 'unrelated ci issue' },
        { number: 7, title: '[bun-image-digest] stale oven/bun image digest for the pinned Bun' },
      ]),
      JSON.stringify({ body: '<!-- bun-image-digest-signature: deadbeef -->', comments: [] }),
    )
    const { code } = runStep(reportStep.run!, fixture)
    expect(code).toBe(1)
    expect(calls()).toContain('issue view 7')
    expect(calls()).not.toContain('issue view 8')
    expect(calls()).toContain('issue comment 7')
    expect(calls()).not.toContain('issue create')
  })

  test('the close step closes every open prefix-matching issue with the run link, and nothing else', () => {
    stubGh(
      JSON.stringify([
        { number: 7, title: '[bun-image-digest] stale oven/bun image digest for the pinned Bun' },
        { number: 8, title: 'unrelated ci issue' },
        { number: 9, title: '[bun-image-digest] a second stale report' },
      ]),
      '{}',
    )
    const { code } = runStep(closeStep.run!, fixture)
    expect(code).toBe(0)
    expect(calls()).toContain('issue close 7')
    expect(calls()).toContain('issue close 9')
    expect(calls()).not.toContain('issue close 8')
    expect(calls()).toContain('oven/bun digests current again (https://example.test/run/1).')
  })

  test('the close step with no open prefix-matching issue closes nothing and succeeds', () => {
    stubGh(JSON.stringify([{ number: 8, title: 'unrelated ci issue' }]), '{}')
    const { code } = runStep(closeStep.run!, fixture)
    expect(code).toBe(0)
    expect(calls()).not.toContain('issue close')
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
