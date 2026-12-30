import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The offline write queue survives an app restart — with NO hub key loaded.
 *
 * No desktop client generates or loads a hub key (#1042), so a queue sealed
 * under the hub key could never be persisted: every queued note, message and
 * report vanished when the app restarted while offline. The queue is per-device
 * data and is sealed under a device-local key instead.
 *
 * This drives the real path — the `offlineQueue` singleton, platform.ts and the
 * Tauri IPC mock (tests/mocks/tauri-core.ts, the JS mirror of
 * apps/desktop/src/crypto.rs) — and simulates the restart by resetting the
 * module registry: the mock's CryptoState and every module's in-memory state
 * are gone, only localStorage remains, as after a real relaunch.
 */

import { MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY } from '../../../tests/mocks/vault-storage'
import { offlineQueueStorageKey } from './offline-queue'

type Invoke = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>

const PIN = '12345678'

/** Fresh modules: a cold start of the webview and of the Rust CryptoState. */
async function coldStart() {
  vi.resetModules()
  // Re-registered per start so the factory imports a FRESH mock module — its
  // CryptoState starts empty, exactly like a relaunched Rust process.
  vi.doMock('@tauri-apps/api/core', async () => await import('../../../tests/mocks/tauri-core'))
  const { invoke } = (await import('@tauri-apps/api/core')) as unknown as { invoke: Invoke }
  const keyManager = await import('./key-manager')
  const { offlineQueue } = await import('./offline-queue')
  return { invoke, keyManager, offlineQueue }
}

/** The device key blob on the mock's disk, saved to come back to later. */
const savedDeviceKey = (): unknown => JSON.parse(localStorage.getItem(MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY)!)

/**
 * Unlock the way the app does: Rust reads the encrypted key from the vault, so
 * only the PIN is sent. `blob` puts an earlier identity's device back first.
 */
async function unlockStored(client: { invoke: Invoke }, blob?: unknown) {
  if (blob !== undefined) await client.invoke('install_mock_device_keys', { blob })
  return client.invoke<{ signingPubkeyHex: string }>('unlock_with_pin', { pin: PIN })
}

describe('offline queue across a restart, with no hub key', () => {
  beforeEach(() => {
    vi.stubEnv('PLAYWRIGHT_TEST', 'true')
    localStorage.clear()
  })

  afterEach(() => {
    vi.doUnmock('@tauri-apps/api/core')
    vi.unstubAllEnvs()
  })

  it('reads every queued operation back after the app restarts', { timeout: 120_000 }, async () => {
    // ── First run: device unlocked, offline, three writes queued ──
    const first = await coldStart()
    const device = await first.invoke<{ signingPubkeyHex: string }>(
      'device_generate_and_load', { pin: PIN, deviceId: 'offline-queue-restart' },
    )
    first.keyManager.markUnlocked(device.signingPubkeyHex)

    // There is no hub key at all any more (#2961): the device-local seal below
    // cannot be leaning on one.
    await expect(
      first.invoke('encrypt_hub_field', { hubId: 'hub-1', plaintext: 'x', label: 'llamenos:drafts' }),
    ).rejects.toThrow('Unknown Tauri command: encrypt_hub_field')

    const ids = [
      await first.offlineQueue.enqueue('/notes', 'POST', '{"encryptedContent":"note-body"}'),
      await first.offlineQueue.enqueue('/conversations/c1/messages', 'POST', '{"ciphertext":"msg-body"}'),
      await first.offlineQueue.enqueue('/reports', 'POST', '{"encryptedContent":"report-body"}'),
    ]

    const stored = localStorage.getItem(offlineQueueStorageKey(device.signingPubkeyHex))
    expect(stored, 'the queue must be persisted, not held in memory only').not.toBeNull()
    for (const body of ['note-body', 'msg-body', 'report-body']) {
      expect(stored).not.toContain(body)
    }
    first.offlineQueue.destroy()

    // ── Restart: CryptoState and all webview memory are gone ──
    const second = await coldStart()
    expect(await second.invoke<boolean>('is_crypto_unlocked')).toBe(false)
    expect(second.offlineQueue.pendingCount).toBe(0)

    // Unlock with the PIN; the singleton opens the persisted queue on unlock.
    const state = await unlockStored(second)
    second.keyManager.markUnlocked(state.signingPubkeyHex)

    await vi.waitFor(() => expect(second.offlineQueue.hydrated).toBe(true))
    const restored = second.offlineQueue.getQueue()
    expect(restored.map(op => op.id)).toEqual(ids)
    expect(restored.map(op => op.type)).toEqual(['note:create', 'message:send', 'report:create'])
    expect(restored[0].body).toBe('{"encryptedContent":"note-body"}')
    second.offlineQueue.destroy()
  })

  it('refuses to queue a write it cannot seal, instead of keeping it in memory', { timeout: 60_000 }, async () => {
    const { offlineQueue } = await coldStart()
    // Device key locked: nothing can seal the queue.
    await expect(offlineQueue.enqueue('/notes', 'POST', '{}')).rejects.toThrow(/seal the offline queue/)
    expect(offlineQueue.pendingCount).toBe(0)
    expect(localStorage.length).toBe(0)
    offlineQueue.destroy()
  })
})

describe('offline queue across a change of device identity (#2948)', () => {
  beforeEach(() => {
    vi.stubEnv('PLAYWRIGHT_TEST', 'true')
    localStorage.clear()
  })

  afterEach(() => {
    vi.doUnmock('@tauri-apps/api/core')
    vi.unstubAllEnvs()
  })

  it('does not try to open one identity\'s queue under another identity\'s key', { timeout: 120_000 }, async () => {
    // ── Identity A queues a write while offline, then the device is re-keyed ──
    const first = await coldStart()
    const a = await first.invoke<{ signingPubkeyHex: string }>(
      'device_generate_and_load', { pin: PIN, deviceId: 'identity-a' },
    )
    first.keyManager.markUnlocked(a.signingPubkeyHex)
    const aDevice = savedDeviceKey()
    const aId = await first.offlineQueue.enqueue('/notes', 'POST', '{"encryptedContent":"a-note"}')
    first.offlineQueue.destroy()

    // ── Restart; a DIFFERENT identity unlocks on the same webview storage ──
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const second = await coldStart()
    const b = await second.invoke<{ signingPubkeyHex: string }>(
      'device_generate_and_load', { pin: PIN, deviceId: 'identity-b' },
    )
    expect(b.signingPubkeyHex).not.toBe(a.signingPubkeyHex)
    second.keyManager.markUnlocked(b.signingPubkeyHex)

    // B's queue opens (empty), with nothing reported — A's blob is not B's to open.
    await vi.waitFor(() => expect(second.offlineQueue.hydrated).toBe(true))
    expect(second.offlineQueue.getQueue()).toEqual([])
    expect(second.offlineQueue.unreadable).toBeNull()
    expect(errors).not.toHaveBeenCalled()

    // B's own writes persist without touching A's.
    const bId = await second.offlineQueue.enqueue('/notes', 'POST', '{"encryptedContent":"b-note"}')
    second.offlineQueue.destroy()

    // ── A returns (same device key): A's write is still there, B's is not ──
    const third = await coldStart()
    const restoredA = await unlockStored(third, aDevice)
    third.keyManager.markUnlocked(restoredA.signingPubkeyHex)
    await vi.waitFor(() => expect(third.offlineQueue.hydrated).toBe(true))
    expect(third.offlineQueue.getQueue().map(op => op.id)).toEqual([aId])
    expect(third.offlineQueue.getQueue().map(op => op.id)).not.toContain(bId)
    third.offlineQueue.destroy()
    errors.mockRestore()
  })

  it('drops the previous identity\'s in-memory queue when another identity unlocks without a restart', { timeout: 120_000 }, async () => {
    const run = await coldStart()
    const a = await run.invoke<{ signingPubkeyHex: string }>(
      'device_generate_and_load', { pin: PIN, deviceId: 'identity-a' },
    )
    run.keyManager.markUnlocked(a.signingPubkeyHex)
    await run.offlineQueue.enqueue('/notes', 'POST', '{"encryptedContent":"a-note"}')
    expect(run.offlineQueue.pendingCount).toBe(1)

    const b = await run.invoke<{ signingPubkeyHex: string }>(
      'device_generate_and_load', { pin: PIN, deviceId: 'identity-b' },
    )
    run.keyManager.markUnlocked(b.signingPubkeyHex)
    await vi.waitFor(() => expect(run.offlineQueue.pendingCount).toBe(0))
    run.offlineQueue.destroy()
  })
})

describe('offline queue persisted before storage was scoped to an identity (#2948)', () => {
  const LEGACY_KEY = 'llamenos-offline-queue'

  beforeEach(() => {
    vi.stubEnv('PLAYWRIGHT_TEST', 'true')
    localStorage.clear()
  })

  afterEach(() => {
    vi.doUnmock('@tauri-apps/api/core')
    vi.unstubAllEnvs()
  })

  /** Identity A queues a write; its blob is then moved to where a pre-upgrade build kept it. */
  async function legacyBlobSealedByA() {
    const first = await coldStart()
    const a = await first.invoke<{ signingPubkeyHex: string }>(
      'device_generate_and_load', { pin: PIN, deviceId: 'legacy-identity-a' },
    )
    first.keyManager.markUnlocked(a.signingPubkeyHex)
    const aDevice = savedDeviceKey()
    const aId = await first.offlineQueue.enqueue('/notes', 'POST', '{"encryptedContent":"unsent-before-update"}')
    first.offlineQueue.destroy()
    const scopedKey = offlineQueueStorageKey(a.signingPubkeyHex)
    const blob = localStorage.getItem(scopedKey)
    expect(blob).not.toBeNull()
    localStorage.removeItem(scopedKey)
    localStorage.setItem(LEGACY_KEY, blob!)
    return { a, aDevice, aId, scopedKey, blob: blob! }
  }

  it('adopts the legacy blob when it was sealed by the identity that unlocks, and replays it', { timeout: 120_000 }, async () => {
    const { aDevice, aId, scopedKey } = await legacyBlobSealedByA()

    const upgraded = await coldStart()
    const state = await unlockStored(upgraded, aDevice)
    upgraded.keyManager.markUnlocked(state.signingPubkeyHex)

    await vi.waitFor(() => expect(upgraded.offlineQueue.hydrated).toBe(true))
    expect(upgraded.offlineQueue.getQueue().map(op => op.id)).toEqual([aId])
    expect(upgraded.offlineQueue.unreadable).toBeNull()
    // Moved to the identity's own key; the legacy key is no longer read or kept.
    await vi.waitFor(() => expect(localStorage.getItem(scopedKey)).not.toBeNull())
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull()

    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await upgraded.offlineQueue.replay(async () => ({}))
    vi.unstubAllGlobals()
    expect(result).toEqual({ succeeded: 1, failed: 0, remaining: 0 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    upgraded.offlineQueue.destroy()
  })

  it('reports a legacy blob sealed by a DIFFERENT identity as unreadable, never adopting or dropping it', { timeout: 120_000 }, async () => {
    const { a, aDevice, aId, scopedKey, blob } = await legacyBlobSealedByA()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    // ── B unlocks first on the same webview storage ──
    const other = await coldStart()
    const b = await other.invoke<{ signingPubkeyHex: string }>(
      'device_generate_and_load', { pin: PIN, deviceId: 'legacy-identity-b' },
    )
    expect(b.signingPubkeyHex).not.toBe(a.signingPubkeyHex)
    other.keyManager.markUnlocked(b.signingPubkeyHex)

    await vi.waitFor(() => expect(other.offlineQueue.unreadable).not.toBeNull())
    expect(other.offlineQueue.getQueue()).toEqual([])
    expect(localStorage.getItem(LEGACY_KEY)).toBe(blob)
    expect(localStorage.getItem(offlineQueueStorageKey(b.signingPubkeyHex))).toBeNull()
    expect(errors).toHaveBeenCalled()
    other.offlineQueue.destroy()

    // ── The identity that sealed it returns: nothing was lost meanwhile ──
    const owner = await coldStart()
    const state = await unlockStored(owner, aDevice)
    owner.keyManager.markUnlocked(state.signingPubkeyHex)
    await vi.waitFor(() => expect(owner.offlineQueue.hydrated).toBe(true))
    expect(owner.offlineQueue.getQueue().map(op => op.id)).toEqual([aId])
    await vi.waitFor(() => expect(localStorage.getItem(scopedKey)).not.toBeNull())
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull()
    owner.offlineQueue.destroy()
    errors.mockRestore()
  })
})
