import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { parse as parseYaml } from 'yaml'

/**
 * #3799 — `main-canary.yml` used to run on EVERY push to `main` (325 runs in 30
 * days, ~54 runner-minutes each, 321 green), on trees the merge queue had just
 * passed with the same shards, holding the hosted-runner slots the queue's own
 * jobs wait for. It now runs on a four-hourly schedule (and on demand), repeats
 * every shard to hunt races, and skips a scheduled run when nothing the queue's
 * desktop scope covers changed since the last green canary.
 *
 * These rails pin the shape of that change so it cannot drift back:
 *   - the triggers: a schedule every four hours + workflow_dispatch, and NO
 *     push / pull_request / merge_group trigger of any kind;
 *   - the repeat count, and that the repeats are real (every pass runs even when
 *     an earlier one is red, and any red pass fails the shard);
 *   - the skip decision, run as the real script against a throwaway git repo
 *     and a stub `gh`, including that every undecidable case runs the canary;
 *   - the failure behaviour #2053 introduced: a red build/shard still opens or
 *     comments on ONE `[main-canary]` issue naming the commit range since the
 *     last green canary, a green run closes it, and the canary is still never a
 *     gate.
 */

const ROOT = join(__dirname, '..', '..')
const WORKFLOW = '.github/workflows/main-canary.yml'
const TEXT = readFileSync(join(ROOT, WORKFLOW), 'utf8')

interface Step { name?: string; id?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, unknown> }
interface Job {
  needs?: string | string[]
  if?: string
  steps?: Step[]
  env?: Record<string, string>
  strategy?: { 'fail-fast'?: boolean; matrix?: { shard?: number[] } }
  outputs?: Record<string, string>
  'timeout-minutes'?: number
  'continue-on-error'?: boolean | string
  permissions?: Record<string, string>
}
interface Workflow {
  on: Record<string, unknown>
  'run-name'?: string
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean }
  jobs: Record<string, Job>
}

const wf = parseYaml(TEXT) as Workflow
const needsOf = (job: Job): string[] => (job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs])
const stepNamed = (job: Job, re: RegExp): Step => {
  const s = (job.steps ?? []).find(x => re.test(x.name ?? ''))
  if (s === undefined) throw new Error(`no step matching ${re}`)
  return s
}

describe('main-canary triggers (#3799)', () => {
  it('runs on a schedule and on demand, and on nothing else', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['schedule', 'workflow_dispatch'])
  })

  it('is not wired to any push, pull-request, merge-queue or workflow-chained trigger', () => {
    for (const forbidden of ['push', 'pull_request', 'pull_request_target', 'merge_group', 'workflow_run', 'release']) {
      expect(wf.on, `${forbidden} must not trigger the canary`).not.toHaveProperty(forbidden)
    }
    // The old filter keys cannot reappear either, even under another trigger.
    expect(TEXT).not.toMatch(/^\s*paths-ignore:/m)
    expect(TEXT).not.toMatch(/^\s*branches:\s*\[main\]/m)
  })

  it('schedules exactly one cron, every four hours, off the top of the hour', () => {
    const schedule = wf.on.schedule as Array<{ cron: string }>
    expect(schedule).toHaveLength(1)
    const [minute, hour, dom, month, dow] = schedule[0]!.cron.trim().split(/\s+/)
    expect(hour).toBe('*/4')
    expect([dom, month, dow]).toEqual(['*', '*', '*'])
    // GitHub delays and drops :00 schedules under load; a fixed odd minute is the documented mitigation.
    expect(minute).toMatch(/^\d+$/)
    expect(minute).not.toBe('0')
  })

  it('names each run by what started it and which commit it tested', () => {
    expect(wf['run-name']).toBeDefined()
    expect(wf['run-name']).toContain('github.event_name')
    expect(wf['run-name']).toContain('github.sha')
  })

  it('still never cancels a canary in flight (a cancelled canary is a missing verdict)', () => {
    expect(wf.concurrency?.group).toBe('main-canary')
    expect(wf.concurrency?.['cancel-in-progress']).toBe(false)
  })
})

describe('main-canary shards and repeats (#3799)', () => {
  const e2e = wf.jobs.e2e!

  it('still fans out the same four shards and lets every shard report', () => {
    expect(e2e.strategy?.matrix?.shard).toEqual([1, 2, 3, 4])
    expect(e2e.strategy?.['fail-fast']).toBe(false)
  })

  it('repeats the run twice, declared once as data', () => {
    const run = stepNamed(e2e, /Run E2E tests/)
    expect(run.env?.CANARY_REPEATS).toBe('2')
    expect(run.run).toContain('CANARY_REPEATS')
  })

  it('has a timeout that fits two passes of a shard', () => {
    expect(e2e['timeout-minutes']).toBeGreaterThanOrEqual(60)
  })

  it('never makes a red shard green', () => {
    for (const [id, job] of Object.entries(wf.jobs)) {
      expect(job['continue-on-error'], `${id} must not swallow failures`).toBeUndefined()
    }
    expect(TEXT).not.toMatch(/--retries/)
  })

  // Runs the REAL step script with a stub `bunx` that records each invocation
  // and fails the passes named in FAIL_PASSES. This is what proves the repeats
  // are repeats and that a red pass is not forgotten by a later green one.
  function runShard(failPasses: number[]): { status: number | null; calls: string[]; out: string } {
    const dir = mkdtempSync(join(tmpdir(), 'canary-shard-'))
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const log = join(dir, 'calls.log')
    writeFileSync(
      join(bin, 'bunx'),
      '#!/usr/bin/env bash\n' +
        'n=$(( $(wc -l < "$CALLS_LOG" 2>/dev/null || echo 0) + 1 ))\n' +
        'echo "$*" >> "$CALLS_LOG"\n' +
        'for f in $FAIL_PASSES; do [ "$f" = "$n" ] && exit 1; done\n' +
        'exit 0\n',
    )
    chmodSync(join(bin, 'bunx'), 0o755)
    const step = stepNamed(e2e, /Run E2E tests/)
    const script = (step.run ?? '').replaceAll('${{ matrix.shard }}', '3').replaceAll('${{ strategy.job-total }}', '4')
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        CALLS_LOG: log,
        FAIL_PASSES: failPasses.join(' '),
        CANARY_REPEATS: step.env?.CANARY_REPEATS ?? '',
      },
      encoding: 'utf8',
    })
    let calls: string[] = []
    try { calls = readFileSync(log, 'utf8').split('\n').filter(Boolean) } catch { /* never called */ }
    return { status: r.status, calls, out: r.stdout + r.stderr }
  }

  it('runs the queue shard command exactly twice when everything is green', () => {
    const r = runShard([])
    expect(r.status, r.out).toBe(0)
    expect(r.calls).toHaveLength(2)
    // Same command and flags as ci.yml's `e2e` shard; only the per-pass output directory is added so pass 2
    // cannot clean away the traces of pass 1's failures.
    r.calls.forEach((c, i) => expect(c).toBe(`playwright test --project=bootstrap --project=bdd --shard=3/4 --workers=1 --output=test-results/pass-${i + 1}`))
  })

  it('still runs the second pass when the first is red, and fails the shard', () => {
    const r = runShard([1])
    expect(r.calls).toHaveLength(2)
    expect(r.status, r.out).not.toBe(0)
  })

  it('fails the shard when only the second pass is red', () => {
    const r = runShard([2])
    expect(r.calls).toHaveLength(2)
    expect(r.status, r.out).not.toBe(0)
  })
})

describe('main-canary skip decision (#3799)', () => {
  const gate = wf.jobs.gate

  it('has a gate job whose output decides whether anything runs', () => {
    expect(gate).toBeDefined()
    expect(gate!.outputs).toHaveProperty('run')
  })

  it('makes build and report/recover follow the gate', () => {
    expect(needsOf(wf.jobs.build!)).toContain('gate')
    expect(wf.jobs.build!.if).toContain("needs.gate.outputs.run == 'true'")
    expect(needsOf(wf.jobs.e2e!)).toContain('build')
    expect(needsOf(wf.jobs.report!)).toContain('gate')
  })

  /** Runs the real gate script in a throwaway repo with a stub `gh`. */
  function decide(opts: {
    event: 'schedule' | 'workflow_dispatch'
    green: 'none' | 'head' | 'first' | 'unknown-sha' | 'gh-error'
    changed: string[]
  }): { run: string; out: string; status: number | null } {
    const dir = mkdtempSync(join(tmpdir(), 'canary-gate-'))
    const git = (...a: string[]) => {
      const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
      if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    git('init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'README.md'), 'base\n')
    git('add', '.')
    git('commit', '-q', '-m', 'base')
    const first = git('rev-parse', 'HEAD')
    for (const f of opts.changed) {
      mkdirSync(join(dir, f, '..'), { recursive: true })
      writeFileSync(join(dir, f), 'changed\n')
    }
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', 'change')
    const head = git('rev-parse', 'HEAD')
    mkdirSync(join(dir, '.github'), { recursive: true })
    symlinkSync(join(ROOT, '.github/scripts'), join(dir, '.github/scripts'))

    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const greenSha = { none: '', head, first, 'unknown-sha': 'f'.repeat(40), 'gh-error': '' }[opts.green]
    writeFileSync(
      join(bin, 'gh'),
      opts.green === 'gh-error' ? '#!/usr/bin/env bash\necho "HTTP 502" >&2\nexit 1\n' : `#!/usr/bin/env bash\necho '${greenSha}'\n`,
    )
    chmodSync(join(bin, 'gh'), 0o755)
    const out = join(dir, 'gh-output')
    writeFileSync(out, '')

    const step = (gate!.steps ?? []).find(s => typeof s.run === 'string' && /detect-changed-platforms/.test(s.run))
    if (step === undefined) throw new Error('the gate has no step calling detect-changed-platforms.sh')
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run!], {
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: dir,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        GH_TOKEN: 'x',
        REPO: 'o/r',
        SHA: head,
        EVENT_NAME: opts.event,
      },
      encoding: 'utf8',
    })
    const emitted = readFileSync(out, 'utf8').split('\n').find(l => l.startsWith('run=')) ?? ''
    return { run: emitted.slice('run='.length), out: r.stdout + r.stderr, status: r.status }
  }

  it('always runs when dispatched by hand, however little changed', () => {
    expect(decide({ event: 'workflow_dispatch', green: 'head', changed: [] }).run).toBe('true')
  })

  it('skips a scheduled run when main has not moved since the last green canary', () => {
    const d = decide({ event: 'schedule', green: 'head', changed: ['docs/a.md'] })
    expect(d.status, d.out).toBe(0)
    expect(d.run).toBe('false')
  })

  it('skips when everything since the last green canary is outside every client/backend scope', () => {
    const d = decide({ event: 'schedule', green: 'first', changed: ['docs/a.md', 'site/src/p.astro'] })
    expect(d.status, d.out).toBe(0)
    expect(d.run).toBe('false')
  })

  it('runs when an iOS file changed since the last green canary', () => {
    expect(decide({ event: 'schedule', green: 'first', changed: ['apps/ios/Sources/A.swift'] }).run).toBe('true')
  })

  it('runs when an Android file changed since the last green canary', () => {
    expect(decide({ event: 'schedule', green: 'first', changed: ['apps/android/app/src/main/A.kt'] }).run).toBe('true')
  })

  it('skips CI-tooling-only changes the queue desktop scope skips (the old paths-ignore ran these)', () => {
    const d = decide({ event: 'schedule', green: 'first', changed: ['orchestrator/src/x.ts', 'tests/orchestrator/x.test.ts', '.github/workflows/main-canary.yml'] })
    expect(d.status, d.out).toBe(0)
    expect(d.run).toBe('false')
  })

  it('runs when a backend file changed since the last green canary', () => {
    const d = decide({ event: 'schedule', green: 'first', changed: ['docs/a.md', 'apps/worker/routes/x.ts'] })
    expect(d.status, d.out).toBe(0)
    expect(d.run).toBe('true')
  })

  it('runs when a desktop file changed since the last green canary', () => {
    expect(decide({ event: 'schedule', green: 'first', changed: ['src/client/lib/x.ts'] }).run).toBe('true')
  })

  it('runs when there has never been a green canary', () => {
    expect(decide({ event: 'schedule', green: 'none', changed: ['docs/a.md'] }).run).toBe('true')
  })

  it('runs when the last green canary commit cannot be found (never narrows by accident)', () => {
    expect(decide({ event: 'schedule', green: 'unknown-sha', changed: ['docs/a.md'] }).run).toBe('true')
  })

  it('runs when the run history cannot be read', () => {
    const d = decide({ event: 'schedule', green: 'gh-error', changed: ['docs/a.md'] })
    expect(d.status, d.out).toBe(0)
    expect(d.run).toBe('true')
  })
})

describe('main-canary failure reporting is preserved (#3799)', () => {
  const report = wf.jobs.report!
  const recover = wf.jobs.recover!
  const reportScript = (report.steps ?? []).map(s => s.run ?? '').join('\n')

  it('reports when the build or any shard failed, and only then (a cancel is not a verdict)', () => {
    expect(needsOf(report)).toEqual(expect.arrayContaining(['build', 'e2e']))
    expect(report.if).toContain("needs.build.result == 'failure'")
    expect(report.if).toContain("needs.e2e.result == 'failure'")
    expect(report.if).not.toContain('cancelled')
  })

  it('bounds the suspect range by the last GREEN canary run, not by one push', () => {
    expect(reportScript).toContain('--workflow main-canary.yml')
    expect(reportScript).toContain('--status success')
    expect(reportScript).toMatch(/compare\/\$LOWER\.\.\.\$SHA/)
    expect(reportScript).toContain('since the last green canary')
  })

  it('names the PR behind each suspect commit', () => {
    expect(reportScript).toMatch(/commits\/\$sha\/pulls/)
  })

  it('no longer depends on a push event payload', () => {
    expect(TEXT).not.toContain('github.event.before')
  })

  it('records the verdict and opens or updates ONE labelled `[main-canary]` issue through the shared state script', () => {
    expect(reportScript).toContain('.github/scripts/main-regression.ts record')
    expect(report.permissions).toMatchObject({ issues: 'write', actions: 'read', statuses: 'write' })
    expect(reportScript).not.toContain('agent-dispatchable')
  })

  it('identifies the run and its trigger in the issue', () => {
    expect(reportScript).toContain('$RUN_URL')
    expect(reportScript).toMatch(/EVENT_NAME|github\.event_name/)
  })

  it('records recovery and closes the open canary issue only on a fully green all-client run', () => {
    expect(recover.if).toContain("needs.build.result == 'success'")
    expect(recover.if).toContain("needs.e2e.result == 'success'")
    expect(recover.if).toContain("needs.desktop-e2e.result == 'success'")
    expect(recover.if).toContain("needs.android-e2e.result == 'success'")
    expect(recover.if).toContain("needs.ios-e2e.result == 'success'")
    expect(JSON.stringify(recover.steps)).toContain('.github/scripts/main-regression.ts record')
  })

  it('is still not a gate: nothing in ci.yml waits for it and no ruleset context names it', () => {
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
    expect(ci).not.toMatch(/main-canary/)
    expect(TEXT).toContain('not by making the canary a required queue check')
  })
})
