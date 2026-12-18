/**
 * End-to-end: the client-facing SIP edge is actually UP (#1688).
 *
 * This spec exists because the edge once "looked configured" on every host
 * while never having started: six fatal defects in kamailio.cfg kept the
 * daemon from booting, and nothing anywhere asserted a bound listener — the
 * only test asserted the compose file CONTAINED certain strings, which a
 * dead edge satisfies. Every call measurement in that window bypassed the
 * edge and registered straight to the PBX.
 *
 * So this spec asserts the thing that matters, and nothing about file text:
 *
 *   1. the Kamailio container is running, has never restarted, and answers
 *      on its management socket (kamcmd core.version) — "starting and
 *      STAYING up", not "the container exists";
 *   2. all three listeners are bound AND serving: a SIP OPTIONS over TLS
 *      5061 gets a 200 from Kamailio itself (the handshake is verified against
 *      the published trust anchor — verification is never switched off), and
 *      over UDP 5060 and TCP 5060 — the PBX/carrier listener, where this host is
 *      neither — it gets Kamailio's own 403: the edge authenticates the carrier
 *      there, and answers a stranger with a refusal rather than a service;
 *   3. a real SIP client registers through the edge: a credential is
 *      provisioned on the PBX over ARI (the same dynamic-config mechanism
 *      the worker's registrar uses), a REGISTER over verified TLS gets the
 *      401 challenge and then 200 OK — and a wrong password gets 401, so
 *      the 200 is the registrar's answer through the relay, not the edge
 *      waving everything through;
 *   4. a call the PBX places to that client gets THROUGH the edge and the
 *      dialog completes (#3013): the INVITE reaches the client over the TLS
 *      connection it registered on (the PBX addresses it via the Path the
 *      edge left on the REGISTER, and the edge does not dispatch it back to
 *      the PBX), its Record-Route names a host the client can dial and never
 *      the wildcard, the PBX's ACK comes back, and the client's own BYE —
 *      addressed by that route set — ends the call on the PBX;
 *   5. a call the PBX gives up on while it still rings (the leg that lost a
 *      parallel ring) reaches the client as CANCEL, so it stops ringing;
 *   6. a Path header a client writes itself never reaches the registrar: the
 *      only Route a call to that client carries is the edge's own;
 *   7. an answered call is changed and ended from BOTH ends through the edge:
 *      the PBX's re-INVITE and BYE reach the client, and the client's re-INVITE
 *      reaches the PBX. The edge relays a request inside a dialog only if it
 *      recorded that dialog (#3239), so this is the proof the check lets real
 *      traffic through; asterisk-call.e2e.ts has the other side of it (a
 *      request for a dialog the edge never saw is refused) and the carrier leg;
 *   8. a request inside a dialog the edge never recorded is refused 403 over TLS
 *      too — a client has no more say in where the edge sends SIP than a stranger.
 *
 *   9. a client registers on verified TLS 5061 and nowhere else (#3147, V-A):
 *      a REGISTER over plaintext UDP or TCP 5060 is refused 403 from a stranger
 *      and from the carrier's address — the source the edge used to stamp and
 *      relay to the registrar — while the same listener still answers the
 *      carrier;
 *  10. the PBX holds a registration in memory only: the contact is live while the
 *      client is registered and is in none of the PBX's persistent store, and the
 *      edge keeps no location table of its own;
 *  11. the PBX only accepts DTLS-SRTP media from a volunteer endpoint: a plain
 *      `RTP/AVP` offer and an SDES `RTP/SAVP` offer each get 488 and no media;
 *      only DTLS-SRTP, `UDP/TLS/RTP/SAVP` with a fingerprint (the profile the
 *      shipped Android and desktop clients offer), is answered, with no SDES key
 *      in the answer. The endpoint sets no `use_avpf`, so a SAVPF offer is not
 *      yet accepted: that flips in the change that lands the last client's AVPF.
 *
 * Run with run-register-e2e.sh, which boots the stack and exports the
 * E2E_SIP_EDGE_* / E2E_ARI_REST_URL environment below.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { plainRegisterFromContainer, probeOptions, probePlainRegister, registerOverTcp, registerOverTls } from './sip-register'
import { SipUa } from './sip-ua'
import { REGISTRATION_MAX_EXPIRY_SECONDS, VOLUNTEER_MEDIA_POLICY } from '../../../../apps/worker/telephony/registrar'

const SIP_EDGE_HOST = process.env.E2E_SIP_EDGE_HOST ?? '127.0.0.1'
const SIP_EDGE_PORT = Number(process.env.E2E_SIP_EDGE_PORT ?? 5060)
const SIP_EDGE_TLS_PORT = Number(process.env.E2E_SIP_EDGE_TLS_PORT ?? 5061)
const KAMAILIO_CONTAINER = process.env.E2E_KAMAILIO_CONTAINER ?? 'll-telephony-register-e2e-kamailio-1'
const ARI_REST_URL = process.env.E2E_ARI_REST_URL ?? 'http://127.0.0.1:8088/ari'
const ARI_USERNAME = process.env.ARI_USERNAME ?? 'llamenos'
const ARI_PASSWORD = process.env.ARI_PASSWORD ?? ''
const REGISTRAR_DOMAIN = process.env.E2E_REGISTRAR_DOMAIN ?? '127.0.0.1'
const PBX_CONTAINER = process.env.E2E_ASTERISK_CONTAINER ?? 'll-telephony-register-e2e-asterisk-1'
const CARRIER_CONTAINER = process.env.E2E_CARRIER_CONTAINER ?? 'll-telephony-register-e2e-sip-carrier-1'
/** The edge's name on the network the PBX and the carrier share — what they dial for 5060 */
const EDGE_ON_PBX_NETWORK = 'kamailio'

function kamailioInspect(format: string): string {
  return execFileSync('docker', ['inspect', '-f', format, KAMAILIO_CONTAINER], { encoding: 'utf8' }).trim()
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

/** ARI dynamic config — the same res_pjsip store the worker's registrar writes. */
async function ariConfigObject(
  method: 'GET' | 'PUT' | 'DELETE',
  type: string,
  id: string,
  fields?: Record<string, string>,
): Promise<Response> {
  const url = `${ARI_REST_URL}/asterisk/config/dynamic/res_pjsip/${type}/${encodeURIComponent(id)}`
  return fetch(url, {
    method,
    headers: {
      Authorization: `Basic ${btoa(`${ARI_USERNAME}:${ARI_PASSWORD}`)}`,
      ...(fields ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(fields ? { body: JSON.stringify({ fields: Object.entries(fields).map(([attribute, value]) => ({ attribute, value })) }) } : {}),
  })
}

test('the edge is up: container stable, management socket answering', () => {
  expect(kamailioInspect('{{.State.Status}}')).toBe('running')
  // A container that cannot start sits in a restart loop and still "exists" —
  // the exact way this defect hid. RestartCount 0 is the staying-up half.
  expect(kamailioInspect('{{.RestartCount}}')).toBe('0')
  const version = execFileSync('docker', ['exec', KAMAILIO_CONTAINER, 'kamcmd', 'core.version'], { encoding: 'utf8' })
  expect(version).toContain('kamailio')
})

test('the edge is bound: UDP 5060, TCP 5060 and TLS 5061 all serve SIP', async () => {
  const caPem = sipEdgeTrustAnchor()
  // 403 on 5060 is the edge refusing a source that is neither the PBX nor a
  // carrier (route[CARRIER]): proof the listener is bound, served by Kamailio
  // and enforcing, where a dead listener would time out.
  for (const [transport, port] of [['udp', SIP_EDGE_PORT], ['tcp', SIP_EDGE_PORT], ['tls', SIP_EDGE_TLS_PORT]] as const) {
    const probe = await probeOptions({
      host: SIP_EDGE_HOST,
      port,
      transport,
      domain: REGISTRAR_DOMAIN,
      ...(transport === 'tls' ? { caPem } : {}),
    })
    expect(probe.status, `OPTIONS over ${transport}:${port}: ${probe.reason}`).toBe(transport === 'tls' ? 200 : 403)
  }
})

/** The PJSIP objects for one registrable client, written the way the worker's registrar writes them. */
async function provisionClient(id: string, secret: string, endpointExtra: Record<string, string> = {}): Promise<void> {
  for (const [type, fields] of [
    ['auth', { auth_type: 'userpass', username: id, password: secret }],
    // support_path + rewrite_contact=no: the contact stays the client's own and
    // the Path the edge left on the REGISTER is how the PBX reaches it (#3013).
    ['aor', { max_contacts: '1', remove_existing: 'yes', support_path: 'yes', maximum_expiration: String(REGISTRATION_MAX_EXPIRY_SECONDS) }],
    ['endpoint', {
      context: 'volunteers-sframe',
      aors: id,
      auth: id,
      disallow: 'all',
      allow: 'ulaw',
      direct_media: 'no',
      rtp_symmetric: 'yes',
      force_rport: 'yes',
      rewrite_contact: 'no',
      ...endpointExtra,
    }],
  ] as const) {
    const res = await ariConfigObject('PUT', type, id, fields)
    expect(res.status, `ARI PUT ${type}/${id}: ${await res.text()}`).toBe(200)
  }
}

async function deprovisionClient(id: string): Promise<void> {
  for (const type of ['endpoint', 'aor', 'auth']) {
    await ariConfigObject('DELETE', type, id).catch(() => {})
  }
}

function pbxCli(command: string): string {
  return execFileSync('docker', ['exec', PBX_CONTAINER, 'asterisk', '-rx', command], { encoding: 'utf8' })
}

test('a SIP client registers through the edge, and a wrong secret is refused', async () => {
  // Provisioned directly over ARI: this spec measures the EDGE, so it must
  // not depend on the app API being in the stack. The API-driven issuance of
  // this same object set is asterisk-register.e2e.ts's subject.
  const id = `edge_probe_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  try {
    await provisionClient(id, secret)

    const caPem = sipEdgeTrustAnchor()
    const register = (password: string) => registerOverTls({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username: id,
      password,
      caPem,
    })

    const registered = await register(secret)
    expect(registered.status, `REGISTER through the edge: ${registered.reason}`).toBe(200)

    // The 200 above is only meaningful if the challenge is real: a wrong
    // secret must NOT register through the same path.
    const refused = await register('not-the-provisioned-secret')
    expect(refused.status).toBe(401)
  } finally {
    await deprovisionClient(id)
  }
})

test('a call the PBX places to a client registered through the edge is delivered, answered and ended', async () => {
  const id = `edge_call_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  let ua: SipUa | undefined
  try {
    await provisionClient(id, secret)
    ua = await SipUa.connect({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username: id,
      password: secret,
      caPem: sipEdgeTrustAnchor(),
    })
    expect(await ua.register(), 'REGISTER through the edge').toBe(200)

    // The PBX dials the client's AOR — the same thing the worker's ring does.
    // Wait is a dialplan application that holds an answered channel open, so a
    // call that connects stays up until somebody hangs up.
    pbxCli(`channel originate PJSIP/${id} application Wait 60`)

    // Delivered at the RECEIVING end. Before the Path, Kamailio dispatched this
    // INVITE straight back to the PBX, which refused its own call with
    // "extension not found in context 'from-trunk'" and the client saw nothing.
    const invite = await ua.waitForRequest('INVITE', 15_000)
    expect(invite, 'the INVITE for a client registered through the edge never arrived').not.toBeNull()
    if (!invite) return
    // A request from the PBX to a dialled endpoint names that endpoint — not the edge.
    expect(invite.uri).toContain(id)

    // The route set is what the client addresses every later request to. A
    // wildcard in it is a BYE sent to the client's own loopback.
    expect(invite.recordRoutes.length, invite.raw).toBeGreaterThan(0)
    for (const route of invite.recordRoutes) {
      expect(route, 'Record-Route must not advertise the wildcard').not.toContain('0.0.0.0')
    }
    expect(
      invite.recordRoutes.some((route) => route.includes(`${SIP_EDGE_HOST}:${SIP_EDGE_TLS_PORT}`)),
      `no Record-Route names the address clients dial (${SIP_EDGE_HOST}:${SIP_EDGE_TLS_PORT}):\n${invite.raw}`,
    ).toBe(true)

    ua.answerInvite(
      invite,
      ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 'c=IN IP4 127.0.0.1', 't=0 0', 'm=audio 40000 RTP/AVP 0', 'a=sendrecv', ''].join('\r\n'),
    )
    // The dialog completes: the PBX's ACK for the 200 OK reaches the client.
    expect(await ua.waitForRequest('ACK', 15_000), 'the ACK for the 200 OK never reached the client').not.toBeNull()
    expect(pbxCli('core show channels concise')).toContain(`PJSIP/${id}`)

    // And the client can end it: its BYE, addressed by the Record-Route set it
    // was given, reaches the PBX and the channel goes away.
    ua.hangUp(invite)
    await expect
      .poll(() => pbxCli('core show channels concise'), { message: 'the BYE did not end the call on the PBX', timeout: 15_000 })
      .not.toContain(`PJSIP/${id}`)
  } finally {
    ua?.close()
    await deprovisionClient(id)
  }
})

/**
 * An ARI application of this test's own. A channel has to be in a Stasis
 * application for ARI to act on it (hold answers 409 otherwise), and the
 * Asterisk's real application belongs to the bridge, which would take the call.
 * Resolves once Asterisk has the application registered, so a channel sent to
 * it is not refused.
 */
async function connectAriApplication(app: string): Promise<WebSocket> {
  const base = ARI_REST_URL.replace(/^http/, 'ws').replace(/\/ari\/?$/, '')
  const ws = new WebSocket(`${base}/ari/events?app=${app}&api_key=${encodeURIComponent(ARI_USERNAME)}:${encodeURIComponent(ARI_PASSWORD)}`)
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new Error('the ARI application did not connect')), { once: true })
  })
  return ws
}

/** The ARI channel of the PBX leg dialling this client */
async function pbxChannelFor(id: string): Promise<{ id: string; name: string }> {
  const res = await fetch(`${ARI_REST_URL}/channels`, { headers: { Authorization: `Basic ${btoa(`${ARI_USERNAME}:${ARI_PASSWORD}`)}` } })
  expect(res.status, 'ARI GET /channels').toBe(200)
  const channel = ((await res.json()) as Array<{ id: string; name: string }>).find((c) => c.name.startsWith(`PJSIP/${id}-`))
  if (!channel) throw new Error(`no PBX channel for ${id}`)
  return channel
}

const HELD_SDP = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 'c=IN IP4 127.0.0.1', 't=0 0', 'm=audio 40000 RTP/AVP 0', 'a=sendonly', ''].join('\r\n')

test('an answered call is changed and ended from both ends through the edge', async () => {
  const id = `edge_dialog_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  let ua: SipUa | undefined
  let ariApp: WebSocket | undefined
  try {
    // moh_passthrough: a hold on the PBX side is signalled to the client as a
    // re-INVITE, which is the request this test needs the PBX to originate.
    await provisionClient(id, secret, { moh_passthrough: 'yes' })
    ua = await SipUa.connect({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username: id,
      password: secret,
      caPem: sipEdgeTrustAnchor(),
    })
    expect(await ua.register(), 'REGISTER through the edge').toBe(200)
    ariApp = await connectAriApplication('edge_dialog')
    pbxCli(`channel originate PJSIP/${id} application Stasis edge_dialog`)
    const invite = await ua.waitForRequest('INVITE', 15_000)
    expect(invite, 'the INVITE never arrived').not.toBeNull()
    if (!invite) return
    ua.answerInvite(
      invite,
      ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 'c=IN IP4 127.0.0.1', 't=0 0', 'm=audio 40000 RTP/AVP 0', 'a=sendrecv', ''].join('\r\n'),
    )
    expect(await ua.waitForRequest('ACK', 15_000), 'the ACK for the 200 OK never reached the client').not.toBeNull()
    const channel = await pbxChannelFor(id)

    // PBX -> client: a re-INVITE. The edge recorded this dialog when it relayed
    // the INVITE the PBX made, so the request is relayed on to the client.
    const hold = await fetch(`${ARI_REST_URL}/channels/${encodeURIComponent(channel.id)}/hold`, {
      method: 'POST',
      headers: { Authorization: `Basic ${btoa(`${ARI_USERNAME}:${ARI_PASSWORD}`)}` },
    })
    expect(hold.status, 'ARI hold').toBe(204)
    const reinvite = await ua.waitForRequest('INVITE', 15_000)
    expect(reinvite, 'the PBX re-INVITE never reached the client').not.toBeNull()
    expect(await ua.waitForRequest('ACK', 15_000), 'the PBX ACK for its re-INVITE never reached the client').not.toBeNull()

    // client -> PBX: a re-INVITE. The PBX answers it, so its 200 coming back
    // is the measurement that the request got there.
    expect(await ua.reInvite(invite, HELD_SDP), 'the client re-INVITE through the edge').toBe(200)

    // PBX -> client: the BYE that ends it. (The client's own BYE is the test above.)
    pbxCli(`channel request hangup ${channel.name}`)
    expect(await ua.waitForRequest('BYE', 15_000), 'the PBX BYE never reached the client').not.toBeNull()
    await expect
      .poll(() => pbxCli('core show channels concise'), { message: 'the call did not end on the PBX', timeout: 15_000 })
      .not.toContain(`PJSIP/${id}`)
  } finally {
    ariApp?.close()
    ua?.close()
    await deprovisionClient(id)
  }
})

test('a client cannot have the edge relay a request for a dialog it never recorded', async () => {
  const id = `edge_nodialog_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  let ua: SipUa | undefined
  try {
    await provisionClient(id, secret)
    ua = await SipUa.connect({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username: id,
      password: secret,
      caPem: sipEdgeTrustAnchor(),
    })
    expect(await ua.register(), 'REGISTER through the edge').toBe(200)
    // An authenticated client's BYE for a call that does not exist, addressed to
    // a host of its choosing and carrying the edge's own Route: the edge would
    // have sent it there. It is refused at the edge instead.
    const probe = await ua.sendUnknownDialogRequest('BYE', { target: 'sip:victim@203.0.113.9:5060', route: `<sip:${SIP_EDGE_HOST}:${SIP_EDGE_TLS_PORT};lr>` })
    expect(probe, 'the edge refuses a request for a dialog it never recorded').toBe(403)
  } finally {
    ua?.close()
    await deprovisionClient(id)
  }
})

test('a call the PBX abandons while it rings reaches the client as CANCEL', async () => {
  const id = `edge_cancel_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  let ua: SipUa | undefined
  try {
    await provisionClient(id, secret)
    ua = await SipUa.connect({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username: id,
      password: secret,
      caPem: sipEdgeTrustAnchor(),
    })
    expect(await ua.register(), 'REGISTER through the edge').toBe(200)
    pbxCli(`channel originate PJSIP/${id} application Wait 60`)
    expect(await ua.waitForRequest('INVITE', 15_000), 'the INVITE never arrived').not.toBeNull()

    // The client is ringing and has not answered; the PBX drops the call. In a
    // parallel ring this is every leg but the one that was picked up. The edge
    // used to swallow the CANCEL, so the loser rang on.
    pbxCli('channel request hangup all')
    expect(await ua.waitForRequest('CANCEL', 15_000), 'the CANCEL never reached the ringing client').not.toBeNull()
  } finally {
    ua?.close()
    await deprovisionClient(id)
  }
})

test('a Path a client writes itself is stripped, so a call carries only the edge\'s own Route', async () => {
  const id = `edge_forged_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  const forgedHost = 'attacker.invalid'
  let ua: SipUa | undefined
  try {
    await provisionClient(id, secret)
    ua = await SipUa.connect({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username: id,
      password: secret,
      caPem: sipEdgeTrustAnchor(),
      registerHeaders: [`Path: <sip:${forgedHost};lr;received=sip:203.0.113.9:5060>`],
    })
    expect(await ua.register(), 'REGISTER through the edge').toBe(200)
    pbxCli(`channel originate PJSIP/${id} application Wait 60`)
    const invite = await ua.waitForRequest('INVITE', 15_000)
    expect(invite, 'the INVITE never arrived').not.toBeNull()
    // The registrar stores whatever Path it is handed and replays it as Routes.
    // Had the forged one got through, it would be on this INVITE.
    expect(invite?.raw ?? '').not.toContain(forgedHost)
    expect(invite?.raw ?? '').not.toContain('203.0.113.9')
  } finally {
    ua?.close()
    await deprovisionClient(id)
  }
})


test('a REGISTER over plaintext UDP or TCP 5060 is refused 403, from a stranger and from the carrier\'s address', async () => {
  for (const transport of ['udp', 'tcp'] as const) {
    // A stranger: this host is neither the PBX nor a carrier.
    const stranger = await probePlainRegister({ host: SIP_EDGE_HOST, port: SIP_EDGE_PORT, transport, domain: REGISTRAR_DOMAIN })
    expect(stranger.status, `a stranger's REGISTER over ${transport} 5060: ${stranger.reason}`).toBe(403)

    // The carrier's address: the one source besides the PBX the edge believes.
    // Before V-A it stamped the carrier's REGISTER and relayed it to the
    // registrar, which challenged it (401): a client behind a carrier address
    // could register where it must not. (The PBX's own source, UDP/TCP 5060 from
    // its fixed port, cannot be impersonated from a second process; route
    // [PLAINREGISTER] runs before the source is judged at all, which
    // sip-carrier-auth.test.ts pins for both deployment shapes.)
    const result = await plainRegisterFromContainer({ container: CARRIER_CONTAINER, host: EDGE_ON_PBX_NETWORK, port: 5060, transport, domain: REGISTRAR_DOMAIN })
    expect(result.status, `a REGISTER over ${transport} 5060 from the carrier: ${result.reason}`).toBe(403)
  }
})

test('the plaintext listener still serves the carrier', async () => {
  // The control for the test above: refusing REGISTER is not refusing the
  // listener. A keep-alive from the carrier's address is answered by the edge
  // itself (route[REQINIT]); the carrier's and the PBX's calls are the subject
  // of asterisk-call.e2e.ts, which run-call-e2e.sh runs.
  for (const transport of ['udp', 'tcp'] as const) {
    const result = await plainRegisterFromContainer({
      method: 'OPTIONS',
      container: CARRIER_CONTAINER,
      host: EDGE_ON_PBX_NETWORK,
      port: 5060,
      transport,
      domain: REGISTRAR_DOMAIN,
    })
    expect(result.status, `OPTIONS over ${transport} 5060 from the carrier: ${result.reason}`).toBe(200)
  }
})

test('a registration with the right secret over plaintext TCP never reaches the registrar', async () => {
  const id = `edge_plain_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  try {
    await provisionClient(id, secret)
    // Over TLS this exact credential registers (the tests above). Over the
    // plaintext listener the edge answers 403 before the digest is ever asked
    // for — a 401 here would be the registrar challenging a client on a channel
    // that carries its source address and credential response in the clear.
    const refused = await registerOverTcp({ host: SIP_EDGE_HOST, port: SIP_EDGE_PORT, domain: REGISTRAR_DOMAIN, username: id, password: secret })
    expect(refused.status, `plaintext REGISTER with a valid credential: ${refused.reason}`).toBe(403)
    expect(pbxCli('pjsip list contacts')).not.toContain(id)
  } finally {
    await deprovisionClient(id)
  }
})

test('a registration is held in memory only: live at the PBX, in none of its persistent store, and not at the edge', async () => {
  const id = `edge_volatile_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  let ua: SipUa | undefined
  try {
    await provisionClient(id, secret)
    ua = await SipUa.connect({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username: id,
      password: secret,
      caPem: sipEdgeTrustAnchor(),
    })
    expect(await ua.register(), 'REGISTER through the edge').toBe(200)

    // The PBX is the registrar and holds the contact — live, and only there.
    expect(pbxCli('pjsip list contacts'), 'the PBX holds the registration').toContain(id)

    // astdb is the persistent store (sorcery.conf): the endpoint, aor and auth
    // objects are in it, the contact must not be. The Path the edge left on the
    // REGISTER (`received=` names the client's address) is the part of a
    // contact that would put a volunteer's address on disk, so it is what is
    // looked for — in the live database and in every file of the astdb volume.
    const persisted = execFileSync(
      'docker',
      ['exec', PBX_CONTAINER, 'sh', '-c', 'cat /var/lib/asterisk/astdb/* 2>/dev/null | grep -ac "received=" || true'],
      { encoding: 'utf8' },
    ).trim()
    expect(persisted, 'a contact (its Path/received) reached the PBX\'s persistent astdb files').toBe('0')
    expect(pbxCli('database show'), 'a contact is in the live astdb').not.toContain('received=')
    // …and the object the registration is attached to IS persisted: that is
    // what lets a client re-register after a restart with no re-provisioning.
    expect((await ariConfigObject('GET', 'endpoint', id)).status, 'the endpoint is persisted').toBe(200)

    // The edge has no location table to leak: it relays and keeps nothing. Its
    // management socket knows no usrloc commands because the module is not loaded.
    let ulDump = ''
    try {
      ulDump = execFileSync('docker', ['exec', KAMAILIO_CONTAINER, 'kamcmd', 'ul.dump'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      ulDump = String((error as { stderr?: unknown }).stderr ?? error)
    }
    expect(ulDump, 'the edge must not have a location table').toMatch(/not found|unknown|error/i)
  } finally {
    ua?.close()
    await deprovisionClient(id)
  }
})

/**
 * The media policy of the endpoint the registrar provisions a volunteer
 * (`VOLUNTEER_MEDIA_POLICY` in apps/worker/telephony/registrar.ts, imported — not
 * copied, so it cannot drift): DTLS-SRTP over `UDP/TLS/RTP/SAVP`, no other media
 * protection. The few fields the test endpoint adds are the ones the registrar
 * also sets on the endpoint that answers a client.
 */
const VOLUNTEER_ENDPOINT_MEDIA: Record<string, string> = {
  ...VOLUNTEER_MEDIA_POLICY,
  dtls_setup: 'passive',
  ice_support: 'yes',
  // E2E_MUTATE_MEDIA_ENCRYPTION=no (or sdes) provisions the endpoint WITHOUT the policy, to
  // show the refusal tests below can fail: `no` makes the PBX answer the plain RTP/AVP
  // offer, `sdes` the SDES RTP/SAVP one. E2E_MUTATE_AVPF=yes adds `use_avpf`, the
  // defect the DTLS-SRTP/SAVP test exists for: the PBX then refuses the SAVP offer every
  // shipped client makes (and answers SAVPF).
  ...(process.env.E2E_MUTATE_MEDIA_ENCRYPTION ? { media_encryption: process.env.E2E_MUTATE_MEDIA_ENCRYPTION } : {}),
}
if (process.env.E2E_MUTATE_AVPF === 'yes') VOLUNTEER_ENDPOINT_MEDIA.use_avpf = 'yes'

const OFFER_FINGERPRINT = 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89'

function offer(media: string[]): string {
  return ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 'c=IN IP4 127.0.0.1', 't=0 0', ...media, ''].join('\r\n')
}

const placeCall = async (sdp: string) => {
  const id = `edge_media_${randomBytes(6).toString('hex')}`
  const secret = randomBytes(24).toString('hex')
  await provisionClient(id, secret, VOLUNTEER_ENDPOINT_MEDIA)
  const ua = await SipUa.connect({
    host: SIP_EDGE_HOST,
    port: SIP_EDGE_TLS_PORT,
    domain: REGISTRAR_DOMAIN,
    username: id,
    password: secret,
    caPem: sipEdgeTrustAnchor(),
  })
  return { id, ua, outcome: await ua.invite('e2eecho', sdp) }
}

test('a plain RTP/AVP offer is refused 488 and no media flows', async () => {
  const { id, ua, outcome } = await placeCall(offer(['m=audio 40000 RTP/AVP 0', 'a=rtpmap:0 PCMU/8000', 'a=sendrecv']))
  try {
    expect(outcome.status, 'plain RTP is not acceptable media for a volunteer').toBe(488)
    expect(outcome.answerSdp, 'a refusal carries no media description').toBe('')
    expect(pbxCli('core show channels concise'), 'no channel was created').not.toContain(`PJSIP/${id}`)
  } finally {
    ua.close()
    await deprovisionClient(id)
  }
})

test('an SDES RTP/SAVP offer is refused 488 and no media flows', async () => {
  const key = `inline:${randomBytes(30).toString('base64')}`
  const { id, ua, outcome } = await placeCall(
    offer(['m=audio 40000 RTP/SAVP 0', 'a=rtpmap:0 PCMU/8000', `a=crypto:1 AES_CM_128_HMAC_SHA1_80 ${key}`, 'a=sendrecv']),
  )
  try {
    expect(outcome.status, 'SDES-SRTP puts the media key in the signalling, so it is not acceptable').toBe(488)
    expect(outcome.answerSdp).toBe('')
    expect(pbxCli('core show channels concise')).not.toContain(`PJSIP/${id}`)
  } finally {
    ua.close()
    await deprovisionClient(id)
  }
})

const dtlsOffer = (profile: string) =>
  offer([
    `m=audio 40000 ${profile} 0`,
    'a=rtpmap:0 PCMU/8000',
    `a=fingerprint:sha-256 ${OFFER_FINGERPRINT}`,
    'a=setup:active',
    'a=mid:0',
    'a=rtcp-mux',
    'a=sendrecv',
  ])

test('the provisioned media policy keeps DTLS-SRTP mandatory and sets no use_avpf', () => {
  // The same object the registrar provisions both endpoints from: a SAVPF-only
  // endpoint (use_avpf) refuses the SAVP offer every shipped client makes (#3147).
  expect(VOLUNTEER_MEDIA_POLICY.media_encryption).toBe('dtls')
  expect(VOLUNTEER_MEDIA_POLICY.dtls_verify).toBe('fingerprint')
  expect(VOLUNTEER_MEDIA_POLICY).not.toHaveProperty('use_avpf')
})

test('a DTLS-SRTP offer in the AVPF profile (UDP/TLS/RTP/SAVPF) is not accepted until every client offers it', async () => {
  const { id, ua, outcome } = await placeCall(dtlsOffer('UDP/TLS/RTP/SAVPF'))
  try {
    expect(outcome.status, 'the endpoint accepts UDP/TLS/RTP/SAVP only, with use_avpf unset').toBe(488)
    expect(outcome.answerSdp).toBe('')
    expect(pbxCli('core show channels concise')).not.toContain(`PJSIP/${id}`)
  } finally {
    ua.close()
    await deprovisionClient(id)
  }
})

test('only DTLS-SRTP (UDP/TLS/RTP/SAVP with a fingerprint) is answered, and the answer carries no SDES key', async () => {
  // RFC 5764 §4.1.2: the profile liblinphone offers on Android and desktop when
  // DTLS is mandatory and no AVPF mode is set, i.e. what is shipped today.
  const { id, ua, outcome } = await placeCall(dtlsOffer('UDP/TLS/RTP/SAVP'))
  try {
    expect(outcome.status, 'the DTLS-SRTP/SAVP offer current clients make is the one the PBX takes').toBe(200)
    expect(outcome.answerSdp).toMatch(/^m=audio \d+ UDP\/TLS\/RTP\/SAVP /m)
    expect(outcome.answerSdp, 'the answer names the PBX\'s DTLS certificate').toMatch(/a=fingerprint:sha-256 [0-9A-F:]{95}/i)
    expect(outcome.answerSdp, 'no media key travels in the signalling').not.toContain('a=crypto')
    expect(pbxCli('core show channels concise')).toContain(`PJSIP/${id}`)
    expect(await outcome.hangUp?.(), 'the BYE through the edge').toBe(200)
  } finally {
    ua.close()
    await deprovisionClient(id)
  }
})
