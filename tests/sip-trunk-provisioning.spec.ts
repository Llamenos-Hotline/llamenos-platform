import { type Page } from '@playwright/test'
import { test, expect } from './console-guard'
import { loginAsAdmin, Timeouts } from './helpers'
import { mockAdminSettingsApi } from './admin-settings-api-mock'

// Issue #1330: a self-hosted operator provisions the Asterisk SIP trunk from
// Admin → Settings → Telephony Provider, not by hand-signing API calls.
test.setTimeout(90_000)

const TRUNK_ROUTE = /\/api\/(hubs\/[^/]+\/)?provider-setup\/(create-sip-trunk|sip-trunk)(\?|$)/
// The PBX has one trunk for every hub, and the server refuses to write it (#1332) or read it
// (#3580) under one.
const PLATFORM_CREATE_PATH = '/api/provider-setup/create-sip-trunk'
const PLATFORM_STATUS_PATH = '/api/provider-setup/sip-trunk'
const CARRIER_PASSWORD = 'carrier-issued-secret'

interface ProvisionedTrunk {
  domain: string
  username?: string
  password?: string
  inboundMatch?: string[]
}

/**
 * A stand-in for the server and the PBX behind it: it holds the one trunk the
 * way Asterisk does, answers the status read from it, and never repeats a password.
 */
async function mockPbx(
  page: Page,
  opts: {
    carrier?: 'reachable' | 'unreachable' | 'unknown'
    /**
     * Hold the FIRST status read open once the PBX has answered it: `started` fires when
     * the read reaches the PBX (with nothing provisioned yet), and the answer is delivered
     * only when `released` settles — a read that was in flight while the operator provisioned.
     */
    holdFirstStatusRead?: { started: () => void; released: Promise<void> }
  } = {},
) {
  let firstStatusRead = true
  const provisioned: ProvisionedTrunk[] = []
  await page.route(TRUNK_ROUTE, async (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      expect(new URL(request.url()).pathname).toBe(PLATFORM_CREATE_PATH)
      const body = request.postDataJSON() as ProvisionedTrunk & { provider: string }
      provisioned.push(body)
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sipProvider: body.domain, sipUsername: body.username }),
      })
      return
    }
    expect(new URL(request.url()).pathname).toBe(PLATFORM_STATUS_PATH)
    const trunk = provisioned.at(-1)
    const hold = firstStatusRead ? opts.holdFirstStatusRead : undefined
    firstStatusRead = false
    if (hold) {
      hold.started()
      await hold.released
    }
    const answered = route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        trunk
          ? {
              provisioned: true,
              domain: trunk.domain,
              authentication: trunk.username ? 'registration' : 'ip',
              username: trunk.username,
              carrier: opts.carrier ?? 'reachable',
            }
          : { provisioned: false },
      ),
    })
    // A held read may be one the page has already abandoned, and then it cannot be answered.
    await (hold ? answered.catch(() => undefined) : answered)
  })
  return provisioned
}

async function openTelephonySection(page: Page) {
  await page.getByTestId('nav-admin-settings').click()
  await page.getByTestId('page-title').waitFor({ state: 'visible', timeout: Timeouts.ELEMENT })
  await page.getByTestId('telephony-provider-trigger').click()
  await expect(page.getByTestId('provider-select')).toBeVisible({ timeout: Timeouts.ELEMENT })
}

test.describe('Asterisk SIP trunk provisioning', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page)
  })

  test('the ARI endpoint is the deployment\'s: the Asterisk form asks for none', async ({ page }) => {
    await mockAdminSettingsApi(page, { type: 'asterisk' })
    await mockPbx(page)
    await openTelephonySection(page)

    await expect(page.getByTestId('sip-trunk-section')).toBeVisible()
    await expect(page.getByTestId('ari-url')).toHaveCount(0)
  })

  test('a registration trunk is written to the PBX with the carrier credentials, and the password is never shown back', async ({ page }) => {
    await mockAdminSettingsApi(page, { type: 'asterisk' })
    const provisioned = await mockPbx(page)
    await openTelephonySection(page)

    const status = page.getByTestId('sip-trunk-status')
    await expect(status).toHaveAttribute('data-provisioned', 'false')
    await expect(page.getByTestId('sip-trunk-provision')).toBeDisabled()

    await page.getByTestId('sip-trunk-host').fill('sip.carrier.example:5060')
    await page.getByTestId('sip-trunk-auth-registration').click()
    await page.getByTestId('sip-trunk-username').fill('hotline-line')
    await page.getByTestId('sip-trunk-password').fill(CARRIER_PASSWORD)
    await page.getByTestId('sip-trunk-add-inbound').click()
    await page.getByTestId('sip-trunk-inbound-0').fill('203.0.113.0/24')
    await page.getByTestId('sip-trunk-add-inbound').click()
    await page.getByTestId('sip-trunk-inbound-1').fill('sip.carrier.example')
    await page.getByTestId('sip-trunk-provision').click()

    await expect(status).toHaveAttribute('data-provisioned', 'true')
    await expect(status).toHaveAttribute('data-authentication', 'registration')
    await expect(status).toHaveAttribute('data-carrier', 'reachable')
    await expect(page.getByTestId('sip-trunk-held-host')).toHaveText('sip.carrier.example:5060')

    expect(provisioned).toEqual([
      {
        provider: 'asterisk',
        domain: 'sip.carrier.example:5060',
        username: 'hotline-line',
        password: CARRIER_PASSWORD,
        inboundMatch: ['203.0.113.0/24', 'sip.carrier.example'],
      },
    ])

    // Write-only: the field is emptied once the PBX has it, and it is nowhere on the page.
    await expect(page.getByTestId('sip-trunk-password')).toHaveValue('')
    expect(await page.content()).not.toContain(CARRIER_PASSWORD)
  })

  test('an IP-authenticated trunk sends no credentials and no inbound list when none are given', async ({ page }) => {
    await mockAdminSettingsApi(page, { type: 'asterisk' })
    const provisioned = await mockPbx(page, { carrier: 'unreachable' })
    await openTelephonySection(page)

    await page.getByTestId('sip-trunk-host').fill('198.51.100.7')
    await expect(page.getByTestId('sip-trunk-username')).toHaveCount(0)
    await page.getByTestId('sip-trunk-provision').click()

    await expect(page.getByTestId('sip-trunk-status')).toHaveAttribute('data-authentication', 'ip')
    // The operator can tell the carrier cannot be reached from the screen alone.
    await expect(page.getByTestId('sip-trunk-status')).toHaveAttribute('data-carrier', 'unreachable')
    expect(provisioned).toEqual([{ provider: 'asterisk', domain: '198.51.100.7' }])
  })

  test('a status read that was in flight while the trunk was provisioned does not hide it', async ({ page }) => {
    let readStarted!: () => void
    let releaseRead!: () => void
    const started = new Promise<void>((resolve) => { readStarted = resolve })
    const released = new Promise<void>((resolve) => { releaseRead = resolve })
    await mockAdminSettingsApi(page, { type: 'asterisk' })
    const provisioned = await mockPbx(page, { holdFirstStatusRead: { started: readStarted, released } })
    await openTelephonySection(page)

    // The PBX has answered the first read — nothing provisioned — and the answer is still on its way.
    await started
    await page.getByTestId('sip-trunk-host').fill('198.51.100.7')
    await page.getByTestId('sip-trunk-provision').click()
    await expect.poll(() => provisioned.length).toBe(1)
    releaseRead()

    // What the operator sees is what the PBX holds now, not what it held when that read began.
    await expect(page.getByTestId('sip-trunk-status')).toHaveAttribute('data-provisioned', 'true')
    await expect(page.getByTestId('sip-trunk-status')).toHaveAttribute('data-authentication', 'ip')
    await expect(page.getByTestId('sip-trunk-held-host')).toHaveText('198.51.100.7')
  })

  test('a registration trunk cannot be provisioned without both carrier credentials', async ({ page }) => {
    await mockAdminSettingsApi(page, { type: 'asterisk' })
    await mockPbx(page)
    await openTelephonySection(page)

    await page.getByTestId('sip-trunk-host').fill('sip.carrier.example')
    await page.getByTestId('sip-trunk-auth-registration').click()
    await expect(page.getByTestId('sip-trunk-provision')).toBeDisabled()

    await page.getByTestId('sip-trunk-username').fill('hotline-line')
    await expect(page.getByTestId('sip-trunk-provision')).toBeDisabled()

    await page.getByTestId('sip-trunk-password').fill(CARRIER_PASSWORD)
    await expect(page.getByTestId('sip-trunk-provision')).toBeEnabled()
  })

  test('an inbound address can be removed before provisioning', async ({ page }) => {
    await mockAdminSettingsApi(page, { type: 'asterisk' })
    const provisioned = await mockPbx(page)
    await openTelephonySection(page)

    await page.getByTestId('sip-trunk-host').fill('sip.carrier.example')
    await page.getByTestId('sip-trunk-add-inbound').click()
    await page.getByTestId('sip-trunk-inbound-0').fill('203.0.113.9')
    await page.getByTestId('sip-trunk-remove-inbound-0').click()
    await expect(page.getByTestId('sip-trunk-inbound-0')).toHaveCount(0)
    await page.getByTestId('sip-trunk-provision').click()

    await expect(page.getByTestId('sip-trunk-status')).toHaveAttribute('data-provisioned', 'true')
    expect(provisioned).toEqual([{ provider: 'asterisk', domain: 'sip.carrier.example' }])
  })

  test('Asterisk chosen but not yet saved: the trunk waits for the saved provider', async ({ page }) => {
    await mockAdminSettingsApi(page, { type: 'twilio' })
    await mockPbx(page)
    await openTelephonySection(page)

    await page.getByTestId('provider-select').selectOption('asterisk')
    await expect(page.getByTestId('sip-trunk-save-first')).toBeVisible()
    await page.getByTestId('sip-trunk-host').fill('sip.carrier.example')
    await expect(page.getByTestId('sip-trunk-provision')).toBeDisabled()
  })

  test('no trunk form for a provider without a self-hosted PBX', async ({ page }) => {
    await mockAdminSettingsApi(page, { type: 'twilio' })
    await openTelephonySection(page)

    await expect(page.getByTestId('sip-trunk-section')).toHaveCount(0)
  })
})
