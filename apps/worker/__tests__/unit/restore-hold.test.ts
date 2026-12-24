/**
 * The restore hold's sign-in rule and its lift (#3729 rule 7).
 *
 * - A sign-in is refused to a user every one of whose hubs is held and who
 *   manages roles in none of them: a member removed since the backup is listed
 *   again until the removal is replayed.
 * - The hold is lifted only by a role manager, and only while the server holds
 *   exactly the head that manager's device verified.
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

  function liftApp(permissions: string[], wasHeld = true) {
    const app = new Hono<AppEnv>()
    const services = {
      hubChain: { currentHead: vi.fn().mockResolvedValue(HEAD) },
      hubs: { clearRestoreHold: vi.fn().mockResolvedValue(wasHeld) },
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
    const lift = (head: unknown) => app.request('/hubs/hub-1/chain/hold/lift', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ head }),
    })
    return { lift, services }
  }

  it('lifts the hold for a role manager whose device verified the head the server holds, and audits it', async () => {
    const { lift, services } = liftApp(['hubs:manage-members'])
    const res = await lift(HEAD)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ wasHeld: true })
    expect(services.hubs.clearRestoreHold).toHaveBeenCalledWith('hub-1')
    expect(services.audit.log).toHaveBeenCalledWith('hubRestoreHoldLifted', 'cc'.repeat(32), { seq: 7 }, 'hub-1')
  })

  it('refuses a device that verified another head: one offline since the backup names the short chain', async () => {
    const { lift, services } = liftApp(['hubs:manage-members'])
    const res = await lift({ seq: 5, hash: 'cd'.repeat(32) })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'chain_head_moved', head: HEAD })
    expect(services.hubs.clearRestoreHold).not.toHaveBeenCalled()
  })

  it('refuses a member who does not manage roles', async () => {
    const { lift, services } = liftApp(['notes:create'])
    expect((await lift(HEAD)).status).toBe(403)
    expect(services.hubs.clearRestoreHold).not.toHaveBeenCalled()
  })
})
