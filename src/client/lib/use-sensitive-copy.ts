import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { copySensitiveText } from '@/lib/platform'
import { useToast } from '@/lib/toast'

/**
 * The one way a screen copies text to the clipboard (#3169).
 *
 * Everything the app lets a user copy — a recovery key, a decrypted note, an
 * invite link, a webhook URL — is sensitive, and the system clipboard syncs to
 * other devices and is readable by other apps. So the write goes through Rust,
 * which marks it local-only where the OS supports that and clears it after the
 * expiry. The webview never writes the clipboard itself.
 *
 * The toast is the accessible announcement (`role="status"`): it says how long
 * the clip lives and, on an OS with no way to protect it (Linux), that it is not
 * protected. It also says when the copy failed — never a silent no-op.
 *
 * `copy` resolves `true` only when the text is on the clipboard, so a caller can
 * show its own "copied" state from the result rather than from the click.
 */
export function useSensitiveCopy() {
  const { t } = useTranslation()
  const { toast } = useToast()

  return useCallback(
    async (text: string, what?: string): Promise<boolean> => {
      try {
        const receipt = await copySensitiveText(text)
        const key = receipt.protection === 'marked' ? 'clipboard.copiedExpiring' : 'clipboard.copiedUnprotected'
        toast(
          t(key, { what: what ?? t('copied.toClipboard'), seconds: receipt.expiresInSecs }),
          'success',
        )
        return true
      } catch {
        toast(t('clipboard.copyFailed'), 'error', { deliberate: true })
        return false
      }
    },
    [t, toast],
  )
}
