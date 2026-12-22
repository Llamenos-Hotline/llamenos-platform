/**
 * Plivo's V3 webhook signature, as Plivo's SDKs verify it (plivo-node
 * `utils/v3Security.js`, plivo-python `utils/signature_v3.py`).
 */
import { createHmac } from 'node:crypto'
import { timingSafeCompare } from './timing-safe'
import { buildWebhookUrl } from './webhook-url'

/** Plivo orders names and values by code unit, not by locale. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const sortedPairs = (params: URLSearchParams): Array<[string, string]> =>
  [...params].sort(([aName, a], [bName, b]) => byCodeUnit(aName, bName) || byCodeUnit(a, b))

/**
 * The string Plivo signs for a delivery: the URL, then its query (decoded,
 * sorted, `name=value` joined by `&`), then the sorted POST params run together,
 * then the nonce. A `?` precedes query and params even when the query is empty,
 * and a `.` separates the two only when both are present.
 */
export async function plivoSignedString(request: Request, webhookBaseUrl: string): Promise<string> {
  const url = buildWebhookUrl(request, webhookBaseUrl)
  const query = sortedPairs(url.searchParams).map(([name, value]) => `${name}=${value}`).join('&')
  const params = sortedPairs(new URLSearchParams(await request.clone().text())).map(([name, value]) => name + value).join('')
  let signed = url.origin + url.pathname
  if (query || params) signed += `?${query}`
  if (query && params) signed += '.'
  return `${signed}${params}.${request.headers.get('X-Plivo-Signature-V3-Nonce') ?? ''}`
}

/**
 * Plivo sends `X-Plivo-Signature-V3` and, under the main account's token,
 * `X-Plivo-Signature-Ma-V3`; either lists one signature per active token, comma
 * separated. The older V2 signature is not accepted: it covers no POST params.
 */
export async function hasValidPlivoSignature(request: Request, authToken: string, webhookBaseUrl: string): Promise<boolean> {
  const offered = ['X-Plivo-Signature-V3', 'X-Plivo-Signature-Ma-V3']
    .flatMap((header) => request.headers.get(header)?.split(',') ?? [])
  if (!authToken || offered.length === 0 || !request.headers.get('X-Plivo-Signature-V3-Nonce')) return false
  const expected = createHmac('sha256', authToken).update(await plivoSignedString(request, webhookBaseUrl)).digest('base64')
  return offered.some((signature) => timingSafeCompare(signature.trim(), expected))
}
