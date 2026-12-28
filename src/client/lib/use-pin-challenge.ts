/**
 * Hook for re-authentication via PIN challenge before sensitive operations.
 *
 * Usage:
 *   const { requirePin, PinChallengeDialog } = usePinChallenge()
 *   const ok = await requirePin()
 *   if (!ok) return // user cancelled or max attempts exceeded
 *
 * Attempt counting and lockout enforcement are handled entirely in Rust
 * (unlock_with_pin IPC command). The counter lives in a file beside the vault, so it
 * survives page refreshes AND an app restart (#2145). The React state only tracks
 * UI display state.
 */

import { useState, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import * as keyManager from './key-manager'
import { KeyWipeFailedError } from './platform'

interface PinChallengeState {
  isOpen: boolean
  error: boolean
  lockoutMessage: string | null
}

interface PinChallengeReturn {
  /** Call this to require PIN entry. Returns true if verified, false if cancelled/failed. */
  requirePin: () => Promise<boolean>
  /** Whether the dialog is currently open */
  isOpen: boolean
  /** Whether the last attempt was wrong */
  error: boolean
  /** Why Rust refused the attempt: a lockout ("Locked out. Try again in 30 seconds") or a failed wipe */
  lockoutMessage: string | null
  /** Handle PIN completion (called by dialog component) */
  handleComplete: (pin: string) => Promise<void>
  /** Handle dialog cancel */
  handleCancel: () => void
}

export function usePinChallenge(): PinChallengeReturn {
  const { t } = useTranslation()
  const [state, setState] = useState<PinChallengeState>({
    isOpen: false,
    error: false,
    lockoutMessage: null,
  })

  const resolveRef = useRef<((value: boolean) => void) | null>(null)

  const requirePin = useCallback((): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      resolveRef.current = resolve
      setState({ isOpen: true, error: false, lockoutMessage: null })
    })
  }, [])

  const handleComplete = useCallback(async (pin: string) => {
    try {
      const result = await keyManager.unlock(pin)

      if (result) {
        // PIN correct — Rust counter reset
        setState({ isOpen: false, error: false, lockoutMessage: null })
        resolveRef.current?.(true)
        resolveRef.current = null
      } else {
        // Wrong PIN — Rust incremented its counter
        setState(prev => ({ ...prev, error: true, lockoutMessage: null }))
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)

      if (err instanceof KeyWipeFailedError) {
        keyManager.lock()
        setState(prev => ({ ...prev, error: false, lockoutMessage: t('lock.wipeFailed') }))
      } else if (msg.includes('Keys wiped')) {
        // Rust wiped keys after too many failures — lock JS state and close dialog
        keyManager.lock()
        setState({ isOpen: false, error: false, lockoutMessage: null })
        resolveRef.current?.(false)
        resolveRef.current = null
      } else {
        // A lockout or any other refusal: show it, never as a wrong PIN
        setState(prev => ({ ...prev, error: false, lockoutMessage: msg }))
      }
    }
  }, [t])

  const handleCancel = useCallback(() => {
    setState({ isOpen: false, error: false, lockoutMessage: null })
    resolveRef.current?.(false)
    resolveRef.current = null
  }, [])

  return {
    requirePin,
    isOpen: state.isOpen,
    error: state.error,
    lockoutMessage: state.lockoutMessage,
    handleComplete,
    handleCancel,
  }
}
