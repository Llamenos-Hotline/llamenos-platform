/**
 * Login restore step definitions.
 * Matches steps from: packages/test-specs/features/desktop/auth/login-restore.feature
 * Covers fresh install view (device key input, backup upload, errors),
 * stored key view (PIN input, recovery options),
 * and common login elements (language selector, theme toggles, security note).
 */
import { expect } from '@playwright/test'
import { Given, Then } from '../fixtures'
import { TestIds } from '../../test-ids'
import { Timeouts } from '../../helpers'
import { MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY } from '../../mocks/vault-storage'

// --- Stored key setup ---

Given('I have a stored encrypted key', async ({ page }) => {
  await page.goto('/login')
  // Inject a fake encrypted key blob to trigger the PIN entry UI. In test builds
  // (PLAYWRIGHT_TEST=true) the vault is a mock (tests/mocks/vault-storage.ts):
  // each record is plain JSON in localStorage.
  await page.evaluate(([key, data]) => localStorage.setItem(key, data), [
    MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY,
    JSON.stringify({
      salt: 'aa'.repeat(16),
      iterations: 600000,
      nonce: 'bb'.repeat(24),
      ciphertext: 'cc'.repeat(32),
      state: { signingPubkeyHex: 'dd'.repeat(32) },
    }),
  ])
})

// "I visit the login page" is defined in navigation-steps.ts
// For stored key tests, we need the page to reload after injecting the key
// The feature file uses "When I visit the login page" which is already defined

// --- Fresh install assertions ---

Then('I should see the backup file upload area', async ({ page }) => {
  await expect(page.locator('input[type="file"][accept=".json"]')).toBeAttached()
  // Keep as content assertion — this is verifying user-facing text for the upload area
  await expect(page.getByText(/select backup file/i)).toBeVisible()
})

// --- Stored key assertions ---

Then('I should see the PIN digit inputs', async ({ page }) => {
  // Login page does NOT have data-testid="page-title" — check for PIN input directly
  await expect(page.getByTestId(TestIds.PIN_INPUT)).toBeVisible({ timeout: Timeouts.ELEMENT })
})

// --- Common elements ---

Then('I should see the language selector', async ({ page }) => {
  await expect(page.getByRole('combobox', { name: /switch to/i })).toBeVisible()
})

Then('I should see the theme toggle buttons', async ({ page }) => {
  // The login page's theme buttons carry no testid (the theme-* testids are
  // not rendered anywhere in src/client), so identify them by accessible name.
  await expect(page.locator('button[aria-label*="system" i], button[title*="system" i]').first()).toBeVisible({ timeout: Timeouts.ELEMENT })
  await expect(page.locator('button[aria-label*="light" i], button[title*="light" i]').first()).toBeVisible({ timeout: Timeouts.ELEMENT })
  await expect(page.locator('button[aria-label*="dark" i], button[title*="dark" i]').first()).toBeVisible({ timeout: Timeouts.ELEMENT })
})
