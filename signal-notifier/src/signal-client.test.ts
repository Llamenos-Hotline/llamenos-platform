import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  classifyBridgeFailure,
  ExpirationTracker,
  sendSignalMessage,
  setConversationExpiration,
  type BridgeConfig,
} from './signal-client'

describe('classifyBridgeFailure', () => {
  const USERNAME = 'alice.42'

  test.each([
    [400, `Unregistered user ${USERNAME}`, 'unregistered'],
    [404, `{"error":"User ${USERNAME} is not registered"}`, 'unregistered'],
    [429, 'slow down', 'rate_limited'],
    [400, `Rate Limit Exceeded for ${USERNAME}`, 'rate_limited'],
    [400, `Untrusted Identity for ${USERNAME}`, 'untrusted_identity'],
    [503, `anything naming ${USERNAME}`, 'http_503'],
  ])('%i %s -> %s', (status, body, code) => {
    const got = classifyBridgeFailure(status, body)
    expect(got).toBe(code)
    expect(got).not.toContain('alice')
  })
})

describe('conversation timer against a bridge (#3508)', () => {
  const OWN = '+15550000000'
  const PEER = 'alice.42'
  interface Seen {
    method: string
    url: string
    auth: string | undefined
    body: Record<string, unknown>
  }
  let bridge: Server
  let cfg: BridgeConfig
  let seen: Seen[]
  let reply = { status: 204, body: '' }

  beforeAll(async () => {
    bridge = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (d: Buffer) => chunks.push(d))
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          auth: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
        })
        res.writeHead(reply.status, { 'content-type': 'application/json' })
        res.end(reply.body)
      })
    })
    await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve))
    cfg = {
      bridgeUrl: `http://127.0.0.1:${(bridge.address() as AddressInfo).port}/`,
      bridgeApiKey: 'bridge-key',
      registeredNumber: OWN,
    }
  })

  afterAll(async () => {
    await new Promise((resolve) => bridge.close(resolve))
  })

  beforeEach(() => {
    seen = []
    reply = { status: 204, body: '' }
  })

  test('the timer is set on the contact with expiration_in_seconds', async () => {
    expect(await setConversationExpiration(cfg, PEER, 86400)).toEqual({ ok: true })
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('PUT')
    expect(seen[0].url).toBe(`/v1/contacts/${encodeURIComponent(OWN)}`)
    expect(seen[0].auth).toBe('Bearer bridge-key')
    expect(seen[0].body).toEqual({ recipient: `u:${PEER}`, expiration_in_seconds: 86400 })
  })

  test('the send names the username without a prefix, and carries no timer: /v2/send has none on bridge 0.102', async () => {
    expect(await sendSignalMessage(cfg, PEER, 'hello')).toEqual({ ok: true })
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('POST')
    expect(seen[0].url).toBe('/v2/send')
    expect(seen[0].body).toEqual({ number: OWN, recipients: [PEER], message: 'hello' })
    expect(Object.keys(seen[0].body)).not.toContain('message_timer')
  })

  test('a refused timer set is a code that never carries the bridge reply', async () => {
    reply = { status: 400, body: `{"error":"Unregistered user ${PEER}"}` }
    const result = await setConversationExpiration(cfg, PEER, 60)
    expect(result).toEqual({ ok: false, code: 'unregistered' })
    expect(JSON.stringify(result)).not.toContain('alice.42')
  })

  test('an unreachable bridge fails the timer set rather than passing it', async () => {
    const down = { ...cfg, bridgeUrl: 'http://127.0.0.1:1' }
    expect(await setConversationExpiration(down, PEER, 60)).toEqual({ ok: false, code: 'bridge_unreachable' })
  })

  describe('ExpirationTracker', () => {
    test('sets the timer once per recipient, not once per message', async () => {
      const tracker = new ExpirationTracker()
      for (let i = 0; i < 3; i++) expect(await tracker.ensure(cfg, 'h1', PEER, 3600)).toEqual({ ok: true })
      expect(seen.filter((r) => r.method === 'PUT')).toHaveLength(1)
    })

    test('keeps a separate timer per recipient', async () => {
      const tracker = new ExpirationTracker()
      await tracker.ensure(cfg, 'h1', PEER, 3600)
      await tracker.ensure(cfg, 'h2', 'grace.65', 3600)
      expect(seen.filter((r) => r.method === 'PUT')).toHaveLength(2)
    })

    test('applies again when the configured value changes, including to off', async () => {
      const tracker = new ExpirationTracker()
      await tracker.ensure(cfg, 'h1', PEER, 3600)
      await tracker.ensure(cfg, 'h1', PEER, 7200)
      await tracker.ensure(cfg, 'h1', PEER, 0)
      expect(seen.map((r) => r.body.expiration_in_seconds)).toEqual([3600, 7200, 0])
    })

    test('concurrent messages for one recipient set the timer in order, one at a time', async () => {
      const tracker = new ExpirationTracker()
      const outcomes = await Promise.all([
        tracker.ensure(cfg, 'h1', PEER, 3600),
        tracker.ensure(cfg, 'h1', PEER, 3600),
        tracker.ensure(cfg, 'h1', PEER, 7200),
      ])
      expect(outcomes.every((o) => o.ok)).toBe(true)
      expect(seen.map((r) => r.body.expiration_in_seconds)).toEqual([3600, 7200])
    })

    test('a failure is reported with its cause and retried by the next message', async () => {
      const tracker = new ExpirationTracker()
      reply = { status: 500, body: `boom ${PEER}` }
      const failed = await tracker.ensure(cfg, 'h1', PEER, 3600)
      expect(failed).toEqual({ ok: false, code: 'expiration_failed', cause: 'http_500' })
      expect(JSON.stringify(failed)).not.toContain('alice.42')

      reply = { status: 204, body: '' }
      expect(await tracker.ensure(cfg, 'h1', PEER, 3600)).toEqual({ ok: true })
      expect(seen.filter((r) => r.method === 'PUT')).toHaveLength(2)
    })
  })
})
