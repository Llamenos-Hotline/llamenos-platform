/**
 * Clocking out marks the clock-in gone in the cache BEFORE the server answers, so the
 * heartbeat loop (which beats every hub the cache says is clocked in) cannot send a
 * beat for a clock-in that is ending: the server deletes the row first, and a beat
 * that lands in the gap is refused with a 404 (#4057).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { ShiftStatus } from '@protocol/schemas'

let settleClockOut: (outcome: 'ok' | 'fail') => void = () => {}

vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    getActiveHub: () => 'hub-A',
    clockOut: () => new Promise((resolve, reject) => {
      settleClockOut = outcome => (outcome === 'ok' ? resolve({ ok: true }) : reject(new Error('refused')))
    }),
  }
})

import { shiftKeys, useClockOut } from './shifts'

const clockedIn: ShiftStatus = { onShift: true, clockedIn: true, clockedInAt: '2026-12-24T00:00:00.000Z', currentShift: null, nextShift: null }
const key = [...shiftKeys.myStatus(), 'hub-A']

let queryClient: QueryClient
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
)

beforeEach(() => {
  queryClient = new QueryClient()
  queryClient.setQueryData(key, clockedIn)
})

describe('useClockOut', () => {
  it('shows the active hub clocked out while the request is still in flight', async () => {
    const { result } = renderHook(() => useClockOut(), { wrapper })
    act(() => { result.current.mutate() })
    await waitFor(() => expect(queryClient.getQueryData<ShiftStatus>(key)?.clockedIn).toBe(false))
    expect(result.current.isPending).toBe(true)
    await act(async () => { settleClockOut('ok') })
  })

  it('puts the clock-in back when the server refuses the clock-out', async () => {
    const { result } = renderHook(() => useClockOut(), { wrapper })
    act(() => { result.current.mutate() })
    await waitFor(() => expect(queryClient.getQueryData<ShiftStatus>(key)?.clockedIn).toBe(false))
    await act(async () => { settleClockOut('fail') })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(queryClient.getQueryData<ShiftStatus>(key)).toEqual(clockedIn)
  })
})
