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
import en from '../../../../packages/i18n/locales/en.json'

const server = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  /** `getConfig` answers when this settles. A test holds it to mount the field first. */
  gate: Promise.resolve() as Promise<void>,
}))

vi.mock('@/lib/api/client', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api/client')>()),
  getConfig: vi.fn(async () => {
    await server.gate
    return { hotlineName: 'Test Hotline', hotlineNumber: '', ...server.config }
  }),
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

/**
 * Render the field while `GET /api/config` is still in flight, as it is for any
 * field on the first screen after boot: nothing holds rendering back for it.
 */
function mountBeforeConfig(config: Record<string, unknown>) {
  server.config = config
  let respond = () => {}
  server.gate = new Promise<void>((resolve) => { respond = resolve })
  const emitted: string[] = []
  render(<ConfigProvider><Harness onValue={(v) => emitted.push(v)} /></ConfigProvider>)
  const input = screen.getByTestId('phone') as HTMLInputElement
  return {
    emitted,
    input,
    type: (text: string) => fireEvent.change(input, { target: { value: text } }),
    /** Answer the pending request and wait until the provider has applied it. */
    configArrives: () => act(async () => {
      respond()
      await vi.mocked(getConfig).mock.results[0]?.value
    }),
  }
}

/** Choose a country in the selector, as a user does. */
async function pickCountry(name: string) {
  fireEvent.click(screen.getByRole('button'))
  // The visible label, not a role query: that computes an accessible name for each of the ~245
  // options. `selector` skips the flag's <title>, which carries the same country name.
  fireEvent.click(await screen.findByText(name, { selector: 'span' }))
}

beforeEach(() => { server.config = {}; server.gate = Promise.resolve(); vi.mocked(getConfig).mockClear() })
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

})

// The field can mount before the config answers. The library applies a late
// `defaultCountry` to its own state and reports the change from
// `componentDidUpdate`; the wrapper's `country` must follow, or the field would
// show the country's calling code while refusing the national input it asks for.
describe('PhoneInput mounted before GET /api/config answers (#3563)', () => {
  it('reads national input in the configured country once the config arrives', async () => {
    const field = mountBeforeConfig({ defaultPhoneCountry: 'GB' })
    expect(screen.queryByTestId('phone-calling-code')).toBeNull()
    await field.configArrives()
    expect(screen.getByTestId('phone-calling-code').textContent).toBe('+44')
    field.type('020 7946 0123')
    expect(field.emitted[field.emitted.length - 1]).toBe('+442079460123')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('accepts national input it had refused while the config was in flight', async () => {
    const field = mountBeforeConfig({ defaultPhoneCountry: 'GB' })
    field.type('020 7946 0123')
    expect(field.emitted).toEqual([])
    expect(screen.getByRole('alert').textContent).toBe(en.phone.countryCodeRequired)
    await field.configArrives()
    expect(screen.queryByRole('alert')).toBeNull()
    field.type('020 7946 0123')
    expect(field.emitted[field.emitted.length - 1]).toBe('+442079460123')
  })

  it('keeps a country the user picked before the config arrived', async () => {
    const field = mountBeforeConfig({ defaultPhoneCountry: 'GB' })
    await pickCountry('France')
    await field.configArrives()
    expect(screen.getByTestId('phone-calling-code').textContent).toBe('+33')
    field.type('01 23 45 67 89')
    expect(field.emitted[field.emitted.length - 1]).toBe('+33123456789')
  })

  it('still refuses national input when the late config sets no country', async () => {
    const field = mountBeforeConfig({})
    await field.configArrives()
    field.type('(555) 555-0133')
    expect(field.emitted).toEqual([])
    expect(field.input.value).toBe('')
    expect(screen.queryByTestId('phone-calling-code')).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(en.phone.countryCodeRequired)
  })
})

// A deployment that sets no country (or one that is not a country) has nothing to
// read national digits in. The library's own answer is to prefix `+` and read
// them as another country's — `(555) 555-0133` as `+5555550133`, Brazil (#2192)
// — so the field takes no number until it names its country, by `+` or by the
// selector.
describe.each([
  ['sets no country', {}],
  ['configures a value that is not a country', { defaultPhoneCountry: 'ZZ' }],
])('PhoneInput on a deployment that %s (#3563)', (_name, config) => {
  it.each([true, false])('takes no number from national input (dialable: %s)', async (dialable) => {
    const { emitted, input } = await typeInto('(555) 555-0133', { dialable, config })
    expect(emitted).toEqual([])
    expect(input.value).toBe('')
    expect(screen.getByRole('alert').textContent).toBe(en.phone.countryCodeRequired)
  })

  it('does not turn the first typed digit into a country calling code', async () => {
    const { emitted, input } = await typeInto('2', { config })
    expect(emitted).toEqual([])
    expect(input.value).toBe('')
  })

  it('reads a number typed with its + and country code, and drops the warning', async () => {
    const { last, input } = await typeInto('2', { config })
    fireEvent.change(input, { target: { value: '+44 20 7946 0123' } })
    expect(last()).toBe('+442079460123')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reads national input in a country picked from the selector', async () => {
    const { emitted, input } = await typeInto('2', { config })
    expect(emitted).toEqual([])
    await pickCountry('United Kingdom')
    fireEvent.change(input, { target: { value: '020 7946 0123' } })
    expect(emitted[emitted.length - 1]).toBe('+442079460123')
  })

  it('says what it needs before anything is typed', async () => {
    server.config = config
    render(<ConfigProvider><Harness onValue={() => {}} /></ConfigProvider>)
    await waitFor(() => expect(screen.getByText(en.phone.countryCodeRequired)).toBeTruthy())
    expect(screen.queryByTestId('phone-calling-code')).toBeNull()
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
