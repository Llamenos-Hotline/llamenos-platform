/**
 * Revoking a device ends every session and key it holds (#3945).
 *
 * The phone is the member's identity signing key: it signs requests and
 * registers the passkey whose real ceremony (tests/helpers/software-authenticator.ts)
 * signs it in. The laptop is a second registered device with keys of its own;
 * it has no way to sign requests as the member yet (fresh per-device signing
 * keys are #1972), so its session is minted bound to its key by the dev
 * surface, the one seeded step here. The laptop registers a passkey of its own
 * through that session.
 *
 * The phone is the device that cannot be revoked: its key is the account's
 * identity key, which until #3051 every linked device signs with.
 */
import { expect, type APIRequestContext } from '@playwright/test'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { Given, When, Then, Before, getState, setState } from './fixtures'
import { setLastResponse } from './shared-state'
import {
  ADMIN_SEED,
  apiPost,
  authHeaders,
  createUserViaApi,
  devPost,
  generateTestKeypair,
  readJsonResponse,
  redeemInviteViaApi,
  registerDeviceKeyViaApi,
  simulatedClientIp,
} from '../../api-helpers'
import { inviteFieldsViaChain } from '../../hub-chain-helpers'
import { devSurfaceHeaders, harnessClientHeaders } from '../../dev-surface-secret'
import { assertPasskey, createPasskey, type SoftwareCredential } from '../../helpers/software-authenticator'

const BASE_URL = process.env.TEST_HUB_URL ?? 'http://localhost:3000'

interface Member { seedHex: string; pubkey: string }
interface Laptop { seedHex: string; ed25519Pubkey: string; x25519Pubkey: string }
interface Device { id: string; ed25519Pubkey: string | null }
type Response = { status: number; data: unknown }

interface RevocationState {
  clientIp: string
  member?: Member
  laptop?: Laptop
  phoneDeviceId?: string
  laptopDeviceId?: string
  passkey?: SoftwareCredential
  laptopPasskey?: SoftwareCredential
  phoneSession?: string
  laptopSession?: string
  laptopPasskeySession?: string
  passkeySignIn?: Response
  inviteCode?: string
  redemption?: Response
}

const STATE_KEY = 'device_revocation'
const getS = (world: Record<string, unknown>): RevocationState => getState<RevocationState>(world, STATE_KEY)

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`No ${what} in this scenario`)
  return value
}

Before(async ({ world }) => {
  setState<RevocationState>(world, STATE_KEY, { clientIp: simulatedClientIp() })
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

async function passkeySignIn(request: APIRequestContext, world: Record<string, unknown>, passkey: SoftwareCredential): Promise<Response> {
  const options = await send(request, world, 'POST', '/api/webauthn/login/options', null, {})
  expect(options.status).toBe(200)
  const { challenge, challengeId } = options.data as { challenge: string; challengeId: string }
  const assertion: AuthenticationResponseJSON = assertPasskey(passkey, challenge, new URL(BASE_URL).origin)
  return send(request, world, 'POST', '/api/webauthn/login/verify', null, { assertion, challengeId })
}

/** Register a passkey through `as`, then sign in with it; the credential and the passkey session. */
async function registerPasskeyAndSignIn(
  request: APIRequestContext,
  world: Record<string, unknown>,
  as: Credential,
  label: string,
): Promise<{ credential: SoftwareCredential; session: string }> {
  const options = await send(request, world, 'POST', '/api/webauthn/register/options', as, {})
  expect(options.status).toBe(200)
  const registration = options.data as Parameters<typeof createPasskey>[0] & { challengeId: string }
  const { credential, response } = createPasskey(registration, new URL(BASE_URL).origin)
  const attestation: RegistrationResponseJSON = response
  const verified = await send(request, world, 'POST', '/api/webauthn/register/verify', as, {
    attestation, challengeId: registration.challengeId, label,
  })
  expect(verified).toEqual({ status: 200, data: { ok: true } })
  const signIn = await passkeySignIn(request, world, credential)
  expect(signIn.status).toBe(200)
  return { credential, session: (signIn.data as { token: string }).token }
}

async function revoke(request: APIRequestContext, world: Record<string, unknown>, deviceId: string, as: Credential): Promise<Response> {
  return send(request, world, 'POST', `/api/devices/${deviceId}/revoke`, as, { confirm: true })
}

// ── Given ───────────────────────────────────────────────────────────

Given('a member whose phone and laptop are both registered devices', async ({ request, world }) => {
  const s = getS(world)
  const member = await createUserViaApi(request)
  s.member = { seedHex: member.seedHex, pubkey: member.pubkey }
  await registerDeviceKeyViaApi(request, member.seedHex)

  const signing = generateTestKeypair()
  const laptop: Laptop = { seedHex: signing.seedHex, ed25519Pubkey: signing.pubkey, x25519Pubkey: generateTestKeypair().pubkey }
  s.laptop = laptop
  const registered = await send(request, world, 'POST', '/api/devices/register', { key: member.seedHex }, {
    platform: 'desktop', deviceName: 'Laptop', ed25519Pubkey: laptop.ed25519Pubkey, x25519Pubkey: laptop.x25519Pubkey,
  })
  expect(registered.status).toBe(204)

  const devices = await listDevices(request, world, { key: member.seedHex })
  s.phoneDeviceId = required(devices.find(d => d.ed25519Pubkey === member.pubkey), 'phone device').id
  s.laptopDeviceId = required(devices.find(d => d.ed25519Pubkey === laptop.ed25519Pubkey), 'laptop device').id
})

Given('the member has signed in on the phone with a passkey the phone registered', async ({ request, world }) => {
  const s = getS(world)
  const { credential, session } = await registerPasskeyAndSignIn(request, world, { key: required(s.member, 'member').seedHex }, 'Phone')
  s.passkey = credential
  s.phoneSession = session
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

Given('the laptop has signed in with a passkey the laptop registered', async ({ request, world }) => {
  const s = getS(world)
  const { credential, session } = await registerPasskeyAndSignIn(request, world, { session: required(s.laptopSession, 'laptop session') }, 'Laptop')
  s.laptopPasskey = credential
  s.laptopPasskeySession = session
})

Given("an invite to the member's hub exists", async ({ request, world, workerHub }) => {
  const res = await apiPost<{ invite: { code: string } }>(request, '/invites', {
    hubId: workerHub,
    name: 'Revoked Redeemer', phone: '+15550103945', roleIds: ['role-volunteer'],
    ...(await inviteFieldsViaChain(request, workerHub, ADMIN_SEED, ['role-volunteer'])),
  }, ADMIN_SEED)
  expect(res.status).toBe(201)
  getS(world).inviteCode = res.data.invite.code
})

// ── When ────────────────────────────────────────────────────────────

When('the member revokes the laptop from the phone', async ({ request, world }) => {
  const s = getS(world)
  const res = await revoke(request, world, required(s.laptopDeviceId, 'laptop device'), { key: required(s.member, 'member').seedHex })
  expect(res.status).toBe(200)
})

When('the member tries to revoke the phone from the laptop', async ({ request, world }) => {
  const s = getS(world)
  setLastResponse(world, await revoke(request, world, required(s.phoneDeviceId, 'phone device'), { session: required(s.laptopSession, 'laptop session') }))
})

When('the laptop tries to revoke itself', async ({ request, world }) => {
  const s = getS(world)
  setLastResponse(world, await revoke(request, world, required(s.laptopDeviceId, 'laptop device'), { session: required(s.laptopSession, 'laptop session') }))
})

When('the laptop signs in with its passkey again', async ({ request, world }) => {
  const s = getS(world)
  s.passkeySignIn = await passkeySignIn(request, world, required(s.laptopPasskey, 'laptop passkey'))
})

When("the phone registers the laptop's keys as a device", async ({ request, world }) => {
  const s = getS(world)
  const laptop = required(s.laptop, 'laptop')
  setLastResponse(world, await send(request, world, 'POST', '/api/devices/register', { key: required(s.member, 'member').seedHex }, {
    platform: 'desktop', deviceName: 'Laptop', ed25519Pubkey: laptop.ed25519Pubkey, x25519Pubkey: laptop.x25519Pubkey,
  }))
})

When("the laptop's key redeems the invite", async ({ request, world }) => {
  const s = getS(world)
  s.redemption = await redeemInviteViaApi(request, required(s.inviteCode, 'invite'), required(s.laptop, 'laptop').seedHex, s.clientIp)
})

// ── Then ────────────────────────────────────────────────────────────

Then("the phone's passkey session still works on every authenticated route", async ({ request, world }) => {
  await expectWorksEverywhere(request, world, { session: required(getS(world).phoneSession, 'phone session') })
})

Then("the laptop's session is refused on every authenticated route", async ({ request, world }) => {
  await expectRefusedEverywhere(request, world, { session: required(getS(world).laptopSession, 'laptop session') })
})

Then("the laptop's passkey session is refused on every authenticated route", async ({ request, world }) => {
  await expectRefusedEverywhere(request, world, { session: required(getS(world).laptopPasskeySession, 'laptop passkey session') })
})

Then("the laptop's session still works on every authenticated route", async ({ request, world }) => {
  await expectWorksEverywhere(request, world, { session: required(getS(world).laptopSession, 'laptop session') })
})

Then("requests signed by the phone's key still work on every authenticated route", async ({ request, world }) => {
  await expectWorksEverywhere(request, world, { key: required(getS(world).member, 'member').seedHex })
})

Then('that passkey sign-in is refused', async ({ world }) => {
  expect(getS(world).passkeySignIn).toEqual({ status: 401, data: { error: 'Authentication failed' } })
})

Then("the member's only passkey is the phone's", async ({ request, world }) => {
  const s = getS(world)
  const { status, data } = await send(request, world, 'GET', '/api/webauthn/credentials', { key: required(s.member, 'member').seedHex })
  expect(status).toBe(200)
  expect((data as { credentials: Array<{ label: string }> }).credentials.map(c => c.label)).toEqual(['Phone'])
})

Then('the redemption is refused with the uniform authentication failure', async ({ world }) => {
  expect(getS(world).redemption).toEqual({ status: 401, data: { error: 'Authentication failed' } })
})

Then("the member's devices are the phone alone", async ({ request, world }) => {
  const s = getS(world)
  const devices = await listDevices(request, world, { key: required(s.member, 'member').seedHex })
  expect(devices.map(d => d.id)).toEqual([required(s.phoneDeviceId, 'phone device')])
})

Then("the member's devices are the phone and the laptop", async ({ request, world }) => {
  const s = getS(world)
  const devices = await listDevices(request, world, { key: required(s.member, 'member').seedHex })
  expect(devices.map(d => d.id).sort()).toEqual([required(s.phoneDeviceId, 'phone device'), required(s.laptopDeviceId, 'laptop device')].sort())
})

Then("the member's session list names the phone for the phone's passkey session and the laptop for both of the laptop's sessions", async ({ request, world }) => {
  const s = getS(world)
  const { status, data } = await send(request, world, 'GET', '/api/sessions', { session: required(s.laptopSession, 'laptop session') })
  expect(status).toBe(200)
  const sessions = (data as { sessions: Array<{ deviceId: string | null; isCurrent: boolean }> }).sessions
  const key = (x: { deviceId: string | null; isCurrent: boolean }) => `${Number(x.isCurrent)}:${x.deviceId}`
  const byKey = (a: { deviceId: string | null; isCurrent: boolean }, b: { deviceId: string | null; isCurrent: boolean }) => key(a).localeCompare(key(b))
  expect(sessions.map(x => ({ deviceId: x.deviceId, isCurrent: x.isCurrent })).sort(byKey)).toEqual([
    { deviceId: required(s.phoneDeviceId, 'phone device'), isCurrent: false },
    { deviceId: required(s.laptopDeviceId, 'laptop device'), isCurrent: false },
    { deviceId: required(s.laptopDeviceId, 'laptop device'), isCurrent: true },
  ].sort(byKey))
  const devices = await listDevices(request, world, { session: required(s.laptopSession, 'laptop session') })
  expect(devices.filter(d => (d as Device & { isCurrent: boolean }).isCurrent).map(d => d.id)).toEqual([s.laptopDeviceId])
})
