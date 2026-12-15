/**
 * The hub-chain append route's audit entries for a removal (#2961 Model 3).
 *
 * Who is erased is the server's word, and an admin's device signs the
 * `role_revoke` on it (`revoke-erased-members`). The removal's `userRemoved`
 * entry says so — the account-erasure marker as its trigger, and the signing
 * user and device — and an admin's own removal of a member who is not erased
 * carries none of it: a log marking every removal as an erasure's would hide
 * the one that was.
 */
import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import type { AppendEffects } from '@worker/services/hub-chain'
import { ERASED_ACTOR } from '@worker/services/audit'
import { signHubLinkMock } from '../../../../../tests/mocks/hub-chain-mock'

vi.mock('@worker/lib/ws-events', () => ({ publishEvent: vi.fn() }))
vi.mock('@worker/lib/ws-manager', () => ({ getConnectionManager: () => null }))
vi.mock('@worker/telephony/registrar', () => ({ revokeSipIdentityIfRoleless: vi.fn().mockResolvedValue(undefined) }))

const { default: hubChainRoutes, DEACTIVATED_TRIGGER } = await import('@worker/routes/hub-chain')

const HUB = 'hub-1'
const ADMIN_SEED = '11'.repeat(32)
const ADMIN = 'a'.repeat(64)
const MEMBER = 'b'.repeat(64)

const revoke = signHubLinkMock({
  hub: HUB,
  seq: 5,
  prevHash: '0'.repeat(64),
  signerUser: ADMIN,
  signerUserHead: { seq: 1, hash: '1'.repeat(64) },
  body: { type: 'role_revoke', user: MEMBER, bundle: 'role-volunteer' },
}, ADMIN_SEED)

function appWith(effects: AppendEffects) {
  const log = vi.fn().mockResolvedValue(undefined)
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', ADMIN)
    c.set('hubId', HUB)
    c.set('allRoles', [] as unknown as AppEnv['Variables']['allRoles'])
    c.set('services', {
      hubChain: { append: vi.fn().mockResolvedValue(effects) },
      audit: { log },
    } as unknown as AppEnv['Variables']['services'])
    c.env = { SERVER_KEK: 'kek' } as unknown as AppEnv['Bindings']
    await next()
  })
  app.route('/', hubChainRoutes)
  return { app, log }
}

const post = (app: Hono<AppEnv>) => app.request('/', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ link: revoke }),
})

const removals = (log: ReturnType<typeof vi.fn>) =>
  log.mock.calls.filter(([event]) => event === 'userRemoved').map(([, , details, hubId]) => ({ details, hubId }))

const head = { seq: 5, hash: revoke.entryHash }

describe('POST /hubs/:hubId/chain — a removal\'s audit entry', () => {
  it('marks a removal the server reports erased: the erasure trigger, the member, and the signing device', async () => {
    const { app, log } = appWith({ head, departed: [MEMBER], departedErased: [MEMBER], departedDeactivated: [], joined: [], admitted: [] })
    expect((await post(app)).status).toBe(201)
    expect(removals(log)).toEqual([{
      hubId: HUB,
      details: {
        target: MEMBER,
        via: 'chain',
        seq: 5,
        trigger: ERASED_ACTOR,
        signerUser: ADMIN,
        signerDevice: revoke.signerDevice,
      },
    }])
  })

  it('marks a removal the server reports deactivated: the deactivation trigger, the member, and the signing device', async () => {
    const { app, log } = appWith({ head, departed: [MEMBER], departedErased: [], departedDeactivated: [MEMBER], joined: [], admitted: [] })
    expect((await post(app)).status).toBe(201)
    expect(removals(log)).toEqual([{
      hubId: HUB,
      details: { target: MEMBER, via: 'chain', seq: 5, trigger: DEACTIVATED_TRIGGER, signerUser: ADMIN, signerDevice: revoke.signerDevice },
    }])
  })

  it('an admin\'s own removal of a member who is not erased carries no erasure marker', async () => {
    const { app, log } = appWith({ head, departed: [MEMBER], departedErased: [], departedDeactivated: [], joined: [], admitted: [] })
    expect((await post(app)).status).toBe(201)
    const [entry] = removals(log)
    expect(entry).toEqual({ hubId: HUB, details: { target: MEMBER, via: 'chain', seq: 5 } })
    expect(entry.details).not.toHaveProperty('trigger')
  })
})
