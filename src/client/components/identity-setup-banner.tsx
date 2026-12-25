import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldAlert } from 'lucide-react'
import { useAuth } from '@/lib/auth'
import { Button } from '@/components/ui/button'
import { ensureDeviceIdentity, identitySetupState, onIdentitySetupState, type IdentitySetupState } from '@/lib/user-identity'

/**
 * Says so when this device's identity setup has not finished (#4083): the
 * user's chain holds a genesis but no PUK, and finishing it failed. Setup is
 * retried on its own (`driveDeviceIdentity`); the banner offers a retry now,
 * or — when only the device that created the user can finish it — says how to
 * recover. It never shows for a finished chain, and nothing here signs anything
 * except through `ensureDeviceIdentity`, which resumes from the server's head.
 */
export function IdentitySetupBanner() {
  const { t } = useTranslation()
  const { publicKey, isKeyUnlocked } = useAuth()
  const [state, setState] = useState<IdentitySetupState | undefined>(publicKey ? identitySetupState(publicKey) : undefined)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    setState(publicKey ? identitySetupState(publicKey) : undefined)
    if (!publicKey) return
    return onIdentitySetupState((user, next) => {
      if (user === publicKey) setState(next)
    })
  }, [publicKey])

  if (!publicKey || !isKeyUnlocked || (state !== 'unfinished' && state !== 'unfinishable')) return null

  const onRetry = () => {
    setRetrying(true)
    ensureDeviceIdentity(publicKey)
      .catch((err: unknown) => console.error('[identity-setup] retry did not finish setup', err))
      .finally(() => setRetrying(false))
  }

  return (
    <div
      role="alert"
      data-testid="identity-setup-alert"
      data-alert-kind={state}
      className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm"
    >
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="space-y-1">
        <p className="font-medium">{t('identitySetup.unfinishedTitle')}</p>
        <p>{state === 'unfinished' ? t('identitySetup.unfinishedBody') : t('identitySetup.unfinishableBody')}</p>
        {state === 'unfinished' && (
          <Button size="sm" variant="outline" data-testid="identity-setup-retry" disabled={retrying} onClick={onRetry}>
            {t('common.retry')}
          </Button>
        )}
      </div>
    </div>
  )
}
