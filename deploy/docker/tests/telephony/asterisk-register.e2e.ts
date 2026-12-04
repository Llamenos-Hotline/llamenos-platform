/**
 * End-to-end: the per-volunteer SIP registrar.
 *
 *   volunteer ──GET /api/telephony/sip-token──▶ worker
 *     worker ──ARI dynamic config──▶ Asterisk: PUT auth/aor/endpoint vol_<pubkey16> (+ endpoint vol_<pubkey16>_ring)
 *     worker ◀── per-volunteer credential + time-limited TURN credentials
 *   volunteer (this test) ──REGISTER over TLS──▶ Kamailio ──UDP──▶ Asterisk
 *     ◀──401 challenge───────◀────────────────── ◀──401 challenge──
 *     digest answer ──TLS──▶ Kamailio ──UDP──▶ Asterisk ──200 OK──▶
 *     the endpoint is LIVE on the PBX through the client-facing edge
 *   admin ──DELETE /api/users/:pubkey──▶ worker ──ARI delete──▶ Asterisk
 *     re-REGISTER with the same (still derivable) credential ──401──▶ revoked
 *
 * This is the safe half of #1435 made real: /sip-token issues a REAL
 * per-volunteer identity against the PBX we run — not the hub's shared trunk
 * credential at a vendor. Provisioning goes through the same ARI dynamic
 * config path as the SIP trunk (#1327), so a green run here means the trunk
 * machinery and the registrar machinery agree with the live PBX.
 *
 * Run with run-register-e2e.sh (it starts the app, SIP edge and PBX stack).
 */
import { execFileSync } from 'node:child_process'
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  ADMIN_SEED,
  addHubMemberViaApi,
  apiDelete,
  apiGet,
  apiPost,
  createUserViaApi,
  foundHubViaApi,
  updateUserViaApi,
} from '../../../../tests/api-helpers'
import { readChainViaApi, setHubMemberBundlesViaChain } from '../../../../tests/hub-chain-helpers'
import { registerOverTls } from './sip-register'

/** The published TLS listener owned by Kamailio, not Asterisk. */
const SIP_EDGE_HOST = process.env.E2E_SIP_EDGE_HOST ?? '127.0.0.1'
const SIP_EDGE_TLS_PORT = Number(process.env.E2E_SIP_EDGE_TLS_PORT ?? 5061)
const KAMAILIO_CONTAINER = process.env.E2E_KAMAILIO_CONTAINER ?? 'll-telephony-register-e2e-kamailio-1'
/** ARI as the host reaches it (published by the dev compose) */
const ARI_REST_URL = process.env.E2E_ARI_REST_URL ?? 'http://127.0.0.1:8088/ari'
const ARI_USERNAME = process.env.ARI_USERNAME ?? 'llamenos'
const ARI_PASSWORD = process.env.ARI_PASSWORD ?? ''
/** The registrar's public SIP domain, as an operator would configure it */
const REGISTRAR_DOMAIN = process.env.E2E_REGISTRAR_DOMAIN ?? '127.0.0.1'
/** CoTURN's static-auth secret, so the test can verify the minted TURN credential */
const TURN_SECRET = process.env.E2E_TURN_SECRET ?? ''
const TURN_HOST = process.env.E2E_TURN_HOST ?? ''

const WORKER_ARI_URL = process.env.E2E_WORKER_ARI_URL ?? 'http://asterisk:8088'
const WORKER_BRIDGE_URL = process.env.E2E_WORKER_BRIDGE_URL ?? 'http://sip-bridge:3000'
const BRIDGE_SECRET = process.env.BRIDGE_SECRET ?? ''

interface SipTokenResponse {
  provider: string
  sip: {
    domain: string
    transport: string
    username: string
    password: string
    mediaEncryption: string
    iceServers: Array<{ url: string; username?: string; credential?: string }>
  }
}

/**
 * Every PJSIP object one volunteer is provisioned with, as [type, id]: auth,
 * aor, the endpoint they register through, and the ring endpoint the PBX
 * dials them on (`volunteerRingEndpoint` in apps/worker/telephony/registrar.ts,
 * #3181). Revocation has to take all four.
 */
function volunteerObjects(username: string): Array<[string, string]> {
  return [['auth', username], ['aor', username], ['endpoint', username], ['endpoint', `${username}_ring`]]
}

/** ARI as the app reaches it — its name on the compose network */
async function ariConfigObject(type: string, id: string): Promise<Response> {
  const url = `${ARI_REST_URL}/asterisk/config/dynamic/res_pjsip/${type}/${encodeURIComponent(id)}`
  return fetch(url, { headers: { Authorization: `Basic ${btoa(`${ARI_USERNAME}:${ARI_PASSWORD}`)}` } })
}

/**
 * A hub to be a member of: the credential's authority is a remaining hub role.
 * Founded as a client founds one (#2963) — the admin's device signs the
 * genesis — since a hub with no chain has no members to authorise anyone.
 */
async function createHub(request: APIRequestContext, name: string): Promise<string> {
  const hub = await foundHubViaApi<{ hub: { id: string } }>(request, {
    name: `${name} ${Date.now().toString(36)}`,
    phoneNumber: `+1555019${randomInt(1000, 10000)}`,
  })
  expect(hub.status, JSON.stringify(hub.data)).toBe(201)
  return hub.data.hub.id
}

async function configureAsteriskProvider(request: APIRequestContext): Promise<void> {
  const res = await apiPost(request, '/provider-setup/configure', {
    provider: 'asterisk',
    phoneNumber: '+15550155555',
    credentials: {
      ariUrl: WORKER_ARI_URL,
      ariUsername: ARI_USERNAME,
      ariPassword: ARI_PASSWORD,
      bridgeCallbackUrl: WORKER_BRIDGE_URL,
      bridgeSecret: BRIDGE_SECRET,
      // The public SIP domain clients REGISTER against — the hotline's
      // edge host in production; the published PBX port's host here.
      sipDomain: REGISTRAR_DOMAIN,
    },
  })
  expect(res.status, 'Asterisk provider configuration succeeds').toBe(200)
}

function sipEdgeTrustAnchor(): string {
  const pem = execFileSync(
    'docker',
    ['exec', KAMAILIO_CONTAINER, 'cat', '/var/lib/llamenos/sip-tls/kamailio.pem'],
    { encoding: 'utf8' },
  )
  if (!pem.includes('-----BEGIN CERTIFICATE-----') || pem.includes('PRIVATE KEY')) {
    throw new Error('Kamailio did not publish a certificate-only SIP TLS trust anchor')
  }
  return pem
}

test('a volunteer SIP identity registers through the Kamailio edge, and deletion revokes it', async ({ request }) => {
  await configureAsteriskProvider(request)

  // Hub membership is what authorises the credential (#1540), so the
  // volunteer is a member of a hub — as every volunteer who can take a call is.
  const hubId = await createHub(request, 'Registrar E2E')
  const volunteer = await createUserViaApi(request, { name: 'Registrar E2E Volunteer' })
  await updateUserViaApi(request, volunteer.pubkey, { callPreference: 'both' })
  await addHubMemberViaApi(request, hubId, volunteer.pubkey)

  // The gate agrees before any client asks: SIP is available for asterisk.
  const status = await apiGet<{ available: boolean; provider: string }>(
    request,
    '/telephony/sip-status',
    volunteer.seedHex,
  )
  expect(status.status).toBe(200)
  expect(status.data).toEqual({ available: true, provider: 'asterisk' })

  // /sip-token issues a REAL per-volunteer credential.
  const token = await apiGet<SipTokenResponse>(request, '/telephony/sip-token', volunteer.seedHex)
  expect(token.status, 'the volunteer SIP token is issued').toBe(200)
  const { sip } = token.data
  const expectedUsername = `vol_${volunteer.pubkey.slice(0, 16)}`
  expect(token.data.provider).toBe('asterisk')
  expect(sip.username).toBe(expectedUsername)
  expect(sip.domain).toBe(REGISTRAR_DOMAIN)
  expect(sip.transport).toBe('tls')
  expect(sip.password.length).toBeGreaterThanOrEqual(32)
  // A credential that is not the hub's: ARI's and the bridge's secrets must
  // not be what the client got.
  expect(sip.password).not.toBe(ARI_PASSWORD)
  expect(sip.password).not.toBe(BRIDGE_SECRET)

  // Time-limited TURN credentials (RFC 8489 long-term credential scheme):
  // username "<expiry>:<vol_…>", credential base64(HMAC-SHA1(TURN_SECRET, username)).
  if (TURN_SECRET && TURN_HOST) {
    const turn = sip.iceServers.filter((s) => s.url.startsWith('turn:'))
    expect(turn.length).toBeGreaterThan(0)
    expect(turn.every((s) => s.url.startsWith(`turn:${TURN_HOST}:3478`))).toBe(true)
    const first = turn[0]
    expect(first.username).toMatch(new RegExp(`^\\d+:${expectedUsername}$`))
    // credential = base64(HMAC-SHA1(TURN_SECRET, username)) — RFC 8489
    // time-limited credentials, verifiable against the shared secret here.
    // HMAC-SHA1 is what RFC 8489 §9.2 (and coturn) mandate for TURN
    // long-term credentials; it is not a choice this test can upgrade.
    // codeql[js/weak-cryptographic-algorithm]
    const expectedCredential = createHmac('sha1', TURN_SECRET).update(first.username ?? '').digest('base64')
    expect(timingSafeEqualString(first.credential ?? '', expectedCredential)).toBe(true)
  } else {
    // No relay wired in this stack: STUN-only, no credential material.
    expect(sip.iceServers.every((s) => s.url.startsWith('stun:'))).toBe(true)
  }

  // The endpoint exists on the PBX through ARI — the same store as the trunk.
  for (const [type, id] of volunteerObjects(expectedUsername)) {
    const res = await ariConfigObject(type, id)
    expect(res.status, `ARI ${type}/${id}`).toBe(200)
  }

  // The credential registers over authenticated TLS at the client-facing edge,
  // which forwards it to the real Asterisk registrar.
  const caPem = sipEdgeTrustAnchor()
  const register = (password: string) => registerOverTls({
    host: SIP_EDGE_HOST,
    port: SIP_EDGE_TLS_PORT,
    domain: REGISTRAR_DOMAIN,
    username: sip.username,
    password,
    caPem,
  })
  const registered = await register(sip.password)
  expect(registered.status, `REGISTER: ${registered.reason}`).toBe(200)

  // The edge must not weaken the registrar's digest challenge.
  const wrong = await register('definitely-not-the-issued-secret')
  expect(wrong.status).toBe(401)

  // Re-issuance is idempotent: the same credential, still registering.
  const reissued = await apiGet<SipTokenResponse>(request, '/telephony/sip-token', volunteer.seedHex)
  expect(reissued.status).toBe(200)
  expect(reissued.data.sip.password).toBe(sip.password)
  const reregistered = await register(sip.password)
  expect(reregistered.status, `re-REGISTER: ${reregistered.reason}`).toBe(200)

  // Revocation: deleting the volunteer removes the PJSIP objects, and the
  // still-derivable secret authenticates nothing afterwards.
  const del = await apiDelete(request, `/users/${volunteer.pubkey}`)
  expect(del.status).toBe(200)
  for (const [type, id] of volunteerObjects(expectedUsername)) {
    const res = await ariConfigObject(type, id)
    expect(res.status, `ARI ${type}/${id} after revocation`).toBe(404)
  }
  const afterRevoke = await register(sip.password)
  expect(afterRevoke.status).toBe(401)
})

function timingSafeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/**
 * The granted registration expiry respects the server's cap (plan Task 12).
 *
 * The desktop shell requests REGISTRATION_MAX_EXPIRY_SECONDS (600) and clamps
 * anything larger client-side; the server must ALSO bound it, because a client
 * that asks for more (any other SIP client, an older build) would otherwise
 * hold a binding the registrar's own reachability model does not expect.
 * Measured on the credential the API actually provisioned, through the edge.
 */
test('the granted REGISTER expiry never exceeds the server cap of 600 s', async ({ request }) => {
  await configureAsteriskProvider(request)
  const hubId = await createHub(request, 'Registrar expiry E2E')
  const volunteer = await createUserViaApi(request, { name: 'Registrar Expiry E2E Volunteer' })
  await updateUserViaApi(request, volunteer.pubkey, { callPreference: 'both' })
  await addHubMemberViaApi(request, hubId, volunteer.pubkey)
  const token = await apiGet<SipTokenResponse>(request, '/telephony/sip-token', volunteer.seedHex)
  expect(token.status, 'the volunteer SIP token is issued').toBe(200)
  const { sip } = token.data

  const caPem = sipEdgeTrustAnchor()
  const register = (expires: number) => registerOverTls({
    host: SIP_EDGE_HOST,
    port: SIP_EDGE_TLS_PORT,
    domain: REGISTRAR_DOMAIN,
    username: sip.username,
    password: sip.password,
    caPem,
    expires,
  })
  // Asterisk reports a binding's REMAINING whole seconds, read a few
  // milliseconds after it stored the binding, so a grant of N reads back as
  // N - 1 (measured: 600 → 599, and 3600 → 3599 before the cap existed). The
  // window is that one second and no wider: a cap set below 600 reads at most
  // 598 and fails both checks, a missing cap reads 3599 and fails the first.
  const CAP = 600
  const over = await register(3600)
  expect(over.status, `REGISTER: ${over.reason}`).toBe(200)
  expect(over.grantedExpiry, 'a granted expiry is reported').toBeDefined()
  expect(over.grantedExpiry ?? Number.POSITIVE_INFINITY, 'a 3600 s request is capped').toBeLessThanOrEqual(CAP)
  expect(over.grantedExpiry ?? 0, 'a 3600 s request is capped AT the cap, not below it').toBeGreaterThanOrEqual(CAP - 1)
  const at = await register(CAP)
  expect(at.status, `REGISTER: ${at.reason}`).toBe(200)
  expect(at.grantedExpiry ?? Number.POSITIVE_INFINITY, 'a request at the cap is not exceeded').toBeLessThanOrEqual(CAP)
  expect(at.grantedExpiry ?? 0, 'a request at the cap is granted in full').toBeGreaterThanOrEqual(CAP - 1)
})

/**
 * The gap #1573's review found in this route, closed and proven at the PBX.
 *
 * Revoking a removed volunteer's SIP identity is worth nothing if they can
 * re-provision it by asking for a token again, and the only thing that stopped
 * harm was a `hasHubAccess` filter in ringing.ts — a different module, on a
 * different code path, that nothing required to stay there. So this asserts
 * BOTH halves at the live PBX: the endpoint is gone from Asterisk the moment
 * membership ends, and `/sip-token` refuses to put it back.
 *
 * The "still a member" volunteer in the same hub is the control: a fix that
 * locks out legitimate volunteers is worse than the hole.
 */
test('removal tears the endpoint down at the PBX, and /sip-token will not re-provision it', async ({ request }) => {
  await configureAsteriskProvider(request)
  const hubId = await createHub(request, 'Registrar Revocation E2E')

  const removed = await createUserViaApi(request, { name: 'Removed Volunteer' })
  const kept = await createUserViaApi(request, { name: 'Kept Volunteer' })
  for (const v of [removed, kept]) {
    await updateUserViaApi(request, v.pubkey, { callPreference: 'both' })
    await addHubMemberViaApi(request, hubId, v.pubkey)
  }

  const removedUsername = `vol_${removed.pubkey.slice(0, 16)}`
  const keptUsername = `vol_${kept.pubkey.slice(0, 16)}`
  const caPem = sipEdgeTrustAnchor()
  const register = (username: string, password: string) =>
    registerOverTls({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username,
      password,
      caPem,
    })

  // Both members are issued a credential and register through the TLS edge.
  const issued = await apiGet<SipTokenResponse>(request, '/telephony/sip-token', removed.seedHex)
  expect(issued.status, 'the removed volunteer receives an initial SIP token').toBe(200)
  expect(issued.data.sip.username).toBe(removedUsername)
  expect((await register(removedUsername, issued.data.sip.password)).status).toBe(200)

  const keptIssued = await apiGet<SipTokenResponse>(request, '/telephony/sip-token', kept.seedHex)
  expect(keptIssued.status, 'the retained volunteer receives a SIP token').toBe(200)
  expect((await register(keptUsername, keptIssued.data.sip.password)).status).toBe(200)

  // --- the one administrative act: removal from the hub --------------------
  // Membership is the hub chain's (#3133): the admin's device signs a
  // role_revoke for every bundle the volunteer holds, and the append route
  // tears down whatever the chain stopped listing. There is no unsigned
  // member route to call instead.
  await setHubMemberBundlesViaChain(request, hubId, ADMIN_SEED, removed.pubkey, [])
  const chain = await readChainViaApi(request, hubId, ADMIN_SEED)
  expect(chain.held.get(removed.pubkey)?.size ?? 0, 'the chain no longer lists the removed volunteer').toBe(0)
  expect(chain.held.get(kept.pubkey)?.size ?? 0, 'the chain still lists the kept volunteer').toBeGreaterThan(0)

  // 1. The endpoint is gone AT THE PBX — Asterisk's own view, not ours.
  for (const [type, id] of volunteerObjects(removedUsername)) {
    const res = await ariConfigObject(type, id)
    expect(res.status, `ARI ${type}/${id} after removal`).toBe(404)
  }
  // A registration that outlives revocation is the actual risk: it does not.
  expect((await register(removedUsername, issued.data.sip.password)).status).toBe(401)

  // 2. And it cannot be put back: the issuing route refuses a caller holding
  //    no hub role, so revocation is not bypassable by asking again.
  const reissue = await apiGet<{ error?: string }>(request, '/telephony/sip-token', removed.seedHex)
  expect(reissue.status, JSON.stringify(reissue.data)).toBe(403)
  const status = await apiGet<{ available: boolean }>(request, '/telephony/sip-status', removed.seedHex)
  expect(status.data.available).toBe(false)
  for (const [type, id] of volunteerObjects(removedUsername)) {
    const res = await ariConfigObject(type, id)
    expect(res.status, `ARI ${type}/${id} after refused re-issuance`).toBe(404)
  }

  // 3. The control: the member who is still a member is untouched —
  //    issuance, re-issuance and registration all work exactly as before.
  const keptReissue = await apiGet<SipTokenResponse>(request, '/telephony/sip-token', kept.seedHex)
  expect(keptReissue.status, 'the retained volunteer can reissue a SIP token').toBe(200)
  expect(keptReissue.data.sip.password).toBe(keptIssued.data.sip.password)
  expect((await register(keptUsername, keptReissue.data.sip.password)).status).toBe(200)
  for (const [type, id] of volunteerObjects(keptUsername)) {
    expect((await ariConfigObject(type, id)).status).toBe(200)
  }

  // 4. Re-admission issues a credential the volunteer has never held: a secret
  //    that leaked while they were out of the hub is not resurrected.
  await addHubMemberViaApi(request, hubId, removed.pubkey)
  const readmitted = await apiGet<SipTokenResponse>(request, '/telephony/sip-token', removed.seedHex)
  expect(readmitted.status, 'the readmitted volunteer receives a fresh SIP token').toBe(200)
  expect(readmitted.data.sip.password).not.toBe(issued.data.sip.password)
  expect((await register(removedUsername, readmitted.data.sip.password)).status).toBe(200)
  expect((await register(removedUsername, issued.data.sip.password)).status).toBe(401)
})
