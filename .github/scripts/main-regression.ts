#!/usr/bin/env bun

import { appendFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

export const CLIENTS = ['desktop', 'android', 'ios'] as const
export type Client = typeof CLIENTS[number]
export type ClientOutcome = 'success' | 'failure' | 'none'
export const TRACKING_TITLE = '[main-canary] full regression is red'
export const RELEASE_READY_CONTEXT = 'llamenos/full-regression/release-ready'
export const clientContext = (client: Client): string => `llamenos/full-regression/${client}`

export interface RedEvidence {
  sha: string
  runUrl: string
}
export type RegressionState = Partial<Record<Client, RedEvidence>>
export interface TrackingIssue {
  number: number
  title: string
  body: string
}
export interface CommitStatus {
  context: string
  state: string
  target_url: string
  description: string
}
export interface RegressionIo {
  listIssues(): TrackingIssue[]
  getStatuses(sha: string): CommitStatus[]
  postStatus(sha: string, status: CommitStatus): void
  createIssue(title: string, body: string): number
  updateIssue(number: number, body: string): void
  commentIssue(number: number, body: string): void
  closeIssue(number: number): void
}
export interface RecordInput {
  sha: string
  runUrl: string
  outcomes: Record<Client, ClientOutcome>
  evidence: string
}
export type QueueTier = 'full' | 'smoke' | 'none'
export interface RouteDecision {
  forced: Record<Client, boolean>
  desktopTier: QueueTier
  androidTier: QueueTier
  iosTier: 'full' | 'smoke'
  reason: string
}

const STATE_MARKER = /<!-- main-full-regression-state\n([\s\S]*?)\n-->/
const validSha = (sha: string): boolean => /^[0-9a-f]{40}$/.test(sha)
const validRunUrl = (url: string): boolean => /^https:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/[0-9]+$/.test(url)
const queueTier = (requested: string): QueueTier =>
  requested === 'none' || requested === 'smoke' || requested === 'full' ? requested : 'full'

export function parseTrackingBody(body: string): RegressionState | null {
  const match = STATE_MARKER.exec(body)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[1]!) as { version?: unknown; red?: unknown }
    if (parsed.version !== 1 || typeof parsed.red !== 'object' || parsed.red === null || Array.isArray(parsed.red)) return null
    const state: RegressionState = {}
    for (const [client, evidence] of Object.entries(parsed.red)) {
      if (!(CLIENTS as readonly string[]).includes(client)) return null
      if (typeof evidence !== 'object' || evidence === null) return null
      const e = evidence as Record<string, unknown>
      if (typeof e.sha !== 'string' || !validSha(e.sha) || typeof e.runUrl !== 'string' || !validRunUrl(e.runUrl)) return null
      state[client as Client] = { sha: e.sha, runUrl: e.runUrl }
    }
    return state
  } catch {
    return null
  }
}

function renderTrackingBody(input: RecordInput, state: RegressionState): string {
  const red = CLIENTS.filter(client => state[client] !== undefined)
  const lines = [
    '<!-- main-full-regression-state',
    JSON.stringify({ version: 1, red: state }),
    '-->',
    '',
    'The scheduled full regression is red. Every listed client is forced to its FULL merge-queue tier until an all-client green full regression records release-ready evidence on the queue target\'s current SHA.',
    '',
    `**Latest tested commit:** \`${input.sha}\``,
    `**Latest run:** ${input.runUrl}`,
    '',
    '### Forced FULL clients',
    ...red.map(client => {
      const evidence = state[client]!
      return `- **${client}** — first failing tested commit \`${evidence.sha}\`; [evidence run](${evidence.runUrl})`
    }),
    '',
    input.evidence,
  ]
  return lines.join('\n')
}

function readState(issues: TrackingIssue[]): RegressionState {
  const state: RegressionState = {}
  for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
    const parsed = parseTrackingBody(issue.body)
    if (parsed === null) throw new Error(`tracking issue #${issue.number} has unreadable state`)
    for (const client of CLIENTS) {
      if (parsed[client]) state[client] = parsed[client]
    }
  }
  return state
}

function postStatus(io: RegressionIo, sha: string, runUrl: string, context: string, state: 'success' | 'failure'): void {
  io.postStatus(sha, {
    context,
    state,
    target_url: runUrl,
    description: `Full regression ${state === 'success' ? 'green' : 'red'} at ${sha}`,
  })
}

export function recordRegression(io: RegressionIo, input: RecordInput): RegressionState {
  if (!validSha(input.sha)) throw new Error('the tested commit must be a full 40-character SHA')
  if (!validRunUrl(input.runUrl)) throw new Error('the evidence URL must be the Actions run URL')
  for (const client of CLIENTS) {
    if (!['success', 'failure', 'none'].includes(input.outcomes[client])) throw new Error(`${client} has no usable verdict`)
  }

  const issues = io.listIssues().filter(issue => issue.title.startsWith('[main-canary]')).sort((a, b) => a.number - b.number)
  const allGreen = CLIENTS.every(client => input.outcomes[client] === 'success')
  const anyRed = CLIENTS.some(client => input.outcomes[client] === 'failure')
  let previous: RegressionState
  try {
    previous = readState(issues)
  } catch {
    previous = {}
    if (!allGreen) {
      for (const client of CLIENTS) previous[client] = { sha: input.sha, runUrl: input.runUrl }
    }
  }

  for (const client of CLIENTS) {
    const outcome = input.outcomes[client]
    if (outcome !== 'none') postStatus(io, input.sha, input.runUrl, clientContext(client), outcome)
  }
  if (allGreen || anyRed) postStatus(io, input.sha, input.runUrl, RELEASE_READY_CONTEXT, allGreen ? 'success' : 'failure')

  const next: RegressionState = allGreen ? {} : { ...previous }
  if (!allGreen) {
    for (const client of CLIENTS) {
      if (input.outcomes[client] === 'failure') next[client] = { sha: input.sha, runUrl: input.runUrl }
    }
  }

  const body = renderTrackingBody(input, next)
  if (CLIENTS.some(client => next[client] !== undefined)) {
    if (issues.length === 0) {
      io.createIssue(TRACKING_TITLE, body)
    } else {
      io.updateIssue(issues[0]!.number, body)
      io.commentIssue(issues[0]!.number, input.evidence || `Full regression evidence: ${input.runUrl}`)
      for (const duplicate of issues.slice(1)) {
        io.commentIssue(duplicate.number, `Superseded by #${issues[0]!.number}; the full-regression tracker is kept singular.`)
        io.closeIssue(duplicate.number)
      }
    }
  } else if (allGreen) {
    for (const issue of issues) {
      io.commentIssue(issue.number, `Full regression green again at \`${input.sha}\`. Evidence: ${input.runUrl}`)
      io.closeIssue(issue.number)
    }
  }
  return next
}

export function routeRegression(
  io: RegressionIo,
  currentSha: string,
  requestedIosTier: string,
  requestedDesktopTier = 'full',
  requestedAndroidTier = 'full',
): RouteDecision {
  if (!validSha(currentSha)) throw new Error('the merge queue target SHA is missing or invalid')
  const forced: Record<Client, boolean> = { desktop: false, android: false, ios: false }
  let desktopTier = queueTier(requestedDesktopTier)
  let androidTier = queueTier(requestedAndroidTier)
  let iosTier: 'full' | 'smoke' = requestedIosTier === 'smoke' ? 'smoke' : 'full'
  const issues = io.listIssues().filter(issue => issue.title.startsWith('[main-canary]'))
  if (issues.length === 0) return { forced, desktopTier, androidTier, iosTier, reason: 'no red full-regression tracker' }

  let state: RegressionState
  try {
    state = readState(issues)
  } catch {
    for (const client of CLIENTS) forced[client] = true
    return { forced, desktopTier: 'full', androidTier: 'full', iosTier: 'full', reason: 'the red full-regression tracker is malformed' }
  }
  const ready = io.getStatuses(currentSha).find(status => status.context === RELEASE_READY_CONTEXT)
  const recovered = ready?.state === 'success'
    && ready.target_url !== undefined
    && validRunUrl(ready.target_url)
    && ready.description?.includes(currentSha) === true
  if (recovered) return { forced, desktopTier, androidTier, iosTier, reason: `green full regression on current target ${currentSha}` }

  for (const client of CLIENTS) forced[client] = state[client] !== undefined
  if (forced.desktop) desktopTier = 'full'
  if (forced.android) androidTier = 'full'
  if (forced.ios) iosTier = 'full'
  return { forced, desktopTier, androidTier, iosTier, reason: 'current target has no readable all-client green release-ready verdict' }
}

class GhCli implements RegressionIo {
  constructor(private readonly repo: string) {}

  private gh(args: string[]): string {
    const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    if (result.status !== 0) throw new Error(`gh ${args[0] ?? ''} failed: ${(result.stderr || result.stdout).trim()}`)
    return result.stdout
  }

  listIssues(): TrackingIssue[] {
    const output = this.gh(['api', '--paginate', `repos/${this.repo}/issues?state=open&labels=ci&per_page=100`, '--jq', '.[]'])
    const raw = output.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    return raw.flatMap(issue => {
      if (typeof issue.number !== 'number' || typeof issue.title !== 'string' || !issue.title.startsWith('[main-canary]') || issue.pull_request !== undefined) return []
      return [{ number: issue.number, title: issue.title, body: typeof issue.body === 'string' ? issue.body : '' }]
    })
  }

  getStatuses(sha: string): CommitStatus[] {
    const raw = JSON.parse(this.gh(['api', `repos/${this.repo}/commits/${sha}/statuses?per_page=100`])) as Array<Record<string, unknown>>
    return raw.flatMap(status => {
      if (typeof status.context !== 'string' || typeof status.state !== 'string') return []
      return [{
        context: status.context,
        state: status.state,
        target_url: typeof status.target_url === 'string' ? status.target_url : '',
        description: typeof status.description === 'string' ? status.description : '',
      }]
    })
  }

  postStatus(sha: string, status: CommitStatus): void {
    this.gh([
      'api', '-X', 'POST', `repos/${this.repo}/statuses/${sha}`,
      '-f', `state=${status.state}`,
      '-f', `target_url=${status.target_url}`,
      '-f', `description=${status.description}`,
      '-f', `context=${status.context}`,
    ])
  }

  createIssue(title: string, body: string): number {
    const raw = JSON.parse(this.gh([
      'api', '-X', 'POST', `repos/${this.repo}/issues`,
      '-f', `title=${title}`, '-f', `body=${body}`, '-f', 'labels[]=ci',
    ])) as { number?: unknown }
    if (typeof raw.number !== 'number') throw new Error('GitHub returned no issue number')
    return raw.number
  }

  updateIssue(number: number, body: string): void {
    this.gh(['api', '-X', 'PATCH', `repos/${this.repo}/issues/${number}`, '-f', `body=${body}`])
  }

  commentIssue(number: number, body: string): void {
    this.gh(['api', '-X', 'POST', `repos/${this.repo}/issues/${number}/comments`, '-f', `body=${body}`])
  }

  closeIssue(number: number): void {
    this.gh(['api', '-X', 'PATCH', `repos/${this.repo}/issues/${number}`, '-f', 'state=closed'])
  }
}

function output(values: Record<string, string>): void {
  const path = process.env.GITHUB_OUTPUT
  if (!path) throw new Error('GITHUB_OUTPUT is not set')
  appendFileSync(path, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''))
}

function routeCli(): void {
  const requestedIosTier = process.env.IOS_TIER ?? 'full'
  const requestedDesktopTier = process.env.DESKTOP_TIER ?? 'full'
  const requestedAndroidTier = process.env.ANDROID_TIER ?? 'full'
  if (process.env.EVENT_NAME !== 'merge_group') {
    output({
      desktop_forced_full: 'false',
      android_forced_full: 'false',
      ios_forced_full: 'false',
      desktop_tier: queueTier(requestedDesktopTier),
      android_tier: queueTier(requestedAndroidTier),
      ios_tier: requestedIosTier === 'smoke' ? 'smoke' : 'full',
    })
    return
  }
  try {
    const decision = routeRegression(new GhCli(process.env.REPO ?? ''), process.env.CURRENT_SHA ?? '', requestedIosTier, requestedDesktopTier, requestedAndroidTier)
    output({
      desktop_forced_full: String(decision.forced.desktop),
      android_forced_full: String(decision.forced.android),
      ios_forced_full: String(decision.forced.ios),
      desktop_tier: decision.desktopTier,
      android_tier: decision.androidTier,
      ios_tier: decision.iosTier,
    })
    console.log(decision.reason)
  } catch (error) {
    console.log(`::warning::Full-regression state could not be read; every client stays FULL: ${error instanceof Error ? error.message : String(error)}`)
    output({ desktop_forced_full: 'true', android_forced_full: 'true', ios_forced_full: 'true', desktop_tier: 'full', android_tier: 'full', ios_tier: 'full' })
  }
}

function recordCli(): void {
  if (process.env.RELEASE_ELIGIBLE !== 'true') {
    console.log('Not a main-branch run: no release-ready or stop-the-line state was written.')
    return
  }
  const evidenceFile = process.env.EVIDENCE_FILE
  const input: RecordInput = {
    sha: process.env.SHA ?? '',
    runUrl: process.env.RUN_URL ?? '',
    outcomes: {
      desktop: (process.env.DESKTOP_RESULT ?? 'none') as ClientOutcome,
      android: (process.env.ANDROID_RESULT ?? 'none') as ClientOutcome,
      ios: (process.env.IOS_RESULT ?? 'none') as ClientOutcome,
    },
    evidence: evidenceFile ? readFileSync(evidenceFile, 'utf8') : '',
  }
  const state = recordRegression(new GhCli(process.env.REPO ?? ''), input)
  const red = CLIENTS.filter(client => state[client] !== undefined)
  console.log(red.length === 0 ? `Release-ready full regression recorded at ${input.sha}` : `Forced FULL clients: ${red.join(', ')}`)
}

if (import.meta.main) {
  try {
    const command = process.argv[2]
    if (command === 'route') routeCli()
    else if (command === 'record') recordCli()
    else throw new Error('usage: main-regression.ts route|record')
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
