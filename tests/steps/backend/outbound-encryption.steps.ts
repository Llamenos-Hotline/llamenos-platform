/**
 * Step definitions for verifying outbound message encryption.
 * Ensures plaintext is never stored in the encryptedContent field.
 */
import { expect } from '@playwright/test'
import { Given, When, Then, getState, setState } from './fixtures'
import {
  apiGet,
  apiPost,
} from '../../api-helpers'
import {
  simulateIncomingMessage,
  uniqueCallerNumber,
} from '../../simulation-helpers'
import { TestDB } from '../../db-helpers'
import { getScenarioState } from './common.steps'
import { openThreadMessageViaApi, sealThreadMessageViaApi } from '../../v2-keyring-helpers'

// ── State ───────────────────────────────────────────────────────────

interface OutboundEncryptionState {
  conversationId?: string
  refusal?: { status: number; code?: string }
  outboundMessageId?: string
  plaintextSent?: string
}

const STATE_KEY = 'outbound_encryption'

function getOEState(world: Record<string, unknown>): OutboundEncryptionState {
  return getState<OutboundEncryptionState>(world, STATE_KEY) ?? {}
}

// ── Given ───────────────────────────────────────────────────────────

Given('a conversation exists for an SMS contact', async ({ request, world }) => {
  const hubId = getScenarioState(world).hubId
  setState<OutboundEncryptionState>(world, STATE_KEY, {})

  // Create an inbound conversation via SMS simulation
  const sender = uniqueCallerNumber()
  const result = await simulateIncomingMessage(request, {
    senderNumber: sender,
    body: 'I need help',
    channel: 'sms',
    hubId,
  })
  const state = getOEState(world)
  state.conversationId = result.conversationId
  setState(world, STATE_KEY, state)
})

// ── When ────────────────────────────────────────────────────────────

When(
  'a volunteer sends an outbound message with plaintext {string}',
  async ({ request, world }, plaintext: string) => {
    const state = getOEState(world)
    const hubId = getScenarioState(world).hubId
    expect(state.conversationId).toBeDefined()

    // Send outbound message with only plaintext (no pre-encrypted content)
    const path = `/hubs/${hubId}/conversations/${state.conversationId}/messages`
    const { status, data } = await apiPost<{ id: string }>(
      request,
      path,
      { plaintextForSending: plaintext },
    )
    expect(status).toBe(201)
    state.outboundMessageId = data.id
    state.plaintextSent = plaintext
    setState(world, STATE_KEY, state)
  },
)

// #2500: the mobile clients sealed the reply for the hub's readers and sent no
// plaintext, so the server stored it `pending` and no provider ever received
// it. The send must be refused outright, with nothing stored.
When(
  'a volunteer sends an outbound message sealed for the hub readers but carrying no plaintext',
  async ({ request, world }) => {
    const state = getOEState(world)
    const hubId = getScenarioState(world).hubId
    expect(state.conversationId).toBeDefined()

    // Sealed as the app seals it: the `message` tier, to the thread's key (#2961 §2.7).
    const sealed = await sealThreadMessageViaApi(request, hubId, { id: state.conversationId!, channelType: 'sms' }, 'a sealed reply with nothing for the carrier')

    const { status, data } = await apiPost<{ code?: string }>(
      request,
      `/hubs/${hubId}/conversations/${state.conversationId}/messages`,
      sealed,
    )
    state.refusal = { status, code: data?.code }
    setState(world, STATE_KEY, state)
  },
)

// ── Then ────────────────────────────────────────────────────────────

Then('the send is refused with status {int} and code {string}', async ({ world }, status: number, code: string) => {
  const refusal = getOEState(world).refusal
  expect(refusal, 'a send was attempted').toBeDefined()
  expect(refusal!.status).toBe(status)
  expect(refusal!.code).toBe(code)
})

Then('no outbound message was stored for that conversation', async ({ request, world }) => {
  const state = getOEState(world)
  const hubId = getScenarioState(world).hubId
  const { status, data } = await apiGet<{ messages: Array<{ direction: string }> }>(
    request,
    `/hubs/${hubId}/conversations/${state.conversationId}/messages`,
  )
  expect(status).toBe(200)
  // The inbound that opened the conversation is there; a refused reply is not.
  expect(data.messages.filter(m => m.direction === 'outbound')).toEqual([])
})

Then(
  'the stored message encryptedContent should not contain {string}',
  async ({ world }, plaintext: string) => {
    const state = getOEState(world)
    expect(state.outboundMessageId).toBeDefined()

    // Read directly from database to verify stored content
    const row = await TestDB.getRow('messages', state.outboundMessageId!)
    expect(row).toBeTruthy()

    const encryptedContent = row!.encrypted_content as string
    // The encrypted content must NOT contain the plaintext
    expect(encryptedContent).not.toContain(plaintext)
    // It should be a hex-encoded ciphertext (AES-256-GCM output)
    expect(encryptedContent).toMatch(/^[0-9a-f]+$/i)
    // Non-empty
    expect(encryptedContent.length).toBeGreaterThan(0)
  },
)

Then('the stored message is sealed to its thread at format 2', async ({ world }) => {
  const state = getOEState(world)
  expect(state.outboundMessageId).toBeDefined()

  const row = await TestDB.getRow('messages', state.outboundMessageId!)
  expect(row).toBeTruthy()
  // A conversation message is the `message` tier (#2961 §2.7): no per-reader
  // envelope, and headers that name the thread's key generation or groups.
  expect(row!.crypto_format).toBe(2)
  expect(row!.reader_envelopes).toEqual([])
  const headers = row!.headers as Array<{ tier: number; rk: number; rid: string; epoch: number; enc: string; ct: string }>
  expect(headers.length).toBeGreaterThan(0)
  for (const h of headers) {
    expect(h.tier).toBe(6)
    expect([1, 2]).toContain(h.rk)
    expect(h.rid).toMatch(/^[0-9a-f]{32}$/)
    expect(h.enc).toMatch(/^[0-9a-f]+$/)
    expect(h.ct).toMatch(/^[0-9a-f]{96}$/)
  }
})

Then('the admin opens the stored message to what was sent', async ({ request, world }) => {
  const state = getOEState(world)
  expect(state.outboundMessageId).toBeDefined()
  expect(state.plaintextSent).toBeDefined()
  const hubId = getScenarioState(world).hubId
  // A seal that merely exists says nothing: the #1021 defect sealed to a key
  // nobody held, right shape and openable by nobody. Open it with the admin's
  // own device keyring and compare it with what was sent.
  const { status, data } = await apiGet<{ messages: Array<{ id: string; conversationId: string; cryptoFormat: number; encryptedContent: string; headers: never[] }> }>(
    request,
    `/hubs/${hubId}/conversations/${state.conversationId}/messages`,
  )
  expect(status).toBe(200)
  const message = data.messages.find(m => m.id === state.outboundMessageId)
  expect(message, 'the outbound message is listed').toBeTruthy()
  expect(await openThreadMessageViaApi(request, hubId, message!)).toBe(state.plaintextSent)
})
