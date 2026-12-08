/**
 * The refusals of the format-2 key routes carry their machine-readable `code`
 * (#2961): the re-wrap job must tell a shredded hub from one with no authority
 * chain from a header that has fallen behind, and only the code says which.
 */
import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import groupKeysRoutes from '@worker/routes/group-keys'
import { ServiceError } from '@worker/services/service-error'
import { serviceErrorHandler } from '../../helpers/service-error-handler'

vi.mock('@worker/lib/ws-events', () => ({ publishEvent: vi.fn() }))

const HUB = 'hub-1'
const header = { tier: 4, rk: 1, rid: 'cd'.repeat(16), epoch: 2, head: { seq: 7, hash: 'ef'.repeat(32) }, enc: '11'.repeat(1120), ct: '22'.repeat(48) }
const rewrap = {
  doc: { hub: HUB, typeRef: 'tag', doc: 'ab'.repeat(16), schemaVersion: 1 },
  from: { tier: 4, rk: 1, rid: header.rid, epoch: 1 },
  to: header,
}

function postRewrap(currentEpochs: () => Promise<unknown>) {
  const replaceHeader = vi.fn()
  const app = new Hono<AppEnv>()
  app.onError(serviceErrorHandler)
  app.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('hubId', HUB)
    c.set('permissions', ['hubs:manage-members'])
    c.set('services', { groupKeys: { currentEpochs, replaceHeader } } as unknown as AppEnv['Variables']['services'])
    await next()
  })
  app.route('/', groupKeysRoutes)
  const res = app.request('/headers/rewrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(rewrap),
  })
  return { res, replaceHeader }
}

describe('POST /hubs/:hubId/keys/headers/rewrap — a 409 names why', () => {
  it.each([
    ['hub_shredded', 'Hub is shredded — its keys are destroyed'],
    ['no_hub_chain', 'This hub has no authority chain yet'],
  ])('answers %s with its code', async (code, message) => {
    const { res, replaceHeader } = postRewrap(vi.fn().mockRejectedValue(new ServiceError(409, message, code)))
    const answer = await res
    expect(answer.status).toBe(409)
    expect(await answer.json()).toEqual({ error: message, code })
    expect(replaceHeader).not.toHaveBeenCalled()
  })
})
