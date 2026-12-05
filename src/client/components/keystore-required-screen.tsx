import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldAlert } from 'lucide-react'
import { getKeystoreStatus } from '@/lib/platform'
import { LogoMark } from '@/components/logo-mark'

/** Where the fix is explained: the OS keystore section of the desktop build guide. */
export const KEYSTORE_HELP_URL =
  'https://github.com/Llamenos-Hotline/llamenos-platform/blob/main/docs/DESKTOP_BUILD.md#os-keystore-required'

/**
 * Full-screen blocking notice shown when the OS has no keystore this app can use
 * (#2145). The device key is sealed under a key that lives only there; without
 * one the key would rest on the passphrase alone, which a copy of the disk can
 * guess offline. So the app refuses to enrol or unlock rather than fall back,
 * and says how to fix it. It clears itself once a keystore answers.
 */
export function KeystoreRequiredScreen() {
  const { t } = useTranslation()
  const [reason, setReason] = useState<string | null>(null)
  const [refused, setRefused] = useState(false)

  const probe = useCallback(async () => {
    try {
      const status = await getKeystoreStatus()
      setRefused(!status.available)
      setReason(status.available ? null : (status.reason ?? null))
    } catch (err) {
      // A probe that cannot even run is a refusal too: nothing may proceed on a
      // keystore nobody has seen answer.
      setRefused(true)
      setReason(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void probe()
  }, [probe])

  if (!refused) return null

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-background/95 backdrop-blur-sm"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="keystore-required-title"
      aria-describedby="keystore-required-message"
      data-testid="keystore-required-screen"
    >
      <div className="mx-4 w-full max-w-md text-center">
        <LogoMark size="lg" className="mx-auto mb-6" />
        <div className="mb-4 flex items-center justify-center gap-2">
          <ShieldAlert className="h-6 w-6 text-amber-500" />
          <h1 id="keystore-required-title" className="text-xl font-semibold text-foreground">
            {t('keystoreRequired.title')}
          </h1>
        </div>
        <p id="keystore-required-message" className="mb-4 text-muted-foreground">
          {t('keystoreRequired.message')}
        </p>
        {reason && (
          <p className="mb-4 break-words font-mono text-xs text-muted-foreground" data-testid="keystore-required-reason">
            {t('keystoreRequired.reason', { reason })}
          </p>
        )}
        <a
          href={KEYSTORE_HELP_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="mb-6 block text-sm font-medium text-primary underline underline-offset-4"
          data-testid="keystore-required-help"
        >
          {t('keystoreRequired.help')}
        </a>
        <button
          type="button"
          onClick={() => void probe()}
          className="rounded-md bg-primary px-6 py-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          data-testid="keystore-required-retry"
        >
          {t('keystoreRequired.retry')}
        </button>
      </div>
    </div>
  )
}
