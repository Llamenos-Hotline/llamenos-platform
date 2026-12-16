/**
 * Wire check for #3694, the Asterisk half: nothing the bridge's Asterisk volunteer leg
 * receives after it answers carries the caller's number.
 *
 * #3694 was filed against FreeSWITCH, whose SIP profile sends the far end a display update
 * when two legs are joined. Reading the code said Asterisk was not affected; this is the
 * measurement. It runs the real bridge code — CommandHandler over a real AriClient — against
 * a real Asterisk whose trunk endpoint carries the options the app writes, with every
 * identity option (send_pai, send_rpid, trust_id_outbound, send_connected_line) at its
 * default, and a phone that records every datagram it is sent.
 *
 *  1. THE BRIDGE'S LEG. A caller dials in, the handler answers and queues them, rings the
 *     volunteer over `PJSIP/<number>@trunk`, and the volunteer's answer bridges the legs
 *     exactly as it does in production (the worker's answers are the only stub). Asserted:
 *     the INVITE presents the hotline number, nothing the phone received contains the
 *     caller's number or name, and after the ACK the only request the phone gets is the
 *     BYE with which the harness ends the leg.
 *  2. CONTROL. The same, over an endpoint that DOES assert identity (`send_pai`), after the
 *     caller's number is set as the leg's connected line. Asserted: the phone then receives
 *     a request whose P-Asserted-Identity carries the caller's number. If it does not, this
 *     harness cannot see the defect class it exists to rule out, and it fails rather than
 *     pass.
 *
 * Only 555-01xx numbers appear anywhere here.
 */
import { networkInterfaces } from 'node:os'
import { AriClient } from '../../../../../sip-bridge/src/clients/ari-client'
import { CommandHandler } from '../../../../../sip-bridge/src/command-handler'
import type { BridgeCommand, BridgeConfig, WebhookPayload } from '../../../../../sip-bridge/src/types'
import { WORKER_PATHS } from '../../../../../sip-bridge/src/types'
import type { WebhookSender } from '../../../../../sip-bridge/src/webhook-sender'
import { Caller, Phone, type SipMessage } from '../freeswitch-wire/sip-peers'

const AST_HOST = process.env.AST_HOST ?? 'asterisk'
const AST_SIP_PORT = 5060
const WIRE_PBX_PASSWORD = process.env.WIRE_PBX_PASSWORD
if (!WIRE_PBX_PASSWORD) throw new Error('WIRE_PBX_PASSWORD is not set: run this through run-asterisk-wire.sh, which generates the credential for the run')
const ARI_PASSWORD = WIRE_PBX_PASSWORD

const HOTLINE = '15550100'
const VOLUNTEER = '15550101'
const CALLER = '15550142'
const CALLER_NAME = 'Test Caller'

const self = Object.values(networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address
if (!self) throw new Error('the harness container has no network address')

const config: BridgeConfig = {
  pbxType: 'asterisk', ariUrl: `ws://${AST_HOST}:8088/ari/events`, ariRestUrl: `http://${AST_HOST}:8088/ari`,
  ariUsername: 'llamenos', ariPassword: ARI_PASSWORD, eslHost: '', eslPort: 0, eslPassword: '', kamailioJsonrpcUrl: '',
  workerWebhookUrl: 'http://worker.invalid', bridgeSecret: 'wire-harness', bridgePort: 3000, bridgeHost: '0.0.0.0',
  stasisApp: 'llamenos', connectionTimeoutMs: 60_000,
}

const ari = async <T>(method: string, path: string): Promise<T> => {
  const res = await fetch(`${config.ariRestUrl}${path}`, { method, headers: { Authorization: `Basic ${btoa(`llamenos:${ARI_PASSWORD}`)}` } })
  if (!res.ok) throw new Error(`ARI ${method} ${path} -> ${res.status} ${await res.text()}`)
  const text = await res.text()
  return (text ? JSON.parse(text) : undefined) as T
}

/** Poll a condition with a deadline: a bridge is built a moment after the answer, with no event to wait on from here */
async function until<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await probe()
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

interface Evidence {
  phone: SipMessage[]
  inDialog: SipMessage[]
}

async function scenario(kind: 'bridge-code' | 'control'): Promise<Evidence> {
  const phone = new Phone(5080, 'Yealink SIP-T54W 96.86.0.5', self!)
  const caller = new Caller(5070, 'caller-ua/1.0', self!)
  await Promise.all([phone.listen(), caller.listen()])
  // The only stub: what the worker says. It queues the caller, and bridges whoever answers.
  let callSid = ''
  const worker = {
    sendWebhookForCommands: async (path: string, payload: WebhookPayload): Promise<BridgeCommand[]> => {
      if (path === WORKER_PATHS.incoming) {
        callSid = payload.channelId
        return [{ action: 'queue', queueName: payload.channelId, waitMusicEvent: 'wait_music', exitEvent: 'queue_exit' }]
      }
      if (path === WORKER_PATHS.userAnswer) return [{ action: 'bridge', queueName: callSid, record: false }]
      return []
    },
  } as unknown as WebhookSender
  const client = new AriClient(config)
  const handler = new CommandHandler(client, worker, config)
  client.onEvent((e) => { handler.handleEvent(e).catch((err) => console.error('handler error', err)) })
  try {
    await client.connect()
    await caller.dial({ pbxHost: AST_HOST, pbxPort: AST_SIP_PORT, number: HOTLINE, callerNumber: CALLER, callerName: CALLER_NAME })
    await until('the caller to be queued', async () => (callSid ? true : undefined))

    let legId: string
    if (kind === 'bridge-code') {
      const ids = await handler.ringVolunteers({ parentCallSid: callSid, volunteers: [{ pubkey: 'volunteer-1', phone: VOLUNTEER }] })
      if (ids.length !== 1) throw new Error('the bridge did not place the volunteer leg')
      legId = ids[0]!
    } else {
      // The same dial, over an endpoint that asserts identity.
      legId = (await client.originateChannel({ endpoint: `PJSIP/${VOLUNTEER}@trunk-control`, callerId: HOTLINE, app: config.stasisApp, appArgs: `dialed,${callSid},control-token` })).id
    }
    // The volunteer answered and the worker said bridge: wait until the PBX has both legs in one bridge.
    await until('the caller and the volunteer to share a bridge', async () => {
      const bridges = await ari<Array<{ channels: string[] }>>('GET', '/bridges')
      return bridges.some((b) => b.channels.includes(callSid) && b.channels.includes(legId)) ? true : undefined
    })

    if (kind === 'control') {
      // Tell the volunteer's leg who it is connected to: the caller.
      await ari('POST', `/channels/${legId}/variable?variable=${encodeURIComponent('CONNECTEDLINE(num)')}&value=${CALLER}`)
      await ari('POST', `/channels/${legId}/variable?variable=${encodeURIComponent('CONNECTEDLINE(name)')}&value=${encodeURIComponent(CALLER_NAME)}`)
    }
    // The leg is hung up: its BYE is the marker, and goes down the dialog after anything the
    // bridge or the PBX had to say to it while it was bridged.
    await ari('DELETE', `/channels/${legId}`)
    await phone.waitFor((m) => m.method === 'BYE', 'the volunteer leg to be hung up')
    const requests = phone.requests()
    const afterAck = requests.slice(requests.findIndex((m) => m.method === 'ACK') + 1)
    return { phone: requests, inDialog: afterAck }
  } finally {
    caller.bye(CALLER_NAME, CALLER)
    handler.dispose()
    client.disconnect()
    phone.close()
    caller.close()
  }
}

const failures: string[] = []
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures.push(what) }
const mentionsCaller = (m: SipMessage) => m.raw.includes(CALLER) || m.raw.includes(CALLER_NAME)
const summary = (ms: SipMessage[]) => ms.map((m) => `    ${m.start}${m.headers['p-asserted-identity'] ? `  P-Asserted-Identity: ${m.headers['p-asserted-identity']}` : ''}`).join('\n')

console.log(`Asterisk ${AST_HOST}, phone ${self}:5080 (Yealink UA, UPDATE allowed), caller ${CALLER} "${CALLER_NAME}" -> hotline ${HOTLINE}\n`)
console.log('1. the leg the bridge originates (real AriClient + CommandHandler):')
const fixed = await scenario('bridge-code')
console.log(`  requests the phone received:\n${summary(fixed.phone)}`)
const invite = fixed.phone.find((m) => m.method === 'INVITE')
const presented = `${invite?.headers.from ?? ''} ${invite?.headers['p-asserted-identity'] ?? ''} ${invite?.headers['remote-party-id'] ?? ''}`
check(presented.includes(HOTLINE), `the phone leg's INVITE presents the hotline number (${presented.trim()})`)
check(!fixed.phone.some(mentionsCaller), "no message the phone received contains the caller's number or name")
check(fixed.inDialog.length === 1 && fixed.inDialog[0]!.method === 'BYE', 'after answer the phone received nothing but the BYE that ended the leg (no UPDATE, no re-INVITE)')

console.log('\n2. control, over an endpoint that asserts identity, told the caller is its connected line:')
const control = await scenario('control')
console.log(`  requests the phone received:\n${summary(control.phone)}`)
check(control.phone.some((m) => (m.headers['p-asserted-identity'] ?? '').includes(CALLER) && m.raw.includes(CALLER)),
  "control: the phone is sent a request whose P-Asserted-Identity carries the caller's number")

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nOK')
process.exit(0)
