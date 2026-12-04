/**
 * The review volley's GitHub client (spec §5.1, §7): per-expert installation
 * tokens, conditional REST reads, the two GraphQL reads REST cannot do
 * (review threads, merge-queue entries), and the bare write transport
 * (`restPost`, `graphql`) that only the poster (poster.ts) drives.
 *
 * Secret hygiene follows github-app.ts: a token never appears in an error,
 * and a response body is never echoed, only GitHub's scrubbed `message`.
 *
 * Rate limits (Task 7, carry 12): a 403 or 429 that says so blocks the
 * resource until `retry-after` or `x-ratelimit-reset`; and the core limit is
 * shared with the rest of the fleet, so once `x-ratelimit-remaining` falls
 * under `CORE_FLOOR` the client stops until the reset. A 304 is free.
 */
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { REPO } from '../gh.js'
import {
  APP_ID_ENV, APP_INSTALLATION_ENV, APP_KEY_PATH_ENV, GITHUB_API, describeRecorderFailure, githubErrorDetail,
  mintInstallationToken, reviewAppKeyPath, scrubSecrets, type MintTokenOptions,
} from '../github-app.js'
import { resolveFleetHomePath } from '../paths.js'
import type { Expert } from './roster.js'

// ---------------------------------------------------------------------------
// Expert installation tokens
// ---------------------------------------------------------------------------

/** GitHub installation tokens live one hour from creation. */
export const INSTALLATION_TOKEN_LIFETIME_MS = 60 * 60_000
/** A cached token is dropped this long before it expires. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000

export interface ExpertTokenOptions {
  env?: Record<string, string | undefined>
  now?: () => number
  /** The exchange; `mintInstallationToken` by default. */
  mint?: (opts: MintTokenOptions) => Promise<string>
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>()
/** Which expert first minted with each App id and each key file, this process. */
const appOwners = new Map<string, string>()
const keyOwners = new Map<string, string>()

/** Forget every cached expert token and App claim (tests; a key rotation). */
export function clearExpertTokens(): void {
  tokenCache.clear()
  readCache.clear()
  appOwners.clear()
  keyOwners.clear()
}

function canonicalPath(p: string): string {
  const abs = resolve(p)
  return existsSync(abs) ? realpathSync(abs) : abs
}

/**
 * The App an expert mints as, CLAIMED for it, or a throw when it is the gate
 * App or another expert's. An expert token must never be the gate App's
 * (that App alone posts `fleet/review`), and two experts must never share an
 * App or a key, or one expert's review would carry the other's identity.
 * `loadRoster` refuses the same up front; this re-checks the resolved values
 * at mint time. Check and claim are one synchronous step, so two concurrent
 * mints can never both pass before either claims.
 */
export function expertApp(
  expert: Pick<Expert, 'name' | 'appIdEnv' | 'keyFile'>, env: Record<string, string | undefined>,
): { appId: string; keyPath: string } {
  if (expert.appIdEnv === APP_ID_ENV || expert.appIdEnv.startsWith('FLEET_REVIEW_APP_')) {
    throw new VolleyGitHubError(`expert ${expert.name}: ${expert.appIdEnv} is the gate App's id variable`)
  }
  const appId = (env[expert.appIdEnv] ?? '').trim()
  if (appId === '') throw new VolleyGitHubError(`expert ${expert.name}: ${expert.appIdEnv} is not set`)
  const gateAppId = (env[APP_ID_ENV] ?? '').trim()
  if (appId === gateAppId) throw new VolleyGitHubError(`expert ${expert.name}: ${expert.appIdEnv} names the gate App`)
  const keyPath = canonicalPath(resolveFleetHomePath(expert.keyFile))
  if (keyPath === canonicalPath(reviewAppKeyPath(env))) throw new VolleyGitHubError(`expert ${expert.name}: its key file is the gate App's key`)
  const appOwner = appOwners.get(appId)
  if (appOwner !== undefined && appOwner !== expert.name) throw new VolleyGitHubError(`expert ${expert.name}: shares its App with ${appOwner}`)
  const keyOwner = keyOwners.get(keyPath)
  if (keyOwner !== undefined && keyOwner !== expert.name) throw new VolleyGitHubError(`expert ${expert.name}: shares its key file with ${keyOwner}`)
  appOwners.set(appId, expert.name)
  keyOwners.set(keyPath, expert.name)
  return { appId, keyPath }
}

/**
 * The expert App's installation token, minted from its own App id
 * (`expert.appIdEnv`) and key (`expert.keyFile`) after `expertApp` has
 * refused the gate App and a shared App or key, cached until five minutes
 * before it expires. `mintInstallationToken` returns no expiry, so the expiry
 * is taken as an hour from the moment BEFORE the request: never later than
 * GitHub's own, so a cached token is never used past its life. The shared
 * `FLEET_REVIEW_APP_INSTALLATION_ID` is never passed on: it names the gate
 * App's installation, not this expert's, so the installation is resolved by
 * owner for each expert App.
 */
export async function expertToken(expert: Pick<Expert, 'name' | 'appIdEnv' | 'keyFile'>, opts: ExpertTokenOptions = {}): Promise<string> {
  const now = opts.now ?? Date.now
  const cached = tokenCache.get(expert.name)
  if (cached !== undefined && now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) return cached.token
  tokenCache.delete(expert.name)
  const base = opts.env ?? process.env
  const { appId, keyPath } = expertApp(expert, base)
  const env: Record<string, string | undefined> = {
    ...base,
    [APP_ID_ENV]: appId,
    [APP_KEY_PATH_ENV]: keyPath,
    [APP_INSTALLATION_ENV]: undefined,
  }
  const mintedAt = now()
  const token = await (opts.mint ?? mintInstallationToken)({ env, now })
  tokenCache.set(expert.name, { token, expiresAt: mintedAt + INSTALLATION_TOKEN_LIFETIME_MS })
  return token
}

/**
 * What the daemon's read token may do: read code, pull requests and metadata,
 * nothing else. It goes in the access-token request, so GitHub mints a token
 * with exactly these permissions even though the expert App holds writes.
 */
export const READ_PERMISSIONS = { contents: 'read', pull_requests: 'read', metadata: 'read' } as const

const readCache = new Map<string, { token: string; expiresAt: number }>()

/**
 * The daemon's read token (polls, fetches, the clone): an installation token
 * of one expert's App, DOWN-SCOPED to `READ_PERMISSIONS` in the access-token
 * request. Never the author's write token, never the gate App's (which holds
 * no read permission). Kept in memory, like `expertToken`, until five minutes
 * before its hour is up; never written anywhere. The credential rail admits
 * only the daemon to this export.
 */
export async function readToken(expert: Pick<Expert, 'name' | 'appIdEnv' | 'keyFile'>, opts: ExpertTokenOptions = {}): Promise<string> {
  const now = opts.now ?? Date.now
  const cached = readCache.get(expert.name)
  if (cached !== undefined && now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) return cached.token
  readCache.delete(expert.name)
  const base = opts.env ?? process.env
  const { appId, keyPath } = expertApp(expert, base)
  const env: Record<string, string | undefined> = { ...base, [APP_ID_ENV]: appId, [APP_KEY_PATH_ENV]: keyPath, [APP_INSTALLATION_ENV]: undefined }
  const mintedAt = now()
  const token = await (opts.mint ?? mintInstallationToken)({ env, now, permissions: READ_PERMISSIONS })
  readCache.set(expert.name, { token, expiresAt: mintedAt + INSTALLATION_TOKEN_LIFETIME_MS })
  return token
}

// ---------------------------------------------------------------------------
// HTTP with headers
// ---------------------------------------------------------------------------

export interface VolleyHttpRequest {
  method: 'GET' | 'POST'
  url: string
  headers: Record<string, string>
  body?: string
}

export interface VolleyHttpResponse {
  status: number
  /** Header names lower-cased. */
  headers: Record<string, string>
  body: string
}

export type VolleyHttp = (req: VolleyHttpRequest) => Promise<VolleyHttpResponse>

/** In-process `fetch`, never `gh`: see github-app.ts's `fetchAppHttp`. */
export const fetchVolleyHttp: VolleyHttp = async (req) => {
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body })
  const headers: Record<string, string> = {}
  res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
  return { status: res.status, headers, body: await res.text() }
}

/** `https://api.github.com/repos/<REPO>/<path>`. */
export function repoApiUrl(path: string): string {
  return `${GITHUB_API}/repos/${REPO}/${path}`
}

/** One scrubbed line for any failure, for logs and poll reports. */
export function describeFailure(e: unknown): string {
  return describeRecorderFailure(e)
}

export class VolleyGitHubError extends Error {
  constructor(message: string, secrets: readonly string[] = []) {
    super(scrubSecrets(message, secrets))
    this.name = 'VolleyGitHubError'
  }
}

/** A read refused because the rate gate is closed; nothing was sent. */
export class RateLimitedError extends VolleyGitHubError {
  constructor(readonly resource: string, readonly until: number) {
    super(`GitHub ${resource} rate limit: backing off until ${new Date(until).toISOString()}`)
    this.name = 'RateLimitedError'
  }
}

/** The fleet shares the core limit: the volley never takes it below this. */
export const CORE_FLOOR = 1500
/** A 403/429 rate limit with no usable retry header waits this long. */
export const DEFAULT_BACKOFF_MS = 60_000

/**
 * Per-resource back-off (`core`, `graphql`, ...), from response headers.
 * One gate is shared by every request a poller makes with one token.
 */
export class RateGate {
  private readonly until = new Map<string, number>()

  blockedUntil(resource: string, now: number): number | undefined {
    const t = this.until.get(resource)
    return t !== undefined && t > now ? t : undefined
  }

  assertOpen(resource: string, now: number): void {
    const t = this.blockedUntil(resource, now)
    if (t !== undefined) throw new RateLimitedError(resource, t)
  }

  /** Record what a response says about the limit. Returns the back-off end, if any. */
  observe(fallbackResource: string, res: VolleyHttpResponse, now: number): number | undefined {
    const resource = res.headers['x-ratelimit-resource'] ?? fallbackResource
    const remaining = Number(res.headers['x-ratelimit-remaining'])
    const resetMs = Number(res.headers['x-ratelimit-reset']) * 1000
    const retryAfter = Number(res.headers['retry-after'])
    let until: number | undefined
    if (res.status === 403 || res.status === 429) {
      if (Number.isFinite(retryAfter) && res.headers['retry-after'] !== undefined) until = now + retryAfter * 1000
      else if (remaining === 0 && Number.isFinite(resetMs)) until = resetMs
      else if (res.status === 429 || /rate limit/i.test(res.body)) until = now + DEFAULT_BACKOFF_MS
    }
    if (until === undefined && resource === 'core' && Number.isFinite(remaining) && remaining < CORE_FLOOR) {
      until = Number.isFinite(resetMs) && resetMs > now ? resetMs : now + DEFAULT_BACKOFF_MS
    }
    if (until === undefined) return undefined
    this.until.set(resource, Math.max(until, this.until.get(resource) ?? 0))
    return until
  }
}

/** The gate shared by callers that pass none. */
const defaultRate = new RateGate()

function apiHeaders(token: string): Record<string, string> {
  return {
    authorization: `token ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'llamenos-fleet',
  }
}

async function send(http: VolleyHttp, req: VolleyHttpRequest, token: string, what: string): Promise<VolleyHttpResponse> {
  try {
    return await http(req)
  } catch (e) {
    throw new VolleyGitHubError(`${what} failed: ${describeRecorderFailure(e, [token])}`, [token])
  }
}

function refuse(what: string, res: VolleyHttpResponse, token: string, rate: RateGate, resource: string, now: number): never {
  const until = rate.observe(resource, res, now)
  if (until !== undefined) throw new RateLimitedError(res.headers['x-ratelimit-resource'] ?? resource, until)
  throw new VolleyGitHubError(`${what} failed: HTTP ${res.status} — ${githubErrorDetail(res.body, [token])}`, [token])
}

export interface EtagGetOptions {
  /** The ETag of the copy the caller holds; sent as `If-None-Match`. */
  etag?: string
  http?: VolleyHttp
  rate?: RateGate
  now?: () => number
}

export type EtagResult =
  | { status: 200; body: unknown; etag: string | undefined }
  | { status: 304; etag: string | undefined }

/**
 * A conditional GET. 304 means the caller's copy is current (and cost no
 * quota). Anything but 200/304 throws: a rate limit as `RateLimitedError`
 * (after recording the back-off), the rest as `VolleyGitHubError`.
 */
export async function etagGet(url: string, token: string, opts: EtagGetOptions = {}): Promise<EtagResult> {
  const http = opts.http ?? fetchVolleyHttp
  const rate = opts.rate ?? defaultRate
  const now = opts.now ?? Date.now
  rate.assertOpen('core', now())
  const headers = apiHeaders(token)
  if (opts.etag !== undefined) headers['if-none-match'] = opts.etag
  const what = `GET ${url.replace(GITHUB_API, '')}`
  const res = await send(http, { method: 'GET', url, headers }, token, what)
  if (res.status === 304) {
    rate.observe('core', res, now())
    return { status: 304, etag: res.headers['etag'] ?? opts.etag }
  }
  if (res.status !== 200) refuse(what, res, token, rate, 'core', now())
  rate.observe('core', res, now())
  let body: unknown
  try {
    body = JSON.parse(res.body)
  } catch {
    throw new VolleyGitHubError(`${what} returned a body that is not JSON`, [token])
  }
  return { status: 200, body, etag: res.headers['etag'] }
}

export interface GraphqlOptions {
  http?: VolleyHttp
  rate?: RateGate
  now?: () => number
}

/** The exact request body `graphql` sends: the poster's dry run writes the same bytes. */
export function graphqlBody(query: string, variables: Record<string, unknown>): string {
  return JSON.stringify({ query, variables })
}

/** One GraphQL query or mutation. GraphQL errors throw; `data` is returned unvalidated. */
export async function graphql(query: string, variables: Record<string, unknown>, token: string, opts: GraphqlOptions = {}): Promise<unknown> {
  const http = opts.http ?? fetchVolleyHttp
  const rate = opts.rate ?? defaultRate
  const now = opts.now ?? Date.now
  rate.assertOpen('graphql', now())
  const what = 'GraphQL query'
  const res = await send(http, {
    method: 'POST', url: `${GITHUB_API}/graphql`,
    headers: { ...apiHeaders(token), 'content-type': 'application/json' },
    body: graphqlBody(query, variables),
  }, token, what)
  if (res.status !== 200) refuse(what, res, token, rate, 'graphql', now())
  rate.observe('graphql', res, now())
  let parsed: { data?: unknown; errors?: { message?: unknown; type?: unknown }[] }
  try {
    parsed = JSON.parse(res.body) as typeof parsed
  } catch {
    throw new VolleyGitHubError(`${what} returned a body that is not JSON`, [token])
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    if (parsed.errors.some((e) => e.type === 'RATE_LIMITED')) {
      // GraphQL reports its limit in a 200 body; back off as for a bare 429.
      const until = rate.observe('graphql', { status: 429, headers: {}, body: '' }, now()) ?? now() + DEFAULT_BACKOFF_MS
      throw new RateLimitedError('graphql', until)
    }
    const first = parsed.errors[0]?.message
    const msg = typeof first === 'string' ? first.replace(/\s+/g, ' ').slice(0, 200) : 'unknown error'
    throw new VolleyGitHubError(`${what} failed: ${msg}`, [token])
  }
  return parsed.data
}

/**
 * One REST write. `body` is sent exactly as given (the poster's dry run
 * records the same string). 200 and 201 return the parsed body; anything
 * else throws like `etagGet`, a rate limit as `RateLimitedError`.
 */
export async function restPost(url: string, body: string, token: string, opts: GraphqlOptions = {}): Promise<unknown> {
  const http = opts.http ?? fetchVolleyHttp
  const rate = opts.rate ?? defaultRate
  const now = opts.now ?? Date.now
  rate.assertOpen('core', now())
  const what = `POST ${url.replace(GITHUB_API, '')}`
  const res = await send(http, {
    method: 'POST', url, headers: { ...apiHeaders(token), 'content-type': 'application/json' }, body,
  }, token, what)
  if (res.status !== 200 && res.status !== 201) refuse(what, res, token, rate, 'core', now())
  rate.observe('core', res, now())
  try {
    return JSON.parse(res.body) as unknown
  } catch {
    throw new VolleyGitHubError(`${what} returned a body that is not JSON`, [token])
  }
}

// ---------------------------------------------------------------------------
// GraphQL reads: review threads, merge queue
// ---------------------------------------------------------------------------

/** One review-thread comment as the poller keeps it. `by` is a REST-style
 *  login: a Bot's GraphQL login gains its `[bot]` suffix, nothing else does. */
export interface ThreadComment {
  id: number
  by: string
  body: string
  at: string
  /** The review this comment was submitted in. */
  reviewId: number | null
  /** Logins that reacted 👎. */
  thumbsDown: string[]
}

/** A review thread as GitHub reports it, before identities are applied. */
export interface RawThread {
  id: string
  path: string
  resolved: boolean
  outdated: boolean
  /** `resolvedBy`'s REST-style login (`restLogin`); null when GitHub names no one. */
  resolvedByLogin: string | null
  /** The anchor line in the head's version of the file; absent when GitHub
   *  gives none (an outdated thread, a file-level comment). */
  line?: number
  comments: ThreadComment[]
  /** GitHub holds more comments than were read (over `THREAD_COMMENT_PAGE`). */
  truncated: boolean
}

export const THREAD_PAGE = 50
/** Review ids read with the threads, to show which reviews the read reflects. */
export const REVIEW_COVER_PAGE = 100

/**
 * One read of a PR's threads, with the reviews GitHub held when it began.
 * A review the REST read returned but this set lacks was submitted after
 * the threads were read: its threads may be missing, so it waits (`covers`).
 */
export interface ThreadRead {
  threads: RawThread[]
  reviewIds: number[]
  /** More reviews exist than `reviewIds` lists. */
  reviewsTruncated: boolean
}

/** Does the thread read reflect review `id`? When the id list was cut short,
 *  an id no newer than the newest listed is taken as reflected. */
export function covers(read: Pick<ThreadRead, 'reviewIds' | 'reviewsTruncated'>, id: number): boolean {
  if (read.reviewIds.includes(id)) return true
  return read.reviewsTruncated && read.reviewIds.length > 0 && id <= Math.max(...read.reviewIds)
}
export const THREAD_COMMENT_PAGE = 100

const THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviews(last: ${REVIEW_COVER_PAGE}) { totalCount nodes { databaseId } }
      reviewThreads(first: ${THREAD_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line
          resolvedBy { __typename login }
          comments(first: ${THREAD_COMMENT_PAGE}) {
            totalCount
            nodes {
              databaseId body createdAt
              author { __typename login }
              pullRequestReview { databaseId }
              reactions(content: THUMBS_DOWN, first: 20) { nodes { user { login } } }
            }
          }
        }
      }
    }
  }
}`

interface GqlAuthor { __typename?: unknown; login?: unknown }
interface GqlComment {
  databaseId?: unknown; body?: unknown; createdAt?: unknown; author?: GqlAuthor | null
  pullRequestReview?: { databaseId?: unknown } | null
  reactions?: { nodes?: ({ user?: { login?: unknown } | null } | null)[] | null } | null
}
interface GqlThread {
  id?: unknown; isResolved?: unknown; isOutdated?: unknown; path?: unknown; line?: unknown
  resolvedBy?: GqlAuthor | null
  comments?: { totalCount?: unknown; nodes?: (GqlComment | null)[] | null } | null
}

/**
 * GraphQL names a Bot by its App slug (`volley-security`), REST by
 * `volley-security[bot]`. Only an author GraphQL says is a `Bot` gets the
 * suffix: a user who registered the bare slug stays that user, and an
 * author with no `__typename` stays unsuffixed, so it can never pass for an
 * expert App.
 */
export function restLogin(author: GqlAuthor | null | undefined): string {
  const login = typeof author?.login === 'string' ? author.login : ''
  if (author?.__typename === 'Bot' && login !== '' && !login.endsWith('[bot]')) return `${login}[bot]`
  return login
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null)

/** Parse one page of `THREADS_QUERY`'s threads. Throws on a malformed node. */
export function parseThreads(nodes: readonly (GqlThread | null)[]): RawThread[] {
  return nodes.map((t) => {
    if (t === null || typeof t.id !== 'string' || typeof t.isResolved !== 'boolean') {
      throw new VolleyGitHubError('a review thread came back without an id or resolution state')
    }
    const comments = (t.comments?.nodes ?? []).map((c): ThreadComment => {
      const id = int(c?.databaseId)
      if (c === null || id === null) throw new VolleyGitHubError(`thread ${t.id}: a comment came back without an id`)
      return {
        id, by: restLogin(c.author), body: str(c.body), at: str(c.createdAt),
        reviewId: int(c.pullRequestReview?.databaseId),
        thumbsDown: (c.reactions?.nodes ?? []).map((r) => str(r?.user?.login)).filter((l) => l !== ''),
      }
    })
    const total = int(t.comments?.totalCount) ?? comments.length
    const resolver = restLogin(t.resolvedBy)
    const line = int(t.line)
    return {
      id: t.id, path: str(t.path), resolved: t.isResolved, outdated: t.isOutdated === true,
      resolvedByLogin: resolver !== '' ? resolver : null,
      ...(line !== null && line > 0 ? { line } : {}),
      comments, truncated: total > comments.length,
    }
  })
}

export interface GraphqlReader {
  query(query: string, variables: Record<string, unknown>): Promise<unknown>
}

function repoVars(): { owner: string; name: string } {
  const [owner = '', name = ''] = REPO.split('/')
  return { owner, name }
}

/** Every review thread of `pr`, all pages, with the review ids GitHub held
 *  when the first page was read (the earliest, so the most conservative). */
export async function fetchThreads(pr: number, gql: GraphqlReader): Promise<ThreadRead> {
  const out: RawThread[] = []
  let cover: Pick<ThreadRead, 'reviewIds' | 'reviewsTruncated'> | undefined
  let after: string | null = null
  for (;;) {
    const data = await gql.query(THREADS_QUERY, { ...repoVars(), pr, after }) as {
      repository?: { pullRequest?: {
        reviews?: { totalCount?: unknown; nodes?: ({ databaseId?: unknown } | null)[] }
        reviewThreads?: { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown }; nodes?: (GqlThread | null)[] }
      } | null }
    } | null
    const pull = data?.repository?.pullRequest
    const page = pull?.reviewThreads
    if (page === undefined || !Array.isArray(page.nodes)) throw new VolleyGitHubError(`PR #${pr}: no reviewThreads in the GraphQL response`)
    if (cover === undefined) {
      const nodes = pull?.reviews?.nodes
      if (!Array.isArray(nodes)) throw new VolleyGitHubError(`PR #${pr}: no reviews in the GraphQL response`)
      const reviewIds = nodes.map((n) => int(n?.databaseId)).filter((n): n is number => n !== null)
      cover = { reviewIds, reviewsTruncated: (int(pull?.reviews?.totalCount) ?? 0) > reviewIds.length }
    }
    out.push(...parseThreads(page.nodes))
    if (page.pageInfo?.hasNextPage !== true) return { threads: out, ...cover }
    if (typeof page.pageInfo.endCursor !== 'string') throw new VolleyGitHubError(`PR #${pr}: reviewThreads page has no cursor`)
    after = page.pageInfo.endCursor
  }
}

export interface QueueEntry {
  /** The merge-group commit. */
  sha: string
  pr: number
}

export const QUEUE_BRANCH = 'main'

const QUEUE_QUERY = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: $branch) {
      entries(first: 100) { nodes { headCommit { oid } pullRequest { number } } }
    }
  }
}`

/** The merge queue's live entries (spec §8, A4): each group sha with its PR. */
export async function fetchMergeQueue(gql: GraphqlReader): Promise<QueueEntry[]> {
  const data = await gql.query(QUEUE_QUERY, { ...repoVars(), branch: QUEUE_BRANCH }) as {
    repository?: { mergeQueue?: { entries?: { nodes?: ({ headCommit?: { oid?: unknown } | null; pullRequest?: { number?: unknown } | null } | null)[] } } | null }
  } | null
  const queue = data?.repository?.mergeQueue
  if (queue === null) return []
  const nodes = queue?.entries?.nodes
  if (!Array.isArray(nodes)) throw new VolleyGitHubError('no mergeQueue entries in the GraphQL response')
  return nodes.map((n) => {
    const sha = str(n?.headCommit?.oid)
    const pr = int(n?.pullRequest?.number)
    if (!/^[0-9a-f]{40}$/.test(sha) || pr === null) throw new VolleyGitHubError('a merge-queue entry came back without a group sha or PR')
    return { sha, pr }
  })
}

/**
 * The only GraphQL documents the daemon's reader sends (ruling R44): the
 * thread read and the merge-queue read, matched on their exact text. No
 * parser decides what a document does; anything not listed here is refused
 * before a request is made, so the read token can never carry a mutation.
 */
export const READ_QUERIES: ReadonlySet<string> = new Set([THREADS_QUERY, QUEUE_QUERY])

/** A `GraphqlReader` over `graphql`, with one token and rate gate. It sends
 *  only the documents in `READ_QUERIES`, by exact text; any other document
 *  is refused before anything is sent. */
export function graphqlReader(token: () => Promise<string>, opts: GraphqlOptions = {}): GraphqlReader {
  return {
    query: async (q, v) => {
      if (!READ_QUERIES.has(q)) throw new VolleyGitHubError('the GraphQL reader sends only its known read queries (READ_QUERIES)')
      return graphql(q, v, await token(), opts)
    },
  }
}
