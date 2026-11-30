import type { InputHTMLAttributes } from 'react'

/**
 * Attributes every text-entry element carries (#3217, desktop half of #3168).
 *
 * Decrypted notes, messages and PII are typed into these fields. A webview
 * spellchecker, an OS autocorrect or a cloud suggestion service must not see
 * them, so each of the three is turned off. The shared `Input` and `Textarea`
 * primitives spread this AFTER the caller's props: a call site cannot switch
 * one back on, and a new field inherits all three without remembering to.
 *
 * `autoCorrect` is a WebKit attribute that React types as a plain string.
 * Screen readers and assistive input are unaffected: none of these attributes
 * touches the accessibility tree or blocks text entry.
 */
export const TEXT_INPUT_PRIVACY_PROPS = {
  spellCheck: false,
  autoComplete: 'off',
  autoCorrect: 'off',
} as const satisfies Pick<
  InputHTMLAttributes<HTMLInputElement>,
  'spellCheck' | 'autoComplete' | 'autoCorrect'
>
