/**
 * What a refused unlock looks like to the app (#3613): only a wrong PIN reads as
 * one. A tenth-failure wipe that could not delete a key file is its own error,
 * not "wrong PIN".
 */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const answers = vi.hoisted(() => ({ unlockError: '' }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string) => {
    // Tauri rejects with the command's `Err` string, not an `Error`.
    if (cmd === 'unlock_with_pin') throw answers.unlockError
    if (cmd === 'has_device_keys') return true
  }),
}))
vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}))

;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
const { KeyWipeFailedError, unlockWithPin } = await import('./platform')
const { usePinChallenge } = await import('./use-pin-challenge')

const WIPE_FAILED = 'Keys could not be wiped: Failed to delete vault.json: Permission denied'

async function enterPinInChallenge() {
  const hook = renderHook(() => usePinChallenge())
  act(() => { void hook.result.current.requirePin() })
  await act(() => hook.result.current.handleComplete('12345678'))
  return hook.result.current
}

describe('a refused unlock', () => {
  beforeEach(() => { answers.unlockError = '' })

  it('returns null for a wrong PIN, and only for a wrong PIN', async () => {
    answers.unlockError = 'Wrong PIN'
    await expect(unlockWithPin('12345678')).resolves.toBeNull()
    answers.unlockError = 'The stored device key is unreadable: missing field `salt`'
    await expect(unlockWithPin('12345678')).rejects.toThrow('unreadable')
  })

  it('reports a failed wipe as its own error', async () => {
    answers.unlockError = WIPE_FAILED
    await expect(unlockWithPin('12345678')).rejects.toBeInstanceOf(KeyWipeFailedError)

    const challenge = await enterPinInChallenge()
    expect(challenge.error, 'not shown as a wrong PIN').toBe(false)
    expect(challenge.lockoutMessage).toBe('lock.wipeFailed')
    expect(challenge.isOpen).toBe(true)
  })

  it('shows a lockout in the PIN challenge, not as a wrong PIN', async () => {
    answers.unlockError = 'Locked out. Try again in 30 seconds'
    const challenge = await enterPinInChallenge()
    expect(challenge.error).toBe(false)
    expect(challenge.lockoutMessage).toBe('Locked out. Try again in 30 seconds')
  })
})
