/**
 * No blast write is held in the offline queue (#4327): the admin was told it
 * failed, and a copy replayed later would message everyone it reaches, perhaps a
 * second time. Drives the real `request()` with the network down, the state in
 * which an ordinary write IS queued.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelBlast, createBlast, retryAllFailedDeliveries, scheduleBlast, sendBlast } from './blasts'
import { ApiError, NetworkError, OfflineQueuedError, isOutcomeUnknown, request, setActiveHub } from './client'
import { offlineQueue } from '../offline-queue'
import * as keyManager from '../key-manager'

vi.mock('../platform', async importOriginal => ({
  ...(await importOriginal<typeof import('../platform')>()),
  createAuthToken: vi.fn(async () => JSON.stringify({ timestamp: Date.now(), token: 'mock-token' })),
  sealOfflineQueue: vi.fn(async (json: string) => `sealed:${json}`),
  openOfflineQueue: vi.fn(async (sealed: string) => sealed.slice('sealed:'.length)),
  lockCrypto: vi.fn(async () => {}),
}))

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
  Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })
  sessionStorage.clear()
  keyManager.markUnlocked('aa'.repeat(32))
  setActiveHub('hub-1')
  await offlineQueue.clear()
})

afterEach(() => {
  Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  vi.unstubAllGlobals()
  setActiveHub(null)
  keyManager.lock()
})

const body = { name: 'Update', content: { body: 'Hello' }, defaultLanguage: 'en', channels: ['sms' as const] }

const BLAST_WRITES: Record<string, () => Promise<unknown>> = {
  'a draft': () => createBlast(body),
  'a scheduled create': () => createBlast({ ...body, scheduledAt: '2031-03-04T15:00:00.000Z' }),
  'a send': () => sendBlast('blast-1'),
  'a schedule': () => scheduleBlast('blast-1', '2031-03-04T15:00:00.000Z'),
  'a cancel': () => cancelBlast('blast-1'),
  'a delivery retry': () => retryAllFailedDeliveries('blast-1'),
}

describe('a blast write is never queued offline (#4327)', () => {
  for (const [name, send] of Object.entries(BLAST_WRITES)) {
    it(`${name} is tried once, fails as a NetworkError and leaves the queue empty`, async () => {
      await expect(send()).rejects.toBeInstanceOf(NetworkError)
      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1)
      expect(offlineQueue.pendingCount).toBe(0)
    })
  }

  it('says the outcome is unknown when the answer is lost or is the server failing, not when it is a refusal', () => {
    expect(isOutcomeUnknown(new NetworkError('dropped'))).toBe(true)
    for (const status of [408, 500, 502, 504]) expect(isOutcomeUnknown(new ApiError(status, '')), `${status}`).toBe(true)
    for (const status of [400, 403, 429]) expect(isOutcomeUnknown(new ApiError(status, '')), `${status}`).toBe(false)
  })

  it('still queues an ordinary write in the same state', async () => {
    await expect(request('/hubs/hub-1/notes', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(OfflineQueuedError)
    expect(offlineQueue.pendingCount).toBe(1)
  })
})
