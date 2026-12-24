/**
 * The restore hold's sign-in rule and its lift (#3729 rule 7).
 *
 * - A sign-in is refused to a user every one of whose hubs is held and who
 *   manages roles in none of them: a member removed since the backup is listed
 *   again until the removal is replayed.
 * - The lift route: only a role manager, with the verified head and the
 *   anchor the device held before that read; each refusal's code. What the
 *   anchor must be is judged in `liftRestoreHoldInTx`, exercised against
 *   PostgreSQL in integration-bun/conversation-thread-keys.test.ts.
 */
import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types/infra'
import { restoreHoldRefusesSignIn } from '@worker/lib/restore-hold'

import hubChainRoutes from '@worker/routes/hub-chain'

const role = (id: string, permissions: string[]) => ({ id, name: id, slug: id, permissions, isDefault: false, isSystem: false, description: '', createdAt: '', updatedAt: '' })
const ROLES = [role('role-volunteer', ['notes:create', 'hubs:read']), role('role-manager', ['hubs:manage-members']), role('role-super-admin', ['*'])]

function signInServices(held: string[]) {
  return {
    hubs: { heldHubIds: vi.fn(async (ids: readonly string[]) => new Set(ids.filter(id => held.includes(id)))) },
    roles: { getRoles: vi.fn(async () => ({ roles: ROLES as never })) },
  }
}

describe('restoreHoldRefusesSignIn', () => {
  const volunteerIn = (...hubs: string[]) => ({ roles: [], hubRoles: hubs.map(hubId => ({ hubId, roleIds: ['role-volunteer'] })) })

  it('refuses a member whose every hub is held and who manages roles in none', async () => {
    expect(await restoreHoldRefusesSignIn(signInServices(['a', 'b']), volunteerIn('a', 'b'))).toBe(true)
  })

  it('lets in a member with a hub that is not held', async () => {
    expect(await restoreHoldRefusesSignIn(signInServices(['a']), volunteerIn('a', 'b'))).toBe(false)
  })

  it('lets in a role manager of a held hub, who replays and lifts the hold', async () => {
    const user = { roles: [], hubRoles: [{ hubId: 'a', roleIds: ['role-volunteer'] }, { hubId: 'b', roleIds: ['role-manager'] }] }
    expect(await restoreHoldRefusesSignIn(signInServices(['a', 'b']), user)).toBe(false)
  })

  it('lets in a super admin and a user in no hub', async () => {
    expect(await restoreHoldRefusesSignIn(signInServices(['a']), { roles: ['role-super-admin'], hubRoles: [{ hubId: 'a', roleIds: [] }] })).toBe(false)
    expect(await restoreHoldRefusesSignIn(signInServices(['a']), { roles: [], hubRoles: [] })).toBe(false)
  })

  it('refuses nobody when nothing is held', async () => {
    expect(await restoreHoldRefusesSignIn(signInServices([]), volunteerIn('a'))).toBe(false)
  })
})

describe('POST /hubs/:hubId/chain/hold/lift', () => {
  const HEAD = { seq: 7, hash: 'ab'.repeat(32) }
  const ANCHOR = { seq: 6, hash: 'ef'.repeat(32) }
  type Lift = Awaited<ReturnType<import('@worker/services/hub-chain').HubChainService['liftRestoreHold']>>

  function liftApp(permissions: string[], outcome: Lift = { kind: 'lifted', wasHeld: true, head: HEAD }) {
    const app = new Hono<AppEnv>()
    const services = {
      hubChain: { liftRestoreHold: vi.fn().mockResolvedValue(outcome) },
      audit: { log: vi.fn() },
    }
    app.use('*', async (c, next) => {
      c.set('pubkey', 'cc'.repeat(32) as never)
      c.set('hubId', 'hub-1' as never)
      c.set('permissions', permissions as never)
      c.set('services', services as never)
      await next()
    })
    app.route('/hubs/:hubId/chain', hubChainRoutes)
    const lift = (body: unknown) => app.request('/hubs/hub-1/chain/hold/lift', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    return { lift, services }
  }

  it('lifts the hold for a role manager, passing the verified head and the pre-read anchor, and audits it', async () => {
    const { lift, services } = liftApp(['hubs:manage-members'])
    const res = await lift({ head: HEAD, anchor: ANCHOR })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ wasHeld: true })
    expect(services.hubChain.liftRestoreHold).toHaveBeenCalledWith('hub-1', HEAD, ANCHOR)
    expect(services.audit.log).toHaveBeenCalledWith('hubRestoreHoldLifted', 'cc'.repeat(32), { seq: 7, anchorSeq: 6 }, 'hub-1')
  })

  it('does not audit a lift of a hold that had already lapsed', async () => {
    const { lift, services } = liftApp(['hubs:manage-members'], { kind: 'lifted', wasHeld: false, head: HEAD })
    const res = await lift({ head: HEAD, anchor: ANCHOR })
    expect(await res.json()).toEqual({ wasHeld: false })
    expect(services.audit.log).not.toHaveBeenCalled()
  })

  it('answers 409 chain_head_moved when the server holds another head', async () => {
    const { lift, services } = liftApp(['hubs:manage-members'], { kind: 'head_moved', head: HEAD })
    const res = await lift({ head: { seq: 5, hash: 'cd'.repeat(32) }, anchor: ANCHOR })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'chain_head_moved', head: HEAD })
    expect(services.audit.log).not.toHaveBeenCalled()
  })

  it('answers 409 restore_anchor_not_past for a device that held nothing past the restored head', async () => {
    const { lift, services } = liftApp(['hubs:manage-members'], { kind: 'anchor_not_past', restoredSeq: 7 })
    const res = await lift({ head: HEAD, anchor: HEAD })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'restore_anchor_not_past' })
    expect(services.audit.log).not.toHaveBeenCalled()
  })

  it('answers 409 restore_chain_behind while a device has replayed a link the server lacks', async () => {
    const { lift } = liftApp(['hubs:manage-members'], { kind: 'chain_behind', behindSeq: 8, head: HEAD })
    const res = await lift({ head: HEAD, anchor: ANCHOR })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'restore_chain_behind' })
  })

  it('refuses a body without the anchor', async () => {
    const { lift, services } = liftApp(['hubs:manage-members'])
    expect((await lift({ head: HEAD })).status).toBe(400)
    expect(services.hubChain.liftRestoreHold).not.toHaveBeenCalled()
  })

  it('refuses a member who does not manage roles', async () => {
    const { lift, services } = liftApp(['notes:create'])
    expect((await lift({ head: HEAD, anchor: ANCHOR })).status).toBe(403)
    expect(services.hubChain.liftRestoreHold).not.toHaveBeenCalled()
  })
})

describe('POST /hubs/:hubId/chain: a replay\'s heldSeq (#3729 rule 7)', () => {
  const LINK = {
    hub: 'hub-1',
    seq: 5,
    prevHash: 'aa'.repeat(32),
    signerUser: 'bb'.repeat(32),
    signerDevice: 'cc'.repeat(32),
    signerUserHead: { seq: 1, hash: 'dd'.repeat(32) },
    body: { type: 'role_revoke' },
    entryHash: 'ee'.repeat(32),
    sig: 'ff'.repeat(64),
  }

  function appendApp() {
    const app = new Hono<AppEnv>()
    const services = {
      hubChain: { append: vi.fn().mockResolvedValue({ head: { seq: 5, hash: LINK.entryHash }, departed: [], departedErased: [], departedDeactivated: [], joined: [], admitted: [] }) },
      audit: { log: vi.fn() },
    }
    app.use('*', async (c, next) => {
      c.set('pubkey', 'bb'.repeat(32) as never)
      c.set('hubId', 'hub-1' as never)
      c.set('permissions', ['hubs:read'] as never)
      c.set('services', services as never)
      await next()
    })
    app.route('/hubs/:hubId/chain', hubChainRoutes)
    const append = (body: unknown) => app.request('/hubs/hub-1/chain', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    return { append, services }
  }

  it('answers 400 for a heldSeq past the stored seq range, and records nothing', async () => {
    const { append, services } = appendApp()
    expect((await append({ link: LINK, replay: true, heldSeq: 2_147_483_648 })).status).toBe(400)
    expect((await append({ link: LINK, replay: true, heldSeq: Number.MAX_SAFE_INTEGER })).status).toBe(400)
    expect(services.hubChain.append).not.toHaveBeenCalled()
  })

  it('answers 400 for a heldSeq below the replayed link\'s own seq', async () => {
    const { append, services } = appendApp()
    expect((await append({ link: LINK, replay: true, heldSeq: LINK.seq - 1 })).status).toBe(400)
    expect(services.hubChain.append).not.toHaveBeenCalled()
  })

  it('passes a heldSeq at or past the link\'s seq, up to the largest stored seq', async () => {
    const { append, services } = appendApp()
    expect((await append({ link: LINK, replay: true, heldSeq: LINK.seq })).status).toBe(201)
    expect((await append({ link: LINK, replay: true, heldSeq: 2_147_483_647 })).status).toBe(201)
    expect(services.hubChain.append).toHaveBeenLastCalledWith('hub-1', LINK, expect.objectContaining({ replay: true, heldSeq: 2_147_483_647 }))
  })
})
