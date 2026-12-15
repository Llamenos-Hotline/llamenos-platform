// @suite: repo
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  activeMergeGroupFor,
  parseRequestLabel,
  requestLabel,
  validatePullRequest,
  type Api,
} from './ios-e2e-request'

const ROOT = join(import.meta.dir, '..', '..')
const REPO = 'Llamenos-Hotline/llamenos-platform'
const SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)

class FakeApi implements Api {
  constructor(
    readonly pr: unknown = {
      number: 123,
      state: 'open',
      html_url: `https://github.com/${REPO}/pull/123`,
      labels: [],
      head: { sha: SHA, repo: { full_name: REPO } },
    },
    readonly runs: Record<string, unknown[]> = {},
    readonly jobs: Record<number, unknown[]> = {},
  ) {}

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    if (path === '/pulls/123') return structuredClone(this.pr) as T
    if (path === '/actions/workflows/ci.yml/runs') {
      const runs = this.runs[query.status ?? ''] ?? []
      return { total_count: runs.length, workflow_runs: structuredClone(runs) } as T
    }
    const match = /^\/actions\/runs\/(\d+)\/jobs$/.exec(path)
    if (match) {
      const jobs = this.jobs[Number(match[1])] ?? []
      return { total_count: jobs.length, jobs: structuredClone(jobs) } as T
    }
    throw new Error(`unexpected GET ${path}`)
  }
}

function env(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    PR_NUMBER: '123',
    REQUEST_LABEL: 'ios-e2e-full',
    GITHUB_REPOSITORY: REPO,
    ...overrides,
  }
}

function mergeRun(id: number, pr = 123): Record<string, unknown> {
  return {
    id,
    event: 'merge_group',
    head_branch: `gh-readonly-queue/main/pr-${pr}-${OTHER_SHA}`,
    html_url: `https://github.com/${REPO}/actions/runs/${id}`,
  }
}

describe('on-demand iOS E2E request labels', () => {
  test('full and smoke labels select every shard in their existing Mac tiers', () => {
    expect(parseRequestLabel('ios-e2e-full')).toEqual({
      label: 'ios-e2e-full',
      tier: 'full',
      shards: [0, 1, 2, 3],
      shardLabel: 'all full-tier shards (0, 1, 2, 3)',
      matrix: '[{"shard":0,"host":"mac"},{"shard":1,"host":"mac"},{"shard":2,"host":"mac"},{"shard":3,"host":"mac"}]',
    })
    expect(parseRequestLabel('ios-e2e-smoke')).toMatchObject({ tier: 'smoke', shards: [0, 1] })
  })

  test.each([0, 1, 2, 3])('shard %i has a bounded one-shard full-tier label', (shard) => {
    expect(parseRequestLabel(`ios-e2e-shard-${shard}`)).toEqual({
      label: `ios-e2e-shard-${shard}`,
      tier: 'full',
      shards: [shard],
      shardLabel: `full-tier shard ${shard}`,
      matrix: `[{"shard":${shard},"host":"mac"}]`,
    })
  })

  test.each(['', 'ios-e2e', 'ios-e2e-shard-4', 'ios-e2e-shard-1,2', 'full'])('refuses unsupported label %j', (label) => {
    expect(() => parseRequestLabel(label)).toThrow(/supported request label/i)
  })
})

describe('PR identity and merge-group request preflight', () => {
  test('accepts only an open same-repository PR whose current head is exact', () => {
    const pr = new FakeApi().pr
    expect(validatePullRequest(pr, REPO, SHA)).toMatchObject({ state: 'open' })
    expect(() => validatePullRequest({ ...pr as object, state: 'closed' }, REPO, SHA)).toThrow(/open/i)
    expect(() => validatePullRequest(pr, REPO, OTHER_SHA)).toThrow(new RegExp(OTHER_SHA))
    const fork = structuredClone(pr) as { head: { repo: { full_name: string } } }
    fork.head.repo.full_name = 'someone/fork'
    expect(() => validatePullRequest(fork, REPO, SHA)).toThrow(/same repository|fork/i)
    expect(() => validatePullRequest({ ...pr as object, head: { sha: SHA, repo: null } }, REPO, SHA)).toThrow(/same repository|fork/i)
  })

  test('a valid request adds exactly the selected label with gh pr edit semantics', async () => {
    const edits: { prNumber: number; label: string }[] = []
    const result = await requestLabel(env({ REQUEST_LABEL: 'ios-e2e-shard-2' }), new FakeApi(), async (prNumber, label) => {
      edits.push({ prNumber, label })
    })
    expect(edits).toEqual([{ prNumber: 123, label: 'ios-e2e-shard-2' }])
    expect(result).toMatchObject({
      pr: { head: { sha: SHA } },
      request: { label: 'ios-e2e-shard-2', shards: [2] },
    })
  })

  test('an existing request label must be removed and re-added for an explicit rerun', async () => {
    const pr = structuredClone(new FakeApi().pr) as { labels: { name: string }[] }
    pr.labels = [{ name: 'ios-e2e-full' }]
    let edited = false
    await expect(requestLabel(env(), new FakeApi(pr), async () => { edited = true })).rejects.toThrow(/remove-label.*add-label/i)
    expect(edited).toBe(false)
  })

  test('a second different request label is refused as ambiguous', async () => {
    const pr = structuredClone(new FakeApi().pr) as { labels: { name: string }[] }
    pr.labels = [{ name: 'ios-e2e-shard-1' }]
    let edited = false
    await expect(requestLabel(env(), new FakeApi(pr), async () => { edited = true })).rejects.toThrow(/already has.*ios-e2e-shard-1/i)
    expect(edited).toBe(false)
  })

  test('invalid PR numbers are refused before any API or label write', async () => {
    let edited = false
    await expect(requestLabel(env({ PR_NUMBER: '12x' }), new FakeApi(), async () => { edited = true })).rejects.toThrow(/PR number/i)
    expect(edited).toBe(false)
  })

  test('the CLI keeps the secret-bearing process environment out of logged validation errors', () => {
    const source = readFileSync(join(ROOT, 'scripts/ci/ios-e2e-request.ts'), 'utf8')
    const main = source.slice(source.indexOf('if (import.meta.main)'))
    expect(main).not.toContain('...process.env')
    expect(main).toContain('PR_NUMBER: process.argv[3]')
    expect(main).toContain('REQUEST_LABEL: process.argv[4]')
    expect(main).toContain('GITHUB_REPOSITORY: repository')
  })

  test('refuses an active merge-group iOS E2E run for this PR without adding a label or cancelling it', async () => {
    const api = new FakeApi(undefined, { queued: [mergeRun(41)] }, {
      41: [{ name: 'ios-e2e / build (mac)', status: 'queued', html_url: 'https://example.test/job/41' }],
    })
    await expect(activeMergeGroupFor(api, 123)).resolves.toMatchObject({ run: { id: 41 } })
    let edited = false
    await expect(requestLabel(env(), api, async () => { edited = true })).rejects.toThrow(/active merge-group iOS E2E/i)
    expect(edited).toBe(false)
  })

  test('another PR, a non-iOS job, or a completed iOS E2E job does not block', async () => {
    await expect(activeMergeGroupFor(new FakeApi(undefined, { in_progress: [mergeRun(42, 124)] }), 123)).resolves.toBeUndefined()
    await expect(activeMergeGroupFor(new FakeApi(undefined, { in_progress: [mergeRun(43)] }, {
      43: [{ name: 'backend-unit', status: 'in_progress' }],
    }), 123)).resolves.toBeUndefined()
    await expect(activeMergeGroupFor(new FakeApi(undefined, { in_progress: [mergeRun(44)] }, {
      44: [{ name: 'ios-e2e / ui (2)', status: 'completed', conclusion: 'failure' }],
    }), 123)).resolves.toBeUndefined()
  })
})

describe('workflow routing, cache scope, and least-privilege rails', () => {
  const workflowText = readFileSync(join(ROOT, '.github/workflows/ios-e2e.yml'), 'utf8')
  const workflow = Bun.YAML.parse(workflowText) as any
  const ciText = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  const ci = Bun.YAML.parse(ciText) as any
  const buildCheckout = workflow.jobs.build.steps.find((s: any) => s.uses?.startsWith('actions/checkout@'))
  const uiCheckout = workflow.jobs.ui.steps.find((s: any) => s.uses?.startsWith('actions/checkout@'))

  test('only an explicit label requests PR execution; dispatch has no PR or shard selectors', () => {
    expect(workflow.on.pull_request).toEqual({ types: ['labeled'] })
    expect(workflow.on.workflow_dispatch.inputs['pr-number']).toBeUndefined()
    expect(workflow.on.workflow_dispatch.inputs['pr-head-sha']).toBeUndefined()
    expect(workflow.on.workflow_dispatch.inputs.shard).toBeUndefined()
    expect(workflow.on.pull_request_target).toBeUndefined()
    expect(workflow.on.issue_comment).toBeUndefined()
    expect(workflow.jobs.preflight.if).toContain("github.event.action == 'labeled'")
    expect(workflow.jobs.preflight.if).toContain('ios-e2e-full')
    expect(workflow.jobs.preflight.if).toContain('ios-e2e-shard-3')
  })

  test('only labeled PR runs share a per-PR group and cancel; merge groups and every other run stay isolated', () => {
    expect(workflow.concurrency.group).toContain("github.event.action == 'labeled'")
    expect(workflow.concurrency.group).toContain("format('ios-e2e-on-demand-pr-{0}', github.event.pull_request.number)")
    expect(workflow.concurrency.group).toContain('github.run_id')
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' && github.event.action == 'labeled' }}")
    expect(workflow.concurrency.group).not.toContain('merge_group')
  })

  test('privileged request and reporting jobs never check out or execute PR code', () => {
    for (const job of [workflow.jobs.preflight, workflow.jobs['publish-pr-result']]) {
      expect(job.steps.some((s: any) => s.run !== undefined)).toBe(false)
      expect(job.steps.some((s: any) => s.uses?.startsWith('actions/checkout@'))).toBe(false)
      expect(job.steps.every((s: any) => s.uses?.startsWith('actions/github-script@'))).toBe(true)
    }
    expect(workflow.jobs.preflight.permissions).toEqual({
      'pull-requests': 'read', actions: 'read', statuses: 'write',
    })
    expect(workflow.jobs['publish-pr-result'].permissions).toEqual({ statuses: 'write' })
    expect(workflow.jobs.build.permissions).toEqual({ contents: 'read' })
    expect(workflow.jobs.ui.permissions.statuses).toBeUndefined()
    expect(workflow.jobs.ui.permissions['pull-requests']).toBeUndefined()
  })

  test('labeled jobs use the event merge ref, while ordinary dispatch is pinned to main', () => {
    for (const checkout of [buildCheckout, uiCheckout]) {
      expect(checkout.with.ref).toBe("${{ github.event_name == 'workflow_dispatch' && 'main' || '' }}")
    }
    expect(workflow.jobs.build.outputs.pr_head_sha).toBeUndefined()
    expect(workflow.jobs.preflight.outputs.pr_head_sha).toBeUndefined()
    expect(workflow.jobs.ui.strategy.matrix.include).toContain('needs.build.outputs.shard_matrix')
    expect(workflow.jobs.ui.strategy.matrix.include).toContain('needs.build.outputs.tier')
  })

  test('all PR-head reporting uses the event head directly and revalidates the current head and one-shot label', () => {
    const preflight = workflow.jobs.preflight.steps[0]
    const publisher = workflow.jobs['publish-pr-result'].steps[0]
    expect(preflight.env.EXPECTED_HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}')
    expect(preflight.env.RUN_ATTEMPT).toBe('${{ github.run_attempt }}')
    expect(preflight.script ?? preflight.with.script).toContain('current.head.sha !== expectedHeadSha')
    expect(preflight.script ?? preflight.with.script).toContain("runAttempt !== '1'")
    expect(publisher.env.PR_HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}')
    expect(publisher.env.PR_NUMBER).toBe('${{ github.event.pull_request.number }}')
  })

  test('merge-group routing and its required ci.yml gate are unchanged', () => {
    expect(workflow.jobs.preflight.if).not.toContain('merge_group')
    expect(workflow.jobs.build.if).toContain("github.event.action != 'labeled'")
    expect(workflow.jobs.build.if).toContain("needs.preflight.result == 'success'")
    expect(ci.on.merge_group).toEqual({ types: ['checks_requested'] })
    expect(ci.jobs['ios-e2e'].if).toBe("needs.changes.outputs.revalidate == 'true' && needs.changes.outputs.ios == 'true'")
    expect(ci.jobs['ios-e2e'].uses).toBe('./.github/workflows/ios-e2e.yml')
    expect(ci.jobs['ci-status'].needs).toContain('ios-e2e')
  })
})
