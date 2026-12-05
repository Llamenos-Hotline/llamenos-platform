/**
 * Panic wipe step definitions.
 * Matches steps from: packages/test-specs/features/platform/desktop/auth/panic-wipe.feature
 */
import { expect } from '@playwright/test'
import { When, Then } from '../fixtures'
import { TestIds } from '../../test-ids'
import { Timeouts } from '../../helpers'

// Ctrl+Alt+Shift+W (Cmd+Option+Shift+W on macOS) — the desktop panic wipe chord.
// Real keyboard events: the listener runs in test builds exactly as in a packaged
// app, so this exercises the same code path a volunteer's fingers do.
const PANIC_CHORD = 'Control+Alt+Shift+KeyW'

When('I press the panic wipe shortcut three times quickly', async ({ page }) => {
  for (let i = 0; i < 3; i++) await page.keyboard.press(PANIC_CHORD)
})

When('I press the panic wipe shortcut twice', async ({ page }) => {
  for (let i = 0; i < 2; i++) await page.keyboard.press(PANIC_CHORD)
})

// Escape closes dialogs, popovers and selects, so people hit it in bursts (#2199).
When('I press Escape six times quickly', async ({ page }) => {
  for (let i = 0; i < 6; i++) await page.keyboard.press('Escape')
})

Then('the panic wipe overlay should not appear', async ({ page }) => {
  await expect(page.getByTestId(TestIds.PANIC_WIPE_OVERLAY)).toHaveCount(0)
})

Then('the panic wipe overlay should appear', async ({ page }) => {
  await expect(page.getByTestId(TestIds.PANIC_WIPE_OVERLAY)).toBeVisible({ timeout: Timeouts.ELEMENT })
})

Then('all local storage should be cleared', async ({ page }) => {
  await page.waitForURL(/\/login/, { timeout: Timeouts.NAVIGATION })
  // Panic wipe may trigger multiple redirects after landing on /login (e.g.
  // SPA router push). Wrap evaluate in toPass() so that if page.evaluate()
  // throws "execution context destroyed" mid-redirect, the whole block retries
  // after domcontentloaded confirms the context is fresh.
  await expect(async () => {
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 })
    const count = await page.evaluate(() => localStorage.length)
    expect(count).toBe(0)
  }).toPass({ timeout: Timeouts.ELEMENT })
})

Then('all session storage should be cleared', async ({ page }) => {
  await page.waitForURL(/\/login/, { timeout: Timeouts.NAVIGATION })
  await expect(async () => {
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 })
    const count = await page.evaluate(() => sessionStorage.length)
    expect(count).toBe(0)
  }).toPass({ timeout: Timeouts.ELEMENT })
})

Then('the encrypted key should still be in storage', async ({ page }) => {
  const hasKey = await page.evaluate(() => {
    return (
      localStorage.getItem('stronghold:llamenos:llamenos-encrypted-device-keys') !== null ||
      localStorage.getItem('llamenos:llamenos-encrypted-device-keys') !== null
    )
  })
  expect(hasKey).toBe(true)
})
