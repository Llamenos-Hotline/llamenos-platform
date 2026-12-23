import { type APIRequestContext, type Page } from '@playwright/test'
import { test, expect } from '../console-guard'
import { loginAsAdmin, TEST_PIN, Timeouts } from '../helpers'
import { createOwnHubViaApi } from '../api-helpers'
import { TestIds } from '../test-ids'
import type { HubListResponse } from '@protocol/schemas/hubs'

/**
 * #1166 — the invite-code screen (/onboarding) and its "Use a different server"
 * button, on a packaged desktop build.
 *
 * Forgetting the server reloads the webview, and in production that reload does
 * NOT end the Rust process: CryptoState stays unlocked unless something locked
 * it, and sessionStorage survives. A signed-in volunteer talked into switching
 * servers there would reach an attacker's first-run screen still holding a live
 * session token and a device key that signs whatever the new host asks for.
 *
 * The IPC mock keeps CryptoState (and the active hub is plain module state) in
 * page JS, so a reload wipes both — an assertion made after the reload passes
 * whether or not anything was locked. The teardown test instead records what the
 * page still holds as it begins to unload, which is the state production carries
 * forward into the next server's first-run screen.
 */

const SESSION_TOKEN_KEY = 'llamenos-session-token'

/**
 * The dev/test globals `src/client/main.tsx` puts on `window` that this spec
 * reads, typed as the app assigns them (tests/global-window.d.ts declares only
 * some of them, all optional).
 */
interface TestWindow {
  __TEST_PLATFORM: typeof import('../../src/client/lib/platform')
  __TEST_API_CONFIG: typeof import('../../src/client/lib/api-config')
  __TEST_GET_ACTIVE_HUB: () => string | null
  __TEST_KEYRING_SETTLED: () => Promise<void>
  __TEST_SIMULATE_PACKAGED_TAURI__?: boolean
}

interface LiveSession {
  /** Rust CryptoState, as mirrored by the IPC mock. */
  cryptoUnlocked: boolean
  activeHub: string | null
  sessionToken: string | null
}

/**
 * A hub of this test's own, created through the real admin API and pinned as
 * the page's active hub (the same `__TEST_WORKER_HUB` hook the BDD fixture uses),
 * so the active-hub assertions never depend on what other suites have created.
 */
async function useOwnHub(page: Page, request: APIRequestContext): Promise<string> {
  const hubId = await createOwnHubViaApi(request, 'Server switch')
  await page.addInitScript((id) => {
    (window as unknown as Record<string, unknown>).__TEST_WORKER_HUB = id
  }, hubId)
  return hubId
}

/**
 * Narrow the admin's real membership (`GET /api/hubs`) to the hub this test
 * founded. Every desktop spec signs in as the same admin user, and that user
 * founds a hub in nearly every spec running in parallel. A founder's device
 * sets each hub it belongs to up — its reader groups, their rotation policies
 * and its own user group, about a dozen crate-signed chain links per hub
 * (src/client/lib/admin-jobs.ts) — so without this the admin-job runner here
 * would keep working through other tests' hubs for as long as they keep being
 * founded, and the keyring would never settle. The answer is the server's own,
 * filtered, so the hub this test reads is exactly what the backend returns.
 */
async function keepOnlyOwnHubMembership(page: Page, hubId: string): Promise<void> {
  await page.route(/\/api\/hubs(\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback()
      return
    }
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    const body = await response.json() as HubListResponse
    const own: HubListResponse = { ...body, hubs: body.hubs.filter(h => h.id === hubId) }
    await route.fulfill({ response, json: own })
  })
}

async function readLiveSession(page: Page): Promise<LiveSession> {
  return page.evaluate(async (tokenKey) => ({
    cryptoUnlocked: await (window as unknown as TestWindow).__TEST_PLATFORM.isCryptoUnlocked(),
    activeHub: (window as unknown as TestWindow).__TEST_GET_ACTIVE_HUB(),
    sessionToken: sessionStorage.getItem(tokenKey),
  }), SESSION_TOKEN_KEY)
}

/**
 * Make this page behave like a packaged build pointed at this app's own origin
 * (the preview server proxies /api to the real backend), for this page and every
 * reload after it — the same technique as tests/steps/config/server-address-steps.ts.
 */
async function simulatePackagedBuildOnOwnOrigin(page: Page): Promise<string> {
  const origin = new URL(page.url()).origin
  await page.addInitScript(() => {
    (window as unknown as TestWindow).__TEST_SIMULATE_PACKAGED_TAURI__ = true
  })
  await page.evaluate(async (appOrigin) => {
    const w = window as unknown as TestWindow
    await w.__TEST_API_CONFIG.setApiBase(appOrigin)
    w.__TEST_SIMULATE_PACKAGED_TAURI__ = true
  }, origin)
  return origin
}

/** In-app navigation: a full page load would itself end the session under the mock. */
async function navigateInApp(page: Page, to: string, search: Record<string, string> = {}): Promise<void> {
  await page.evaluate(({ to, search }) => {
    const router = window.__TEST_ROUTER as unknown as {
      navigate: (opts: { to: string; search: Record<string, string> }) => Promise<void>
    }
    void router.navigate({ to, search })
  }, { to, search })
}

/**
 * Record, from inside the page, what it still holds at the instant it starts to
 * unload — after the server switch has done all it does and called reload().
 * Playwright cannot evaluate into a page while a navigation is in flight, so the
 * page writes its own snapshot to sessionStorage (which survives the reload, as
 * it does in production) for the test to read once the reload has landed. The
 * CryptoState read is the mock's own `is_crypto_unlocked`, whose handler is
 * synchronous: it settles in the microtask checkpoint right after the handler,
 * long before the reloaded document commits.
 */
const UNLOAD_SNAPSHOT_KEY = '__TEST_STATE_AT_UNLOAD__'

async function recordStateAtUnload(page: Page): Promise<void> {
  await page.evaluate(({ tokenKey, snapshotKey }) => {
    const invoke = (window as unknown as Record<symbol, (cmd: string) => Promise<boolean>>)[Symbol.for('llamenos_test_invoke')]
    window.addEventListener('beforeunload', () => {
      const activeHub = (window as unknown as TestWindow).__TEST_GET_ACTIVE_HUB()
      const sessionToken = sessionStorage.getItem(tokenKey)
      void invoke('is_crypto_unlocked').then(cryptoUnlocked => {
        sessionStorage.setItem(snapshotKey, JSON.stringify({ cryptoUnlocked, activeHub, sessionToken }))
      })
    }, { once: true })
  }, { tokenKey: SESSION_TOKEN_KEY, snapshotKey: UNLOAD_SNAPSHOT_KEY })
}

async function readStateAtUnload(page: Page): Promise<LiveSession | null> {
  const raw = await page.evaluate((key) => sessionStorage.getItem(key), UNLOAD_SNAPSHOT_KEY)
  return raw === null ? null : JSON.parse(raw) as LiveSession
}

/**
 * The live-credential state that can still reach the invite-code screen once a
 * signed-in user cannot: the webview has reloaded mid-session, so it starts
 * signed out — but the Rust process did not reload, and its CryptoState is
 * still unlocked. Under the mock the reload wiped CryptoState too, so it is
 * unlocked again beneath the webview (which is not told), exactly as Rust would
 * have kept it. A passkey session token is left in sessionStorage as well
 * (passkey login is the only thing that writes one); what it holds is
 * irrelevant — it must not outlive the server it was issued by.
 */
async function openInviteScreenWithLiveSession(page: Page, hubId: string): Promise<void> {
  await page.reload()
  await page.waitForURL(url => url.pathname === '/login', { timeout: Timeouts.AUTH })
  await page.evaluate(async (pin) => {
    if (!await (window as unknown as TestWindow).__TEST_PLATFORM.unlockStoredKeys(pin)) throw new Error('stored device key did not unlock')
  }, TEST_PIN)
  await page.evaluate((tokenKey) => sessionStorage.setItem(tokenKey, 'passkey-session-issued-by-the-old-server'), SESSION_TOKEN_KEY)

  await navigateInApp(page, '/onboarding')
  await expect(page.getByTestId(TestIds.INVITE_CODE_CHANGE_SERVER)).toBeVisible({ timeout: Timeouts.ELEMENT })
  // /api/config names the hubs for signed-out clients too, so one is active here.
  await page.waitForFunction((id) => (window as unknown as TestWindow).__TEST_GET_ACTIVE_HUB() === id, hubId, { timeout: Timeouts.API })

  const before = await readLiveSession(page)
  expect(before.cryptoUnlocked, 'precondition: CryptoState must start unlocked').toBe(true)
  expect(before.activeHub, 'precondition: the hub must start active').toBe(hubId)
  expect(before.sessionToken, 'precondition: a session token must start present').not.toBeNull()
}

test.describe('invite-code screen on a packaged desktop build (#1166)', () => {
  test('a signed-in user sent to the invite-code screen is returned to the app without the page ever loading', async ({ page, request }) => {
    const hubId = await useOwnHub(page, request)
    await loginAsAdmin(page)
    const origin = await simulatePackagedBuildOnOwnOrigin(page)

    const inviteChecks: string[] = []
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/invites/validate/')) inviteChecks.push(request.url())
    })

    // Redeeming an invite mints a new device key and stores it over this
    // device's own; the page also offers to forget the server. Neither is for a
    // signed-in user — even one who arrives with a well-formed code.
    await navigateInApp(page, '/onboarding', { code: crypto.randomUUID() })

    await page.waitForURL(url => url.pathname === '/', { timeout: Timeouts.NAVIGATION })
    await expect(page.getByTestId(TestIds.PAGE_TITLE)).toBeVisible()
    expect(inviteChecks, 'the invite-code page mounted and checked a code for a signed-in user').toEqual([])

    // Being sent on is not a sign-out: the session and the server are untouched.
    const session = await readLiveSession(page)
    expect(session.cryptoUnlocked).toBe(true)
    expect(session.activeHub).toBe(hubId)
    expect(await page.evaluate(() => (window as unknown as TestWindow).__TEST_API_CONFIG.getApiBase())).toBe(origin)
  })

  test('using a different server from the invite-code screen locks the key, drops the session token and clears the hub before reloading', async ({ page, request, consoleWatch }) => {
    consoleWatch.expect({
      message: /^Failed to load resource: the server responded with a status of 401 \(Unauthorized\)$/,
      source: /\/api\/hubs\/[^/]+\/(shifts\/my-status|conversations\?)/,
      reason: 'the test signs the session out; a hub poll already in flight reaches the server without a token',
    })
    const hubId = await useOwnHub(page, request)
    await loginAsAdmin(page)
    await simulatePackagedBuildOnOwnOrigin(page)

    await openInviteScreenWithLiveSession(page, hubId)

    await recordStateAtUnload(page)
    await page.getByTestId(TestIds.INVITE_CODE_CHANGE_SERVER).click()
    // The reload lands on the first-run screen: the old address is forgotten.
    await expect(page.getByTestId(TestIds.SERVER_ADDRESS_TITLE)).toBeVisible({ timeout: Timeouts.ELEMENT })

    // What the next server's first-run screen inherits.
    expect(await readStateAtUnload(page)).toEqual({ cryptoUnlocked: false, activeHub: null, sessionToken: null })
  })

  test('declining to forget the server leaves the user signed out of it — locked, no token, no hub — and nothing staged or reloaded', async ({ page, request, consoleWatch }) => {
    consoleWatch.expect({
      message: /^Failed to load resource: the server responded with a status of 401 \(Unauthorized\)$/,
      source: /\/api\/hubs\/[^/]+\/(shifts\/my-status|conversations\?)/,
      reason: 'the test signs the session out; a hub poll already in flight reaches the server without a token',
    })
    const hubId = await useOwnHub(page, request)
    await loginAsAdmin(page)
    const origin = await simulatePackagedBuildOnOwnOrigin(page)
    await openInviteScreenWithLiveSession(page, hubId)

    // The volunteer presses Cancel on the native "Forget server address?" dialog.
    // The marker lives in page JS, so it survives only if the page never reloads.
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>
      w.__TEST_DECLINE_FORGET_SERVER__ = true
      w.__TEST_NOT_RELOADED__ = true
    })
    await page.getByTestId(TestIds.INVITE_CODE_CHANGE_SERVER).click()
    await expect(page.getByTestId('toast-error')).toBeVisible({ timeout: Timeouts.ELEMENT })

    // Fail closed, which also pins the order: the session had to end before the
    // confirmation was asked for, because nothing after a declined one runs.
    expect(await readLiveSession(page)).toEqual({ cryptoUnlocked: false, activeHub: null, sessionToken: null })
    expect(await page.evaluate(() => ({
      apiBase: (window as unknown as TestWindow).__TEST_API_CONFIG.getApiBase(),
      staged: (window as unknown as TestWindow).__TEST_API_CONFIG.peekPendingServerAddress(),
      notReloaded: (window as unknown as Record<string, unknown>).__TEST_NOT_RELOADED__,
    }))).toEqual({ apiBase: origin, staged: null, notReloaded: true })
  })

  test('the first-run screen ends a session left beneath it by a way in that bypassed the server switch', async ({ page, request, consoleWatch }) => {
    consoleWatch.expect({
      message: /^Failed to load resource: the server responded with a status of 401 \(Unauthorized\)$/,
      source: /\/api\/hubs\/[^/]+\/(shifts\/my-status|conversations\?)/,
      reason: 'the test signs the session out; a hub poll already in flight reaches the server without a token',
    })
    const hubId = await useOwnHub(page, request)
    await keepOnlyOwnHubMembership(page, hubId)
    await loginAsAdmin(page)
    await simulatePackagedBuildOnOwnOrigin(page)
    // The app is still working through its hub's chain, keyring and admin jobs
    // (a chain of requests per hub that lasts as long as the hub list is long). The token set next is one the
    // server rejects, so anything launched under it is a 401 that no part of the
    // app could have avoided: it is put in place only once nothing is in flight.
    await page.evaluate(() => (window as unknown as TestWindow).__TEST_KEYRING_SETTLED())
    await page.evaluate((tokenKey) => sessionStorage.setItem(tokenKey, 'passkey-session-issued-by-the-old-server'), SESSION_TOKEN_KEY)
    expect(await readLiveSession(page)).toEqual({ cryptoUnlocked: true, activeHub: hubId, sessionToken: 'passkey-session-issued-by-the-old-server' })

    // In production this is Rust discarding a stored address it no longer
    // accepts when the webview loads, with CryptoState still unlocked from before
    // the reload. The mock cannot keep CryptoState across a reload, so the same
    // state is reached in place: the address is forgotten beneath the live
    // session, and the next render shows the first-run screen.
    //
    // The harness hub pin (`__TEST_WORKER_HUB`, set by useOwnHub) is dropped first:
    // config.tsx re-applies it whenever memberships are cleared (#1719), which
    // would mask the production outcome — no active hub once the session ends.
    await page.evaluate(() => {
      delete (window as unknown as Record<string, unknown>).__TEST_WORKER_HUB
      return (window as unknown as TestWindow).__TEST_API_CONFIG.resetApiBase()
    })
    await navigateInApp(page, '/')
    await expect(page.getByTestId(TestIds.SERVER_ADDRESS_TITLE)).toBeVisible({ timeout: Timeouts.ELEMENT })

    await expect.poll(() => readLiveSession(page), { timeout: Timeouts.ELEMENT })
      .toEqual({ cryptoUnlocked: false, activeHub: null, sessionToken: null })
  })

  test('an invite code the server could not be reached to check is not reported as invalid', async ({ page, consoleWatch }) => {
    consoleWatch.expect({
      message: /^Failed to load resource: net::ERR_CONNECTION_REFUSED$/,
      source: /\/api\/invites\/validate\//,
      reason: 'the test refuses the invite check connection',
    })
    consoleWatch.expect({
      message: /^Failed to load resource: the server responded with a status of 502 \(Bad Gateway\)$/,
      source: /\/api\/invites\/validate\//,
      reason: 'the test injects a 502 from the invite check',
    })
    // A fresh install (no device key) on a packaged build with a server
    // configured. Configured directly rather than through the first-run form:
    // this test is about what the invite screen makes of a validation failure,
    // and the form's health probe depends on the whole backend being healthy.
    await page.goto('/login')
    await simulatePackagedBuildOnOwnOrigin(page)
    await page.reload()
    await page.getByTestId(TestIds.HAVE_INVITE_CODE_BTN).click()
    await expect(page.getByTestId(TestIds.INVITE_CODE_INPUT)).toBeVisible({ timeout: Timeouts.ELEMENT })

    // A refused connection reaches the webview exactly as a TLS pin mismatch or
    // an allowlist refusal does: the proxied request rejects, and no answer
    // about the code ever arrives.
    await page.route('**/api/invites/validate/**', route => route.abort('connectionrefused'))

    await page.getByTestId(TestIds.INVITE_CODE_INPUT).fill(crypto.randomUUID())
    await page.getByTestId(TestIds.INVITE_CODE_SUBMIT).click()
    await expect(page.getByTestId(TestIds.INVITE_CODE_ERROR)).toHaveAttribute('data-reason', 'retryable', { timeout: Timeouts.API })

    // A server error is not an answer about the code either.
    await page.unroute('**/api/invites/validate/**')
    await page.route('**/api/invites/validate/**', route => route.fulfill({ status: 502, contentType: 'text/html', body: '<html>Bad gateway</html>' }))
    await page.getByTestId(TestIds.INVITE_CODE_INPUT).fill(crypto.randomUUID())
    await page.getByTestId(TestIds.INVITE_CODE_SUBMIT).click()
    await expect(page.getByTestId(TestIds.INVITE_CODE_ERROR)).toHaveAttribute('data-reason', 'retryable', { timeout: Timeouts.API })

    // The real server's answer about a well-formed code it never issued is still "invalid".
    await page.unroute('**/api/invites/validate/**')
    await page.getByTestId(TestIds.INVITE_CODE_INPUT).fill(crypto.randomUUID())
    await page.getByTestId(TestIds.INVITE_CODE_SUBMIT).click()
    await expect(page.getByTestId(TestIds.INVITE_CODE_ERROR)).toHaveAttribute('data-reason', 'invalid', { timeout: Timeouts.API })
  })
})
