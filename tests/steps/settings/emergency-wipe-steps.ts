/**
 * Emergency wipe step definitions (#2199).
 * Matches steps from: packages/test-specs/features/admin/settings.feature and
 * packages/test-specs/features/platform/desktop/auth/panic-wipe.feature
 *
 * Desktop has the same Settings → Emergency wipe control as iOS and Android: a
 * dialog that asks for the word WIPE before it destroys the identity, forgets
 * the server address and returns to the login page.
 */
import { expect, type Page } from '@playwright/test'
import { When, Then } from '../fixtures'
import { TestIds } from '../../test-ids'
import { Timeouts } from '../../helpers'

/** Expands Settings → Emergency wipe (collapsed by default) and waits for its content. */
async function openEmergencyWipeSection(page: Page): Promise<void> {
  const section = page.getByTestId(TestIds.SETTINGS_EMERGENCY_WIPE)
  await section.scrollIntoViewIfNeeded()
  // DOM presence of the open content, not visibility: Radix animates from height:0.
  const open = section.locator('[data-slot="collapsible-content"][data-state="open"]')
  if ((await open.count()) === 0) {
    await page.getByTestId(`${TestIds.SETTINGS_EMERGENCY_WIPE}-trigger`).click()
    await expect(open).toHaveCount(1, { timeout: Timeouts.ELEMENT })
  }
}

When('I open the emergency wipe settings', async ({ page }) => {
  await page.getByTestId(TestIds.SETTINGS_EMERGENCY_WIPE).waitFor({ state: 'attached', timeout: Timeouts.ELEMENT })
  await openEmergencyWipeSection(page)
})

Then('I should see the emergency wipe shortcut explained', async ({ page }) => {
  // The chord is the only way to wipe without the dialog; the Settings control is the
  // one place it is told to the volunteer.
  await expect(page.getByTestId(TestIds.EMERGENCY_WIPE_SHORTCUT_HINT)).toContainText('Ctrl+Alt+Shift+W', {
    timeout: Timeouts.ELEMENT,
  })
})

Then('I should see the emergency wipe button', async ({ page }) => {
  await openEmergencyWipeSection(page)
  await expect(page.getByTestId(TestIds.EMERGENCY_WIPE_BTN)).toBeVisible({ timeout: Timeouts.ELEMENT })
})

When('I tap the emergency wipe button', async ({ page }) => {
  await openEmergencyWipeSection(page)
  await page.getByTestId(TestIds.EMERGENCY_WIPE_BTN).click()
})

Then('I should see the emergency wipe confirmation dialog', async ({ page }) => {
  await expect(page.getByTestId(TestIds.EMERGENCY_WIPE_DIALOG)).toBeVisible({ timeout: Timeouts.ELEMENT })
})

Then('the dialog should warn about permanent data loss', async ({ page }) => {
  // The warning's teeth: nothing is destroyed until the volunteer has typed WIPE.
  await expect(page.getByTestId(TestIds.EMERGENCY_WIPE_CONFIRM)).toBeDisabled()
  await page.getByTestId(TestIds.EMERGENCY_WIPE_INPUT).fill('NOPE')
  await expect(page.getByTestId(TestIds.EMERGENCY_WIPE_CONFIRM)).toBeDisabled()
})

When('I confirm the emergency wipe', async ({ page }) => {
  await page.getByTestId(TestIds.EMERGENCY_WIPE_INPUT).fill('WIPE')
  await page.getByTestId(TestIds.EMERGENCY_WIPE_CONFIRM).click()
})

Then('all local data should be erased', async ({ page }) => {
  await page.waitForURL(/\/login/, { timeout: Timeouts.NAVIGATION })
  // The wipe redirects with a full page load: retry while the context is replaced.
  await expect(async () => {
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 })
    expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([])
    expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([])
  }).toPass({ timeout: Timeouts.ELEMENT })
})

Then('I should be returned to the login screen', async ({ page }) => {
  await page.waitForURL(/\/login/, { timeout: Timeouts.NAVIGATION })
})

When('I cancel the emergency wipe', async ({ page }) => {
  await page.getByTestId(TestIds.EMERGENCY_WIPE_CANCEL).click()
})

Then('the confirmation dialog should close', async ({ page }) => {
  await expect(page.getByTestId(TestIds.EMERGENCY_WIPE_DIALOG)).toBeHidden({ timeout: Timeouts.ELEMENT })
})

Then('I should still be on the settings screen', async ({ page }) => {
  await expect(page.getByTestId(TestIds.PAGE_TITLE)).toBeVisible({ timeout: Timeouts.ELEMENT })
  await expect(page.getByTestId(TestIds.PAGE_TITLE)).toContainText(/settings/i)
})
