/**
 * Admin "Test tools" step definitions.
 * Matches steps from: packages/test-specs/features/platform/desktop/admin/test-tools.feature
 *
 * The admin side is driven through the screen (testids only). The volunteer side — answering,
 * noting, claiming — uses the ordinary hub API as the volunteer's own device key: the same
 * calls a volunteer client makes, and what proves a simulated call or message really reached
 * the routing path rather than only the screen.
 */
import { expect } from '@playwright/test'
import { Given, When, Then } from '../fixtures'
import { Timeouts } from '../../helpers'
import {
  addHubMemberViaApi,
  apiGet,
  apiPost,
  clockInViaApi,
  createShiftViaApi,
  createVolunteerViaApi,
  enableMockTelephonyViaApi,
  listNotesViaApi,
  sealedNoteFields,
} from '../../api-helpers'
import { ensureThreadReaders } from '../../simulation-helpers'
import { ALWAYS_ON_SHIFT } from '@shared/shifts'

const RESULT = '[data-testid="test-tools-result"]'

Given('a volunteer is on shift in the active hub', async ({ backendRequest, workerHub, testToolsWorld }) => {
  const vol = await createVolunteerViaApi(backendRequest, { name: `BDD Test Tools Vol ${Date.now()}` })
  await addHubMemberViaApi(backendRequest, workerHub, vol.pubkey, ['role-volunteer'])
  await createShiftViaApi(backendRequest, {
    name: `BDD Test Tools Shift ${Date.now()}`,
    ...ALWAYS_ON_SHIFT,
    userPubkeys: [vol.pubkey],
    hubId: workerHub,
  })
  await clockInViaApi(backendRequest, workerHub, vol.deviceKey)
  testToolsWorld.volunteer = { pubkey: vol.pubkey, deviceKey: vol.deviceKey }
})

Given('the simulated phone provider is on for the active hub', async ({ backendRequest, workerHub, testToolsWorld }) => {
  await enableMockTelephonyViaApi(backendRequest, workerHub)
  testToolsWorld.mockTelephonyHub = workerHub
})

Then('I should see the Test tools calls and messages panels', async ({ page }) => {
  await expect(page.getByTestId('test-tools-section')).toBeVisible({ timeout: Timeouts.ELEMENT })
  await expect(page.getByTestId('test-tools-calls')).toBeVisible({ timeout: Timeouts.ELEMENT })
  await expect(page.getByTestId('test-tools-messages')).toBeVisible({ timeout: Timeouts.ELEMENT })
})

When('I turn the simulated phone provider off', async ({ page }) => {
  const toggle = page.getByTestId('test-tools-provider-switch')
  await expect(toggle).toHaveAttribute('data-state', 'checked', { timeout: Timeouts.ELEMENT })
  await toggle.click()
})

When('I turn the simulated phone provider on', async ({ page }) => {
  const toggle = page.getByTestId('test-tools-provider-switch')
  await expect(toggle).toHaveAttribute('data-state', 'unchecked', { timeout: Timeouts.ELEMENT })
  await toggle.click()
})

Then('the simulated phone provider switch should be off', async ({ page }) => {
  await expect(page.getByTestId('test-tools-provider-switch')).toHaveAttribute('data-state', 'unchecked', { timeout: Timeouts.ELEMENT })
})

Then('the simulated phone provider switch should be on', async ({ page }) => {
  await expect(page.getByTestId('test-tools-provider-switch')).toHaveAttribute('data-state', 'checked', { timeout: Timeouts.ELEMENT })
})

When('I simulate an incoming call from the Test tools section', async ({ page }) => {
  const simulate = page.getByTestId('test-tools-simulate-call')
  await expect(simulate).toBeEnabled({ timeout: Timeouts.ELEMENT })
  await simulate.click()
  await expect(page.locator(`${RESULT}[data-kind="call"][data-ok="true"]`).first()).toBeVisible({ timeout: Timeouts.ELEMENT })
})

When('the simulated caller hangs up from the Test tools section', async ({ page }) => {
  const hangup = page.getByTestId('test-tools-caller-hangup')
  await expect(hangup).toBeEnabled({ timeout: Timeouts.ELEMENT })
  await hangup.click()
})

When('the simulated caller leaves a voicemail from the Test tools section', async ({ page }) => {
  const voicemail = page.getByTestId('test-tools-voicemail')
  await expect(voicemail).toBeEnabled({ timeout: Timeouts.ELEMENT })
  await voicemail.click()
})

When('I simulate an inbound {string} message from the Test tools section', async ({ page }, channel: string) => {
  await page.getByTestId('test-tools-message-channel').click()
  await page.getByTestId(`test-tools-message-channel-${channel}`).click()
  const send = page.getByTestId('test-tools-send-message')
  await expect(send).toBeEnabled({ timeout: Timeouts.ELEMENT })
  await send.click()
})

Then('the Test tools result of kind {string} should be recorded', async ({ page }, kind: string) => {
  await expect(page.locator(`${RESULT}[data-kind="${kind}"][data-ok="true"]`).first()).toBeVisible({ timeout: Timeouts.ELEMENT })
})

/** The call or conversation id the page's newest result of `kind` names. */
async function latestRef(page: import('@playwright/test').Page, kind: string): Promise<string> {
  const result = page.locator(`${RESULT}[data-kind="${kind}"][data-ok="true"]`).first()
  await expect(result).toBeVisible({ timeout: Timeouts.ELEMENT })
  const ref = await result.getAttribute('data-ref')
  expect(ref, `the "${kind}" result names what it created`).toBeTruthy()
  return ref as string
}

function volunteerOf(world: { volunteer?: { pubkey: string; deviceKey: string } }) {
  expect(world.volunteer, 'a volunteer put on shift by the Given step').toBeTruthy()
  return world.volunteer as { pubkey: string; deviceKey: string }
}

When('the on-shift volunteer answers the simulated call', async ({ page, backendRequest, workerHub, testToolsWorld }) => {
  const vol = volunteerOf(testToolsWorld)
  testToolsWorld.ref = await latestRef(page, 'call')
  const res = await apiPost(backendRequest, `/hubs/${workerHub}/calls/${testToolsWorld.ref}/answer`, {}, vol.deviceKey)
  expect(res.status, `answering the simulated call: ${JSON.stringify(res.data)}`).toBe(200)
})

When('the on-shift volunteer takes a note on the simulated call', async ({ backendRequest, workerHub, testToolsWorld }) => {
  const vol = volunteerOf(testToolsWorld)
  const res = await apiPost(
    backendRequest,
    `/hubs/${workerHub}/notes`,
    { ...(await sealedNoteFields(vol.deviceKey, 'bdd test note from a simulated call')), callId: testToolsWorld.ref },
    vol.deviceKey,
  )
  expect([200, 201], `writing the note: ${res.status} ${JSON.stringify(res.data)}`).toContain(res.status)
})

Then('the simulated call should have a note', async ({ backendRequest, workerHub, testToolsWorld }) => {
  const { notes } = await listNotesViaApi(backendRequest, { callId: testToolsWorld.ref, hubId: workerHub })
  expect(notes.length).toBeGreaterThan(0)
  expect(notes[0].callId).toBe(testToolsWorld.ref)
})

When('the on-shift volunteer claims the simulated conversation', async ({ page, backendRequest, workerHub, testToolsWorld }) => {
  const vol = volunteerOf(testToolsWorld)
  testToolsWorld.ref = await latestRef(page, 'message')
  // The claimant reads the claimed thread through their own user group, which their app creates (#2961 §2.7).
  await ensureThreadReaders(backendRequest, { hubId: workerHub, memberSeeds: [vol.deviceKey] })
  const res = await apiPost(backendRequest, `/hubs/${workerHub}/conversations/${testToolsWorld.ref}/claim`, { pubkey: vol.pubkey }, vol.deviceKey)
  expect(res.status, `claiming the simulated conversation: ${JSON.stringify(res.data)}`).toBe(200)
})

Then('the simulated conversation should be active', async ({ backendRequest, workerHub, testToolsWorld }) => {
  const res = await apiGet<{ status: string }>(backendRequest, `/hubs/${workerHub}/conversations/${testToolsWorld.ref}`)
  expect(res.status).toBe(200)
  expect(res.data.status).toBe('active')
})
