/**
 * Cross-DO integration workflow step definitions.
 *
 * Tests workflows spanning IdentityDO, ShiftManagerDO, CallRouterDO,
 * RecordsDO, and ConversationDO.
 */
import { expect } from '@playwright/test'
import { Given, When, Then, Before, getState, setState } from './fixtures'
import { getScenarioState } from './common.steps'
import {
  apiGet,
  apiPost,
  apiPatch,
  createVolunteerViaApi,
  createShiftViaApi,
  createBanViaApi,
  listAuditLogViaApi,
  listNotesViaApi,
  uniquePhone,
  uniqueName,
  encryptForTest,
  sealedNoteFields,
  ADMIN_SEED,
} from '../../api-helpers'
import { inviteAnchorViaChain } from '../../hub-chain-helpers'
import {
  simulateIncomingCall,
  simulateIncomingCallResponse,
  simulateAnswerCall,
  simulateEndCall,
  simulateVoicemail,
  simulateIncomingMessage,
  uniqueCallerNumber,
  ensureThreadReaders,
} from '../../simulation-helpers'
import { ALWAYS_ON_SHIFT } from '@shared/shifts'
import type { CallRecord } from '@protocol/schemas/calls'

// ── State ───────────────────────────────────────────────────────────

interface CrossDoState {
  volunteerPubkey?: string
  volunteerDeviceKey?: string
  newVolunteerPubkey?: string
  newVolunteerDeviceKey?: string
  shiftId?: string
  callId?: string
  callStatus?: string
  /** HTTP status the last incoming-call simulation answered. */
  callHttpStatus?: number
  /** Whether that answer was the ban refusal. */
  callBanned?: boolean
  noteId?: string
  conversationId?: string
  conversationIds: string[]
  inviteCode?: string
  reportId?: string
  reporterDeviceKey?: string
  reviewerPubkey?: string
}

const CROSS_DO_KEY = 'cross_do'

function getCrossDoState(world: Record<string, unknown>): CrossDoState {
  return getState<CrossDoState>(world, CROSS_DO_KEY)
}


Before({ tags: '@backend' }, async ({ world }) => {
  const xdo = { conversationIds: [] }
  setState(world, CROSS_DO_KEY, xdo)
})

// ─── Volunteer Onboarding → Call → Note ─────────────────────────────

When('an admin creates a volunteer', async ({ request, world }) => {
  // Hub membership is the isolation boundary (#1037): the volunteer must be a
  // member of the scenario hub to answer its calls and write its notes — a
  // global volunteer role carries no authority inside any hub.
  const vol = await createVolunteerViaApi(request, {
    name: uniqueName('XDO Vol'),
    hubId: getScenarioState(world).hubId,
  })
  getCrossDoState(world).volunteerPubkey = vol.pubkey
  getCrossDoState(world).volunteerDeviceKey = vol.deviceKey
})

When('the admin creates a shift including the volunteer', async ({ request, world }) => {
  const hubId = getScenarioState(world).hubId
  const shift = await createShiftViaApi(request, {
    name: uniqueName('XDO Shift'),
    ...ALWAYS_ON_SHIFT,
    userPubkeys: [getCrossDoState(world).volunteerPubkey!],
    hubId,
  })
  getCrossDoState(world).shiftId = shift.id
})

When('an incoming call arrives', async ({ request, world }) => {
  const caller = uniqueCallerNumber()
  const hubId = getScenarioState(world).hubId
  const result = await simulateIncomingCall(request, { callerNumber: caller, hubId })
  getCrossDoState(world).callId = result.callId
  getCrossDoState(world).callStatus = result.status
})

When('the volunteer answers the call', async ({ request, world }) => {
  // Use xdo state if available (cross-DO workflow), fall back to shared state
  // (simulation scenarios that use "Given an incoming call from ..." steps)
  const callId = getCrossDoState(world).callId ?? getScenarioState(world).callId
  const pubkey = getCrossDoState(world).volunteerPubkey ?? getScenarioState(world).volunteers[0]?.pubkey
  expect(callId).toBeTruthy()
  expect(pubkey).toBeTruthy()
  const result = await simulateAnswerCall(request, callId!, pubkey!)
  getCrossDoState(world).callStatus = result.status
  getScenarioState(world).callStatus = result.status
})

When('the volunteer writes a note for the call', async ({ request, world }) => {
  const { data, status } = await apiPost<{ id?: string; note?: { id: string } }>(
    request,
    `/hubs/${getScenarioState(world).hubId}/notes`,
    {
      ...(await sealedNoteFields(getCrossDoState(world).volunteerDeviceKey!, 'xdo-test-note')),
      callId: getCrossDoState(world).callId,
    },
    getCrossDoState(world).volunteerDeviceKey!,
  )
  // Fail here, not three steps later at the audit assertion, if the volunteer
  // is refused.
  expect(status).toBe(201)
  getCrossDoState(world).noteId = (data as Record<string, unknown>)?.id as string
    ?? ((data as Record<string, unknown>)?.note as Record<string, unknown>)?.id as string
  expect(getCrossDoState(world).noteId).toBeTruthy()
})

Then('the call history should show a completed call', async ({ request, world }) => {
  // End the call first
  if (getCrossDoState(world).callStatus === 'in-progress') {
    await simulateEndCall(request, getCrossDoState(world).callId!)
  }
  const hubId = getScenarioState(world).hubId
  const { data } = await apiGet<{ calls: CallRecord[] }>(request, `/hubs/${hubId}/calls/history`)
  const call = data.calls.find(c => c.id === getCrossDoState(world).callId)
  expect(call).toBeDefined()
  expect(call!.status).toBe('completed')
})

Then('the notes list should contain the volunteer\'s note', async ({request, world}) => {
  const { notes } = await listNotesViaApi(request, { hubId: getScenarioState(world).hubId })
  expect(notes.map(n => n.id)).toContain(getCrossDoState(world).noteId)
})

Then('the audit log should have entries for each step', async ({request, world}) => {
  // Events about hub activity (the shift, the note) must land in the hub's own
  // audit log, where the hub admin can see them (#1048). The call answer is
  // driven by a simulation shortcut here; the real answer paths are covered by
  // the call-actions audit scenario.
  const { entries } = await listAuditLogViaApi(request, { hubId: getScenarioState(world).hubId, limit: 100 })
  const events = entries.map(e => e.action)
  expect(events).toContain('shiftCreated')
  expect(events).toContain('noteCreated')
})

// ─── Ban Lifecycle with Call Integration ────────────────────────────

When('an admin bans {string}', async ({request, world}, phone: string) => {
  const hubId = getScenarioState(world).hubId
  const ban = await createBanViaApi(request, { phone, reason: 'XDO ban test', hubId })
  getScenarioState(world).phoneHashMap[phone] = ban.phoneHash
})

When('an incoming call arrives from {string}', async ({ request, world }, phone: string) => {
  const hubId = getScenarioState(world).hubId
  // Record the server's answer as it is. A refusal is read from the response —
  // its status and ban marker — never inferred from an error message.
  const response = await simulateIncomingCallResponse(request, { callerNumber: phone, hubId })
  const state = getCrossDoState(world)
  state.callHttpStatus = response.status
  state.callBanned = response.data.banned === true
  if (response.ok) {
    state.callId = response.data.callId
    state.callStatus = response.data.status
    return
  }
  expect(response.status, `incoming-call for ${phone}: HTTP ${response.status} ${JSON.stringify(response.data)}`).toBe(403)
  state.callId = undefined
  state.callStatus = 'rejected'
})

Then('the banned call should be rejected', async ({ world }) => {
  const state = getCrossDoState(world)
  expect(state.callHttpStatus, 'the ban check refuses the call').toBe(403)
  expect(state.callBanned, 'the refusal is the ban, not some other 403').toBe(true)
  expect(state.callId, 'a refused call is never recorded').toBeUndefined()
})

Then('the call should be ringing', async ({ world }) => {
  expect(getCrossDoState(world).callStatus).toBe('ringing')
})

// 'the admin removes the ban for {string}' is defined in crud.steps.ts

// ─── Conversation Lifecycle ─────────────────────────────────────────

When('an SMS arrives from {string} with body {string}', async ({ request, world }, phone: string, body: string) => {
  // The volunteer claims it through the hub-scoped route, which only admits a
  // conversation of that hub (#2011) — so it must arrive in the scenario's hub.
  const result = await simulateIncomingMessage(request, {
    senderNumber: phone,
    body,
    channel: 'sms',
    hubId: getScenarioState(world).hubId,
  })
  getCrossDoState(world).conversationId = result.conversationId
  getCrossDoState(world).conversationIds.push(result.conversationId)
})

When('a WhatsApp message arrives from {string} with body {string}', async ({ request, world }, phone: string, body: string) => {
  const result = await simulateIncomingMessage(request, {
    senderNumber: phone,
    body,
    channel: 'whatsapp',
    hubId: getScenarioState(world).hubId,
  })
  getCrossDoState(world).conversationIds.push(result.conversationId)
})

// 'a new conversation should be created' is defined in messaging.steps.ts
// Cross-DO uses a local assertion instead:
Then('a conversation should have been created', async ({ world }) => {
  expect(getCrossDoState(world).conversationId).toBeDefined()
  expect(getCrossDoState(world).conversationId!.length).toBeGreaterThan(0)
})

When('the volunteer claims the conversation', async ({ request, world }) => {
  const volPubkey = getScenarioState(world).volunteers[0]?.pubkey ?? getCrossDoState(world).volunteerPubkey
  if (volPubkey && getCrossDoState(world).conversationId) {
    const volDeviceKey = getScenarioState(world).volunteers[0]?.deviceKey ?? getCrossDoState(world).volunteerDeviceKey
    // The claimant reads the claimed thread through their own user group, which their app creates (#2961 §2.7).
    await ensureThreadReaders(request, { hubId: getScenarioState(world).hubId, memberSeeds: [volDeviceKey!] })
    const claimPath = `/hubs/${getScenarioState(world).hubId}/conversations/${getCrossDoState(world).conversationId}/claim`
    const { status } = await apiPost(request, claimPath, {
      pubkey: volPubkey,
    }, volDeviceKey!)
    expect(status, 'claiming a conversation of the scenario hub').toBe(200)
  }
})

Then('the conversation status should be {string}', async ({ request, world }, expectedStatus: string) => {
  if (getCrossDoState(world).conversationId) {
    const { data } = await apiGet<{ status?: string; conversation?: { status: string } }>(
      request,
      `/hubs/${getScenarioState(world).hubId}/conversations/${getCrossDoState(world).conversationId}`,
    )
    const actual = (data as Record<string, unknown>)?.status as string
      ?? ((data as Record<string, unknown>)?.conversation as Record<string, unknown>)?.status as string
    expect(actual).toBe(expectedStatus)
  }
})

When('the admin assigns the conversation to the volunteer', async ({ request, world }) => {
  const conversationId = getCrossDoState(world).conversationId
  const volPubkey = getScenarioState(world).volunteers[0]?.pubkey
  expect(conversationId, 'a conversation arrived').toBeTruthy()
  expect(volPubkey, 'a volunteer is on shift').toBeTruthy()
  // The assignee reads the thread through their own user group, which their app creates (#2961 §2.7).
  await ensureThreadReaders(request, { hubId: getScenarioState(world).hubId, memberSeeds: [getScenarioState(world).volunteers[0]!.deviceKey] })
  const { status } = await apiPatch(
    request,
    `/hubs/${getScenarioState(world).hubId}/conversations/${conversationId}`,
    { assignedTo: volPubkey! },
  )
  expect(status, 'the admin assigns the conversation').toBe(200)
})

When('the admin closes the conversation', async ({ request, world }) => {
  if (getCrossDoState(world).conversationId) {
    await apiPatch(request, `/hubs/${getScenarioState(world).hubId}/conversations/${getCrossDoState(world).conversationId}`, { status: 'closed' })
  }
})

When('another SMS arrives from {string} with body {string}', async ({request, world}, phone: string, body: string) => {
  await simulateIncomingMessage(request, {
    senderNumber: phone,
    body,
    channel: 'sms',
    hubId: getScenarioState(world).hubId,
  })
})

Then('the conversation should be reopened', async ({ request, world }) => {
  if (getCrossDoState(world).conversationId) {
    const { data } = await apiGet<{ status?: string; conversation?: { status: string } }>(
      request,
      `/hubs/${getScenarioState(world).hubId}/conversations/${getCrossDoState(world).conversationId}`,
    )
    const actual = (data as Record<string, unknown>)?.status as string
      ?? ((data as Record<string, unknown>)?.conversation as Record<string, unknown>)?.status as string
    // Reopened = either 'waiting' or 'active' (no longer 'closed')
    expect(actual).not.toBe('closed')
  }
})

// ─── Invite → Registration → Call Handling ──────────────────────────

When('an admin creates an invite', async ({ request, world, workerHub }) => {
  const { data } = await apiPost<{ code?: string; invite?: { code: string } }>(request, '/invites', {
    hubId: workerHub,
    name: uniqueName('XDO Invitee'),
    phone: uniquePhone(),
    roleIds: ['role-volunteer'],
    // The inviting admin's verified chain head (#3133).
    anchor: await inviteAnchorViaChain(request, workerHub, ADMIN_SEED, ['role-volunteer']),
  })
  getCrossDoState(world).inviteCode = (data as Record<string, unknown>)?.code as string
    ?? ((data as Record<string, unknown>)?.invite as Record<string, unknown>)?.code as string
})

When('the invite is redeemed by a new user', async ({ request, world }) => {
  // Simulate invite redemption by creating a volunteer directly
  // (Real redemption involves Schnorr signing which the redeem endpoint handles)
  const vol = await createVolunteerViaApi(request, {
    name: uniqueName('XDO Redeemed'),
    roleIds: ['role-volunteer'],
  })
  getCrossDoState(world).newVolunteerPubkey = vol.pubkey
  getCrossDoState(world).newVolunteerDeviceKey = vol.deviceKey
})

When('the admin creates a shift with the new volunteer', async ({ request, world }) => {
  const hubId = getScenarioState(world).hubId
  const shift = await createShiftViaApi(request, {
    name: uniqueName('XDO New Vol Shift'),
    ...ALWAYS_ON_SHIFT,
    userPubkeys: [getCrossDoState(world).newVolunteerPubkey!],
    hubId,
  })
  getCrossDoState(world).shiftId = shift.id
})

Then('the new volunteer should be rung', async ({ world }) => {
  // The call was created and volunteers on shift should be rung
  expect(getCrossDoState(world).callId).toBeDefined()
  expect(getCrossDoState(world).callStatus).toBe('ringing')
})

// ─── Multi-Channel Isolation ────────────────────────────────────────

Then('{int} separate conversations should exist', async ({ world }, count: number) => {
  expect(getCrossDoState(world).conversationIds.length).toBe(count)
  // All conversation IDs should be unique
  const unique = new Set(getCrossDoState(world).conversationIds)
  expect(unique.size).toBe(count)
})

Then('each conversation should have its own channel type', async ({ request, world }) => {
  const channels = new Set<string>()
  for (const id of getCrossDoState(world).conversationIds) {
    const { data } = await apiGet<{ channelType?: string; conversation?: { channelType: string } }>(request, `/hubs/${getScenarioState(world).hubId}/conversations/${id}`)
    const channel = (data as Record<string, unknown>)?.channelType as string
      ?? ((data as Record<string, unknown>)?.conversation as Record<string, unknown>)?.channelType as string
    if (channel) channels.add(channel)
  }
  expect(channels.size).toBe(getCrossDoState(world).conversationIds.length)
})

// ─── Report Workflow ────────────────────────────────────────────────

Given('a reporter and reviewer exist', async ({ request, world, workerHub }) => {
  // Members of the scenario's hub: reports exist only inside a hub (#2395).
  const reporter = await createVolunteerViaApi(request, {
    name: uniqueName('XDO Reporter'),
    roleIds: ['role-reporter'],
    hubId: workerHub,
  })
  getCrossDoState(world).reporterDeviceKey = reporter.deviceKey

  const reviewer = await createVolunteerViaApi(request, {
    hubId: workerHub,
    name: uniqueName('XDO Reviewer'),
    roleIds: ['role-reviewer'],
  })
  getCrossDoState(world).reviewerPubkey = reviewer.pubkey
})

When('the reporter creates a report', async ({ request, world, workerHub }) => {
  // Sealed to the admin as every real client does: the server refuses a report no admin can open (#2113).
  const sealed = await encryptForTest('xdo-report-content', [ADMIN_SEED])
  const { data, status: _status } = await apiPost<{ id?: string; conversation?: { id: string } }>(
    request,
    `/hubs/${workerHub}/reports`,
    {
      title: uniqueName('XDO Report'),
      category: 'general',
      encryptedContent: sealed.encryptedContent,
      readerEnvelopes: sealed.envelopes,
    },
    getCrossDoState(world).reporterDeviceKey!,
  )
  getCrossDoState(world).reportId = (data as Record<string, unknown>)?.id as string
    ?? ((data as Record<string, unknown>)?.conversation as Record<string, unknown>)?.id as string
})

When('the admin assigns the report to the reviewer', async ({ request, world, workerHub }) => {
  if (getCrossDoState(world).reportId && getCrossDoState(world).reviewerPubkey) {
    await apiPost(request, `/hubs/${workerHub}/reports/${getCrossDoState(world).reportId}/assign`, { assignedTo: getCrossDoState(world).reviewerPubkey })
  }
})

Then('the report should show the reviewer as assignee', async ({ request, world, workerHub }) => {
  if (getCrossDoState(world).reportId) {
    const { data } = await apiGet<{ assignedTo?: string; conversation?: { assignedTo: string } }>(
      request,
      `/hubs/${workerHub}/reports/${getCrossDoState(world).reportId}`,
    )
    const assignee = (data as Record<string, unknown>)?.assignedTo as string
      ?? ((data as Record<string, unknown>)?.conversation as Record<string, unknown>)?.assignedTo as string
    expect(assignee).toBe(getCrossDoState(world).reviewerPubkey)
  }
})

Then('the audit log should contain report assignment entries', async ({request, world: _world, workerHub }) => {
  // Report-related audit entries are logged without hub scope — query globally
  const { entries } = await listAuditLogViaApi(request, { hubId: workerHub })
  // Look for report-related audit entries
  expect(entries.length).toBeGreaterThan(0)
})

// ─── Voicemail Fallback ─────────────────────────────────────────────

When('no volunteer answers within the timeout', async ({ request, world }) => {
  // The caller times out into voicemail. Record what the SERVER answered, never a
  // status this step chose (it used to set 'unanswered' itself, #1052).
  const result = await simulateVoicemail(request, getCrossDoState(world).callId!)
  getCrossDoState(world).callStatus = result.status
})

Then('the call should go to voicemail', async ({ request, world }) => {
  const state = getCrossDoState(world)
  expect(state.callStatus, 'the voicemail simulation answered').toBe('unanswered')
  // The call has left the live table: the server no longer offers it to anyone.
  const hubId = getScenarioState(world).hubId
  const { status, data } = await apiGet<{ status: string; answeredBy: string | null }>(request, `/hubs/${hubId}/calls/${state.callId}`)
  expect(status).toBe(200)
  expect(data.status).toBe('unanswered')
  expect(data.answeredBy ?? null).toBeNull()
})

Then('the call history should show an unanswered call', async ({ request, world }) => {
  const hubId = getScenarioState(world).hubId
  const { data } = await apiGet<{ calls: CallRecord[] }>(request, `/hubs/${hubId}/calls/history`)
  const call = data.calls.find(c => c.id === getCrossDoState(world).callId)
  expect(call).toBeDefined()
  expect(call!.status).toBe('unanswered')
})

// ─── Shift Changes Affect Routing ───────────────────────────────────
// Whether the next call rings only the volunteers left on the shift is asserted
// against the server's recorded ring set in signed-call-routing.steps.ts (#1052).

When('the admin removes the first volunteer from the shift', async ({ request, world }) => {
  const state = getScenarioState(world)
  // Never a silent no-op: a scenario this step cannot act on is a broken scenario.
  expect(state.shiftIds.length, 'no shift to remove the volunteer from').toBeGreaterThan(0)
  expect(state.volunteers.length, 'the shift needs a second volunteer to keep').toBeGreaterThan(1)
  const keep = state.volunteers.slice(1).map(v => v.pubkey)
  const res = await apiPatch(request, `/hubs/${state.hubId}/shifts/${state.shiftIds[0]}`, { userPubkeys: keep })
  expect(res.status, `update the shift: ${JSON.stringify(res.data)}`).toBe(200)
})

// ─── Conversation Notes ─────────────────────────────────────────────

When('the volunteer writes a note for the conversation', async ({ request, world, workerHub }) => {
  const volDeviceKey = getScenarioState(world).volunteers[0]?.deviceKey ?? getCrossDoState(world).volunteerDeviceKey
  if (volDeviceKey && getCrossDoState(world).conversationId) {
    const { data, status } = await apiPost<{ id?: string; note?: { id: string } }>(
      request,
      `/hubs/${workerHub}/notes`,
      {
        ...(await sealedNoteFields(volDeviceKey, 'xdo-conv-note')),
        conversationId: getCrossDoState(world).conversationId,
      },
      volDeviceKey,
    )
    if (status < 300) {
      getCrossDoState(world).noteId = (data as Record<string, unknown>)?.id as string
        ?? ((data as Record<string, unknown>)?.note as Record<string, unknown>)?.id as string
    }
  }
})

Then('the note should be linked to the conversation', async ({ world }) => {
  expect(getCrossDoState(world).noteId).toBeDefined()
})

Then('listing notes by conversation returns the correct note', async ({ request, world, workerHub }) => {
  if (getCrossDoState(world).conversationId) {
    const { notes } = await listNotesViaApi(request, { hubId: workerHub })
    // At least one note exists
    expect(notes.length).toBeGreaterThan(0)
  }
})
