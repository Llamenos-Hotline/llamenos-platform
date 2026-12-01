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
 *      only Route a call to that client carries is the edge's own.
 *
 * Run with run-register-e2e.sh, which boots the stack and exports the
 * E2E_SIP_EDGE_* / E2E_ARI_REST_URL environment below.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { probeOptions, registerOverTls } from './sip-register'
import { SipUa } from './sip-ua'

const SIP_EDGE_HOST = process.env.E2E_SIP_EDGE_HOST ?? '127.0.0.1'
const SIP_EDGE_PORT = Number(process.env.E2E_SIP_EDGE_PORT ?? 5060)
const SIP_EDGE_TLS_PORT = Number(process.env.E2E_SIP_EDGE_TLS_PORT ?? 5061)
const KAMAILIO_CONTAINER = process.env.E2E_KAMAILIO_CONTAINER ?? 'll-telephony-register-e2e-kamailio-1'
const ARI_REST_URL = process.env.E2E_ARI_REST_URL ?? 'http://127.0.0.1:8088/ari'
const ARI_USERNAME = process.env.ARI_USERNAME ?? 'llamenos'
const ARI_PASSWORD = process.env.ARI_PASSWORD ?? ''
const REGISTRAR_DOMAIN = process.env.E2E_REGISTRAR_DOMAIN ?? '127.0.0.1'
const PBX_CONTAINER = process.env.E2E_ASTERISK_CONTAINER ?? 'll-telephony-register-e2e-asterisk-1'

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
async function provisionClient(id: string, secret: string): Promise<void> {
  for (const [type, fields] of [
    ['auth', { auth_type: 'userpass', username: id, password: secret }],
    // support_path + rewrite_contact=no: the contact stays the client's own and
    // the Path the edge left on the REGISTER is how the PBX reaches it (#3013).
    ['aor', { max_contacts: '1', remove_existing: 'yes', support_path: 'yes' }],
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
