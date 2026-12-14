// @suite: repo
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  activeMergeGroupFor,
  parseRequest,
  preflight,
  publish,
  validatePullRequest,
  type Api,
  type RequestIo,
} from './ios-e2e-request.ts'

const ROOT = join(import.meta.dir, '..', '..')
const REPO = 'Llamenos-Hotline/llamenos-platform'
const SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)

function io(): RequestIo & { outputs: Record<string, string>; summaries: string[] } {
  const outputs: Record<string, string> = {}
  const summaries: string[] = []
  return {
    outputs,
    summaries,
    output(key, value) { outputs[key] = value },
    summary(text) { summaries.push(text) },
  }
}

class FakeApi implements Api {
  posts: { path: string; body: unknown }[] = []
  constructor(
    readonly pr: unknown = {
      state: 'open',
      html_url: `https://github.com/${REPO}/pull/123`,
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

  async post<T>(path: string, body: unknown): Promise<T> {
    this.posts.push({ path, body: structuredClone(body) })
    return {} as T
  }
}

function env(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    PR_NUMBER_INPUT: '123',
    PR_HEAD_SHA_INPUT: SHA,
    SHARD_INPUT: 'all',
    TIER_INPUT: 'full',
    GITHUB_REPOSITORY: REPO,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '9876',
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

describe('on-demand iOS E2E request parsing', () => {
  test('all full-tier shards and one explicitly failed shard use the existing Mac matrix shape', () => {
    expect(parseRequest({ prNumber: '123', headSha: SHA, shard: 'all', tier: 'full' }).shards).toEqual([0, 1, 2, 3])
    expect(parseRequest({ prNumber: '123', headSha: SHA, shard: '2', tier: 'full' })).toMatchObject({
      prNumber: 123,
      headSha: SHA,
      shards: [2],
      shardLabel: '2',
      matrix: '[{"shard":2,"host":"mac"}]',
    })
  })

  test('the smoke tier has two shards and rejects a shard it does not contain', () => {
    expect(parseRequest({ prNumber: '123', headSha: SHA, shard: 'all', tier: 'smoke' }).shards).toEqual([0, 1])
    expect(() => parseRequest({ prNumber: '123', headSha: SHA, shard: '2', tier: 'smoke' })).toThrow(/smoke.*0, 1/i)
  })

  test.each([
    [{ prNumber: '123', headSha: '', shard: 'all', tier: 'full' }, /both/i],
    [{ prNumber: '', headSha: SHA, shard: 'all', tier: 'full' }, /both/i],
    [{ prNumber: '12x', headSha: SHA, shard: 'all', tier: 'full' }, /PR number/i],
    [{ prNumber: '123', headSha: 'abc', shard: 'all', tier: 'full' }, /40 lowercase/i],
    [{ prNumber: '123', headSha: SHA, shard: '1,2', tier: 'full' }, /shard/i],
    [{ prNumber: '123', headSha: SHA, shard: '4', tier: 'full' }, /shard/i],
    [{ prNumber: '123', headSha: SHA, shard: 'all', tier: 'other' }, /tier/i],
    [{ prNumber: '', headSha: '', shard: '1', tier: 'full' }, /requires a PR/i],
  ])('refuses invalid or ambiguous input %#', (input, message) => {
    expect(() => parseRequest(input)).toThrow(message)
  })

  test('an ordinary manual dispatch retains its existing matrix selection', () => {
    expect(parseRequest({ prNumber: '', headSha: '', shard: 'all', tier: 'full' })).toMatchObject({
      prNumber: undefined,
      headSha: undefined,
      matrix: '',
    })
  })
})

describe('PR identity and merge-group preflight', () => {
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

  test('refuses an active merge-group iOS E2E run for this PR without cancelling it', async () => {
    const api = new FakeApi(undefined, { queued: [mergeRun(41)] }, {
      41: [{ name: 'ios-e2e / build (mac)', status: 'queued', html_url: 'https://example.test/job/41' }],
    })
    await expect(activeMergeGroupFor(api, 123)).resolves.toMatchObject({ run: { id: 41 } })
    await expect(preflight(env(), api)).rejects.toThrow(/active merge-group iOS E2E/i)
    expect(api.posts).toEqual([])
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

  test('a valid request writes its exact checkout and matrix before publishing a linked pending status', async () => {
    const api = new FakeApi()
    const sink = io()
    await preflight(env({ SHARD_INPUT: '2' }), api, sink)
    expect(sink.outputs).toMatchObject({
      pr_number: '123',
      pr_head_sha: SHA,
      shard_matrix: '[{"shard":2,"host":"mac"}]',
      shard_label: '2',
    })
    expect(api.posts).toEqual([{
      path: `/statuses/${SHA}`,
      body: {
        state: 'pending',
        context: 'ios-e2e/on-demand/pr-123',
        target_url: `https://github.com/${REPO}/actions/runs/9876`,
        description: 'PR #123 requested shard 2 at aaaaaaaaaa; run in progress',
      },
    }])
    expect(sink.summaries.join('\n')).toContain(`https://github.com/${REPO}/actions/runs/9876`)
  })

  test('ordinary dispatch does not call the PR or status APIs', async () => {
    const api = new FakeApi()
    const sink = io()
    await preflight(env({ PR_NUMBER_INPUT: '', PR_HEAD_SHA_INPUT: '' }), api, sink)
    expect(sink.outputs).toEqual({ pr_number: '', pr_head_sha: '', shard_matrix: '', shard_label: '' })
    expect(api.posts).toEqual([])
  })
})

describe('on-demand result publication', () => {
  test.each(['success', 'failure'] as const)('publishes %s against the requested head with the same run link', async (outcome) => {
    const api = new FakeApi()
    await publish(env({ OUTCOME: outcome, PR_NUMBER: '123', PR_HEAD_SHA: SHA, SHARD_LABEL: '0, 2' }), api)
    expect(api.posts[0]).toEqual({
      path: `/statuses/${SHA}`,
      body: {
        state: outcome,
        context: 'ios-e2e/on-demand/pr-123',
        target_url: `https://github.com/${REPO}/actions/runs/9876`,
        description: `PR #123 shards 0, 2: ${outcome}; see the linked run`,
      },
    })
  })
})

describe('workflow routing and least-privilege rails', () => {
  const workflowText = readFileSync(join(ROOT, '.github/workflows/ios-e2e.yml'), 'utf8')
  const workflow = Bun.YAML.parse(workflowText) as any
  const ciText = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
  const ci = Bun.YAML.parse(ciText) as any

  test('dispatch takes a PR, exact head and one shard/all; no comment trigger exists', () => {
    const inputs = workflow.on.workflow_dispatch.inputs
    expect(inputs['pr-number'].type).toBe('string')
    expect(inputs['pr-head-sha'].type).toBe('string')
    expect(inputs.shard.options).toEqual(['all', '0', '1', '2', '3'])
    expect(workflow.on.issue_comment).toBeUndefined()
  })

  test('only PR dispatches share a per-PR group and cancel; every other run is isolated and non-cancelling', () => {
    expect(workflow.concurrency.group).toContain("github.event_name == 'workflow_dispatch'")
    expect(workflow.concurrency.group).toContain("format('ios-e2e-on-demand-pr-{0}', inputs.pr-number)")
    expect(workflow.concurrency.group).toContain('github.run_id')
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.pr-number != '' }}")
  })

  test('preflight is dispatch-only and can read PRs/runs and write statuses, while Mac jobs cannot write statuses', () => {
    expect(workflow.jobs.preflight.if).toBe("github.event_name == 'workflow_dispatch'")
    expect(workflow.jobs.preflight.permissions).toEqual({
      contents: 'read', 'pull-requests': 'read', actions: 'read', statuses: 'write',
    })
    expect(workflow.jobs.build.permissions.statuses).toBeUndefined()
    expect(workflow.jobs.ui.permissions.statuses).toBeUndefined()
    expect(workflow.jobs['publish-pr-result'].permissions).toEqual({ contents: 'read', statuses: 'write' })
  })

  test('both existing checkout sites pin the validated PR head only for an on-demand request', () => {
    const buildCheckout = workflow.jobs.build.steps.find((s: any) => s.uses?.startsWith('actions/checkout@'))
    const uiCheckout = workflow.jobs.ui.steps.find((s: any) => s.uses?.startsWith('actions/checkout@'))
    expect(buildCheckout.with.ref).toBe('${{ needs.preflight.outputs.pr_head_sha }}')
    expect(uiCheckout.with.ref).toBe('${{ needs.build.outputs.pr_head_sha }}')
    expect(workflow.jobs.ui.strategy.matrix.include).toContain('needs.build.outputs.shard_matrix')
  })

  test('merge-group routing and its required ci.yml gate are unchanged', () => {
    expect(workflow.jobs.preflight.if).not.toContain('merge_group')
    expect(workflow.jobs.build.if).toContain("github.event_name != 'workflow_dispatch'")
    expect(workflow.jobs.build.if).toContain("needs.preflight.result == 'success'")
    expect(ci.on.merge_group).toEqual({ types: ['checks_requested'] })
    expect(ci.jobs['ios-e2e'].if).toBe("needs.changes.outputs.revalidate == 'true' && needs.changes.outputs.ios == 'true'")
    expect(ci.jobs['ios-e2e'].uses).toBe('./.github/workflows/ios-e2e.yml')
    expect(ci.jobs['ci-status'].needs).toContain('ios-e2e')
  })
})
