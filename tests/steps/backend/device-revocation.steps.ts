/**
 * Revoking a device ends every session and key it holds (#3945).
 *
 * The phone is the member's signing key: it signs requests and registers the
 * passkey whose real ceremony (tests/helpers/software-authenticator.ts) signs
 * it in. The laptop is a second registered device with keys of its own; it
 * has no way to sign requests as the member yet (fresh per-device signing keys
 * are #1972), so its session is minted bound to its key by the dev surface,
 * the one seeded step here.
 */
import { expect, type APIRequestContext } from '@playwright/test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { buildAuthMessage, randomAuthNonce } from '@shared/auth-message'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { Given, When, Then, Before, getState, setState } from './fixtures'
import { setLastResponse } from './shared-state'
import {
  authHeaders,
  createUserViaApi,
  devPost,
  generateTestKeypair,
  readJsonResponse,
  registerDeviceKeyViaApi,
  simulatedClientIp,
} from '../../api-helpers'
import { devSurfaceHeaders, harnessClientHeaders } from '../../dev-surface-secret'
import { assertPasskey, createPasskey, type SoftwareCredential } from '../../helpers/software-authenticator'

const BASE_URL = process.env.TEST_HUB_URL ?? 'http://localhost:3000'

interface Member { seedHex: string; pubkey: string }
interface Laptop { ed25519Pubkey: string; x25519Pubkey: string }
interface Device { id: string; ed25519Pubkey: string | null }
type Response = { status: number; data: unknown }

interface RevocationState {
  clientIp: string
  member?: Member
  laptop?: Laptop
  phoneDeviceId?: string
  laptopDeviceId?: string
  passkey?: SoftwareCredential
  phoneSession?: string
  laptopSession?: string
  signIns: Response[]
  passkeySignIn?: Response
}

const STATE_KEY = 'device_revocation'
const getS = (world: Record<string, unknown>): RevocationState => getState<RevocationState>(world, STATE_KEY)

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`No ${what} in this scenario`)
  return value
}

Before(async ({ world }) => {
  setState<RevocationState>(world, STATE_KEY, { clientIp: simulatedClientIp(), signIns: [] })
})

// ── Requests ────────────────────────────────────────────────────────

type Credential = { session: string } | { key: string }

async function send(
  request: APIRequestContext,
  world: Record<string, unknown>,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  as: Credential | null,
  body?: unknown,
): Promise<Response> {
  const auth = as === null
    ? { 'Content-Type': 'application/json', ...devSurfaceHeaders() }
    : 'session' in as
      ? { Authorization: `Session ${as.session}`, 'Content-Type': 'application/json', ...devSurfaceHeaders() }
      : authHeaders(as.key, method, path)
  const res = await request.fetch(path, {
    method,
    headers: { ...auth, ...harnessClientHeaders(getS(world).clientIp) },
    ...(body === undefined ? {} : { data: body }),
  })
  return readJsonResponse(res)
}

/**
 * The routes a device's access is checked on: reads across five routers and a
 * write. Saying "not on break" is the write: it is the member's own state and
 * leaves it as it was.
 */
function authenticatedRoutes(world: Record<string, unknown>): Array<{ method: 'GET' | 'PATCH'; path: string; body?: unknown }> {
  const member = required(getS(world).member, 'member')
  return [
    { method: 'GET', path: '/api/auth/me' },
    { method: 'GET', path: '/api/devices' },
    { method: 'GET', path: '/api/sessions' },
    { method: 'GET', path: '/api/webauthn/credentials' },
    { method: 'GET', path: `/api/users/${member.pubkey}/sigchain` },
    { method: 'PATCH', path: '/api/auth/me/availability', body: { onBreak: false } },
  ]
}

async function statusesOn(request: APIRequestContext, world: Record<string, unknown>, as: Credential): Promise<Record<string, number>> {
  const statuses: Record<string, number> = {}
  for (const route of authenticatedRoutes(world)) {
    const { status } = await send(request, world, route.method, route.path, as, route.body)
    statuses[`${route.method} ${route.path}`] = status
  }
  return statuses
}

async function expectRefusedEverywhere(request: APIRequestContext, world: Record<string, unknown>, as: Credential): Promise<void> {
  const statuses = await statusesOn(request, world, as)
  expect(statuses).toEqual(Object.fromEntries(Object.keys(statuses).map(route => [route, 401])))
}

async function expectWorksEverywhere(request: APIRequestContext, world: Record<string, unknown>, as: Credential): Promise<void> {
  const statuses = await statusesOn(request, world, as)
  expect(statuses).toEqual(Object.fromEntries(Object.keys(statuses).map(route => [route, 200])))
}

async function listDevices(request: APIRequestContext, world: Record<string, unknown>, as: Credential): Promise<Device[]> {
  const { status, data } = await send(request, world, 'GET', '/api/devices', as)
  expect(status).toBe(200)
  return (data as { devices: Device[] }).devices
}

// ── Passkeys ────────────────────────────────────────────────────────

async function passkeySignIn(request: APIRequestContext, world: Record<string, unknown>): Promise<Response> {
  const options = await send(request, world, 'POST', '/api/webauthn/login/options', null, {})
  expect(options.status).toBe(200)
  const { challenge, challengeId } = options.data as { challenge: string; challengeId: string }
  const assertion: AuthenticationResponseJSON = assertPasskey(required(getS(world).passkey, 'passkey'), challenge, new URL(BASE_URL).origin)
  return send(request, world, 'POST', '/api/webauthn/login/verify', null, { assertion, challengeId })
}

// ── Given ───────────────────────────────────────────────────────────

Given('a member whose phone and laptop are both registered devices', async ({ request, world }) => {
  const s = getS(world)
  const member = await createUserViaApi(request)
  s.member = { seedHex: member.seedHex, pubkey: member.pubkey }
  await registerDeviceKeyViaApi(request, member.seedHex)

  const laptop: Laptop = { ed25519Pubkey: generateTestKeypair().pubkey, x25519Pubkey: generateTestKeypair().pubkey }
  s.laptop = laptop
  const registered = await send(request, world, 'POST', '/api/devices/register', { key: member.seedHex }, {
    platform: 'desktop', deviceName: 'Laptop', ...laptop,
  })
  expect(registered.status).toBe(204)

  const devices = await listDevices(request, world, { key: member.seedHex })
  s.phoneDeviceId = required(devices.find(d => d.ed25519Pubkey === member.pubkey), 'phone device').id
  s.laptopDeviceId = required(devices.find(d => d.ed25519Pubkey === laptop.ed25519Pubkey), 'laptop device').id
})

Given('the member has signed in on the phone with a passkey the phone registered', async ({ request, world }) => {
  const s = getS(world)
  const member = required(s.member, 'member')
  const options = await send(request, world, 'POST', '/api/webauthn/register/options', { key: member.seedHex }, {})
  expect(options.status).toBe(200)
  const registration = options.data as Parameters<typeof createPasskey>[0] & { challengeId: string }
  const { credential, response } = createPasskey(registration, new URL(BASE_URL).origin)
  const attestation: RegistrationResponseJSON = response
  const verified = await send(request, world, 'POST', '/api/webauthn/register/verify', { key: member.seedHex }, {
    attestation, challengeId: registration.challengeId, label: 'Phone',
  })
  expect(verified).toEqual({ status: 200, data: { ok: true } })
  s.passkey = credential

  const signIn = await passkeySignIn(request, world)
  expect(signIn.status).toBe(200)
  s.phoneSession = (signIn.data as { token: string }).token
})

Given('the laptop holds a session of its own', async ({ request, world }) => {
  const s = getS(world)
  const { status, data } = await devPost<{ token: string }>(request, '/test-create-session', {
    pubkey: required(s.member, 'member').pubkey,
    devicePubkey: required(s.laptop, 'laptop').ed25519Pubkey,
  })
  expect(status, 'POST /test-create-session').toBe(200)
  s.laptopSession = data.token
})

// ── When ────────────────────────────────────────────────────────────

When('the member revokes the phone from the laptop', async ({ request, world }) => {
  const s = getS(world)
  const res = await send(request, world, 'POST', `/api/devices/${required(s.phoneDeviceId, 'phone device')}/revoke`,
    { session: required(s.laptopSession, 'laptop session') }, { confirm: true })
  expect(res.status).toBe(200)
})

When('the member revokes the laptop from the phone', async ({ request, world }) => {
  const s = getS(world)
  const res = await send(request, world, 'POST', `/api/devices/${required(s.laptopDeviceId, 'laptop device')}/revoke`,
    { key: required(s.member, 'member').seedHex }, { confirm: true })
  expect(res.status).toBe(200)
})

/** A sign-in signed by `seedHex`, sent from this scenario's own client (login is rate limited per client). */
async function signInWith(request: APIRequestContext, world: Record<string, unknown>, seedHex: string): Promise<Response> {
  const pubkey = bytesToHex(ed25519.getPublicKey(hexToBytes(seedHex)))
  const timestamp = Date.now()
  const nonce = randomAuthNonce()
  const token = bytesToHex(ed25519.sign(buildAuthMessage(pubkey, timestamp, 'POST', '/api/auth/login', nonce), hexToBytes(seedHex)))
  return send(request, world, 'POST', '/api/auth/login', null, { pubkey, timestamp, nonce, token })
}

When('the phone signs in with its key', async ({ request, world }) => {
  const s = getS(world)
  s.signIns.push(await signInWith(request, world, required(s.member, 'member').seedHex))
})

When('the phone signs in with its passkey again', async ({ request, world }) => {
  getS(world).passkeySignIn = await passkeySignIn(request, world)
})

When("the phone registers the laptop's keys as a device", async ({ request, world }) => {
  const s = getS(world)
  setLastResponse(world, await send(request, world, 'POST', '/api/devices/register', { key: required(s.member, 'member').seedHex }, {
    platform: 'desktop', deviceName: 'Laptop', ...required(s.laptop, 'laptop'),
  }))
})

// ── Then ────────────────────────────────────────────────────────────

Then("the phone's passkey session is refused on every authenticated route", async ({ request, world }) => {
  await expectRefusedEverywhere(request, world, { session: required(getS(world).phoneSession, 'phone session') })
})

Then("the phone's passkey session still works on every authenticated route", async ({ request, world }) => {
  await expectWorksEverywhere(request, world, { session: required(getS(world).phoneSession, 'phone session') })
})

Then("the laptop's session is refused on every authenticated route", async ({ request, world }) => {
  await expectRefusedEverywhere(request, world, { session: required(getS(world).laptopSession, 'laptop session') })
})

Then("the laptop's session still works on every authenticated route", async ({ request, world }) => {
  await expectWorksEverywhere(request, world, { session: required(getS(world).laptopSession, 'laptop session') })
})

Then("requests signed by the phone's key are refused on every authenticated route", async ({ request, world }) => {
  await expectRefusedEverywhere(request, world, { key: required(getS(world).member, 'member').seedHex })
})

Then("requests signed by the phone's key still work on every authenticated route", async ({ request, world }) => {
  await expectWorksEverywhere(request, world, { key: required(getS(world).member, 'member').seedHex })
})

Then('the sign-in is refused exactly as a sign-in by a key nobody holds is', async ({ request, world }) => {
  const s = getS(world)
  const revoked = required(s.signIns[0], 'sign-in by the revoked key')
  const stranger = await signInWith(request, world, generateTestKeypair().seedHex)
  expect(stranger).toEqual({ status: 401, data: { error: 'Authentication failed' } })
  expect(revoked).toEqual(stranger)
})

Then('that passkey sign-in is refused', async ({ world }) => {
  expect(getS(world).passkeySignIn).toEqual({ status: 401, data: { error: 'Authentication failed' } })
})

Then('the member has no passkeys left', async ({ request, world }) => {
  const s = getS(world)
  const { status, data } = await send(request, world, 'GET', '/api/webauthn/credentials', { session: required(s.laptopSession, 'laptop session') })
  expect(status).toBe(200)
  expect((data as { credentials: unknown[] }).credentials).toEqual([])
})

Then("the member's devices are the phone alone", async ({ request, world }) => {
  const s = getS(world)
  const devices = await listDevices(request, world, { key: required(s.member, 'member').seedHex })
  expect(devices.map(d => d.id)).toEqual([required(s.phoneDeviceId, 'phone device')])
})

Then("the member's session list names the phone for the passkey session and the laptop for the laptop's session", async ({ request, world }) => {
  const s = getS(world)
  const { status, data } = await send(request, world, 'GET', '/api/sessions', { session: required(s.laptopSession, 'laptop session') })
  expect(status).toBe(200)
  const sessions = (data as { sessions: Array<{ deviceId: string | null; isCurrent: boolean }> }).sessions
  expect(sessions.map(x => ({ deviceId: x.deviceId, isCurrent: x.isCurrent })).sort((a, b) => Number(a.isCurrent) - Number(b.isCurrent))).toEqual([
    { deviceId: required(s.phoneDeviceId, 'phone device'), isCurrent: false },
    { deviceId: required(s.laptopDeviceId, 'laptop device'), isCurrent: true },
  ])
  const devices = await listDevices(request, world, { session: required(s.laptopSession, 'laptop session') })
  expect(devices.filter(d => (d as Device & { isCurrent: boolean }).isCurrent).map(d => d.id)).toEqual([s.laptopDeviceId])
})
