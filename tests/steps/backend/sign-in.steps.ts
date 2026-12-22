/**
 * Signing in with a device key (POST /auth/login) and claiming a new instance
 * (POST /auth/bootstrap), through the real routes with real Ed25519 signatures.
 *
 * Both routes are rate limited per client inside the handler, so every request
 * names a client of this scenario's own (harnessClientHeaders).
 */
import { expect, type APIRequestContext } from '@playwright/test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { buildAuthMessage, randomAuthNonce } from '@shared/auth-message'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import type { bootstrapBodySchema, loginBodySchema } from '@protocol/schemas/auth'
import type { z } from 'zod'
import { Given, When, Then, Before, After, getState, setState } from './fixtures'
import { getSharedState, setLastResponse } from './shared-state'
import {
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  createUserViaApi,
  generateTestKeypair,
  readJsonResponse,
  simulatedClientIp,
  uniqueName,
  uniquePhone,
  updateUserViaApi,
} from '../../api-helpers'
import { harnessClientHeaders } from '../../dev-surface-secret'
import { TestDB, type AdminRecord } from '../../db-helpers'

const LOGIN_PATH = '/api/auth/login'
const BOOTSTRAP_PATH = '/api/auth/bootstrap'
const RACING_CLAIM_STATUSES = { won: 200, lost: 403 } as const

type LoginBody = z.infer<typeof loginBodySchema>
type BootstrapBody = z.infer<typeof bootstrapBodySchema>

interface KeyPair { seedHex: string; pubkey: string }

interface SignInState {
  clientIp: string
  member?: KeyPair
  lastSignIn?: LoginBody
  /** The admins the first-admin scenarios took away, to put back. */
  adminsBefore?: AdminRecord
  /** The second super-admin, where a scenario has one. */
  colleague?: KeyPair
  /** Who was left after each round of super-admins deactivating each other. */
  survivors: string[][]
  /** Keys that tried to claim the instance, in order. */
  claimants: KeyPair[]
  claims: Array<{ key: KeyPair; status: number; data: unknown }>
}

const STATE_KEY = 'sign_in'
const getS = (world: Record<string, unknown>): SignInState => getState<SignInState>(world, STATE_KEY)

function memberOf(world: Record<string, unknown>): KeyPair {
  const { member } = getS(world)
  if (!member) throw new Error('No member in this scenario: "Given a member of the hotline" must run first')
  return member
}

Before(async ({ world }) => {
  setState<SignInState>(world, STATE_KEY, {
    clientIp: simulatedClientIp(),
    survivors: [],
    claimants: [],
    claims: [],
  })
})

After({ tags: '@first-admin' }, async ({ world }) => {
  const { claimants, colleague, adminsBefore } = getS(world)
  await TestDB.setUsersActive([...claimants, ...(colleague ? [colleague] : [])].map(k => k.pubkey), false)
  if (adminsBefore) await TestDB.restoreAdmins(adminsBefore)
})

function signedBody(
  signer: KeyPair,
  path: string,
  opts: { pubkey?: string; timestamp?: number } = {},
): LoginBody & BootstrapBody {
  const pubkey = opts.pubkey ?? signer.pubkey
  const timestamp = opts.timestamp ?? Date.now()
  const nonce = randomAuthNonce()
  const message = buildAuthMessage(pubkey, timestamp, 'POST', path, nonce)
  return { pubkey, timestamp, nonce, token: bytesToHex(ed25519.sign(message, hexToBytes(signer.seedHex))) }
}

async function send(
  request: APIRequestContext,
  path: string,
  body: LoginBody | BootstrapBody,
  clientIp: string,
): Promise<{ status: number; data: unknown }> {
  return readJsonResponse(await request.post(path, {
    headers: { 'Content-Type': 'application/json', ...harnessClientHeaders(clientIp) },
    data: body,
  }))
}

async function signIn(request: APIRequestContext, world: Record<string, unknown>, body: LoginBody): Promise<void> {
  const s = getS(world)
  s.lastSignIn = body
  setLastResponse(world, await send(request, LOGIN_PATH, body, s.clientIp))
}

// ── Signing in ──────────────────────────────────────────────────────

Given('a member of the hotline', async ({ request, world }) => {
  const { seedHex, pubkey } = await createUserViaApi(request)
  getS(world).member = { seedHex, pubkey }
})

Given('an admin deactivates the member', async ({ request, world }) => {
  await updateUserViaApi(request, memberOf(world).pubkey, { active: false })
})

Given('an admin reactivates the member', async ({ request, world }) => {
  await updateUserViaApi(request, memberOf(world).pubkey, { active: true })
})

When('the member signs in with a fresh signed request', async ({ request, world }) => {
  await signIn(request, world, signedBody(memberOf(world), LOGIN_PATH))
})

When('the same signed sign-in request is sent again', async ({ request, world }) => {
  const { lastSignIn } = getS(world)
  if (!lastSignIn) throw new Error('No sign-in was sent before this step')
  await signIn(request, world, lastSignIn)
})

When("someone else's key signs a sign-in request naming the member", async ({ request, world }) => {
  await signIn(request, world, signedBody(generateTestKeypair(), LOGIN_PATH, { pubkey: memberOf(world).pubkey }))
})

When("the member's signature for {string} is sent as a sign-in", async ({ request, world }, path: string) => {
  await signIn(request, world, signedBody(memberOf(world), path))
})

When('the member signs in with a request signed {int} minutes ago', async ({ request, world }, minutes: number) => {
  await signIn(request, world, signedBody(memberOf(world), LOGIN_PATH, { timestamp: Date.now() - minutes * 60_000 }))
})

When('a key that belongs to nobody signs in', async ({ request, world }) => {
  await signIn(request, world, signedBody(generateTestKeypair(), LOGIN_PATH))
})

Then('the sign-in is refused', async ({ world }) => {
  // One answer for every reason, so a refusal never says which keys exist.
  expect(getSharedState(world).lastResponse).toEqual({ status: 401, data: { error: 'Authentication failed' } })
})

Then("the sign-in answers with the member's roles and nothing else", async ({ world }) => {
  expect(getSharedState(world).lastResponse?.data).toEqual({ ok: true, roles: ['role-volunteer'] })
})

// ── Claiming a new instance ─────────────────────────────────────────

function winner(world: Record<string, unknown>): KeyPair {
  const won = getS(world).claims.filter(c => c.status === RACING_CLAIM_STATUSES.won)
  expect(won, 'exactly one claim must have succeeded').toHaveLength(1)
  return won[0].key
}

async function claim(request: APIRequestContext, world: Record<string, unknown>, key: KeyPair, signer = key): Promise<void> {
  const s = getS(world)
  s.claimants.push(key)
  const body = signedBody(signer, BOOTSTRAP_PATH, { pubkey: key.pubkey })
  const res = await send(request, BOOTSTRAP_PATH, body, simulatedClientIp())
  s.claims.push({ key, ...res })
  setLastResponse(world, res)
}

Given('an instance that has never had an admin', async ({ world, $tags }) => {
  if (!$tags.includes('@first-admin')) throw new Error('Forgetting every admin needs the @first-admin After hook')
  getS(world).adminsBefore = await TestDB.forgetAdmins()
  expect(await TestDB.activeSuperAdmins()).toEqual([])
})

When('a new key claims the instance', async ({ request, world }) => {
  await claim(request, world, generateTestKeypair())
})

When('another key claims the instance', async ({ request, world }) => {
  await claim(request, world, generateTestKeypair())
})

When('a claim naming a new key is signed by a different key', async ({ request, world }) => {
  await claim(request, world, generateTestKeypair(), generateTestKeypair())
})

When('{int} new keys claim the instance at the same moment', async ({ request, world }, count: number) => {
  await Promise.all(Array.from({ length: count }, () => claim(request, world, generateTestKeypair())))
})

Then("that key is the instance's only active super-admin", async ({ world }) => {
  expect(await TestDB.activeSuperAdmins()).toEqual([winner(world).pubkey])
})

Then('that key can use the API as a super-admin', async ({ request, world }) => {
  const { status, data } = await apiGet<{ pubkey: string; permissions: string[] }>(request, '/auth/me', winner(world).seedHex)
  expect(status).toBe(200)
  expect(data.permissions).toContain('*')
  expect((await apiGet(request, '/users', winner(world).seedHex)).status).toBe(200)
})

Then('the other key has no account', async ({ world }) => {
  const losers = getS(world).claims.filter(c => c.status !== RACING_CLAIM_STATUSES.won)
  expect(losers).toHaveLength(1)
  expect(await TestDB.countRows('users', 'pubkey', losers[0].key.pubkey)).toBe(0)
})

Then('the instance still has no admin', async () => {
  expect(await TestDB.activeSuperAdmins()).toEqual([])
})

Then('the instance still has no active admin', async () => {
  expect(await TestDB.activeSuperAdmins()).toEqual([])
})

Then('exactly one claim succeeds and the others are told an admin exists', async ({ world }) => {
  const { claims } = getS(world)
  const statuses = claims.map(c => c.status).sort()
  expect(statuses).toEqual([RACING_CLAIM_STATUSES.won, ...claims.slice(1).map(() => RACING_CLAIM_STATUSES.lost)])
})

// ── The claim is made once ──────────────────────────────────────────

function colleagueOf(world: Record<string, unknown>): KeyPair {
  const { colleague } = getS(world)
  if (!colleague) throw new Error('No second super-admin in this scenario')
  return colleague
}

/** `by` creates another super-admin through the API, as an admin does. */
async function createSuperAdmin(request: APIRequestContext, by: KeyPair): Promise<KeyPair> {
  const { seedHex, pubkey } = generateTestKeypair()
  const { status } = await apiPost(request, '/users', {
    name: uniqueName('Second Admin'), phone: uniquePhone(), roleIds: ['role-super-admin'], pubkey,
  }, by.seedHex)
  expect([200, 201]).toContain(status)
  return { seedHex, pubkey }
}

const deactivate = (request: APIRequestContext, target: KeyPair, by: KeyPair) =>
  apiPatch(request, `/users/${target.pubkey}`, { active: false }, by.seedHex)

When('the first admin deactivates their own account', async ({ request, world }) => {
  setLastResponse(world, await deactivate(request, winner(world), winner(world)))
})

When('the first admin gives up the super-admin role', async ({ request, world }) => {
  const admin = winner(world)
  setLastResponse(world, await apiPatch(request, `/users/${admin.pubkey}`, { roles: ['role-volunteer'] }, admin.seedHex))
})

When('the first admin deletes their own account', async ({ request, world }) => {
  const admin = winner(world)
  setLastResponse(world, await apiDelete(request, `/users/${admin.pubkey}`, admin.seedHex))
})

Given('the first admin creates a second super-admin', async ({ request, world }) => {
  getS(world).colleague = await createSuperAdmin(request, winner(world))
})

When('the second super-admin deactivates the first admin', async ({ request, world }) => {
  setLastResponse(world, await deactivate(request, winner(world), colleagueOf(world)))
})

Then("the second super-admin is the instance's only active super-admin", async ({ world }) => {
  expect(await TestDB.activeSuperAdmins()).toEqual([colleagueOf(world).pubkey])
})

When('the super-admins deactivate each other at the same moment, {int} times over', async ({ request, world }, rounds: number) => {
  const s = getS(world)
  let survivor = winner(world)
  for (let round = 0; round < rounds; round++) {
    const other = await createSuperAdmin(request, survivor)
    s.claimants.push(other)
    await Promise.all([deactivate(request, other, survivor), deactivate(request, survivor, other)])
    const left = await TestDB.activeSuperAdmins()
    s.survivors.push(left)
    const next = [survivor, other].find(k => k.pubkey === left[0])
    if (!next) break
    survivor = next
  }
})

Then('each time exactly one super-admin was left', async ({ world }) => {
  const { survivors } = getS(world)
  expect(survivors.map(left => left.length)).toEqual(Array.from({ length: 10 }, () => 1))
})

Given("the first admin's account is removed from the database", async ({ world }) => {
  await TestDB.removeUser(winner(world).pubkey)
})

