/**
 * Panic Wipe — emergency key and server-address destruction.
 *
 * For device seizure scenarios. There are two ways in, and both end in
 * `performPanicWipe`:
 *
 * - the shortcut: Ctrl+Alt+Shift+W (Cmd+Option+Shift+W on macOS) pressed three
 *   times within two seconds, anywhere in the app, with no confirmation — the
 *   point is that it works under stress;
 * - the "Emergency wipe" control in Settings, which asks for confirmation.
 *
 * The shortcut deliberately is not Escape (#2199): Escape closes dialogs,
 * popovers, the command palette and selects, so dismissing a few stacked popups
 * quickly destroyed a volunteer's device identity. Three presses of a
 * three-modifier chord cannot happen by accident.
 *
 * A wipe zeroes the keys, deletes the vault, clears browser storage and the
 * cached drafts, and forgets the configured server address, so the wiped device
 * names neither the volunteer nor the organisation. The app then restarts (the
 * Rust side does it, #3558), which on a packaged build lands on the first-run
 * server screen; until then, setting a server address needs the native
 * confirmation, as clearing one does.
 */

import * as keyManager from './key-manager'

const REQUIRED_PRESSES = 3
const WINDOW_MS = 2000
const FLASH_DURATION_MS = 200

let chordTimes: number[] = []
let panicWipeCallback: (() => void) | null = null
let wipeInProgress = false

/**
 * True from the moment a wipe starts until the page is replaced. The wipe's own
 * teardown flips auth state, which makes the root layout redirect to /login —
 * and remember the route the volunteer was on in `returnTo`. That would write the
 * last page visited back into the storage the wipe has just emptied, so it checks
 * this and leaves nothing behind.
 */
export function isPanicWipeInProgress(): boolean {
  return wipeInProgress
}

/**
 * Empty what the browser and the router write while the page unloads (the
 * TanStack router saves scroll positions, keyed by route, on `pagehide`).
 * Registered after the router's own listeners, so it runs after them.
 */
function clearStorageOnUnload(): void {
  const clear = () => {
    try { localStorage.clear() } catch { /* Storage may be unavailable */ }
    try { sessionStorage.clear() } catch { /* Storage may be unavailable */ }
  }
  window.addEventListener('beforeunload', clear, { once: true })
  window.addEventListener('pagehide', clear, { once: true })
}

/**
 * Execute the panic wipe: zero keys, clear all storage, forget the server,
 * redirect.
 */
export function performPanicWipe(): void {
  wipeInProgress = true

  // 1. Fire the UI flash callback FIRST so the overlay renders
  //    before storage clearing triggers React auth redirect
  panicWipeCallback?.()

  // 2. Zero out the cryptographic key in memory immediately
  try {
    void keyManager.wipeKey().catch(() => {
      // The vault deletion is retried below through `wipeDevice` — continue
    })
  } catch {
    // Key may already be wiped or locked — continue
  }

  // 3. Clear all storage synchronously — must happen before React auth
  //    callbacks trigger a router redirect to /login
  try { localStorage.clear() } catch { /* Storage may be unavailable */ }
  try { sessionStorage.clear() } catch { /* Storage may be unavailable */ }

  // Clear IndexedDB databases (async, fire-and-forget)
  try {
    if (typeof indexedDB !== 'undefined') {
      indexedDB.databases?.().then(dbs => {
        dbs.forEach(db => {
          if (db.name) indexedDB.deleteDatabase(db.name)
        })
      }).catch(() => {})
    }
  } catch { /* IndexedDB may be unavailable */ }

  // 4. Defer redirect — gives React one frame to paint the overlay
  setTimeout(async () => {
    // Clear Tauri Store (non-security preferences and cached drafts). BEFORE the
    // device wipe: `wipe_device` ends by restarting the app (#3558), so nothing
    // after it is guaranteed to run.
    try {
      const { Store } = await import('@tauri-apps/plugin-store')
      for (const name of ['settings.json', 'drafts.json']) {
        try {
          const store = await Store.load(name)
          await store.clear()
          await store.save()
        } catch { /* Store may not exist */ }
      }
    } catch { /* Tauri Store may be unavailable */ }

    // H17: Wipe the Stronghold vault file from disk and forget the configured
    // server address (#2199) — one Rust command, so neither can be left behind
    // by the other failing. It restarts the app when done, so on a packaged
    // build the redirect below only runs if that command failed.
    try {
      const { wipeDevice } = await import('./platform')
      await wipeDevice()
    } catch { /* Device wipe may be unavailable */ }

    // Full-page redirect (destroys all React state)
    clearStorageOnUnload()
    window.location.href = '/login'
  }, FLASH_DURATION_MS)
}

/** Ctrl+Alt+Shift+W, or Cmd+Option+Shift+W on macOS. `code`, because Option rewrites `key`. */
function isPanicChord(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && e.altKey && e.shiftKey && e.code === 'KeyW' && !e.repeat
}

function handleKeyDown(e: KeyboardEvent): void {
  if (!isPanicChord(e)) return

  e.preventDefault()
  const now = Date.now()
  chordTimes.push(now)

  // Remove presses outside the window
  chordTimes = chordTimes.filter(t => now - t <= WINDOW_MS)

  if (chordTimes.length >= REQUIRED_PRESSES) {
    chordTimes = []
    performPanicWipe()
  }
}

/**
 * Initialize the panic wipe keyboard listener and register the callback that
 * shows the wipe overlay (also used by the Settings control).
 * Call once at app startup (root layout).
 */
export function initPanicWipe(onWipe?: () => void): () => void {
  panicWipeCallback = onWipe ?? null
  document.addEventListener('keydown', handleKeyDown)

  return () => {
    document.removeEventListener('keydown', handleKeyDown)
    panicWipeCallback = null
  }
}

export function _resetPanicWipeState(): void {
  chordTimes = []
  wipeInProgress = false
}
