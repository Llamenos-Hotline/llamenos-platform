/**
 * #2192 — the phone field must never reinterpret a national-format number as an
 * international one. The audit selected the field's text and typed `(555) 555-0133`:
 * the library read the digits as an international number and emitted `+5555550133`
 * (Brazil), which the server stored and the hotline then dialled.
 *
 * #3563 — the country a national number is read in is the DEPLOYMENT's
 * (`DEFAULT_PHONE_COUNTRY`, served by `GET /api/config`), for every phone field
 * including the ban form. The field takes it from the real `ConfigProvider`, fed
 * here through the same `getConfig` seam the app uses, so a constant in the
 * field would fail these tests.
 *
 * The value the field emits is what the form submits, so that is what is asserted.
 */
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { isDialablePhone } from '@protocol/schemas/common'

const server = vi.hoisted(() => ({ config: {} as Record<string, unknown> }))

vi.mock('@/lib/api/client', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api/client')>()),
  getConfig: vi.fn(async () => ({ hotlineName: 'Test Hotline', hotlineNumber: '', ...server.config })),
}))

import { getConfig } from '@/lib/api/client'
import { ConfigProvider } from '@/lib/config'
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

/** Render the field under the real ConfigProvider, wait for the config to land, then type. */
async function typeInto(text: string, { dialable = true, config = { defaultPhoneCountry: 'US' } as Record<string, unknown> } = {}) {
  server.config = config
  const emitted: string[] = []
  render(<ConfigProvider><Harness dialable={dialable} onValue={(v) => emitted.push(v)} /></ConfigProvider>)
  await waitFor(() => expect(getConfig).toHaveBeenCalled())
  await act(async () => {}) // let the config the mock returned reach the provider's state
  const input = screen.getByTestId('phone') as HTMLInputElement
  fireEvent.change(input, { target: { value: text } })
  return { emitted, last: () => emitted[emitted.length - 1], input }
}

beforeEach(() => { server.config = {}; vi.mocked(getConfig).mockClear() })
afterEach(cleanup)

describe('PhoneInput on a US deployment (#2192)', () => {
  it('reads a national-format number in the default country, not as another country', async () => {
    const { last } = await typeInto('(212) 555-0133')
    expect(last()).toBe('+12125550133')
  })

  it('reads a bare national number in the default country', async () => {
    const { last } = await typeInto('2125550133')
    expect(last()).toBe('+12125550133')
  })

  it('keeps an explicitly international number as typed', async () => {
    const { last } = await typeInto('+44 20 7946 0123')
    expect(last()).toBe('+442079460123')
  })

  it('shows the calling code the number will be read in', async () => {
    server.config = { defaultPhoneCountry: 'US' }
    render(<ConfigProvider><Harness onValue={() => {}} /></ConfigProvider>)
    await waitFor(() => expect(screen.getByTestId('phone-calling-code').textContent).toBe('+1'))
  })
})

describe('PhoneInput takes its country from the deployment config, never a constant (#3563)', () => {
  it.each([
    ['GB', '020 7946 0123', '+442079460123'],
    ['MX', '55 1234 5678', '+525512345678'],
    ['CO', '321 234 5678', '+573212345678'],
    ['DE', '030 123456', '+4930123456'],
  ])('on a %s deployment, national input %s is read in that country', async (country, typed, expected) => {
    const { last } = await typeInto(typed, { config: { defaultPhoneCountry: country } })
    expect(last()).toBe(expected)
  })

  it('does not read a Colombian 10-digit number as a US one on a CO deployment', async () => {
    // 321 is an assigned US area code (Florida): under a US constant this is a valid, wrong number.
    const { last } = await typeInto('3212345678', { config: { defaultPhoneCountry: 'CO' } })
    expect(last()).toBe('+573212345678')
    expect(last().startsWith('+1')).toBe(false)
  })

  it('shows the configured country\'s calling code', async () => {
    server.config = { defaultPhoneCountry: 'GB' }
    render(<ConfigProvider><Harness onValue={() => {}} /></ConfigProvider>)
    await waitFor(() => expect(screen.getByTestId('phone-calling-code').textContent).toBe('+44'))
  })

  it('assumes no country when the deployment sets none, so national input is not read as a guessed country', async () => {
    const { last } = await typeInto('(212) 555-0133', { config: {} })
    // Read as international, as typed (+212…): it is not turned into a US number.
    expect(last()).toBe('+2125550133')
  })

  it('ignores a configured value that is not a country', async () => {
    const { last } = await typeInto('(212) 555-0133', { config: { defaultPhoneCountry: 'ZZ' } })
    expect(last()).toBe('+2125550133')
  })
})

// The ban list shares the field and `isValidE164` but must NOT inherit the
// invite's dialability rule: the spoofed and malformed caller IDs an admin needs
// to ban are exactly the numbers a carrier cannot route. What it DOES share is
// the interpretation (#3563): national input is the deployment's, so
// `(212) 555-0133` bans the `+12125550133` the caller rings from.
describe('PhoneInput without `dialable` (the ban list)', () => {
  it('reads national input in the default country: (212) 555-0133 is +12125550133', async () => {
    const { last } = await typeInto('(212) 555-0133', { dialable: false })
    expect(last()).toBe('+12125550133')
    expect(isValidE164(last())).toBe(true)
  })

  it('reads national input in a non-US deployment\'s country', async () => {
    const { last } = await typeInto('020 7946 0123', { dialable: false, config: { defaultPhoneCountry: 'GB' } })
    expect(last()).toBe('+442079460123')
  })

  it('still lets an admin name an unroutable, shape-valid number by typing its +', async () => {
    const { last } = await typeInto('+9995550133', { dialable: false })
    expect(last()).toBe('+9995550133')
    expect(isValidE164(last())).toBe(true)
    expect(isDialablePhone(last())).toBe(false)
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
