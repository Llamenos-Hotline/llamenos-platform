const SHA_PATTERN = /^[0-9a-f]{40}$/

export interface ParsedRequest {
  label: string
  tier: 'full' | 'smoke'
  shards: number[]
  shardLabel: string
  matrix: string
}

interface RequestDefinition {
  tier: 'full' | 'smoke'
  shards: number[]
  shardLabel: string
}

const REQUESTS: Record<string, RequestDefinition> = {
  'ios-e2e-full': { tier: 'full', shards: [0, 1, 2, 3], shardLabel: 'all full-tier shards (0, 1, 2, 3)' },
  'ios-e2e-smoke': { tier: 'smoke', shards: [0, 1], shardLabel: 'all smoke-tier shards (0, 1)' },
  'ios-e2e-shard-0': { tier: 'full', shards: [0], shardLabel: 'full-tier shard 0' },
  'ios-e2e-shard-1': { tier: 'full', shards: [1], shardLabel: 'full-tier shard 1' },
  'ios-e2e-shard-2': { tier: 'full', shards: [2], shardLabel: 'full-tier shard 2' },
  'ios-e2e-shard-3': { tier: 'full', shards: [3], shardLabel: 'full-tier shard 3' },
}

export interface Api {
  get<T>(path: string, query?: Record<string, string>): Promise<T>
}

interface PullRequest {
  number: number
  state: string
  html_url: string
  labels: { name: string }[]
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
type EditLabel = (prNumber: number, label: string) => Promise<void>

function matrix(shards: number[]): string {
  return JSON.stringify(shards.map((shard) => ({ shard, host: 'mac' })))
}

function prNumber(value: string): number {
  const text = value.trim()
  if (!/^[1-9][0-9]*$/.test(text)) throw new Error(`invalid PR number '${text}'`)
  const parsed = Number(text)
  if (!Number.isSafeInteger(parsed)) throw new Error(`invalid PR number '${text}'`)
  return parsed
}

function required(env: Environment, key: string): string {
  const value = env[key]?.trim()
  if (!value) throw new Error(`${key} is required`)
  return value
}

export function parseRequestLabel(label: string): ParsedRequest {
  const request = REQUESTS[label]
  if (request === undefined) {
    throw new Error(`unsupported request label '${label}'; expected one of ${Object.keys(REQUESTS).join(', ')}`)
  }
  return { label, ...request, shards: [...request.shards], matrix: matrix(request.shards) }
}

export function validatePullRequest(value: unknown, repository: string, requestedSha?: string): PullRequest {
  const pr = value as PullRequest | null
  if (pr?.state !== 'open') throw new Error(`PR is not open (state: ${pr?.state ?? 'unknown'})`)
  if (pr.head?.repo?.full_name !== repository) {
    throw new Error(`PR head must be in the same repository; forks are refused (got '${pr.head?.repo?.full_name ?? 'deleted repository'}')`)
  }
  if (!SHA_PATTERN.test(pr.head.sha)) throw new Error('PR head SHA must be exactly 40 lowercase hexadecimal characters')
  if (requestedSha !== undefined && pr.head.sha !== requestedSha) {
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
  number: number,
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
      if (run.event !== 'merge_group' || mergeGroupPrNumber(run.head_branch) !== number) continue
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

async function addLabel(number: number, label: string): Promise<void> {
  const result = Bun.spawnSync({
    cmd: ['gh', 'pr', 'edit', String(number), '--add-label', label],
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (result.exitCode !== 0) throw new Error(`gh pr edit failed with exit code ${result.exitCode}`)
}

export async function requestLabel(
  env: Environment,
  api: Api,
  editLabel: EditLabel = addLabel,
): Promise<{ pr: PullRequest; request: ParsedRequest }> {
  const number = prNumber(env.PR_NUMBER ?? '')
  const request = parseRequestLabel(required(env, 'REQUEST_LABEL'))
  const repository = required(env, 'GITHUB_REPOSITORY')
  const pr = validatePullRequest(await api.get<PullRequest>(`/pulls/${number}`), repository)
  const existing = pr.labels.map((label) => label.name).filter((label) => REQUESTS[label] !== undefined)
  if (existing.includes(request.label)) {
    throw new Error(
      `PR #${number} already has ${request.label}. After classifying the previous result, rerun with `
      + `gh pr edit ${number} --remove-label ${request.label} followed by gh pr edit ${number} --add-label ${request.label}.`,
    )
  }
  if (existing.length > 0) {
    throw new Error(`PR #${number} already has request label(s) ${existing.join(', ')}; remove them before selecting ${request.label}`)
  }
  const active = await activeMergeGroupFor(api, number)
  if (active) {
    throw new Error(
      `PR #${number} already has an active merge-group iOS E2E run: ${active.job.name} (${active.job.html_url}). `
      + 'Wait for that merged-result gate; this optional run would contend for the same Mac capacity.',
    )
  }
  await editLabel(number, request.label)
  return { pr, request }
}

class GitHubApi implements Api {
  constructor(
    readonly repository: string,
    readonly token: string,
    readonly apiUrl: string,
  ) {}

  async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    const url = new URL(`${this.apiUrl}/repos/${this.repository}${path}`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    const response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'User-Agent': 'llamenos-ios-e2e-request',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`GitHub API GET ${url.pathname} returned ${response.status}: ${text.slice(0, 500)}`)
    return (text ? JSON.parse(text) : {}) as T
  }
}

if (import.meta.main) {
  try {
    if (process.argv[2] !== 'request' || !process.argv[3] || !process.argv[4]) {
      throw new Error('usage: bun scripts/ci/ios-e2e-request.ts request <pr-number> <request-label>')
    }
    const repository = required(process.env, 'GITHUB_REPOSITORY')
    const api = new GitHubApi(repository, required(process.env, 'GH_TOKEN'), process.env.GITHUB_API_URL ?? 'https://api.github.com')
    const { pr, request } = await requestLabel({
      PR_NUMBER: process.argv[3],
      REQUEST_LABEL: process.argv[4],
      GITHUB_REPOSITORY: repository,
    }, api)
    console.log(`Requested ${request.label} for ${pr.html_url} at ${pr.head.sha}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
