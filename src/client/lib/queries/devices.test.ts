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
vi.mock('@/lib/key-manager', () => ({ isUnlocked: () => true, getPublicKeyHex: () => 'a'.repeat(64) }))
vi.mock('@/lib/hub-chain', () => ({
  appendKeyringLinks: vi.fn(async (hub: string) => { mocks.steps.push(`maintain:${hub}`) }),
}))
vi.mock('@/lib/group-keys', () => ({ nextOwnUserGroupLink: vi.fn() }))

const { revokeDevice } = await import('./devices')

beforeEach(() => { mocks.steps = []; mocks.hubs = ['hub-1', 'hub-2'] })

describe('revokeDevice', () => {
  it('signs the removal before revoking and maintains every affected hub', async () => {
    const device = { id: 'dev-2', ed25519Pubkey: 'b'.repeat(64) }
    await expect(revokeDevice(device)).resolves.toMatchObject({ revoked: true, deviceId: 'dev-2' })
    expect(mocks.steps).toEqual(['signed-remove', 'server-revoke', 'maintain:hub-1', 'maintain:hub-2'])
    const { appendDeviceRemoval } = await import('@/lib/user-identity')
    expect(appendDeviceRemoval).toHaveBeenCalledWith('a'.repeat(64), { deviceId: 'dev-2', devicePubkey: 'b'.repeat(64) })
  })
})
