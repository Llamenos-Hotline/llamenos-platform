/**
 * #3971 — the pending member reads their key fingerprint to the admin approving them.
 * It is the fingerprint of the identity key of the user sigchain this device verified,
 * never of the key the server says this user has: a server that named another key would
 * otherwise have the member read out the number of the key it wants approved.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

// `packages/crypto/tests/fixtures/member-fingerprint.json`'s "alice" and "bob".
const VERIFIED_USER_PUBKEY = '69c145f315d29c172a18a318f530b389c0ce45eecd95eaa02ad69ca263e26df4'
const VERIFIED_FINGERPRINT = '52845 21697 42724 04151 80552 18124'
const SERVER_SAYS = '10f2ff0d9503c394e889892933333c1f55428fc57feb4f7a60eab0fd78019d1d'

// Stable across renders: the notice's effect depends on both callbacks.
const stable = vi.hoisted(() => ({ refreshProfile: async () => {}, refreshMemberHubs: async () => {} }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isKeyUnlocked: true, publicKey: SERVER_SAYS, refreshProfile: stable.refreshProfile }) }))
vi.mock('@/lib/config', () => ({ useConfig: () => ({ refreshMemberHubs: stable.refreshMemberHubs }) }))
vi.mock('@/lib/api', () => ({
  getMyPendingHubs: vi.fn(async () => ({ pending: [{ hubId: 'hub-1', hubName: 'Hub one' }] })),
}))
vi.mock('@/lib/hub-chain', () => ({ loadPendingHubChain: vi.fn(async () => ({ kind: 'verified' })) }))
vi.mock('@/lib/platform', async importOriginal => {
  const { memberKeyFingerprintMock } = await import('../../../../tests/mocks/member-fingerprint-mock')
  return {
    ...(await importOriginal<typeof import('@/lib/platform')>()),
    getVerifiedSigchainHead: async () => ({ userPubkey: VERIFIED_USER_PUBKEY, seq: 2, hash: 'e'.repeat(64) }),
    memberKeyFingerprint: async (pubkey: string) => memberKeyFingerprintMock(pubkey),
  }
})

const { PendingAccessNotice } = await import('../pending-access-notice')

afterEach(cleanup)

describe('PendingAccessNotice', () => {
  it("shows the verified sigchain's identity key fingerprint, not the server's account key", async () => {
    render(<PendingAccessNotice />)
    await act(async () => {})
    const fp = await screen.findByTestId('member-fingerprint')
    expect(fp.getAttribute('data-fingerprint')).toBe(VERIFIED_FINGERPRINT)
  })
})
