import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldAlert } from 'lucide-react'
import { getCaptureProtectionStatus } from '@/lib/platform'

/**
 * Persistent notice for platforms where the OS cannot exclude this app's
 * windows from screen capture (Linux — #3167).
 *
 * Every window is content-protected on Windows and macOS, so nothing is shown
 * there. On Linux that flag is a no-op, so decrypted content CAN be captured
 * by a screenshot, recording or screen share; the app says so for as long as it
 * runs. It has no close button and no preference to hide it: a notice the user
 * can dismiss stops telling the next person at the screen anything.
 *
 * It renders at the root, ahead of every route, so a new screen cannot opt out.
 */
export function CapturePolicyNotice() {
  const { t } = useTranslation()
  const [enforced, setEnforced] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    getCaptureProtectionStatus()
      .then((status) => {
        if (!cancelled) setEnforced(status.enforced)
      })
      .catch((err: unknown) => {
        console.error('[capture-policy] could not read the capture protection status', err)
        // Unknown is not "protected": say the weaker thing.
        if (!cancelled) setEnforced(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (enforced !== false) return null

  return (
    <div
      role="alert"
      data-testid="capture-policy-notice"
      className="flex items-center justify-center gap-2 bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground"
    >
      <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{t('capturePolicy.linuxNotice')}</span>
    </div>
  )
}
