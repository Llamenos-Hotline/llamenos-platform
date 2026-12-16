import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useToast } from '@/lib/toast'
import { TEXT_INPUT_PRIVACY_PROPS } from '@/lib/text-input-privacy'
import type { CallBanOutcome } from '@/lib/call-ban'

/**
 * The "Ban caller and hang up?" form on an active call (#3697).
 *
 * `onBan` bans and hangs up. When it reports that the reason could not be saved securely, the
 * caller IS banned and hung up — so the form stays, keeps what the volunteer typed, and says the
 * reason can be added later. It closes only once nothing is left to keep. A ban that fails
 * outright keeps the text too, so the volunteer can try again.
 */
export function CallBanForm({ onBan, onClose }: {
  onBan: (reason: string) => Promise<CallBanOutcome>
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const [reason, setReason] = useState('')
  const [reasonUnsaved, setReasonUnsaved] = useState(false)
  const [banning, setBanning] = useState(false)

  async function confirm() {
    setBanning(true)
    try {
      const { reasonSaved } = await onBan(reason)
      toast(t('common.success'), 'success')
      if (reasonSaved) onClose()
      else {
        setReasonUnsaved(true)
        toast(t('callActions.banReasonNotSaved'), 'info')
      }
    } catch {
      toast(t('common.error'), 'error')
    } finally {
      setBanning(false)
    }
  }

  return (
    <div className="mt-3 rounded-md border border-red-200 bg-red-50 p-3 dark:border-red-800 dark:bg-red-950/30">
      <p className="text-sm font-medium text-red-700 dark:text-red-400 mb-2">
        {t('callActions.banConfirmTitle')}
      </p>
      <input
        type="text"
        data-testid="ban-reason-input"
        placeholder={t('callActions.banReasonPlaceholder')}
        value={reason}
        onChange={e => setReason(e.target.value)}
        className="w-full rounded-md border border-red-300 bg-white px-2.5 py-1.5 text-sm dark:border-red-700 dark:bg-red-950/50 dark:text-red-100 mb-2"
        {...TEXT_INPUT_PRIVACY_PROPS}
      />
      {reasonUnsaved && (
        <p role="status" data-testid="ban-reason-unsaved" className="mb-2 text-sm text-red-700 dark:text-red-400">
          {t('callActions.banReasonNotSaved')}
        </p>
      )}
      <div className="flex gap-2 justify-end">
        <Button variant="ghost" size="sm" onClick={onClose}>
          {reasonUnsaved ? t('common.close') : t('common.cancel')}
        </Button>
        {!reasonUnsaved && (
          <Button variant="destructive" size="sm" data-testid="ban-confirm-btn" disabled={banning} onClick={confirm}>
            {t('callActions.banAndHangUp')}
          </Button>
        )}
      </div>
    </div>
  )
}
