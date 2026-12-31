import { useTranslation } from 'react-i18next'
import { normalizeSignalUsername } from '@protocol/schemas/signal-username'

interface SignalUsernameHelpProps {
  /** For the input's `aria-describedby`. */
  id: string
  /** What is typed so far; anything that is not a username is called out. */
  value: string
}

/** How to get a Signal username and keep the number behind it private, under a field that takes one. */
export function SignalUsernameHelp({ id, value }: SignalUsernameHelpProps) {
  const { t } = useTranslation()
  const invalid = value.trim() !== '' && normalizeSignalUsername(value) === null

  return (
    <div id={id} className="space-y-1 text-xs text-muted-foreground" data-testid="signal-username-help">
      {invalid && (
        <p className="text-destructive" data-testid="signal-username-invalid">{t('signalUsername.invalid')}</p>
      )}
      <p>{t('signalUsername.howToSet')}</p>
      <p>{t('signalUsername.keepNumberHidden')}</p>
    </div>
  )
}
