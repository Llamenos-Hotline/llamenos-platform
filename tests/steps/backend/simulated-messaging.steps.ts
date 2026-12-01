/**
 * Backend step definitions for the simulated messaging route.
 *
 * Drives /hubs/:hubId/simulated-messaging/* as the admin (or a volunteer, to prove the refusal),
 * then claims the resulting conversation through the ordinary conversation endpoint — the same
 * call a tester's client makes. Needs a server where `devSurfacesEnabled` holds, as every BDD
 * server does.
 */
import { expect } from '@playwright/test'
import { When, Then, Before, getState, setState } from './fixtures'
import { getScenarioState } from './common.steps'
import { setLastResponse } from './shared-state'
import { apiGet, apiPost } from '../../api-helpers'
import { ensureThreadReaders } from '../../simulation-helpers'
import { THREAD_CHANNELS } from '@protocol/schemas/sealed'

interface SimulatedMessageResponse {
  ok?: boolean
  conversationId?: string
  messageId?: string
  channel?: string
  isNew?: boolean
  senderNumber?: string
}

interface SimulatedMessagingState {
  sender?: string
  last?: SimulatedMessageResponse
  conversationId?: string
}

const STATE_KEY = 'simulated_messaging'

/** A sender no earlier scenario used, so the message opens a thread of its own. */
function newSender(): string {
  const digits = crypto.getRandomValues(new Uint32Array(1))[0] % 10_000_000
  return `+1212${String(digits).padStart(7, '0')}`
}

function s(world: Record<string, unknown>): SimulatedMessagingState {
  return getState<SimulatedMessagingState>(world, STATE_KEY)
}

Before(async ({ world }) => {
  setState<SimulatedMessagingState>(world, STATE_KEY, {})
})

async function simulateMessage(
  world: Record<string, unknown>,
  request: Parameters<typeof apiPost>[0],
  body: Record<string, unknown>,
  seedHex?: string,
) {
  const { hubId } = getScenarioState(world)
  // The hub's admin app has created the thread's reader groups for the
  // channel (#2961 §2.7); the simulation seals to them like a real webhook.
  // A channel no thread runs on (the refusal scenario) has no readers to create.
  if (typeof body.channel === 'string' && (THREAD_CHANNELS as readonly string[]).includes(body.channel)) {
    await ensureThreadReaders(request, { hubId, channels: [body.channel] })
  }
  const res = await apiPost<SimulatedMessageResponse>(request, `/hubs/${hubId}/simulated-messaging/simulate/incoming-message`, body, seedHex)
  setLastResponse(world, res)
  if (res.status === 200) {
    s(world).last = res.data
    s(world).conversationId = res.data.conversationId
  }
}

When('the admin simulates an inbound {string} message from a new sender saying {string}', async ({ request, world }, channel: string, text: string) => {
  s(world).sender = newSender()
  await simulateMessage(world, request, { channel, senderNumber: s(world).sender, body: text })
})

When('the admin simulates another inbound {string} message from the same sender saying {string}', async ({ request, world }, channel: string, text: string) => {
  expect(s(world).sender, 'a first message from this sender').toBeTruthy()
  await simulateMessage(world, request, { channel, senderNumber: s(world).sender, body: text })
})

When('the admin simulates an inbound {string} message with no sender saying {string}', async ({ request, world }, channel: string, text: string) => {
  await simulateMessage(world, request, { channel, body: text })
})

When('volunteer {int} tries to simulate an inbound message', async ({ request, world }, index: number) => {
  const vol = getScenarioState(world).volunteers[index]
  expect(vol).toBeDefined()
  await simulateMessage(world, request, { body: 'should be refused' }, vol.deviceKey)
})

When('an unauthenticated client tries to simulate an inbound message', async ({ request, world }) => {
  const { hubId } = getScenarioState(world)
  const res = await request.post(`/api/hubs/${hubId}/simulated-messaging/simulate/incoming-message`, {
    data: { body: 'should be refused' },
    headers: { 'Content-Type': 'application/json' },
  })
  setLastResponse(world, { status: res.status(), data: await res.text() })
})

When('volunteer {int} claims the simulated conversation', async ({ request, world }, index: number) => {
  const { hubId, volunteers } = getScenarioState(world)
  const vol = volunteers[index]
  const conversationId = s(world).conversationId
  expect(conversationId, 'a simulated conversation to claim').toBeTruthy()
  // The claimant reads the claimed thread through their own user group, which their app creates (#2961 §2.7).
  await ensureThreadReaders(request, { hubId, memberSeeds: [vol.deviceKey] })
  const res = await apiPost(request, `/hubs/${hubId}/conversations/${conversationId}/claim`, { pubkey: vol.pubkey }, vol.deviceKey)
  setLastResponse(world, res)
  expect(res.status, `claiming the simulated conversation: ${JSON.stringify(res.data)}`).toBe(200)
})

Then('the simulated message should have opened a new {string} conversation', async ({ world }, channel: string) => {
  const last = s(world).last
  expect(last?.isNew).toBe(true)
  expect(last?.channel).toBe(channel)
})

Then('the simulated message should have joined the existing conversation', async ({ world }) => {
  expect(s(world).last?.isNew).toBe(false)
})

Then('the simulated sender should be a fictional 555-01xx number', async ({ world }) => {
  expect(s(world).last?.senderNumber).toMatch(/^\+155555501\d\d$/)
})

Then('the simulated conversation status should be {string}', async ({ request, world }, status: string) => {
  const { hubId } = getScenarioState(world)
  const res = await apiGet<{ status: string; channelType: string }>(request, `/hubs/${hubId}/conversations/${s(world).conversationId}`)
  expect(res.status).toBe(200)
  expect(res.data.status).toBe(status)
})
