/**
 * End-to-end: what a PBX restart does to registrations, and how the fleet comes
 * back (#3147 V-A; the spec 2026-10-10 §9 open item 5).
 *
 * Registration state is deliberately volatile: the PBX holds contacts in memory
 * (sorcery.conf `contact = memory`) so which volunteer registered from where never
 * reaches a disk, while the endpoint, aor and auth objects persist in astdb. The
 * price is that a PBX restart blanks every contact at once. This spec measures
 * that price instead of guessing it:
 *
 *   1. N clients register through the verified-TLS edge (the registration window
 *      the registrar grants is capped at REGISTRATION_MAX_EXPIRY_SECONDS = 600 s);
 *   2. the PBX container is restarted;
 *   3. every contact is gone, and every endpoint is still there — the property the
 *      volatile design promises;
 *   4. WORST CASE: every client re-registers at once, from the moment the restart
 *      is issued (zero jitter — in production a client's refresh lands at a random
 *      point of its own window, so this is an upper bound on the burst, N requests
 *      in one instant, not N spread over 600 s), retrying every 2–3 s while the PBX
 *      is down. Time to the first and last 200, the spread between, and every
 *      non-200 status seen are recorded.
 *
 * The result is printed as one JSON line prefixed `RESTART-BURST` and, when
 * E2E_MEASUREMENTS_FILE is set, written there — the spec records the numbers.
 *
 * Run with run-register-e2e.sh. It restarts the PBX, so it runs last.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { SipUa } from './sip-ua'
import { REGISTRATION_MAX_EXPIRY_SECONDS } from '../../../../apps/worker/telephony/registrar'

const SIP_EDGE_HOST = process.env.E2E_SIP_EDGE_HOST ?? '127.0.0.1'
const SIP_EDGE_TLS_PORT = Number(process.env.E2E_SIP_EDGE_TLS_PORT ?? 5061)
const KAMAILIO_CONTAINER = process.env.E2E_KAMAILIO_CONTAINER ?? 'll-telephony-register-e2e-kamailio-1'
const PBX_CONTAINER = process.env.E2E_ASTERISK_CONTAINER ?? 'll-telephony-register-e2e-asterisk-1'
const ARI_REST_URL = process.env.E2E_ARI_REST_URL ?? 'http://127.0.0.1:8088/ari'
const ARI_USERNAME = process.env.ARI_USERNAME ?? 'llamenos'
const ARI_PASSWORD = process.env.ARI_PASSWORD ?? ''
const REGISTRAR_DOMAIN = process.env.E2E_REGISTRAR_DOMAIN ?? '127.0.0.1'
const CLIENTS = Number(process.env.E2E_RESTART_CLIENTS ?? 100)
const GIVE_UP_MS = 180_000

const auth = () => ({ Authorization: `Basic ${btoa(`${ARI_USERNAME}:${ARI_PASSWORD}`)}` })

async function ari(method: 'GET' | 'PUT' | 'DELETE', type: string, id: string, fields?: Record<string, string>): Promise<Response> {
  return fetch(`${ARI_REST_URL}/asterisk/config/dynamic/res_pjsip/${type}/${encodeURIComponent(id)}`, {
    method,
    headers: { ...auth(), ...(fields ? { 'Content-Type': 'application/json' } : {}) },
    ...(fields ? { body: JSON.stringify({ fields: Object.entries(fields).map(([attribute, value]) => ({ attribute, value })) }) } : {}),
  })
}

const pbxCli = (command: string) => execFileSync('docker', ['exec', PBX_CONTAINER, 'asterisk', '-rx', command], { encoding: 'utf8' })

function sipEdgeTrustAnchor(): string {
  return execFileSync('docker', ['exec', KAMAILIO_CONTAINER, 'cat', '/var/lib/llamenos/sip-tls/kamailio.pem'], { encoding: 'utf8' })
}

async function provision(id: string, secret: string): Promise<void> {
  for (const [type, fields] of [
    ['auth', { auth_type: 'userpass', username: id, password: secret }],
    ['aor', { max_contacts: '1', remove_existing: 'yes', support_path: 'yes', maximum_expiration: String(REGISTRATION_MAX_EXPIRY_SECONDS) }],
    ['endpoint', { context: 'volunteers-sframe', aors: id, auth: id, disallow: 'all', allow: 'ulaw', direct_media: 'no', rtp_symmetric: 'yes', force_rport: 'yes', rewrite_contact: 'no' }],
  ] as const) {
    const res = await ari('PUT', type, id, fields)
    expect(res.status, `ARI PUT ${type}/${id}`).toBe(200)
  }
}

/** Run `task` over `items`, `width` at a time */
async function pool<T>(items: T[], width: number, task: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await task(item)
    }),
  )
}

/** Distinct ids of this run's clients in a `pjsip list contacts` listing (each contact line names its id twice) */
const registeredIn = (listing: string, prefix: string) => new Set(listing.match(new RegExp(`${prefix}\\d+`, 'g')) ?? []).size

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test(`a PBX restart blanks every contact, keeps every endpoint, and ${CLIENTS} clients are back without re-provisioning`, async () => {
  test.setTimeout(GIVE_UP_MS + 120_000)
  const prefix = `edge_burst_${randomBytes(3).toString('hex')}_`
  const ids = Array.from({ length: CLIENTS }, (_, i) => `${prefix}${i}`)
  const secrets = new Map(ids.map((id) => [id, randomBytes(16).toString('hex')]))
  const uas = new Map<string, SipUa>()
  try {
    await pool(ids, 10, (id) => provision(id, secrets.get(id) as string))
    const caPem = sipEdgeTrustAnchor()
    await pool(ids, 20, async (id) => {
      const ua = await SipUa.connect({
        host: SIP_EDGE_HOST,
        port: SIP_EDGE_TLS_PORT,
        domain: REGISTRAR_DOMAIN,
        username: id,
        password: secrets.get(id) as string,
        caPem,
        expires: REGISTRATION_MAX_EXPIRY_SECONDS,
      })
      uas.set(id, ua)
      expect(await ua.register(), `initial REGISTER of ${id}`).toBe(200)
    })
    const contactsBefore = registeredIn(pbxCli('pjsip list contacts'), prefix)
    expect(contactsBefore, 'every client is registered at the PBX before the restart').toBe(CLIENTS)

    // --- the restart, and the worst-case burst back --------------------------
    const t0 = Date.now()
    execFileSync('docker', ['restart', '-t', '5', PBX_CONTAINER], { encoding: 'utf8', stdio: 'ignore' })
    const restartReturnedMs = Date.now() - t0

    const statuses = new Map<string, number>()
    const reregisteredAt: number[] = []
    let attempts = 0
    const clients = [...uas.entries()]
    await Promise.all(
      clients.map(async ([id, ua]) => {
        while (Date.now() - t0 < GIVE_UP_MS) {
          attempts += 1
          let status: number
          try {
            status = await ua.register()
          } catch {
            status = 0 // no answer: the edge or the PBX said nothing
          }
          if (status === 200) {
            reregisteredAt.push(Date.now() - t0)
            return
          }
          statuses.set(String(status), (statuses.get(String(status)) ?? 0) + 1)
          await sleep(2000 + Math.random() * 1000)
        }
      }),
    )

    // --- what the PBX says now -----------------------------------------------
    const contactsAfter = registeredIn(pbxCli('pjsip list contacts'), prefix)
    const endpointsKept = (await ari('GET', 'endpoint', ids[0])).status
    const sorted = reregisteredAt.sort((a, b) => a - b)
    const result = {
      clients: CLIENTS,
      registrationWindowSeconds: REGISTRATION_MAX_EXPIRY_SECONDS,
      restartCommandReturnedMs: restartReturnedMs,
      reRegistered: sorted.length,
      firstReRegistrationMs: sorted[0] ?? null,
      p50Ms: sorted.length ? percentile(sorted, 50) : null,
      p95Ms: sorted.length ? percentile(sorted, 95) : null,
      lastReRegistrationMs: sorted.at(-1) ?? null,
      registerAttempts: attempts,
      nonOkStatuses: Object.fromEntries(statuses),
      contactsAfterReRegistration: contactsAfter,
    }
    console.log(`RESTART-BURST ${JSON.stringify(result)}`)
    if (process.env.E2E_MEASUREMENTS_FILE) writeFileSync(process.env.E2E_MEASUREMENTS_FILE, `${JSON.stringify(result, null, 2)}\n`)

    expect(endpointsKept, 'the endpoint survived the restart, so no re-provisioning was needed').toBe(200)
    expect(sorted.length, `every client must be back within ${GIVE_UP_MS / 1000}s of the restart`).toBe(CLIENTS)
    expect(contactsAfter, 'every contact is held again by the restarted PBX').toBe(CLIENTS)
  } finally {
    for (const ua of uas.values()) ua.close()
    await pool(ids, 10, async (id) => {
      for (const type of ['endpoint', 'aor', 'auth']) await ari('DELETE', type, id).catch(() => {})
    })
  }
})

test('after a restart the PBX holds no contact: registration state did not survive on disk', async () => {
  // Own client, own restart: the burst test above re-registers everything, so the
  // state right after a restart has to be observed before anyone re-registers.
  const id = `edge_blank_${randomBytes(4).toString('hex')}`
  const secret = randomBytes(16).toString('hex')
  let ua: SipUa | undefined
  try {
    await provision(id, secret)
    ua = await SipUa.connect({
      host: SIP_EDGE_HOST,
      port: SIP_EDGE_TLS_PORT,
      domain: REGISTRAR_DOMAIN,
      username: id,
      password: secret,
      caPem: sipEdgeTrustAnchor(),
      expires: REGISTRATION_MAX_EXPIRY_SECONDS,
    })
    expect(await ua.register()).toBe(200)
    expect(pbxCli('pjsip list contacts')).toContain(id)
    execFileSync('docker', ['restart', '-t', '5', PBX_CONTAINER], { encoding: 'utf8', stdio: 'ignore' })
    await expect
      .poll(async () => (await fetch(`${ARI_REST_URL}/asterisk/info`, { headers: auth() }).catch(() => ({ status: 0 }))).status, { timeout: 90_000 })
      .toBe(200)
    await expect.poll(() => pbxCli('pjsip list endpoints').includes(id), { timeout: 60_000, message: 'the persisted endpoint is loaded after the restart' }).toBe(true)
    expect(pbxCli('pjsip list contacts'), 'the contact did not survive the restart: it was never on disk').not.toContain(id)
  } finally {
    ua?.close()
    for (const type of ['endpoint', 'aor', 'auth']) await ari('DELETE', type, id).catch(() => {})
  }
})
