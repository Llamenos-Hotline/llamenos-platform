/**
 * How Vonage signs the two kinds of webhook the SMS channel receives, both with
 * the account's *signature secret* (not its API secret):
 *
 * - Messages API: `Authorization: Bearer <JWT>`, HS256, whose `payload_hash` is
 *   the SHA-256 of the body.
 * - SMS API: a `sig` param among those in the JSON body, over the others.
 */
import { createHash, createHmac } from 'node:crypto'
import { timingSafeCompare } from '../../lib/timing-safe'

export function hasValidVonageJwt(token: string, body: Uint8Array, signatureSecret: string): boolean {
  const [header, claims, signature, ...rest] = token.split('.')
  if (!header || !claims || !signature || rest.length > 0) return false
  const expected = createHmac('sha256', signatureSecret).update(`${header}.${claims}`).digest('base64url')
  if (!timingSafeCompare(signature, expected)) return false

  const { alg } = decodeSegment(header)
  const { iss, exp, payload_hash: payloadHash } = decodeSegment(claims)
  return alg === 'HS256'
    && iss === 'Vonage'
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
 * The SMS API's `sig`, as Vonage's SDKs verify it: the other params sorted by
 * name, each `&name=value` with `&` and `=` in the value replaced by `_`, under
 * HMAC with the method chosen in the dashboard. Only SHA-256 and SHA-512 HMAC
 * are accepted; the MD5 and SHA-1 methods are refused.
 *
 * Vonage escapes values and not names, so a name holding `&` or `=` is refused:
 * it could swallow the pair after it (`messageId`, say) and leave the signature
 * as it was. No param Vonage sends has one.
 */
export function hasValidVonageSmsSignature(params: unknown, signatureSecret: string): boolean {
  if (!isRecord(params)) return false
  const { sig, ...signed } = params
  if (typeof sig !== 'string') return false
  const method = SMS_SIGNATURE_METHODS[sig.length]
  if (!method || Object.entries(signed).some(([name, value]) =>
    !/^[\w.-]+$/.test(name) || !['string', 'number', 'boolean'].includes(typeof value))) return false
  const canonical = Object.keys(signed).sort()
    .map((name) => `&${name}=${String(signed[name]).replace(/[&=]/g, '_')}`)
    .join('')
  return timingSafeCompare(sig.toLowerCase(), createHmac(method, signatureSecret).update(canonical).digest('hex'))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
