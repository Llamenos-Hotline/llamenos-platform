/**
 * #4353: a write the server refuses is shown until its author retries or
 * dismisses it. The queue under test is the real one; the network is a stub.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OfflineQueue } from '@/lib/offline-queue'

const state = vi.hoisted(() => ({ queue: null as unknown as import('@/lib/offline-queue').OfflineQueue }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { code?: string }) => (values?.code ? `${key}:${values.code}` : key) }),
}))
vi.mock('@/lib/api', () => ({ getAuthHeadersForReplay: async () => ({}) }))
vi.mock('@/lib/offline-queue', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/offline-queue')>()
  return { ...actual, get offlineQueue() { return state.queue } }
})

import { OfflineBanner } from '../offline-banner'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(async () => {
  vi.stubGlobal('fetch', fetchMock)
  state.queue = new OfflineQueue({
    sealer: { seal: async json => btoa(json), open: async sealed => atob(sealed) },
    identity: () => 'owner-pubkey',
  })
  await state.queue.enqueue('/notes', 'POST', '{"encryptedContent":"keep-me"}')
  fetchMock.mockResolvedValueOnce(new Response('{"error":"SERVER ENGLISH","code":"note_conflict"}', { status: 409 }))
  render(<OfflineBanner />)
  await act(async () => { await state.queue.replay(async () => ({})) })
})

afterEach(() => {
  cleanup()
  state.queue.destroy()
  localStorage.clear()
  fetchMock.mockReset()
  vi.unstubAllGlobals()
})

describe('OfflineBanner when the server refused a queued write', () => {
  it('shows what was refused and why, not as waiting to sync and not in the server\'s words', () => {
    expect(screen.getByTestId('offline-refused').textContent).toContain('notes.title')
    expect(screen.getByTestId('offline-refused-reason').textContent).toBe('offline.refusedCode:note_conflict')
    expect(screen.queryByText(/SERVER ENGLISH/)).toBeNull()
    expect(screen.queryByTestId('offline-banner')).toBeNull()
  })

  it('discards it only when dismissed', async () => {
    fireEvent.click(screen.getByTestId('offline-refused-dismiss'))
    await waitFor(() => expect(screen.queryByTestId('offline-refused')).toBeNull())
    expect(state.queue.getQueue()).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('sends the same content again on retry', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 201 }))
    fireEvent.click(screen.getByTestId('offline-refused-retry'))
    await waitFor(() => expect(state.queue.getQueue()).toEqual([]))
    expect((fetchMock.mock.calls[1][1] as RequestInit).body).toBe('{"encryptedContent":"keep-me"}')
    expect(screen.queryByTestId('offline-refused')).toBeNull()
  })
})
