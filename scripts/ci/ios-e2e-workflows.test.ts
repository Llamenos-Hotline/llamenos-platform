// @suite: repo
/**
 * What the iOS E2E workflows DO, not what their YAML says (#3756): which jobs
 * run on each event, which shard of how many each `ui` job asks the packer for,
 * which runs cancel one another, and whether GitHub will start a workflow that
 * calls another at all.
 *
 * Every expression is read from the workflow files and evaluated; the inline
 * github-script bodies are executed against a fake API.
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { evalTemplate, truthy, type ExprValue } from '../../tests/orchestrator/helpers/github-expr'
import { parseRequestLabel } from './ios-e2e-request'

const ROOT = join(import.meta.dir, '..', '..')
const WORKFLOWS = join(ROOT, '.github', 'workflows')
const REPO = 'Llamenos-Hotline/llamenos-platform'
const SHA = 'a'.repeat(40)
const REQUEST_LABELS = [
  'ios-e2e-full', 'ios-e2e-smoke', 'ios-e2e-shard-0', 'ios-e2e-shard-1', 'ios-e2e-shard-2', 'ios-e2e-shard-3',
]
const UNRELATED_LABELS = ['merge-hold', 'agent-dispatchable', 'ios-e2e', 'ios-e2e-shard-4', 'ios-e2e-full-please']

type Doc = Record<string, any>
type Result = 'success' | 'failure' | 'skipped' | 'cancelled'
type Context = Record<string, ExprValue>

const load = (file: string): Doc => Bun.YAML.parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as Doc
const allWorkflows = (): Map<string, Doc> =>
  new Map(readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, load(f)]))

const onDemand = (): Doc => load('ios-e2e-on-demand.yml')
const suite = (): Doc => load('ios-e2e.yml')
const calledFile = (job: Doc): string | undefined => /^\.\/\.github\/workflows\/([^/@]+)$/.exec(job.uses ?? '')?.[1]

function labeled(label: string, pr = 123, extra: Context = {}): Context {
  return {
    event_name: 'pull_request', repository: REPO, run_id: 9, run_attempt: '1',
    event: { action: 'labeled', number: pr, label: { name: label }, pull_request: { number: pr, head: { sha: SHA } } },
    ...extra,
  }
}

// ── GitHub's job graph ──────────────────────────────────────────────────────

const STATUS_FUNCTION = /\b(success|failure|always|cancelled)\(\)/g

interface RunOptions {
  github: Context
  inputs?: Context
  cancelled?: boolean
  /** Outputs a job publishes when it succeeds. */
  outputs?: Record<string, Context>
  /** Results carried over without evaluating the job ("Re-run failed jobs"). */
  carried?: Record<string, Result>
}

/**
 * Which jobs run. Implements the two rules that bit this workflow: a job whose
 * `if:` names no status function gets an implicit `success()`, and `success()`
 * is false when ANY ancestor in the `needs` chain did not succeed — a skipped
 * grandparent skips the job even when its parent ran.
 */
function simulate(doc: Doc, options: RunOptions): Record<string, Result> {
  const jobs = doc.jobs as Record<string, Doc>
  const results: Record<string, Result> = {}
  const nested: Record<string, Result> = {}
  const needsOf = (key: string): string[] => [jobs[key]?.needs ?? []].flat()
  const ancestors = (key: string): string[] => needsOf(key).flatMap((n) => [n, ...ancestors(n)])

  const visit = (key: string): Result => {
    if (results[key]) return results[key]
    const job = jobs[key] as Doc
    needsOf(key).forEach(visit)
    const carried = options.carried?.[key]
    if (carried) return (results[key] = carried)
    const needs = Object.fromEntries(needsOf(key).map((n) => [n, {
      result: results[n] as string,
      outputs: results[n] === 'success' ? options.outputs?.[n] ?? {} : {},
    }]))
    const ctx: Record<string, ExprValue> = { github: options.github, inputs: options.inputs ?? {}, needs }
    const ok = !options.cancelled && ancestors(key).every((a) => results[a] === 'success')
    let runs = ok
    if (job.if !== undefined) {
      const source = String(job.if).replace(/^\s*\$\{\{/, '').replace(/\}\}\s*$/, '')
      const hasStatus = new RegExp(STATUS_FUNCTION.source).test(source)
      const status: Record<string, boolean> = {
        success: ok, always: true, cancelled: !!options.cancelled,
        failure: ancestors(key).some((a) => results[a] === 'failure'),
      }
      const holds = truthy(evalTemplate(`\${{ ${source.replace(STATUS_FUNCTION, (_m, f: string) => String(status[f]))} }}`, ctx))
      runs = hasStatus ? holds : ok && holds
    }
    if (!runs) return (results[key] = 'skipped')
    const file = calledFile(job)
    if (file) {
      const called = load(file)
      const declared = Object.entries((called.on.workflow_call.inputs ?? {}) as Record<string, Doc>)
      const inputs = Object.fromEntries(declared.map(([name, spec]) => {
        const given = job.with?.[name]
        return [name, given === undefined ? spec.default ?? '' : evalTemplate(String(given), ctx) ?? '']
      })) as Context
      const inner = simulate(called, { github: options.github, inputs, cancelled: options.cancelled })
      for (const [k, v] of Object.entries(inner)) nested[`${key} / ${k}`] = v
      return (results[key] = Object.values(inner).includes('failure') ? 'failure' : 'success')
    }
    return (results[key] = 'success')
  }

  Object.keys(jobs).forEach(visit)
  return { ...results, ...nested }
}

// ── the real github-script bodies, against a fake API ───────────────────────

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<void>

async function runScript(job: Doc, env: Record<string, string>, labels: string[] = []) {
  const outputs: Record<string, string> = {}
  const statuses: Doc[] = []
  const summary = { addRaw: () => summary, write: async () => {} }
  const github = {
    rest: {
      pulls: { get: async () => ({ data: { state: 'open', labels: labels.map((name) => ({ name })), head: { sha: SHA, repo: { full_name: REPO } } } }) },
      actions: { listWorkflowRuns: async () => ({ data: { total_count: 0, workflow_runs: [] } }) },
      repos: { createCommitStatus: async (s: Doc) => { statuses.push(s) } },
    },
  }
  const context = { repo: { owner: 'Llamenos-Hotline', repo: 'llamenos-platform' }, payload: { pull_request: { number: 123 } } }
  await new AsyncFunction('github', 'context', 'core', 'process', job.steps[0].with.script)(
    github, context, { setOutput: (k: string, v: string) => { outputs[k] = v }, summary }, { env },
  )
  return { outputs, statuses }
}

const preflightFor = (label: string) => runScript(
  onDemand().jobs.preflight,
  { REQUEST_LABEL: label, RUN_ATTEMPT: '1', EXPECTED_HEAD_SHA: SHA, RUN_URL: 'https://example.test/run', GITHUB_SERVER_URL: 'https://github.com' },
  [label],
)

/** The inputs the label workflow hands the suite for `label`, from preflight's real outputs. */
async function suiteInputs(label: string): Promise<Context> {
  const { outputs } = await preflightFor(label)
  const given = onDemand().jobs['ios-e2e'].with as Record<string, string>
  return Object.fromEntries(Object.entries(given).map(([name, value]) =>
    [name, evalTemplate(value, { needs: { preflight: { outputs } } }) ?? ''])) as Context
}

function only<T>(items: T[]): T {
  if (items.length !== 1) throw new Error(`expected exactly one item, got ${items.length}`)
  return items[0] as T
}

/** What each `ui` job asks `ui-tests.py` for, evaluated as GitHub would. */
function shardRequests(inputs: Context): { index: number; total: number }[] {
  const ui = suite().jobs.ui
  const include = evalTemplate(ui.strategy.matrix.include, { inputs }) as { shard: number }[]
  const run = String(ui.steps.find((s: Doc) => s.id === 'shard').run)
  const args = /ui-tests\.py shard --index (\$\{\{.*?\}\}) --total (\$\{\{.*?\}\}) /.exec(run)
  if (!args) throw new Error('the ui job no longer passes --index/--total to ui-tests.py')
  return include.map((matrix) => ({
    index: Number(evalTemplate(args[1] as string, { inputs, matrix })),
    total: Number(evalTemplate(args[2] as string, { inputs, matrix, strategy: { 'job-total': include.length } })),
  }))
}

function selectedTests(request: { index: number; total: number }, smoke = false): string[] {
  return execFileSync('python3', [
    join(ROOT, 'apps/ios/scripts/ui-tests.py'), 'shard', '--index', String(request.index), '--total', String(request.total),
    '--mac-shards', '0,1,2,3', ...(smoke ? ['--only-smoke'] : []),
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter((l) => l.startsWith('-only-testing:'))
}

// ── GitHub's permission ceiling for called workflows ────────────────────────

const LEVEL: Record<string, number> = { none: 0, read: 1, write: 2 }

/**
 * A called workflow may not request more than the calling job grants, and
 * GitHub checks every job in it — skipped ones included — before the run
 * starts. A violation is a `startup_failure` of the whole calling workflow.
 */
function permissionViolations(workflows: Map<string, Doc>): string[] {
  const violations: string[] = []
  const check = (caller: string, key: string, grant: Record<string, string>, file: string): void => {
    const called = workflows.get(file) as Doc
    for (const [name, job] of Object.entries(called.jobs as Record<string, Doc>)) {
      const wanted = (job.permissions ?? called.permissions ?? {}) as Record<string, string>
      for (const [scope, level] of Object.entries(wanted)) {
        if ((LEVEL[level] ?? 0) > (LEVEL[grant[scope] ?? 'none'] ?? 0)) {
          violations.push(`${caller}#${key} calls ${file}#${name}, which needs ${scope}: ${level}`)
        }
      }
      const next = calledFile(job)
      if (next) check(caller, key, grant, next)
    }
  }
  for (const [caller, doc] of workflows) {
    for (const [key, job] of Object.entries(doc.jobs as Record<string, Doc>)) {
      const file = calledFile(job)
      const grant = job.permissions ?? doc.permissions
      if (file && typeof grant === 'object') check(caller, key, grant, file)
    }
  }
  return violations
}

// ── tests ───────────────────────────────────────────────────────────────────

describe('every workflow that calls another grants what its jobs ask for', () => {
  test('no call in the repository would fail at startup', () => {
    expect(permissionViolations(allWorkflows())).toEqual([])
  })

  test('the rule catches a status-writing job added to the called suite, even one that is always skipped', () => {
    const workflows = allWorkflows()
    const broken = suite()
    broken.jobs.report = { if: 'false', permissions: { statuses: 'write' }, steps: [] }
    workflows.set('ios-e2e.yml', broken)
    expect(permissionViolations(workflows)).toContain('ci.yml#ios-e2e calls ios-e2e.yml#report, which needs statuses: write')
  })

  test('the merge gate and the label request call the suite with the same read-only grant', () => {
    for (const job of [load('ci.yml').jobs['ios-e2e'], onDemand().jobs['ios-e2e']]) {
      expect(job.permissions).toEqual({ contents: 'read', actions: 'read' })
    }
  })
})

describe('the XCUITests run whenever the suite is asked for', () => {
  const gate = (): Doc => ({ jobs: { changes: {}, 'ios-e2e': load('ci.yml').jobs['ios-e2e'] } })

  test('merge group, through ci.yml’s own job', () => {
    const results = simulate(gate(), {
      github: { event_name: 'merge_group', event: {}, run_attempt: '1' },
      outputs: { changes: { revalidate: 'true', ios: 'true', ios_tier: 'full' } },
    })
    expect(results).toMatchObject({ 'ios-e2e / build': 'success', 'ios-e2e / ui': 'success' })
  })

  test.each(['schedule', 'workflow_dispatch'])('%s', (event_name) => {
    const results = simulate(suite(), { github: { event_name, event: {} }, inputs: {} })
    expect(results).toEqual({ build: 'success', early_exit_route: 'success', ui: 'success' })
  })

  test('a cancelled or superseded run starts no new Mac job', () => {
    const results = simulate(suite(), { github: { event_name: 'pull_request', event: {} }, cancelled: true })
    expect(results).toEqual({ build: 'skipped', early_exit_route: 'skipped', ui: 'skipped' })
  })

  test('the model propagates a skipped ancestor past an `always()` job, as GitHub does', () => {
    const results = simulate({ jobs: {
      preflight: { if: 'false' },
      build: { needs: 'preflight', if: 'always()' },
      ui: { needs: 'build' },
    } }, { github: {} })
    expect(results).toEqual({ preflight: 'skipped', build: 'success', ui: 'skipped' })
  })

  test.each(REQUEST_LABELS)('label %s runs preflight, the suite and the report', async (label) => {
    const { outputs } = await preflightFor(label)
    const results = simulate(onDemand(), { github: labeled(label), outputs: { preflight: outputs } })
    expect(results).toEqual({
      preflight: 'success', 'ios-e2e': 'success', 'publish-pr-result': 'success',
      'ios-e2e / build': 'success', 'ios-e2e / early_exit_route': 'success', 'ios-e2e / ui': 'success',
    })
  })

  test.each(UNRELATED_LABELS)('label %s runs nothing and reports nothing', (label) => {
    expect(simulate(onDemand(), { github: labeled(label) })).toEqual({
      preflight: 'skipped', 'ios-e2e': 'skipped', 'publish-pr-result': 'skipped',
    })
  })

  test('"Re-run failed jobs" reuses preflight’s success but neither rebuilds nor re-reports', () => {
    const results = simulate(onDemand(), {
      github: labeled('ios-e2e-full', 123, { run_attempt: '2' }),
      outputs: { preflight: { pr_number: '123' } },
      carried: { preflight: 'success' },
    })
    expect(results).toMatchObject({ 'ios-e2e': 'skipped', 'publish-pr-result': 'skipped' })
  })
})

describe('the shard each label runs', () => {
  test('the script preflight runs and the local request helper agree on every label', async () => {
    for (const label of REQUEST_LABELS) {
      const { outputs, statuses } = await preflightFor(label)
      const parsed = parseRequestLabel(label)
      expect(outputs).toEqual({
        pr_number: '123', tier: parsed.tier, shard_matrix: parsed.matrix, shard_label: parsed.shardLabel,
      })
      expect(statuses).toMatchObject([{ sha: SHA, state: 'pending', context: 'ios-e2e/on-demand/pr-123' }])
    }
  })

  test.each([0, 1, 2, 3])('ios-e2e-shard-%i runs shard %i of the four-shard suite, exactly as the gate does', async (shard) => {
    const inputs = await suiteInputs(`ios-e2e-shard-${shard}`)
    expect(shardRequests(inputs)).toEqual([{ index: shard, total: 4 }])
    const alone = selectedTests(only(shardRequests(inputs)))
    expect(alone.length).toBeGreaterThan(0)
    expect(alone).toEqual(selectedTests({ index: shard, total: 4 }))
    expect(shardRequests({ tier: 'full' })[shard]).toEqual({ index: shard, total: 4 })
  })

  test('the four shard labels together cover the whole full tier once', async () => {
    const parts = await Promise.all([0, 1, 2, 3].map(async (shard) =>
      selectedTests(only(shardRequests(await suiteInputs(`ios-e2e-shard-${shard}`))))))
    const whole = selectedTests({ index: 0, total: 1 })
    expect(parts.flat().sort()).toEqual(whole.sort())
  })

  test.each([
    ['full', 4], ['smoke', 2],
  ])('the %s tier partitions into %i shards from the gate and from its label', async (tier, total) => {
    const expected = Array.from({ length: total }, (_, index) => ({ index, total }))
    expect(shardRequests({ tier })).toEqual(expected)
    expect(shardRequests(await suiteInputs(`ios-e2e-${tier}`))).toEqual(expected)
  })
})

describe('only a request label supersedes a request', () => {
  const concurrency = (label: string, pr = 123, run_id = 9) => {
    const c = onDemand().concurrency
    const ctx = { github: labeled(label, pr, { run_id }) }
    return { group: evalTemplate(c.group, ctx), cancel: truthy(evalTemplate(String(c['cancel-in-progress']), ctx)) }
  }

  test.each(REQUEST_LABELS)('%s cancels the same PR’s running request', (label) => {
    expect(concurrency(label, 123, 10)).toEqual({ group: concurrency('ios-e2e-full').group, cancel: true })
    expect(concurrency(label, 124).group).not.toBe(concurrency(label).group)
  })

  test.each(UNRELATED_LABELS)('%s joins no other run’s group and cancels nothing', (label) => {
    const unrelated = concurrency(label, 123, 10)
    expect(unrelated.cancel).toBe(false)
    expect(unrelated.group).not.toBe(concurrency('ios-e2e-full').group)
    expect(unrelated.group).not.toBe(concurrency(label, 123, 11).group)
  })

  test('the called suite declares no concurrency, so nothing can cancel a merge group or nightly run', () => {
    expect(suite().concurrency).toBeUndefined()
    for (const job of Object.values(suite().jobs as Record<string, Doc>)) expect(job.concurrency).toBeUndefined()
  })
})

describe('the status-writing jobs', () => {
  const report = () => onDemand().jobs['publish-pr-result']

  test.each([
    ['success', 'success'], ['failure', 'failure'], ['cancelled', 'failure'], ['skipped', 'failure'],
  ])('a suite that ended %s reports %s on the exact PR head', async (result, state) => {
    const env = report().steps[0].env as Record<string, string>
    const outcome = String(evalTemplate(String(env.OUTCOME), { needs: { 'ios-e2e': { result } } }))
    const { statuses } = await runScript(report(), {
      PR_NUMBER: '123', PR_HEAD_SHA: SHA, SHARD_LABEL: 'full-tier shard 2', OUTCOME: outcome, RUN_URL: 'https://example.test/run',
    })
    expect(statuses).toMatchObject([{ sha: SHA, state, context: 'ios-e2e/on-demand/pr-123' }])
    expect(env.PR_HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}')
  })

  test('neither checks out nor runs PR code, and only they can write a status', () => {
    const { preflight, 'publish-pr-result': publish } = onDemand().jobs
    for (const job of [preflight, publish]) {
      expect(job.steps.every((s: Doc) => s.run === undefined && s.uses.startsWith('actions/github-script@'))).toBe(true)
    }
    expect(preflight.permissions).toEqual({ 'pull-requests': 'read', actions: 'read', statuses: 'write' })
    expect(publish.permissions).toEqual({ statuses: 'write' })
  })

  test('only a label can start the request workflow', () => {
    expect(onDemand().on).toEqual({ pull_request: { types: ['labeled'] } })
    expect(suite().on.pull_request).toBeUndefined()
  })

  test('the suite checks out the event’s own ref on every path, so no run is listed under a ref it did not test', () => {
    for (const job of ['build', 'ui']) {
      const checkout = suite().jobs[job].steps.find((s: Doc) => s.uses?.startsWith('actions/checkout@'))
      expect(checkout.with?.ref).toBeUndefined()
    }
  })
})

describe('a manual run of the suite is main only', () => {
  const steps = (): Doc[] => suite().jobs.build.steps
  const refusal = (): Doc => only(steps().filter((s) => s.name === 'Refuse a manual run of this workflow from any ref but main'))
  const refuses = (event_name: string, ref: string, workflow: string): boolean => truthy(evalTemplate(
    `\${{ ${refusal().if} }}`,
    { github: { event_name, ref, workflow_ref: `${REPO}/.github/workflows/${workflow}@${ref}` } },
  ))

  test.each(['refs/heads/fix/branch', 'refs/heads/main-ish', 'refs/tags/v1'])('refuses a dispatch for %s', (ref) => {
    expect(refuses('workflow_dispatch', ref, 'ios-e2e.yml')).toBe(true)
  })

  test.each([
    ['a dispatch on main', 'workflow_dispatch', 'refs/heads/main', 'ios-e2e.yml'],
    ['the nightly run', 'schedule', 'refs/heads/main', 'ios-e2e.yml'],
    ['the merge queue', 'merge_group', 'refs/heads/gh-readonly-queue/main/pr-1', 'ci.yml'],
    ['a manual CI run of a branch', 'workflow_dispatch', 'refs/heads/fix/branch', 'ci.yml'],
    ['a label request', 'pull_request', 'refs/pull/123/merge', 'ios-e2e-on-demand.yml'],
  ])('admits %s', (_label, event_name, ref, workflow) => {
    expect(refuses(event_name, ref, workflow)).toBe(false)
  })

  test('fails the build job before anything is checked out, so no shard starts', () => {
    const current = steps()
    const at = current.findIndex((s) => s.name === refusal().name)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(at).toBeLessThan(current.findIndex((s) => s.uses?.startsWith('actions/checkout@')))
    expect(() => execFileSync('bash', ['-c', refusal().run], { stdio: 'ignore' })).toThrow()
    expect(simulate(suite(), { github: { event_name: 'workflow_dispatch', event: {} }, carried: { build: 'failure' } }))
      .toEqual({ build: 'failure', early_exit_route: 'skipped', ui: 'skipped' })
  })
})
