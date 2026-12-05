/**
 * Extended WebRTC settings step definitions.
 * Matches additional steps from: packages/test-specs/features/desktop/settings/webrtc-settings.feature
 * not covered by desktop-admin-steps.ts or interaction-steps.ts
 *
 * Reused from common steps:
 *   - "I expand the {string} section" (interaction-steps.ts)
 *   - "I should see/not see {string}" (interaction-steps.ts)
 *   - "I should see a success message" (interaction-steps.ts)
 *   - "I click {string}" (interaction-steps.ts)
 *   - "I reload and re-authenticate" (interaction-steps.ts)
 *   - "I navigate to the {string} page" (navigation-steps.ts)
 *   - "I navigate to {string}" (navigation-steps.ts)
 */
import { expect } from '@playwright/test'
import { When, Then } from '../fixtures'
import { TestIds } from '../../test-ids'

Then('the {string} option should be selected', async ({ page }, optionText: string) => {
  const option = page.locator('button').filter({ hasText: optionText })
  await expect(option).toHaveClass(/border-primary/)
})

Then('I should see a message that browser calling is not available', async ({ page }) => {
  await expect(page.getByText(/browser calling is not available/i)).toBeVisible()
})

Then('the {string} option should be disabled', async ({ page }, optionText: string) => {
  const option = page.locator('button').filter({ hasText: optionText })
  await expect(option).toBeDisabled()
})

Then('the WebRTC toggle should not be offered', async ({ page }) => {
  await expect(page.getByTestId(TestIds.WEBRTC_ENABLED_SWITCH)).toHaveCount(0)
})

Then(
  'the in-app audio notice should mark {string} as {string}',
  async ({ page }, provider: string, inAppAudio: string) => {
    const notice = page.getByTestId(TestIds.IN_APP_AUDIO_NOTICE)
    await expect(notice).toHaveAttribute('data-provider', provider)
    await expect(notice).toHaveAttribute('data-in-app-audio', inAppAudio)
  },
)

When('I switch the provider to {string}', async ({ page }, provider: string) => {
  const select = page.getByTestId(TestIds.PROVIDER_SELECT)
  await select.selectOption(provider)
  await expect(select).toHaveValue(provider)
})
