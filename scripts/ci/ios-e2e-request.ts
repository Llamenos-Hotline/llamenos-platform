import { appendFileSync } from 'node:fs'

const SHA_PATTERN = /^[0-9a-f]{40}$/
const SHARDS = ['all', '0', '1', '2', '3'] as const

export interface RequestInput {
  prNumber: string
  headSha: string
  shard: string
  tier: string
}

export interface ParsedRequest {
  prNumber?: number
  headSha?: string
  shards: number[]
  shardLabel: string
  matrix: string
}

export interface Api {
  get<T>(path: string, query?: Record<string, string>): Promise<T>
  post<T>(path: string, body: unknown): Promise<T>
}

export interface RequestIo {
  output(key: string, value: string): void
  summary(text: string): void
}

interface PullRequest {
  state: string
  html_url: string
  head: {
    sha: string
    repo: { full_name: string } | null
  }
}

interface WorkflowRun {
  id: number
  event: string
  head_branch: string
  html_url: string
}

interface WorkflowJob {
  name: string
  status: string
  html_url: string
}

type Environment = Readonly<Record<string, string | undefined>>

function matrix(shards: number[]): string {
  return JSON.stringify(shards.map((shard) => ({ shard, host: 'mac' })))
}

export function parseRequest(input: RequestInput): ParsedRequest {
  const prNumberText = input.prNumber.trim()
  const headSha = input.headSha.trim()
  const hasPr = prNumberText !== ''
  const hasHead = headSha !== ''
  if (hasPr !== hasHead) throw new Error('pr-number and pr-head-sha must both be supplied for a PR run')
  if (!['full', 'smoke'].includes(input.tier)) throw new Error(`invalid tier '${input.tier}': expected full or smoke`)
  if (!(SHARDS as readonly string[]).includes(input.shard)) {
    throw new Error(`invalid shard '${input.shard}': expected all or one of 0, 1, 2, 3`)
  }
  if (!hasPr) {
    if (input.shard !== 'all') throw new Error('an individual shard requires a PR number and exact head SHA')
    return { prNumber: undefined, headSha: undefined, shards: [], shardLabel: '', matrix: '' }
  }
  if (!/^[1-9][0-9]*$/.test(prNumberText)) throw new Error(`invalid PR number '${prNumberText}'`)
  const prNumber = Number(prNumberText)
  if (!Number.isSafeInteger(prNumber)) throw new Error(`invalid PR number '${prNumberText}'`)
  if (!SHA_PATTERN.test(headSha)) throw new Error('pr-head-sha must be exactly 40 lowercase hexadecimal characters')

  const available = input.tier === 'smoke' ? [0, 1] : [0, 1, 2, 3]
  const shards = input.shard === 'all' ? available : [Number(input.shard)]
  if (shards.some((shard) => !available.includes(shard))) {
    throw new Error(`shard ${input.shard} is invalid for the smoke tier; available shards are 0, 1`)
  }
  const shardLabel = input.shard === 'all' ? `all (${available.join(', ')})` : input.shard
  return { prNumber, headSha, shards, shardLabel, matrix: matrix(shards) }
}

export function validatePullRequest(value: unknown, repository: string, requestedSha: string): PullRequest {
  const pr = value as PullRequest
  if (pr?.state !== 'open') throw new Error(`PR is not open (state: ${pr?.state ?? 'unknown'})`)
  if (pr.head?.repo?.full_name !== repository) {
    throw new Error(`PR head must be in the same repository; forks are refused (got '${pr.head?.repo?.full_name ?? 'deleted repository'}')`)
  }
  if (pr.head.sha !== requestedSha) {
    throw new Error(`stale PR head: requested ${requestedSha}, but the PR's current head is ${pr.head.sha}`)
  }
  return pr
}

function mergeGroupPrNumber(branch: string): number | undefined {
  const match = /(?:^|\/)pr-([1-9][0-9]*)-[0-9a-f]{40}$/.exec(branch)
  return match ? Number(match[1]) : undefined
}

export async function activeMergeGroupFor(
  api: Api,
  prNumber: number,
): Promise<{ run: WorkflowRun; job: WorkflowJob } | undefined> {
  for (const status of ['queued', 'in_progress']) {
    const response = await api.get<{ total_count: number; workflow_runs: WorkflowRun[] }>(
      '/actions/workflows/ci.yml/runs',
      { event: 'merge_group', status, per_page: '100' },
    )
    if (response.total_count > response.workflow_runs.length) {
      throw new Error(`more than ${response.workflow_runs.length} ${status} merge-group CI runs; refusing an ambiguous preflight`)
    }
    for (const run of response.workflow_runs) {
      if (run.event !== 'merge_group' || mergeGroupPrNumber(run.head_branch) !== prNumber) continue
      const jobs = await api.get<{ total_count: number; jobs: WorkflowJob[] }>(
        `/actions/runs/${run.id}/jobs`,
        { per_page: '100' },
      )
      if (jobs.total_count > jobs.jobs.length) {
        throw new Error(`merge-group run ${run.id} has more than ${jobs.jobs.length} jobs; refusing an ambiguous preflight`)
      }
      const job = jobs.jobs.find((candidate) =>
        /^ios-e2e(?:$| \/ )/.test(candidate.name) && ['queued', 'in_progress'].includes(candidate.status))
      if (job) return { run, job }
    }
  }
  return undefined
}

function runUrl(env: Environment): string {
  return `${required(env, 'GITHUB_SERVER_URL')}/${required(env, 'GITHUB_REPOSITORY')}/actions/runs/${required(env, 'GITHUB_RUN_ID')}`
}

function required(env: Environment, key: string): string {
  const value = env[key]?.trim()
  if (!value) throw new Error(`${key} is required`)
  return value
}

function statusContext(prNumber: number): string {
  return `ios-e2e/on-demand/pr-${prNumber}`
}

export async function preflight(env: Environment, api: Api, requestIo?: RequestIo): Promise<ParsedRequest> {
  const request = parseRequest({
    prNumber: env.PR_NUMBER_INPUT ?? '',
    headSha: env.PR_HEAD_SHA_INPUT ?? '',
    shard: env.SHARD_INPUT ?? 'all',
    tier: env.TIER_INPUT ?? 'full',
  })
  const io = requestIo ?? actionsIo(env)
  if (request.prNumber === undefined || request.headSha === undefined) {
    io.output('pr_number', '')
    io.output('pr_head_sha', '')
    io.output('shard_matrix', '')
    io.output('shard_label', '')
    return request
  }

  const repository = required(env, 'GITHUB_REPOSITORY')
  const pr = validatePullRequest(
    await api.get<PullRequest>(`/pulls/${request.prNumber}`),
    repository,
    request.headSha,
  )
  const active = await activeMergeGroupFor(api, request.prNumber)
  if (active) {
    throw new Error(
      `PR #${request.prNumber} already has an active merge-group iOS E2E run: ${active.job.name} (${active.job.html_url}). `
      + 'Wait for that merged-result gate; this optional run would contend for the same Mac capacity.',
    )
  }

  io.output('pr_number', String(request.prNumber))
  io.output('pr_head_sha', request.headSha)
  io.output('shard_matrix', request.matrix)
  io.output('shard_label', request.shardLabel)
  const url = runUrl(env)
  await api.post(`/statuses/${request.headSha}`, {
    state: 'pending',
    context: statusContext(request.prNumber),
    target_url: url,
    description: `PR #${request.prNumber} requested shard ${request.shardLabel} at ${request.headSha.slice(0, 10)}; run in progress`,
  })
  io.summary([
    '### On-demand iOS E2E',
    '',
    `- PR: ${pr.html_url}`,
    `- Exact head: \`${request.headSha}\``,
    `- Requested shard(s): ${request.shardLabel}`,
    `- Run: ${url}`,
    `- PR-head status: \`${statusContext(request.prNumber)}\``,
  ].join('\n') + '\n')
  return request
}

export async function publish(env: Environment, api: Api, requestIo?: RequestIo): Promise<void> {
  const prNumberText = required(env, 'PR_NUMBER')
  if (!/^[1-9][0-9]*$/.test(prNumberText)) throw new Error(`invalid PR number '${prNumberText}'`)
  const prNumber = Number(prNumberText)
  const headSha = required(env, 'PR_HEAD_SHA')
  if (!SHA_PATTERN.test(headSha)) throw new Error('PR_HEAD_SHA must be exactly 40 lowercase hexadecimal characters')
  const outcome = required(env, 'OUTCOME')
  if (outcome !== 'success' && outcome !== 'failure') throw new Error(`invalid outcome '${outcome}'`)
  const shardLabel = required(env, 'SHARD_LABEL')
  const url = runUrl(env)
  await api.post(`/statuses/${headSha}`, {
    state: outcome,
    context: statusContext(prNumber),
    target_url: url,
    description: `PR #${prNumber} shards ${shardLabel}: ${outcome}; see the linked run`,
  })
  requestIo?.summary(`On-demand iOS E2E ${outcome}: ${url}\n`)
}

function actionsIo(env: Environment): RequestIo {
  return {
    output(key, value) {
      appendFileSync(required(env, 'GITHUB_OUTPUT'), `${key}=${value}\n`)
    },
    summary(text) {
      const path = env.GITHUB_STEP_SUMMARY
      if (path) appendFileSync(path, text)
    },
  }
}

class GitHubApi implements Api {
  constructor(
    readonly repository: string,
    readonly token: string,
    readonly apiUrl: string,
  ) {}

  async call<T>(method: string, path: string, query?: Record<string, string>, body?: unknown): Promise<T> {
    const url = new URL(`${this.apiUrl}/repos/${this.repository}${path}`)
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value)
    const response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'User-Agent': 'llamenos-ios-e2e-request',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`GitHub API ${method} ${url.pathname} returned ${response.status}: ${text.slice(0, 500)}`)
    return (text ? JSON.parse(text) : {}) as T
  }

  get<T>(path: string, query?: Record<string, string>): Promise<T> {
    return this.call<T>('GET', path, query)
  }

  post<T>(path: string, body: unknown): Promise<T> {
    return this.call<T>('POST', path, undefined, body)
  }
}

if (import.meta.main) {
  const command = process.argv[2]
  try {
    const repository = required(process.env, 'GITHUB_REPOSITORY')
    const api = new GitHubApi(repository, required(process.env, 'GH_TOKEN'), process.env.GITHUB_API_URL ?? 'https://api.github.com')
    if (command === 'preflight') await preflight(process.env, api)
    else if (command === 'publish') await publish(process.env, api, actionsIo(process.env))
    else throw new Error('usage: bun scripts/ci/ios-e2e-request.ts preflight|publish')
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
