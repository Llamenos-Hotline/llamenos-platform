/**
 * The format-2 key routes (#2961, #3716):
 *
 * - their refusals carry the machine-readable `code`: the re-wrap job must tell
 *   a shredded hub from one with no authority chain from a header that has
 *   fallen behind, and only the code says which;
 * - a device whose user does not manage roles is held to the one write the
 *   pass gives it — the `admin` add on thread content — which `replaceHeader`
 *   enforces when the route tells it the caller is no manager.
 */
import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import groupKeysRoutes from '@worker/routes/group-keys'
import { ServiceError } from '@worker/services/service-error'
import { serviceErrorHandler } from '../../helpers/service-error-handler'

vi.mock('@worker/lib/ws-events', () => ({ publishEvent: vi.fn() }))

const HUB = 'hub-1'
const header = { tier: 4, hk: 1, rid: 'cd'.repeat(16), epoch: 2, head: { seq: 7, hash: 'ef'.repeat(32) }, enc: '11'.repeat(1120), ct: '22'.repeat(48) }
const rewrap = {
  doc: { hub: HUB, typeRef: 'tag', doc: 'ab'.repeat(16), schemaVersion: 1 },
  from: { tier: 4, hk: 1, rid: header.rid, epoch: 1 },
  to: header,
}
const addAdmin = {
  source: 'message',
  doc: { hub: HUB, typeRef: 'message', doc: 'msg-1', schemaVersion: 1, thread: 'conv-1' },
  from: null,
  to: { ...header, tier: 6 },
}

function app(permissions: string[], groupKeys: Record<string, unknown>, { limited = false }: { limited?: boolean } = {}) {
  const audit = { log: vi.fn() }
  const rateLimits = { checkRateLimit: vi.fn().mockResolvedValue({ limited }) }
  const a = new Hono<AppEnv>()
  a.onError(serviceErrorHandler)
  a.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('hubId', HUB)
    c.set('permissions', permissions)
    c.set('services', { groupKeys, audit, rateLimits } as unknown as AppEnv['Variables']['services'])
    await next()
  })
  a.route('/', groupKeysRoutes)
  return a
}

const post = (a: Hono<AppEnv>, path: string, body: unknown) =>
  a.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

describe('POST /hubs/:hubId/keys/headers/rewrap — a 409 names why', () => {
  it.each([
    ['hub_shredded', 'Hub is shredded — its keys are destroyed'],
    ['no_hub_chain', 'This hub has no authority chain yet'],
  ])('answers %s with its code', async (code, message) => {
    const replaceHeader = vi.fn().mockRejectedValue(new ServiceError(409, message, code))
    const answer = await post(app(['hubs:manage-members'], { replaceHeader }), '/headers/rewrap', rewrap)
    expect(answer.status).toBe(409)
    expect(await answer.json()).toEqual({ error: message, code })
  })
})

describe('a device that does not manage roles (#3716)', () => {
  it("is refused a generic document's re-wrap before the service is asked", async () => {
    const replaceHeader = vi.fn()
    const answer = await post(app(['conversations:claim-sms'], { replaceHeader }), '/headers/rewrap', rewrap)
    expect(answer.status).toBe(403)
    expect(replaceHeader).not.toHaveBeenCalled()
  })

  it('reaches the service for thread content only as no manager, which holds it to the admin add', async () => {
    const replaceHeader = vi.fn().mockResolvedValue(true)
    const answer = await post(app(['conversations:claim-sms'], { replaceHeader }), '/headers/rewrap', addAdmin)
    expect(answer.status).toBe(200)
    expect(replaceHeader).toHaveBeenCalledWith('a'.repeat(64), expect.objectContaining({ doc: 'msg-1', thread: 'conv-1' }), null, addAdmin.to, 'message', { manager: false })
  })

  it('is served the pass as no manager; a role manager as one', async () => {
    const headerWork = vi.fn().mockResolvedValue({ items: [], cursor: null, deleted: 0, waiting: 0 })
    await post(app(['conversations:read-assigned', 'conversations:claim-sms'], { headerWork }), '/header-work', {})
    await post(app(['hubs:manage-members'], { headerWork }), '/header-work', { cursor: 't:' })
    expect(headerWork.mock.calls).toEqual([
      [HUB, 'a'.repeat(64), undefined, { manager: false }],
      [HUB, 'a'.repeat(64), 't:', { manager: true }],
    ])
  })
})

describe('POST /hubs/:hubId/keys/header-work is bounded (#4034 review F2)', () => {
  it('is refused, before any page is read, to a caller who can do none of its work', async () => {
    const headerWork = vi.fn()
    for (const perms of [[], ['conversations:claim-sms'], ['calls:answer']]) {
      const answer = await post(app(perms, { headerWork }), '/header-work', {})
      expect(answer.status).toBe(403)
    }
    expect(headerWork).not.toHaveBeenCalled()
  })

  it('answers 429 with Retry-After once the caller has had its pages this minute, and reads nothing', async () => {
    const headerWork = vi.fn()
    const answer = await post(app(['hubs:manage-members'], { headerWork }, { limited: true }), '/header-work', {})
    expect(answer.status).toBe(429)
    expect(answer.headers.get('Retry-After')).toBe('60')
    expect(await answer.json()).toMatchObject({ code: 'rate_limited' })
    expect(headerWork).not.toHaveBeenCalled()
  })
})
