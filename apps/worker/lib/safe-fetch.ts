import { resolveExternalTarget, type ExternalTarget } from './ssrf-guard'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
/** Redirect hops followed while the guard is on — each one is re-resolved and re-judged. */
const MAX_REDIRECTS = 5

export interface SafeFetchOptions extends RequestInit {
  /** Timeout in milliseconds (default: 30000, max: 120000) */
  timeoutMs?: number
  /**
   * Whether to validate the destination against SSRF rules.
   * B-M16: Defaults to true — callers hitting known-internal services
   * (health checks, SIP bridge, Signal notifier) must explicitly opt out.
   *
   * With the guard on, the host is RESOLVED, every address it resolves to must
   * be public (the deploy-declared sidecar hosts excepted — see
   * `sidecarHostAllowlist`), the connection is made to the very address that
   * was checked, and each redirect hop is re-judged the same way (#2155).
   */
  ssrfGuard?: boolean
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** Headers a redirect to another origin may still carry (lower-case; Headers iterates lower-case). */
const CROSS_ORIGIN_SAFE_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'content-length', 'user-agent'])

/**
 * Connect to the address that was checked, not to whatever the name resolves to
 * a moment later: the URL carries the literal address, `Host` carries the name,
 * and for HTTPS the certificate is still verified against the name.
 *
 * Bun-only knob: `tls.serverName` is how Bun's fetch is told which name to
 * verify (SNI and certificate) when the URL holds an IP. The server runs on Bun.
 */
function pinnedRequest(url: URL, target: ExternalTarget, init: RequestInit): [string, RequestInit] {
  if (target.literal || target.address === target.hostname) return [url.href, init]

  const pinned = new URL(url.href)
  pinned.hostname = target.address.includes(':') ? `[${target.address}]` : target.address
  const headers = new Headers(init.headers)
  headers.set('Host', url.host)
  const pinnedInit: RequestInit & { tls?: { serverName: string } } = { ...init, headers }
  if (url.protocol === 'https:') pinnedInit.tls = { serverName: target.hostname }
  return [pinned.href, pinnedInit]
}

function isReplayableBody(body: BodyInit | null | undefined): boolean {
  return body == null || typeof body === 'string' || body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) || body instanceof URLSearchParams || body instanceof Blob
}

async function guardedFetch(url: URL, init: RequestInit, signal: AbortSignal): Promise<Response> {
  const redirectMode = init.redirect ?? 'follow'
  let current = url
  // What the caller sent, until a redirect has to change it.
  let request: RequestInit = init

  for (let hop = 0; ; hop++) {
    const { target, error } = await resolveExternalTarget(current.href, 'URL')
    if (!target) throw new Error(`SSRF: blocked request — ${error}`)

    const [pinnedUrl, pinnedInit] = pinnedRequest(current, target, {
      ...request,
      signal,
      // Followed here, never by fetch: a hop fetch took by itself would never
      // be resolved or judged.
      redirect: 'manual',
    })
    const res = await fetch(pinnedUrl, pinnedInit)

    if (!REDIRECT_STATUSES.has(res.status) || redirectMode === 'manual') return res
    const location = res.headers.get('location')
    if (location === null) return res
    await res.body?.cancel()
    if (redirectMode === 'error') throw new Error(`Redirect to ${location} refused`)
    if (hop >= MAX_REDIRECTS) throw new Error(`SSRF: more than ${MAX_REDIRECTS} redirects`)

    const next = new URL(location, current)
    const method = request.method ?? 'GET'
    const headers = new Headers(request.headers)
    const switchesToGet = res.status === 303 ? method !== 'HEAD' : (res.status === 301 || res.status === 302) && method === 'POST'
    if (switchesToGet) {
      for (const name of ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']) {
        headers.delete(name)
      }
      request = { ...request, method: 'GET', body: undefined, headers }
    } else if (!isReplayableBody(request.body)) {
      throw new Error('SSRF: cannot replay a streamed request body across a redirect')
    }
    if (next.origin !== current.origin) {
      // Credentials ride in headers whose names are the caller's to choose
      // (Authorization, X-Api-Key, apikey, ...): a cross-origin hop keeps only
      // headers that describe the payload, never one that could carry a secret.
      const carried = new Headers()
      for (const [name, value] of headers) {
        if (CROSS_ORIGIN_SAFE_HEADERS.has(name)) carried.set(name, value)
      }
      request = { ...request, headers: carried }
    }
    current = next
  }
}

export async function safeFetch(
  url: string | URL,
  options: SafeFetchOptions = {},
): Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ssrfGuard = true, ...fetchOptions } = options

  const effectiveTimeout = Math.min(Math.max(timeoutMs, 1000), MAX_TIMEOUT_MS)
  const signal = fetchOptions.signal ?? AbortSignal.timeout(effectiveTimeout)

  const parsed = new URL(url)

  if (!ssrfGuard) {
    return fetch(url, { ...fetchOptions, signal })
  }

  return guardedFetch(parsed, fetchOptions, signal)
}
