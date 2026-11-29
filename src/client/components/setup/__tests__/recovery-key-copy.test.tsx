/**
 * The recovery key's copy button, both directions (#3169).
 *
 * The recovery key is the one secret that restores an account, and the clipboard
 * it is copied to syncs to other devices and is readable by other apps. So the
 * button must keep working — a key that silently stops being copyable breaks
 * first-wave onboarding — AND the clip must expire — one that silently stops
 * expiring is the leak. Each direction has its own test, so breaking one on
 * purpose fails exactly that test:
 *
 *   - helper drops the write      → "puts the exact key on the clipboard" fails
 *   - the expiry timer never fires → "clears the clip once the timeout has passed" fails
 *
 * The chain under test is the real one up to the OS: the real AdminBootstrap
 * screen → `useSensitiveCopy` → `platform.copySensitiveText` → the IPC command.
 * The command is the JS mirror of `apps/desktop/src/clipboard.rs`
 * (tests/mocks/tauri-core.ts), writing the page's clipboard. The Rust side of
 * the same policy is proved by that module's own unit tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ loginAfterKeyLoaded: vi.fn() }) }))
vi.mock('@/lib/api', () => ({ bootstrapAdmin: vi.fn(async () => undefined) }))

const PIN = '12345678'

async function reachRecoveryKey() {
  vi.stubEnv('PLAYWRIGHT_TEST', 'true')
  vi.resetModules()
  // The same aliases vite.config.ts applies to a Playwright build.
  vi.doMock('@tauri-apps/api/core', async () => await import('../../../../../tests/mocks/tauri-core'))
  vi.doMock('@tauri-apps/api/path', async () => await import('../../../../../tests/mocks/tauri-path'))
  vi.doMock('@tauri-apps/plugin-store', async () => await import('../../../../../tests/mocks/tauri-store'))
  vi.doMock('@tauri-apps/plugin-stronghold', async () => await import('../../../../../tests/mocks/tauri-stronghold'))
  const { ToastProvider } = await import('@/lib/toast')
  const { AdminBootstrap } = await import('../AdminBootstrap')

  render(
    <ToastProvider>
      <AdminBootstrap onComplete={() => {}} />
    </ToastProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: /get started/i }))
  for (let round = 0; round < 2; round++) {
    const pin = await waitFor(() => screen.getByTestId('pin-input').querySelector('input') as HTMLInputElement)
    fireEvent.change(pin, { target: { value: PIN } })
    fireEvent.keyDown(pin, { key: 'Enter' })
    // The confirm round re-renders a fresh, empty field.
    if (round === 0) await waitFor(() => expect((screen.getByTestId('pin-input').querySelector('input') as HTMLInputElement).value).toBe(''))
  }
  const key = await waitFor(() => screen.getByTestId('recovery-key'), { timeout: 30_000 })
  const recoveryKey = key.textContent?.trim() ?? ''
  expect(recoveryKey).not.toBe('')
  return recoveryKey
}

describe('AdminBootstrap recovery key copy', () => {
  beforeEach(() => {
    // happy-dom ships a Clipboard; reset it so a previous test's clip cannot leak in.
    return navigator.clipboard.writeText('')
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    for (const id of ['api/core', 'api/path', 'plugin-store', 'plugin-stronghold']) vi.doUnmock(`@tauri-apps/${id}`)
    vi.unstubAllEnvs()
  })

  it('puts the exact key on the clipboard, and tells the user how long it stays', { timeout: 60_000 }, async () => {
    const recoveryKey = await reachRecoveryKey()

    fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }))

    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(recoveryKey))
    // The announcement (role=status) states the timeout.
    const toast = await waitFor(() => screen.getByTestId('toast-success'))
    expect(toast.getAttribute('role')).toBe('status')
    expect(toast.textContent).toContain('60 seconds')
  })

  it('clears the clip once the timeout has passed', { timeout: 60_000 }, async () => {
    const recoveryKey = await reachRecoveryKey()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(await navigator.clipboard.readText()).toBe(recoveryKey)

    await vi.advanceTimersByTimeAsync(59_000)
    expect(await navigator.clipboard.readText()).toBe(recoveryKey)

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(await navigator.clipboard.readText()).toBe('')
  })

  it('leaves a clip the user copied meanwhile', { timeout: 60_000 }, async () => {
    const recoveryKey = await reachRecoveryKey()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(await navigator.clipboard.readText()).toBe(recoveryKey)

    await navigator.clipboard.writeText('something else')
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(await navigator.clipboard.readText()).toBe('something else')
  })

  it('says so when the copy failed instead of pretending', { timeout: 60_000 }, async () => {
    await reachRecoveryKey()
    ;(window as unknown as Record<string, unknown>).__TEST_FAIL_CLIPBOARD__ = true
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }))
      const toast = await waitFor(() => screen.getByTestId('toast-error'))
      expect(toast.textContent).toContain('Could not copy')
      expect(await navigator.clipboard.readText()).toBe('')
    } finally {
      delete (window as unknown as Record<string, unknown>).__TEST_FAIL_CLIPBOARD__
    }
  })

  it('names the lack of protection on an OS that has none', { timeout: 60_000 }, async () => {
    await reachRecoveryKey()
    ;(window as unknown as Record<string, unknown>).__TEST_CLIPBOARD_UNPROTECTED__ = true
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }))
      const toast = await waitFor(() => screen.getByTestId('toast-success'))
      expect(toast.textContent).toContain('60 seconds')
      expect(toast.textContent).toContain('cannot keep it out of clipboard history')
    } finally {
      delete (window as unknown as Record<string, unknown>).__TEST_CLIPBOARD_UNPROTECTED__
    }
  })
})
