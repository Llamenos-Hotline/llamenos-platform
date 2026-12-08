/**
 * End-to-end: real SIP calls through self-hosted Asterisk.
 *
 *   simulated carrier ──SIP INVITE──▶ Asterisk [from-trunk] ──Stasis──▶ ARI
 *     ──WebSocket──▶ sip-bridge ──signed webhooks──▶ worker (IVR, queue, ringing)
 *     ──/ring──▶ sip-bridge ──ARI originate──▶ PJSIP/<volunteer>@trunk ──▶ carrier
 *     (the volunteer's phone answers) ──▶ /user-answer ──▶ ARI mixing bridge
 *   worker ──play http://app:3000/api/ivr-audio/… (an operator's upload)
 *          or http://app:3000/api/ivr-speech/… (the worker's generated speech)──▶
 *     sip-bridge ──ARI sound:<url>──▶ Asterisk fetches it from the app ──RTP──▶
 *     carrier (recorded)
 *
 * Nothing is simulated on the hotline side: the worker only learns about a call
 * from the bridge's webhooks, and a volunteer is only "answered" because the
 * carrier's phone picked up the leg Asterisk dialled.
 *
 * The SIP trunk is what an operator provisions: every test creates it through
 * POST /provider-setup/create-sip-trunk, which writes it into the PBX over ARI.
 * The PBX ships with no trunk at all.
 *
 * Run with run-call-e2e.sh (it starts the app and the PBX stack on one network).
 */
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { ed25519 } from '@noble/curves/ed25519.js'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { bytesToHex, hexToBytes } from '@shared/encoding'
import { buildAuthMessage, randomAuthNonce } from '@shared/auth-message'
import {
  ADMIN_SEED,
  addHubMemberViaApi,
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  authHeaders,
  createUserViaApi,
  foundHubViaApi,
  listAuditLogViaApi,
  seedHexToPubkey,
  setFallbackGroupViaApi,
} from '../../../../tests/api-helpers'
import { encodePcm16Wav, IVR_WAV_SAMPLE_RATE } from '../../../../src/client/lib/ivr-wav'
import { findClip, wavSamples } from './audio-match'
import { sendRawInvite, type RawInviteOptions, type RawInviteOutcome } from './sip-raw'

const CARRIER = process.env.E2E_CARRIER_CONTAINER ?? 'll-telephony-e2e-sip-carrier-1'
const HOTLINE_PBX = process.env.E2E_ASTERISK_CONTAINER ?? 'll-telephony-e2e-asterisk-1'
const KAMAILIO = process.env.E2E_KAMAILIO_CONTAINER ?? 'll-telephony-e2e-kamailio-1'
/** The SIP edge, as a host-side client reaches it: UDP/TCP 5060 and TLS 5061 are published; the PBX publishes no SIP port */
const SIP_EDGE_HOST = process.env.E2E_SIP_EDGE_HOST ?? '127.0.0.1'
const SIP_EDGE_PORT = Number(process.env.E2E_SIP_EDGE_PORT ?? 5060)
const SIP_EDGE_TLS_PORT = Number(process.env.E2E_SIP_EDGE_TLS_PORT ?? 5061)
/** A container on the PBX's network that is not the edge */
const NETWORK_PEER = process.env.E2E_APP_CONTAINER ?? 'll-telephony-e2e-app-1'
/** The run's SIP edge secrets (sip-edge-env.sh) */
const TRUNK_HEADER_SECRET = process.env.SIP_TRUNK_HEADER_SECRET ?? ''
const EDGE_TOKEN = process.env.SIP_EDGE_TOKEN ?? ''
/** The carrier's SIP host, as the operator types it into the trunk form */
const CARRIER_HOST = 'sip-carrier'
/**
 * The carrier's own source address, as the SIP edge sees it: the address the
 * operator lists as the trunk's `inboundMatch`, which the edge pulls from the app
 * as its allowlist. The carrier dials the edge — the only published SIP
 * listener; see carrier/pjsip.conf — and Kamailio relays the call to Asterisk
 * from its own address, so the PBX never sees the carrier's. The edge is where
 * the carrier is authenticated: it stamps `X-Llamenos-Trunk` on a request from
 * this address and on nothing else, and Asterisk identifies the trunk by that.
 */
function carrierAddress(): string {
  return containerAddress(CARRIER)
}
function containerAddress(container: string): string {
  const ip = execFileSync('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container], { encoding: 'utf8' }).trim()
  if (isIP(ip) !== 4) throw new Error(`could not resolve the address of ${container}`)
  return ip
}
/** An IP-authenticated trunk to the carrier: its real address, never the edge's */
function ipTrunk(): TrunkForm {
  return { domain: CARRIER_HOST, inboundMatch: [carrierAddress()] }
}
/** The username/password the carrier issued for its registration trunk (carrier/pjsip.conf) */
const CARRIER_ISSUED_USERNAME = 'hotline-reg'
const CARRIER_ISSUED_PASSWORD = 'carrier-issued-e2e-only'
/** ARI and the bridge as the app is configured to reach them — their names on the compose network */
const WORKER_BRIDGE_URL = process.env.E2E_WORKER_BRIDGE_URL ?? 'http://sip-bridge:3000'
const ARI_REST_URL = process.env.E2E_ARI_REST_URL ?? 'http://127.0.0.1:8088/ari'
const ARI_USERNAME = process.env.ARI_USERNAME ?? 'llamenos'
const ARI_PASSWORD = process.env.ARI_PASSWORD ?? ''
const BRIDGE_SECRET = process.env.BRIDGE_SECRET ?? ''

/** Carrier numbers under this prefix ring forever (see carrier/extensions.conf) */
const UNANSWERED_PREFIX = '+1555021'

interface CallRecord {
  id: string
  answeredBy?: string | null
  status?: string
  hasRecording?: boolean
}

interface AriChannel {
  id: string
  name: string
  caller: { number: string }
  dialplan: { exten: string }
}

let serial = 0
/** A fresh E.164 number (the worker rate-limits per caller) */
function uniqueNumber(prefix: string, suffixDigits = 6): string {
  serial += 1
  return `${prefix}${String(Date.now() + serial).slice(-suffixDigits)}`
}

/**
 * A volunteer's number. The API refuses a phone the hotline cannot dial (#2192):
 * a +1 number is ten digits after the country code, so a seven-digit carrier
 * prefix leaves four for the suffix — six would make a thirteen-digit number
 * that is refused as too long.
 */
function uniqueVolunteerNumber(prefix: string): string {
  return uniqueNumber(prefix, 4)
}

function carrierCli(command: string): string {
  return execFileSync('docker', ['exec', CARRIER, 'asterisk', '-rx', command], { encoding: 'utf8' })
}

/**
 * The caller dials the hotline and stays on the line for `holdSeconds`. The
 * carrier delivers it over the IP-authenticated trunk, or to the contact the
 * hotline registered when `via` is 'registration'.
 */
function placeCall(caller: string, hotline: string, holdSeconds: number): void {
  carrierCli(`dialplan set global CALLER_NUMBER ${caller}`)
  carrierCli(`channel originate Local/${hotline}@place-call application Wait ${holdSeconds}`)
}

/** Calls the carrier has finished, and calls it has in flight */
function carrierCallCounts(): { processed: number; active: number } {
  const out = carrierCli('core show channels count')
  const count = (re: RegExp) => Number(out.match(re)?.[1] ?? Number.NaN)
  return { processed: count(/^(\d+) calls? processed/m), active: count(/^(\d+) active calls?/m) }
}

/** The call's recording as the app serves it to an admin */
async function fetchRecording(request: APIRequestContext, hubId: string, callId: string): Promise<{ byteLength: number; magic: string }> {
  const path = `/api/hubs/${hubId}/calls/${callId}/recording`
  const res = await request.get(path, { headers: authHeaders(ADMIN_SEED, 'GET', path) })
  expect(res.status(), `GET ${path}`).toBe(200)
  const audio = await res.body()
  return { byteLength: audio.byteLength, magic: audio.subarray(0, 4).toString('latin1') }
}

const ARI_AUTH = { Authorization: `Basic ${btoa(`${ARI_USERNAME}:${ARI_PASSWORD}`)}` }

async function ari<T>(path: string): Promise<T> {
  const res = await fetch(`${ARI_REST_URL}${path}`, { headers: ARI_AUTH })
  expect(res.ok, `ARI GET ${path}`).toBe(true)
  return (await res.json()) as T
}

/** HTTP status of an ARI GET, for an object that may not exist */
async function ariStatus(path: string): Promise<number> {
  const res = await fetch(`${ARI_REST_URL}${path}`, { headers: ARI_AUTH })
  await res.body?.cancel()
  return res.status
}

/** Put the PBX back to how it ships: no SIP trunk. Test setup only — the app has no route for this. */
async function removeTrunk(): Promise<void> {
  const objects = [['registration', 'trunk'], ['identify', 'trunk'], ['endpoint', 'trunk'], ['aor', 'trunk'], ['auth', 'trunk-auth']]
  for (const [type, id] of objects) {
    const res = await fetch(`${ARI_REST_URL}/asterisk/config/dynamic/res_pjsip/${type}/${id}`, { method: 'DELETE', headers: ARI_AUTH })
    await res.body?.cancel()
    expect([204, 404], `ARI DELETE ${type}/${id}`).toContain(res.status)
  }
}

/**
 * Channels on the hotline PBX for this call: the caller's own leg, which carries
 * their number, and the volunteer legs the PBX dialled for it, which present the
 * hotline number the call came in on — never the caller's (#3650). Each test
 * provisions its own hotline, so no other test's volunteer legs match.
 */
async function channelsFor(caller: string, hotline: string): Promise<AriChannel[]> {
  return (await ari<AriChannel[]>('/channels')).filter((ch) => ch.caller.number === caller || ch.caller.number === hotline)
}

/**
 * The carrier's view of the legs the hotline dialled to volunteer phones: each
 * one's dialled number and the caller ID it arrived with (`core show channels
 * concise`: Channel!Context!Exten!Priority!State!App!Data!CallerID!…).
 */
function carrierVolunteerLegs(): Array<{ exten: string; callerId: string }> {
  return carrierCli('core show channels concise')
    .split('\n')
    .map((line) => line.split('!'))
    .filter((fields) => fields[1] === 'volunteer-phones')
    .map((fields) => ({ exten: fields[2] ?? '', callerId: fields[7] ?? '' }))
}

/** Each test provisions its own hub, so the call in it is the one the test placed. */
async function activeCall(request: APIRequestContext, hubId: string): Promise<CallRecord | undefined> {
  const { status, data } = await apiGet<{ calls: CallRecord[] }>(request, `/hubs/${hubId}/calls/active`)
  expect(status).toBe(200)
  return data.calls?.[0]
}

async function historyCall(request: APIRequestContext, hubId: string): Promise<CallRecord | undefined> {
  const { status, data } = await apiGet<{ calls: CallRecord[] }>(request, `/hubs/${hubId}/calls/history`)
  expect(status).toBe(200)
  return data.calls?.[0]
}

async function auditActions(request: APIRequestContext, hubId: string): Promise<string[]> {
  const audit = await listAuditLogViaApi(request, { hubId, limit: 100 })
  return audit.entries.map((e) => e.action)
}

interface TrunkForm {
  domain: string
  username?: string
  password?: string
  /** The carrier's source addresses — the SIP edge's allowlist, never the edge itself */
  inboundMatch?: string[]
}

/** The operator provisions the PBX's SIP trunk to their carrier, through the app */
async function createTrunk(request: APIRequestContext, trunk: TrunkForm): Promise<void> {
  const res = await apiPost<Record<string, unknown>>(request, '/provider-setup/create-sip-trunk', { provider: 'asterisk', ...trunk })
  expect(res.status, JSON.stringify(res.data)).toBe(200)
  expect(res.data).toMatchObject({ sipProvider: trunk.domain })
  expect(res.data.sipUsername).toBe(trunk.username)
  // A carrier-issued password goes to the PBX and nowhere else.
  expect(JSON.stringify(res.data)).not.toContain(CARRIER_ISSUED_PASSWORD)
}

/**
 * A hub with its own hotline number, served by this Asterisk, whose fallback
 * group (nobody is on shift) is one volunteer with the given phone number, and
 * whose IVR offers `languages` (one: no menu).
 * The Asterisk provider is configured and, unless `trunk` is null, the SIP
 * trunk provisioned (IP-authenticated to the carrier by default).
 */
async function provisionHotline(
  request: APIRequestContext,
  volunteerPhone: string,
  trunk: TrunkForm | null = ipTrunk(),
  languages: string[] = ['en'],
) {
  const hotline = uniqueNumber('+1555010')
  // Founded as a client founds one: the admin's device signs the genesis (#2963).
  const hub = await foundHubViaApi<{ hub: { id: string } }>(request, {
    name: `Asterisk E2E ${hotline}`,
    phoneNumber: hotline,
  })
  expect(hub.status, JSON.stringify(hub.data)).toBe(201)
  const hubId = hub.data.hub.id
  // One language by default: no spoken menu for the call to sit through.
  expect((await apiPatch(request, `/hubs/${hubId}/settings/ivr-languages`, { enabledLanguages: languages })).status).toBe(200)

  const configured = await apiPost(request, '/provider-setup/configure', {
    provider: 'asterisk',
    phoneNumber: hotline,
    credentials: {
      bridgeCallbackUrl: WORKER_BRIDGE_URL,
      bridgeSecret: BRIDGE_SECRET,
    },
  })
  expect(configured.status, JSON.stringify(configured.data)).toBe(200)

  const volunteer = await createUserViaApi(request, { name: 'E2E Volunteer', phone: volunteerPhone })
  await addHubMemberViaApi(request, hubId, volunteer.pubkey)
  await setFallbackGroupViaApi(request, [volunteer.pubkey], hubId)
  if (trunk) await createTrunk(request, trunk)
  return { hotline, hubId, volunteer }
}

/** An answered call runs its course: the volunteer answers, talks, hangs up, and both legs are released */
async function expectAnsweredAndCompleted(request: APIRequestContext, hubId: string, caller: string, hotline: string, volunteerPubkey: string) {
  await expect
    .poll(() => activeCall(request, hubId), { timeout: 30_000, message: 'call answered by the volunteer' })
    .toMatchObject({ answeredBy: volunteerPubkey, status: 'in-progress' })
  await expect
    .poll(() => historyCall(request, hubId), { timeout: 30_000, message: 'call completed in history' })
    .toMatchObject({ answeredBy: volunteerPubkey, status: 'completed' })
  await expect.poll(async () => (await channelsFor(caller, hotline)).length, { timeout: 15_000 }).toBe(0)
}

test('an inbound SIP call rings the volunteer, bridges them to the caller, and is recorded', async ({ request }) => {
  const { hotline, hubId, volunteer } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  // A hub records answered calls only when it has opted in (#1505); the caller is
  // told so in the greeting before they are connected.
  const optedIn = await apiPatch<{ recordCalls: boolean }>(request, `/hubs/${hubId}/settings/call`, { recordCalls: true })
  expect(optedIn.status, JSON.stringify(optedIn.data)).toBe(200)
  expect(optedIn.data.recordCalls).toBe(true)
  const caller = uniqueNumber('+1555777')

  carrierCli('dialplan set global VOLUNTEER_TALK_SECONDS 12')
  placeCall(caller, hotline, 60)

  // The worker learnt about the call, rang the volunteer's phone, and accepted
  // the volunteer's pickup: the call is in progress and answered by them.
  await expect
    .poll(() => activeCall(request, hubId), { timeout: 30_000, message: 'call answered by the volunteer' })
    .toMatchObject({ answeredBy: volunteer.pubkey, status: 'in-progress' })

  // On the PBX: the caller and the volunteer's leg share one mixing bridge.
  const callerLeg = (await channelsFor(caller, hotline)).find((ch) => ch.dialplan.exten === hotline)
  if (!callerLeg) throw new Error('the caller leg is not up on the hotline PBX')
  // The worker records the pickup the moment the volunteer answers; the bridge
  // is built a moment later, once the sip-bridge has the answer, so wait for it.
  const bridgeOfCaller = async () =>
    (await ari<Array<{ bridge_type: string; channels: string[] }>>('/bridges')).find((b) => b.channels.includes(callerLeg.id))
  await expect
    .poll(async () => (await bridgeOfCaller())?.channels.length, { timeout: 15_000, message: 'the caller and the volunteer are bridged' })
    .toBe(2)
  expect((await bridgeOfCaller())?.bridge_type).toBe('mixing')

  // The volunteer hangs up: their leg's `completed` status ends the call...
  await expect
    .poll(() => historyCall(request, hubId), { timeout: 30_000, message: 'call completed in history' })
    .toMatchObject({ answeredBy: volunteer.pubkey, status: 'completed' })
  // ...and the caller is released with them, not left alone in the bridge.
  await expect.poll(async () => (await channelsFor(caller, hotline)).length, { timeout: 15_000 }).toBe(0)
  // The caller's leg ended at the CARRIER too: the PBX's BYE went out through the edge.
  await expect.poll(() => carrierCallCounts().active, { timeout: 15_000, message: 'the PBX BYE reached the carrier' }).toBe(0)

  const actions = await auditActions(request, hubId)
  expect(actions).toContain('callAnswered')
  expect(actions).toContain('callEnded')

  // The bridged call was recorded. The worker copies the recording off the PBX
  // into its own sealed store and deletes the PBX's copy (#2309), so it is played
  // back the way a user plays it: from the app, by the call's id.
  await expect
    .poll(async () => (await historyCall(request, hubId))?.hasRecording, { timeout: 30_000, message: 'the worker kept the call recording' })
    .toBe(true)
  const recording = await fetchRecording(request, hubId, (await historyCall(request, hubId))!.id)
  expect(recording.magic).toBe('RIFF')
  // 12 s of 8 kHz 16-bit mono is ~190 KB; anything near the header size means nothing was captured.
  expect(recording.byteLength).toBeGreaterThan(50_000)
})

test('a caller who hangs up while the volunteer phone rings ends as unanswered, and the ringing stops', async ({ request }) => {
  const volunteerPhone = uniqueVolunteerNumber(UNANSWERED_PREFIX)
  const { hotline, hubId } = await provisionHotline(request, volunteerPhone)
  const caller = uniqueNumber('+1555778')

  // The multi-language menu waits 8 s for a digit; hang up once the phone is ringing.
  placeCall(caller, hotline, 14)

  await expect
    .poll(() => activeCall(request, hubId), { timeout: 20_000, message: 'call ringing' })
    .toMatchObject({ status: 'ringing' })
  await expect
    .poll(async () => (await channelsFor(caller, hotline)).length, { timeout: 10_000, message: 'volunteer leg dialled' })
    .toBe(2)

  // The volunteer leg presents the hotline number this call came in on — on the PBX
  // and at the carrier it went out through. The caller's number stays on their own
  // leg and travels nowhere outward (#3650).
  const pbxLegs = await channelsFor(caller, hotline)
  expect(pbxLegs.filter((ch) => ch.caller.number === caller), 'only the caller\'s own leg carries their number').toHaveLength(1)
  expect(pbxLegs.filter((ch) => ch.caller.number === hotline), 'the volunteer leg presents the hotline number').toHaveLength(1)
  await expect
    .poll(() => carrierVolunteerLegs().filter((leg) => leg.exten === volunteerPhone), { timeout: 10_000, message: 'the volunteer leg reached the carrier' })
    .toEqual([{ exten: volunteerPhone, callerId: hotline }])
  expect(
    carrierCli('core show channels concise').split('\n').filter((line) => line.split('!')[1] === 'volunteer-phones' && line.includes(caller)),
    'the caller\'s number reached the carrier on a volunteer leg',
  ).toEqual([])

  // The caller's hangup reaches the worker (queue-exit: hangup) and ends the call.
  await expect
    .poll(() => historyCall(request, hubId), { timeout: 30_000, message: 'call unanswered in history' })
    .toMatchObject({ status: 'unanswered' })
  expect(await auditActions(request, hubId)).toContain('callMissed')

  // Nobody is left ringing a volunteer for a caller who is gone.
  await expect.poll(async () => (await channelsFor(caller, hotline)).length, { timeout: 10_000 }).toBe(0)
  expect(carrierCli('core show channels count')).toMatch(/^0 active calls/m)
})

test('the carrier cannot reach the hotline until the operator provisions the SIP trunk', async ({ request }) => {
  const { hotline, hubId, volunteer } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'), null)
  await removeTrunk()
  expect(await ariStatus('/asterisk/config/dynamic/res_pjsip/endpoint/trunk')).toBe(404)

  // No trunk: the carrier's INVITE matches no endpoint and Asterisk refuses it.
  const refused = uniqueNumber('+1555779')
  const before = carrierCallCounts().processed
  placeCall(refused, hotline, 20)
  await expect
    .poll(carrierCallCounts, { timeout: 15_000, message: 'the carrier gave up on the call' })
    .toEqual({ processed: before + 1, active: 0 })
  expect(await historyCall(request, hubId)).toBeUndefined()
  expect(await activeCall(request, hubId)).toBeUndefined()

  // The operator provisions the trunk; the carrier's next call reaches the hotline.
  await createTrunk(request, ipTrunk())
  const caller = uniqueNumber('+1555779')
  carrierCli('dialplan set global VOLUNTEER_TALK_SECONDS 4')
  placeCall(caller, hotline, 60)
  await expectAnsweredAndCompleted(request, hubId, caller, hotline, volunteer.pubkey)
})

test('a provisioned SIP trunk survives an Asterisk restart', async ({ request }) => {
  const { hotline, hubId, volunteer } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))

  await restartPbx()

  // Nothing re-provisioned the trunk: the call is routed by the one written before the restart.
  const caller = uniqueNumber('+1555780')
  carrierCli('dialplan set global VOLUNTEER_TALK_SECONDS 4')
  placeCall(caller, hotline, 60)
  await expectAnsweredAndCompleted(request, hubId, caller, hotline, volunteer.pubkey)
})

test('a registration trunk registers with the credentials the carrier issued, and routes a call both ways', async ({ request }) => {
  const { hotline, hubId, volunteer } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'), {
    domain: CARRIER_HOST,
    username: CARRIER_ISSUED_USERNAME,
    password: CARRIER_ISSUED_PASSWORD,
  })

  // The carrier accepted the hotline's REGISTER: it holds a contact for the trunk.
  await expect
    .poll(() => carrierCli('pjsip show contacts'), { timeout: 30_000, message: 'the hotline registered with the carrier' })
    .toMatch(/Contact:\s+hotline-reg\/sip:hotline-reg@/)

  // Inbound arrives the way every carrier call does: at the edge, from the
  // carrier's address, stamped with the trunk header there. A registration trunk
  // sets no `line` (#3249), so nothing else identifies it — and the contact it
  // registered is the operator's SIP_EXTERNAL_ADDRESS, which is the edge's port
  // in a deployment. This compose network has no such address, so the carrier is
  // pointed at the edge directly. Outbound to the volunteer authenticates with
  // the same credentials (the carrier challenges the hotline-reg endpoint).
  const caller = uniqueNumber('+1555781')
  carrierCli('dialplan set global VOLUNTEER_TALK_SECONDS 4')
  placeCall(caller, hotline, 60)
  await expectAnsweredAndCompleted(request, hubId, caller, hotline, volunteer.pubkey)
})

// ---- Who the PBX believes is the carrier ----
//
// Behind the edge the PBX sees every request from Kamailio's address, so the
// carrier is authenticated at the edge and the PBX is told by a header only the
// edge can write (`X-Llamenos-Trunk`). These pin both halves from the PBX's own
// side: its SIP trace is the receiving end's account of what arrived, and its
// channels are what the request became.

/** A trunk header of the right shape carrying a secret that is not this deployment's */
function guessedTrunkHeader(): string {
  return `X-Llamenos-Trunk: trunk.${randomBytes(32).toString('hex')}`
}

function pbxCli(command: string): string {
  return execFileSync('docker', ['exec', HOTLINE_PBX, 'asterisk', '-rx', command], { encoding: 'utf8' })
}

/** The PBX's SIP trace since `since`: every message it received or sent, as it saw it */
function pbxSipTrace(since: string): string {
  return execFileSync('docker', ['logs', '--since', since, HOTLINE_PBX], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
}

/** The requests the PBX received for this Call-ID, each as one block of the trace */
function pbxReceivedRequests(trace: string, callId: string): string[] {
  return trace
    .split('<--- Received SIP request')
    .slice(1)
    .map((block) => block.split(/<--- (?:Transmitting|Received) SIP/)[0])
    .filter((block) => block.includes(`Call-ID: ${callId}`))
}

/** The edge's published trust anchor — a client verifies the edge against exactly this */
function edgeTrustAnchor(): string {
  return execFileSync('docker', ['exec', KAMAILIO, 'cat', '/var/lib/llamenos/sip-tls/kamailio.pem'], { encoding: 'utf8' })
}

/**
 * Turn the PBX's SIP trace on and prove it shows what the edge relays: a "the PBX
 * never saw it" assertion is vacuous with the logger off. The control is a client
 * request over TLS — which the edge does relay — and the trace must show it.
 * Returns the time to read the trace from.
 */
async function startPbxTrace(): Promise<string> {
  pbxCli('pjsip set logger on')
  const since = new Date().toISOString()
  const control = await sendRawInvite({
    host: SIP_EDGE_HOST,
    port: SIP_EDGE_TLS_PORT,
    transport: 'tls',
    caPem: edgeTrustAnchor(),
    fromUser: uniqueNumber('+1555989'),
    toUser: '+15550100',
    domain: 'kamailio',
  })
  await expect
    .poll(() => pbxReceivedRequests(pbxSipTrace(since), control.callId).length, {
      timeout: 15_000,
      message: 'the PBX SIP trace shows a request the edge relayed to it',
    })
    .toBeGreaterThan(0)
  return since
}

test('a request on 5060 from a source that is not the carrier is refused by the edge and never reaches the PBX', async ({ request }) => {
  const { hotline } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  const since = await startPbxTrace()

  // A stranger on the published carrier-facing listener — once as what it is, and
  // once claiming to be the trunk by writing the header itself.
  for (const headers of [[], ['X-Llamenos-Trunk: trunk'], [guessedTrunkHeader()]]) {
    const caller = uniqueNumber('+1555990')
    const outcome = await sendRawInvite({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_PORT,
      transport: 'udp',
      fromUser: caller,
      toUser: hotline,
      domain: 'kamailio',
      headers,
    })
    expect(outcome.finalStatus, `${headers.length ? 'forged header' : 'no header'}: ${outcome.statuses.join(',')}`).toBe(403)
    // From the PBX's side: the request is nowhere in what it received, and it became no call.
    expect(pbxReceivedRequests(pbxSipTrace(since), outcome.callId)).toHaveLength(0)
    expect(await channelsFor(caller, hotline)).toHaveLength(0)
  }
})

test('a stranger cannot make the edge relay a request for a dialog it never recorded (#3239)', async ({ request }) => {
  const { hotline } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  const since = await startPbxTrace()
  const caller = uniqueNumber('+1555992')

  // A To tag makes the request in-dialog, and a Route naming the edge makes it
  // relayable by the edge's loose routing, to whatever its request-URI says (here
  // the PBX, so that the PBX's own trace is the witness; it could as well be any
  // address). The edge never recorded this dialog, so it relays nothing: 403 from
  // the edge itself, and the PBX's SIP trace has no sign of the request. The
  // forged trunk header changes nothing — it is stripped, and nothing is relayed
  // to carry it.
  const outcome = await sendRawInvite({
    host: SIP_EDGE_HOST,
    port: SIP_EDGE_PORT,
    transport: 'udp',
    fromUser: caller,
    toUser: hotline,
    domain: 'asterisk',
    toTag: 'forged-to-tag',
    headers: ['Route: <sip:kamailio;lr>', 'X-Llamenos-Trunk: trunk'],
  })
  expect(outcome.finalStatus, `final status ${outcome.finalStatus} (all: ${outcome.statuses.join(',')})`).toBe(403)
  expect(pbxReceivedRequests(pbxSipTrace(since), outcome.callId)).toHaveLength(0)
  expect(await channelsFor(caller, hotline)).toHaveLength(0)
})

test('an answered call is ended from either end through the edge: the carrier\'s BYE reaches the PBX and the PBX\'s reaches the carrier', async ({ request }) => {
  const { hotline, hubId, volunteer } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))

  // The caller's leg is the dialog that runs through the edge (the carrier dials
  // the edge, which relays to the PBX); the volunteer's leg is the PBX dialling
  // the carrier, which does not. Two calls, one hung up from each end.
  carrierCli('dialplan set global VOLUNTEER_TALK_SECONDS 60')
  // The carrier's channel for the caller's leg is the one its Dial() made to the hotline (application
  // AppDial); the volunteer's phone is a different channel the PBX dialled, in volunteer-phones.
  const carrierCallerLegs = () =>
    carrierCli('core show channels concise').split('\n').filter((l) => l.startsWith('PJSIP/hotline-') && l.includes('!AppDial!')).map((l) => l.split('!')[0])

  // The carrier hangs up its leg to the hotline: its BYE comes in through the edge.
  const first = uniqueNumber('+1555781')
  placeCall(first, hotline, 90)
  await expect
    .poll(() => activeCall(request, hubId), { timeout: 30_000, message: 'call answered by the volunteer' })
    .toMatchObject({ answeredBy: volunteer.pubkey, status: 'in-progress' })
  const [leg] = carrierCallerLegs()
  if (!leg) throw new Error('the carrier has no caller leg to the hotline')
  carrierCli(`channel request hangup ${leg}`)
  await expect.poll(async () => (await channelsFor(first, hotline)).length, { timeout: 15_000, message: 'the carrier BYE did not end the call on the PBX' }).toBe(0)
  await expect.poll(() => historyCall(request, hubId), { timeout: 30_000 }).toMatchObject({ status: 'completed' })

  // The PBX hangs up the caller's leg: its BYE goes out through the edge, and
  // the carrier's leg ends because the carrier received it.
  const second = uniqueNumber('+1555782')
  placeCall(second, hotline, 90)
  await expect.poll(() => activeCall(request, hubId), { timeout: 30_000, message: 'second call answered' }).toMatchObject({ status: 'in-progress' })
  const callerLeg = (await channelsFor(second, hotline)).find((ch) => ch.dialplan.exten === hotline)
  if (!callerLeg) throw new Error('the caller leg is not up on the hotline PBX')
  expect(carrierCallerLegs()).toHaveLength(1)
  const hangup = await fetch(`${ARI_REST_URL}/channels/${encodeURIComponent(callerLeg.id)}`, { method: 'DELETE', headers: ARI_AUTH })
  await hangup.body?.cancel()
  expect(hangup.status, 'ARI hangup of the caller leg').toBe(204)
  await expect.poll(() => carrierCallerLegs().length, { timeout: 15_000, message: 'the PBX BYE did not reach the carrier through the edge' }).toBe(0)
})

// The HEADER path: the From user below matches no endpoint, so the header is
// the only thing that could identify this request. A From user of `trunk` is
// the next three tests (#3249).
test('the trunk header a client writes over TLS 5061 does not survive the edge to identify it', async ({ request }) => {
  const { hotline } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  const since = await startPbxTrace()
  const caller = uniqueNumber('+1555991')

  // A client over the verified TLS listener: not the carrier, so whatever it
  // writes in the trunk header must not survive the edge. Both spellings, and a
  // From user no endpoint is named after, so only the header could identify it.
  const outcome = await sendRawInvite({
    host: SIP_EDGE_HOST,
    port: SIP_EDGE_TLS_PORT,
    transport: 'tls',
    caPem: edgeTrustAnchor(),
    fromUser: caller,
    toUser: hotline,
    domain: 'kamailio',
    headers: [guessedTrunkHeader(), 'x-llamenos-trunk: trunk'],
  })

  // The edge relays a client's request (the PBX authenticates it), so the PBX
  // does receive this one — without the header, and refused as unidentified.
  const received = pbxReceivedRequests(pbxSipTrace(since), outcome.callId)
  expect(received.length, 'the PBX received the client request').toBeGreaterThan(0)
  for (const block of received) expect(block.toLowerCase()).not.toContain('x-llamenos-trunk')
  expect(outcome.finalStatus, `final status ${outcome.finalStatus} (all: ${outcome.statuses.join(',')})`).toBeGreaterThanOrEqual(400)
  expect(outcome.finalStatus).toBeLessThan(500)
  expect(await channelsFor(caller, hotline)).toHaveLength(0)
})

// ---- Nothing a client writes selects the trunk (#3249) ----
//
// The trunk endpoint has no inbound auth, so it is identifiable by the header the
// edge stamps and by nothing else (`identify_by: header`). Before, pjsip.conf's
// `username` identifier matched a From user of `trunk` to it: a TLS client was
// answered 200 and got a PJSIP/trunk-… channel with no header at all.

/** The names of the channels the trunk endpoint owns on the hotline PBX right now */
async function trunkChannelNames(): Promise<string[]> {
  return (await ari<AriChannel[]>('/channels')).map((ch) => ch.name).filter((name) => name.startsWith('PJSIP/trunk-')).sort()
}

/** Whatever else the request was, it was not accepted as the carrier's call, and it became no trunk channel */
async function expectNotTheTrunk(outcome: { finalStatus: number | null; statuses: number[] }, before: string[]): Promise<void> {
  expect(outcome.finalStatus, `final status ${outcome.finalStatus} (all: ${outcome.statuses.join(',')})`).not.toBeNull()
  expect(outcome.finalStatus, `final status ${outcome.finalStatus}`).toBeGreaterThanOrEqual(300)
  expect(await trunkChannelNames()).toEqual(before)
  expect((await ari<AriChannel[]>('/channels')).filter((ch) => ch.caller.number === 'trunk')).toHaveLength(0)
}

test('a client on TLS 5061 cannot become the trunk by writing From: sip:trunk@ (#3249)', async ({ request }) => {
  const { hotline } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  const since = await startPbxTrace()
  const before = await trunkChannelNames()

  const outcome = await sendRawInvite({
    host: SIP_EDGE_HOST,
    port: SIP_EDGE_TLS_PORT,
    transport: 'tls',
    caPem: edgeTrustAnchor(),
    fromUser: 'trunk',
    toUser: hotline,
    domain: 'kamailio',
  })

  // The edge relays a client's request, so the PBX saw this one — and, with no
  // header and no matching identifier, refused it.
  expect(pbxReceivedRequests(pbxSipTrace(since), outcome.callId).length, 'the PBX received the client request').toBeGreaterThan(0)
  await expectNotTheTrunk(outcome, before)
})

test('a request on 5060 in dialog form with From: sip:trunk@ is not the trunk either (#3249)', async ({ request }) => {
  const { hotline } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  const since = await startPbxTrace()
  const before = await trunkChannelNames()

  const outcome = await sendRawInvite({
    host: SIP_EDGE_HOST,
    port: SIP_EDGE_PORT,
    transport: 'udp',
    fromUser: 'trunk',
    toUser: hotline,
    domain: 'asterisk',
    toTag: 'forged-to-tag',
    headers: ['Route: <sip:kamailio;lr>'],
  })

  // The edge refuses a dialog it never recorded (#3239), so this never reaches the PBX at all.
  expect(outcome.finalStatus, `final status ${outcome.finalStatus} (all: ${outcome.statuses.join(',')})`).toBe(403)
  expect(pbxReceivedRequests(pbxSipTrace(since), outcome.callId)).toHaveLength(0)
  await expectNotTheTrunk(outcome, before)
})

test('a line parameter in a request-URI does not make a client the trunk, even the one the trunk registered (#3249)', async ({ request }) => {
  // A registration trunk: the PBX registers with the carrier, and the contact it
  // registers is what a `line` would travel in — readable by the carrier, and by
  // anyone who can see the REGISTER.
  const { hotline } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'), {
    domain: CARRIER_HOST,
    username: CARRIER_ISSUED_USERNAME,
    password: CARRIER_ISSUED_PASSWORD,
  })
  // `pjsip show contacts` truncates the URI (it cut `;line=…` to `;li`), so read
  // the contact whole from the AOR.
  const registeredContact = () => carrierCli('pjsip show aor hotline-reg').match(/^\s*contact\s*:\s*(sip:hotline-reg@\S+)/m)?.[1]
  await expect.poll(registeredContact, { timeout: 30_000, message: 'the hotline registered with the carrier' }).toBeDefined()
  const registered = registeredContact() ?? ''
  // The value a client would write: the registration's own, if it advertised
  // one, so the request below is the strongest a client could send.
  const line = registered.match(/;line=([^;>\s]+)/)?.[1] ?? '0123456789abcdef'

  const since = await startPbxTrace()
  const before = await trunkChannelNames()
  const caller = uniqueNumber('+1555993')
  for (const fromUser of [caller, 'trunk']) {
    const outcome = await sendRawInvite({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      transport: 'tls',
      caPem: edgeTrustAnchor(),
      fromUser,
      toUser: hotline,
      domain: 'kamailio',
      uriParams: `;line=${line}`,
    })
    expect(pbxReceivedRequests(pbxSipTrace(since), outcome.callId).length, 'the PBX received the client request').toBeGreaterThan(0)
    await expectNotTheTrunk(outcome, before)
  }
  // And the registration advertises no line for anyone to copy.
  expect(registered, 'the registered contact').not.toMatch(/;line=/)
})

// ---- The edge's allowlist is the trunk the operator created (#3240) ----

test('one create-sip-trunk call decides whom the edge believes: an unlisted carrier is refused there, a listed one is answered', async ({ request }) => {
  // The trunk lists an address that is not the carrier's (TEST-NET-1).
  const { hotline, hubId, volunteer } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'), {
    domain: CARRIER_HOST,
    inboundMatch: ['192.0.2.10'],
  })
  const since = await startPbxTrace()
  const refused = uniqueNumber('+1555783')
  const before = carrierCallCounts().processed
  placeCall(refused, hotline, 20)
  await expect
    .poll(carrierCallCounts, { timeout: 15_000, message: 'the carrier gave up on the call' })
    .toEqual({ processed: before + 1, active: 0 })
  // Refused at the edge: the PBX never received it.
  expect(pbxSipTrace(since)).not.toContain(refused)
  expect(await historyCall(request, hubId)).toBeUndefined()

  // The one call an operator makes. Nothing else is edited, restarted or reloaded by hand.
  await createTrunk(request, ipTrunk())
  const caller = uniqueNumber('+1555784')
  carrierCli('dialplan set global VOLUNTEER_TALK_SECONDS 4')
  placeCall(caller, hotline, 60)
  await expectAnsweredAndCompleted(request, hubId, caller, volunteer.pubkey)
})

test('the carrier list is served on the internal network and never through the public reverse proxy', async ({ request }) => {
  await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  const path = '/internal/sip-edge/carrier-sources'
  const authorization = { Authorization: `Bearer ${EDGE_TOKEN}` }
  const direct = await request.get(path, { headers: authorization })
  expect(direct.status()).toBe(200)
  expect(await direct.json()).toEqual([{ cidr: `${carrierAddress()}/32`, trunkId: 'trunk' }])
  expect((await request.get(path)).status(), 'without the token').toBe(401)

  // The shipped Caddyfile in front of this app, with the shipped image, holding
  // the real token: the most a public client could ever send.
  const compose = readFileSync(fileURLToPath(new URL('../../docker-compose.yml', import.meta.url)), 'utf8')
  const image = compose.match(/image: (caddy:\S+)/)?.[1]
  if (!image) throw new Error('no caddy image in docker-compose.yml')
  const caddyfile = fileURLToPath(new URL('../../Caddyfile', import.meta.url))
  const network = execFileSync('docker', ['inspect', '-f', '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}', NETWORK_PEER], { encoding: 'utf8' }).trim()
  const proxy = `${HOTLINE_PBX}-caddy-probe`
  execFileSync('docker', ['rm', '-f', proxy], { stdio: 'ignore' })
  execFileSync('docker', ['run', '-d', '--name', proxy, '--network', network, '-e', 'DOMAIN=:80', '-v', `${caddyfile}:/etc/caddy/Caddyfile:ro`, '-p', '127.0.0.1::80', image], { stdio: 'ignore' })
  try {
    const address = execFileSync('docker', ['port', proxy, '80/tcp'], { encoding: 'utf8' }).split('\n')[0].trim()
    const through = async (target: string) => {
      const res = await fetch(`http://${address}${target}`, { headers: authorization })
      return { status: res.status, body: await res.text() }
    }
    // Control: the proxy is up and reaches this app.
    await expect
      .poll(() => through('/api/health/ready').then((r) => r.status).catch(() => 0), { timeout: 30_000, message: 'the app through Caddy' })
      .toBe(200)
    for (const target of [path, '/Internal/sip-edge/carrier-sources', '//internal/sip-edge/carrier-sources', '/%69nternal/sip-edge/carrier-sources', '/api/../internal/sip-edge/carrier-sources']) {
      const res = await through(target)
      expect(res.status, target).not.toBe(200)
      expect(res.body, target).not.toContain('cidr')
    }
    expect((await through(path)).status).toBe(404)
  } finally {
    execFileSync('docker', ['rm', '-f', proxy], { stdio: 'ignore' })
  }
})

// ---- Past the edge: sent straight to the PBX (#3579) ----
//
// The edge is not the only thing on the PBX's network. These send from another
// container on it, directly to the PBX, so nothing strips or stamps the header:
// what stands between that sender and the trunk is the header's secret value
// and, where the edge's address is pinned, the SIP ACL.

const execFileAsync = promisify(execFile)

/** Run a script with bun inside the network peer, and return what it printed as JSON */
async function onNetworkPeer<T>(script: string): Promise<T> {
  const { stdout } = await execFileAsync('docker', ['exec', NETWORK_PEER, 'bun', '-e', script], { encoding: 'utf8' })
  return JSON.parse(stdout.trim()) as T
}

function inviteFromNetworkPeer(options: Pick<RawInviteOptions, 'transport' | 'fromUser' | 'toUser' | 'headers'>): Promise<RawInviteOutcome> {
  execFileSync('docker', ['cp', fileURLToPath(new URL('./sip-raw.ts', import.meta.url)), `${NETWORK_PEER}:/tmp/sip-raw.ts`])
  const invite: RawInviteOptions = { ...options, host: 'asterisk', port: 5060, domain: 'asterisk' }
  return onNetworkPeer<RawInviteOutcome>(
    `const { sendRawInvite } = await import('/tmp/sip-raw.ts'); console.log(JSON.stringify(await sendRawInvite(${JSON.stringify(invite)})))`,
  )
}

/** The status of an `Upgrade: websocket` request to the PBX's HTTP server, from the network peer */
function websocketUpgrade(path: string, headers: string[]): Promise<number> {
  const request = [
    `GET ${path} HTTP/1.1`,
    'Host: asterisk:8088',
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
    ...headers,
    '',
    '',
  ].join('\r\n')
  return onNetworkPeer<number>(`
    const { connect } = await import('node:net')
    const socket = connect({ host: 'asterisk', port: 8088 }, () => socket.write(${JSON.stringify(request)}))
    socket.once('data', (chunk) => { console.log(Number(String(chunk).split(' ')[1])); socket.destroy() })
  `)
}

test('an INVITE sent straight to the PBX is not the trunk without the edge\'s secret (#3579)', async ({ request }) => {
  const { hotline } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  pbxCli('pjsip set logger on')
  const since = new Date().toISOString()
  const before = await trunkChannelNames()

  for (const transport of ['udp', 'tcp'] as const) {
    // No header; the value shipped until #3579; the right shape with a guessed secret.
    for (const headers of [[], ['X-Llamenos-Trunk: trunk'], [guessedTrunkHeader()]]) {
      const caller = uniqueNumber('+1555994')
      const outcome = await inviteFromNetworkPeer({ transport, fromUser: caller, toUser: hotline, headers })
      const what = `${transport} ${headers[0]?.slice(0, 30) ?? 'no header'}: ${outcome.statuses.join(',')}`
      // The PBX did receive it — so the refusal is the PBX's.
      expect(pbxReceivedRequests(pbxSipTrace(since), outcome.callId).length, what).toBeGreaterThan(0)
      expect(outcome.finalStatus, what).toBe(401)
      expect(await channelsFor(caller), what).toHaveLength(0)
      await expectNotTheTrunk(outcome, before)
    }
  }

  // The control that gives the above its meaning: the same request with the
  // run's real secret is the trunk, and reaches the dialplan.
  const caller = uniqueNumber('+1555995')
  const sent = inviteFromNetworkPeer({ transport: 'udp', fromUser: caller, toUser: hotline, headers: [`X-Llamenos-Trunk: trunk.${TRUNK_HEADER_SECRET}`] })
  await expect
    .poll(async () => (await channelsFor(caller)).map((ch) => ch.name.split('-')[0]), { timeout: 10_000, message: 'identified as the trunk' })
    .toContain('PJSIP/trunk')
  await sent
  for (const channel of await channelsFor(caller)) {
    const res = await fetch(`${ARI_REST_URL}/channels/${encodeURIComponent(channel.id)}`, { method: 'DELETE', headers: ARI_AUTH })
    await res.body?.cancel()
  }
})

test('the PBX takes no SIP over WebSocket on the port ARI runs on (#3579)', async () => {
  // Control: this probe does complete a WebSocket upgrade that the PBX offers.
  const ariEvents = await websocketUpgrade('/ari/events?app=e2e-upgrade-probe', [`Authorization: ${ARI_AUTH.Authorization}`])
  expect(ariEvents).toBe(101)
  // `/ws` is res_http_websocket's, which stays; with pjsip's transport not loaded
  // nothing serves the `sip` subprotocol there, so the upgrade is refused (400).
  // Loaded, this same request is answered 101.
  expect(await websocketUpgrade('/ws', ['Sec-WebSocket-Protocol: sip'])).toBe(400)
})

/** Restart the PBX and wait until the bridge has re-registered its Stasis app with it */
async function restartPbx(): Promise<void> {
  execFileSync('docker', ['restart', HOTLINE_PBX])
  await expect
    .poll(async () => {
      try {
        return (await ari<Array<{ name: string }>>('/applications')).map((a) => a.name)
      } catch {
        return []
      }
    }, { timeout: 60_000, message: 'the bridge reconnected to the restarted PBX' })
    .toContain('llamenos')
}

test('with the edge\'s address pinned, the SIP ACL refuses the rest of the network even with the secret, and the edge\'s calls connect (#3579)', async ({ request }) => {
  const { hotline, hubId, volunteer } = await provisionHotline(request, uniqueVolunteerNumber('+1555020'))
  // The entrypoint's own ACL section, given this network's addresses — what the
  // Ansible deployment sets, where the addresses are pinned.
  const entrypoint = readFileSync(fileURLToPath(new URL('../../asterisk-entrypoint.sh', import.meta.url)), 'utf8')
  const section = entrypoint.slice(entrypoint.indexOf('# ── SIP ACL'), entrypoint.indexOf('# ── end SIP ACL'))
  expect(section).toContain('type = acl')
  const network = execFileSync('docker', ['inspect', '-f', '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}', KAMAILIO], { encoding: 'utf8' }).trim()
  const subnet = execFileSync('docker', ['network', 'inspect', '-f', '{{(index .IPAM.Config 0).Subnet}}', network], { encoding: 'utf8' }).trim()
  execFileSync('docker', [
    'exec',
    '-e', `SIP_ACL_INTERNAL_SUBNET=${subnet}`,
    '-e', `SIP_ACL_EDGE_ADDRESS=${containerAddress(KAMAILIO)}`,
    HOTLINE_PBX, 'sh', '-c', `set -eu\npjsip_frag_dir=/var/lib/asterisk/pjsip.d\n${section}`,
  ])
  // res_pjsip_acl has no reload of its own; res_pjsip's re-reads the `acl` objects.
  pbxCli('module reload res_pjsip.so')
  try {
    for (const transport of ['udp', 'tcp'] as const) {
      const caller = uniqueNumber('+1555996')
      const headers = [`X-Llamenos-Trunk: trunk.${TRUNK_HEADER_SECRET}`]
      await expect
        .poll(async () => (await inviteFromNetworkPeer({ transport, fromUser: caller, toUser: hotline, headers })).finalStatus, {
          timeout: 30_000,
          message: `${transport}: the ACL refuses a non-edge address`,
        })
        .toBe(403)
      expect(await channelsFor(caller), transport).toHaveLength(0)
    }
    // Through the edge the carrier's call connects as before. The CALLER hangs up:
    // its BYE comes through the edge. (The simulated carrier shares the PBX's
    // network, so a BYE it sent straight back on the volunteer's leg would be
    // refused here, which a carrier outside that network is not.)
    const caller = uniqueNumber('+1555785')
    carrierCli('dialplan set global VOLUNTEER_TALK_SECONDS 60')
    placeCall(caller, hotline, 15)
    await expectAnsweredAndCompleted(request, hubId, caller, volunteer.pubkey)
  } finally {
    // The entrypoint rewrites the fragment without the ACL.
    await restartPbx()
  }
})

// ---- What the caller hears ----

/** An admin-signed request header, for a body the JSON helpers cannot send */
function adminAuthorization(method: string, path: string): string {
  const pubkey = seedHexToPubkey(ADMIN_SEED)
  const timestamp = Date.now()
  const nonce = randomAuthNonce()
  const message = buildAuthMessage(pubkey, timestamp, method, path, nonce)
  const token = bytesToHex(ed25519.sign(message, hexToBytes(ADMIN_SEED)))
  return `Bearer ${JSON.stringify({ pubkey, timestamp, token, nonce })}`
}

/** The operator uploads a prompt through the settings API, as the admin UI does */
async function uploadPrompt(request: APIRequestContext, promptType: string, language: string, body: Uint8Array, contentType: string) {
  const path = `/api/settings/ivr-audio/${promptType}/${language}`
  const res = await request.put(path, {
    headers: { Authorization: adminAuthorization('PUT', path), 'Content-Type': contentType },
    data: Buffer.from(body),
  })
  return { status: res.status(), body: await res.text() }
}

/** The caller's next call is recorded, as heard, under this name (carrier/extensions.conf [caller-hears]) */
function recordNextCallAs(name: string): void {
  carrierCli(`dialplan set global HEARD_AS ${name}`)
}

/** What the caller heard on the call recorded under `name`: 8 kHz 16-bit samples, or null before it exists */
function heard(name: string): Int16Array | null {
  let wav: Buffer
  try {
    wav = execFileSync('docker', ['exec', CARRIER, 'cat', `/tmp/heard-${name}.wav`], { stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
  const data = wav.indexOf('data')
  if (data < 0) return null
  const pcm = wav.subarray(data + 8)
  return new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.byteLength & ~1)))
}

const TONE_HZ = 1000
const WINDOW = 800

/** The 100 ms windows of 8 kHz audio in which a `hz` tone (Goertzel) is clearly present */
function toneWindows(samples: Int16Array, hz: number): number[] {
  const coeff = 2 * Math.cos((2 * Math.PI * hz) / IVR_WAV_SAMPLE_RATE)
  const windows: number[] = []
  for (let start = 0; start + WINDOW <= samples.length; start += WINDOW) {
    let s1 = 0
    let s2 = 0
    for (let i = 0; i < WINDOW; i++) {
      const s0 = samples[start + i] + coeff * s1 - s2
      s2 = s1
      s1 = s0
    }
    const amplitude = (2 * Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2))) / WINDOW
    // The upload is at half scale (~16 000); anything near silence is far below this.
    if (amplitude > 2_000) windows.push(start / WINDOW)
  }
  return windows
}

/** Seconds of a `hz` test tone in 8 kHz audio */
function toneSeconds(samples: Int16Array, hz = TONE_HZ): number {
  return (toneWindows(samples, hz).length * WINDOW) / IVR_WAV_SAMPLE_RATE
}

/** When, in seconds into the call, a `hz` tone is first heard */
function toneOnset(samples: Int16Array, hz: number): number {
  const first = toneWindows(samples, hz)[0]
  if (first === undefined) throw new Error(`no ${hz} Hz tone was heard`)
  return (first * WINDOW) / IVR_WAV_SAMPLE_RATE
}

/** A 2 s PCM WAV test tone at `hz`, as the admin UI uploads it */
function testTone(hz: number): Uint8Array {
  const tone = Float32Array.from({ length: 2 * IVR_WAV_SAMPLE_RATE }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / IVR_WAV_SAMPLE_RATE))
  return encodePcm16Wav(tone, IVR_WAV_SAMPLE_RATE)
}

/**
 * The worker's per-caller rate limiter keys `rate_limits` by a digest whose HMAC key is
 * replaced at every wall-clock minute (`CALLER_RATE_KEY_EPOCH_MS` in apps/worker/lib/crypto.ts),
 * deliberately, so digests cannot be linked across windows. Two calls that straddle `hh:mm:00`
 * are therefore two different callers and neither is limited (#3273). A scenario that expects a
 * caller's second call to be turned away must run inside one such window.
 */
const RATE_KEY_EPOCH_MS = 60_000

/**
 * Wait, if need be, for the next rate-key window, so that `budgetMs` of scenario fits inside the
 * one we are in; returns when that window ends. The wait is the window boundary itself, not a
 * guess about how long something takes. `assertOpen` fails loudly if the scenario outran its
 * budget, instead of surfacing as a call that was routed when it should have been turned away.
 */
async function enterRateWindow(budgetMs: number): Promise<{ assertOpen: (what: string) => void }> {
  let windowEnd = (Math.floor(Date.now() / RATE_KEY_EPOCH_MS) + 1) * RATE_KEY_EPOCH_MS
  if (windowEnd - Date.now() < budgetMs) {
    await new Promise((resolve) => setTimeout(resolve, windowEnd - Date.now() + 250))
    windowEnd += RATE_KEY_EPOCH_MS
  }
  return {
    assertOpen: (what) => {
      expect(Date.now(), `${what}: the scenario outran its ${budgetMs} ms rate-limit window budget`).toBeLessThan(windowEnd)
    },
  }
}

/** The caller dials, the hotline turns them away; returns what they heard once the call has ended */
async function callTurnedAway(caller: string, hotline: string, name: string, rateWindow: { assertOpen: (what: string) => void }): Promise<Int16Array> {
  rateWindow.assertOpen(`call ${name}`)
  recordNextCallAs(name)
  const before = carrierCallCounts().processed
  placeCall(caller, hotline, 30)
  // The hotline ends the call itself, long before the caller would have hung up.
  await expect
    .poll(carrierCallCounts, { timeout: 20_000, message: `the hotline ended call ${name}` })
    .toEqual({ processed: before + 1, active: 0 })
  await expect.poll(() => heard(name) !== null, { timeout: 5_000, message: `the carrier's recording of ${name}` }).toBe(true)
  const audio = heard(name)
  if (!audio) throw new Error(`the carrier's recording of ${name} disappeared`)
  return audio
}

test('a turned-away caller hears the prompt the operator uploaded, fetched by the PBX from the app', async ({ request }) => {
  const { hotline, hubId } = await provisionHotline(request, uniqueVolunteerNumber(UNANSWERED_PREFIX))
  // Rate limiting: one call a minute.
  expect((await apiPatch(request, `/hubs/${hubId}/settings/spam`, { rateLimitEnabled: true, maxCallsPerMinute: 1 })).status).toBe(200)

  // The three calls below are one caller, and the limiter only knows a caller within one
  // wall-clock minute: start where they all fit (the scenario takes ~20 s).
  const rateWindow = await enterRateWindow(40_000)

  // The first call uses up the caller's budget: routed as usual, nobody answers, they hang up.
  const caller = uniqueNumber('+1555782')
  placeCall(caller, hotline, 4)
  await expect
    .poll(() => historyCall(request, hubId), { timeout: 30_000, message: 'the first call ended' })
    .toMatchObject({ status: 'unanswered' })
  await expect.poll(carrierCallCounts, { timeout: 15_000 }).toMatchObject({ active: 0 })

  // No prompt uploaded: the hotline tells the caller why, in its own generated voice (#1347).
  const rateLimited = generatedSpeech('en', 'prompt:rateLimited')
  const spoken = await callTurnedAway(caller, hotline, `${caller}-none`, rateWindow)
  expectHeard(spoken, [rateLimited])

  // A browser recording is refused, whatever it says it is; a PCM WAV is accepted.
  const webm = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81])
  expect(await uploadPrompt(request, 'rateLimited', 'en', webm, 'audio/wav')).toEqual({ status: 400, body: JSON.stringify({ error: 'Not a WAV file' }) })
  const uploaded = await uploadPrompt(request, 'rateLimited', 'en', testTone(TONE_HZ), 'audio/wav')
  expect(uploaded.status, uploaded.body).toBe(200)

  try {
    // Now the caller hears the whole 2 s prompt before the hotline hangs up —
    // the operator's recording, instead of the generated one.
    const told = await callTurnedAway(caller, hotline, `${caller}-uploaded`, rateWindow)
    expect(toneSeconds(told)).toBeGreaterThanOrEqual(1.5)
    expect(findClip(told, rateLimited)?.score ?? 0).toBeLessThan(0.3)
  } finally {
    await apiDelete(request, '/settings/ivr-audio/rateLimited/en')
  }
})

/** Distinct tones, so the recording shows which prompt the caller heard, and in what order */
const GREETING_HZ = 600
const HOLD_HZ = 1400

test('a caller hears the uploaded greeting, then the hold message, before they are queued', async ({ request }) => {
  const { hotline, hubId } = await provisionHotline(request, uniqueVolunteerNumber(UNANSWERED_PREFIX))

  // The keys the admin UI uploads (voice-prompts-section.tsx): what a cloud
  // provider plays, the PBX must play too (#1346).
  for (const [promptType, hz] of [['greeting', GREETING_HZ], ['pleaseHold', HOLD_HZ]] as const) {
    const uploaded = await uploadPrompt(request, promptType, 'en', testTone(hz), 'audio/wav')
    expect(uploaded.status, uploaded.body).toBe(200)
  }

  try {
    const caller = uniqueNumber('+1555783')
    const name = `${caller}-queued`
    recordNextCallAs(name)
    placeCall(caller, hotline, 10)
    await expect
      .poll(() => activeCall(request, hubId), { timeout: 20_000, message: 'the caller is queued and ringing' })
      .toMatchObject({ status: 'ringing' })
    await expect
      .poll(() => historyCall(request, hubId), { timeout: 30_000, message: 'the caller hung up' })
      .toMatchObject({ status: 'unanswered' })
    await expect.poll(() => heard(name) !== null, { timeout: 5_000, message: `the carrier's recording of ${name}` }).toBe(true)
    const audio = heard(name)
    if (!audio) throw new Error(`the carrier's recording of ${name} disappeared`)

    // Both whole 2 s prompts, greeting first.
    expect(toneSeconds(audio, GREETING_HZ)).toBeGreaterThanOrEqual(1.5)
    expect(toneSeconds(audio, HOLD_HZ)).toBeGreaterThanOrEqual(1.5)
    expect(toneOnset(audio, GREETING_HZ)).toBeLessThan(toneOnset(audio, HOLD_HZ))
  } finally {
    await apiDelete(request, '/settings/ivr-audio/greeting/en')
    await apiDelete(request, '/settings/ivr-audio/pleaseHold/en')
  }
})

/**
 * The clip the app serves as generated speech for a prompt (`prompt:<key>`)
 * or a language-menu option (`menu:<digit>`) in `locale`, fetched through the
 * signed URL the worker hands the PBX (fetch-speech.ts).
 */
function generatedSpeech(locale: string, spec: string): { locale: string; text: string; samples: Int16Array } {
  const out = execFileSync('bun', [fileURLToPath(new URL('fetch-speech.ts', import.meta.url)), locale, spec], { encoding: 'utf8' })
  const { text, wav } = JSON.parse(out.trim().split('\n').pop() ?? '') as { text: string; wav: string }
  return { locale, text, samples: wavSamples(Buffer.from(wav, 'base64')) }
}

/** Each clip was heard whole, in this order: the samples the app served, through the phone line */
function expectHeard(recording: Int16Array, clips: Array<{ locale: string; text: string; samples: Int16Array }>): void {
  let previous = -1
  for (const clip of clips) {
    const match = findClip(recording, clip.samples)
    const what = `${clip.locale}: "${clip.text}"`
    expect(match?.score ?? 0, `the caller heard ${what}`).toBeGreaterThan(0.9)
    expect(match!.at, `${what} after the clip before it`).toBeGreaterThan(previous)
    previous = match!.at
  }
}

/** A caller who presses nothing, on a hub with a language menu, until they hang up; returns what they heard */
async function callThroughMenu(request: APIRequestContext, hubId: string, caller: string, hotline: string): Promise<Int16Array> {
  const name = `${caller}-menu`
  recordNextCallAs(name)
  placeCall(caller, hotline, 30)
  await expect
    .poll(() => historyCall(request, hubId), { timeout: 60_000, message: 'the caller hung up' })
    .toMatchObject({ status: 'unanswered' })
  await expect.poll(() => heard(name) !== null, { timeout: 5_000, message: `the carrier's recording of ${name}` }).toBe(true)
  const audio = heard(name)
  if (!audio) throw new Error(`the carrier's recording of ${name} disappeared`)
  return audio
}

test('a caller in a language nobody recorded hears the menu and every prompt, generated by the hotline (#1347)', async ({ request }) => {
  // Spanish and French, and not one uploaded prompt.
  const { hotline, hubId } = await provisionHotline(request, uniqueVolunteerNumber(UNANSWERED_PREFIX), undefined, ['es', 'fr'])
  // A French number: pressing nothing, the caller is served in the language their number suggests.
  const audio = await callThroughMenu(request, hubId, uniqueNumber('+3361'), hotline)

  expectHeard(audio, [
    generatedSpeech('es', 'menu:1'),
    generatedSpeech('fr', 'menu:2'),
    generatedSpeech('fr', 'prompt:greeting'),
    generatedSpeech('fr', 'prompt:pleaseHold'),
  ])
})

test('a caller whose language no offline voice speaks is spoken to in the hub\'s first speakable language, not in noise (#679)', async ({ request }) => {
  const { hotline, hubId } = await provisionHotline(request, uniqueVolunteerNumber(UNANSWERED_PREFIX), undefined, ['es', 'fr'])
  // A Philippine number: Tagalog, which espeak-ng cannot speak. The PBX's voice
  // catalog holds only languages generated speech speaks, so the call is not
  // assigned Tagalog (#679); it proceeds in the hub's first speakable language,
  // Spanish — not English, which the hub does not offer.
  const audio = await callThroughMenu(request, hubId, uniqueNumber('+6391'), hotline)

  expectHeard(audio, [
    generatedSpeech('es', 'prompt:greeting'),
    generatedSpeech('es', 'prompt:pleaseHold'),
  ])
})

/** A file from the PBX image, as the PBX itself plays it */
function pbxFile(path: string): Buffer {
  return execFileSync('docker', ['exec', HOTLINE_PBX, 'cat', path], { maxBuffer: 1 << 24 })
}

/** A caller dials the hotline and stays on until `holdSeconds` pass; returns what they heard once the carrier's leg ended */
async function callAndListen(caller: string, hotline: string, name: string, holdSeconds: number): Promise<Int16Array> {
  recordNextCallAs(name)
  const before = carrierCallCounts().processed
  placeCall(caller, hotline, holdSeconds)
  // The carrier counts the caller's call and each volunteer leg the hotline dials, so only "started, and none left" is stable.
  await expect
    .poll(() => { const c = carrierCallCounts(); return c.processed > before && c.active === 0 }, { timeout: (holdSeconds + 30) * 1000, message: `call ${name} ended` })
    .toBe(true)
  await expect.poll(() => heard(name) !== null, { timeout: 5_000, message: `the carrier's recording of ${name}` }).toBe(true)
  const audio = heard(name)
  if (!audio) throw new Error(`the carrier's recording of ${name} disappeared`)
  return audio
}

test('a queued caller hears the hold music, and again after every wait message that cuts it off (#1316)', async ({ request }) => {
  const { hotline } = await provisionHotline(request, uniqueVolunteerNumber(UNANSWERED_PREFIX))
  const audio = await callAndListen(uniqueNumber('+1555030'), hotline, 'hold-music', 35)

  // The track the PBX itself plays on the `default` class, not a stand-in: its opening seconds.
  const track = wavSamples(pbxFile('/var/lib/asterisk/moh/hold-music.wav'))
  const opening = track.subarray(0, 3 * IVR_WAV_SAMPLE_RATE)
  const waitMessage = generatedSpeech('en', 'prompt:waitMessage')
  const message = findClip(audio, waitMessage.samples)
  expect(message?.score ?? 0, 'the caller heard the wait message').toBeGreaterThan(0.9)

  // Music started when the caller was queued; a playback ends it. Hearing the track AFTER the
  // message is what proves it was started again.
  const afterMessage = audio.subarray(Math.round((message!.at + waitMessage.samples.length / IVR_WAV_SAMPLE_RATE) * IVR_WAV_SAMPLE_RATE))
  const music = findClip(afterMessage, opening)
  expect(music?.score ?? 0, 'the caller heard the hold music after the wait message').toBeGreaterThan(0.9)
})

test('a caller who is sent to voicemail hears the prompt and then the beep (#1316)', async ({ request }) => {
  const { hotline, hubId } = await provisionHotline(request, uniqueVolunteerNumber(UNANSWERED_PREFIX))
  // The shortest queue the settings allow: nobody answers, so the caller is sent to voicemail.
  expect((await apiPatch(request, `/hubs/${hubId}/settings/call`, { queueTimeoutSeconds: 30 })).status).toBe(200)
  const audio = await callAndListen(uniqueNumber('+1555030'), hotline, 'voicemail-beep', 75)

  const prompt = generatedSpeech('en', 'prompt:voicemailPrompt')
  const spoken = findClip(audio, prompt.samples)
  expect(spoken?.score ?? 0, 'the caller heard the voicemail prompt').toBeGreaterThan(0.9)

  // ARI plays Asterisk's `beep` sound before it records. The image ships it (a quarter second
  // at 1 kHz); with no such file the recording starts with no cue at all.
  const promptEnd = spoken!.at + prompt.samples.length / IVR_WAV_SAMPLE_RATE
  const afterPrompt = audio.subarray(Math.round(promptEnd * IVR_WAV_SAMPLE_RATE))
  expect(toneSeconds(afterPrompt, TONE_HZ), 'the caller heard the beep after the prompt').toBeGreaterThanOrEqual(0.2)
})
