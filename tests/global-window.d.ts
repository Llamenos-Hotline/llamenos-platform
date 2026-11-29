/**
 * Ambient `Window` augmentations for E2E test helpers (Playwright + WebdriverIO).
 *
 * These mirror the `__TEST_*` globals `src/client/main.tsx` assigns to `window`
 * in dev/test builds (see the `declare global` block there), plus the real
 * Tauri v2 webview bridge object the Tauri runtime itself injects. Kept as a
 * standalone tests-only file (rather than importing main.tsx, which has
 * module-level side effects) so specs can reference these types without
 * pulling in app bootstrap code.
 */

/** Minimal navigation surface used by test helpers — decoupled from the
 * app's generated route tree so this file has no build-time dependency on
 * TanStack Router codegen output. */
interface TestRouter {
  navigate: (opts: { to: string; search?: Record<string, unknown> }) => void | Promise<void>
}

/** The real Tauri v2 webview bridge, injected by the Tauri runtime itself
 * (not a mock) — only present when running against a packaged/dev desktop
 * build, exercised by the WebdriverIO specs under tests/desktop/. Shape is
 * Tauri's internal, undocumented `window.__TAURI_INTERNALS__` — kept to the
 * handful of fields these diagnostic specs actually read. */
interface TauriInternals {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  metadata?: {
    currentWindow?: { label?: string }
    windows?: unknown[]
  }
}

declare global {
  interface Window {
    __TEST_ROUTER?: TestRouter
    __TEST_GET_ACTIVE_HUB?: () => string | null
    __TEST_SET_ACTIVE_HUB?: (id: string | null) => void
    __TEST_PLATFORM?: typeof import('../src/client/lib/platform')
    /** The app's offline write queue singleton (`src/client/lib/offline-queue.ts`). */
    __TEST_OFFLINE_QUEUE?: typeof import('../src/client/lib/offline-queue').offlineQueue
    __TEST_LAST_DEVICE_SEED_HEX?: string
    /** Backups the mocked `save_backup_file` "wrote to disk" (path + file contents). */
    __TEST_SAVED_BACKUPS?: Array<{ path: string; contents: string }>
    /** Mock `capture_protection_status`: play Linux, where the OS cannot block screen capture (#3167). */
    __TEST_CAPTURE_UNENFORCED__?: boolean
    /** Mock native save dialog: the user dismisses it (the command resolves null). */
    __TEST_CANCEL_BACKUP_SAVE__?: boolean
    /** Mock native save dialog: the write fails (the command rejects). */
    __TEST_FAIL_BACKUP_SAVE__?: boolean
    /** Mock clipboard: the OS refuses the write (`clipboard_copy_sensitive` rejects). */
    __TEST_FAIL_CLIPBOARD__?: boolean
    /** Mock clipboard: an OS with no protection marker (Linux) — the receipt says `none`. */
    __TEST_CLIPBOARD_UNPROTECTED__?: boolean
    __TAURI_INTERNALS__?: TauriInternals
  }
}

export {}
