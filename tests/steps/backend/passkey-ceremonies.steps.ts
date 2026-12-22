/**
 * Passkey registration and sign-in through the real WebAuthn routes.
 *
 * The other half of each ceremony is tests/helpers/software-authenticator.ts,
 * which holds a real P-256 key per passkey and is checked against the W3C test
 * vectors. Nothing here is seeded: a passkey exists because the server accepted
 * its attestation.
 */
import { expect, type APIRequestContext } from '@playwright/test'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { p256 } from '@noble/curves/nist.js'
import type { WebAuthnCredentialInfo, webauthnLoginResponseSchema } from '@protocol/schemas/webauthn'
import type { z } from 'zod'
import { Given, When, Then, Before, After, getState, setState } from './fixtures'
import { getSharedState, setLastResponse } from './shared-state'
import {
  apiDelete,
  apiGet,
  apiPatch,
  authHeaders,
  createUserViaApi,
  listPlatformAuditLogViaApi,
  deleteUserViaApi,
  apiPost,
  readJsonResponse,
  simulatedClientIp,
  updateUserViaApi,
} from '../../api-helpers'
import { harnessClientHeaders } from '../../dev-surface-secret'
import { TestDB } from '../../db-helpers'
import {
  assertPasskey,
  attestPasskey,
  base64url,
  createPasskey,
  type SoftwareCredential,
} from '../../helpers/software-authenticator'

const BASE_URL = process.env.TEST_HUB_URL ?? 'http://localhost:3000'

interface Member { seedHex: string; pubkey: string; name: string; phone: string }
interface CeremonyOptions { challenge: string; challengeId: string }
type RegistrationOptions = CeremonyOptions & {
  rp: { id?: string; name: string }
  user: { id: string; name: string; displayName: string }
  authenticatorSelection?: { residentKey?: string; requireResidentKey?: boolean }
}
type JsonResponse<T> = { status: number; data: T }

interface PasskeyState {
  clientIp: string
  /** Set when the instance is reached through a TLS-terminating proxy. */
  proxied: boolean
  member?: Member
  passkey?: SoftwareCredential
  /** The authenticator's state before the member's last sign-in. */
  copyBeforeSignIn?: SoftwareCredential
  lastRegistration?: { attestation: RegistrationResponseJSON; challengeId: string }
  lastAssertion?: { assertion: AuthenticationResponseJSON; challengeId: string }
  sessionToken?: string
  /** Option sets handed out before the member was known to the caller. */
  signInOptions?: CeremonyOptions[]
  registrationOptions?: RegistrationOptions
  /** Every set of options the member was given by the registration steps, oldest first. */
  memberRegistrations?: RegistrationOptions[]
  otherRegistration?: RegistrationOptions
  /** An admin who turned the instance-wide passkey requirement on. */
  policyAdmin?: Member
}

const STATE_KEY = 'passkey_ceremonies'
const getS = (world: Record<string, unknown>): PasskeyState => getState<PasskeyState>(world, STATE_KEY)

function memberOf(world: Record<string, unknown>): Member {
  const { member } = getS(world)
  if (!member) throw new Error('No member in this scenario')
  return member
}

function passkeyOf(world: Record<string, unknown>): SoftwareCredential {
  const { passkey } = getS(world)
  if (!passkey) throw new Error('The member has no passkey in this scenario')
  return passkey
}

Before(async ({ world }) => {
  setState<PasskeyState>(world, STATE_KEY, { clientIp: simulatedClientIp(), proxied: false })
})

After({ tags: '@global-setting and @webauthn' }, async ({ request, world }) => {
  const { policyAdmin } = getS(world)
  if (!policyAdmin) return
  const { status } = await apiPatch(request, '/settings/webauthn', { requireForAdmins: false }, policyAdmin.seedHex)
  expect(status, 'the instance-wide passkey requirement must be switched back off').toBe(200)
})

// ── The two ceremonies ──────────────────────────────────────────────

/** The origin the browser is on, which it writes into clientDataJSON. */
function siteOrigin(world: Record<string, unknown>): string {
  const url = new URL(BASE_URL)
  return getS(world).proxied ? `https://${url.host}` : url.origin
}

async function post<T>(
  request: APIRequestContext,
  world: Record<string, unknown>,
  path: string,
  body: unknown,
  as?: Member,
): Promise<JsonResponse<T>> {
  const { clientIp, proxied } = getS(world)
  const res = await request.post(path, {
    headers: {
      ...(as ? authHeaders(as.seedHex, 'POST', path) : { 'Content-Type': 'application/json' }),
      ...harnessClientHeaders(clientIp),
      ...(proxied ? { 'X-Forwarded-Proto': 'https' } : {}),
    },
    data: body,
  })
  return readJsonResponse<T>(res) as Promise<JsonResponse<T>>
}

async function registrationOptions(
  request: APIRequestContext, world: Record<string, unknown>, as: Member,
): Promise<RegistrationOptions> {
  const { status, data } = await post<RegistrationOptions>(request, world, '/api/webauthn/register/options', {}, as)
  expect(status).toBe(200)
  return data
}

async function signInOptions(request: APIRequestContext, world: Record<string, unknown>): Promise<CeremonyOptions> {
  const { status, data } = await post<CeremonyOptions>(request, world, '/api/webauthn/login/options', {})
  expect(status).toBe(200)
  return data
}

async function sendRegistration(
  request: APIRequestContext,
  world: Record<string, unknown>,
  as: Member,
  registration: { attestation: RegistrationResponseJSON; challengeId: string },
  label = 'Passkey',
): Promise<void> {
  getS(world).lastRegistration = registration
  setLastResponse(world, await post(request, world, '/api/webauthn/register/verify', { ...registration, label }, as))
}

async function sendAssertion(
  request: APIRequestContext,
  world: Record<string, unknown>,
  signIn: { assertion: AuthenticationResponseJSON; challengeId: string },
): Promise<void> {
  const s = getS(world)
  s.lastAssertion = signIn
  const res = await post<z.infer<typeof webauthnLoginResponseSchema>>(request, world, '/api/webauthn/login/verify', signIn)
  if (res.status === 200) s.sessionToken = res.data.token
  setLastResponse(world, res)
}

async function registerPasskey(
  request: APIRequestContext, world: Record<string, unknown>, member: Member, label: string,
): Promise<void> {
  const s = getS(world)
  s.member = member
  const options = await registrationOptions(request, world, member)
  const { credential, response } = createPasskey(options, siteOrigin(world))
  await sendRegistration(request, world, member, { attestation: response, challengeId: options.challengeId }, label)
  expect(getSharedState(world).lastResponse).toEqual({ status: 200, data: { ok: true } })
  s.passkey = credential
}

// ── Given ───────────────────────────────────────────────────────────

Given('the instance is reached over HTTPS through its proxy', async ({ world }) => {
  getS(world).proxied = true
})

Given('a member without a passkey', async ({ request, world }) => {
  getS(world).member = await createUserViaApi(request)
})

Given('a member with a passkey labelled {string}', async ({ request, world }, label: string) => {
  await registerPasskey(request, world, await createUserViaApi(request), label)
})

Given('an admin with a passkey while passkeys are required for admins', async ({ request, world, $tags }) => {
  if (!$tags.includes('@global-setting')) throw new Error('This setting is instance-wide: tag the scenario @global-setting')
  const admin = await createUserViaApi(request, { roleIds: ['role-super-admin'] })
  await registerPasskey(request, world, admin, 'Admin key')
  getS(world).policyAdmin = admin
  const { status } = await apiPatch(request, '/settings/webauthn', { requireForAdmins: true }, admin.seedHex)
  expect(status).toBe(200)
})

When('that member is deactivated', async ({ request, world }) => {
  await updateUserViaApi(request, memberOf(world).pubkey, { active: false })
})

// ── Signing in ──────────────────────────────────────────────────────

When('the member signs in with their passkey', async ({ request, world }) => {
  const passkey = passkeyOf(world)
  getS(world).copyBeforeSignIn = { ...passkey }
  const { challenge, challengeId } = await signInOptions(request, world)
  await sendAssertion(request, world, { assertion: assertPasskey(passkey, challenge, siteOrigin(world)), challengeId })
})

When('the same passkey response is sent again', async ({ request, world }) => {
  const { lastAssertion } = getS(world)
  if (!lastAssertion) throw new Error('No passkey sign-in was sent before this step')
  await sendAssertion(request, world, lastAssertion)
})

When('the member answers a sign-in challenge issued {int} minutes ago', async ({ request, world }, minutes: number) => {
  const { challenge, challengeId } = await signInOptions(request, world)
  await TestDB.backdateWebAuthnChallenge(challengeId, minutes)
  await sendAssertion(request, world, { assertion: assertPasskey(passkeyOf(world), challenge, siteOrigin(world)), challengeId })
})

When("the member's answer to one sign-in challenge is sent for another", async ({ request, world }) => {
  const answered = await signInOptions(request, world)
  const other = await signInOptions(request, world)
  await sendAssertion(request, world, {
    assertion: assertPasskey(passkeyOf(world), answered.challenge, siteOrigin(world)),
    challengeId: other.challengeId,
  })
})

When("the member's passkey answers a registration challenge as a sign-in", async ({ request, world }) => {
  const { challenge, challengeId } = await registrationOptions(request, world, memberOf(world))
  await sendAssertion(request, world, { assertion: assertPasskey(passkeyOf(world), challenge, siteOrigin(world)), challengeId })
})

When("a different key signs in under the member's passkey ID", async ({ request, world }) => {
  const { challenge, challengeId } = await signInOptions(request, world)
  const forged = { ...passkeyOf(world), privateKey: p256.utils.randomSecretKey() }
  await sendAssertion(request, world, { assertion: assertPasskey(forged, challenge, siteOrigin(world)), challengeId })
})

When('a copy of the passkey made before that sign-in is used', async ({ request, world }) => {
  const { copyBeforeSignIn } = getS(world)
  if (!copyBeforeSignIn) throw new Error('No sign-in happened before this step')
  const { challenge, challengeId } = await signInOptions(request, world)
  await sendAssertion(request, world, { assertion: assertPasskey(copyBeforeSignIn, challenge, siteOrigin(world)), challengeId })
})

When("the member's passkey answers the challenge on {string}", async ({ request, world }, origin: string) => {
  const { challenge, challengeId } = await signInOptions(request, world)
  await sendAssertion(request, world, { assertion: assertPasskey(passkeyOf(world), challenge, origin), challengeId })
})

When("the member's passkey signs in without a PIN or biometric check", async ({ request, world }) => {
  const { challenge, challengeId } = await signInOptions(request, world)
  const assertion = assertPasskey(passkeyOf(world), challenge, siteOrigin(world), { userVerified: false })
  await sendAssertion(request, world, { assertion, challengeId })
})

// ── Naming nobody ───────────────────────────────────────────────────

Given('an anonymous caller has asked for sign-in options', async ({ request, world }) => {
  getS(world).signInOptions = [await signInOptions(request, world)]
})

When('an anonymous caller asks for sign-in options again', async ({ request, world }) => {
  const s = getS(world)
  s.signInOptions = [...(s.signInOptions ?? []), await signInOptions(request, world)]
})

Then('both sets of sign-in options name no passkey and differ only in their challenge', async ({ world }) => {
  const answers = getS(world).signInOptions ?? []
  expect(answers).toHaveLength(2)
  for (const { challenge, challengeId, ...rest } of answers) {
    expect(challenge).toBeTruthy()
    expect(challengeId).toBeTruthy()
    // The whole of what is left: none of it depends on who is registered.
    expect(rest).toStrictEqual({
      rpId: new URL(BASE_URL).hostname,
      allowCredentials: [],
      timeout: 60000,
      userVerification: 'required',
    })
  }
})

/** The member's passkey answers properly, apart from the account it names. */
async function signInNaming(
  request: APIRequestContext, world: Record<string, unknown>, userHandle: string | undefined,
): Promise<void> {
  const { challenge, challengeId } = await signInOptions(request, world)
  const assertion = assertPasskey(passkeyOf(world), challenge, siteOrigin(world))
  await sendAssertion(request, world, {
    assertion: { ...assertion, response: { ...assertion.response, userHandle } },
    challengeId,
  })
}

When("the member's passkey signs in without naming an account", async ({ request, world }) => {
  await signInNaming(request, world, undefined)
})

When("the member's passkey signs in naming the member's public key", async ({ request, world }) => {
  await signInNaming(request, world, base64url(new TextEncoder().encode(memberOf(world).pubkey)))
})

When("the member's passkey signs in naming another member's account", async ({ request, world }) => {
  const other = await createUserViaApi(request)
  const { user } = await registrationOptions(request, world, other)
  await signInNaming(request, world, user.id)
})

// ── Registering ─────────────────────────────────────────────────────

async function askToRegister(request: APIRequestContext, world: Record<string, unknown>): Promise<void> {
  const s = getS(world)
  const options = await registrationOptions(request, world, memberOf(world))
  s.registrationOptions = options
  s.memberRegistrations = [...(s.memberRegistrations ?? []), options]
}

/** The user handles of the member's registrations, decoded; there must be two. */
function twoUserHandles(world: Record<string, unknown>): [Buffer, Buffer] {
  const handles = (getS(world).memberRegistrations ?? []).map(o => Buffer.from(o.user.id, 'base64url'))
  expect(handles).toHaveLength(2)
  return handles as [Buffer, Buffer]
}

When('the member asks to register a passkey', async ({ request, world }) => {
  await askToRegister(request, world)
})

// At once, so that two first registrations cannot each be given their own handle.
When('the member asks to register a passkey twice at once', async ({ request, world }) => {
  await Promise.all([askToRegister(request, world), askToRegister(request, world)])
})

When('another member asks to register a passkey', async ({ request, world }) => {
  getS(world).otherRegistration = await registrationOptions(request, world, await createUserViaApi(request))
})

When("the member's account is removed and created again with the same public key", async ({ request, world }) => {
  const { pubkey, name, phone } = memberOf(world)
  await deleteUserViaApi(request, pubkey)
  const { status } = await apiPost(request, '/users', { pubkey, name, phone, roleIds: ['role-volunteer'] })
  expect(status).toBe(201)
})

Then("the member's two registrations carry the same {int}-byte user handle", async ({ world }, length: number) => {
  const [first, second] = twoUserHandles(world)
  expect(first).toHaveLength(length)
  expect(second.equals(first)).toBe(true)
})

Then("the other member's user handle is different", async ({ world }) => {
  const [first] = twoUserHandles(world)
  const other = getS(world).otherRegistration
  if (!other) throw new Error('No other member registered in this scenario')
  expect(Buffer.from(other.user.id, 'base64url').equals(first)).toBe(false)
})

// Anything computed from the public key would come out the same both times.
Then("the member's two registrations carry different user handles", async ({ world }) => {
  const [first, second] = twoUserHandles(world)
  const { pubkey } = memberOf(world)
  expect(second.equals(first)).toBe(false)
  for (const handle of [first, second]) {
    expect(handle.equals(Buffer.from(pubkey, 'utf8'))).toBe(false)
    expect(handle.equals(Buffer.from(pubkey, 'hex'))).toBe(false)
  }
})

Then("the passkey's account name identifies nobody", async ({ world }) => {
  const options = getS(world).registrationOptions
  if (!options) throw new Error('No registration options in this scenario')
  const { name, displayName } = options.user
  const member = memberOf(world)
  for (const identifier of [member.name, member.phone, member.pubkey.slice(0, 8)]) {
    expect(name).not.toContain(identifier)
    expect(displayName).not.toContain(identifier)
  }
  // The hotline's name and a suffix that tells two accounts apart.
  expect(name.startsWith(`${options.rp.name} (`), name).toBe(true)
  expect(name.slice(options.rp.name.length)).toMatch(/^ \([0-9a-f]{4}\)$/)
  expect(displayName).toBe(name)
})

Then('the authenticator is required to keep the account with the passkey', async ({ world }) => {
  expect(getS(world).registrationOptions?.authenticatorSelection).toMatchObject({
    residentKey: 'required',
    requireResidentKey: true,
  })
})

When('the same registration response is sent again', async ({ request, world }) => {
  const { lastRegistration } = getS(world)
  if (!lastRegistration) throw new Error('No registration was sent before this step')
  await sendRegistration(request, world, memberOf(world), lastRegistration)
})

When('the member answers a registration challenge issued {int} minutes ago', async ({ request, world }, minutes: number) => {
  const options = await registrationOptions(request, world, memberOf(world))
  await TestDB.backdateWebAuthnChallenge(options.challengeId, minutes)
  const { response } = createPasskey(options, siteOrigin(world))
  await sendRegistration(request, world, memberOf(world), { attestation: response, challengeId: options.challengeId })
})

When('the member answers a registration challenge issued to another member', async ({ request, world }) => {
  const options = await registrationOptions(request, world, await createUserViaApi(request))
  const { response } = createPasskey(options, siteOrigin(world))
  await sendRegistration(request, world, memberOf(world), { attestation: response, challengeId: options.challengeId })
})

When('the member answers a sign-in challenge as a registration', async ({ request, world }) => {
  const { challenge, challengeId } = await signInOptions(request, world)
  const user = { id: base64url(crypto.getRandomValues(new Uint8Array(32))) }
  const { response } = createPasskey({ challenge, rp: {}, user }, siteOrigin(world))
  await sendRegistration(request, world, memberOf(world), { attestation: response, challengeId })
})

When('another member registers that same passkey', async ({ request, world }) => {
  const other = await createUserViaApi(request)
  const { challenge, challengeId } = await registrationOptions(request, world, other)
  await sendRegistration(request, world, other, {
    attestation: attestPasskey(passkeyOf(world), challenge, siteOrigin(world)), challengeId,
  })
})

// ── Deleting ────────────────────────────────────────────────────────

async function deletePasskey(request: APIRequestContext, world: Record<string, unknown>, as: Member): Promise<void> {
  const credId = encodeURIComponent(base64url(passkeyOf(world).id))
  setLastResponse(world, await apiDelete(request, `/webauthn/credentials/${credId}`, as.seedHex))
}

When('the member deletes that passkey', async ({ request, world }) => {
  await deletePasskey(request, world, memberOf(world))
})

When('another member deletes that passkey', async ({ request, world }) => {
  await deletePasskey(request, world, await createUserViaApi(request))
})

// ── Outcomes ────────────────────────────────────────────────────────

async function passkeysOf(request: APIRequestContext, member: Member): Promise<WebAuthnCredentialInfo[]> {
  const { status, data } = await apiGet<{ credentials: WebAuthnCredentialInfo[] }>(request, '/webauthn/credentials', member.seedHex)
  expect(status).toBe(200)
  return data.credentials
}

Then('the member has exactly 1 passkey, labelled {string}', async ({ request, world }, label: string) => {
  const passkeys = await passkeysOf(request, memberOf(world))
  expect(passkeys.map(({ id, label }) => ({ id, label }))).toEqual([{ id: base64url(passkeyOf(world).id), label }])
})

Then('the member has no passkeys', async ({ request, world }) => {
  expect(await passkeysOf(request, memberOf(world))).toEqual([])
})

Then("the member's open session count is {int}", async ({ world }, count: number) => {
  expect(await TestDB.countRows('sessions', 'pubkey', memberOf(world).pubkey)).toBe(count)
})

async function sessionIdentity(request: APIRequestContext, world: Record<string, unknown>): Promise<JsonResponse<{ pubkey?: string }>> {
  const { sessionToken } = getS(world)
  if (!sessionToken) throw new Error('No passkey sign-in has succeeded in this scenario')
  const res = await request.get('/api/auth/me', { headers: { Authorization: `Session ${sessionToken}` } })
  return readJsonResponse<{ pubkey?: string }>(res) as Promise<JsonResponse<{ pubkey?: string }>>
}

Then('the new session acts as the member', async ({ request, world }) => {
  const { status, data } = await sessionIdentity(request, world)
  expect(status).toBe(200)
  expect(data.pubkey).toBe(memberOf(world).pubkey)
})

Then("the member's passkey session no longer works", async ({ request, world }) => {
  expect((await sessionIdentity(request, world)).status).toBe(401)
})

Then('the passkey sign-in is refused with status {int}', async ({ world }, status: number) => {
  const error = status === 401 ? 'Authentication failed' : 'Invalid or expired challenge'
  // The whole body: a refusal carries no token, no pubkey and no reason.
  expect(getSharedState(world).lastResponse).toEqual({ status, data: { error } })
})

Then('the passkey registration is refused', async ({ world }) => {
  expect(getSharedState(world).lastResponse?.status).toBe(400)
})

async function auditEntriesFor(request: APIRequestContext, action: string, member: Member) {
  const { entries } = await listPlatformAuditLogViaApi(request, { limit: 200 })
  return entries.filter(e => e.action === action && e.actorPubkey === member.pubkey)
}

Then('the {string} audit entry names the member and the passkey', async ({ request, world }, action: string) => {
  const entries = await auditEntriesFor(request, action, memberOf(world))
  expect(entries).toHaveLength(1)
  expect(entries[0].details.credId).toBe(base64url(passkeyOf(world).id))
})

Then('there is no {string} audit entry for the member', async ({ request, world }, action: string) => {
  expect(await auditEntriesFor(request, action, memberOf(world))).toEqual([])
})

Then('no audit entry carries the session token', async ({ request, world }) => {
  const { sessionToken } = getS(world)
  if (!sessionToken) throw new Error('No passkey sign-in has succeeded in this scenario')
  const { entries } = await listPlatformAuditLogViaApi(request, { limit: 200 })
  expect(entries.length).toBeGreaterThan(0)
  expect(JSON.stringify(entries)).not.toContain(sessionToken)
})
