/**
 * How Vonage signs the two kinds of webhook the SMS channel receives, both with
 * the account's *signature secret* (not its API secret):
 *
 * - Messages API: `Authorization: Bearer <JWT>`, HS256, whose `payload_hash` is
 *   the SHA-256 of the body.
 * - SMS API: a `sig` param among those in the JSON body, over the others.
 *
 * Both sign a time (`iat`, `timestamp`), and a delivery without one, or outside
 * the window of lib/webhook-freshness.ts, is refused. A token must carry `jti`
 * too. The SMS API's `nonce` is documented for inbound messages only, so none is
 * demanded of it: where it is sent, the signature and the replay claim cover it.
 */
import { createHash, createHmac } from 'node:crypto'
import { timingSafeCompare } from '../../lib/timing-safe'
import { isFreshTimestamp } from '../../lib/webhook-freshness'

export function hasValidVonageJwt(token: string, body: Uint8Array, signatureSecret: string): boolean {
  const [header, claims, signature, ...rest] = token.split('.')
  if (!header || !claims || !signature || rest.length > 0) return false
  const expected = createHmac('sha256', signatureSecret).update(`${header}.${claims}`).digest('base64url')
  if (!timingSafeCompare(signature, expected)) return false

  const { alg } = decodeSegment(header)
  const { iss, iat, jti, exp, payload_hash: payloadHash } = decodeSegment(claims)
  return alg === 'HS256'
    && iss === 'Vonage'
    && typeof iat === 'number' && isFreshTimestamp(iat)
    && typeof jti === 'string' && jti !== ''
    && (exp === undefined || (typeof exp === 'number' && exp * 1000 > Date.now()))
    && payloadHash === createHash('sha256').update(body).digest('hex')
}

/** A JWT header or claim set; empty when the segment is not a JSON object. */
function decodeSegment(segment: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return isRecord(value) ? value : {}
  } catch {
    return {}
  }
}

/** The signature methods accepted, by the length of their hex digest. */
const SMS_SIGNATURE_METHODS: Record<number, 'sha256' | 'sha512'> = { 64: 'sha256', 128: 'sha512' }

/**
 * The string the SMS API signs, as Vonage's SDKs build it: the params other than
 * `sig` sorted by name, each `&name=value` with `&` and `=` in the value replaced
 * by `_`. Null when `params` is not a set of params Vonage could have signed.
 *
 * Vonage escapes values and not names, so a name holding `&` or `=` is refused:
 * it could swallow the pair after it (`messageId`, say) and leave the signature
 * as it was. No param Vonage sends has one.
 */
export function vonageSmsSignedString(params: unknown): string | null {
  if (!isRecord(params)) return null
  const { sig: _sig, ...signed } = params
  if (Object.entries(signed).some(([name, value]) =>
    !/^[\w.-]+$/.test(name) || !['string', 'number', 'boolean'].includes(typeof value))) return null
  return Object.keys(signed).sort()
    .map((name) => `&${name}=${String(signed[name]).replace(/[&=]/g, '_')}`)
    .join('')
}

/**
 * The SMS API's `sig`: the signed string under HMAC with the method chosen in the
 * dashboard. Only SHA-256 and SHA-512 HMAC are accepted; the MD5 and SHA-1
 * methods are refused.
 */
export function hasValidVonageSmsSignature(params: unknown, signatureSecret: string): boolean {
  const canonical = vonageSmsSignedString(params)
  if (canonical === null || !isRecord(params)) return false
  const { sig, timestamp } = params
  if (typeof sig !== 'string') return false
  const method = SMS_SIGNATURE_METHODS[sig.length]
  return method !== undefined
    && timingSafeCompare(sig.toLowerCase(), createHmac(method, signatureSecret).update(canonical).digest('hex'))
    // Unix seconds, which Vonage sends as a string of digits.
    && /^\d+$/.test(String(timestamp)) && isFreshTimestamp(Number(timestamp))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
