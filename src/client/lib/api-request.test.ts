import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { AUTH_UNAVAILABLE_CODE, HUB_NOT_FOUND_CODE } from '@protocol/schemas/common'
import {
  request,
  ApiError,
  NetworkError,
  NoSessionError,
  OfflineQueuedError,
  isNetworkError,
  isHubNotFound,
  getAuthHeadersForReplay,
  setOnAuthExpired,
  setOnHubGone,
  setOnApiActivity,
  setActiveHub,
  bootstrapAdmin,
  retryAfterMs,
  MAX_RETRIES,
  MAX_RETRY_AFTER_MS,
} from './api'
import { updateRetentionPlatformFloor, updateRetentionSettings } from './api/governance'
import { addReportAssigneeEnvelopes } from './api/reports'
import * as keyManager from './key-manager'
import { offlineQueue, OfflineQueueStorageError } from './offline-queue'
import * as platform from './platform'

vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  createAuthToken: vi.fn(async () => JSON.stringify({ timestamp: Date.now(), token: 'mock-token' })),
  encryptDraft: vi.fn(async (text: string) => text),
  decryptDraft: vi.fn(async (text: string) => text),
  sealOfflineQueue: vi.fn(async (json: string) => `sealed:${json}`),
  openOfflineQueue: vi.fn(async (sealed: string) => sealed.slice('sealed:'.length)),
  lockCrypto: vi.fn(async () => {}),
  decryptWithPin: vi.fn(async () => null),
}))

describe('ApiError', () => {
  it('stores status and body', () => {
    const err = new ApiError(404, 'Not found')
    expect(err.status).toBe(404)
    expect(err.body).toBe('Not found')
    expect(err.message).toBe('API error 404: Not found')
    expect(err.name).toBe('ApiError')
  })
})

describe('isHubNotFound', () => {
  const gone = { error: 'Hub not found', code: HUB_NOT_FOUND_CODE }

  it('is the server saying the hub is not there', () => {
    expect(isHubNotFound(new ApiError(404, JSON.stringify(gone)))).toBe(true)
  })

  it('is decided by the code, not the prose: a reworded message still drops the hub', () => {
    expect(isHubNotFound(new ApiError(404, JSON.stringify({ ...gone, error: 'Ese centro ya no existe' })))).toBe(true)
  })

  it('is not decided by the prose: the English message without the code never drops a hub', () => {
    expect(isHubNotFound(new ApiError(404, JSON.stringify({ error: 'Hub not found' })))).toBe(false)
  })

  it('is not a 404 for something inside a hub that does exist', () => {
    expect(isHubNotFound(new ApiError(404, JSON.stringify({ error: 'No key envelope for this user' })))).toBe(false)
    expect(isHubNotFound(new ApiError(404, JSON.stringify({ error: 'Hub not found', code: 'SOMETHING_ELSE' })))).toBe(false)
  })

  it('is never an authorization answer, whatever code it carries', () => {
    expect(isHubNotFound(new ApiError(403, JSON.stringify(gone)))).toBe(false)
    expect(isHubNotFound(new ApiError(401, JSON.stringify(gone)))).toBe(false)
  })

  it('is not an unreadable body, or something that is not an API error', () => {
    expect(isHubNotFound(new ApiError(404, 'Hub not found'))).toBe(false)
    expect(isHubNotFound(new Error('Hub not found'))).toBe(false)
  })
})

describe('NetworkError', () => {
  it('stores message and optional cause', () => {
    const cause = new Error('underlying')
    const err = new NetworkError('network failed', cause)
    expect(err.message).toBe('network failed')
    expect(err.cause).toBe(cause)
    expect(err.name).toBe('NetworkError')
  })

  it('works without cause', () => {
    const err = new NetworkError('timeout')
    expect(err.cause).toBeUndefined()
  })
})

describe('isNetworkError', () => {
  it('returns true for NetworkError', () => {
    expect(isNetworkError(new NetworkError('fail'))).toBe(true)
  })

  it('returns false for regular Error', () => {
    expect(isNetworkError(new Error('fail'))).toBe(false)
  })

  it('returns false for ApiError', () => {
    expect(isNetworkError(new ApiError(500, 'fail'))).toBe(false)
  })

  it('returns false for non-errors', () => {
    expect(isNetworkError('string')).toBe(false)
    expect(isNetworkError(null)).toBe(false)
    expect(isNetworkError(42)).toBe(false)
  })
})

describe('OfflineQueuedError', () => {
  it('stores path and method', () => {
    const err = new OfflineQueuedError('/notes', 'POST')
    expect(err.path).toBe('/notes')
    expect(err.method).toBe('POST')
    expect(err.name).toBe('OfflineQueuedError')
  })
})

describe('bootstrapAdmin', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // Regression: Rust's createAuthToken generates a nonce internally and signs it
  // into the token; the server rebuilds the auth message with body.nonce. If the
  // client drops the nonce, verifyAuthToken can't reconstruct the signed message
  // and bootstrap auth fails. bootstrapAdmin MUST forward the nonce.
  it('forwards the nonce in the request body when provided', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true,"roles":["admin"]}', { status: 200 }))

    await bootstrapAdmin('pubkey-hex', 1234, 'token-sig', 'nonce-abc')

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body).toMatchObject({ pubkey: 'pubkey-hex', timestamp: 1234, token: 'token-sig', nonce: 'nonce-abc' })
  })

  it('omits the nonce key when not provided', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true,"roles":["admin"]}', { status: 200 }))

    await bootstrapAdmin('pubkey-hex', 1234, 'token-sig')

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body).not.toHaveProperty('nonce')
  })
})

describe('request retry logic', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn())
    sessionStorage.clear()
    keyManager.lock()
    setOnAuthExpired(null)
    setOnHubGone(null)
    setOnApiActivity(null)
    setActiveHub(null)
    await offlineQueue.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns parsed JSON on success', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"data":42}', { status: 200 }))

    const result = await request('/test')
    expect(result).toEqual({ data: 42 })
  })

  it('retries idempotent GET on 502', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = await request('/test')
    expect(result).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries idempotent GET on 503', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(new Response('Unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = await request('/test')
    expect(result).toEqual({ ok: true })
  })

  it('retries idempotent GET on 504', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(new Response('Timeout', { status: 504 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = await request('/test')
    expect(result).toEqual({ ok: true })
  })

  it('retries idempotent GET on 429', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(new Response('Too Many', { status: 429 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = await request('/test')
    expect(result).toEqual({ ok: true })
  })

  it('does not retry non-idempotent POST on 502', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('Bad Gateway', { status: 502 })))

    await expect(request('/test', { method: 'POST' })).rejects.toBeInstanceOf(ApiError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry non-idempotent POST on 503', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('Unavailable', { status: 503 })))

    await expect(request('/test', { method: 'POST' })).rejects.toBeInstanceOf(ApiError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry non-idempotent POST on 504', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('Timeout', { status: 504 })))

    await expect(request('/test', { method: 'POST' })).rejects.toBeInstanceOf(ApiError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry non-idempotent POST on 429', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('Too Many', { status: 429 })))

    await expect(request('/test', { method: 'POST' })).rejects.toBeInstanceOf(ApiError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries GET up to 3 times then throws', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('Bad Gateway', { status: 502 })))

    await expect(request('/test')).rejects.toBeInstanceOf(ApiError)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('throws ApiError with status and body on 4xx', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('Bad Request', { status: 400 }))

    await expect(request('/test')).rejects.toMatchObject({
      status: 400,
      body: 'Bad Request',
    })
  })

  it('throws ApiError with status and body on 5xx', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('Server Error', { status: 500 }))

    await expect(request('/test')).rejects.toMatchObject({
      status: 500,
      body: 'Server Error',
    })
  })

  it('calls onAuthExpired on 401 when unlocked', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(async () => new Response('Unauthorized', { status: 401 }))

    keyManager.markUnlocked('test-pubkey')
    const cb = vi.fn()
    setOnAuthExpired(cb)

    await expect(request('/test')).rejects.toBeInstanceOf(ApiError)
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('does not call onAuthExpired on 401 for auth paths', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(async () => new Response('Unauthorized', { status: 401 }))

    keyManager.markUnlocked('test-pubkey')
    const cb = vi.fn()
    setOnAuthExpired(cb)

    await expect(request('/auth/login')).rejects.toBeInstanceOf(ApiError)
    expect(cb).not.toHaveBeenCalled()
  })

  it('reports the hub as gone when a hub-scoped route answers with the HUB_NOT_FOUND code', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'Hub not found', code: HUB_NOT_FOUND_CODE }), { status: 404 }))

    keyManager.markUnlocked('test-pubkey')
    const cb = vi.fn()
    setOnHubGone(cb)

    await expect(request('/hubs/hub-a/incidents?open=true')).rejects.toBeInstanceOf(ApiError)
    expect(cb).toHaveBeenCalledExactlyOnceWith('hub-a')
  })

  it('does not report a hub as gone for a 404 whose prose says so but which carries no code', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'Hub not found' }), { status: 404 }))

    keyManager.markUnlocked('test-pubkey')
    const cb = vi.fn()
    setOnHubGone(cb)

    await expect(request('/hubs/hub-a/incidents?open=true')).rejects.toBeInstanceOf(ApiError)
    expect(cb).not.toHaveBeenCalled()
  })

  it('does not report a hub as gone for a 404 about something inside it', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'No key envelope for this user' }), { status: 404 }))

    keyManager.markUnlocked('test-pubkey')
    const cb = vi.fn()
    setOnHubGone(cb)

    await expect(request('/hubs/hub-a/key')).rejects.toBeInstanceOf(ApiError)
    expect(cb).not.toHaveBeenCalled()
  })

  it('calls onApiActivity on success', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))

    const cb = vi.fn()
    setOnApiActivity(cb)

    await request('/test')
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('does not call onApiActivity on failure', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('Error', { status: 500 }))

    const cb = vi.fn()
    setOnApiActivity(cb)

    await expect(request('/test')).rejects.toBeInstanceOf(ApiError)
    expect(cb).not.toHaveBeenCalled()
  })

  it('uses session token auth when available', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))

    sessionStorage.setItem('llamenos-session-token', 'session-123')

    await request('/test')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Authorization': 'Session session-123',
        }),
      })
    )
  })

  it('uses Bearer auth when keyManager is unlocked and no session', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))

    keyManager.markUnlocked('test-pubkey')

    await request('/test')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Authorization': expect.stringMatching(/^Bearer /),
        }),
      })
    )
  })

  it('has no auth header when locked and no session', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))

    await request('/test')
    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>
    expect(headers['Authorization']).toBeUndefined()
  })

  describe('a hub-scoped request with no session (#2851)', () => {
    it('is never sent: the server can only answer 401, and the answer is a console error', async () => {
      const fetchMock = vi.mocked(globalThis.fetch)

      await expect(request('/hubs/hub-1/key/rotation')).rejects.toBeInstanceOf(NoSessionError)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('is not retried and not queued for offline replay', async () => {
      const fetchMock = vi.mocked(globalThis.fetch)

      await expect(request('/hubs/hub-1/incidents', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(NoSessionError)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(offlineQueue.pendingCount).toBe(0)
    })

    it('does not depend on which hub is active — a hub the user is a member of is asked whatever the UI shows', async () => {
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response('{"calls":[]}', { status: 200 }))
      keyManager.markUnlocked('test-pubkey')
      setActiveHub('some-other-hub')

      await request('/hubs/hub-1/calls/active')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('is sent on a session token alone, with the key locked', async () => {
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))
      sessionStorage.setItem('llamenos-session-token', 'session-123')

      await request('/hubs/hub-1/key')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('is not sent from the first-run screen, even while a token the old server issued is still stored', async () => {
      const fetchMock = vi.mocked(globalThis.fetch)
      sessionStorage.setItem('llamenos-session-token', 'issued-by-the-old-server')
      vi.stubEnv('PLAYWRIGHT_TEST', 'true')
      ;(window as unknown as Record<string, unknown>).__TEST_SIMULATE_PACKAGED_TAURI__ = true

      try {
        await expect(request('/hubs/hub-1/key')).rejects.toBeInstanceOf(NoSessionError)
        expect(fetchMock).not.toHaveBeenCalled()
      } finally {
        delete (window as unknown as Record<string, unknown>).__TEST_SIMULATE_PACKAGED_TAURI__
        vi.unstubAllEnvs()
      }
    })

    it('leaves routes that are public to a signed-out client alone', async () => {
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockImplementation(async () => new Response('{"ok":true}', { status: 200 }))

      await request('/auth/login')
      await request('/config')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  it('strips query params from auth path', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))

    keyManager.markUnlocked('test-pubkey')

    await request('/test?foo=bar')
    expect(fetchMock).toHaveBeenCalledWith('/api/test?foo=bar', expect.any(Object))
  })

  it('queues offline on network error for write operations', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    keyManager.markUnlocked('test-pubkey')

    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })

    await expect(request('/notes', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(OfflineQueuedError)
    expect(offlineQueue.pendingCount).toBe(1)

    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  })

  it('does not queue a write for an identity that unlocked after it was sent (#4296)', async () => {
    keyManager.markUnlocked('author-pubkey')
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      keyManager.markUnlocked('next-pubkey')
      throw new TypeError('Failed to fetch')
    })

    await expect(request('/notes', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(OfflineQueueStorageError)
    expect(offlineQueue.getQueue()).toEqual([])
  })

  it('reports the write as failed, not queued, when the queue cannot be sealed', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    keyManager.markUnlocked('test-pubkey')
    vi.mocked(platform.sealOfflineQueue).mockRejectedValueOnce(new Error('Device key is locked. Enter PIN to unlock.'))

    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })

    await expect(request('/notes', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(OfflineQueueStorageError)
    expect(offlineQueue.pendingCount).toBe(0)

    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  })

  it('does not queue offline for read operations', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })

    await expect(request('/notes')).rejects.toBeInstanceOf(NetworkError)
    expect(offlineQueue.pendingCount).toBe(0)

    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  })

  it('does not queue offline for non-queueable paths', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })

    await expect(request('/auth/login', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(NetworkError)
    expect(offlineQueue.pendingCount).toBe(0)

    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  })

  it('does not queue a write that opted out of offline replay', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })

    await expect(request('/notes', { method: 'POST', body: '{}', queueOffline: false })).rejects.toBeInstanceOf(NetworkError)
    expect(offlineQueue.pendingCount).toBe(0)

    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  })

  it('does not queue a retention write: replayed later it would undo the windows saved since (#3507)', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    keyManager.markUnlocked('test-pubkey')
    setActiveHub('hub-1')

    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })

    await expect(updateRetentionSettings({ settings: [{ category: 'notes', retentionDays: 30 }] }))
      .rejects.toBeInstanceOf(NetworkError)
    await expect(updateRetentionPlatformFloor({ floors: [{ category: 'notes', minRetentionDays: 30 }] }))
      .rejects.toBeInstanceOf(NetworkError)
    expect(offlineQueue.pendingCount).toBe(0)

    // An ordinary write is still queued, so the state above is one in which writes queue.
    await expect(request('/hubs/hub-1/notes', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(OfflineQueuedError)
    expect(offlineQueue.pendingCount).toBe(1)
    await offlineQueue.clear()

    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  })

  it('does not queue the assignee re-wrap, which the next reconnect sweep derives afresh', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    keyManager.markUnlocked('test-pubkey')

    Object.defineProperty(navigator, 'onLine', { value: false, writable: true, configurable: true })

    // A re-wrap is key material: the queue itself refuses it, whoever asks and
    // whatever they ask for (#4083) — not only the caller that opts out.
    await expect(request('/hubs/hub-1/reports/report-1/assignee-envelopes', { method: 'POST', body: '{}' }))
      .rejects.toBeInstanceOf(NetworkError)
    expect(offlineQueue.pendingCount).toBe(0)

    await expect(addReportAssigneeEnvelopes('hub-1', 'report-1', { envelopes: [] })).rejects.toBeInstanceOf(NetworkError)
    expect(offlineQueue.pendingCount).toBe(0)

    // An ordinary write beside it is still queued, so the state above is one in which writes queue.
    await expect(request('/hubs/hub-1/reports/report-1/messages', { method: 'POST', body: '{}' }))
      .rejects.toBeInstanceOf(OfflineQueuedError)
    expect(offlineQueue.pendingCount).toBe(1)
    await offlineQueue.clear()

    Object.defineProperty(navigator, 'onLine', { value: true, writable: true, configurable: true })
  })

  it('retries idempotent GET on network error', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = await request('/test')
    expect(result).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('throws NetworkError after max retries on network error', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    await expect(request('/test')).rejects.toBeInstanceOf(NetworkError)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('throws ApiError on 426 without retry', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('Upgrade Required', { status: 426 }))

    await expect(request('/test')).rejects.toMatchObject({ status: 426 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('merges custom headers', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))

    await request('/test', { headers: { 'X-Custom': 'value' } })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Custom': 'value',
          'Content-Type': 'application/json',
        }),
      })
    )
  })

  it('includes X-API-Version header', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))

    await request('/test')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-API-Version': expect.any(String),
        }),
      })
    )
  })

  it('uses AbortController signal in fetch', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', { status: 200 }))

    await request('/test')
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('checks version headers on success', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('{"ok":true}', {
      status: 200,
      headers: { 'X-Min-Version': '9999', 'X-Current-Version': '9999' },
    }))

    await request('/test')
  })

  it('checks version headers on error', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValue(new Response('Error', {
      status: 500,
      headers: { 'X-Min-Version': '9999' },
    }))

    await expect(request('/test')).rejects.toBeInstanceOf(ApiError)
  })

  it('respects custom retries option', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('Bad Gateway', { status: 502 })))

    await expect(request('/test', { retries: 1 })).rejects.toBeInstanceOf(ApiError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not retry when retries option is 0', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('Bad Gateway', { status: 502 })))

    await expect(request('/test', { retries: 0 })).rejects.toBeInstanceOf(ApiError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('retryAfterMs', () => {
  const withHeader = (value?: string) => new Response('', { status: 503, headers: value === undefined ? {} : { 'Retry-After': value } })

  it('reads delta-seconds as milliseconds', () => {
    expect(retryAfterMs(withHeader('5'))).toBe(5_000)
  })

  it('reads an HTTP-date as the wait until then', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') })
    try {
      expect(retryAfterMs(withHeader('Thu, 01 Jan 2026 00:00:03 GMT'))).toBe(3_000)
      expect(retryAfterMs(withHeader('Wed, 31 Dec 2025 23:00:00 GMT'))).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps what a server may ask for', () => {
    expect(retryAfterMs(withHeader('3600'))).toBe(MAX_RETRY_AFTER_MS)
  })

  it('is undefined when absent or unusable, so the caller backs off on its own', () => {
    expect(retryAfterMs(withHeader())).toBeUndefined()
    expect(retryAfterMs(withHeader('soon'))).toBeUndefined()
    expect(retryAfterMs(withHeader('-5'))).toBeUndefined()
  })
})

// #2173 — a database outage is answered 503 + Retry-After with AUTH_UNAVAILABLE_CODE, and
// is never a session expiry: only a genuine 401 ends a session.
describe('request during an auth-backend outage (#2173)', () => {
  const unavailable = (retryAfter?: string) =>
    new Response(JSON.stringify({ error: 'Service temporarily unavailable', code: AUTH_UNAVAILABLE_CODE }), {
      status: 503,
      headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
    })
  let onExpired: Mock<() => void>

  beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn())
    // The jitter is the only randomness in the wait; pin it so the wait is exactly what the server asked.
    vi.spyOn(Math, 'random').mockReturnValue(0)
    sessionStorage.clear()
    sessionStorage.setItem('llamenos-session-token', 'live-session')
    keyManager.lock()
    onExpired = vi.fn()
    setOnAuthExpired(onExpired)
    setOnHubGone(null)
    setOnApiActivity(null)
    setActiveHub(null)
    await offlineQueue.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    setOnAuthExpired(null)
  })

  it('rides out the outage on a GET without ending the session', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(unavailable('1'))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = request('/test')
    await vi.runAllTimersAsync()

    await expect(result).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(onExpired).not.toHaveBeenCalled()
  })

  it('rides out the outage on a write too: the server refused it before running it', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(unavailable('1'))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = request('/calls/call-1/answer', { method: 'POST' })
    await vi.runAllTimersAsync()

    await expect(result).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(onExpired).not.toHaveBeenCalled()
  })

  it('does not repeat a write on a plain 503, which a handler can return part-way through', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('{"error":"Service temporarily unavailable"}', { status: 503 })))

    const result = request('/calls/call-1/answer', { method: 'POST' })
    const settled = expect(result).rejects.toMatchObject({ status: 503 })
    await vi.runAllTimersAsync()

    await settled
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onExpired).not.toHaveBeenCalled()
  })

  it('waits the Retry-After the server asked for, not its own backoff', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(unavailable('5'))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = request('/test')
    await vi.advanceTimersByTimeAsync(4_999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)

    await expect(result).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('never waits longer than the cap, whatever the server asks for', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(unavailable('86400'))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))

    const result = request('/test')
    await vi.advanceTimersByTimeAsync(MAX_RETRY_AFTER_MS)

    await expect(result).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('is bounded: an outage that outlasts the retries surfaces the 503, and still does not end the session', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(unavailable('1')))

    const result = request('/calls/call-1/answer', { method: 'POST' })
    const settled = expect(result).rejects.toMatchObject({ name: 'ApiError', status: 503 })
    await vi.runAllTimersAsync()

    await settled
    expect(fetchMock).toHaveBeenCalledTimes(MAX_RETRIES + 1)
    expect(onExpired).not.toHaveBeenCalled()
  })

  it('honours an explicit retries: 0 even for an auth-backend outage', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(unavailable('1')))

    await expect(request('/test', { method: 'POST', retries: 0 })).rejects.toMatchObject({ status: 503 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onExpired).not.toHaveBeenCalled()
  })

  it('never reads any 5xx as the session ending', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    for (const status of [500, 502, 503, 504]) {
      fetchMock.mockReset()
      fetchMock.mockImplementation(() => Promise.resolve(new Response('down', { status })))
      const result = request('/test')
      const settled = expect(result).rejects.toMatchObject({ status })
      await vi.runAllTimersAsync()
      await settled
    }
    expect(onExpired).not.toHaveBeenCalled()
  })

  // The guarantee #2173 exists for, as one contrast: the same authenticated request, the same
  // session, and only the status differs. A database outage (503) must never look like the
  // session ending; a genuine 401 must still end it.
  describe('which answers end the session', () => {
    const answers: ReadonlyArray<{ name: string; respond: () => Response; endsSession: boolean }> = [
      { name: '503 auth-backend outage with Retry-After', respond: () => unavailable('1'), endsSession: false },
      { name: 'plain 503', respond: () => new Response('down', { status: 503 }), endsSession: false },
      { name: '401 rejected credentials', respond: () => new Response('{"error":"Authentication failed"}', { status: 401 }), endsSession: true },
    ]

    it.each(answers)('$name → session ends: $endsSession', async ({ respond, endsSession }) => {
      const fetchMock = vi.mocked(globalThis.fetch)
      fetchMock.mockImplementation(() => Promise.resolve(respond()))

      const result = request('/calls/call-1/answer', { method: 'POST' })
      const settled = expect(result).rejects.toBeInstanceOf(ApiError)
      await vi.runAllTimersAsync()
      await settled

      expect(onExpired).toHaveBeenCalledTimes(endsSession ? 1 : 0)
    })
  })

  it('still ends the session on a genuine 401 that follows the outage', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock
      .mockResolvedValueOnce(unavailable('1'))
      .mockImplementation(() => Promise.resolve(new Response('{"error":"Authentication failed"}', { status: 401 })))

    const result = request('/calls/call-1/answer', { method: 'POST' })
    const settled = expect(result).rejects.toMatchObject({ status: 401 })
    await vi.runAllTimersAsync()

    await settled
    expect(onExpired).toHaveBeenCalledTimes(1)
  })

  it('does not retry a 401 for the outage wait: it is not a "could not check"', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockImplementation(() => Promise.resolve(new Response('{"error":"Authentication failed"}', { status: 401, headers: { 'Retry-After': '5' } })))

    const result = request('/calls/call-1/answer', { method: 'POST' })
    const settled = expect(result).rejects.toMatchObject({ status: 401 })
    await vi.runAllTimersAsync()

    await settled
    expect(onExpired).toHaveBeenCalledTimes(1)
  })
})

describe('getAuthHeadersForReplay', () => {
  beforeEach(() => {
    sessionStorage.clear()
    keyManager.lock()
  })

  const signedBy = (pubkey: string) =>
    vi.mocked(platform.createAuthToken).mockResolvedValueOnce(JSON.stringify({ pubkey, timestamp: 1, token: 'sig' }))

  it('signs with the author\'s device key, never with a session, which does not say whose it is', async () => {
    sessionStorage.setItem('llamenos-session-token', 'replay-token')
    keyManager.markUnlocked('author-pubkey')
    signedBy('author-pubkey')
    const headers = await getAuthHeadersForReplay('POST', '/notes', 'author-pubkey')
    expect(headers['Authorization']).toMatch(/^Bearer .*"author-pubkey"/)
  })

  it('throws when the key that signed is another identity\'s', async () => {
    keyManager.markUnlocked('author-pubkey')
    signedBy('next-pubkey')
    await expect(getAuthHeadersForReplay('POST', '/notes', 'author-pubkey')).rejects.toThrow(/no longer belongs to the author/)
  })

  it('throws when locked, session or not', async () => {
    sessionStorage.setItem('llamenos-session-token', 'replay-token')
    await expect(getAuthHeadersForReplay('POST', '/notes', 'author-pubkey')).rejects.toBeInstanceOf(NoSessionError)
  })
})
