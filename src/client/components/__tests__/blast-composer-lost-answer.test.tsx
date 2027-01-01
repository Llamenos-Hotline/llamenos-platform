/**
 * A blast create whose answer is lost may have been stored, and a scheduled one
 * will go out (#4327): the composer says so and has the list read again, rather
 * than reporting a plain failure that invites a second copy.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, NetworkError } from '@/lib/api/client'
import { BlastComposer } from '../BlastComposer'

const { createBlast, toast } = vi.hoisted(() => ({ createBlast: vi.fn(), toast: vi.fn() }))
vi.mock('@/lib/api', async () => ({ ...(await import('@/lib/api/client')), createBlast }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast }) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const onOutcomeUnknown = vi.fn()
const onCancel = vi.fn()

function fill() {
  render(<BlastComposer onCreated={vi.fn()} onOutcomeUnknown={onOutcomeUnknown} onCancel={onCancel} />)
  fireEvent.change(screen.getByTestId('blast-name'), { target: { value: 'Update' } })
  fireEvent.change(screen.getByTestId('blast-text'), { target: { value: 'Hello' } })
}

function submit() {
  fill()
  fireEvent.click(screen.getByTestId('blast-send-btn'))
}

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('BlastComposer when the create fails', () => {
  it.each([new NetworkError('dropped'), new ApiError(502, '')])('says the outcome is unknown and re-reads the list: %s', async err => {
    createBlast.mockRejectedValue(err)
    submit()
    await waitFor(() => expect(toast).toHaveBeenCalledWith('blast.outcomeUnknown', 'error'))
    expect(onOutcomeUnknown).toHaveBeenCalledTimes(1)
  })

  it('closes a scheduled blast, which a second try could send twice', async () => {
    createBlast.mockRejectedValue(new NetworkError('dropped'))
    fill()
    fireEvent.change(screen.getByTestId('blast-schedule-input'), { target: { value: '2099-01-01T10:00' } })
    fireEvent.click(screen.getByTestId('blast-schedule-btn'))
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    expect(onOutcomeUnknown).toHaveBeenCalledTimes(1)
  })

  it('keeps a draft, which sends nothing, open to try again', async () => {
    createBlast.mockRejectedValue(new NetworkError('dropped'))
    submit()
    await waitFor(() => expect(onOutcomeUnknown).toHaveBeenCalledTimes(1))
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('reports a refusal as a failure', async () => {
    createBlast.mockRejectedValue(new ApiError(400, ''))
    submit()
    await waitFor(() => expect(toast).toHaveBeenCalledWith('common.error', 'error'))
    expect(onOutcomeUnknown).not.toHaveBeenCalled()
  })
})
