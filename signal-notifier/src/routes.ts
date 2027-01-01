import { createHmac, timingSafeEqual } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { IdentifierStore } from './store'
import type { BridgeConfig } from './signal-client'
import { ExpirationTracker, sendSignalMessage } from './signal-client'
import { RateLimiter } from './rate-limiter'
import type { AuditLogger } from './audit'
import { clientKey, TrustedProxies } from './client-address'
import { SignalUsername } from './username'

const RegisterClientSchema = z.object({
  token: z.string().min(1),
  plaintextIdentifier: SignalUsername,
})

const NotifySchema = z.object({
  identifierHash: z.string().min(1),
  message: z.string().min(1).max(4096),
  /** 0 turns the conversation's timer off; absent leaves it as it is. */
  disappearingTimerSeconds: z.number().int().min(0).optional(),
})

const MatchSchema = z.object({
  identifier: SignalUsername,
  candidates: z.array(z.string().min(1)).min(1).max(10_000),
})

/** What GET /register-client answers, so a client can tell it from whatever else may answer there. */
const SERVICE = 'signal-notifier'

/** Room for the longest message with every character escaped. */
const MAX_BODY_BYTES = 32 * 1024
/** Room for the most candidates /match accepts. */
const MAX_MATCH_BODY_BYTES = 1024 * 1024

export interface AuthConfig {
  apiKey: string
  apiKeyPrevious?: string
}

/** Whether the app server issued this registration token, and it has not expired. */
function verifyRegistrationToken(tokenSecret: string, token: string): boolean {
  const dotIdx = token.lastIndexOf('.')
  if (dotIdx === -1) return false
  const payload = token.slice(0, dotIdx)
  const providedSig = token.slice(dotIdx + 1)

  const expectedSig = createHmac('sha256', tokenSecret).update(payload).digest('hex')
  const aBuf = Buffer.from(providedSig, 'utf8')
  const bBuf = Buffer.from(expectedSig, 'utf8')
  if (aBuf.length !== bBuf.length || !timingSafeEqual(aBuf, bBuf)) return false

  try {
    const { expiresAt } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return typeof expiresAt === 'number' && expiresAt >= Date.now()
  } catch {
    return false
  }
}

/**
 * Check bearer token against current key and optionally the previous key (rotation support).
 */
function verifyBearer(authHeader: string | undefined, auth: AuthConfig): boolean {
  if (!authHeader) return false
  const token = authHeader.replace(/^Bearer\s+/i, '')
  if (!token) return false

  // Check current key
  const currentBuf = Buffer.from(auth.apiKey, 'utf8')
  const tokenBuf = Buffer.from(token, 'utf8')
  if (currentBuf.length === tokenBuf.length && timingSafeEqual(currentBuf, tokenBuf)) {
    return true
  }

  // Check previous key (rotation support)
  if (auth.apiKeyPrevious) {
    const prevBuf = Buffer.from(auth.apiKeyPrevious, 'utf8')
    if (prevBuf.length === tokenBuf.length && timingSafeEqual(prevBuf, tokenBuf)) {
      return true
    }
  }

  return false
}

/**
 * Build the notifier router.
 * - Bearer token routes: app-server-only (confirm, match, notify, unregister, check)
 * - Token-based route: client-direct registration (/register-client), the only one the public
 *   proxy forwards (#4282)
 */
export interface RateLimiters {
  register: RateLimiter
  /** /register-client requests without a valid registration token. */
  unauthenticated: RateLimiter
  notify: RateLimiter
  check: RateLimiter
  unregister: RateLimiter
  confirm: RateLimiter
  match: RateLimiter
}

export function buildRoutes(
  auth: AuthConfig,
  tokenSecret: string,
  store: IdentifierStore,
  bridgeCfg: BridgeConfig,
  audit: AuditLogger,
  rateLimiter?: Partial<RateLimiters>,
  trustedProxies: TrustedProxies = new TrustedProxies()
): Hono {
  const app = new Hono()
  // A registration is two requests: GET to find the notifier, then POST.
  const registerLimiter = rateLimiter?.register ?? new RateLimiter(20, 60_000)
  // Anyone can send a request without a token, from any number of addresses, and a full limiter
  // puts new addresses in one shared bucket: these are counted apart from token holders'.
  const unauthenticatedLimiter = rateLimiter?.unauthenticated ?? new RateLimiter(20, 60_000)
  // Anyone on the internet can be refused at /register-client, so what that writes is bounded.
  const refusalAuditLimiter = new RateLimiter(10, 60_000)
  // The app server is one address, so this is its whole budget. Twice the match budget: every
  // match can send a recovery code, and those must not use up what security alerts need.
  const notifyLimiter = rateLimiter?.notify ?? new RateLimiter(120, 60_000)
  const checkLimiter = rateLimiter?.check ?? new RateLimiter(100, 60_000)
  const unregisterLimiter = rateLimiter?.unregister ?? new RateLimiter(100, 60_000)
  const confirmLimiter = rateLimiter?.confirm ?? new RateLimiter(100, 60_000)
  const matchLimiter = rateLimiter?.match ?? new RateLimiter(60, 60_000)
  const expirations = new ExpirationTracker()

  const limitBody = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => c.json({ error: 'Request body too large' }, 413) })
  const limitSmall = limitBody(MAX_BODY_BYTES)
  const limitMatch = limitBody(MAX_MATCH_BODY_BYTES)
  // Before anything reads a body, or checks who sent it.
  app.use('*', (c, next) => (c.req.path.endsWith('/match') ? limitMatch : limitSmall)(c, next))

  /** The answer that turns a /register-client request away, or null to let it through. */
  async function refuseRegistration(c: Context, token: string): Promise<Response | null> {
    const valid = verifyRegistrationToken(tokenSecret, token)
    const limiter = valid ? registerLimiter : unauthenticatedLimiter
    if (!limiter.check(clientKey(c, trustedProxies))) {
      if (refusalAuditLimiter.check('register')) {
        await audit.log({ action: 'rate_limited', success: false, route: 'register' })
      }
      return c.json({ error: 'Rate limit exceeded' }, 429)
    }
    return valid ? null : c.json({ error: 'Invalid or expired registration token' }, 401)
  }

  // A client asks this before it sends a username. Where a proxy has no route to the notifier
  // the request lands on the app server, which must not be sent one.
  app.get('/register-client', async (c) => {
    const token = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '')
    return (await refuseRegistration(c, token)) ?? c.json({ service: SERVICE })
  })

  app.post('/register-client', async (c) => {
    const body: unknown = await c.req.json().catch(() => null)
    const token = RegisterClientSchema.pick({ token: true }).safeParse(body).data?.token ?? ''
    const refusal = await refuseRegistration(c, token)
    if (refusal) return refusal

    const parseResult = RegisterClientSchema.safeParse(body)
    if (!parseResult.success) {
      // Do not return Zod issue details — they reveal schema structure
      return c.json({ error: 'Invalid request body' }, 400)
    }
    const { plaintextIdentifier } = parseResult.data

    const identifierHash = await store.register(plaintextIdentifier)
    await audit.log({ action: 'register', identifierHash, success: true })
    return c.json({ ok: true, identifierHash })
  })

  // Bearer auth middleware for all remaining routes
  app.use('*', async (c, next) => {
    if (!verifyBearer(c.req.header('authorization'), auth)) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    await next()
  })

  // The app server has stored this hash: keep the registration behind it.
  app.post('/confirm/:hash', async (c) => {
    if (!confirmLimiter.check(clientKey(c, trustedProxies))) {
      await audit.log({ action: 'rate_limited', success: false, route: 'confirm' })
      return c.json({ error: 'Rate limit exceeded' }, 429)
    }
    if (!(await store.confirm(c.req.param('hash')))) return c.json({ error: 'Identifier not found' }, 404)
    return c.json({ ok: true })
  })

  // Account recovery starts from an identifier somebody typed, and only this sidecar can say
  // whose it is. That makes this the one place a guess can be tested, so it has a single budget
  // whoever asks, and every answer is audited. The budget is a ceiling, not the limit on one
  // person: anyone may start a recovery, the app allows each address two a minute, and a budget
  // a few addresses could spend would let them stop everybody else's.
  app.post('/match', async (c) => {
    if (!matchLimiter.check('match')) {
      await audit.log({ action: 'rate_limited', success: false, route: 'match' })
      return c.json({ error: 'Rate limit exceeded' }, 429)
    }
    const parseResult = MatchSchema.safeParse(await c.req.json().catch(() => null))
    if (!parseResult.success) return c.json({ error: 'Invalid request body' }, 400)

    const identifierHash = await store.match(parseResult.data.identifier, parseResult.data.candidates)
    await audit.log({ action: 'match', identifierHash: identifierHash ?? undefined, success: identifierHash !== null })
    return c.json({ identifierHash })
  })

  app.get('/check/:hash', async (c) => {
    const clientIp = clientKey(c, trustedProxies)

    if (!checkLimiter.check(clientIp)) {
      await audit.log({ action: 'rate_limited', success: false, route: 'check' })
      return c.json({ error: 'Rate limit exceeded' }, 429)
    }

    const hash = c.req.param('hash')
    const registered = await store.isRegistered(hash)
    return c.json({ registered })
  })

  app.delete('/unregister/:hash', async (c) => {
    const clientIp = clientKey(c, trustedProxies)

    if (!unregisterLimiter.check(clientIp)) {
      await audit.log({ action: 'rate_limited', success: false, route: 'unregister' })
      return c.json({ error: 'Rate limit exceeded' }, 429)
    }

    const hash = c.req.param('hash')
    await store.remove(hash)
    await audit.log({ action: 'unregister', identifierHash: hash, success: true })
    return c.json({ ok: true })
  })

  app.post('/notify', async (c) => {
    const clientIp = clientKey(c, trustedProxies)

    if (!notifyLimiter.check(clientIp)) {
      await audit.log({ action: 'rate_limited', success: false, route: 'notify' })
      return c.json({ error: 'Rate limit exceeded' }, 429)
    }

    const parseResult = NotifySchema.safeParse(await c.req.json().catch(() => null))
    if (!parseResult.success) {
      return c.json({ error: 'Invalid request body' }, 400)
    }

    const { identifierHash, message, disappearingTimerSeconds } = parseResult.data

    const entry = await store.lookup(identifierHash)
    if (!entry) {
      await audit.log({ action: 'notify_failed', identifierHash, success: false, errorCode: 'not_found' })
      return c.json({ error: 'Identifier not found' }, 404)
    }

    // The timer is a property of the conversation, set through the contacts endpoint:
    // /v2/send has no field for it on the pinned bridge (#3508). A message whose timer
    // could not be set is NOT sent: the hub asked for it to disappear, and sending it
    // anyway would deliver exactly what the hub configured against, with nobody told.
    if (disappearingTimerSeconds !== undefined) {
      const timer = await expirations.ensure(bridgeCfg, identifierHash, entry.plaintext, disappearingTimerSeconds)
      if (!timer.ok) {
        // Cause is a closed code; the bridge's reply names the recipient and is never read out.
        console.error(`[signal-notifier] conversation timer not set (${timer.cause}); message not sent`)
        await audit.log({ action: 'notify_failed', identifierHash, success: false, errorCode: timer.code })
        return c.json({ error: 'Notification delivery failed' }, 502)
      }
    }

    const result = await sendSignalMessage(bridgeCfg, entry.plaintext, message)
    if (!result.ok) {
      // Only the classified code is kept. The bridge's reply names the
      // recipient, so it is neither stored nor returned (#2138).
      await audit.log({ action: 'notify_failed', identifierHash, success: false, errorCode: result.code })
      return c.json({ error: 'Notification delivery failed' }, 502)
    }

    await audit.log({ action: 'notify', identifierHash, success: true })
    return c.json({ ok: true })
  })

  return app
}
