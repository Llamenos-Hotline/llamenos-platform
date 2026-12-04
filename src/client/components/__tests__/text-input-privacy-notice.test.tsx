/**
 * #3217: a one-time, non-modal, screen-reader-reachable notice that OS
 * dictation can send text off the device. Never a trap, never blocks entry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import {
  TextInputPrivacyNotice,
  TEXT_INPUT_NOTICE_DISMISSED_KEY,
} from '../text-input-privacy-notice'

describe('TextInputPrivacyNotice', () => {
  beforeEach(() => localStorage.clear())
  afterEach(cleanup)

  it('shows on first run as a labelled region, not an alert or a dialog', () => {
    render(<TextInputPrivacyNotice />)
    const region = screen.getByRole('region', { name: 'textInputNotice.title' })
    expect(region.textContent).toContain('textInputNotice.desktopMessage')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('does not trap focus or block typing: a field beside it stays editable', () => {
    render(
      <>
        <TextInputPrivacyNotice />
        <textarea aria-label="note" />
      </>,
    )
    const field = screen.getByLabelText('note') as HTMLTextAreaElement
    field.focus()
    fireEvent.change(field, { target: { value: 'hello' } })
    expect(field.value).toBe('hello')
    expect(document.activeElement).toBe(field)
    expect(document.querySelector('[aria-modal="true"]')).toBeNull()
  })

  it('the dismiss control is a labelled button that hides it and remembers', () => {
    const { unmount } = render(<TextInputPrivacyNotice />)
    fireEvent.click(screen.getByRole('button', { name: 'textInputNotice.dismiss' }))
    expect(screen.queryByTestId('text-input-privacy-notice')).toBeNull()
    expect(localStorage.getItem(TEXT_INPUT_NOTICE_DISMISSED_KEY)).toBe('true')
    unmount()
    render(<TextInputPrivacyNotice />)
    expect(screen.queryByTestId('text-input-privacy-notice')).toBeNull()
  })

  it('shows again when the dismissal was never stored', () => {
    render(<TextInputPrivacyNotice />)
    expect(screen.getByTestId('text-input-privacy-notice')).toBeTruthy()
  })
})
