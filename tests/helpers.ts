import { type Page, type APIRequestContext, type ConsoleMessage, type Request, expect } from '@playwright/test'
import { devSurfaceSecret } from './dev-surface-secret'
import { TestIds } from './test-ids'
import { apiGet, generateTestKeypair, redeemInviteViaApi, seedHexToPubkey } from './api-helpers'
import { foundingPolicyLinks, founderHead } from './hub-chain-helpers'
import { admitPendingMemberViaChain } from './v2-keyring-helpers'
import { newHubGenesisMock } from './mocks/hub-chain-mock'
import type {
  AppendHubChainLinkResponse,
  ChainHead,
  HubChainResponse,
  HubFoundingResponse,
  HubErasedMembersResponse,
} from '@protocol/schemas/hub-chain'
import type { z } from 'zod'
import type {
  activeCallsResponseSchema,
  callPresenceResponseSchema,
} from '@protocol/schemas/calls'
import type { ConversationListResponse } from '@protocol/schemas/conversations'
import type { ReportListResponse } from '@protocol/schemas/reports'
import type {
  AppendHubChainLinkBody,
  GroupGrantIndex,
  GroupGrantIndexResponse,
  GroupGrantsResponse,
  HeaderWorkResponse,
  PostGroupGrantsBody,
  PostGroupGrantsResponse,
} from '@protocol/schemas/sealed'
import type { HubIncidentListResponse } from '@protocol/schemas/incidents'
import type { HubPendingMembersResponse } from '@protocol/schemas/invites'
import type { ShiftStatus, shiftListResponseSchema } from '@protocol/schemas/shifts'
import type { SimulatedTelephonyStatusResponse } from '@protocol/schemas/simulation'
import type { UserListResponse } from '@protocol/schemas/users'
import { MOCK_PIN_LOCKOUT_STORAGE_KEY } from './mocks/pin-lockout'
import { MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY } from './mocks/vault-storage'
import { ACTIVE_HUB_STORAGE_KEY } from '../src/client/lib/hub-preference-key'

export const ADMIN_SEED = 'f54a5851e9372b87810a8e60cdd2e7cfd80b6e31c7af18188f7db106ceda8be7'
/** @deprecated Use ADMIN_SEED */
export const ADMIN_NSEC = ADMIN_SEED
export const TEST_PIN = '12345678'

/**
 * Default timeout values for common operations.
 * Centralized here for easy tuning during test optimization.
 */
export const Timeouts = {
  /** Time to wait for page navigation */
  NAVIGATION: 10000,
  /** Time to wait for API responses */
  API: 15000,
  /** Time to wait for elements to appear */
  ELEMENT: 10000,
  /** Time to wait for auth-related operations (includes PBKDF2 600K iterations).
   *  CI containers have limited CPU which makes PBKDF2 significantly slower. */
  AUTH: 55000,
  /** Time to wait for message content that depends on client-side HPKE/AES-GCM
   *  decryption completing and a subsequent React re-render (e.g. an outbound
   *  message's plaintext appearing in ConversationThread after a fresh fetch).
   *  Individually fast, but the shared self-hosted CI runners are frequently
   *  under contention from concurrent jobs, and ELEMENT's 10s has been observed
   *  to occasionally not be enough for fetch + decrypt + render to land. */
  DECRYPT: 20000,
} as const

// Re-export TestIds for convenience
export { TestIds, navTestIdMap } from './test-ids'

// Re-export page object utilities
export * from './pages/index'

/**
 * Enter a PIN into the PinInput component.
 * The PinInput is a single password input field.
 *
 * Uses clear + type() instead of fill() to ensure React processes each keystroke
 * and updates component state before we press Enter. With fill(), React may not
 * have committed the state update by the time Enter fires, causing the
 * handleKeyDown closure to see the old (empty) value and skip onComplete.
 *
 * After typing, we verify the input value matches expectations before pressing
 * Enter to trigger onComplete.
 *
 * Failure reporting: this is the single most common login-adjacent flake in the
 * suite (30+ call sites, each an independent chance for a CI-load timing race to
 * fire). A raw Playwright timeout here surfaces as a generic locator error
 * attributed to whatever *feature* spec happened to call this first — the true
 * fault (login) gets misdiagnosed as a regression in the feature under test. Each
 * step below is wrapped so the thrown error names the login step that failed,
 * not just "timeout", matching the pattern already used by #872/#929.
 *
 * Deliberately does NOT assert what happens after Enter (navigation, error
 * message, dialog close, etc.) — callers intentionally submit wrong PINs
 * expecting to stay in place (see pin-challenge-steps.ts, pin-lockout-steps.ts),
 * so "no navigation" is not a universal failure signal here. Callers own that
 * postcondition with their own, correctly-scoped assertion.
 */
export async function enterPin(page: Page, pin: string) {
  const pinInput = page.getByTestId('pin-input').locator('input')

  // CI evidence (fleet PR #934, e2e shard 2, 3 consecutive runs: 4/2/3 failures)
  // shows this exact waitFor timing out under CI load — the PIN screen simply
  // hadn't rendered yet, not the state-commit race described below. CI containers
  // share the box with other workers/shards; 10s was tuned for an idle machine.
  // Use the same AUTH budget as every other CI-load-sensitive wait in this file.
  try {
    await pinInput.waitFor({ state: 'visible', timeout: Timeouts.AUTH })
  } catch (cause) {
    throw new Error(
      `[enterPin] login: PIN input never appeared within ${Timeouts.AUTH}ms. ` +
        `The app never reached the PIN screen — this is a login/navigation failure, ` +
        `not a bug in whatever scenario called enterPin().`,
      { cause: cause as Error },
    )
  }

  // Playwright's pressSequentially() already waits for the element to be visible,
  // enabled and stable before each keystroke (standard actionability checks) — no
  // separate "wait for enabled" is needed on top of that. What we must verify
  // ourselves is React state, which Playwright's actionability model knows
  // nothing about: PinInput is a controlled input, and handleKeyDown's
  // `value.length >= minLength` check reads the `value` *prop* captured in its
  // closure at render time. If Enter fires before React re-renders with the
  // final keystroke, handleKeyDown sees a stale (too-short) value and silently
  // skips onComplete — no error, no visible symptom, just a PIN screen that
  // appears to do nothing. Blocking on toHaveValue (which polls the live DOM,
  // itself only updated by the same render pass that updates the closure)
  // guarantees the render has landed before Enter is pressed.
  try {
    await pinInput.clear()
    await pinInput.pressSequentially(pin, { delay: 10 })
    await expect(pinInput).toHaveValue(pin, { timeout: Timeouts.ELEMENT })
  } catch (cause) {
    throw new Error(
      `[enterPin] login: typed PIN value never committed to the input (expected ` +
        `${pin.length} characters to settle within ${Timeouts.ELEMENT}ms). Either the ` +
        `input never became interactive, or React never re-rendered with the final ` +
        `keystroke — pressing Enter now would hit the known stale-closure race.`,
      { cause: cause as Error },
    )
  }

  await pinInput.press('Enter')
}

/**
 * Navigate to a URL after the user has already logged in.
 * If already authenticated (sidebar visible), does SPA navigation directly.
 * Otherwise, re-authenticates via PIN entry first.
 *
 * @param expectAccessDenied - Pass true when the destination is a restricted page
 *   that should render "Access Denied" for the current user (no page-title testid).
 *   By default, the helper asserts that page-title is visible — which catches bugs
 *   where a page silently renders an access-denied response it shouldn't.
 */
export async function navigateAfterLogin(page: Page, url: string, expectAccessDenied = false): Promise<void> {
  // Check if we're already authenticated (sidebar visible)
  const sidebar = page.getByTestId(TestIds.NAV_SIDEBAR)
  const isAuthenticated = await sidebar.isVisible({ timeout: 1000 }).catch(() => false)

  if (!isAuthenticated) {
    // Need to re-authenticate — full page load clears in-memory keyManager
    await page.goto('/login')
    await page.waitForLoadState('domcontentloaded')

    const pinInput = page.getByTestId('pin-input').locator('input')
    const pinVisible = await pinInput.isVisible({ timeout: 5000 }).catch(() => false)

    if (pinVisible) {
      await enterPin(page, TEST_PIN)
    }

    // Wait for the authenticated layout
    await sidebar.waitFor({ state: 'visible', timeout: Timeouts.AUTH })
  }

  // Wait for ConfigProvider to set the active hub — prevents race condition where
  // page components fire data-fetching useEffects before activeHubId is set.
  // In CI with Docker backend, getConfig() takes longer, making this race likely.
  await page.waitForFunction(() => {
    const getHub = window.__TEST_GET_ACTIVE_HUB
    return getHub ? !!getHub() : false
  }, undefined, { timeout: Timeouts.API }).catch(() => {
    // If __TEST_GET_ACTIVE_HUB isn't available, continue — will work locally.
    // Timeouts.API, the wait this has had in CI: a swallowed wait for a user
    // with no hub would cost the whole timeout on every call.
  })

  // SPA navigation via TanStack Router (no page reload, keeps auth state)
  const parsed = new URL(url, 'http://localhost')
  const searchParams = Object.fromEntries(parsed.searchParams.entries())

  // Wait for the router to be available (may take a moment after login in CI)
  await page.waitForFunction(() => !!window.__TEST_ROUTER, undefined, { timeout: Timeouts.API })

  await page.evaluate(({ pathname, search }) => {
    const router = window.__TEST_ROUTER
    if (!router) return
    if (Object.keys(search).length > 0) {
      router.navigate({ to: pathname, search })
    } else {
      router.navigate({ to: pathname })
    }
  }, { pathname: parsed.pathname, search: searchParams })
  await page.waitForURL(u => u.toString().includes(parsed.pathname), { timeout: Timeouts.NAVIGATION })

  // Wait for route component to mount.
  if (expectAccessDenied) {
    // Restricted page — assert "Access Denied" is shown (no page-title testid on these pages).
    await expect(page.getByText('Access Denied', { exact: true })).toBeVisible({ timeout: Timeouts.ELEMENT })
  } else {
    // Normal page — assert a heading is visible. Admin section pages use
    // 'admin-section-heading' instead of 'page-title', so check both.
    await expect(
      page.getByTestId(TestIds.PAGE_TITLE).or(page.getByTestId('admin-section-heading'))
    ).toBeVisible({ timeout: Timeouts.ELEMENT })
  }
}

/**
 * Navigate via SPA without asserting page-title or access-denied.
 * Useful for steps that navigate to a page and then assert the result
 * in a subsequent step (e.g., volunteer navigating to a restricted page).
 */
export async function navigateViaSpa(page: Page, url: string): Promise<void> {
  // Check if we're already authenticated (sidebar visible)
  const sidebar = page.getByTestId(TestIds.NAV_SIDEBAR)
  const isAuthenticated = await sidebar.isVisible({ timeout: 1000 }).catch(() => false)

  if (!isAuthenticated) {
    await page.goto('/login')
    await page.waitForLoadState('domcontentloaded')

    const pinInput = page.getByTestId('pin-input').locator('input')
    const pinVisible = await pinInput.isVisible({ timeout: 5000 }).catch(() => false)

    if (pinVisible) {
      await enterPin(page, TEST_PIN)
    }

    await sidebar.waitFor({ state: 'visible', timeout: Timeouts.AUTH })
  }

  // Wait for ConfigProvider to set the active hub — prevents race condition where
  // page components fire data-fetching useEffects before activeHubId is set.
  // In CI with Docker backend, getConfig() takes longer, making this race likely.
  await page.waitForFunction(() => {
    const getHub = window.__TEST_GET_ACTIVE_HUB
    return getHub ? !!getHub() : false
  }, undefined, { timeout: Timeouts.API }).catch(() => {
    // If __TEST_GET_ACTIVE_HUB isn't available, continue — will work locally.
    // Timeouts.API, the wait this has had in CI: a swallowed wait for a user
    // with no hub would cost the whole timeout on every call.
  })

  // SPA navigation via TanStack Router
  const parsed = new URL(url, 'http://localhost')
  const searchParams = Object.fromEntries(parsed.searchParams.entries())

  // Wait for the router to be available (may take a moment after login in CI)
  await page.waitForFunction(() => !!window.__TEST_ROUTER, undefined, { timeout: Timeouts.API })

  await page.evaluate(({ pathname, search }) => {
    const router = window.__TEST_ROUTER
    if (!router) return
    if (Object.keys(search).length > 0) {
      router.navigate({ to: pathname, search })
    } else {
      router.navigate({ to: pathname })
    }
  }, { pathname: parsed.pathname, search: searchParams })
  await page.waitForURL(u => u.toString().includes(parsed.pathname), { timeout: Timeouts.NAVIGATION })

  // Wait briefly for route component to mount without asserting specific content
  await page.waitForLoadState('domcontentloaded')
}

/**
 * Re-enter PIN after a page.reload() when user is already authenticated.
 * The reload clears keyManager, so the encrypted key in localStorage triggers
 * the PIN screen. After entering PIN the app redirects to /.
 * If currentPath is provided, the helper then navigates back to that path
 * via the sidebar or page.goto as appropriate.
 */
export async function reenterPinAfterReload(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded')
  const pinInput = page.getByTestId('pin-input').locator('input')
  // Use waitFor to actually wait for the PIN input to render after reload.
  // isVisible() is an instant snapshot and returns false if DOM hasn't rendered yet.
  try {
    await pinInput.waitFor({ state: 'visible', timeout: Timeouts.ELEMENT })
    await enterPin(page, TEST_PIN)
    await page.waitForURL(u => !u.toString().includes('/login'), { timeout: Timeouts.AUTH })
  } catch {
    // PIN screen didn't appear — may already be authenticated
  }
}

/**
 * The hub the shared test admin's own page browses: one it founded, so its
 * chain lists it as an admin there. One per Playwright worker, founded the
 * first time a page of that worker signs in as the shared admin and left for
 * the run (a hub is never deleted, #2524).
 *
 * A worker founds one rather than every spec founding its own as the shared
 * admin: each hub it founds is maintained by every one of its clients in every
 * worker (`createScenarioHubAdminViaApi`), so a hub per scenario is what
 * scenario admins exist to avoid, while a hub per worker is four.
 */
let sharedAdminHome: Promise<string> | undefined
function sharedAdminHomeHub(request: APIRequestContext): Promise<string> {
  sharedAdminHome ??= import('./api-helpers')
    .then(({ createOwnHubViaApi }) => createOwnHubViaApi(request, 'admin-home'))
    .catch((cause: unknown) => {
      sharedAdminHome = undefined
      throw cause
    })
  return sharedAdminHome
}

/**
 * Login as admin: restores the admin's encrypted device key from the
 * `tests/storage/admin.json` session cache and enters PIN to unlock.
 *
 * Session reuse (fleet flake fix, see docs/KNOWN_FLAKES.md#login-pin-race): this
 * cache is written exactly once per full test run, by the "bootstrap" Playwright
 * project (tests/bootstrap.spec.ts), which is a hard `dependencies: ["bootstrap"]`
 * of every project that calls this function. Playwright always runs a project's
 * dependencies to completion first — including when filtering to a single spec
 * file — so the cache is guaranteed present by the time this runs. Consuming it
 * means every loginAsAdmin() call restores a pre-derived key (fast, deterministic)
 * instead of re-running a full PBKDF2 (600K iteration) import (slow, and CI
 * containers make PBKDF2 significantly slower — see Timeouts.AUTH above).
 *
 * This function used to also contain a "legacy" fallback that re-derived the key
 * from ADMIN_SEED via a second, slower reload+enterPin path whenever the cache
 * looked stale. That fallback never actually fires: `/api/test-reset` (the only
 * reset endpoint called anywhere between bootstrap and a loginAsAdmin() call — see
 * tests/screenshots.spec.ts) re-seeds the SAME admin identity by the SAME fixed
 * ADMIN_PUBKEY (apps/worker/routes/dev.ts `ensureInit`), so the cached key stays
 * valid. Keeping a silent, untested fallback path was itself a flake risk — a
 * second, divergent code path through enterPin() that only real breakage would
 * ever exercise, at exactly the worst time to discover it doesn't work. If the
 * cache genuinely is missing or the admin identity it encodes is rejected, this
 * now fails loudly with an actionable message instead.
 */
export async function loginAsAdmin(page: Page) {
  const storagePath = 'tests/storage/admin.json'
  let storageState: { origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }> } | null = null

  try {
    const fs = await import('fs/promises')
    const content = await fs.readFile(storagePath, 'utf-8')
    storageState = JSON.parse(content)
  } catch (cause) {
    throw new Error(
      `[loginAsAdmin] ${storagePath} is missing or unreadable. This file is written ` +
        `once by the "bootstrap" Playwright project (tests/bootstrap.spec.ts) and is a ` +
        `hard dependency of every project that calls loginAsAdmin() — Playwright runs ` +
        `project dependencies automatically unless invoked with --no-deps. If you ran ` +
        `with --no-deps, or ran this file in isolation some other way, include ` +
        `--project=bootstrap so the cache gets created first.`,
      { cause: cause as Error },
    )
  }

  await page.goto('/login')
  await page.waitForLoadState('domcontentloaded')

  // Reset PIN lockout counter to prevent accumulation across serial tests.
  // In serial mode the browser context is reused, so failed PIN attempts from
  // stale cached storage compound across tests. Without this reset, the mock's
  // escalating lockout triggers a 10-minute lockout after ~9 loginAsAdmin calls.
  await page.evaluate((key) => {
    localStorage.removeItem(key)
  }, MOCK_PIN_LOCKOUT_STORAGE_KEY)

  // The page browses a hub the shared admin belongs to. It is a super-admin, so
  // `GET /hubs` lists every hub in the database — including those a scenario's
  // own admin founded (`signInScenarioHubAdmin`), which sort ahead of any other
  // by name — and with no preference the app opens the first of them: a hub whose
  // chain grants this account nothing, where no admin section renders. A page
  // pinned by `__TEST_WORKER_HUB` already has its hub.
  const pinned = await page.evaluate(() => !!(window as unknown as Record<string, unknown>).__TEST_WORKER_HUB)
  const homeHub = pinned ? undefined : await sharedAdminHomeHub(page.request)

  await page.evaluate(({ state, homeHub, hubKey }) => {
    sessionStorage.clear()
    localStorage.clear()
    // `state` is null when no saved session exists (first run, or the cache
    // file was cleared) — clearing storage is then the whole job.
    for (const origin of state?.origins || []) {
      for (const item of origin.localStorage || []) {
        localStorage.setItem(item.name, item.value)
      }
    }
    if (homeHub) localStorage.setItem(hubKey, homeHub)
  }, { state: storageState, homeHub, hubKey: ACTIVE_HUB_STORAGE_KEY })

  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await enterPin(page, TEST_PIN)

  // enterPin() only confirms Enter was pressed — the actual unlock + login API
  // round trip that moves the app off /login happens asynchronously afterward.
  // The code this replaced checked `page.url()` synchronously right here, with
  // no wait at all: a real race, not a staleness check, and very likely the
  // actual root cause of the CI evidence this PR is fixing (see
  // docs/KNOWN_FLAKES.md#login-pin-race) — it would only ever "detect
  // staleness" faster than the login round trip could complete under load,
  // and the (now-removed) legacy ADMIN_SEED fallback silently absorbed every
  // false positive by being slow enough for the real login to have caught up.
  // A proper wait replaces both that synchronous check and the wait that used
  // to follow it.
  try {
    await page.waitForURL(url => !url.toString().includes('/login'), { timeout: Timeouts.AUTH })
  } catch (cause) {
    throw new Error(
      `[loginAsAdmin] Entering the cached PIN did not leave /login within ` +
        `${Timeouts.AUTH}ms. Either the identity encoded in ${storagePath} was ` +
        `rejected by the server (ADMIN_PUBKEY changed, or the admin was deleted by ` +
        `test-reset-no-admin after bootstrap wrote this cache -- delete ` +
        `${storagePath} and re-run with --project=bootstrap so it regenerates), or ` +
        `the login request itself is hanging (check the backend is reachable and ` +
        `healthy).`,
      { cause: cause as Error },
    )
  }
  // Ensure hub context is ready before asserting page content — prevents race
  // where components fetch data before ConfigProvider sets activeHubId.
  await page.waitForFunction(() => {
    const getHub = window.__TEST_GET_ACTIVE_HUB
    return getHub ? !!getHub() : false
  }, undefined, { timeout: 15000 }).catch(() => {})
  // Wait for the authenticated layout — use longer timeout for CI (PBKDF2 + Docker overhead)
  await expect(page.getByTestId(TestIds.PAGE_TITLE)).toBeVisible({ timeout: Timeouts.AUTH })
  // Wait for admin section in sidebar or hamburger button (mobile) — confirms getMe() completed.
  const viewport = page.viewportSize()
  const isMobile = viewport ? viewport.width < 768 : false
  if (isMobile) {
    await page.getByRole('button', { name: /open menu/i }).waitFor({ state: 'visible', timeout: Timeouts.AUTH })
  } else {
    await page.getByTestId(TestIds.NAV_ADMIN_SECTION).waitFor({ state: 'visible', timeout: Timeouts.AUTH })
  }
  // Ensure network has settled so subsequent navigation doesn't race with auth API calls
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})
}

/**
 * The device each volunteer seed was installed on in this worker, as the mock's
 * disk holds it: the PIN-sealed device keys, X-Wing seed and device id included.
 *
 * A device's X-Wing seed is drawn once, when the device is created
 * (`device_import_and_load`), and the volunteer's sigchain names that key from the
 * first sign-in on. Importing the bare signing seed again creates a NEW device
 * that holds a different X-Wing key, and the client correctly refuses a chain
 * naming another key for it (`assertNamesHeldKemKey`, src/client/lib/user-identity.ts;
 * spec L6: reported, never re-keyed). A volunteer coming back is the same device
 * unlocking with its PIN, so every sign-in after the first restores this record —
 * each Playwright context is the app restarting on that device.
 */
const volunteerDevices = new Map<string, unknown>()

/**
 * Login as user (volunteer): installs the device on first use (imports the
 * signing seed via the IPC mock) and afterwards puts the device it created back
 * on the mock's disk, then enters the PIN to unlock.
 *
 * Accepts a raw Ed25519 signing seed hex string (as returned by createUserViaApi).
 *
 * `newDevice` imports the seed onto a NEW device instead — one that holds the
 * user's identity key but its own freshly drawn X-Wing key, which no link of
 * the user's chain names — and does not record it as the volunteer's device.
 */
export async function loginAsVolunteer(page: Page, seedHex: string, opts: { newDevice?: boolean } = {}) {
  const secretHex = seedHex

  await page.goto('/login')
  await page.evaluate((lockoutKey) => {
    sessionStorage.clear()
    localStorage.removeItem('llamenos:llamenos-encrypted-device-keys')
    localStorage.removeItem('llamenos:llamenos-encrypted-key')
    localStorage.removeItem('llamenos-encrypted-key')
    // Reset PIN lockout counter to prevent accumulation across serial tests
    localStorage.removeItem(lockoutKey)
  }, MOCK_PIN_LOCKOUT_STORAGE_KEY)
  await page.reload()
  await page.waitForLoadState('domcontentloaded')

  // Wait for __TEST_PLATFORM to be loaded
  await page.waitForFunction(() => !!window.__TEST_PLATFORM, undefined, { timeout: Timeouts.AUTH })

  // Install the device on first use; afterwards put the same device back on the
  // mock's disk. Storing it either way drops a head recorded for another identity
  // in this context, as the Rust vault does.
  const device = await page.evaluate(async ({ secretHex, pin, installed, storageKey }) => {
    const platform = window.__TEST_PLATFORM
    if (!platform) throw new Error('__TEST_PLATFORM not available')
    if (installed) {
      const invoke = (window as unknown as Record<symbol, (cmd: string, args: object) => Promise<unknown>>)[
        Symbol.for('llamenos_test_invoke')
      ]
      await invoke('install_mock_device_keys', { blob: installed })
    } else {
      await platform.deviceImportAndLoad(secretHex, pin, crypto.randomUUID())
    }
    await platform.lockCrypto()
    return JSON.parse(localStorage.getItem(storageKey)!) as unknown
  }, {
    secretHex,
    pin: TEST_PIN,
    installed: opts.newDevice ? null : volunteerDevices.get(secretHex) ?? null,
    storageKey: MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY,
  })
  if (!opts.newDevice) volunteerDevices.set(secretHex, device)

  // Reload to trigger PIN screen
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await enterPin(page, TEST_PIN)
  await page.waitForURL(url => !url.toString().includes('/login'), { timeout: Timeouts.AUTH })
  // Ensure hub context is ready before asserting page content — prevents race
  // where components fetch data before ConfigProvider sets activeHubId.
  await page.waitForFunction(() => {
    const getHub = window.__TEST_GET_ACTIVE_HUB
    return getHub ? !!getHub() : false
  }, undefined, { timeout: 15000 }).catch(() => {})

  // New users land on /profile-setup — detect and handle
  const profileSetupBtn = page.getByRole('button', { name: /complete setup/i })
  const sidebar = page.getByTestId(TestIds.NAV_SIDEBAR)
  const landedOnProfileSetup = await Promise.race([
    profileSetupBtn.waitFor({ state: 'visible', timeout: 5000 }).then(() => true),
    sidebar.waitFor({ state: 'visible', timeout: 5000 }).then(() => false),
  ]).catch(() => false)

  if (landedOnProfileSetup) {
    await completeProfileSetup(page)
  }

  // Wait for the authenticated layout to be visible
  await page.getByTestId(TestIds.NAV_SIDEBAR).waitFor({ state: 'visible', timeout: Timeouts.AUTH })
}

export async function logout(page: Page) {
  await page.getByTestId(TestIds.LOGOUT_BTN).click()
}

/**
 * Pick a role in the add-user / invite form. The form preselects nothing — a user
 * created without one holds no role unless the hub template names a default
 * (#2233) — so a flow that needs a user who can answer calls must choose.
 */
export async function chooseFormRole(page: Page, roleId = 'role-volunteer'): Promise<void> {
  await page.getByTestId(TestIds.USER_FORM_ROLE_SELECT).click()
  await page.locator(`[data-testid="${TestIds.USER_FORM_ROLE_OPTION}"][data-role-id="${roleId}"]`).click()
}

const isInviteCreate = (req: Request): boolean =>
  req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/invites')

/**
 * Submit the filled-in invite form and return the invite link it shows.
 *
 * Waits on what the app did, not on the link alone, so a failure names its cause
 * instead of a 15s "element not visible": the server's answer to the create
 * request when it refuses, or — when the request was never sent — the client-side
 * error that stopped the app before it got that far (the form swallows it into a
 * generic error toast, so the page's console is the only place it survives).
 */
async function submitInviteForm(page: Page, who: string): Promise<string> {
  const consoleErrors: string[] = []
  let requestSent = false
  const onConsole = (msg: ConsoleMessage) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) }
  const onRequest = (req: Request) => { if (isInviteCreate(req)) requestSent = true }
  page.on('console', onConsole)
  page.on('request', onRequest)
  try {
    const created = page.waitForResponse(res => isInviteCreate(res.request()), { timeout: Timeouts.API })
    // A rejection nobody awaits (the failure path below never does) is not a failure.
    created.catch(() => undefined)
    const errorToast = page.getByTestId('toast-error').first()
    const createBtn = page.getByTestId(TestIds.CREATE_INVITE_BTN)
    await createBtn.click()

    const first = await Promise.race([
      created.then(() => 'response' as const),
      errorToast.waitFor({ state: 'visible', timeout: Timeouts.API }).then(() => 'toast' as const),
    ]).catch(async (err: unknown) => {
      // Neither the response nor an error toast arrived: say what the page did.
      const stillSaving = await createBtn.isDisabled().catch(() => false)
      throw new Error(
        `creating the invite for ${who}: no answer within ${Timeouts.API}ms; the create request ` +
        `${requestSent ? 'was sent and got no response' : 'was never sent'}; the create button ` +
        `${stillSaving ? 'was still working (disabled)' : 'was no longer working'}; console errors: ` +
        (consoleErrors.length > 0 ? consoleErrors.join(' | ') : '(none)'),
        { cause: err },
      )
    })
    if (first === 'toast' && !requestSent) {
      throw new Error(
        `creating the invite for ${who} failed in the app before any request was sent; console errors: ` +
        (consoleErrors.length > 0 ? consoleErrors.join(' | ') : '(none)'),
      )
    }
    const res = await created
    if (!res.ok()) {
      throw new Error(`creating the invite for ${who}: POST ${new URL(res.url()).pathname} answered ${res.status()} ${await res.text()}`)
    }

    const linkCode = page.getByTestId(TestIds.INVITE_LINK_CODE)
    await expect(linkCode, `the invite for ${who} was created (${res.status()}) but its link is not shown`)
      .toBeVisible({ timeout: Timeouts.API })
    return (await linkCode.textContent())?.trim() ?? ''
  } finally {
    page.off('console', onConsole)
    page.off('request', onRequest)
  }
}

/**
 * Add a volunteer the only way the app offers: the admin issues an invite on
 * the users page, and the volunteer's own device makes their keypair and
 * redeems it. No admin, server or page ever holds the volunteer's signing seed
 * (#1231) — here the test process plays the volunteer's device, so the seed it
 * returns never passed through the admin's page.
 *
 * Leaves the admin on a freshly loaded users page that lists the new member.
 * Returns the volunteer's seed, for `loginAsVolunteer`.
 */
export async function inviteVolunteerAndJoin(
  page: Page,
  name: string,
  phone: string,
  roleId = 'role-volunteer',
  /** The hub admin whose device approves the member: the shared admin unless the hub has its own (`signInScenarioHubAdmin`). */
  adminSeed: string = ADMIN_SEED,
): Promise<string> {
  await page.getByTestId(TestIds.NAV_VOLUNTEERS).click()
  const inviteBtn = page.getByTestId(TestIds.INVITE_BTN)
  await expect(inviteBtn).toBeVisible({ timeout: Timeouts.ELEMENT })
  await inviteBtn.click()

  await page.getByTestId(TestIds.INVITE_NAME_INPUT).fill(name)
  await page.getByTestId(TestIds.INVITE_PHONE_INPUT).fill(phone)
  await page.getByTestId(TestIds.INVITE_PHONE_INPUT).blur()
  await chooseFormRole(page, roleId)
  const link = await submitInviteForm(page, name)
  const code = new URL(link).searchParams.get('code')
  if (!code) throw new Error(`invite link carries no code: ${link}`)

  // The volunteer's device: it makes the key, and only its signature and
  // public key ever reach the server.
  const { seedHex } = generateTestKeypair()
  const { status, data } = await redeemInviteViaApi(page.request, code, seedHex)
  expect(status, `redeeming the invite for ${name}: ${JSON.stringify(data)}`).toBe(200)
  // A pending member now (#3133), until an admin approves them (#3247): the
  // harness signs that approval as the admin's device.
  const anchorHub = new URL(link).searchParams.get('anchor')?.split('.')[0]
  if (!anchorHub) throw new Error(`invite link carries no anchor: ${link}`)
  await admitPendingMemberViaChain(page.request, anchorHub, adminSeed, seedHexToPubkey(seedHex))

  await page.getByTestId(TestIds.DISMISS_INVITE).click()
  // The list was loaded before the volunteer existed. Re-enter the page (a
  // reload would lose the mock CryptoState) so it lists them.
  await page.getByTestId(TestIds.NAV_DASHBOARD).click()
  await page.getByTestId(TestIds.NAV_VOLUNTEERS).click()
  await expect(page.getByTestId(TestIds.VOLUNTEER_ROW).filter({ hasText: name }).first())
    .toBeVisible({ timeout: Timeouts.API })
  return seedHex
}

export async function completeProfileSetup(page: Page) {
  if (page.url().includes('profile-setup')) {
    const completeBtn = page.getByRole('button', { name: /complete setup/i })
    await completeBtn.waitFor({ state: 'visible', timeout: Timeouts.ELEMENT })
    await completeBtn.click()
    await page.waitForURL(u => !u.toString().includes('profile-setup'), { timeout: Timeouts.AUTH })
  }
  await expect(page.getByTestId(TestIds.PAGE_TITLE)).toBeVisible({ timeout: Timeouts.ELEMENT })
}

/**
 * Escape `text` so it matches itself literally inside a `RegExp` — for steps
 * that take user-facing copy ("+12125550133", "Queue Timeout (seconds)") and
 * match it as a case-insensitive substring.
 */
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function uniquePhone(): string {
  // Use 212 (NYC) area code — 555 numbers fail libphonenumber-js validation
  const suffix = Date.now().toString().slice(-7)
  return `+1212${suffix}`
}

/**
 * Fill in the call ID field in the new note form.
 *
 * The form renders a plain input when the admin has no recent calls and a select
 * (with an "Enter manually" option) when they do. The notes page keeps the form closed
 * until call history has settled, so the mode is fixed once the form exists; it is read
 * from the form's `data-call-id-mode` attribute (an auto-waiting read of app state)
 * rather than guessed from a non-waiting visibility probe.
 */
export async function fillCallId(page: Page, callId: string): Promise<void> {
  const form = page.getByTestId(TestIds.NOTE_FORM)
  const callIdInput = form.getByTestId(TestIds.NOTE_CALL_ID)
  const mode = await form.getAttribute('data-call-id-mode')
  if (mode === 'select') {
    await form.getByTestId(TestIds.CALL_ID_SELECT).click()
    await page.getByTestId(TestIds.CALL_ID_MANUAL_OPTION).click()
  } else if (mode !== 'input') {
    throw new Error(`note-form has unexpected data-call-id-mode: ${String(mode)}`)
  }
  await callIdInput.fill(callId)
}

const TEST_RESET_SECRET = devSurfaceSecret()

export async function resetTestState(request: APIRequestContext) {
  const res = await request.post('/api/test-reset', {
    headers: { 'X-Test-Secret': TEST_RESET_SECRET },
  })
  if (!res.ok()) {
    throw new Error(`test-reset failed with status ${res.status()}: ${await res.text()}`)
  }
}

/**
 * The hub-scoped reads the app makes on its own, on a timer, from every page —
 * whatever the spec is about: the dashboard's live-call poll and presence list,
 * the shift status and schedule, the volunteer roster, open incidents, the
 * active conversation list, the format-2 keyring's grants, and — on every admin
 * page — whether the host allows call and message simulation.
 *
 * A spec that pins a SYNTHETIC hub (`mockConfigWithHub`) names a hub the real
 * backend has never heard of, so these reads 404 on every poll for the whole
 * test and each failure is logged by the app as a `console.error`. That was
 * ~544 console errors per desktop run (#1858) — an all-noise floor that hid any
 * genuine page error. Each body is typed against the protocol schema the real
 * route answers with, so a drift in the wire shape is a type error here rather
 * than a silently wrong mock.
 */
type BackgroundHubReads = {
  readonly 'calls/active': z.infer<typeof activeCallsResponseSchema>
  readonly 'calls/presence': z.infer<typeof callPresenceResponseSchema>
  readonly shifts: z.infer<typeof shiftListResponseSchema>
  readonly 'shifts/my-status': ShiftStatus
  readonly users: UserListResponse
  readonly incidents: HubIncidentListResponse
  readonly conversations: ConversationListResponse
  /**
   * The format-2 keyring (src/client/lib/group-keys.ts, #2961) reads the grants
   * addressed to this user's devices on every hub whose chain verifies. The test
   * admin's device is the synthetic hub's only member device, and it holds every
   * epoch it minted there: nobody else has granted it one.
   */
  readonly 'keys/grants': GroupGrantsResponse
  /**
   * The admin sidebar asks whether this host allows call and message simulation
   * (`useSimulationAvailable`) on every admin page, to decide whether to offer
   * "Test tools". Left to the real backend, a synthetic hub gets
   * `{"code":"HUB_NOT_FOUND"}` — and that code, unlike a plain 404, makes the client
   * drop the hub from the membership snapshot (#2855) and clear the active hub, so
   * every hub-scoped admin section after it renders against no hub at all.
   * Answered as a production host answers: simulation not available.
   */
  readonly 'simulated-telephony/status': SimulatedTelephonyStatusResponse
  /**
   * The admin-client job runner (src/client/lib/admin-jobs.ts, #3133) runs on
   * every hub whose chain verifies with this device's user managing roles — and
   * the synthetic chain (`mockSyntheticHubAuthority`) makes the test admin its
   * founder, so the runner asks who is waiting to be signed in. Left to the real
   * backend, that read answers `HUB_NOT_FOUND` and the client drops the pinned
   * hub (#2855). A hub nobody has been invited into has nobody pending.
   */
  readonly 'pending-members': HubPendingMembersResponse
  /**
   * The same runner's `revoke-erased-members` job (#2961 Model 3) asks which
   * members the server reports erased or deactivated. Left to the real
   * backend, that read answers `HUB_NOT_FOUND` and the client drops the pinned
   * hub (#2855), so every hub-scoped page after it renders against no hub. A
   * hub nobody has been invited into has erased nobody.
   */
  readonly 'erased-members': HubErasedMembersResponse
  /**
   * An admin client sweeps every member hub's active reports for assignees who
   * cannot open them yet (src/client/lib/report-assignee-rewrap.ts, PROTOCOL.md
   * §2.4.1). Left to the real backend, that read answers `HUB_NOT_FOUND`
   * and the client drops the pinned hub (#2855). A hub with no reports has none.
   */
  readonly reports: ReportListResponse
}

const BACKGROUND_HUB_READS: BackgroundHubReads = {
  'calls/active': { calls: [] },
  'calls/presence': { users: [] },
  shifts: { shifts: [] },
  'shifts/my-status': { onShift: false, clockedIn: false, clockedInAt: null, currentShift: null, nextShift: null },
  users: { users: [] },
  incidents: { incidents: [] },
  conversations: { conversations: [], total: 0, page: 1, limit: 200 },
  'keys/grants': { grants: [] },
  'simulated-telephony/status': { available: false, enabled: false },
  'pending-members': { members: [] },
  'erased-members': { members: [] },
  reports: { conversations: [], total: 0 },
}

/**
 * Answer the app's background reads for ONE synthetic hub with an empty, valid
 * response. Scoped to `hubId` so a spec that also talks to a real hub is
 * untouched. Registered before any feature-specific route, so a spec that
 * exercises one of these endpoints overrides it (Playwright runs the
 * most-recently-registered matching route first).
 */
async function mockBackgroundHubReads(page: Page, hubId: string): Promise<void> {
  for (const [path, body] of Object.entries(BACKGROUND_HUB_READS)) {
    await page.route(new RegExp(`/api/hubs/${hubId}/${path}(\\?.*)?$`), async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      })
    })
  }

}

/**
 * Stand in for the server's side of a SYNTHETIC hub's authority chain and
 * grants (#1101, #3133, #2961).
 *
 * The UI gates every admin panel on the permissions the hub's VERIFIED CHAIN
 * grants the signed-in user, and fails closed — nothing is offered until the
 * chain has verified. A synthetic hub is one the real backend has never heard
 * of, so its chain read 404s and the UI offers nothing at all.
 *
 * What this stands in for is the chain of a hub the test admin founded: a real
 * genesis, signed by the admin's seed over the admin's real user-chain head
 * (tests/mocks/hub-chain-mock, pinned to the crate), naming the founder bundles
 * the server designates, followed by the policy link that defines each of them:
 * a founding that FINISHED. The crate verifies it like any other, and the
 * founder holds what those bundles grant.
 *
 * A founder's device then does what it does in any hub it founded: the
 * admin-client jobs (src/client/lib/admin-jobs.ts) append the hub's reader
 * groups, their rotation policies and its own user group to the chain, and
 * upload the grants that hand those epochs out. Each of those writes is
 * answered here as the server answers it, so the founder's work lands:
 *
 *  - `POST …/chain` is a compare-and-set on the head (§5.1): a link at the next
 *    seq over the head's hash is appended and the new head returned; any other
 *    is a `409 chain_head_moved` carrying the head. Signatures are not checked
 *    here — the device's crate verifies every link it loads, these included.
 *  - `GET …/chain?from=N` serves every link appended so far from seq N.
 *  - `POST …/keys/grants` stores the grants (one per `{group, epoch, rkeyId}`)
 *    and `GET …/keys/grants/index` lists them, so the pending-grant job sees
 *    what it already granted, as it does against the server.
 *  - `POST …/keys/header-work` serves the re-wrap pass (#3716): a synthetic
 *    hub has sealed nothing, so it is one empty page.
 *
 * Left to the real backend, each write answers `HUB_NOT_FOUND`, and that code
 * makes the client drop the pinned hub from the membership snapshot (#2855).
 */
async function mockSyntheticHubAuthority(page: Page, hubId: string): Promise<void> {
  const head = await founderHead(page.request, ADMIN_SEED)
  const founding = await apiGet<HubFoundingResponse>(page.request, '/hubs/founding', ADMIN_SEED)
  const genesis = newHubGenesisMock(hubId, ADMIN_SEED, head, founding.data.bundles.map(b => b.bundle))
  const links = [genesis, ...foundingPolicyLinks({ id: hubId, genesis, bundles: founding.data.bundles, head, seedHex: ADMIN_SEED })]
  const grants = new Map<string, GroupGrantIndex>()
  const chainHead = (): ChainHead => {
    const last = links[links.length - 1]
    return { seq: last.seq, hash: last.entryHash }
  }
  await page.route(new RegExp(`/api/hubs/${hubId}/chain(\\?.*)?$`), async (route) => {
    const req = route.request()
    if (req.method() === 'GET') {
      const from = Number(new URL(req.url()).searchParams.get('from') ?? '1')
      const body: HubChainResponse = { hubId, links: links.filter(l => l.seq >= from), head: chainHead(), hasMore: false }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      return
    }
    if (req.method() !== 'POST') {
      await route.fallback()
      return
    }
    const { link, grants: withLink } = req.postDataJSON() as AppendHubChainLinkBody
    const current = chainHead()
    if (link.hub !== hubId || link.seq !== current.seq + 1 || link.prevHash !== current.hash) {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'The chain head moved', code: 'chain_head_moved', head: current }),
      })
      return
    }
    links.push(link)
    // The server stores a rotation's grants with its link, in one transaction.
    for (const { group, epoch, rkeyId } of withLink ?? []) grants.set(`${group}/${epoch}/${rkeyId}`, { group, epoch, rkeyId })
    const body: AppendHubChainLinkResponse = { head: chainHead() }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })

  await page.route(new RegExp(`/api/hubs/${hubId}/keys/grants(\\?.*)?$`), async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback()
      return
    }
    const posted = route.request().postDataJSON() as PostGroupGrantsBody
    let stored = 0
    for (const { group, epoch, rkeyId } of posted.grants) {
      const key = `${group}/${epoch}/${rkeyId}`
      if (grants.has(key)) continue
      grants.set(key, { group, epoch, rkeyId })
      stored++
    }
    const body: PostGroupGrantsResponse = { stored }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.route(new RegExp(`/api/hubs/${hubId}/keys/grants/index(\\?.*)?$`), async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback()
      return
    }
    const body: GroupGrantIndexResponse = { existing: [...grants.values()] }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.route(new RegExp(`/api/hubs/${hubId}/keys/header-work(\\?.*)?$`), async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback()
      return
    }
    const body: HeaderWorkResponse = { items: [], cursor: null, deleted: 0, waiting: 0, lapsed: 0 }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
}

/**
 * Pin the app to one known hub.
 *
 * The active hub comes from the AUTHENTICATED `GET /api/hubs` — the user's own
 * memberships — so that is what gets mocked (#1708). `/api/config` is mocked
 * alongside it for the rest of the pre-login payload; it carries no hub roster
 * any more (#1710).
 *
 * Must be called BEFORE loginAsAdmin(), since login loads the page.
 * Tests that depend on hub-scoped routes (hub-communications, etc.) need this.
 */
export async function mockConfigWithHub(page: Page, hubId = 'test-hub-1'): Promise<void> {
  await mockBackgroundHubReads(page, hubId)
  await mockSyntheticHubAuthority(page, hubId)
  const hub = {
    id: hubId, name: 'Test Hub', slug: 'test-hub', description: '', status: 'active',
    createdBy: 'test', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
  await page.route('**/api/config', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        hotlineName: 'Test Hotline',
        hotlineNumber: '+15551234567',
        channels: { voice: true, sms: true, whatsapp: false, signal: true, rcs: false, telegram: false, reports: true },
        setupCompleted: true,
        needsBootstrap: false,
        serverPubkey: 'bfaca2c5f99ed9d65db5f522a68820c458ae9ccfe00327c64bc66ccde06e5703',
        wsRelayUrl: '/ws',
        apiVersion: 1,
        minApiVersion: 1,
      }),
    })
  })
  // Membership, not the instance roster: this is what decides the active hub.
  await page.route('**/api/hubs', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue()
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hubs: [hub] }),
    })
  })
}

/**
 * Sign `page` in as a hub admin of the scenario's own (#4069): a fresh
 * identity, promoted to super-admin, with no hub yet. Then
 * {@link foundScenarioHubAs} founds the scenario's hub as them.
 *
 * Why not the shared admin: every hub it founds makes it a chain member, and
 * then every client of that admin, in every worker, runs that hub's admin jobs
 * — a new hub's reader groups are created by all of them at once, racing for
 * its head, and a user's append in it (an invite) loses those races too
 * (`createScenarioHubAdminViaApi`). Only this page maintains a hub this admin
 * founds.
 *
 * The page's device initialises the admin's identity (sigchain genesis + PUK)
 * BEFORE the hub is founded: the genesis names the X-Wing key that device
 * holds, and a chain the API had started first (`founderHead`, with a test
 * device's key) is one the browser rightly refuses (spec L6).
 */
export async function signInScenarioHubAdmin(page: Page, request: APIRequestContext): Promise<{ seedHex: string; pubkey: string }> {
  const { createScenarioHubAdminViaApi } = await import('./api-helpers')
  const { getSigchainViaApi } = await import('./identity-helpers')
  const admin = await createScenarioHubAdminViaApi(request, { browser: true })
  await loginAsVolunteer(page, admin.seedHex)
  await expect.poll(async () => (await getSigchainViaApi(request, admin.pubkey, admin.seedHex)).length, {
    message: "the scenario hub admin's device initialises its sigchain (genesis + PUK)",
    timeout: Timeouts.AUTH,
  }).toBe(2)
  return admin
}

/**
 * Found a hub as `admin` — whose device {@link signInScenarioHubAdmin} has
 * already initialised — under a unique name. Returns the hub id. A page signed
 * in as `admin` loads it on its next sign-in ({@link loginAsVolunteer}).
 */
export async function foundScenarioHubAs(request: APIRequestContext, admin: { seedHex: string }, namePrefix: string): Promise<string> {
  const { createHubViaApi } = await import('./api-helpers')
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  return createHubViaApi(request, `${namePrefix}-${suffix}`, undefined, admin.seedHex)
}

/**
 * Create a hub this scenario owns and make it the page's active hub, signed in
 * as the hub's own admin ({@link signInScenarioHubAdmin}) — never the shared
 * admin, which is not a member of it.
 *
 * The `workerHub` fixture is worker-scoped: every scenario a Playwright worker
 * runs shares one hub, and none of them clean up after themselves. A scenario
 * that asserts an *absence* — an empty triage queue, an empty record list —
 * therefore cannot assert it in that hub: whether it holds anything depends on
 * which scenarios the shard happened to put in front of this one, so the same
 * commit passes or fails as shard composition moves. Such a scenario has to own
 * the hub it looks at.
 *
 * Case management is enabled in the new hub because every caller is a CMS page.
 * The returned `hubId` is the hub to seed through the API for the rest of the
 * scenario — `workerHub` is no longer what the page is looking at — and
 * `adminSeed` is who may seed it: the shared admin is not a member of the hub.
 */
export async function useScenarioHub(
  page: Page,
  request: APIRequestContext,
  namePrefix: string,
): Promise<{ hubId: string; adminSeed: string }> {
  const { enableCaseManagementViaApi } = await import('./api-helpers')
  const admin = await signInScenarioHubAdmin(page, request)
  const hubId = await foundScenarioHubAs(request, admin, namePrefix)
  await enableCaseManagementViaApi(request, true, admin.seedHex, hubId)
  // Registered after common/before-hooks.ts set the worker hub, so this one wins
  // on the next full page load — which loginAsVolunteer() performs.
  await page.addInitScript((id) => {
    (window as unknown as Record<string, unknown>).__TEST_WORKER_HUB = id
  }, hubId)
  await loginAsVolunteer(page, admin.seedHex)
  await expect
    .poll(() => page.evaluate(() => window.__TEST_GET_ACTIVE_HUB?.() ?? null), { timeout: Timeouts.AUTH })
    .toBe(hubId)
  return { hubId, adminSeed: admin.seedHex }
}

/**
 * Sign in as a fresh volunteer whose only hub is a hub this scenario owns.
 *
 * Every spec that signs in as the shared admin may leave that admin clocked in to
 * its own hub, and the app acts on every hub its user is a member of (multi-hub
 * axiom) — so an absence asserted about clock-in-driven behaviour (heartbeats,
 * voice registration) can only be asserted for a user no other spec can clock in.
 * A fresh volunteer in a fresh hub is that user. Returns the hub id.
 *
 * The hub is founded by a hub admin of the scenario's own, not the shared admin
 * (#4069): nothing here needs the shared admin in it, and a hub whose chain it
 * is a member of is one more whose admin jobs its clients in every worker run
 * after unlock ({@link createScenarioHubAdminViaApi} — it still lists the hub).
 */
export async function useScenarioVolunteer(
  page: Page,
  request: APIRequestContext,
  namePrefix: string,
): Promise<string> {
  const { createHubViaApi, createBrowserVolunteerViaApi, createScenarioHubAdminViaApi } = await import('./api-helpers')
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const hubAdmin = await createScenarioHubAdminViaApi(request)
  const hubId = await createHubViaApi(request, `${namePrefix}-${suffix}`, undefined, hubAdmin.seedHex)
  const volunteer = await createBrowserVolunteerViaApi(request, { hubId, hubAdminSeed: hubAdmin.seedHex })
  await page.addInitScript((id) => {
    (window as unknown as Record<string, unknown>).__TEST_WORKER_HUB = id
  }, hubId)
  await loginAsVolunteer(page, volunteer.seedHex)
  await expect
    .poll(() => page.evaluate(() => window.__TEST_GET_ACTIVE_HUB?.() ?? null), { timeout: Timeouts.AUTH })
    .toBe(hubId)
  return hubId
}
