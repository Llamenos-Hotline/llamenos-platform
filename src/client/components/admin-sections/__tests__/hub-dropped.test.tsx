/**
 * #3182: the active hub is dropped under an open admin page.
 *
 * The first testing wave does this on purpose (S2 removes a tester from the hub
 * mid-session; S4 resets the deployment). The server then answers a hub read
 * with `HUB_NOT_FOUND`, the API client reports the hub gone, `dropMemberHub`
 * clears the active hub, and `<main key={currentHubId}>` remounts the page with
 * no hub. The recovery sections used to return from `loadData` before leaving
 * the loading state, so they showed "Loading..." forever; the IVR languages
 * section fetched the unscoped route and showed the platform default as if it
 * were the hub's.
 *
 * Nothing here sets the hub by hand: the real `ConfigProvider` resolves it from
 * `GET /hubs`, the real `request()` reads the `HUB_NOT_FOUND` answer, and the
 * remount comes from the same `key={currentHubId}` the root layout uses.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { useEffect, type ReactNode } from 'react'
import { HUB_NOT_FOUND_CODE } from '@protocol/schemas/common'
import { getActiveHub, request, setActiveHub } from '@/lib/api/client'
import { ConfigProvider, useConfig } from '@/lib/config'
import { ToastProvider } from '@/lib/toast'
import { RecoveryGroupSection } from '../recovery-group-section'
import { RecoveryRequestsAdminSection } from '../recovery-requests-section'
import { IvrLanguagesSection } from '../ivr-languages-section'

const HUB = 'hub-gone'
const SESSION_TOKEN_KEY = 'llamenos-session-token'

/** Every path the client asked the server for, with its query string. */
let asked: string[] = []

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/**
 * The server after the hub was deleted: membership still lists it (the client
 * read it before the deletion), and every read addressed to it answers with the
 * `HUB_NOT_FOUND` code.
 */
function serverAfterHubDeleted(input: RequestInfo | URL): Response {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const url = new URL(raw, location.href)
  const path = url.pathname.replace(/^\/api/, '')
  asked.push(path + url.search)
  if (path === '/config') return json({ hotlineName: 'Test Hotline', hotlineNumber: '' })
  if (path === '/hubs') return json({ hubs: [{ id: HUB, name: 'Northside' }] })
  return json({ error: 'Hub not found', code: HUB_NOT_FOUND_CODE }, 404)
}

/** The root layout's shell: membership resolved after sign-in, page keyed by the active hub. */
function Shell({ children }: { children: ReactNode }) {
  const { currentHubId, refreshMemberHubs } = useConfig()
  useEffect(() => {
    void refreshMemberHubs()
  }, [refreshMemberHubs])
  return <main data-testid="main" data-hub={currentHubId ?? ''} key={currentHubId}>{children}</main>
}

function renderPage(section: ReactNode) {
  return render(
    <ToastProvider>
      <ConfigProvider>
        <Shell>{section}</Shell>
      </ConfigProvider>
    </ToastProvider>,
  )
}

beforeEach(() => {
  asked = []
  sessionStorage.setItem(SESSION_TOKEN_KEY, 'test-session')
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => serverAfterHubDeleted(input)))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setActiveHub(null)
  sessionStorage.clear()
  localStorage.clear()
})

describe('admin sections when the active hub is dropped (HUB_NOT_FOUND → dropMemberHub → remount)', () => {
  it('recovery group and recovery requests both say no hub is selected, not "Loading..."', async () => {
    renderPage(
      <>
        <RecoveryGroupSection />
        <RecoveryRequestsAdminSection />
      </>,
    )

    // The hub was active and the sections asked about it…
    await waitFor(() => expect(asked).toContain(`/hubs/${HUB}/recovery-group/candidates`))
    // …the server said it is gone, and the client dropped it and remounted the page.
    await waitFor(() => expect(getActiveHub()).toBeNull())

    await waitFor(() => expect(screen.getAllByTestId('no-active-hub')).toHaveLength(2))
    expect(screen.queryByText('Loading...')).toBeNull()
  })

  it('IVR languages says no hub is selected and never reads the unscoped platform default', async () => {
    renderPage(<IvrLanguagesSection />)

    await waitFor(() => expect(asked).toContain(`/settings/ivr-languages?hubId=${HUB}`))
    // The IVR read is not hub-path scoped, so the drop comes from a hub read the
    // page makes elsewhere (the admin sidebar's simulated-telephony status in the
    // live app). Issue it through the real client.
    await expect(request(`/hubs/${HUB}/simulated-telephony/status`)).rejects.toThrow()
    await waitFor(() => expect(getActiveHub()).toBeNull())

    await waitFor(() => expect(screen.getByTestId('no-active-hub')).toBeTruthy())
    expect(screen.queryByText('Loading...')).toBeNull()
    expect(asked).not.toContain('/settings/ivr-languages')
  })
})
