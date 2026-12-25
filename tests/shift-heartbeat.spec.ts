/**
 * The desktop heartbeat sender against the real backend (#1142).
 *
 * The server stops ringing a clock-in whose heartbeat goes quiet, so the sender must
 * (a) keep a clock-in alive and (b) not nag hubs the user holds no clock-in in: a
 * heartbeat to such a hub is a 404, which Chromium logs as a console error on every
 * tick for as long as the app is open. These specs run the real client against the
 * real routes — nothing here is mocked, so neither half can be silenced.
 *
 * The sender beats every member hub the user is clocked into, not just the active
 * one, and the shared admin is left clocked in by other specs. Each spec therefore
 * signs in as a fresh volunteer in a hub of its own: the only clock-in it can hold
 * is the one the spec makes, so "no heartbeat at all" is an assertion about it alone.
 *
 * Nothing here may clock the shared admin in or out. Every other spec's page is the
 * admin, beats whatever clock-in the server reports for it, and would be refused (a
 * 404, which the console guard fails) for one this spec removed under it (#4057).
 */
import { test, expect } from './console-guard'
import { useScenarioVolunteer, TestIds, Timeouts } from './helpers'
import { apiPost, clockInViaApi, createBrowserVolunteerViaApi, createHubViaApi, hubOwnedPath } from './api-helpers'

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

    // Somebody else clocked in elsewhere, in a hub of their own: not this user, so
    // nothing may be beaten on their account. A volunteer of their own, never the
    // shared admin, whose clock-ins other specs' pages are beating at this moment.
    const otherHubId = await createHubViaApi(request, `heartbeat-other-hub-${Date.now()}`)
    const other = await createBrowserVolunteerViaApi(request, { hubId: otherHubId })
    await clockInViaApi(request, otherHubId, other.seedHex)

    try {
      const hubId = await useScenarioVolunteer(page, request, 'heartbeat-off-shift')

      // The sender decides from the server's answer; once that answer is in, a heartbeat
      // would already have gone out (it runs on mount).
      await expect.poll(() => statusReads.some(u => isMyStatus(u, hubId)), { timeout: Timeouts.AUTH }).toBe(true)
      expect(heartbeats).toEqual([])
    } finally {
      await apiPost(request, hubOwnedPath('/shifts/clock-out', otherHubId), {}, other.seedHex)
    }
  })

  test('clocking in starts heartbeats to that hub and the server accepts them', async ({ page, request }) => {
    const hubId = await useScenarioVolunteer(page, request, 'heartbeat-clocked-in')

    const accepted = page.waitForResponse(
      (res) => res.request().method() === 'POST' && isHeartbeat(res.url(), hubId),
      { timeout: Timeouts.AUTH },
    )
    await page.getByTestId(TestIds.CLOCK_TOGGLE_BTN).click()

    const res = await accepted
    expect(res.status()).toBe(200)
  })
})
