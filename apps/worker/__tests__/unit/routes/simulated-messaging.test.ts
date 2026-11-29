/**
 * Unit tests for routes/simulated-messaging.ts (admin message simulation).
 *
 * Pins the two gates (settings:manage-messaging, and the host-level dev-surface predicate that
 * refuses production before reading any flag), the hand-off to the shared injection service,
 * and the audit entry.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'

const { simulateIncomingMessage } = vi.hoisted(() => ({ simulateIncomingMessage: vi.fn() }))

vi.mock('@worker/services/message-simulation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@worker/services/message-simulation')>()),
  simulateIncomingMessage,
}))

import simulatedMessaging from '@worker/routes/simulated-messaging'

const SECRET = 's'.repeat(40)
const TEST_HOST = { ENVIRONMENT: 'staging', DEV_ROUTES_ENABLED: 'true', DEV_RESET_SECRET: SECRET }

function makeApp(permissions: string[] = ['settings:manage-messaging']) {
  const auditLog = vi.fn().mockResolvedValue(undefined)
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('permissions', permissions)
    c.set('hubId', 'hub-1')
    c.set('services', { audit: { log: auditLog } } as unknown as AppEnv['Variables']['services'])
    c.set('requestId', 'test-req')
    await next()
  })
  app.route('/', simulatedMessaging)
  const post = (env: Record<string, string>, body: unknown) =>
    app.request('/simulate/incoming-message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, env)
  return { app, post, auditLog }
}

beforeEach(() => {
  simulateIncomingMessage.mockReset()
  simulateIncomingMessage.mockResolvedValue({
    ok: true, conversationId: 'conv-1', messageId: 'msg-1', isNew: true, channel: 'whatsapp',
  })
})

describe('GET /status', () => {
  it('reports available on a test host', async () => {
    const { app } = makeApp()
    const res = await app.request('/status', {}, TEST_HOST)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ available: true })
  })

  it('reports unavailable on production, whatever the flags say', async () => {
    const { app } = makeApp()
    const res = await app.request('/status', {}, { ...TEST_HOST, ENVIRONMENT: 'production' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ available: false })
  })

  it('is refused without settings:manage-messaging', async () => {
    const { app } = makeApp(['settings:read'])
    const res = await app.request('/status', {}, TEST_HOST)
    expect(res.status).toBe(403)
  })
})

describe('POST /simulate/incoming-message', () => {
  it('injects the message, audits it, and says where it landed', async () => {
    const { post, auditLog } = makeApp()
    const res = await post(TEST_HOST, { channel: 'whatsapp', senderNumber: '+15555550142', body: 'hello' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true, conversationId: 'conv-1', messageId: 'msg-1', channel: 'whatsapp', isNew: true, senderNumber: '+15555550142',
    })
    expect(simulateIncomingMessage).toHaveBeenCalledWith(expect.objectContaining({
      hubId: 'hub-1', senderNumber: '+15555550142', body: 'hello', channel: 'whatsapp',
    }))
    expect(auditLog).toHaveBeenCalledWith(
      'messageSimulated', 'a'.repeat(64), { conversationId: 'conv-1', channel: 'whatsapp' }, 'hub-1',
    )
  })

  it('picks a fictional 555-01xx sender when none is given', async () => {
    const { post } = makeApp()
    await post(TEST_HOST, { body: 'hello' })
    const { senderNumber } = simulateIncomingMessage.mock.calls[0][0] as { senderNumber: string }
    expect(senderNumber).toMatch(/^\+1555555\d{4}$/)
    expect(Number(senderNumber.slice(-4))).toBeGreaterThanOrEqual(100)
    expect(Number(senderNumber.slice(-4))).toBeLessThan(200)
  })

  it('is refused on production even for an admin, before anything is injected', async () => {
    const { post } = makeApp()
    const res = await post({ ...TEST_HOST, ENVIRONMENT: 'production' }, { body: 'hello' })
    expect(res.status).toBe(403)
    expect(simulateIncomingMessage).not.toHaveBeenCalled()
  })

  it('is refused on a host that never opted in to the dev surface', async () => {
    const { post } = makeApp()
    const res = await post({ ENVIRONMENT: 'staging' }, { body: 'hello' })
    expect(res.status).toBe(403)
    expect(simulateIncomingMessage).not.toHaveBeenCalled()
  })

  it('is refused without settings:manage-messaging', async () => {
    const { post } = makeApp(['settings:read'])
    const res = await post(TEST_HOST, { body: 'hello' })
    expect(res.status).toBe(403)
    expect(simulateIncomingMessage).not.toHaveBeenCalled()
  })

  it('rejects an unknown channel and a non-E.164 sender', async () => {
    const { post } = makeApp()
    expect((await post(TEST_HOST, { body: 'x', channel: 'carrier-pigeon' })).status).toBe(400)
    expect((await post(TEST_HOST, { body: 'x', senderNumber: '555-0142' })).status).toBe(400)
    expect((await post(TEST_HOST, { body: '' })).status).toBe(400)
    expect(simulateIncomingMessage).not.toHaveBeenCalled()
  })

  it('passes through an unknown-hub refusal without auditing', async () => {
    simulateIncomingMessage.mockResolvedValue({ ok: false, status: 404, code: 'unknown-hub' })
    const { post, auditLog } = makeApp()
    const res = await post(TEST_HOST, { body: 'hello' })
    expect(res.status).toBe(404)
    expect(auditLog).not.toHaveBeenCalled()
  })
})
