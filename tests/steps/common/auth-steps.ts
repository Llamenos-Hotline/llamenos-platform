/* eslint-disable @typescript-eslint/no-unused-vars */
/**
 * Common authentication step definitions shared across features.
 * Reuses existing helpers from tests/helpers.ts.
 */
import { expect } from '@playwright/test'
import { Given, When } from '../fixtures'
import { ALWAYS_ON_SHIFT } from '@shared/shifts'
import {
  loginAsAdmin,
  loginAsVolunteer,
  enterPin,
  ADMIN_SEED,
  TEST_PIN,
  Timeouts,
  TestIds,
} from '../../helpers'
import {
  createUserViaApi,
  createShiftViaApi,
} from '../../api-helpers'
import { MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY } from '../../mocks/vault-storage'

Given('the app is freshly installed', async ({ page }) => {
  // Clear all storage to simulate a fresh install
  await page.goto('/login')
  await page.evaluate(() => {
    localStorage.clear()
    sessionStorage.clear()
  })
})

Given('no identity exists on the device', async ({ page }) => {
  // Ensure no encrypted key exists in the (mock) vault
  await page.evaluate(key => localStorage.removeItem(key), MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY)
})

Given('an identity exists with PIN {string}', async ({ page }, pin: string) => {
  // Pre-load the admin key encrypted with the given PIN using the test platform shim.
  // This simulates a returning user who has set up their identity and locked the app.
  // Uses deviceImportAndLoad (Ed25519) for deterministic behavior in CI.
  const secretHex = ADMIN_SEED

  await page.goto('/login')
  await page.evaluate(() => {
    sessionStorage.clear()
    localStorage.removeItem('llamenos:llamenos-encrypted-device-keys')
    localStorage.removeItem('llamenos:llamenos-encrypted-key')
    localStorage.removeItem('llamenos-encrypted-key')
  })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')

  // Wait for __TEST_PLATFORM to be loaded (set asynchronously in main.tsx)
  await page.waitForFunction(() => !!(window as unknown as Record<string, unknown>).__TEST_PLATFORM, undefined, { timeout: Timeouts.AUTH })

  // Import key via test platform shim: persists encrypted keys then locks — leaving the
  // app in the "locked, PIN required" state that these scenarios test.
  await page.evaluate(async ({ secretHex, pin }) => {
    const platform = (window as unknown as Record<string, unknown>).__TEST_PLATFORM as {
      deviceImportAndLoad: (secretHex: string, pin: string, deviceId: string) => Promise<unknown>
      persistAndUnlockDeviceKeys: (encrypted: unknown, pin: string) => Promise<unknown>
      lockCrypto: () => Promise<void>
    }
    const encrypted = await platform.deviceImportAndLoad(secretHex, pin, crypto.randomUUID())
    await platform.persistAndUnlockDeviceKeys(encrypted, pin)
    await platform.lockCrypto()
  }, { secretHex, pin })
})

Given('I am logged in', async ({ page }) => {
  await loginAsAdmin(page)
})

Given('I am logged in as an admin', async ({ page }) => {
  await loginAsAdmin(page)
})

Given('I am logged in as admin', async ({ page }) => {
  await loginAsAdmin(page)
})

/**
 * An admin of their own, signed in: a user holding the super-admin role bundle (so
 * `settings:manage-setup`) that no other scenario shares. For state that belongs to
 * one admin (the setup wizard's saved progress, #3522) this is what keeps scenarios
 * independent: each starts with nothing saved because it is a different user.
 */
Given('I am logged in as a new admin', async ({ page, backendRequest: request }) => {
  const admin = await createUserViaApi(request, { roleIds: ['role-super-admin'] })
  await loginAsVolunteer(page, admin.seedHex)
})

Given('I am authenticated', async ({ page }) => {
  await loginAsAdmin(page)
})

Given('I am authenticated and on the dashboard', async ({ page }) => {
  await loginAsAdmin(page)
  await expect(page.getByTestId(TestIds.PAGE_TITLE)).toBeVisible({ timeout: Timeouts.AUTH })
})

Given('I am authenticated and on the main screen', async ({ page }) => {
  await loginAsAdmin(page)
  await expect(page.getByTestId(TestIds.PAGE_TITLE)).toBeVisible({ timeout: Timeouts.AUTH })
})

Given('I am on the login screen', async ({ page }) => {
  await page.goto('/login')
  await page.waitForLoadState('domcontentloaded')
})

Given('I have a stored identity with PIN {string}', async ({ page }, pin: string) => {
  // Pre-load an encrypted key for the given PIN using the test platform shim.
  // Feature files MUST use 8+ character PINs (PinInput minLength=8).
  // No padding — the PIN used here must exactly match the PIN entered later.
  // Uses deviceImportAndLoad (Ed25519) which is deterministic and works reliably across
  // page reloads in CI.
  const secretHex = ADMIN_SEED

  await page.goto('/login')
  await page.evaluate(() => {
    localStorage.clear()
    sessionStorage.clear()
  })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')

  // Wait for __TEST_PLATFORM to be loaded (set asynchronously in main.tsx)
  await page.waitForFunction(() => !!(window as unknown as Record<string, unknown>).__TEST_PLATFORM, undefined, { timeout: Timeouts.AUTH })

  await page.evaluate(async ({ secretHex, pin }) => {
    const platform = (window as unknown as Record<string, unknown>).__TEST_PLATFORM as {
      deviceImportAndLoad: (secretHex: string, pin: string, deviceId: string) => Promise<unknown>
      persistAndUnlockDeviceKeys: (encrypted: unknown, pin: string) => Promise<unknown>
      lockCrypto: () => Promise<void>
    }
    const encrypted = await platform.deviceImportAndLoad(secretHex, pin, crypto.randomUUID())
    await platform.persistAndUnlockDeviceKeys(encrypted, pin)
    await platform.lockCrypto()
  }, { secretHex, pin })
})

Given('the app is restarted', async ({ page }) => {
  // Reload the page to simulate an app restart.
  // Wait for 'load' (all scripts executed) rather than just 'domcontentloaded'
  // so that the Tauri IPC mock (sets Symbol.for('llamenos_test_invoke') at module load)
  // is guaranteed to be available before subsequent steps call page.waitForFunction.
  await page.reload()
  await page.waitForLoadState('load')
})

When('the app launches', async ({ page }) => {
  await page.goto('/login')
  await page.waitForLoadState('domcontentloaded')
})

When('I enter PIN {string}', async ({ page }, pin: string) => {
  // Feature files MUST use 8+ character PINs (PinInput minLength=8).
  // No padding — the PIN entered must exactly match the PIN used in the Given step.
  await enterPin(page, pin)
})

// ── Volunteer on shift ────────────────────────────────────────────

Given('I am logged in as a volunteer on shift', async ({ page, backendRequest: request, workerHub, dashboardWorld }) => {
  // Create a volunteer IN THE TEST HUB (a user created without a hub has no
  // access to it: every hub-scoped route, `shifts/my-status` and `clock-in`
  // included, answers 403), put them on a current shift, then log in
  const vol = await createUserViaApi(request, { hubId: workerHub })
  await createShiftViaApi(request, {
    name: `Shift-${Date.now()}`,
    ...ALWAYS_ON_SHIFT,
    userPubkeys: [vol.pubkey],
    hubId: workerHub,
  })
  await loginAsVolunteer(page, vol.nsec)
  // Scenarios that ask the server about THIS volunteer (is a ring target) need
  // to know who they logged in as; the fixture survives SPA navigation.
  dashboardWorld.volunteerPubkey = vol.pubkey
})

// Reporter steps defined in tests/steps/auth/user-steps.ts:
// - "a reporter has been invited and onboarded"
// - "the reporter logs in"
// - "a reporter is logged in"
