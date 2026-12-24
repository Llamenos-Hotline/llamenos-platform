import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  steps: [] as string[],
  hubs: ['hub-1', 'hub-2'],
}))

vi.mock('@/lib/api', () => ({
  request: vi.fn(async () => {
    mocks.steps.push('server-revoke')
    return { revoked: true, deviceId: 'dev-2', hubIdsRequiringKeyRotation: mocks.hubs }
  }),
}))
vi.mock('@/lib/user-identity', () => ({
  appendDeviceRemoval: vi.fn(async () => { mocks.steps.push('signed-remove') }),
}))
// webauthn.ts reaches api/client, whose offline queue subscribes to unlocks at import.
vi.mock('@/lib/key-manager', () => ({ isUnlocked: () => true, getPublicKeyHex: () => 'a'.repeat(64), onUnlock: () => () => {} }))
const { VERIFIED, HEAD_AFTER_REMOVAL } = vi.hoisted(() => ({
  VERIFIED: { state: { groups: [] } },
  HEAD_AFTER_REMOVAL: { seq: 5, hash: 'e'.repeat(64) },
}))
vi.mock('@/lib/hub-chain', () => ({
  // The real one verifies the hub's chain, reads this user's own head (past
  // the removal just signed) and appends whatever `next` builds on it.
  appendKeyringLinks: vi.fn(async (hub: string, _signer: string, next: (v: unknown, h: unknown) => Promise<unknown>) => {
    mocks.steps.push(`maintain:${hub}`)
    await next(VERIFIED, HEAD_AFTER_REMOVAL)
  }),
}))
vi.mock('@/lib/group-keys', () => ({ nextOwnUserGroupLink: vi.fn(async () => null) }))

const { revokeDevice } = await import('./devices')

beforeEach(() => { vi.clearAllMocks(); mocks.steps = []; mocks.hubs = ['hub-1', 'hub-2'] })

describe('revokeDevice', () => {
  it('signs the removal before revoking and maintains every affected hub', async () => {
    const device = { id: 'dev-2', ed25519Pubkey: 'b'.repeat(64) }
    await expect(revokeDevice(device)).resolves.toMatchObject({ revoked: true, deviceId: 'dev-2' })
    expect(mocks.steps).toEqual(['signed-remove', 'server-revoke', 'maintain:hub-1', 'maintain:hub-2'])
    const { appendDeviceRemoval } = await import('@/lib/user-identity')
    expect(appendDeviceRemoval).toHaveBeenCalledWith('a'.repeat(64), { deviceId: 'dev-2', devicePubkey: 'b'.repeat(64) })
  })

  it('signs, in each affected hub, this user\'s own user-group rotation the crate derives (reason device) on the post-removal head (#3605)', async () => {
    const { nextOwnUserGroupLink } = await import('@/lib/group-keys')
    await revokeDevice({ id: 'dev-2', ed25519Pubkey: 'b'.repeat(64) })
    expect(vi.mocked(nextOwnUserGroupLink).mock.calls).toEqual([
      ['hub-1', VERIFIED.state, HEAD_AFTER_REMOVAL],
      ['hub-2', VERIFIED.state, HEAD_AFTER_REMOVAL],
    ])
  })
})
