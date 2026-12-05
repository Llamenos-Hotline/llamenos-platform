import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SealedBanReason } from '@protocol/schemas/bans'
import { openBanReason } from '@/lib/ban-reason'

/**
 * A hub ban's reason, opened on this device (#2191). A ban with no reason shows nothing; one this
 * device is not a reader of shows "Encrypted content" rather than disappearing.
 *
 * `onOpened` hands the opened text to a parent that needs it as a string (the removal dialog names
 * the ban by it).
 */
export function BanReasonText({ sealed, onOpened, testId = 'ban-reason' }: {
  sealed: SealedBanReason | null
  onOpened?: (text: string | null) => void
  testId?: string
}) {
  const { t } = useTranslation()
  const [text, setText] = useState<string | null>(null)
  const [settled, setSettled] = useState(sealed === null)

  useEffect(() => {
    let cancelled = false
    setSettled(sealed === null)
    openBanReason(sealed).then((opened) => {
      if (cancelled) return
      setText(opened)
      setSettled(true)
      onOpened?.(opened)
    })
    return () => { cancelled = true }
    // `onOpened` is a callback, not an input: re-running the open on its identity would re-open every render.
  }, [sealed])

  if (sealed === null || !settled) return null
  return <span data-testid={testId}>{text ?? t('cases.encryptedContent')}</span>
}
