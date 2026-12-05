/**
 * #2192 — the phone field must never reinterpret a national-format number as an
 * international one. The audit selected the field's text and typed `(555) 555-0133`:
 * the library read the digits as an international number and emitted `+5555550133`
 * (Brazil), which the server stored and the hotline then dialled.
 *
 * The value the field emits is what the form submits, so that is what is asserted.
 */
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { PhoneInput, isValidE164 } from '../phone-input'

function Harness({ onValue }: { onValue: (v: string) => void }) {
  const [value, setValue] = useState('')
  return (
    <PhoneInput
      testId="phone"
      value={value}
      onChange={(v) => { setValue(v); onValue(v) }}
    />
  )
}

function typeInto(text: string) {
  const emitted: string[] = []
  render(<Harness onValue={(v) => emitted.push(v)} />)
  const input = screen.getByTestId('phone') as HTMLInputElement
  fireEvent.change(input, { target: { value: text } })
  return { emitted, last: () => emitted[emitted.length - 1] }
}

describe('PhoneInput (#2192)', () => {
  afterEach(cleanup)

  it('reads a national-format number in the selected country, not as another country', () => {
    const { last } = typeInto('(212) 555-0133')
    expect(last()).toBe('+12125550133')
  })

  it('reads a bare national number in the selected country', () => {
    const { last } = typeInto('2125550133')
    expect(last()).toBe('+12125550133')
  })

  it('keeps an explicitly international number as typed', () => {
    const { last } = typeInto('+44 20 7946 0123')
    expect(last()).toBe('+442079460123')
  })

  it('shows the calling code the number will be read in', () => {
    render(<Harness onValue={() => {}} />)
    expect(screen.getByTestId('phone-calling-code').textContent).toBe('+1')
  })
})

describe('isValidE164 (the submit guard)', () => {
  it('refuses what the old field produced from national input', () => {
    expect(isValidE164('+55 55 5501 33')).toBe(false)
    expect(isValidE164('+5555')).toBe(false)
  })
  it('accepts a dialable number', () => {
    expect(isValidE164('+12125550133')).toBe(true)
  })
})
