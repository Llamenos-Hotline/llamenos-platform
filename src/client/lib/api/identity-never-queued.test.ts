/**
 * No identity-class write is ever held in the offline queue (#4083).
 *
 * Identity setup posted its PUK envelope through the default request, so a
 * dropped connection queued it: setup stopped at a genesis-only chain, and the
 * queued envelope was replayed later, out of order with the retry that had by
 * then drawn a new seed. These tests drive the real `request()` with the
 * network down (navigator offline, every fetch a `TypeError`) — the state in
 * which any queueable write IS queued — and require each identity write to
 * fail as a `NetworkError` with the queue left empty, and the queue itself to
 * refuse an identity route whoever hands it one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as identityApi from './identity'
import { enrollRecoveryGroup, submitLivenessProof, contributeShare, cancelRecoverySession } from './recovery'
import { postGrants, postHeaderWork, postRewrap } from './group-keys'
import { answerCall, hangupCall, reportCallSpam } from './calls'
import { banAndHangup } from './bans'
import { updateConversation } from './conversations'
import { provisionSubAccount } from './hub-onboard'
import { clockIn, clockOut } from './shifts'
import { NetworkError, request, setActiveHub } from './client'
import { NEVER_QUEUED_IDENTITY_PATHS, NotQueueableError, isIdentityPath, isQueueablePath, offlineQueue } from '../offline-queue'
import * as keyManager from '../key-manager'

vi.mock('../platform', async importOriginal => ({
  ...(await importOriginal<typeof import('../platform')>()),
  createAuthToken: vi.fn(async () => JSON.stringify({ timestamp: Date.now(), token: 'mock-token' })),
  sealOfflineQueue: vi.fn(async (json: string) => `sealed:${json}`),
  openOfflineQueue: vi.fn(async (sealed: string) => sealed.slice('sealed:'.length)),
  lockCrypto: vi.fn(async () => {}),
}))

/** Run `call` to its end with fake timers, so its in-place retries do not wait in real time. */
async function settle(call: () => Promise<unknown>): Promise<unknown> {
  const outcome = call().then(() => 'resolved', (err: unknown) => err)
  await vi.runAllTimersAsync()
  return outcome
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
  Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })
  sessionStorage.clear()
  keyManager.markUnlocked('aa'.repeat(32))
  setActiveHub(null)
  await offlineQueue.clear()
})

afterEach(() => {
  Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  vi.unstubAllGlobals()
  vi.useRealTimers()
  keyManager.lock()
})

const envelope = { enc: 'ab'.repeat(32), ct: 'cd'.repeat(48) }
const link = {
  seqNo: 1, linkType: 'genesis', payload: {}, signature: 'ee'.repeat(64), prevHash: null, hash: 'ff'.repeat(32),
  signerDeviceId: 'device-1', signerPubkey: 'aa'.repeat(32), timestamp: new Date(0).toISOString(),
} as unknown as Parameters<typeof identityApi.appendSigchainLink>[1]

/** Every identity-class write the desktop sends, by the function that sends it. */
const IDENTITY_WRITES: Record<string, () => Promise<unknown>> = {
  appendSigchainLink: () => identityApi.appendSigchainLink('aa'.repeat(32), link),
  distributePukEnvelopes: () => identityApi.distributePukEnvelopes({ envelopes: [{ deviceId: 'device-1', generation: 1, envelope, dhPubkey: 'ab'.repeat(32) }] }),
  enrollRecoveryGroup: () => enrollRecoveryGroup({} as Parameters<typeof enrollRecoveryGroup>[0]),
  submitLivenessProof: () => submitLivenessProof({} as Parameters<typeof submitLivenessProof>[0]),
  contributeShare: () => contributeShare('session-1', 'share', 'signature'),
  cancelRecoverySession: () => cancelRecoverySession('session-1'),
  postGrants: () => postGrants('hub-1', {} as Parameters<typeof postGrants>[1]),
  postHeaderWork: () => postHeaderWork('hub-1', {} as Parameters<typeof postHeaderWork>[1]),
  postRewrap: () => postRewrap('hub-1', {} as Parameters<typeof postRewrap>[1]),
  registerDevice: () => request('/devices/register', { method: 'POST', body: '{}' }),
  revokeDevice: () => request('/devices/device-1/revoke', { method: 'POST', body: '{}' }),
  terminateSession: () => request('/sessions/session-1', { method: 'DELETE' }),
}

describe('an identity-class write is never queued offline (#4083)', () => {
  it('covers every write the identity API module exports', () => {
    const writes = Object.entries(identityApi)
      .filter(([, fn]) => typeof fn === 'function')
      .map(([name]) => name)
      .filter(name => !name.startsWith('get'))
    expect(writes.sort()).toEqual(['appendSigchainLink', 'distributePukEnvelopes'])
    for (const name of writes) expect(IDENTITY_WRITES).toHaveProperty(name)
  })

  for (const [name, send] of Object.entries(IDENTITY_WRITES)) {
    it(`${name} fails as a NetworkError with the network down, and leaves the queue empty`, async () => {
      const err = await settle(send)
      expect(err).toBeInstanceOf(NetworkError)
      expect(offlineQueue.pendingCount).toBe(0)
    })
  }

  it('retries the sigchain append and the PUK envelope in place before failing — each is idempotent against the server', async () => {
    await settle(IDENTITY_WRITES.distributePukEnvelopes)
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(4)
    vi.mocked(globalThis.fetch).mockClear()
    await settle(IDENTITY_WRITES.appendSigchainLink)
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(4)
  })

  it('still queues an ordinary write, so the network-down state above is one in which writes are queued', async () => {
    const err = await settle(() => request('/hubs/hub-1/notes', { method: 'POST', body: '{}' }))
    expect(err).toMatchObject({ name: 'OfflineQueuedError' })
    expect(offlineQueue.pendingCount).toBe(1)
  })
})

/**
 * A call action or a clock-in acts on the moment it is made (#4297), and an erasure or a device
 * wipe cannot be taken back (#4247): with the network down each one fails at once.
 */
describe('a real-time or irreversible write is never queued offline', () => {
  const WRITES: Record<string, () => Promise<unknown>> = {
    answerCall: () => answerCall('call-1', 'hub-1'),
    hangupCall: () => hangupCall('call-1', 'hub-1'),
    banAndHangup: () => banAndHangup('call-1', 'hub-1'),
    reportCallSpam: () => reportCallSpam('call-1', 'hub-1'),
    clockIn: () => clockIn(),
    clockOut: () => clockOut(),
    heartbeat: () => request('/hubs/hub-1/shifts/heartbeat', { method: 'POST' }),
    eraseUser: () => request('/hubs/hub-1/erasure/user-1', { method: 'POST', body: '{}' }),
    wipeDevice: () => request(`/hubs/hub-1/erasure/user-1/wipe-device/${'ab'.repeat(32)}`, { method: 'POST' }),
    deleteUser: () => request('/hubs/hub-1/users/user-1', { method: 'DELETE' }),
    saveRetention: () => request('/hubs/hub-1/retention', { method: 'PATCH', body: '{}' }),
    mergeRecords: () => request('/hubs/hub-1/records/merge', { method: 'POST', body: '{}' }),
    sendBlast: () => request('/hubs/hub-1/blasts/b1/send', { method: 'POST' }),
    createBlast: () => request('/hubs/hub-1/blasts', { method: 'POST', body: '{"scheduledAt":"2027-01-01T00:00:00Z"}' }),
    assignRecord: () => request('/hubs/hub-1/records/r1/assign', { method: 'POST', body: '{}' }),
    retryBlast: () => request('/hubs/hub-1/blasts/b1/retry-failed', { method: 'POST' }),
    notifyContacts: () => request('/hubs/hub-1/records/r1/notify-contacts', { method: 'POST', body: '{}' }),
    editRole: () => request('/hubs/hub-1/settings/roles/role-1', { method: 'PATCH', body: '{}' }),
    addTeamMembers: () => request('/hubs/hub-1/teams/t1/members', { method: 'POST', body: '{}' }),
    createInvite: () => request('/invites', { method: 'POST', body: '{}' }),
    reassignConversation: () => updateConversation('hub-1', 'conv-1', { assignedTo: 'ab'.repeat(32) }),
    provisionPhoneNumber: () => request('/hubs/hub-1/provider-setup/phone-numbers/provision', { method: 'POST', body: '{}' }),
    configureProvider: () => request('/provider-setup/configure', { method: 'POST', body: '{}' }),
    registerA2pBrand: () => request('/provider-setup/a2p/brand', { method: 'POST', body: '{}' }),
    registerSignal: () => request('/provider-setup/signal/register', { method: 'POST', body: '{}' }),
    provisionSubAccount: () => provisionSubAccount('hub-1', 'config-1'),
  }

  for (const [name, send] of Object.entries(WRITES)) {
    it(`${name} fails as a NetworkError with the network down, and leaves the queue empty`, async () => {
      setActiveHub('hub-1')
      expect(await settle(send)).toBeInstanceOf(NetworkError)
      expect(offlineQueue.pendingCount).toBe(0)
    })
  }

  it('leaves the writes beside them queueable', () => {
    for (const path of ['/hubs/h1/bans', '/hubs/h1/shifts', '/hubs/h1/shifts/availability', '/hubs/h1/records/r1',
      '/conversations/c1/messages', '/hubs/h1/conversations/c1/messages']) {
      expect(isQueueablePath(path), path).toBe(true)
    }
  })
})

describe('the offline queue refuses an identity route whoever enqueues it', () => {
  /** A concrete route for each pattern, bare, under `/api`, and (where it is hub-owned) under a hub scope. */
  const routes = NEVER_QUEUED_IDENTITY_PATHS.flatMap(pattern => {
    const route = `${pattern.replace(/\*/g, 'x')}/more`
    return [route, `/api${route}`, `/hubs/hub-1${route}`]
  })

  for (const route of routes) {
    it(`refuses ${route}`, async () => {
      await expect(offlineQueue.enqueue(route, 'POST', '{}')).rejects.toBeInstanceOf(NotQueueableError)
      expect(offlineQueue.pendingCount).toBe(0)
    })
  }

  it('matches whole segments: a route that only shares a prefix with an identity route is not one', () => {
    expect(isIdentityPath('/users/abc/sigchain')).toBe(true)
    expect(isIdentityPath('/api/users/abc/sigchain?x=1')).toBe(true)
    expect(isIdentityPath('/hubs/h1/keys/headers/rewrap')).toBe(true)
    expect(isIdentityPath('/puk/envelopes')).toBe(true)
    expect(isIdentityPath('/users/abc')).toBe(false)
    expect(isIdentityPath('/users')).toBe(false)
    expect(isIdentityPath('/devicesx')).toBe(false)
    expect(isIdentityPath('/hubs/h1/notes')).toBe(false)
    expect(isIdentityPath('/invites')).toBe(false)
    expect(isQueueablePath('/hubs/h1/notes')).toBe(true)
    expect(isQueueablePath('/hubs/h1/calls/c1/answer')).toBe(false)
  })

  it('holds back every key-material write #4083 named, and not its siblings', () => {
    for (const path of [
      '/hubs', '/api/hubs/h1/chain', '/hubs/h1/conversations/c1/thread-keys', '/hubs/h1/conversations/c1/claim',
      '/hubs/h1/reports/r1/assignee-envelopes', '/hubs/h1/files/f1/share', '/hubs/h1/mls/commit', '/account/lockdown/complete',
    ]) expect(isIdentityPath(path), path).toBe(true)
    for (const path of ['/hubs/h1/conversations/c1/messages', '/hubs/h1/reports/r1/messages', '/hubs/h1/reports', '/account']) {
      expect(isIdentityPath(path), path).toBe(false)
    }
  })
})
