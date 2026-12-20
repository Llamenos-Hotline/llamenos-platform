#!/usr/bin/env bun

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

export const RELEASE_READY_CONTEXT = 'llamenos/full-regression/release-ready'

interface CommitStatus {
  context?: unknown
  state?: unknown
  target_url?: unknown
  description?: unknown
}

class EvidenceError extends Error {}
class GitHubApiError extends Error {}

interface ReleasePull {
  number: number
  state: string
  merged_at: string | null
  merge_commit_sha: string
  base: { ref: string }
  head: { ref: string; sha: string; repo: { full_name: string } }
}

interface PullReview {
  state: string
  commit_id: string
  submitted_at: string
  user: { login: string }
}

interface Evidence {
  releaseSha: string
  greenSha: string
  regressionRunUrl: string
  emergencyOverride: boolean
  overrideActor: string
  overrideReason: string
}

const fullSha = (value: string): boolean => /^[0-9a-f]{40}$/.test(value)
const oneLine = (value: string): string => value.trim().replace(/\s+/g, ' ')

function run(command: string, args: string[], allowFailure = false): string {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (!allowFailure && result.status !== 0) {
    throw new Error(`${command} ${args[0] ?? ''} failed: ${(result.stderr || result.stdout).trim()}`)
  }
  return result.stdout.trim()
}

function git(...args: string[]): string {
  return run('git', args)
}

function isAncestor(ancestor: string, descendant: string): boolean {
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { encoding: 'utf8' }).status === 0
}

function requireSha(value: string, name: string): string {
  if (!fullSha(value)) throw new Error(`${name} must be a full 40-character SHA`)
  const resolved = git('rev-parse', `${value}^{commit}`)
  if (resolved !== value) throw new Error(`${name} does not resolve to the named commit`)
  return value
}

function repo(): string {
  const value = process.env.REPO ?? ''
  if (!/^[^/]+\/[^/]+$/.test(value)) throw new Error('REPO must be owner/repository')
  return value
}

function validRunUrl(value: string, repository: string): boolean {
  try {
    const url = new URL(value)
    const prefix = `/${repository}/actions/runs/`
    return url.protocol === 'https:'
      && url.hostname === 'github.com'
      && url.username === ''
      && url.password === ''
      && url.port === ''
      && url.pathname.startsWith(prefix)
      && /^[0-9]+$/.test(url.pathname.slice(prefix.length))
      && url.search === ''
      && url.hash === ''
  } catch {
    return false
  }
}

function ghJson(path: string, paginate = false): unknown {
  const args = ['api']
  if (paginate) args.push('--paginate', '--slurp')
  args.push(path)
  let raw: string
  try {
    raw = run('gh', args)
  } catch (error) {
    throw new GitHubApiError(`GitHub API request failed for ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new GitHubApiError(`GitHub returned malformed JSON for ${path}`)
  }
}

function statuses(sha: string): CommitStatus[] {
  const parsed = ghJson(`repos/${repo()}/commits/${sha}/statuses?per_page=100`)
  if (!Array.isArray(parsed)) throw new GitHubApiError(`GitHub returned a malformed status list for ${sha}`)
  return parsed as CommitStatus[]
}

function greenRunUrl(sha: string): string {
  const status = statuses(sha).find(item => item.context === RELEASE_READY_CONTEXT)
  if (!status) throw new EvidenceError(`tested commit ${sha} has no ${RELEASE_READY_CONTEXT} status`)
  if (status.state !== 'success') throw new EvidenceError(`release-ready regression evidence at ${sha} is not green`)
  if (typeof status.description !== 'string' || !status.description.includes(sha)) {
    throw new EvidenceError(`release-ready regression evidence at ${sha} names the wrong SHA`)
  }
  if (typeof status.target_url !== 'string' || !validRunUrl(status.target_url, repo())) {
    throw new EvidenceError(`release-ready regression evidence at ${sha} has no valid Actions run URL`)
  }
  return status.target_url
}

function hasReleaseApprovalAuthority(repository: string, login: string): boolean {
  const parsed = ghJson(`repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`) as { permission?: unknown }
  if (typeof parsed.permission !== 'string') {
    throw new GitHubApiError(`GitHub returned malformed repository permission for ${login}`)
  }
  return parsed.permission === 'write' || parsed.permission === 'maintain' || parsed.permission === 'admin'
}

function reviewedReleasePr(releaseSha: string): number {
  const repository = repo()
  const parsed = ghJson(`repos/${repository}/commits/${releaseSha}/pulls?per_page=100`)
  if (!Array.isArray(parsed)) throw new GitHubApiError(`GitHub returned a malformed pull-request list for ${releaseSha}`)
  const matches = (parsed as ReleasePull[]).filter(pull => pull?.state === 'closed'
    && typeof pull.merged_at === 'string'
    && pull.merge_commit_sha === releaseSha
    && pull.base?.ref === 'main'
    && pull.head?.ref === 'release'
    && fullSha(pull.head.sha)
    && pull.head.repo?.full_name === repository
    && Number.isInteger(pull.number))
  const pull = matches[0]
  if (matches.length !== 1 || pull === undefined) {
    throw new Error(`release commit ${releaseSha} must be the squash merge of exactly one reviewed release PR from release to main; found ${matches.length}`)
  }

  const reviewPages = ghJson(`repos/${repository}/pulls/${pull.number}/reviews?per_page=100`, true)
  if (!Array.isArray(reviewPages) || reviewPages.some(page => !Array.isArray(page))) {
    throw new GitHubApiError(`GitHub returned a malformed review list for release PR #${pull.number}`)
  }
  const latest = new Map<string, PullReview>()
  for (const review of (reviewPages as PullReview[][]).flat()) {
    if (typeof review.user?.login !== 'string' || typeof review.state !== 'string' || !Number.isFinite(Date.parse(review.submitted_at))) {
      throw new GitHubApiError(`GitHub returned a malformed review for release PR #${pull.number}`)
    }
    if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED' && review.state !== 'DISMISSED') continue
    const previous = latest.get(review.user.login)
    if (!previous || Date.parse(review.submitted_at) >= Date.parse(previous.submitted_at)) {
      latest.set(review.user.login, review)
    }
  }
  const standing = [...latest.values()]
  if (standing.some(review => review.state === 'CHANGES_REQUESTED')) {
    throw new Error(`release PR #${pull.number} has unresolved changes requested`)
  }
  let approved = false
  for (const review of standing) {
    if (review.state !== 'APPROVED' || review.commit_id !== pull.head.sha) continue
    if (hasReleaseApprovalAuthority(repository, review.user.login)) {
      approved = true
      break
    }
  }
  if (!approved) {
    throw new Error(`release PR #${pull.number} has no approved review of its current head ${pull.head.sha} from a reviewer with write, maintain, or admin repository permission`)
  }

  const headCommit = ghJson(`repos/${repository}/git/commits/${pull.head.sha}`) as { tree?: { sha?: unknown } }
  const reviewedTree = headCommit.tree?.sha
  if (typeof reviewedTree !== 'string' || !fullSha(reviewedTree)) {
    throw new GitHubApiError(`GitHub returned no valid reviewed tree for release PR #${pull.number}`)
  }
  if (git('rev-parse', `${releaseSha}^{tree}`) !== reviewedTree) {
    throw new Error(`release commit tree differs from reviewed release PR #${pull.number} head ${pull.head.sha}`)
  }
  return pull.number
}

function outputs(values: Record<string, string>): void {
  const path = process.env.GITHUB_OUTPUT
  if (!path) throw new Error('GITHUB_OUTPUT is not set')
  appendFileSync(path, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''))
}

function select(): void {
  const main = process.env.MAIN_REF || 'origin/main'
  const requested = process.env.REQUESTED_SHA?.trim() ?? ''
  if (requested) {
    const sha = requireSha(requested, 'REQUESTED_SHA')
    if (!isAncestor(sha, main)) throw new Error(`requested commit ${sha} is not an ancestor of ${main}`)
    let regressionRunUrl = ''
    try {
      regressionRunUrl = greenRunUrl(sha)
    } catch (error) {
      if (!(error instanceof EvidenceError)) throw error
      console.log(`::notice::${error.message}; publication will require a reasoned emergency override`)
    }
    outputs({ green_sha: sha, regression_run_url: regressionRunUrl })
    return
  }

  const candidates = git('rev-list', '--first-parent', main).split('\n').filter(Boolean)
  for (const sha of candidates) {
    try {
      const regressionRunUrl = greenRunUrl(sha)
      outputs({ green_sha: sha, regression_run_url: regressionRunUrl })
      console.log(`Selected newest release-ready first-parent main commit ${sha}`)
      return
    } catch (error) {
      if (!(error instanceof EvidenceError)) throw error
      console.log(`Skipping ${sha}: ${error.message}`)
    }
  }
  throw new Error(`no first-parent ${main} commit has valid green ${RELEASE_READY_CONTEXT} evidence`)
}

function overrideRequested(): boolean {
  const value = process.env.EMERGENCY_OVERRIDE ?? 'false'
  if (value !== 'true' && value !== 'false') throw new Error('EMERGENCY_OVERRIDE must be true or false')
  const override = value === 'true'
  if (override && process.env.EVENT_NAME !== 'workflow_dispatch') {
    throw new Error('emergency override is available only for workflow_dispatch')
  }
  if (override && !oneLine(process.env.OVERRIDE_REASON ?? '')) {
    throw new Error('emergency override requires a nonempty reason')
  }
  if (override && !oneLine(process.env.OVERRIDE_ACTOR ?? '')) {
    throw new Error('emergency override requires the dispatch actor')
  }
  return override
}

function validate(): void {
  if (process.env.EVENT_NAME !== 'workflow_dispatch') {
    throw new Error('release validation requires workflow_dispatch')
  }
  if (process.env.DISPATCH_REF !== 'refs/heads/main') {
    throw new Error('release workflow must be dispatched on refs/heads/main after the reviewed release PR is squash-merged')
  }
  const releaseSha = requireSha(process.env.RELEASE_SHA ?? '', 'RELEASE_SHA')
  const main = process.env.MAIN_REF || 'origin/main'
  if (git('rev-parse', `${main}^{commit}`) !== releaseSha) {
    throw new Error(`dispatched release commit ${releaseSha} is not current ${main}; dispatch the release PR's squash commit on main`)
  }
  const parentLine = git('rev-list', '--parents', '-n', '1', releaseSha).split(/\s+/)
  if (parentLine.length !== 2 || parentLine[0] !== releaseSha) {
    throw new Error('release candidate must be one non-merge commit with exactly one parent')
  }
  const greenSha = parentLine[1]!
  if (!isAncestor(greenSha, main)) {
    throw new Error(`tested parent ${greenSha} is not an ancestor of ${main}; a second or unrelated release commit is not eligible`)
  }
  const changesets = git('ls-tree', '-r', '--name-only', releaseSha, '--', '.changeset/')
  if (changesets) throw new Error('release candidate contains committed .changeset files')
  const changed = git('diff', '--name-only', greenSha, releaseSha)
  if (!changed) throw new Error('empty diff between tested parent and release candidate')
  const bump = spawnSync('bash', ['.github/scripts/is-release-bump.sh', greenSha, releaseSha], { encoding: 'utf8' })
  if (bump.status !== 0) throw new Error((bump.stderr || bump.stdout).trim() || 'release candidate is not a knope version bump')
  const packageJson = JSON.parse(git('show', `${releaseSha}:package.json`)) as { version?: unknown }
  if (typeof packageJson.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(packageJson.version)) {
    throw new Error('release candidate package.json has no valid semver version')
  }
  const releasePr = reviewedReleasePr(releaseSha)

  const emergencyOverride = overrideRequested()
  let regressionRunUrl = ''
  try {
    regressionRunUrl = greenRunUrl(greenSha)
  } catch (error) {
    if (!(error instanceof EvidenceError)) throw error
    if (!emergencyOverride) throw error
    console.log(`::warning::${error.message}; emergency override is in force`)
  }
  const overrideActor = emergencyOverride ? oneLine(process.env.OVERRIDE_ACTOR ?? '') : ''
  const overrideReason = emergencyOverride ? oneLine(process.env.OVERRIDE_REASON ?? '') : ''
  outputs({
    release_sha: releaseSha,
    green_sha: greenSha,
    regression_run_url: regressionRunUrl,
    version: packageJson.version,
    emergency_override: String(emergencyOverride),
    override_actor: overrideActor,
    override_reason: overrideReason,
  })
  const summary = process.env.GITHUB_STEP_SUMMARY
  if (summary) {
    appendFileSync(summary, [
      '### Exact-tested release gate',
      '',
      `- Release commit: \`${releaseSha}\``,
      `- Release PR: #${releasePr}`,
      `- Tested commit: \`${greenSha}\``,
      `- Full regression: ${regressionRunUrl || 'no valid green run URL'}`,
      emergencyOverride ? `- Emergency override by **${overrideActor}**: ${overrideReason}` : '- Emergency override: not used',
      '',
    ].join('\n'))
  }
  console.log(`Validated release ${releaseSha} (version ${packageJson.version}) on tested commit ${greenSha}`)
}

function evidence(): Evidence {
  const releaseSha = requireSha(process.env.RELEASE_SHA ?? '', 'RELEASE_SHA')
  const greenSha = requireSha(process.env.GREEN_SHA ?? '', 'GREEN_SHA')
  const emergencyOverride = overrideRequested()
  const regressionRunUrl = process.env.REGRESSION_RUN_URL ?? ''
  if (regressionRunUrl && !validRunUrl(regressionRunUrl, repo())) {
    throw new Error('REGRESSION_RUN_URL must be an Actions run URL for this repository')
  }
  if (!regressionRunUrl && !emergencyOverride) {
    throw new Error('release evidence has no regression run URL and no emergency override')
  }
  return {
    releaseSha,
    greenSha,
    regressionRunUrl,
    emergencyOverride,
    overrideActor: emergencyOverride ? oneLine(process.env.OVERRIDE_ACTOR ?? '') : '',
    overrideReason: emergencyOverride ? oneLine(process.env.OVERRIDE_REASON ?? '') : '',
  }
}

function evidenceMarkdown(value: Evidence): string {
  return [
    '',
    '---',
    '',
    '### Exact-tested release evidence',
    '',
    `- Release commit: \`${value.releaseSha}\``,
    `- Tested commit: \`${value.greenSha}\``,
    `- Full regression run: ${value.regressionRunUrl ? `[Actions run](${value.regressionRunUrl})` : 'no valid green run; emergency override recorded'}`,
    value.emergencyOverride ? `- Emergency override by **${value.overrideActor}**: ${value.overrideReason}` : '- Emergency override: not used',
    '',
  ].join('\n')
}

function addProvenance(path: string): void {
  const value = evidence()
  const document = JSON.parse(readFileSync(path, 'utf8')) as {
    invocation?: { configSource?: { digest?: { sha1?: string } }; parameters?: Record<string, unknown> }
    materials?: Array<{ digest?: { sha1?: string } }>
  }
  const invocation = document.invocation
  const materials = document.materials
  if (!invocation || invocation.configSource?.digest?.sha1 !== value.releaseSha) {
    throw new Error('provenance configSource digest must name the release commit')
  }
  if (!materials?.length || materials.some(material => material.digest?.sha1 !== value.releaseSha)) {
    throw new Error('every provenance material digest must name the release commit')
  }
  invocation.parameters = {
    ...invocation.parameters,
    releaseSha: value.releaseSha,
    testedSha: value.greenSha,
    fullRegressionRunUrl: value.regressionRunUrl,
    emergencyOverride: value.emergencyOverride ? { actor: value.overrideActor, reason: value.overrideReason } : null,
  }
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`)
}

if (import.meta.main) {
  try {
    const command = process.argv[2]
    if (command === 'select') select()
    else if (command === 'validate') validate()
    else if (command === 'evidence') console.log(evidenceMarkdown(evidence()))
    else if (command === 'provenance' && process.argv[3]) addProvenance(process.argv[3])
    else throw new Error('usage: exact-release.ts select|validate|evidence|provenance <path>')
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
