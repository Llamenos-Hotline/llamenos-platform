/**
 * Shared utilities for provider setup service.
 */
import { safeFetch, type SafeFetchOptions } from '../../lib/safe-fetch'
import { ProviderApiError, type SipTrunkRequest } from './types'

/** A SIP `host[:port]`: a hostname or IPv4 address */
export const SIP_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$/

/** Request fields that mean something only on the self-hosted PBX */
const PBX_ONLY_FIELDS = ['username', 'password', 'inboundMatch'] as const

/**
 * What a hosted provider's trunk is made from: the address of the operator's
 * PBX, where the provider sends calls (its origination URI).
 *
 * Nothing on that leg is a credential — the PBX authenticates the provider at its
 * edge, by source address — so a field that only the self-hosted PBX uses is
 * refused, never accepted and dropped.
 */
export function parseOriginationTarget(request: SipTrunkRequest): { address: string; host: string; port?: number } {
  const invalid = (reason: string) => new ProviderApiError(reason, 400, 'Invalid SIP trunk')
  const unused = PBX_ONLY_FIELDS.filter((field) => request[field] !== undefined)
  if (unused.length > 0) {
    throw invalid(
      `A hosted provider's trunk only points calls at your PBX: remove ${unused.join(', ')}. Credentials the carrier issues belong on the PBX's own trunk`,
    )
  }
  const address = request.domain.trim()
  const [host, port] = address.split(':')
  const portNumber = port === undefined ? undefined : Number(port)
  if (!SIP_HOST_RE.test(address) || (portNumber !== undefined && (portNumber < 1 || portNumber > 65535))) {
    throw invalid('The PBX address must be a host name or IPv4 address, optionally with :port')
  }
  return { address, host, port: portNumber }
}

/** Encode username:password as a Basic auth header value. */
export function basicAuth(username: string, password: string): string {
  return `Basic ${btoa(`${username}:${password}`)}`
}

/** ISO timestamp for the current time. */
export function nowISO(): string {
  return new Date().toISOString()
}

/**
 * Fetch with simple retry on 429 and 5xx responses.
 * On 429, waits for Retry-After header (or 2s default).
 * On 5xx, retries once after 1s.
 */
export async function fetchWithRetry(
  url: string,
  opts?: SafeFetchOptions,
  maxRetries = 1,
): Promise<Response> {
  let lastResponse: Response | undefined
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await safeFetch(url, { ssrfGuard: false, ...opts })

    if (res.status === 429 && attempt < maxRetries) {
      const retryAfter = res.headers.get('Retry-After')
      const waitMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : 2000
      await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, 5000)))
      lastResponse = res
      continue
    }

    if (res.status >= 500 && attempt < maxRetries) {
      await new Promise(resolve => setTimeout(resolve, 1000))
      lastResponse = res
      continue
    }

    return res
  }

  return lastResponse!
}
