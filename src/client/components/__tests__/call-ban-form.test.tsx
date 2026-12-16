/**
 * #3697 — banning a live, abusive caller must never depend on sealing the reason.
 *
 * The reason is sealed to the call's hub's admin readers before the request leaves the device. When
 * those readers cannot be resolved (a hub with no admin reader, a chain this device will not seal
 * to, a reader list that does not load) the form used to fail the WHOLE action: no ban and no
 * hang-up, a generic error, and the text cleared. Now the caller is banned and hung up without the
 * reason, the text stays in the form, and the volunteer is told it can be added later.
 *
 * Reader resolution is forced to fail at its source (`hubAdminReaders`); everything downstream of
 * it — `sealBanReason`, `banCallerAndHangUp`, the form — is the real code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const readers = vi.hoisted(() => ({ hubAdminReaders: vi.fn() }))
const api = vi.hoisted(() => ({ banAndHangup: vi.fn(async () => ({ banned: true, hungUp: true })) }))
const sealed = vi.hoisted(() => ({ sealBanReasonText: vi.fn(async () => ({ encryptedContent: 'sealed', readerEnvelopes: [] })) }))

vi.mock('@/lib/admin-recipient', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/admin-recipient')>()),
  hubAdminReaders: readers.hubAdminReaders,
}))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api')>()),
  banAndHangup: api.banAndHangup,
}))
vi.mock('@/lib/platform', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/platform')>()),
  sealBanReasonText: sealed.sealBanReasonText,
}))

import { NoAdminReaderError } from '@/lib/admin-recipient'
import { banCallerAndHangUp } from '@/lib/call-ban'
import { CallBanForm } from '../call-ban-form'

const CALL = { id: 'call-1', hubId: 'hub-1' }
const REASON = 'threatened the volunteer'

function renderForm(onClose = vi.fn()) {
  render(<CallBanForm onBan={reason => banCallerAndHangUp(CALL, reason)} onClose={onClose} />)
  return { onClose, input: screen.getByTestId('ban-reason-input') as HTMLInputElement }
}

async function confirm(input: HTMLInputElement, text: string) {
  fireEvent.change(input, { target: { value: text } })
  fireEvent.click(screen.getByTestId('ban-confirm-btn'))
}

beforeEach(() => {
  readers.hubAdminReaders.mockReset()
  api.banAndHangup.mockClear()
  sealed.sealBanReasonText.mockClear()
})
afterEach(cleanup)

describe('ban and hang up when the reason cannot be sealed (#3697)', () => {
  const failures: Record<string, () => Error> = {
    'the hub has no admin reader': () => new NoAdminReaderError('hub-1'),
    'the hub chain is not verified': () => new Error('hub chain unchecked'),
    'the reader list does not load': () => new Error('network down'),
  }

  for (const [name, failure] of Object.entries(failures)) {
    it(`still bans and hangs up, keeps the text and says so when ${name}`, async () => {
      readers.hubAdminReaders.mockRejectedValue(failure())
      const { onClose, input } = renderForm()

      await confirm(input, REASON)

      // The safety action went through — without a reason.
      await waitFor(() => expect(api.banAndHangup).toHaveBeenCalledTimes(1))
      expect(api.banAndHangup).toHaveBeenCalledWith(CALL.id, CALL.hubId, undefined)
      expect(sealed.sealBanReasonText).not.toHaveBeenCalled()

      // The volunteer's text is still in the form, with the notice, and the form did not close.
      await screen.findByTestId('ban-reason-unsaved')
      expect(screen.getByTestId('ban-reason-unsaved').textContent).toMatch(/could not be saved securely/)
      expect((screen.getByTestId('ban-reason-input') as HTMLInputElement).value).toBe(REASON)
      expect(onClose).not.toHaveBeenCalled()
    })
  }

  it('sends the sealed reason and closes the form when the readers resolve', async () => {
    readers.hubAdminReaders.mockResolvedValue(['a'.repeat(64)])
    const { onClose, input } = renderForm()

    await confirm(input, REASON)

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(api.banAndHangup).toHaveBeenCalledWith(CALL.id, CALL.hubId, { encryptedContent: 'sealed', envelopes: [] })
    expect(screen.queryByTestId('ban-reason-unsaved')).toBeNull()
  })

  it('a ban with no reason never asks for readers and closes the form', async () => {
    const { onClose, input } = renderForm()

    await confirm(input, '   ')

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(readers.hubAdminReaders).not.toHaveBeenCalled()
    expect(api.banAndHangup).toHaveBeenCalledWith(CALL.id, CALL.hubId, undefined)
  })

  it('a ban the server refuses outright keeps the text and does not claim the reason was the problem', async () => {
    readers.hubAdminReaders.mockResolvedValue(['a'.repeat(64)])
    api.banAndHangup.mockRejectedValueOnce(new Error('503'))
    const { onClose, input } = renderForm()

    await confirm(input, REASON)

    await waitFor(() => expect(api.banAndHangup).toHaveBeenCalledTimes(1))
    await waitFor(() => expect((screen.getByTestId('ban-confirm-btn') as HTMLButtonElement).disabled).toBe(false))
    expect((screen.getByTestId('ban-reason-input') as HTMLInputElement).value).toBe(REASON)
    expect(screen.queryByTestId('ban-reason-unsaved')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })
})
