// @suite: repo
// The nightly Android E2E run and its report (#3594).
//
// Two things can quietly make the nightly worthless, and both are checked here by running the
// real code, not by reading it:
//   1. it stops running what the merge queue runs (drift from ci.yml's android-e2e);
//   2. its report path is never exercised until the first red night, or calls a broken runner a
//      broken test. So simulated failure evidence goes through the shard's `record` step, and
//      its verdicts go through the reporter workflow's own `run:` block against a fake `gh`.
import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ANCHOR_STEP, CI_PATH, NIGHTLY_PATH, ROOT, render } from '../.github/scripts/gen-android-nightly'
import { tmpDir, cleanupTmpDirs } from './helpers/tmp'

afterAll(cleanupTmpDirs)

const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

interface Step {
  name?: string
  id?: string
  if?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
  env?: Record<string, string>
}
interface Job {
  name?: string
  needs?: unknown
  if?: string
  'runs-on'?: string
  uses?: string
  permissions?: Record<string, string>
  env?: Record<string, string>
  steps: Step[]
  [key: string]: unknown
}
interface Workflow {
  name: string
  on: Record<string, unknown>
  env?: Record<string, string>
  jobs: Record<string, Job>
}
const load = (rel: string): Workflow => Bun.YAML.parse(read(rel)) as Workflow

const CI = load(CI_PATH)
const NIGHTLY = load(NIGHTLY_PATH)
const REPORT = load('.github/workflows/android-nightly-report.yml')

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
function scratch(): string {
  const d = tmpDir('android-nightly-')
  dirs.push(d)
  return d
}
function put(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

describe('the nightly runs what the merge queue runs', () => {
  test('the committed workflow is the generator output (run: bun .github/scripts/gen-android-nightly.ts)', () => {
    expect(read(NIGHTLY_PATH)).toBe(render(read(CI_PATH)))
  })

  // Independent of the generator: a transformation bug cannot hide behind byte equality.
  test('job for job, the only differences are the full-tier overrides, gate, name, read-only cache and two added steps', () => {
    const { needs, if: gate, steps: ciSteps, env: ciEnv, 'timeout-minutes': ciTimeout, ...ciJob } = CI.jobs['android-e2e']
    const { name, needs: nightlyNeeds, steps: nightlySteps, env: nightlyEnv, 'timeout-minutes': nightlyTimeout, ...nightlyJob } = NIGHTLY.jobs['android-e2e']
    // The queue's job waits on `changes` and `backend-images`; the nightly has no classifier, only the image job.
    expect(nightlyNeeds).toBe('backend-images')
    expect(nightlyJob).toEqual(ciJob)
    expect(nightlyEnv).toEqual({ ...ciEnv, ANDROID_TIER: 'full' })
    expect(ciTimeout).toContain('android_tier')
    expect(nightlyTimeout).toBe(45)
    expect(gate).toBeDefined()
    expect(needs).toBeDefined()
    expect(name).toStartWith('nightly ')
    expect(NIGHTLY.env).toEqual(CI.env)
    expect(Object.keys(NIGHTLY.jobs)).toEqual(['backend-images', 'android-e2e'])

    const added = ['Record the shard verdict', 'Upload the shard verdict']
    const at = nightlySteps.findIndex((s) => s.name === added[0])
    expect(nightlySteps.slice(at, at + 3).map((s) => s.name)).toEqual([...added, ANCHOR_STEP])
    const kept = nightlySteps.filter((s) => !added.includes(s.name ?? ''))
    const readOnlyGradle = ciSteps.map((s) =>
      s.uses?.startsWith('gradle/actions/setup-gradle@') ? { ...s, with: { 'cache-read-only': true } } : s,
    )
    expect(kept).toEqual(readOnlyGradle)
  })

  test('the whole suite and the M1 probe gate: nothing is filtered, and the gate rides the same task', () => {
    const script = NIGHTLY.jobs['android-e2e'].steps.find((s) => s.name === 'Write emulator test script')!.run!
    expect(script).toContain('gradle-retry.sh connectedDebugAndroidTest --offline')
    expect(read('apps/android/app/build.gradle.kts')).toContain(
      'tasks.matching { it.name == "connectedDebugAndroidTest" }.configureEach { finalizedBy(m1ProbeGate) }',
    )
    // Nothing in the workflow narrows what runs: no job or step reads a changed-files flag.
    expect(read(NIGHTLY_PATH)).not.toContain('needs.changes')
  })

  test('a pin bump in ci.yml reaches the added upload step, so Dependabot does not trip the drift test', () => {
    const bumped = read(CI_PATH).replaceAll(/(actions\/upload-artifact@)[0-9a-f]{40}/g, `$1${'f'.repeat(40)}`)
    const pins = new Set([...render(bumped).matchAll(/actions\/upload-artifact@([0-9a-f]{40})/g)].map((m) => m[1]))
    expect([...pins]).toEqual(['f'.repeat(40)])
  })

  test('the ids the verdict step reads exist in the copied steps', () => {
    const steps = NIGHTLY.jobs['android-e2e'].steps
    const record = steps.find((s) => s.name === 'Record the shard verdict')!
    const referenced = Object.values(record.env!).flatMap((v) => [...v.matchAll(/steps\.([\w-]+)\./g)].map((m) => m[1]))
    expect(referenced.length).toBe(3)
    for (const id of referenced) expect(steps.some((s) => s.id === id)).toBe(true)
  })

  test('the report waits on this workflow by name, counts its shards and reads its runs', () => {
    expect((REPORT.on.workflow_run as { workflows: string[] }).workflows).toEqual([NIGHTLY.name])
    const step = REPORT.jobs.report.steps.find((s) => s.name === 'Open or update the nightly issue')!
    const matrix = (NIGHTLY.jobs['android-e2e'].strategy as { matrix: { shard: number[] } }).matrix.shard
    expect(Number(step.env!.SHARDS)).toBe(matrix.length)
    expect(step.run).toContain(`--workflow ${NIGHTLY_PATH.split('/').pop()} --event schedule`)
  })

  test('scheduled, hosted runners only, and no way to publish', () => {
    expect(NIGHTLY.on.schedule).toBeDefined()
    for (const wf of [NIGHTLY, REPORT]) {
      for (const [name, job] of Object.entries(wf.jobs)) {
        // The one job that is not a runner job: the nightly's call to the reusable image workflow
        // (#3797). It holds the only package write, and the shards below it only read.
        if (job.uses !== undefined) {
          expect([wf.name, name, job.uses]).toEqual([NIGHTLY.name, 'backend-images', './.github/workflows/backend-images.yml'])
          expect(job.permissions).toEqual({ contents: 'read', packages: 'write' })
          continue
        }
        expect(job['runs-on']).toBe('ubuntu-latest')
        for (const [scope, level] of Object.entries(job.permissions!)) {
          if (level === 'write') expect(`${wf.name}: ${scope}`).toBe('Android Nightly Report: issues')
        }
      }
    }
  })
})

// ─── Simulated failure evidence ──────────────────────────────

const junit = (cases: { feature: string; scenario: string; error?: string }[]): string =>
  `<testsuite>${cases
    .map((c) => `<testcase classname="${c.feature}" name="${c.scenario}">${c.error ? `<failure>${c.error}</failure>` : ''}</testcase>`)
    .join('')}</testsuite>`

const ASSERTION = 'java.lang.AssertionError: expected the note to be listed'
const UNREACHABLE = 'java.net.ConnectException: Failed to connect to /10.0.2.2:3000'

interface Evidence {
  outcome: 'success' | 'failure' | 'skipped'
  retryRequested?: boolean
  retryOutcome?: 'success' | 'failure' | 'skipped'
  /** The final attempt's evidence. `started: false` is an emulator that never came up. */
  started?: boolean
  log?: string
  results?: string
  probes?: Record<string, string>
}

/** Run the shard's `record` step on simulated evidence; returns the directory holding its verdict. */
function record(shard: number, ev: Evidence): { dir: string; verdict: { verdict: string; scenarios: string[]; probes: string[] } } {
  const root = scratch()
  const tmp = join(root, 'tmp')
  const build = join(root, 'build')
  const out = join(root, `android-nightly-verdict-shard-${shard}`)
  mkdirSync(tmp, { recursive: true })
  if (ev.started ?? true) put(join(tmp, 'android-e2e-script-started'), '')
  if (ev.log !== undefined) put(join(tmp, 'gradle-e2e.log'), ev.log)
  if (ev.results) put(join(build, 'outputs/androidTest-results/connected/TEST-device.xml'), ev.results)
  for (const [name, text] of Object.entries(ev.probes ?? {})) put(join(build, `reports/m1-probe/${name}.instrument.txt`), text)
  const r = Bun.spawnSync(['python3', join(ROOT, '.github/scripts/android-nightly-report.py'), 'record', out], {
    env: {
      PATH: process.env.PATH!,
      SHARD: String(shard),
      RUN_OUTCOME: ev.outcome,
      RETRY_REQUESTED: ev.retryRequested ? 'true' : '',
      RETRY_OUTCOME: ev.retryOutcome ?? 'skipped',
      ANDROID_BUILD_DIR: build,
      ANDROID_E2E_TMP: tmp,
      // Any URL that answers stands in for the live backend.
      BACKEND_LIVE_URL: `file://${join(ROOT, 'package.json')}`,
    },
  })
  expect(r.stderr.toString()).toBe('')
  expect(r.exitCode).toBe(0)
  return { dir: out, verdict: JSON.parse(readFileSync(join(out, 'verdict.json'), 'utf8')) }
}

const passed = (shard: number) => record(shard, { outcome: 'success' })
const regression = (shard: number) =>
  record(shard, {
    outcome: 'failure',
    log: 'Notes > a note is listed[emulator-5554 - 14] FAILED\n> Task :app:m1ProbeGate\nM1 probe FAIL notesCreate\nM1 probe FAIL +notesAfterRestart (not run: the flow it continues failed)\n> There were failing tests. See the report at: file:///x\n',
    results: junit([{ feature: 'Notes', scenario: 'a note is listed', error: ASSERTION }, { feature: 'Notes', scenario: 'fine' }]),
    probes: { notesCreate: `FAILURES!!!\n${ASSERTION}\n` },
  })
/** The emulator never booted, twice. */
const deadEmulator = (shard: number) =>
  record(shard, { outcome: 'failure', retryRequested: true, retryOutcome: 'failure', started: false })

describe('the shard verdict is the classifier\'s, and only a test or build failure is code', () => {
  test('a failing scenario and probe flow are `genuine`, with their names', () => {
    const { verdict } = regression(0)
    expect(verdict.verdict).toBe('genuine')
    expect(verdict.scenarios).toEqual(['Notes > a note is listed'])
    expect(verdict.probes).toEqual(['notesCreate', '+notesAfterRestart'])
  })

  test('an emulator that never came up on either attempt is not a test result', () => {
    const { verdict } = deadEmulator(0)
    expect(verdict.verdict).toBe('script-never-started')
    expect(verdict.scenarios).toEqual([])
  })

  test('every failure a connect failure to the host, backend live: infrastructure', () => {
    const { verdict } = record(0, {
      outcome: 'failure',
      retryRequested: true,
      retryOutcome: 'failure',
      log: 'Notes > a note is listed[emulator-5554 - 14] FAILED\n> There were failing tests. See the report at: file:///x\n',
      results: junit([{ feature: 'Notes', scenario: 'a note is listed', error: UNREACHABLE }]),
    })
    expect(verdict.verdict).toBe('infra')
  })

  test('a retry that passed, a retry never prepared, and a run that never reached the tests', () => {
    expect(record(0, { outcome: 'failure', retryRequested: true, retryOutcome: 'success' }).verdict.verdict).toBe('passed-after-infra-retry')
    expect(record(0, { outcome: 'failure', retryRequested: true, retryOutcome: 'skipped' }).verdict.verdict).toBe('infra')
    expect(record(0, { outcome: 'skipped' }).verdict.verdict).toBe('not-run')
    expect(record(0, { outcome: 'failure' }).verdict.verdict).toBe('unclassified')
  })
})

// ─── The reporter workflow's own run block, against a fake gh ─

const SHA = 'a'.repeat(40)
const GREEN_SHA = 'b'.repeat(40)

const FAKE_GH = `#!/usr/bin/env bash
# Records every call; answers reads from fixtures, applying the caller's own jq filter.
set -euo pipefail
printf '%s\\n' "$*" >> "$FIX/calls"
filter='' body_file='' title='' prev=''
for a in "$@"; do
  case "$prev" in -q|--jq) filter="$a" ;; --body-file) body_file="$a" ;; --title) title="$a" ;; esac
  prev="$a"
done
answer() { if [[ -n "$filter" ]]; then jq -r "$filter" "$1"; else cat "$1"; fi; }
case "$1 $2" in
  "run view") answer "$FIX/jobs.json" ;;
  "run list") answer "$FIX/runs.json" ;;
  "api repos/"*) answer "$FIX/compare.json" ;;
  "issue list") answer "$FIX/issues.json" ;;
  "issue view") answer "$FIX/issue.json" ;;
  "issue create"|"issue comment") cp "$body_file" "$FIX/written.md"; printf '%s' "$title" > "$FIX/title" ;;
  "issue edit") printf '%s' "$title" > "$FIX/retitled" ;;
  *) echo "fake gh: unexpected call: $*" >&2; exit 1 ;;
esac
`

interface Open {
  title: string
  body: string
}

function report(shards: { dir: string }[], jobs: { shard: number; conclusion: string; failedStep?: string }[], open?: Open) {
  const fix = scratch()
  const verdicts = join(fix, 'verdicts')
  mkdirSync(verdicts)
  for (const s of shards) put(join(verdicts, s.dir.split('/').pop()!, 'verdict.json'), readFileSync(join(s.dir, 'verdict.json'), 'utf8'))
  const json = (name: string, value: unknown) => writeFileSync(join(fix, name), JSON.stringify(value))
  json('jobs.json', {
    jobs: jobs.map((j) => ({
      name: `nightly android-e2e (${j.shard})`,
      conclusion: j.conclusion,
      steps: j.failedStep ? [{ name: j.failedStep, conclusion: 'failure' }] : [],
    })),
  })
  json('runs.json', [
    { databaseId: 2, conclusion: 'failure', createdAt: '2026-01-02T02:47:00Z', headSha: SHA },
    { databaseId: 1, conclusion: 'success', createdAt: '2026-01-01T02:47:00Z', headSha: GREEN_SHA },
  ])
  json('compare.json', { total_commits: 1, commits: [{ sha: SHA, commit: { message: 'fix(worker): change a route for `@types/node` and @someone\n\nbody' } }] })
  // The second entry is what GitHub's loose title search can return and the prefix filter must drop.
  json('issues.json', [{ number: 9, title: 'nightly android e2e is slow' }, ...(open ? [{ number: 7, title: open.title }] : [])])
  json('issue.json', { title: open?.title ?? '', body: open?.body ?? '', comments: [] })
  put(join(fix, 'bin/gh'), FAKE_GH)
  chmodSync(join(fix, 'bin/gh'), 0o755)

  const step = REPORT.jobs.report.steps.find((s) => s.name === 'Open or update the nightly issue')!
  const r = Bun.spawnSync(['bash', '-e', '-c', step.run!], {
    cwd: ROOT,
    env: {
      PATH: `${join(fix, 'bin')}:${process.env.PATH}`,
      // The step's own `mktemp` files belong to the fixture, not the host's /tmp (#3893).
      TMPDIR: fix,
      FIX: fix,
      REPO: 'owner/repo',
      SHA,
      RUN_ID: '2',
      RUN_URL: 'https://example.invalid/runs/2',
      VERDICTS: verdicts,
      SHARDS: step.env!.SHARDS,
      GITHUB_STEP_SUMMARY: join(fix, 'summary'),
    },
  })
  const text = (name: string) => (existsSync(join(fix, name)) ? readFileSync(join(fix, name), 'utf8') : '')
  expect(r.stderr.toString()).toBe('')
  expect(r.exitCode).toBe(0)
  const calls = text('calls').split('\n')
  return {
    out: r.stdout.toString(),
    body: text('written.md'),
    title: text('title'),
    retitled: text('retitled'),
    wrote: (verb: string) => calls.some((c) => c.startsWith(`issue ${verb}`)),
  }
}

const jobsFor = (failing: number[]) => [0, 1, 2, 3].map((shard) => ({ shard, conclusion: failing.includes(shard) ? 'failure' : 'success' }))

describe('the report: one tracking issue, honest about what failed', () => {
  const red = () => report([regression(0), passed(1), deadEmulator(2), passed(3)], jobsFor([0, 2]))

  test('a regression opens an issue naming the SHA, the flows, the scenarios and the commits', () => {
    const r = red()
    expect(r.wrote('create')).toBe(true)
    expect(r.title).toBe('[nightly-android-e2e] nightly Android E2E is red on main (since 2026-01-02)')
    expect(r.body).toContain(`**Commit:** \`${SHA}\``)
    expect(r.body).toContain('- `notesCreate`')
    expect(r.body).toContain('- `+notesAfterRestart`')
    expect(r.body).toContain('- `Notes > a note is listed`')
    // An @name in a commit subject must not notify anybody.
    expect(r.body).toContain('fix(worker): change a route for `@types/node` and `@someone`')
    expect(r.out).toContain('::error title=nightly Android E2E red')
    // The broken shard is listed as infrastructure, apart from the failures.
    expect(r.body).toMatch(/### Infrastructure[^\n]*\n- shard 2: `emulator-did-not-boot`/)
  })

  test('a flaky emulator alone never claims a code regression', () => {
    const r = report([passed(0), deadEmulator(1), passed(2), passed(3)], jobsFor([1]))
    expect(r.wrote('create')).toBe(true)
    expect(r.title).toBe(
      '[nightly-android-e2e] nightly Android E2E has no test verdict on main, no regression claimed (since 2026-01-02)',
    )
    expect(r.body).toContain('No regression is claimed')
    expect(r.body).not.toContain('Failing scenarios')
    expect(r.body).not.toContain('### Commits')
    expect(r.out).not.toContain('::error')
  })

  test('a shard that failed before the tests, and one that never reported, are named as having no verdict', () => {
    const jobs = [...jobsFor([]).slice(0, 2), { shard: 2, conclusion: 'failure', failedStep: 'Bootstrap backend' }, { shard: 3, conclusion: 'cancelled' }]
    const r = report([passed(0), passed(1), record(2, { outcome: 'skipped' })], jobs)
    expect(r.title).toContain('no test verdict')
    expect(r.body).toContain('- shard 2: failed step(s): `Bootstrap backend`')
    expect(r.body).toContain('- shard 3: job conclusion: `cancelled`')
  })

  test('an unchanged failing set adds nothing; a changed one comments on the same issue', () => {
    const first = red()
    const open = { title: first.title, body: first.body }
    const same = report([regression(0), passed(1), deadEmulator(2), passed(3)], jobsFor([0, 2]), open)
    expect(same.wrote('create')).toBe(false)
    expect(same.wrote('comment')).toBe(false)
    expect(same.out).toContain('Unchanged since the last report on #7')

    const changed = report([passed(0), regression(1), passed(2), deadEmulator(3)], jobsFor([1, 3]), { ...open, body: 'older\n<!-- android-nightly-signature:0123 -->' })
    expect(changed.wrote('create')).toBe(false)
    expect(changed.wrote('comment')).toBe(true)
    expect(changed.retitled).toBe('')
  })

  test('a regression retitles an issue opened for a missing verdict, and never the reverse', () => {
    const noVerdict = { title: '[nightly-android-e2e] nightly Android E2E has no test verdict on main, no regression claimed (since 2026-01-01)', body: '' }
    const up = report([regression(0), passed(1), passed(2), passed(3)], jobsFor([0]), noVerdict)
    expect(up.retitled).toContain('is red on main')

    const down = report([deadEmulator(0), passed(1), passed(2), passed(3)], jobsFor([0]), { title: '[nightly-android-e2e] nightly Android E2E is red on main (since 2026-01-01)', body: '' })
    expect(down.wrote('comment')).toBe(true)
    expect(down.retitled).toBe('')
  })

  test('test output cannot mention anyone or break out of its code span', () => {
    const r = report(
      [
        record(0, {
          outcome: 'failure',
          log: 'x[emulator] FAILED\n> There were failing tests. See the report at: file:///x\n',
          results: junit([{ feature: 'F', scenario: '@someone `x`', error: ASSERTION }]),
        }),
        passed(1),
        passed(2),
        passed(3),
      ],
      jobsFor([0]),
    )
    expect(r.body).toContain("- `F > @someone 'x'`")
  })
})
