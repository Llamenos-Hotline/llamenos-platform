import { type Page } from '@playwright/test'
import { test, expect } from './console-guard'
import { loginAsAdmin, Timeouts } from './helpers'
import { mockAdminSettingsApi } from './admin-settings-api-mock'

// Issue #728 / #3441: the telephony UI must say which providers carry in-app
// audio and never offer it for the rest. In-app audio runs over our own SIP
// edge (#1147), which only our own Asterisk can feed — so Twilio and SignalWire
// are phones-only, and no provider offers a provider-WebRTC switch or asks for a
// provider API secret (#3441).
test.setTimeout(90_000)

const IN_APP_AUDIO_PROVIDERS = ['asterisk'] as const
const PHONES_ONLY_PROVIDERS = ['twilio', 'signalwire', 'vonage', 'plivo', 'telnyx', 'bandwidth', 'freeswitch'] as const

async function openTelephonySection(page: Page) {
  await page.getByTestId('nav-admin-settings').click()
  await page.getByTestId('page-title').waitFor({ state: 'visible', timeout: Timeouts.ELEMENT })
  await page.getByTestId('telephony-provider-trigger').click()
  await expect(page.getByTestId('provider-select')).toBeVisible({ timeout: Timeouts.ELEMENT })
}

test.describe('Telephony provider in-app audio', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page)
    await mockAdminSettingsApi(page)
    await openTelephonySection(page)
  })

  for (const provider of IN_APP_AUDIO_PROVIDERS) {
    test(`${provider} is marked as carrying in-app audio`, async ({ page }) => {
      await page.getByTestId('provider-select').selectOption(provider)

      const notice = page.getByTestId('in-app-audio-notice')
      await expect(notice).toHaveAttribute('data-provider', provider)
      await expect(notice).toHaveAttribute('data-in-app-audio', 'supported')
      await expect(page.getByTestId(`provider-option-${provider}`)).toHaveAttribute('data-in-app-audio', 'supported')
    })
  }

  for (const provider of PHONES_ONLY_PROVIDERS) {
    test(`${provider} is marked phones-only, stays selectable, and offers no in-app audio`, async ({ page }) => {
      await page.getByTestId('provider-select').selectOption(provider)

      const notice = page.getByTestId('in-app-audio-notice')
      await expect(notice).toHaveAttribute('data-provider', provider)
      await expect(notice).toHaveAttribute('data-in-app-audio', 'unsupported')
      await expect(page.getByTestId('webrtc-enabled-switch')).toHaveCount(0)
      await expect(page.getByTestId(`provider-option-${provider}`)).toHaveAttribute('data-in-app-audio', 'unsupported')
      // Still selectable: PSTN parallel ringing works for every provider.
      await expect(page.getByTestId('provider-select')).toHaveValue(provider)
    })
  }

  // #3441: the provider-WebRTC switch and its API key / secret / TwiML App SID
  // fields are gone for every provider, Twilio and SignalWire included.
  for (const provider of [...IN_APP_AUDIO_PROVIDERS, ...PHONES_ONLY_PROVIDERS]) {
    test(`${provider} offers no WebRTC switch and asks for no provider API secret`, async ({ page }) => {
      await page.getByTestId('provider-select').selectOption(provider)
      await expect(page.getByTestId('webrtc-enabled-switch')).toHaveCount(0)
      await expect(page.getByTestId('api-key-sid')).toHaveCount(0)
      await expect(page.getByTestId('twiml-app-sid')).toHaveCount(0)
    })
  }
})
