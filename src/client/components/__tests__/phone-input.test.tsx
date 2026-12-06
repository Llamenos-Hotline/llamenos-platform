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
import { isDialablePhone } from '@protocol/schemas/common'
import { PhoneInput, isValidE164 } from '../phone-input'

function Harness({ onValue, dialable = true }: { onValue: (v: string) => void; dialable?: boolean }) {
  const [value, setValue] = useState('')
  return (
    <PhoneInput
      testId="phone"
      dialable={dialable}
      value={value}
      onChange={(v) => { setValue(v); onValue(v) }}
    />
  )
}

function typeInto(text: string, dialable = true) {
  const emitted: string[] = []
  render(<Harness dialable={dialable} onValue={(v) => emitted.push(v)} />)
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

// The ban list shares the field and `isValidE164` but must NOT inherit the
// invite's dialability rule: the spoofed and malformed caller IDs an admin needs
// to ban are exactly the numbers a carrier cannot route.
describe('PhoneInput without `dialable` (the ban list) keeps its behaviour', () => {
  afterEach(cleanup)

  it('reads a number as international, as it always has', () => {
    const { last } = typeInto('(212) 555-0133', false)
    expect(last()).toBe('+2125550133')
  })

  it('does not show a calling code', () => {
    render(<Harness dialable={false} onValue={() => {}} />)
    expect(screen.queryByTestId('phone-calling-code')).toBeNull()
  })
})

describe('isValidE164 (E.164 shape — the ban form\'s submit guard)', () => {
  it('refuses what is not E.164 shaped', () => {
    expect(isValidE164('+55 55 5501 33')).toBe(false)
    expect(isValidE164('+5555')).toBe(false)
    expect(isValidE164('5555550133')).toBe(false)
  })
  it('accepts a number of E.164 shape', () => {
    expect(isValidE164('+12125550133')).toBe(true)
  })
  it('accepts a shape-valid number no carrier can route, which a ban must be able to name', () => {
    expect(isDialablePhone('+9995550133')).toBe(false)
    expect(isValidE164('+9995550133')).toBe(true)
  })
})
