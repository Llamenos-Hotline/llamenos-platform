import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { initPanicWipe, isPanicWipeInProgress, performPanicWipe, _resetPanicWipeState } from './panic-wipe'
import * as keyManager from './key-manager'

vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  lockCrypto: vi.fn(async () => {}),
  decryptWithPin: vi.fn(async () => null),
  clearStoredKey: vi.fn(async () => {}),
  wipeVaultFile: vi.fn(async () => {}),
  wipeDevice: vi.fn(async () => {}),
}))

// The Tauri Store, recording what the wipe clears and in what order relative to the device wipe.
const storeCalls: string[] = []
vi.mock('@tauri-apps/plugin-store', () => ({
  Store: {
    load: vi.fn(async (name: string) => ({
      clear: vi.fn(async () => { storeCalls.push(`clear:${name}`) }),
      save: vi.fn(async () => {}),
    })),
  },
}))

/** The panic chord: Ctrl+Alt+Shift+W (Cmd+Option+Shift+W on macOS). */
function chord(init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', { code: 'KeyW', key: 'W', ctrlKey: true, altKey: true, shiftKey: true, cancelable: true, ...init })
}

function escape(): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', cancelable: true }))
}

describe('initPanicWipe', () => {
  let cleanup: (() => void) | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    _resetPanicWipeState()
  })

  afterEach(() => {
    cleanup?.()
    cleanup = null
    _resetPanicWipeState()
    vi.useRealTimers()
  })

  it('triggers wipe on 3 chord presses within the window', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    for (let i = 0; i < 3; i++) document.dispatchEvent(chord())

    expect(wipeSpy).toHaveBeenCalledTimes(1)
  })

  it('accepts the macOS chord (Cmd instead of Ctrl) even though Option rewrites key', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    for (let i = 0; i < 3; i++) document.dispatchEvent(chord({ ctrlKey: false, metaKey: true, key: '∑' }))

    expect(wipeSpy).toHaveBeenCalledTimes(1)
  })

  it('does NOT trigger on three rapid Escapes — Escape closes dialogs (#2199)', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    for (let i = 0; i < 6; i++) escape()

    expect(wipeSpy).not.toHaveBeenCalled()
  })

  it('does not trigger on 2 chord presses', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    document.dispatchEvent(chord())
    document.dispatchEvent(chord())

    expect(wipeSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['W alone', { ctrlKey: false, altKey: false, shiftKey: false }],
    ['Ctrl+Shift+W', { altKey: false }],
    ['Ctrl+Alt+W', { shiftKey: false }],
    ['Alt+Shift+W', { ctrlKey: false }],
    ['another key under the same modifiers', { code: 'KeyQ', key: 'Q' }],
  ])('does not count %s', (_name, init) => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    for (let i = 0; i < 5; i++) document.dispatchEvent(chord(init))

    expect(wipeSpy).not.toHaveBeenCalled()
  })

  it('ignores auto-repeat from holding the chord down', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    for (let i = 0; i < 10; i++) document.dispatchEvent(chord({ repeat: true }))

    expect(wipeSpy).not.toHaveBeenCalled()
  })

  it('is not reset by the modifier keydowns that precede each chord press', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    for (let i = 0; i < 3; i++) {
      for (const key of ['Control', 'Alt', 'Shift']) document.dispatchEvent(new KeyboardEvent('keydown', { key }))
      document.dispatchEvent(chord())
    }

    expect(wipeSpy).toHaveBeenCalledTimes(1)
  })

  it('ignores presses outside the window', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    document.dispatchEvent(chord())
    vi.advanceTimersByTime(1001)
    document.dispatchEvent(chord())
    vi.advanceTimersByTime(1001)
    document.dispatchEvent(chord())

    expect(wipeSpy).not.toHaveBeenCalled()
  })

  it('triggers on rapid 4+ presses once', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    for (let i = 0; i < 4; i++) document.dispatchEvent(chord())

    expect(wipeSpy).toHaveBeenCalledTimes(1)
  })

  it('resets after triggering', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)

    for (let i = 0; i < 3; i++) document.dispatchEvent(chord())
    expect(wipeSpy).toHaveBeenCalledTimes(1)

    wipeSpy.mockClear()
    for (let i = 0; i < 3; i++) document.dispatchEvent(chord())
    expect(wipeSpy).toHaveBeenCalledTimes(1)
  })

  it('removes listener on cleanup', () => {
    const wipeSpy = vi.fn()
    cleanup = initPanicWipe(wipeSpy)
    cleanup()

    for (let i = 0; i < 3; i++) document.dispatchEvent(chord())
    expect(wipeSpy).not.toHaveBeenCalled()
  })
})

describe('performPanicWipe', () => {
  beforeEach(() => {
    localStorage.setItem('test-key', 'test-value')
    sessionStorage.setItem('session-key', 'session-value')
    vi.spyOn(keyManager, 'wipeKey').mockImplementation(() => Promise.resolve())
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('calls wipe callback', () => {
    const cb = vi.fn()
    initPanicWipe(cb)
    performPanicWipe()
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('calls keyManager.wipeKey', () => {
    performPanicWipe()
    expect(keyManager.wipeKey).toHaveBeenCalled()
  })

  it('continues even if wipeKey throws', () => {
    vi.spyOn(keyManager, 'wipeKey').mockImplementation(() => {
      throw new Error('already wiped')
    })

    expect(() => performPanicWipe()).not.toThrow()
  })

  it('clears localStorage', () => {
    performPanicWipe()
    expect(localStorage.getItem('test-key')).toBeNull()
  })

  it('clears sessionStorage', () => {
    performPanicWipe()
    expect(sessionStorage.getItem('session-key')).toBeNull()
  })

  it('continues even if storage throws', () => {
    vi.spyOn(Storage.prototype, 'clear').mockImplementation(() => {
      throw new Error('storage blocked')
    })

    expect(() => performPanicWipe()).not.toThrow()
  })

  it('schedules redirect after flash duration', async () => {
    const hrefSpy = vi.spyOn(window.location, 'href', 'set').mockImplementation(() => {})

    performPanicWipe()
    expect(hrefSpy).not.toHaveBeenCalled()

    // Wait long enough for FLASH_DURATION_MS (200) + async dynamic imports to settle
    await new Promise(r => setTimeout(r, 500))
    expect(hrefSpy).toHaveBeenCalledWith('/login')

    hrefSpy.mockRestore()
  })

  it('forgets the server address and wipes the vault through one device wipe (#2199)', async () => {
    const platform = await import('./platform')
    vi.mocked(platform.wipeDevice).mockClear()
    const hrefSpy = vi.spyOn(window.location, 'href', 'set').mockImplementation(() => {})

    performPanicWipe()
    await vi.waitFor(() => expect(hrefSpy).toHaveBeenCalledWith('/login'))

    expect(platform.wipeDevice).toHaveBeenCalledTimes(1)
    hrefSpy.mockRestore()
  })

  it('clears the stores before the device wipe, which restarts the app and ends the page (#3558)', async () => {
    const platform = await import('./platform')
    storeCalls.length = 0
    vi.mocked(platform.wipeDevice).mockClear()
    vi.mocked(platform.wipeDevice).mockImplementationOnce(async () => { storeCalls.push('wipeDevice') })
    const hrefSpy = vi.spyOn(window.location, 'href', 'set').mockImplementation(() => {})

    performPanicWipe()
    await vi.waitFor(() => expect(hrefSpy).toHaveBeenCalledWith('/login'))

    expect(storeCalls).toEqual(['clear:settings.json', 'clear:drafts.json', 'wipeDevice'])
    hrefSpy.mockRestore()
  })

  it('reports a wipe in progress so the auth redirect does not remember the route', () => {
    _resetPanicWipeState()
    expect(isPanicWipeInProgress()).toBe(false)
    performPanicWipe()
    expect(isPanicWipeInProgress()).toBe(true)
  })

  it('empties storage again while the page unloads, after the router has written its own', async () => {
    const hrefSpy = vi.spyOn(window.location, 'href', 'set').mockImplementation(() => {})
    performPanicWipe()
    await vi.waitFor(() => expect(hrefSpy).toHaveBeenCalledWith('/login'))

    // The TanStack router saves scroll positions (keyed by route) on pagehide.
    sessionStorage.setItem('tsr-scroll-restoration-v1_3', '{"/settings":{}}')
    window.dispatchEvent(new Event('pagehide'))

    expect(sessionStorage.length).toBe(0)
    hrefSpy.mockRestore()
  })

  it('still redirects when the device wipe fails', async () => {
    const platform = await import('./platform')
    vi.mocked(platform.wipeDevice).mockRejectedValueOnce(new Error('vault locked by another process'))
    const hrefSpy = vi.spyOn(window.location, 'href', 'set').mockImplementation(() => {})

    performPanicWipe()
    await vi.waitFor(() => expect(hrefSpy).toHaveBeenCalledWith('/login'))

    hrefSpy.mockRestore()
  })
})
