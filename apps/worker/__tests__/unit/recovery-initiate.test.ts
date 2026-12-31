/**
 * Starting an account recovery: `POST /recovery-group/initiate` through the real
 * route and service, up to the message leaving for Signal.
 *
 * The sidecar here is its real router (signal-notifier/src/routes.ts), so the path,
 * auth and body the worker sends are checked by the code that receives them. Only
 * the sidecar's store and the Signal bridge behind it are stubs: the store holds one
 * number per hash, as the real one does, and the worker is given the hashes alone.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types/infra'
import { buildRoutes } from '../../../../signal-notifier/src/routes'
import { RateLimiter } from '../../../../signal-notifier/src/rate-limiter'
import type { IdentifierStore } from '../../../../signal-notifier/src/store'
import type { AuditLogger } from '../../../../signal-notifier/src/audit'

const { mockSafeFetch } = vi.hoisted(() => ({ mockSafeFetch: vi.fn() }))
vi.mock('@worker/lib/safe-fetch', () => ({ safeFetch: mockSafeFetch }))

import recoveryRoutes from '@worker/routes/recovery-group'
import { RecoveryGroupService } from '@worker/services/recovery-group'
import { hubRecoveryGroups, userSignalContacts } from '@worker/db/schema'

const HUB = '7d8f3a52-2f0f-4f53-9f43-0d5d0c0a7a11'
const HMAC_SECRET = 'ab'.repeat(32)
const BEARER = 'sidecar-bearer'
const NUMBER = '+15550107788'
const MEMBER = '11'.repeat(32)
const roles = [{ id: 'role-volunteer', permissions: ['calls:answer'] }]

function contactOf(userPubkey: string, hubId: string) {
  return {
    userPubkey,
    identifierHash: `handle-${userPubkey}`,
    identifierType: 'phone' as const,
    roles: [],
    hubRoles: [{ hubId, roleIds: ['role-volunteer'] }],
  }
}

/** Runs the route over a database holding one recovery group and `contacts`. */
type Contact = Omit<ReturnType<typeof contactOf>, 'identifierHash'> & { identifierHash: string | null }

function setup(contacts: Contact[], store = async (): Promise<void> => {}, disappearingTimerDays = 1) {
  const sessions: Array<Record<string, unknown>> = []
  const rowsOf = (table: unknown): unknown[] =>
    table === hubRecoveryGroups ? [{ delayHours: 24 }] : table === userSignalContacts ? contacts : []
  const db = {
    select: () => ({
      from: (table: unknown) => {
        const rows = Object.assign(Promise.resolve(rowsOf(table)), {
          where: () => rows, limit: () => rows, innerJoin: () => rows,
        })
        return rows
      },
    }),
    insert: () => ({ values: (row: Record<string, unknown>) => { sessions.push(row); return store() } }),
  }
  const recoveryGroup = new RecoveryGroupService(db as never, { getRoles: async () => ({ roles }) } as never)
  const work = vi.spyOn(recoveryGroup as unknown as { startRecovery(): Promise<void> }, 'startRecovery')
  /** Resolves when the work that follows every answer so far is done. */
  let starts = 0
  const settled = async () => {
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(starts))
    await Promise.allSettled(work.mock.results.map((r) => r.value))
  }
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('services', {
      rateLimits: { checkRateLimit: async () => ({ limited: false }) },
      securityPrefs: { get: async () => ({ disappearingTimerDays }) },
      recoveryGroup,
    } as never)
    await next()
  })
  app.route('/recovery-group', recoveryRoutes.public)

  const start = async (userIdentifier: string) => {
    starts++
    const res = await app.request('/recovery-group/initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hubId: HUB, userIdentifier, newDevicePubkey: '22'.repeat(32) }),
    }, { HMAC_SECRET, SIGNAL_NOTIFIER_URL: 'http://notifier:3100/', SIGNAL_NOTIFIER_BEARER_TOKEN: BEARER } as never)
    return { status: res.status, body: await res.json() as { sessionId: string; verificationSent: boolean } }
  }
  return { start, sessions, settled }
}

/** The real sidecar router at its real mount, recording what reaches the bridge: messages sent and timers set. */
function sidecar(registeredHash: string, matchBudget = 10) {
  const asked: Array<{ identifier: string; candidates: string[] }> = []
  const delivered: Array<{ recipients: string[]; message: string }> = []
  const timers: Array<{ recipient: string; expiration_in_seconds: number }> = []
  const store = {
    lookup: async (hash: string) => (hash === registeredHash ? { plaintext: NUMBER, identifierType: 'phone' } : null),
    match: async (identifier: string, candidates: string[]) => {
      asked.push({ identifier, candidates })
      const known = identifier.replace(/[\s().-]/g, '') === NUMBER && candidates.includes(registeredHash)
      return known ? registeredHash : null
    },
  } as unknown as IdentifierStore
  const audit = { log: async () => {} } as unknown as AuditLogger
  const app = new Hono().route('/api', buildRoutes(
    { apiKey: BEARER }, 'token-secret', store,
    { bridgeUrl: 'http://bridge', bridgeApiKey: 'k', registeredNumber: '+15550000001' }, audit,
    { match: new RateLimiter(matchBudget, 60_000) },
  ))
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    if (url.includes('/v1/contacts/')) timers.push(JSON.parse(init.body))
    else delivered.push(JSON.parse(init.body))
    return new Response('{}', { status: 201 })
  }))
  mockSafeFetch.mockImplementation((url: string, init: RequestInit) => app.request(url, init))
  return { delivered, timers, asked }
}

describe('POST /recovery-group/initiate', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    mockSafeFetch.mockReset()
  })

  it('delivers a code to a member through the sidecar, and stores only its hash', async () => {
    const contact = contactOf(MEMBER, HUB)
    const { delivered } = sidecar(contact.identifierHash)
    const { start, sessions } = setup([contactOf('33'.repeat(32), 'another-hub'), contact])

    const { status, body } = await start('+1 (555) 010-7788')

    expect(status).toBe(200)
    await vi.waitFor(() => expect(delivered).toHaveLength(1))
    expect(delivered[0].recipients).toEqual([NUMBER])
    const code = delivered[0].message.match(/code is: (\d{6})\b/)?.[1]
    expect(code).toBeDefined()
    expect(sessions).toEqual([expect.objectContaining({ sessionId: body.sessionId, userPubkey: MEMBER, status: 'pending' })])
    expect(JSON.stringify(sessions)).not.toContain(`"${code}"`)
    expect(body).toEqual({ sessionId: body.sessionId, verificationSent: true })
  })

  it.each([
    [1, 86_400],
    [7, 604_800],
    [0, 0],
  ])("sets the conversation to the member's %i-day disappearing timer before sending the code", async (days, seconds) => {
    const contact = contactOf(MEMBER, HUB)
    const { delivered, timers } = sidecar(contact.identifierHash)
    const { start } = setup([contact], undefined, days)

    await start(NUMBER)

    await vi.waitFor(() => expect(delivered).toHaveLength(1))
    expect(timers).toEqual([{ recipient: NUMBER, expiration_in_seconds: seconds }])
  })

  it("asks the sidecar only about the hub's own members", async () => {
    const contact = contactOf(MEMBER, HUB)
    const { asked, delivered } = sidecar(contact.identifierHash)
    const { start } = setup([contactOf('33'.repeat(32), 'another-hub'), contact])

    await start(NUMBER)

    await vi.waitFor(() => expect(delivered).toHaveLength(1))
    expect(asked).toEqual([{ identifier: NUMBER, candidates: [contact.identifierHash] }])
  })

  it.each([
    ['belongs to nobody', '+15559999999', HUB],
    ["is another hub's member", NUMBER, 'another-hub'],
  ])('starts nothing and sends nothing when the contact %s', async (_why, identifier, hubOfContact) => {
    const contact = contactOf(MEMBER, hubOfContact)
    const { delivered } = sidecar(contact.identifierHash)
    const { start, sessions, settled } = setup([contact])

    const { status, body } = await start(identifier)

    expect({ status, sent: body.verificationSent }).toEqual({ status: 200, sent: true })
    await settled()
    expect(sessions).toEqual([])
    expect(delivered).toEqual([])
  })

  it.each([
    ['is slow', () => new Promise<void>(() => {})],
    ['fails', () => Promise.reject(new Error('connection terminated'))],
  ])('answers the same, without waiting, when storing the session %s', async (_why, store) => {
    const contact = contactOf(MEMBER, HUB)
    const { delivered } = sidecar(contact.identifierHash)
    const { start, sessions } = setup([contact], store)

    const { status, body } = await start(NUMBER)

    expect({ status, sent: body.verificationSent }).toEqual({ status: 200, sent: true })
    await vi.waitFor(() => expect(sessions).toHaveLength(1))
    expect(delivered).toEqual([])
  })

  it('answers the same, without waiting, when the sidecar is slow or down', async () => {
    const { start, sessions } = setup([contactOf(MEMBER, HUB)])

    mockSafeFetch.mockReturnValue(new Promise(() => {}))
    expect((await start(NUMBER)).body.verificationSent).toBe(true)

    mockSafeFetch.mockRejectedValue(new Error('connection refused'))
    expect((await start(NUMBER)).body.verificationSent).toBe(true)
    await vi.waitFor(() => expect(mockSafeFetch).toHaveBeenCalledTimes(2))
    expect(sessions).toEqual([])
  })

  it("answers the same, and starts nothing, once the sidecar's budget for guesses is spent", async () => {
    const contact = contactOf(MEMBER, HUB)
    const { asked } = sidecar(contact.identifierHash, 1)
    const { start, sessions, settled } = setup([contact])

    await start('+15559999999')
    await settled()
    expect((await start(NUMBER)).body.verificationSent).toBe(true)
    await settled()

    expect(mockSafeFetch).toHaveBeenCalledTimes(2)
    expect(asked).toHaveLength(1)
    expect(sessions).toEqual([])
  })

  it('never asks about a contact the sidecar has issued no hash for', async () => {
    const contact = contactOf(MEMBER, HUB)
    const other = { ...contactOf('22'.repeat(32), HUB), identifierHash: null }
    const { asked } = sidecar(contact.identifierHash)
    const { start, settled } = setup([other, contact])

    await start(NUMBER)
    await settled()

    expect(asked).toEqual([{ identifier: NUMBER, candidates: [contact.identifierHash] }])
  })

  it('refuses an identifier longer than any number or username, before asking the sidecar', async () => {
    const contact = contactOf(MEMBER, HUB)
    const { asked } = sidecar(contact.identifierHash)
    const { start, sessions } = setup([contact])

    expect((await start('a'.repeat(257))).status).toBe(400)
    expect(sessions).toEqual([])
    expect(asked).toEqual([])
    expect((await start('a'.repeat(256))).status).toBe(200)
  })
})
