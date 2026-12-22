/**
 * Proving who is recovering an account: the unauthenticated half of the recovery
 * ceremony (start, enter the code, complete) and what it refuses.
 *
 * Shares the hub, group and ceremony that recovery-group.steps.ts sets up. The
 * code itself goes out over Signal, which no test can read, so scenarios that
 * enter one start from a session seeded with a known code. The server hashes it
 * with its own secret, and `POST /initiate/verify` checks it for real.
 */
import { createHmac } from 'node:crypto'
import { expect, type APIRequestContext } from '@playwright/test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { SIGCHAIN_GENESIS_SEQ } from '@protocol/schemas/sigchain'
import type { RecoveryContributeResponse, RecoveryInitiateResponse, RecoveryInitiateVerifyResponse } from '@protocol/schemas/recovery-group'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import { Given, When, Then, Before, getState, setState } from './fixtures'
import { getSharedState, setLastResponse } from './shared-state'
import { computeSigchainLinkHash, RECOVERY_GROUP_STATE_KEY, type RecoveryGroupState } from './recovery-group.steps'
import {
  ADMIN_SEED,
  addHubMemberViaApi,
  apiGet,
  apiPost,
  apiPut,
  createUserViaApi,
  devPost,
  generateTestKeypair,
  listAuditLogViaApi,
  readJsonResponse,
  simulatedClientIp,
  updateUserViaApi,
} from '../../api-helpers'
import { harnessClientHeaders } from '../../dev-surface-secret'
import { TestDB } from '../../db-helpers'

type JsonResponse<T = unknown> = { status: number; data: T }
type Ceremony = NonNullable<RecoveryGroupState['ceremony']>

interface RecoveryVerificationState {
  person?: { seedHex: string; pubkey: string }
  sessionId?: string
  code?: string
  otherMemberPubkey?: string
  /** Recoveries whose shares were sent at the same moment. */
  roundSessionIds?: string[]
}

const STATE_KEY = 'recovery_verification'
const getS = (world: Record<string, unknown>): RecoveryVerificationState =>
  getState<RecoveryVerificationState>(world, STATE_KEY)

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is not set up in this scenario`)
  return value
}

function hubOf(world: Record<string, unknown>): string {
  return required(getState<RecoveryGroupState>(world, RECOVERY_GROUP_STATE_KEY).hubId, 'The hub')
}

function ceremonyOf(world: Record<string, unknown>): Ceremony {
  return required(getState<RecoveryGroupState>(world, RECOVERY_GROUP_STATE_KEY).ceremony, 'The recovery ceremony')
}

Before(async ({ world }) => {
  setState<RecoveryVerificationState>(world, STATE_KEY, {})
})

/** A request from a caller with no account, as its own client. */
async function publicPost<T = unknown>(request: APIRequestContext, path: string, body: unknown): Promise<JsonResponse<T>> {
  const res = await request.post(`/api/recovery-group${path}`, {
    headers: { 'Content-Type': 'application/json', ...harnessClientHeaders(simulatedClientIp()) },
    data: body,
  })
  return readJsonResponse<T>(res) as Promise<JsonResponse<T>>
}

async function publicGet(request: APIRequestContext, path: string): Promise<JsonResponse> {
  return readJsonResponse(await request.get(`/api/recovery-group${path}`, { headers: harnessClientHeaders(simulatedClientIp()) }))
}

// ── Starting a recovery ─────────────────────────────────────────────

/**
 * Register a Signal contact the way a client does: hash the normalized number
 * with the key the server derives for this user, and send only the hash.
 */
async function registerSignalContact(request: APIRequestContext, seedHex: string, number: string): Promise<void> {
  const { status, data } = await apiGet<{ hmacKey: string }>(request, '/signal-notification/hmac-key', seedHex)
  expect(status).toBe(200)
  const identifierHash = createHmac('sha256', data.hmacKey).update(number.replace(/[\s().-]/g, '')).digest('hex')
  const put = await apiPut(request, '/signal-notification/contact', {
    identifierHash,
    identifierCiphertext: `ciphertext-${identifierHash.slice(0, 8)}`,
    identifierEnvelope: [{ recipientPubkey: '00'.repeat(32), encryptedKey: 'envelope' }],
    identifierType: 'phone',
  }, seedHex)
  expect(put.status).toBe(200)
}

Given('a member of the hub who registered the Signal contact {string}', async ({ request, world }, number: string) => {
  const person = await createUserViaApi(request)
  await addHubMemberViaApi(request, hubOf(world), person.pubkey)
  await registerSignalContact(request, person.seedHex, number)
  getS(world).person = person
})

Given('someone outside the hub who registered the Signal contact {string}', async ({ request, world }, number: string) => {
  const person = await createUserViaApi(request)
  await registerSignalContact(request, person.seedHex, number)
  getS(world).person = person
})

Given("the member's account is deactivated", async ({ request, world }) => {
  await updateUserViaApi(request, required(getS(world).person, 'The member').pubkey, { active: false })
})

async function startRecovery(request: APIRequestContext, hubId: string, userIdentifier: string) {
  return publicPost<RecoveryInitiateResponse>(request, '/initiate', {
    hubId, userIdentifier, newDevicePubkey: generateTestKeypair().pubkey,
  })
}

When('a new device starts a recovery with {string}', async ({ request, world }, number: string) => {
  setLastResponse(world, await startRecovery(request, hubOf(world), number))
})

Then("a recovery is waiting for the member's code", async ({ request, world }) => {
  const { pubkey } = required(getS(world).person, 'The member')
  const answer = getSharedState(world).lastResponse?.data as RecoveryInitiateResponse
  // The answer does not wait for the recovery to be stored: that would show a member was found.
  await expect.poll(async () => {
    const { status, data } = await apiGet<Array<{ sessionId: string; userPubkey: string; status: string }>>(
      request, `/recovery-group/sessions?hubId=${hubOf(world)}`, ADMIN_SEED,
    )
    expect(status).toBe(200)
    return data.map(({ sessionId, userPubkey, status }) => ({ sessionId, userPubkey, status }))
  }).toEqual([{ sessionId: answer.sessionId, userPubkey: pubkey, status: 'pending' }])
})

Then('no recovery is waiting for that person', async ({ world }) => {
  expect(await TestDB.countRows('recovery_sessions', 'user_pubkey', required(getS(world).person, 'The person').pubkey)).toBe(0)
})

Then('the answer is the one a contact nobody registered gets', async ({ request, world }) => {
  const nobody = await startRecovery(request, hubOf(world), '+15550000000')
  const answer = getSharedState(world).lastResponse as JsonResponse<RecoveryInitiateResponse>
  expect(answer.data.sessionId).toMatch(/^[0-9a-f-]{36}$/)
  // Everything but the random session id, so a code or a "not sent" cannot slip in.
  expect({ ...answer, data: { ...answer.data, sessionId: '' } })
    .toEqual({ ...nobody, data: { ...nobody.data, sessionId: '' } })
})

// ── Answering the code ──────────────────────────────────────────────

const randomCode = (): string => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0')

/** Any code but the right one. */
const wrongCode = (right: string): string => String((Number(right) + 1) % 1_000_000).padStart(6, '0')

async function seedPendingRecovery(request: APIRequestContext, world: Record<string, unknown>, expiresInMs: number): Promise<void> {
  const s = getS(world)
  s.person = await createUserViaApi(request)
  s.code = randomCode()
  const { status, data } = await devPost<{ sessionId: string }>(request, '/test-recovery-seed-session', {
    hubId: hubOf(world),
    userPubkey: s.person.pubkey,
    newDevicePubkey: generateTestKeypair().pubkey,
    status: 'pending',
    expiresInMs,
    verificationCode: s.code,
  })
  expect(status).toBe(200)
  s.sessionId = data.sessionId
}

Given("a recovery waiting for the member's code", async ({ request, world }) => {
  await seedPendingRecovery(request, world, 60 * 60_000)
})

Given('a recovery whose code expired', async ({ request, world }) => {
  await seedPendingRecovery(request, world, -1000)
})

async function enterCode(request: APIRequestContext, sessionId: string, verificationCode: string) {
  return publicPost<RecoveryInitiateVerifyResponse>(request, '/initiate/verify', { sessionId, verificationCode })
}

function pendingOf(world: Record<string, unknown>): { sessionId: string; code: string } {
  const { sessionId, code } = getS(world)
  return { sessionId: required(sessionId, 'The recovery'), code: required(code, 'The code') }
}

When('the new device enters the right code', async ({ request, world }) => {
  const { sessionId, code } = pendingOf(world)
  setLastResponse(world, await enterCode(request, sessionId, code))
})

When('the new device enters a wrong code', async ({ request, world }) => {
  const { sessionId, code } = pendingOf(world)
  setLastResponse(world, await enterCode(request, sessionId, wrongCode(code)))
})

When('the new device enters a wrong code {int} times', async ({ request, world }, times: number) => {
  const { sessionId, code } = pendingOf(world)
  for (let i = 0; i < times; i++) {
    expect((await enterCode(request, sessionId, wrongCode(code))).status).toBe(400)
  }
})

When('{int} wrong codes are entered at the same moment', async ({ request, world }, count: number) => {
  const { sessionId, code } = pendingOf(world)
  const answers = await Promise.all(Array.from({ length: count }, () => enterCode(request, sessionId, wrongCode(code))))
  expect(answers.map(a => a.status)).toEqual(answers.map(() => 400))
})

Then('the code is refused', async ({ world }) => {
  // One answer for wrong, used, expired, exhausted and invented.
  expect(getSharedState(world).lastResponse).toEqual({ status: 400, data: { error: 'Invalid or expired verification code' } })
})

async function recoveryStatus(request: APIRequestContext, sessionId: string) {
  const { status, data } = await apiGet<{ status: string; expiresAt: string; contributionCount: number }>(request, `/recovery-group/session/${sessionId}`, ADMIN_SEED)
  expect(status).toBe(200)
  return data
}

Then('the recovery is {string}', async ({ request, world }, expected: string) => {
  expect((await recoveryStatus(request, pendingOf(world).sessionId)).status).toBe(expected)
})

Then("the recovery's waiting period of {int} hours has just started", async ({ request, world }, hours: number) => {
  const { expiresAt } = await recoveryStatus(request, pendingOf(world).sessionId)
  expect(Date.parse(expiresAt)).toBe(Date.parse((getSharedState(world).lastResponse?.data as RecoveryInitiateVerifyResponse).expiresAt))
  const remaining = Date.parse(expiresAt) - Date.now()
  expect(remaining).toBeLessThanOrEqual(hours * 3_600_000)
  expect(remaining).toBeGreaterThan(hours * 3_600_000 - 5 * 60_000)
})

Then('a share holder cannot submit a share to it', async ({ request, world }) => {
  // The admin is an enrolled holder ("a recovery group is enrolled for the hub").
  const { sessionId } = pendingOf(world)
  const { status } = await apiPost(request, `/recovery-group/session/${sessionId}/contribute`, {
    encryptedShare: 'share', contributorSignature: 'a'.repeat(128),
  }, ADMIN_SEED)
  expect(status).toBe(400)
  expect(await TestDB.countRows('recovery_session_contributions', 'session_id', sessionId)).toBe(0)
})

Then('a wrong code gets the same answer for that recovery and an invented one', async ({ request, world }) => {
  const { sessionId, code } = pendingOf(world)
  const real = await enterCode(request, sessionId, wrongCode(code))
  expect(real).toEqual(await enterCode(request, crypto.randomUUID(), wrongCode(code)))
})

Then('completing it gets the same answer for that recovery and an invented one', async ({ request, world }) => {
  const device = generateTestKeypair()
  const attempt = (sessionId: string) => sendCompletion(request, sessionId, device, { sessionId, contributingHolderPubkeys: [] })
  expect(await attempt(pendingOf(world).sessionId)).toEqual(await attempt(crypto.randomUUID()))
})

Then('asking for its envelope gets the same answer for that recovery and an invented one', async ({ request, world }) => {
  const attempt = (sessionId: string) => publicGet(request, `/user-envelope/${hubOf(world)}?sessionId=${sessionId}`)
  expect(await attempt(pendingOf(world).sessionId)).toEqual(await attempt(crypto.randomUUID()))
})

// ── Completing ──────────────────────────────────────────────────────

/** Send the recovering device's first sigchain link, signed by `signer`. */
async function sendCompletion(
  request: APIRequestContext,
  sessionId: string,
  signer: { seedHex: string; pubkey: string },
  payload: { sessionId: string; contributingHolderPubkeys: string[] },
): Promise<JsonResponse> {
  const timestamp = new Date().toISOString()
  const signerDeviceId = `recovered-device-${signer.pubkey.slice(0, 8)}`
  const hash = computeSigchainLinkHash(SIGCHAIN_GENESIS_SEQ, null, payload, signerDeviceId, signer.pubkey, timestamp)
  return publicPost(request, `/session/${sessionId}/complete`, {
    sigchainSeqNo: SIGCHAIN_GENESIS_SEQ,
    sigchainPayload: payload,
    signature: bytesToHex(ed25519.sign(hexToBytes(hash), hexToBytes(signer.seedHex))),
    prevHash: null,
    hash,
    signerDeviceId,
    timestamp,
  })
}

const newDevice = (cer: Ceremony) => ({ seedHex: cer.newDeviceSeedHex, pubkey: cer.newDeviceEdPubkey })
const holderPubkeys = (cer: Ceremony): string[] => cer.contributingHolders.map(h => h.pubkey)

const contribute = (request: APIRequestContext, sessionId: string, holderSeedHex: string) =>
  apiPost<RecoveryContributeResponse>(request, `/recovery-group/session/${sessionId}/contribute`, {
    encryptedShare: 'share', contributorSignature: 'a'.repeat(128),
  }, holderSeedHex)

async function submitShare(request: APIRequestContext, sessionId: string, holderSeedHex: string): Promise<void> {
  expect((await contribute(request, sessionId, holderSeedHex)).status).toBe(200)
}

async function seedCeremony(
  request: APIRequestContext,
  world: Record<string, unknown>,
  opts: { userPubkey: string; status: 'verified' | 'active'; expiresInMs: number },
): Promise<string> {
  const { status, data } = await devPost<{ sessionId: string }>(request, '/test-recovery-seed-session', {
    hubId: hubOf(world), newDevicePubkey: ceremonyOf(world).newDeviceEdPubkey, ...opts,
  })
  expect(status).toBe(200)
  return data.sessionId
}

Given("the recovery's waiting period is still running", async ({ request, world }) => {
  const cer = ceremonyOf(world)
  cer.sessionId = await seedCeremony(request, world, {
    userPubkey: cer.recoveringUserPubkey, status: 'verified', expiresInMs: 60 * 60_000,
  })
})

// ── Shares arriving ─────────────────────────────────────────────────

When('both holders submit their shares at the same moment, for {int} recoveries', async ({ request, world }, count: number) => {
  const cer = ceremonyOf(world)
  const sessionIds: string[] = []
  for (let i = 0; i < count; i++) {
    const sessionId = await seedCeremony(request, world, {
      userPubkey: cer.recoveringUserPubkey, status: 'verified', expiresInMs: 60 * 60_000,
    })
    const answers = await Promise.all(cer.contributingHolders.map(h => contribute(request, sessionId, h.seedHex)))
    expect(answers.map(a => a.status)).toEqual(answers.map(() => 200))
    sessionIds.push(sessionId)
  }
  getS(world).roundSessionIds = sessionIds
})

Then('every one of those {int} recoveries is {string} with {int} shares', async ({ request, world }, count: number, expected: string, shares: number) => {
  const sessionIds = required(getS(world).roundSessionIds, 'The recoveries')
  const found: Array<{ status: string; contributionCount: number }> = []
  for (const sessionId of sessionIds) {
    const { status, contributionCount } = await recoveryStatus(request, sessionId)
    found.push({ status, contributionCount })
  }
  expect(found).toEqual(Array.from({ length: count }, () => ({ status: expected, contributionCount: shares })))
})

When('the first holder submits their share {int} times at the same moment', async ({ request, world }, times: number) => {
  const cer = ceremonyOf(world)
  const answers = await Promise.all(Array.from({ length: times }, () =>
    contribute(request, cer.sessionId, cer.contributingHolders[0].seedHex)))
  expect(answers.map(a => a.status)).toEqual(answers.map(() => 200))
})

Then('the recovery is left {string} with {int} share(s)', async ({ request, world }, expected: string, shares: number) => {
  const { status, contributionCount } = await recoveryStatus(request, ceremonyOf(world).sessionId)
  expect({ status, contributionCount }).toEqual({ status: expected, contributionCount: shares })
})

When('only the first holder submits their share', async ({ request, world }) => {
  const cer = ceremonyOf(world)
  await submitShare(request, cer.sessionId, cer.contributingHolders[0].seedHex)
})

When('the new device completes the recovery naming both holders', async ({ request, world }) => {
  const cer = ceremonyOf(world)
  const payload = { sessionId: cer.sessionId, contributingHolderPubkeys: holderPubkeys(cer) }
  setLastResponse(world, await sendCompletion(request, cer.sessionId, newDevice(cer), payload))
})

When('the new device completes the recovery naming the first holder twice', async ({ request, world }) => {
  const cer = ceremonyOf(world)
  const [first] = holderPubkeys(cer)
  const payload = { sessionId: cer.sessionId, contributingHolderPubkeys: [first, first] }
  setLastResponse(world, await sendCompletion(request, cer.sessionId, newDevice(cer), payload))
})

When('the same device tries to recover another member of the hub with those shares', async ({ request, world }) => {
  const cer = ceremonyOf(world)
  const other = await createUserViaApi(request)
  await addHubMemberViaApi(request, hubOf(world), other.pubkey)
  getS(world).otherMemberPubkey = other.pubkey
  // Seeded as far along as a recovery gets, so only the shares are missing.
  const sessionId = await seedCeremony(request, world, { userPubkey: other.pubkey, status: 'active', expiresInMs: -1000 })
  const payload = { sessionId, contributingHolderPubkeys: holderPubkeys(cer) }
  setLastResponse(world, await sendCompletion(request, sessionId, newDevice(cer), payload))
})

When('the new device completes the recovery with a link naming a different recovery', async ({ request, world }) => {
  const cer = ceremonyOf(world)
  const payload = { sessionId: crypto.randomUUID(), contributingHolderPubkeys: holderPubkeys(cer) }
  setLastResponse(world, await sendCompletion(request, cer.sessionId, newDevice(cer), payload))
})

When('a different device signs the completion', async ({ request, world }) => {
  const cer = ceremonyOf(world)
  const payload = { sessionId: cer.sessionId, contributingHolderPubkeys: holderPubkeys(cer) }
  // It claims to be the requesting device, but holds its own key.
  const impostor = { seedHex: generateTestKeypair().seedHex, pubkey: cer.newDeviceEdPubkey }
  setLastResponse(world, await sendCompletion(request, cer.sessionId, impostor, payload))
})

async function devicesAdded(userPubkey: string): Promise<number> {
  return TestDB.countRows('sigchain_links', 'user_pubkey', userPubkey)
}

Then("no device was added to the member's account", async ({ world }) => {
  expect(await devicesAdded(ceremonyOf(world).recoveringUserPubkey)).toBe(0)
})

Then("no device was added to the other member's account", async ({ world }) => {
  expect(await devicesAdded(required(getS(world).otherMemberPubkey, 'The other member'))).toBe(0)
})

Then("exactly {int} device was added to the member's account", async ({ world }, count: number) => {
  expect(await devicesAdded(ceremonyOf(world).recoveringUserPubkey)).toBe(count)
})

Then('no device was added and the envelope stays sealed', async ({ request, world }) => {
  const cer = ceremonyOf(world)
  expect(await devicesAdded(cer.recoveringUserPubkey)).toBe(0)
  const { status, data } = await publicGet(request, `/user-envelope/${hubOf(world)}?sessionId=${cer.sessionId}`)
  expect(status).toBe(403)
  expect(data).not.toHaveProperty('envelope')
})

Then("the hub's audit log records the recovery once", async ({ request, world }) => {
  const cer = ceremonyOf(world)
  const { entries } = await listAuditLogViaApi(request, { hubId: hubOf(world), limit: 200 })
  const recorded = entries.filter(e => e.action === 'recoveryCompleted')
  expect(recorded).toHaveLength(1)
  expect(recorded[0]).toMatchObject({
    actorPubkey: cer.recoveringUserPubkey,
    details: { sessionId: cer.sessionId, newDevicePubkey: cer.newDeviceEdPubkey },
  })
})
