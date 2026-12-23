/**
 * The pending-members review list (#3142, #3247): every pending member appears,
 * because no device signs one in on its own; "approve" signs the grants (through
 * `approvePendingMember`), "reject" turns the member away; a member with no
 * valid inviter signature can only be rejected. The deciding logic is
 * lib/admin-jobs.test.ts's — what is under test here is what each row offers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PendingReview } from '@/lib/admin-jobs'

const HUB = 'hub-review'
const ME = 'a'.repeat(64)

const mocks = vi.hoisted(() => ({
  reviews: [] as unknown[],
  approve: vi.fn(async () => {}),
  /** While set, every fingerprint derivation waits on it: the "still loading" state. */
  hold: null as Promise<void> | null,
  reject: vi.fn(async () => ({ ok: true })),
  toast: vi.fn(),
  onApproved: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isKeyUnlocked: true, publicKey: ME }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: mocks.toast }) }))
vi.mock('@/lib/api', () => ({ getActiveHub: () => HUB, rejectPendingMember: mocks.reject }))
vi.mock('@/lib/hub-chain', () => ({
  loadHubChain: vi.fn(async () => ({ kind: 'verified', verified: { state: {} } })),
  managesRoles: vi.fn(() => true),
}))
vi.mock('@/lib/admin-jobs', () => ({
  reviewPendingMembers: vi.fn(async () => mocks.reviews),
  approvePendingMember: mocks.approve,
}))
// The IPC command the packaged app calls, stood in for by the mock that
// lib/member-fingerprint.test.ts pins to the crate's vector (#3971).
vi.mock('@/lib/platform', async importOriginal => {
  const { memberKeyFingerprintMock } = await import('../../../../tests/mocks/member-fingerprint-mock')
  return {
    ...(await importOriginal<typeof import('@/lib/platform')>()),
    memberKeyFingerprint: async (pubkey: string) => {
      if (mocks.hold) await mocks.hold
      return memberKeyFingerprintMock(pubkey)
    },
  }
})
vi.mock('@/lib/role-vocabulary', () => ({
  loadReadableRoles: vi.fn(async () => [{ id: 'role-hub-admin', displayName: 'Hub admin' }]),
}))

const { PendingMembersReview } = await import('../pending-members-review')

const member = (pubkey: string) => ({ pubkey, bundles: [], invitedBy: null, createdAt: '', invites: [] })
const review = (pubkey: string, decision: PendingReview['decision']): PendingReview => ({ member: member(pubkey), decision, inviters: decision.kind === 'unverified' ? [] : ['c'.repeat(64)] })

beforeEach(() => {
  mocks.approve.mockClear()
  mocks.hold = null
  mocks.reject.mockClear()
  mocks.toast.mockClear()
  mocks.onApproved.mockClear()
})
afterEach(cleanup)

async function show(reviews: PendingReview[]) {
  mocks.reviews = reviews
  render(<PendingMembersReview onApproved={mocks.onApproved} />)
  await act(async () => {})
}

// `packages/crypto/tests/fixtures/member-fingerprint.json`'s "alice": a real key, so its
// fingerprint derives and Approve is offered.
const ALICE = '69c145f315d29c172a18a318f530b389c0ce45eecd95eaa02ad69ca263e26df4'
const ALICE_FINGERPRINT = '52845 21697 42724 04151 80552 18124'
// The fixture's "not-on-curve" negative: 32 bytes, no Ed25519 point.
const NOT_A_KEY = '02' + '0'.repeat(62)

async function approveButton() {
  const button = screen.getByTestId('pending-member-approve') as HTMLButtonElement
  await waitFor(() => expect(button.disabled).toBe(false))
  return button
}

describe('PendingMembersReview', () => {
  it('shows the key fingerprint to compare before approving (#3971)', async () => {
    await show([review(ALICE, { kind: 'approval', bundles: ['role-hub-admin'] })])
    const fp = await screen.findByTestId('member-fingerprint')
    expect(fp.getAttribute('data-fingerprint')).toBe(ALICE_FINGERPRINT)
    expect(fp.textContent).toContain(ALICE_FINGERPRINT)
  })

  it('says a listed key is not a device key rather than showing no number (#3971)', async () => {
    await show([review(NOT_A_KEY, { kind: 'approval', bundles: ['role-hub-admin'] })])
    expect(await screen.findByTestId('member-fingerprint-invalid')).toBeTruthy()
    expect(screen.queryByTestId('member-fingerprint')).toBeNull()
  })

  it('never offers Approve for a key the crate refuses (#3971)', async () => {
    await show([review(NOT_A_KEY, { kind: 'approval', bundles: ['role-hub-admin'] })])
    await screen.findByTestId('member-fingerprint-invalid')
    const button = screen.getByTestId('pending-member-approve') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(mocks.approve).not.toHaveBeenCalled()
  })

  it('holds Approve until the fingerprint is on screen (#3971)', async () => {
    let release!: () => void
    mocks.hold = new Promise<void>(resolve => { release = resolve })
    await show([review(ALICE, { kind: 'approval', bundles: ['role-hub-admin'] })])
    const button = screen.getByTestId('pending-member-approve') as HTMLButtonElement
    expect(screen.queryByTestId('member-fingerprint')).toBeNull()
    expect(button.disabled).toBe(true)
    await act(async () => { release() })
    await screen.findByTestId('member-fingerprint')
    expect((await approveButton()).disabled).toBe(false)
  })

  it('shows nothing when no member waits for a decision', async () => {
    await show([])
    expect(screen.queryByTestId('pending-members-review')).toBeNull()
  })

  it('offers approve and reject for a verified member, naming the roles', async () => {
    await show([review(ALICE, { kind: 'approval', bundles: ['role-hub-admin'] })])
    const row = screen.getByTestId('pending-member-row')
    expect(row.getAttribute('data-decision')).toBe('approval')
    expect(row.textContent).toContain('Hub admin')
    expect(await approveButton()).toBeTruthy()
    expect(screen.getByTestId('pending-member-reject')).toBeTruthy()
  })

  it('approving signs the grants through the admin job and refreshes the list', async () => {
    await show([review(ALICE, { kind: 'approval', bundles: ['role-hub-admin'] })])
    mocks.reviews = []
    fireEvent.click(await approveButton())
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledWith(HUB, ME, ALICE, ['role-hub-admin']))
    await waitFor(() => expect(screen.queryByTestId('pending-members-review')).toBeNull())
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/./), 'success')
    // The page lists members too, and this one is a member now.
    expect(mocks.onApproved).toHaveBeenCalledTimes(1)
  })

  it('a member with no valid inviter signature can only be rejected', async () => {
    await show([review('d'.repeat(64), { kind: 'unverified' })])
    expect(screen.queryByTestId('pending-member-approve')).toBeNull()
    fireEvent.click(screen.getByTestId('pending-member-reject'))
    await waitFor(() => expect(mocks.reject).toHaveBeenCalledWith(HUB, 'd'.repeat(64)))
    expect(mocks.approve).not.toHaveBeenCalled()
  })

  it('says so when an approval fails, and keeps the row', async () => {
    mocks.approve.mockRejectedValueOnce(new Error('chain moved'))
    await show([review(ALICE, { kind: 'approval', bundles: ['role-hub-admin'] })])
    fireEvent.click(await approveButton())
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.stringMatching(/./), 'error'))
    expect(screen.getByTestId('pending-member-row')).toBeTruthy()
    expect(mocks.onApproved).not.toHaveBeenCalled()
  })
})
