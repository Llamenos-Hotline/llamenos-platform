import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Keyboard, X } from 'lucide-react'

/** Set once the volunteer has read the notice; it never shows again on this device. */
export const TEXT_INPUT_NOTICE_DISMISSED_KEY = 'llamenos-text-input-notice-dismissed'

function readDismissed(): boolean {
  try {
    return localStorage.getItem(TEXT_INPUT_NOTICE_DISMISSED_KEY) === 'true'
  } catch {
    // Storage unavailable: show the notice rather than hide a privacy warning.
    return false
  }
}

/**
 * One-time notice, shown on the first unlock, that OS dictation and some input
 * methods can send text off the device (#3217, desktop half of #3168).
 *
 * The app can switch spellcheck, autocomplete and autocorrect off in its own
 * fields, but it cannot switch off Windows voice typing, macOS Dictation or a
 * Linux input method, so it says so and says what to do.
 *
 * Accessible by construction: a labelled region (not `role="alert"`, which
 * would interrupt a screen reader mid-sentence), not modal, no focus trap, and
 * it sits beside the page rather than over it, so text entry is never blocked.
 * The dismiss control is a real button with a text label.
 */
export function TextInputPrivacyNotice() {
  const { t } = useTranslation()
  const [dismissed, setDismissed] = useState(readDismissed)

  if (dismissed) return null

  const dismiss = () => {
    try {
      localStorage.setItem(TEXT_INPUT_NOTICE_DISMISSED_KEY, 'true')
    } catch (err) {
      // Not persisted: it will show again next launch, which is the safe failure.
      console.error('[text-input-notice] could not remember the dismissal', err)
    }
    setDismissed(true)
  }

  return (
    <section
      aria-labelledby="text-input-notice-title"
      data-testid="text-input-privacy-notice"
      className="flex items-start justify-between gap-3 border-b border-amber-500/20 bg-amber-500/5 px-4 py-2 text-sm"
    >
      <Keyboard className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
      <div className="flex-1">
        <h2 id="text-input-notice-title" className="font-medium">
          {t('textInputNotice.title')}
        </h2>
        <p className="text-muted-foreground">{t('textInputNotice.desktopMessage')}</p>
      </div>
      <button
        type="button"
        onClick={dismiss}
        data-testid="text-input-privacy-notice-dismiss"
        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
      >
        <X className="h-3 w-3" aria-hidden="true" />
        {t('textInputNotice.dismiss')}
      </button>
    </section>
  )
}
