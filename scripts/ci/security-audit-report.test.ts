// @suite: repo
// A red scheduled security scan must announce itself (#3587). This runs the reporter's own
// steps, taken from the workflow, against a `gh` that records what it was asked to do.
import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { evalTemplate, truthy } from '../../tests/orchestrator/helpers/github-expr'
import { cleanupTmpDirs, tmpDir } from '../../tests/helpers/tmp'

const ROOT = join(import.meta.dir, '..', '..')
interface Workflow {
  name: string
  on: { schedule?: unknown; workflow_run?: { workflows: string[] } }
  jobs: Record<string, { if: string; steps: { run?: string }[] }>
}
const workflow = (file: string): Workflow =>
  Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')) as Workflow
const reporter = workflow('security-audit-report.yml')

afterAll(cleanupTmpDirs)

const ISSUE_TITLE = '[scheduled] Security Audit is red on main'

interface GitHub {
  /** `message` of each failure annotation on the one failed job. */
  readonly annotations?: readonly string[]
  readonly open?: readonly { number: number; title: string }[]
  readonly body?: string
}

function run(job: 'report' | 'recover', github: GitHub): { calls: string; posted: string } {
  const dir = tmpDir('audit-report-')
  writeFileSync(
    join(dir, 'jobs.json'),
    JSON.stringify({ jobs: [{ id: 7, name: 'dependency-audit', conclusion: 'failure' }, { id: 8, name: 'cargo-deny', conclusion: 'success' }] }),
  )
  writeFileSync(
    join(dir, 'annotations.json'),
    JSON.stringify([
      ...(github.annotations ?? []).map((message) => ({ annotation_level: 'failure', message })),
      { annotation_level: 'warning', message: 'a warning is not a failure' },
    ]),
  )
  writeFileSync(join(dir, 'issues.json'), JSON.stringify(github.open ?? []))
  writeFileSync(join(dir, 'issue.json'), JSON.stringify({ body: github.body ?? '', comments: [] }))
  writeFileSync(
    join(dir, 'gh'),
    `#!/usr/bin/env bash
echo "$*" >> "$FIX/calls"
case "$*" in
  api*/jobs*) cat "$FIX/jobs.json" ;;
  api*/check-runs/7/annotations*) cat "$FIX/annotations.json" ;;
  "issue list"*) cat "$FIX/issues.json" ;;
  "issue view"*) cat "$FIX/issue.json" ;;
  "issue create"*|"issue comment"*)
    while [ $# -gt 1 ]; do [ "$1" = --body-file ] && cp "$2" "$FIX/posted"; shift; done ;;
  "issue close"*) ;;
  *) echo "unexpected gh call: $*" >&2; exit 1 ;;
esac
`,
  )
  chmodSync(join(dir, 'gh'), 0o755)
  const script = reporter.jobs[job]!.steps[0]!.run!
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      FIX: dir,
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      REPO: 'org/repo',
      WORKFLOW_NAME: 'Security Audit',
      RUN_ID: '1',
      RUN_URL: 'https://example.invalid/runs/1',
      SHA: 'abc123',
    },
  })
  expect(`${r.status}: ${r.stderr}`).toBe('0: ')
  const posted = join(dir, 'posted')
  return { calls: readFileSync(join(dir, 'calls'), 'utf8'), posted: existsSync(posted) ? readFileSync(posted, 'utf8') : '' }
}

const fires = (job: 'report' | 'recover', event: string, conclusion: string): boolean =>
  truthy(evalTemplate(reporter.jobs[job]!.if, { github: { event: { workflow_run: { event, conclusion } } } }) ?? null)

describe('a red scheduled run opens an issue', () => {
  test.each(['failure', 'cancelled', 'timed_out', 'startup_failure'])('the report job runs on a scheduled %s', (conclusion) => {
    expect(fires('report', 'schedule', conclusion)).toBe(true)
  })

  test('a push or pull_request run, and a green one, report nothing', () => {
    expect(fires('report', 'push', 'failure')).toBe(false)
    expect(fires('report', 'pull_request', 'failure')).toBe(false)
    expect(fires('report', 'schedule', 'success')).toBe(false)
    expect(fires('recover', 'schedule', 'success')).toBe(true)
    expect(fires('recover', 'push', 'success')).toBe(false)
  })

  // `workflow_run` matches by NAME: renaming a scan would silence its reports.
  test('every watched name is a real workflow with a schedule', () => {
    const scans = ['security-audit.yml', 'audit.yml'].map(workflow)
    expect(reporter.on.workflow_run?.workflows).toEqual(scans.map((w) => w.name))
    for (const scan of scans) expect(scan.on.schedule).toBeDefined()
  })

  test('with no open issue it creates one, naming the job and what it reported', () => {
    const { calls, posted } = run('report', { annotations: ['GHSA-aaaa-aaaa-aaaa blocks: @someone <b>'] })
    expect(calls).toContain(`issue create --repo org/repo --label ci --title ${ISSUE_TITLE}`)
    expect(posted).toContain('#### dependency-audit')
    expect(posted).toContain('    GHSA-aaaa-aaaa-aaaa blocks: @someone <b>') // indented: inert markdown
    expect(posted).not.toContain('cargo-deny')
    expect(posted).not.toContain('a warning is not a failure')
  })

  test('a failure list too long for an issue is cut, not dropped', () => {
    const { calls, posted } = run('report', { annotations: Array.from({ length: 40 }, (_, i) => `${i} ${'x'.repeat(4000)}`) })
    expect(calls).toContain('issue create')
    expect(posted.length).toBeLessThan(65_536) // GitHub's body limit
    expect(posted).toContain('<!-- scheduled-audit-signature:')
  })

  test('an unchanged failure adds no comment; a new one does', () => {
    const first = run('report', { annotations: ['one'] })
    const open = [{ number: 42, title: ISSUE_TITLE }]
    const same = run('report', { annotations: ['one'], open, body: first.posted })
    expect(same.calls).not.toMatch(/issue (create|comment)/)
    const changed = run('report', { annotations: ['one', 'two'], open, body: first.posted })
    expect(changed.calls).toContain('issue comment 42')
    expect(changed.calls).not.toContain('issue create')
  })

  test('another workflow’s open issue is not reused', () => {
    const { calls } = run('report', { open: [{ number: 9, title: '[scheduled] Dependency Audit (scheduled) is red on main' }] })
    expect(calls).toContain('issue create')
  })

  test('a green run closes this workflow’s issue and no other', () => {
    const { calls } = run('recover', { open: [{ number: 42, title: ISSUE_TITLE }, { number: 9, title: 'unrelated' }] })
    expect(calls).toContain('issue close 42')
    expect(calls).not.toContain('issue close 9')
  })
})
