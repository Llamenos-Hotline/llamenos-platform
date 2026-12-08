/**
 * #3563 — the ban form reads a national-format number the way the dialable field
 * does (#2192): in the deployment's default country. Before, it read the digits
 * as international, so `(212) 555-0133` was banned as `+2125550133` while the
 * caller rang from `+12125550133` — and because a ban list never shows digits,
 * the admin could not tell. Validation stays shape-only; interpretation is shared.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const server = vi.hoisted(() => ({ config: {} as Record<string, unknown> }))
const addBan = vi.hoisted(() => vi.fn(async () => ({
  ban: { phoneHash: 'h', encryptedReason: null, bannedBy: 'admin', bannedAt: '2026-01-01T00:00:00.000Z' },
})))
// The reason is sealed before it leaves the device (#2191). Sealing itself is the crate's and
// `lib/ban-reason`'s concern; here it only has to stand in, so the request can be checked to
// carry the sealed reason and never the text the admin typed.
const SEALED = vi.hoisted(() => ({ encryptedContent: 'sealed-reason', envelopes: [] }))
const sealBanReason = vi.hoisted(() => vi.fn(async (_text: string, _hubId: string | null) => SEALED))

vi.mock('@/lib/api/client', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api/client')>()),
  getConfig: vi.fn(async () => ({ hotlineName: 'Test Hotline', hotlineNumber: '', ...server.config })),
}))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api')>()),
  addBan,
}))
vi.mock('@/lib/ban-reason', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/ban-reason')>()),
  sealBanReason,
}))

import { getConfig } from '@/lib/api/client'
import { ConfigProvider } from '@/lib/config'
import { AddBanForm } from '../../routes/bans'

/** Fill the ban form the way an admin does, from the field's own text, and submit. */
async function submitBan(typed: string, config: Record<string, unknown>) {
  server.config = config
  render(<ConfigProvider><AddBanForm onAdded={() => {}} onCancel={() => {}} /></ConfigProvider>)
  await waitFor(() => expect(getConfig).toHaveBeenCalled())
  await act(async () => {})
  const phone = document.getElementById('ban-phone') as HTMLInputElement
  fireEvent.change(phone, { target: { value: typed } })
  fireEvent.change(document.getElementById('ban-reason') as HTMLInputElement, { target: { value: 'harassment' } })
  fireEvent.submit(screen.getByTestId('ban-form'))
}

beforeEach(() => { addBan.mockClear(); sealBanReason.mockClear(); vi.mocked(getConfig).mockClear() })
afterEach(cleanup)

describe('the ban form reads national input in the deployment\'s country (#3563)', () => {
  it('(212) 555-0133 on a US deployment bans +12125550133', async () => {
    await submitBan('(212) 555-0133', { defaultPhoneCountry: 'US' })
    await waitFor(() => expect(addBan).toHaveBeenCalledTimes(1))
    expect(addBan).toHaveBeenCalledWith({ phone: '+12125550133', encryptedReason: SEALED })
    expect(sealBanReason.mock.calls.map(([text]) => text)).toEqual(['harassment'])
  })

  it('national input on a GB deployment bans the +44 number', async () => {
    await submitBan('020 7946 0123', { defaultPhoneCountry: 'GB' })
    await waitFor(() => expect(addBan).toHaveBeenCalledTimes(1))
    expect(addBan).toHaveBeenCalledWith({ phone: '+442079460123', encryptedReason: SEALED })
    expect(sealBanReason.mock.calls.map(([text]) => text)).toEqual(['harassment'])
  })

  it('still bans an unroutable shape-valid number typed with its +', async () => {
    await submitBan('+9995550133', { defaultPhoneCountry: 'US' })
    await waitFor(() => expect(addBan).toHaveBeenCalledTimes(1))
    expect(addBan).toHaveBeenCalledWith({ phone: '+9995550133', encryptedReason: SEALED })
    expect(sealBanReason.mock.calls.map(([text]) => text)).toEqual(['harassment'])
  })

  it('refuses what is not E.164-shaped rather than banning something else', async () => {
    await submitBan('55', { defaultPhoneCountry: 'US' })
    await act(async () => {})
    expect(addBan).not.toHaveBeenCalled()
  })

  it('bans nothing from national input when the deployment sets no country', async () => {
    await submitBan('(555) 555-0133', {})
    await act(async () => {})
    expect(addBan).not.toHaveBeenCalled()
  })
})
