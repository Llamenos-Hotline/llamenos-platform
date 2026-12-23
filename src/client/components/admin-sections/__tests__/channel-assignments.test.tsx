/**
 * The instance administrator's channel and number assignment screen (#3954):
 * an unassigned channel is shown as one whose messages are refused, assigning it
 * writes what was chosen, and a refusal from the server is shown, not swallowed.
 *
 * The real API client talks to a stand-in server that keeps the assignments the
 * way the real one answers them, so what is asserted is the request on the wire
 * and what the screen shows after the answer.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ChannelAssignmentsResponse } from '@protocol/schemas/provider-setup'
import { ToastProvider } from '@/lib/toast'
import { ChannelAssignmentsSection } from '../channel-assignments-section'

const HUBS = [
  { id: 'hub-a', name: 'Northside' },
  { id: 'hub-b', name: 'Southside' },
]

let state: ChannelAssignmentsResponse
let writes: Array<{ path: string; body: unknown }>
let refuseNext: { status: number; error: string } | null

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** What the server answers: the list after a change, or a refusal. */
function server(input: RequestInfo | URL, init: RequestInit = {}): Response {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href)
  const path = url.pathname.replace(/^\/api/, '')
  const method = (init.method ?? 'GET').toUpperCase()
  if (method === 'GET' && path === '/hubs') return json({ hubs: HUBS })
  if (method === 'GET' && path === '/provider-setup/channel-assignments') return json(state)
  if (method === 'PUT') {
    const body = JSON.parse(String(init.body)) as { channel?: string; number?: string; hubId: string | null }
    writes.push({ path, body })
    if (refuseNext) {
      const { status, error } = refuseNext
      refuseNext = null
      return json({ error }, status)
    }
    if (path === '/provider-setup/channel-assignments') {
      state = {
        ...state,
        channels: state.channels.map((c) =>
          c.channel === body.channel ? { ...c, hubId: body.hubId, status: body.hubId ? 'assigned' : 'unassigned' } : c),
      }
    } else if (path === '/provider-setup/number-assignments') {
      const others = state.numbers.filter((n) => n.number !== body.number)
      state = { ...state, numbers: body.hubId ? [...others, { number: body.number!, hubId: body.hubId, source: 'declared', status: 'assigned' }] : others }
    }
    return json(state)
  }
  return json({ error: 'unexpected' }, 404)
}

beforeEach(() => {
  writes = []
  refuseNext = null
  state = {
    channels: [
      { channel: 'telegram', identity: 'hotline_bot', hubId: null, status: 'unassigned' },
      { channel: 'rcs', identity: 'agent-7', hubId: 'hub-a', status: 'assigned' },
    ],
    numbers: [{ number: '+15550100001', hubId: 'hub-a', source: 'declared', status: 'assigned' }],
    activeHubIds: ['hub-a', 'hub-b'],
  }
  sessionStorage.setItem('llamenos-session-token', 'test-session')
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => server(input, init)))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

const renderSection = () => render(<ToastProvider><ChannelAssignmentsSection /></ToastProvider>)

describe('channel assignments', () => {
  it('shows a channel no hub has been given as unassigned, with why it matters, and an assigned one with its hub', async () => {
    renderSection()
    const telegram = await screen.findByTestId('channel-assignment-row-telegram')
    expect(telegram.getAttribute('data-status')).toBe('unassigned')
    expect(screen.getByTestId('channel-assignment-warning-telegram')).toBeTruthy()
    expect(screen.getByText('hotline_bot')).toBeTruthy()

    const rcs = screen.getByTestId('channel-assignment-row-rcs')
    expect(rcs.getAttribute('data-status')).toBe('assigned')
    expect(screen.queryByTestId('channel-assignment-warning-rcs')).toBeNull()
    expect((screen.getByTestId('channel-assignment-select-rcs') as HTMLSelectElement).value).toBe('hub-a')
  })

  // #3954: an archived hub keeps what it held, and its deliveries are refused until
  // the channel or number is given to an active hub. The screen must say so.
  it('shows a channel and a number held by an archived hub as refused, naming the hub, and moves them to an active one', async () => {
    state = {
      ...state,
      channels: [{ channel: 'telegram', identity: 'hotline_bot', hubId: 'hub-gone', status: 'archived-hub' }],
      numbers: [{ number: '+15550100009', hubId: 'hub-gone', source: 'provisioned', status: 'archived-hub' }],
    }
    renderSection()
    const telegram = await screen.findByTestId('channel-assignment-row-telegram')
    expect(telegram.getAttribute('data-status')).toBe('archived-hub')
    expect(screen.getByTestId('channel-assignment-warning-telegram')).toBeTruthy()
    const select = screen.getByTestId('channel-assignment-select-telegram') as HTMLSelectElement
    expect(select.value).toBe('hub-gone')
    expect([...select.options].map((o) => o.value)).toEqual(['', 'hub-gone', 'hub-a', 'hub-b'])
    expect(screen.getByTestId('number-assignment-row-+15550100009').getAttribute('data-status')).toBe('archived-hub')
    expect(screen.getByTestId('number-assignment-warning-+15550100009')).toBeTruthy()

    fireEvent.change(select, { target: { value: 'hub-a' } })
    await waitFor(() => expect(screen.getByTestId('channel-assignment-row-telegram').getAttribute('data-status')).toBe('assigned'))
    expect(writes).toEqual([{ path: '/provider-setup/channel-assignments', body: { channel: 'telegram', hubId: 'hub-a' } }])
    expect(screen.queryByTestId('channel-assignment-warning-telegram')).toBeNull()
  })

  // A channel reaching a hub that has switched it off is refused (403), and a number only
  // its hub's own provider account reaches routes nothing the deployment delivers: the
  // screen must say both, never show either as working.
  it("shows a channel its hub has switched off, and a number only its hub's own account reaches, with why", async () => {
    state = {
      ...state,
      channels: [{ channel: 'telegram', identity: 'hotline_bot', hubId: 'hub-b', status: 'switched-off' }],
      numbers: [{ number: '+15550100010', hubId: 'hub-a', source: 'provisioned', status: 'hub-account' }],
    }
    renderSection()
    const telegram = await screen.findByTestId('channel-assignment-row-telegram')
    expect(telegram.getAttribute('data-status')).toBe('switched-off')
    expect(screen.getByTestId('channel-assignment-warning-telegram')).toBeTruthy()
    expect((screen.getByTestId('channel-assignment-select-telegram') as HTMLSelectElement).value).toBe('hub-b')

    expect(screen.getByTestId('number-assignment-row-+15550100010').getAttribute('data-status')).toBe('hub-account')
    expect(screen.getByTestId('number-assignment-status-+15550100010')).toBeTruthy()
    expect(screen.getByTestId('number-assignment-warning-+15550100010')).toBeTruthy()

    // Confirming it for the hub that holds it makes it the deployment's.
    fireEvent.click(screen.getByTestId('number-assignment-confirm-+15550100010'))
    await waitFor(() => expect(screen.getByTestId('number-assignment-row-+15550100010').getAttribute('data-status')).toBe('assigned'))
    expect(writes).toEqual([{ path: '/provider-setup/number-assignments', body: { number: '+15550100010', hubId: 'hub-a' } }])
    expect(screen.queryByTestId('number-assignment-warning-+15550100010')).toBeNull()
    expect(screen.queryByTestId('number-assignment-confirm-+15550100010')).toBeNull()
  })

  it('offers only active hubs and gives the channel to the one chosen', async () => {
    renderSection()
    const select = (await screen.findByTestId('channel-assignment-select-telegram')) as HTMLSelectElement
    expect([...select.options].map((o) => o.value)).toEqual(['', 'hub-a', 'hub-b'])

    fireEvent.change(select, { target: { value: 'hub-b' } })

    await waitFor(() => expect(screen.getByTestId('channel-assignment-row-telegram').getAttribute('data-status')).toBe('assigned'))
    expect(writes).toEqual([{ path: '/provider-setup/channel-assignments', body: { channel: 'telegram', hubId: 'hub-b' } }])
    expect(screen.queryByTestId('channel-assignment-warning-telegram')).toBeNull()
  })

  it('releases a channel when "Unassigned" is chosen, and shows it as refused again', async () => {
    renderSection()
    fireEvent.change(await screen.findByTestId('channel-assignment-select-rcs'), { target: { value: '' } })

    await waitFor(() => expect(screen.getByTestId('channel-assignment-row-rcs').getAttribute('data-status')).toBe('unassigned'))
    expect(writes).toEqual([{ path: '/provider-setup/channel-assignments', body: { channel: 'rcs', hubId: null } }])
    expect(screen.getByTestId('channel-assignment-warning-rcs')).toBeTruthy()
  })

  it('gives a typed receiving number to a hub, and moves a listed one', async () => {
    renderSection()
    fireEvent.change(await screen.findByTestId('number-assignment-input'), { target: { value: ' +15550100002 ' } })
    expect((screen.getByTestId('number-assignment-add') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId('number-assignment-hub'), { target: { value: 'hub-b' } })
    fireEvent.click(screen.getByTestId('number-assignment-add'))

    await screen.findByTestId('number-assignment-row-+15550100002')
    expect(writes[0]).toEqual({ path: '/provider-setup/number-assignments', body: { number: '+15550100002', hubId: 'hub-b' } })

    fireEvent.change(screen.getByTestId('number-assignment-select-+15550100001'), { target: { value: 'hub-b' } })
    await waitFor(() => expect(writes).toHaveLength(2))
    expect(writes[1]).toEqual({ path: '/provider-setup/number-assignments', body: { number: '+15550100001', hubId: 'hub-b' } })
  })

  it('keeps the list as it was and says so when the server refuses', async () => {
    renderSection()
    refuseNext = { status: 409, error: 'The telegram channel is archived' }
    fireEvent.change(await screen.findByTestId('channel-assignment-select-telegram'), { target: { value: 'hub-a' } })

    await waitFor(() => expect(writes).toHaveLength(1))
    await screen.findByText(/The telegram channel is archived/)
    expect(screen.getByTestId('channel-assignment-row-telegram').getAttribute('data-status')).toBe('unassigned')
  })
})
