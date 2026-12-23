/**
 * Who may read and change which hub a messaging channel or a receiving number
 * belongs to (#3954): the instance administrator alone (#3943), and only outside
 * any hub, because the decision is one across hubs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import providerSetupRoutes from '@worker/routes/provider-setup'

const ASSIGNMENTS = {
  channels: [{ channel: 'telegram', identity: 'hotline_bot', hubId: null, status: 'unassigned' }],
  numbers: [],
  activeHubIds: ['hub-1', 'hub-2'],
}

function makeApp(permissions: string[], hubId?: string) {
  const providerSetup = {
    channelAssignments: vi.fn().mockResolvedValue(ASSIGNMENTS),
    setChannelHub: vi.fn().mockResolvedValue(undefined),
    setNumberHub: vi.fn().mockResolvedValue(undefined),
  }
  const log = vi.fn().mockResolvedValue(undefined)
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', 'a'.repeat(64))
    c.set('permissions', permissions)
    if (hubId) c.set('hubId', hubId)
    c.set('services', { providerSetup, audit: { log } } as unknown as AppEnv['Variables']['services'])
    c.set('requestId', 'test-req')
    await next()
  })
  app.route('/', providerSetupRoutes)
  return { app, providerSetup, log }
}

const put = (body: unknown) => ({
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

beforeEach(() => vi.clearAllMocks())

describe('GET /channel-assignments', () => {
  it('shows an instance administrator every channel and number', async () => {
    const { app } = makeApp(['system:manage-hubs'])
    const res = await app.request('/channel-assignments')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(ASSIGNMENTS)
  })

  it('refuses anyone without instance authority', async () => {
    const { app, providerSetup } = makeApp(['telephony:manage-providers', 'telephony:view-numbers'])
    expect((await app.request('/channel-assignments')).status).toBe(403)
    expect(providerSetup.channelAssignments).not.toHaveBeenCalled()
  })

  it('refuses a hub-scoped mount, even for an instance administrator', async () => {
    const { app, providerSetup } = makeApp(['system:manage-hubs'], 'hub-1')
    expect((await app.request('/channel-assignments')).status).toBe(400)
    expect(providerSetup.channelAssignments).not.toHaveBeenCalled()
  })
})

describe('PUT /channel-assignments', () => {
  it('gives the channel to the hub, logs it, and answers with the list after the change', async () => {
    const { app, providerSetup, log } = makeApp(['system:manage-hubs'])
    const res = await app.request('/channel-assignments', put({ channel: 'telegram', hubId: 'hub-2' }))
    expect(res.status).toBe(200)
    expect(providerSetup.setChannelHub).toHaveBeenCalledWith('telegram', 'hub-2')
    expect(providerSetup.channelAssignments).toHaveBeenCalled()
    expect(log).toHaveBeenCalledOnce()
    expect(log.mock.calls[0].slice(0, 2)).toEqual(['channelAssigned', 'a'.repeat(64)])
  })

  it('releases a channel with a null hub', async () => {
    const { app, providerSetup } = makeApp(['system:manage-hubs'])
    expect((await app.request('/channel-assignments', put({ channel: 'rcs', hubId: null }))).status).toBe(200)
    expect(providerSetup.setChannelHub).toHaveBeenCalledWith('rcs', null)
  })

  it('releases a channel whose hub is left out, as the generated mobile types send it', async () => {
    const { app, providerSetup } = makeApp(['system:manage-hubs'])
    expect((await app.request('/channel-assignments', put({ channel: 'telegram' }))).status).toBe(200)
    expect(providerSetup.setChannelHub).toHaveBeenCalledWith('telegram', null)
    expect((await app.request('/number-assignments', put({ number: '+15551234567' }))).status).toBe(200)
    expect(providerSetup.setNumberHub).toHaveBeenCalledWith('+15551234567', null)
  })

  it.each([
    ['a hub administrator', ['telephony:manage-providers', 'hubs:configure'], undefined, 403],
    ['an instance administrator inside a hub', ['system:manage-hubs'], 'hub-1', 400],
  ] as const)('refuses %s', async (_who, permissions, hubId, status) => {
    const { app, providerSetup, log } = makeApp([...permissions], hubId)
    expect((await app.request('/channel-assignments', put({ channel: 'telegram', hubId: 'hub-1' }))).status).toBe(status)
    expect(providerSetup.setChannelHub).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('refuses a channel that does not exist', async () => {
    const { app, providerSetup } = makeApp(['system:manage-hubs'])
    expect((await app.request('/channel-assignments', put({ channel: 'carrier-pigeon', hubId: 'hub-1' }))).status).toBe(400)
    expect(providerSetup.setChannelHub).not.toHaveBeenCalled()
  })
})

describe('PUT /number-assignments', () => {
  it('gives the number to the hub and logs it', async () => {
    const { app, providerSetup, log } = makeApp(['system:manage-hubs'])
    const res = await app.request('/number-assignments', put({ number: '+15551234567', hubId: 'hub-2' }))
    expect(res.status).toBe(200)
    expect(providerSetup.setNumberHub).toHaveBeenCalledWith('+15551234567', 'hub-2')
    expect(log.mock.calls[0][0]).toBe('numberAssigned')
  })

  it('refuses a hub administrator, who can declare a number for their own account but not take one', async () => {
    const { app, providerSetup } = makeApp(['telephony:manage-providers'])
    expect((await app.request('/number-assignments', put({ number: '+15551234567', hubId: 'hub-1' }))).status).toBe(403)
    expect(providerSetup.setNumberHub).not.toHaveBeenCalled()
  })
})
