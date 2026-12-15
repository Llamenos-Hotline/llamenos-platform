/**
 * The desktop heartbeat sender against the real backend (#1142).
 *
 * The server stops ringing a clock-in whose heartbeat goes quiet, so the sender must
 * (a) keep a clock-in alive and (b) not nag hubs the user holds no clock-in in: a
 * heartbeat to such a hub is a 404, which Chromium logs as a console error on every
 * tick for as long as the app is open. These specs run the real client against the
 * real routes — nothing here is mocked, so neither half can be silenced.
 */
import { test, expect } from './console-guard'
import { loginAsVolunteer, useScenarioHub, TestIds, Timeouts } from './helpers'
import { createBrowserVolunteerViaApi, createHubViaApi } from './api-helpers'

const isHeartbeat = (url: string, hubId: string) => url.endsWith(`/api/hubs/${hubId}/shifts/heartbeat`)
const isMyStatus = (url: string, hubId: string) => url.endsWith(`/api/hubs/${hubId}/shifts/my-status`)

test.describe('Shift heartbeat sender', () => {
  test('a user who is not clocked in sends no heartbeat', async ({ page, request }) => {
    const heartbeats: string[] = []
    const statusReads: string[] = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/shifts/heartbeat')) heartbeats.push(req.url())
    })
    page.on('response', (res) => {
      if (res.request().method() === 'GET' && res.url().includes('/shifts/my-status')) statusReads.push(res.url())
    })

    // A user no other spec can clock in: a fresh volunteer whose only hub is this
    // one. The shared admin is not that user — every spec signs in as it, and one
    // that clocks it in to its own hub (voice-desktop's answer test) leaves a live
    // clock-in the sender is right to keep alive, multi-hub axiom and all.
    const hubId = await createHubViaApi(request, `heartbeat-off-shift-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    const volunteer = await createBrowserVolunteerViaApi(request, { hubId })
    await page.addInitScript((id) => {
      (window as unknown as Record<string, unknown>).__TEST_WORKER_HUB = id
    }, hubId)
    await loginAsVolunteer(page, volunteer.seedHex)
    await expect
      .poll(() => page.evaluate(() => window.__TEST_GET_ACTIVE_HUB?.() ?? null), { timeout: Timeouts.AUTH })
      .toBe(hubId)

    // The sender decides from the server's answer; once that answer is in, a heartbeat
    // would already have gone out (it runs on mount).
    await expect.poll(() => statusReads.some(u => isMyStatus(u, hubId)), { timeout: Timeouts.AUTH }).toBe(true)
    expect(heartbeats).toEqual([])
  })

  test('clocking in starts heartbeats to that hub and the server accepts them', async ({ page, request }) => {
    const hubId = await useScenarioHub(page, request, 'heartbeat-clocked-in')

    const accepted = page.waitForResponse(
      (res) => res.request().method() === 'POST' && isHeartbeat(res.url(), hubId),
      { timeout: Timeouts.AUTH },
    )
    await page.getByTestId(TestIds.CLOCK_TOGGLE_BTN).click()

    const res = await accepted
    expect(res.status()).toBe(200)
  })
})
