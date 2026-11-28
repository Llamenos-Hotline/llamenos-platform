/**
 * Backend step definitions for call-preference.feature (#2193).
 *
 * A volunteer reads and changes how they are rung and the number the organisation holds for them,
 * through the same routes the mobile apps use: GET /auth/me and PATCH /auth/me/profile.
 */
import { expect } from '@playwright/test'
import { Given, When, Then, Before, getState, setState } from './fixtures'
import { createVolunteerViaApi, apiGet, apiPatch } from '../../api-helpers'

interface CallPreferenceState {
  deviceKey?: string
  profile?: { phone: string; callPreference: string }
  lastStatus?: number
}

const KEY = 'call_preference'

function state(world: Record<string, unknown>): CallPreferenceState {
  return getState<CallPreferenceState>(world, KEY)
}

Before({ tags: '@call-preference' }, async ({ world }) => {
  setState(world, KEY, {} satisfies CallPreferenceState)
})

Given('a volunteer was invited with the phone number {string}', async ({ request, world }, phone: string) => {
  const vol = await createVolunteerViaApi(request, { name: `vol-callpref-${Date.now()}`, phone })
  state(world).deviceKey = vol.deviceKey
})

When('the volunteer reads their own profile', async ({ request, world }) => {
  const { status, data } = await apiGet<{ phone: string; callPreference: string }>(
    request,
    '/auth/me',
    state(world).deviceKey,
  )
  expect(status).toBe(200)
  state(world).profile = data
})

When('the volunteer chooses the call preference {string}', async ({ request, world }, callPreference: string) => {
  const { status } = await apiPatch(request, '/auth/me/profile', { callPreference }, state(world).deviceKey)
  expect(status).toBe(200)
})

When('the volunteer sets their phone number to {string}', async ({ request, world }, phone: string) => {
  const { status } = await apiPatch(request, '/auth/me/profile', { phone }, state(world).deviceKey)
  expect(status).toBe(200)
})

When('the volunteer removes their phone number', async ({ request, world }) => {
  const { status } = await apiPatch(request, '/auth/me/profile', { phone: '' }, state(world).deviceKey)
  expect(status).toBe(200)
})

When('the volunteer tries to set their phone number to {string}', async ({ request, world }, phone: string) => {
  const { status } = await apiPatch(request, '/auth/me/profile', { phone }, state(world).deviceKey)
  state(world).lastStatus = status
})

Then('the change is refused', async ({ world }) => {
  expect(state(world).lastStatus).toBe(400)
})

Then('their profile shows the phone number {string}', async ({ world }, phone: string) => {
  expect(state(world).profile?.phone).toBe(phone)
})

Then('their profile shows no phone number', async ({ world }) => {
  expect(state(world).profile?.phone).toBe('')
})

Then('their profile shows the call preference {string}', async ({ world }, callPreference: string) => {
  expect(state(world).profile?.callPreference).toBe(callPreference)
})
