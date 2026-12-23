/**
 * The recovery routes check their recovery:* permission IN the hub the request
 * names (#3292), and keep `callerHasHubAccess` as a second check.
 *
 * The router is mounted outside `/hubs/:hubId`, so the context's `permissions`
 * are the caller's GLOBAL set. Every case below therefore resolves authority
 * from `hubRoles` against real role definitions — a custom hub role carrying
 * the permission, the seeded hub-admin template, or role-volunteer (a member
 * holding no recovery permission) — and never from a `*` grant, except where a
 * case is about the super-admin.
 */
import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@worker/types'
import recoveryGroupRoutes from '@worker/routes/recovery-group'
import { CATALOG_VERSION, DEFAULT_ROLES, type Role } from '@shared/permissions'
import { NOT_A_SHARE_HOLDER } from '@worker/services/recovery-group'

const HUB_A = '11111111-1111-4111-8111-111111111111'
const HUB_B = '22222222-2222-4222-8222-222222222222'
const HUB_C = '33333333-3333-4333-8333-333333333333'
const CALLER = 'a'.repeat(64)
const RECOVERING_USER = 'b'.repeat(64)

const now = new Date().toISOString()
const seeded: Role[] = DEFAULT_ROLES.map(r => ({ ...r, createdAt: now, updatedAt: now }))

function hubRole(id: string, hubId: string, permissions: string[]): Role {
  return { id, name: null, hubId, slug: id, permissions, isDefault: false, isSystem: false, description: '', createdAt: now, updatedAt: now }
}

const roles: Role[] = [
  ...seeded,
  hubRole('role-a-view', HUB_A, ['recovery:view']),
  hubRole('role-a-manage', HUB_A, ['recovery:manage']),
  hubRole('role-a-approve', HUB_A, ['recovery:approve']),
  hubRole('role-a-holder', HUB_A, ['recovery:hold-share']),
  hubRole('role-b-view', HUB_B, ['recovery:view']),
]

interface Caller {
  roles?: string[]
  /** Each role is resolved from a bundle signed under `signedAt` (the newest catalogue unless a case says otherwise). */
  hubRoles?: { hubId: string; roleIds: string[]; signedAt?: number }[]
  /** The context's (global) permission set — never consulted for a recovery permission. */
  permissions?: string[]
}

function makeService() {
  return {
    enrollHub: vi.fn().mockResolvedValue(undefined),
    rotateGroup: vi.fn().mockResolvedValue(undefined),
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    getGroup: vi.fn().mockResolvedValue({ hubId: HUB_A }),
    getSession: vi.fn().mockResolvedValue({ sessionId: 's1', hubId: HUB_A, userPubkey: RECOVERING_USER, status: 'verified' }),
    contributeShare: vi.fn().mockResolvedValue({ ok: true, status: 'verified', contributionCount: 1 }),
    applyEmergencyOverride: vi.fn().mockResolvedValue(undefined),
    cancelSession: vi.fn().mockResolvedValue(undefined),
    getMyShareEnvelope: vi.fn().mockResolvedValue({ hubId: HUB_A, shareEnvelope: 'env' }),
    issueLivenessChallenge: vi.fn().mockResolvedValue({ challenge: 'c', expiresAt: now }),
    submitLivenessProof: vi.fn().mockResolvedValue({ verifiedAt: now }),
  }
}

function createApp(caller: Caller, service = makeService()) {
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('pubkey', CALLER)
    c.set('permissions', caller.permissions ?? [])
    c.set('allRoles', roles)
    c.set('services', { recoveryGroup: service } as unknown as AppEnv['Variables']['services'])
    c.set('user', {
      pubkey: CALLER,
      roles: caller.roles ?? [],
      hubRoles: (caller.hubRoles ?? []).map(({ hubId, roleIds, signedAt = CATALOG_VERSION }) => ({
        hubId, roleIds, catalogVersions: Object.fromEntries(roleIds.map(id => [id, signedAt])),
      })),
    } as unknown as AppEnv['Variables']['user'])
    await next()
  })
  app.route('/recovery-group', recoveryGroupRoutes.authenticated)
  return { app, service }
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

const enrollBody = (hubId: string) => ({
  hubId,
  threshold: 2,
  totalShares: 3,
  groupPublicKey: 'a'.repeat(64),
  shareEnvelopes: [1, 2, 3].map(i => ({ holderPubkey: String(i).repeat(64), shareEnvelope: `e${i}`, livenessPublicKey: 'c'.repeat(64) })),
  shareCommitments: ['x', 'y', 'z'],
  sigchainLinkHash: 'd'.repeat(64),
})

describe('recovery routes check the permission in the request hub (#3292)', () => {
  it('a hub role carrying recovery:view reads that hub, and only that hub', async () => {
    const { app, service } = createApp({
      hubRoles: [
        { hubId: HUB_A, roleIds: ['role-a-view'] },
        { hubId: HUB_B, roleIds: ['role-volunteer'] },
      ],
    })
    expect((await app.request(`/recovery-group/${HUB_A}`)).status).toBe(200)

    // A member of hub B, holding recovery:view in hub A only: the permission
    // check — not the membership check — is what refuses.
    const inB = await app.request(`/recovery-group/${HUB_B}`)
    expect(inB.status).toBe(403)
    expect(await inB.json()).toMatchObject({ required: 'recovery:view' })

    // Not a member of hub C at all.
    expect((await app.request(`/recovery-group/${HUB_C}`)).status).toBe(403)
    expect((await app.request(`/recovery-group/sessions?hubId=${HUB_B}`)).status).toBe(403)
    expect(service.getGroup).toHaveBeenCalledTimes(1)
    expect(service.getGroup).toHaveBeenCalledWith(HUB_A)
    expect(service.listSessions).not.toHaveBeenCalled()
  })

  it('a recovery permission in the context\'s global set grants nothing in a hub', async () => {
    const { app, service } = createApp({
      permissions: ['recovery:view', 'recovery:manage'],
      hubRoles: [{ hubId: HUB_A, roleIds: ['role-volunteer'] }],
    })
    expect((await app.request(`/recovery-group/${HUB_A}`)).status).toBe(403)
    expect((await app.request('/recovery-group/enroll', json(enrollBody(HUB_A)))).status).toBe(403)
    expect(service.getGroup).not.toHaveBeenCalled()
    expect(service.enrollHub).not.toHaveBeenCalled()
  })

  it('a caller holding the permission in no hub is refused before any lookup', async () => {
    const { app, service } = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-volunteer'] }] })
    const res = await app.request('/recovery-group/session/s1')
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ required: 'recovery:view' })
    expect(service.getSession).not.toHaveBeenCalled()
  })

  it.each([1, 2])('an admin whose bundle was signed at catalogue %i, before recovery permissions existed, has none until it is signed again', async (signedAt) => {
    const { app, service } = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-hub-admin'], signedAt }] })
    expect((await app.request('/recovery-group/enroll', json(enrollBody(HUB_A)))).status).toBe(403)
    expect((await app.request(`/recovery-group/${HUB_A}`)).status).toBe(403)
    expect((await app.request('/recovery-group/session/s1/emergency', json({
      approverPubkey: CALLER, justification: 'locked out', signature: 'f'.repeat(128),
    }))).status).toBe(403)
    expect(service.enrollHub).not.toHaveBeenCalled()
    expect(service.applyEmergencyOverride).not.toHaveBeenCalled()
  })

  it('the hub-admin template enrols, views and approves in its hub', async () => {
    const { app, service } = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-hub-admin'] }] })
    expect((await app.request('/recovery-group/enroll', json(enrollBody(HUB_A)))).status).toBe(200)
    expect((await app.request(`/recovery-group/${HUB_A}`)).status).toBe(200)
    expect((await app.request('/recovery-group/session/s1/emergency', json({
      approverPubkey: CALLER, justification: 'locked out', signature: 'f'.repeat(128),
    }))).status).toBe(200)
    expect(service.enrollHub).toHaveBeenCalledTimes(1)
    expect(service.applyEmergencyOverride).toHaveBeenCalledTimes(1)
    // …but is not made a share holder by it.
    expect((await app.request(`/recovery-group/shares/my?hubId=${HUB_A}`)).status).toBe(403)
    expect(service.getMyShareEnvelope).not.toHaveBeenCalled()
  })

  it('a hub admin of one hub cannot enrol another hub\'s group', async () => {
    const { app, service } = createApp({
      hubRoles: [
        { hubId: HUB_A, roleIds: ['role-hub-admin'] },
        { hubId: HUB_B, roleIds: ['role-volunteer'] },
      ],
    })
    expect((await app.request('/recovery-group/enroll', json(enrollBody(HUB_B)))).status).toBe(403)
    expect((await app.request('/recovery-group/rotate', json({ ...enrollBody(HUB_B), rewrappedUserEnvelopes: [] }))).status).toBe(403)
    expect(service.enrollHub).not.toHaveBeenCalled()
    expect(service.rotateGroup).not.toHaveBeenCalled()
  })

  it('a super-admin acts in every hub', async () => {
    const { app } = createApp({ roles: ['role-super-admin'] })
    expect((await app.request(`/recovery-group/${HUB_C}`)).status).toBe(200)
    expect((await app.request('/recovery-group/enroll', json(enrollBody(HUB_C)))).status).toBe(200)
  })
})

describe('session routes resolve the session\'s hub (#3292)', () => {
  const override = json({ approverPubkey: CALLER, justification: 'locked out', signature: 'f'.repeat(128) })

  it('an approver of another hub, with no role in the session\'s hub, reads it as not found', async () => {
    const service = makeService()
    service.getSession.mockResolvedValue({ sessionId: 's1', hubId: HUB_B, userPubkey: RECOVERING_USER, status: 'verified' })
    const { app } = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-a-approve'] }] }, service)
    expect((await app.request('/recovery-group/session/s1/emergency', override)).status).toBe(404)
    expect(service.applyEmergencyOverride).not.toHaveBeenCalled()
  })

  it('a member of the session\'s hub without recovery:approve there is forbidden', async () => {
    const service = makeService()
    service.getSession.mockResolvedValue({ sessionId: 's1', hubId: HUB_B, userPubkey: RECOVERING_USER, status: 'verified' })
    const { app } = createApp({
      hubRoles: [
        { hubId: HUB_A, roleIds: ['role-a-approve'] },
        { hubId: HUB_B, roleIds: ['role-volunteer'] },
      ],
    }, service)
    const res = await app.request('/recovery-group/session/s1/emergency', override)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ required: 'recovery:approve' })
    expect(service.applyEmergencyOverride).not.toHaveBeenCalled()
  })

  it('a holder contributes only with recovery:hold-share in the session\'s hub, and the service still checks enrolment', async () => {
    const holder = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-a-holder'] }] })
    const body = json({ encryptedShare: 'x', contributorSignature: 'a'.repeat(128) })
    expect((await holder.app.request('/recovery-group/session/s1/contribute', body)).status).toBe(200)
    expect(holder.service.contributeShare).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', contributorPubkey: CALLER }))

    const service = makeService()
    service.getSession.mockResolvedValue({ sessionId: 's1', hubId: HUB_B, userPubkey: RECOVERING_USER, status: 'verified' })
    const elsewhere = createApp({
      hubRoles: [
        { hubId: HUB_A, roleIds: ['role-a-holder'] },
        { hubId: HUB_B, roleIds: ['role-volunteer'] },
      ],
    }, service)
    const res = await elsewhere.app.request('/recovery-group/session/s1/contribute', json({ encryptedShare: 'x', contributorSignature: 'a'.repeat(128) }))
    expect(res.status).toBe(403)
    expect(service.contributeShare).not.toHaveBeenCalled()
  })

  it('cancel passes the manager bypass only for recovery:manage in the session\'s hub', async () => {
    const manager = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-a-manage'] }] })
    expect((await manager.app.request('/recovery-group/session/s1/cancel', { method: 'POST' })).status).toBe(200)
    expect(manager.service.cancelSession).toHaveBeenCalledWith(expect.objectContaining({ hasManagePermission: true }))

    const member = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-volunteer'] }] })
    await member.app.request('/recovery-group/session/s1/cancel', { method: 'POST' })
    expect(member.service.cancelSession).toHaveBeenCalledWith(expect.objectContaining({ hasManagePermission: false }))

    const service = makeService()
    service.getSession.mockResolvedValue({ sessionId: 's1', hubId: HUB_B, userPubkey: RECOVERING_USER, status: 'verified' })
    const foreign = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-a-manage'] }] }, service)
    expect((await foreign.app.request('/recovery-group/session/s1/cancel', { method: 'POST' })).status).toBe(404)
    expect(service.cancelSession).not.toHaveBeenCalled()
  })
})

describe('share routes need recovery:hold-share in the named hub (#3292)', () => {
  it('a holder role in the hub reaches the service, which still checks membership and enrolment', async () => {
    const { app, service } = createApp({ hubRoles: [{ hubId: HUB_A, roleIds: ['role-a-holder'] }] })
    expect((await app.request(`/recovery-group/shares/my?hubId=${HUB_A}`)).status).toBe(200)
    expect((await app.request('/recovery-group/shares/liveness/challenge', json({ hubId: HUB_A }))).status).toBe(200)
    expect(service.getMyShareEnvelope).toHaveBeenCalledWith({ hubId: HUB_A, holderPubkey: CALLER })
    expect(service.issueLivenessChallenge).toHaveBeenCalledWith({ hubId: HUB_A, holderPubkey: CALLER })
  })

  it('without it in that hub, the refusal is the one message a non-holder gets', async () => {
    const { app, service } = createApp({
      hubRoles: [
        { hubId: HUB_A, roleIds: ['role-a-holder'] },
        { hubId: HUB_B, roleIds: ['role-volunteer'] },
      ],
    })
    for (const res of [
      await app.request(`/recovery-group/shares/my?hubId=${HUB_B}`),
      await app.request(`/recovery-group/shares/my?hubId=${HUB_C}`),
      await app.request('/recovery-group/shares/liveness/challenge', json({ hubId: HUB_B })),
      await app.request('/recovery-group/shares/liveness', json({ hubId: HUB_B, challenge: 'a'.repeat(64), proof: 'b'.repeat(128) })),
    ]) {
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: NOT_A_SHARE_HOLDER })
    }
    expect(service.getMyShareEnvelope).not.toHaveBeenCalled()
    expect(service.issueLivenessChallenge).not.toHaveBeenCalled()
    expect(service.submitLivenessProof).not.toHaveBeenCalled()
  })
})
