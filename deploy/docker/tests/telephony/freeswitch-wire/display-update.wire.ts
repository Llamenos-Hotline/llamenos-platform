/**
 * Wire proof for #3694: nothing the bridge's FreeSWITCH volunteer leg receives AFTER it
 * answers carries the caller's number.
 *
 * FreeSWITCH can tell the far end of a bridged leg who the other leg is — a display
 * update, sent after answer as an UPDATE carrying P-Asserted-Identity (to a handset such as
 * a Yealink) or as an INFO (to another FreeSWITCH). `send-display-update` is on by default
 * and the bridge ships no profile, so whether it happens is the operator's setting. The
 * bridge now sets `ignore_display_updates=true` on every leg it originates.
 *
 * This runs the real bridge code — CommandHandler.ringVolunteers over a real EslClient —
 * against a real FreeSWITCH left at its defaults, with a phone that records every datagram
 * it is sent. Three asserted scenarios:
 *
 *  1. THE BRIDGE'S LEG. A caller dials the hotline, the handler answers and rings the
 *     volunteer, the legs are bridged. Asserted: no message the phone received — the INVITE
 *     and every request after the ACK — contains the caller's number or name, and the only
 *     request between the ACK and the hang-up is our own sentinel INFO.
 *  2. THE SAME LEG ASKED TO DISPLAY THE CALLER. A display update naming the caller is
 *     requested for that leg (`uuid_display`, the very message FreeSWITCH sends itself when
 *     it joins two legs). Asserted: it never reaches the phone. This is the variable working
 *     on the wire, not the PBX happening to stay quiet.
 *  3. CONTROL: a leg originated WITHOUT the variable, asked the same. Asserted: the phone
 *     DOES receive an UPDATE whose P-Asserted-Identity carries the caller's number. If it
 *     does not, this harness cannot see the defect it exists to catch, and it fails rather
 *     than pass.
 *
 * Order is what makes an absence provable: after the display request each scenario asks the
 * leg for an INFO (a DTMF digit, `uuid_send_dtmf`) and waits for it. A display update, sent first, would
 * have arrived before it.
 *
 * A fourth, unasserted, run records what this FreeSWITCH does when a leg without the variable
 * is merely bridged.
 *
 * Only 555-01xx numbers appear anywhere here.
 */
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { EslClient } from '../../../../../sip-bridge/src/clients/esl-client'
import { CommandHandler } from '../../../../../sip-bridge/src/command-handler'
import type { BridgeEvent } from '../../../../../sip-bridge/src/bridge-client'
import type { BridgeConfig } from '../../../../../sip-bridge/src/types'
import type { WebhookSender } from '../../../../../sip-bridge/src/webhook-sender'
import { Caller, Phone, type SipMessage } from './sip-peers'

const FS_HOST = process.env.FS_HOST ?? 'freeswitch'
const FS_SIP_PORT = 5080
const ESL_PORT = 8021
const WIRE_PBX_PASSWORD = process.env.WIRE_PBX_PASSWORD
if (!WIRE_PBX_PASSWORD) throw new Error('WIRE_PBX_PASSWORD is not set: run this through run-freeswitch-wire.sh, which generates the credential for the run')
const ESL_PASSWORD = WIRE_PBX_PASSWORD

const HOTLINE = '15550100'
const VOLUNTEER = '15550101'
const CALLER = '15550142'
const CALLER_NAME = 'Test Caller'
/** The marker the harness sends a leg after the display request; it must be the only thing that follows the ACK */
const SENTINEL_DIGIT = '5'

const self = Object.values(networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address
if (!self) throw new Error('the harness container has no network address')

// ---- a bare ESL connection, for the commands the bridge never sends ---------------------
function eslApi(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(ESL_PORT, FS_HOST)
    let buf = ''
    let stage: 'auth' | 'cmd' | 'reply' = 'auth'
    const fail = (e: Error) => { sock.destroy(); reject(e) }
    sock.setTimeout(20_000, () => fail(new Error(`ESL timed out on: ${command}`)))
    sock.on('error', fail)
    sock.on('data', (d) => {
      buf += d.toString('utf8')
      if (stage === 'auth' && buf.includes('auth/request')) {
        sock.write(`auth ${ESL_PASSWORD}\n\n`); buf = ''; stage = 'cmd'
      } else if (stage === 'cmd' && buf.includes('+OK accepted')) {
        sock.write(`api ${command}\n\n`); buf = ''; stage = 'reply'
      } else if (stage === 'reply') {
        const m = /Content-Length: (\d+)\n\n/.exec(buf)
        if (m && buf.length >= m.index + m[0].length + Number(m[1])) {
          const body = buf.slice(m.index + m[0].length, m.index + m[0].length + Number(m[1]))
          sock.end()
          resolve(body.trim())
        }
      }
    })
  })
}
async function eslOk(command: string): Promise<string> {
  const reply = await eslApi(command)
  if (reply.startsWith('-ERR')) throw new Error(`${command} -> ${reply}`)
  return reply.replace(/^\+OK\s*/, '')
}

const config: BridgeConfig = {
  pbxType: 'freeswitch', ariUrl: '', ariRestUrl: '', ariUsername: '', ariPassword: '',
  eslHost: FS_HOST, eslPort: ESL_PORT, eslPassword: ESL_PASSWORD, kamailioJsonrpcUrl: '',
  workerWebhookUrl: 'http://worker.invalid', bridgeSecret: 'wire-harness', bridgePort: 3000, bridgeHost: '0.0.0.0',
  stasisApp: 'llamenos', connectionTimeoutMs: 60_000,
}

interface Evidence {
  phone: SipMessage[]
  /** requests the phone got between the INVITE's ACK and the end, minus the hang-up */
  inDialog: SipMessage[]
}

/** Place one call, ring the volunteer, bridge, ask for a display update naming the caller, then probe. */
async function scenario(volunteerLeg: 'bridge-code' | 'no-variable', askForDisplay = true): Promise<Evidence> {
  const phone = new Phone(5080, 'Yealink SIP-T54W 96.86.0.5', self!)
  const caller = new Caller(5070, 'caller-ua/1.0', self!)
  await Promise.all([phone.listen(), caller.listen()])
  const client = new EslClient({ host: FS_HOST, port: ESL_PORT, password: ESL_PASSWORD })
  const handler = new CommandHandler(client, { sendWebhookForCommands: async () => [] } as unknown as WebhookSender, config)
  let callerChannel = ''
  let legId = ''
  try {
    await client.connect()
    // Only the inbound call is the handler's to answer; the volunteer's leg is ours to bridge.
    const inbound = new Promise<BridgeEvent & { type: 'channel_create' }>((resolve) =>
      client.onEvent((e) => { if (e.type === 'channel_create' && e.calledNumber === HOTLINE) resolve(e) }),
    )
    const dialled = caller.dial({ pbxHost: FS_HOST, pbxPort: FS_SIP_PORT, number: HOTLINE, callerNumber: CALLER, callerName: CALLER_NAME })
    const create = await inbound
    callerChannel = create.channelId
    await handler.handleEvent(create) // answers the caller
    await dialled

    if (volunteerLeg === 'bridge-code') {
      // The bridge's originate returns while the phone is ringing; the leg's own
      // channel_create is its answer. Listen before ringing, so it cannot be missed.
      const answers = new Set<string>()
      let onAnswer = () => {}
      client.onEvent((e) => { if (e.type === 'channel_create') { answers.add(e.channelId); onAnswer() } })
      const ids = await handler.ringVolunteers({ parentCallSid: callerChannel, volunteers: [{ pubkey: 'volunteer-1', phone: VOLUNTEER }] })
      if (ids.length !== 1) throw new Error('the bridge did not place the volunteer leg')
      legId = ids[0]!
      await new Promise<void>((resolve) => { onAnswer = () => { if (answers.has(legId)) resolve() }; onAnswer() })
    } else {
      // The same leg, minus the one variable under test.
      legId = await eslOk(`originate {origination_caller_id_number=${HOTLINE},originate_timeout=30}sofia/gateway/trunk/${VOLUNTEER} &park()`)
    }
    // The phone has answered. Join the legs exactly as the handler's execBridge does.
    await client.bridge(callerChannel, legId, { type: 'mixing', record: false })
    await phone.waitFor((m) => m.method === 'ACK', 'the phone leg to be acknowledged')

    // What FreeSWITCH itself sends a leg when it joins two: the other leg's identity.
    if (askForDisplay) await eslOk(`uuid_display ${legId} ${CALLER_NAME}|${CALLER}`)
    // ...and a marker that must arrive AFTER it, if it arrives at all: a DTMF digit, which
    // FreeSWITCH sends this phone as an INFO (`Signal=5`) down the same dialog.
    await eslOk(`uuid_send_dtmf ${legId} ${SENTINEL_DIGIT}`)
    await phone.waitFor((m) => m.method === 'INFO' && m.body.includes(`Signal=${SENTINEL_DIGIT}`), 'the sentinel INFO').catch((e: unknown) => {
      throw new Error(`${String(e)}\nthe phone received:\n${phone.received.map((m) => m.raw).join('\n-----\n')}`)
    })
    const afterAck = phone.requests().slice(phone.requests().findIndex((m) => m.method === 'ACK') + 1)
    return { phone: phone.requests(), inDialog: afterAck }
  } finally {
    caller.bye(CALLER_NAME, CALLER)
    await eslApi('hupall').catch(() => undefined)
    handler.dispose()
    client.disconnect()
    phone.close()
    caller.close()
  }
}

// ---- assertions --------------------------------------------------------------------------
const failures: string[] = []
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures.push(what) }
const mentionsCaller = (m: SipMessage) => m.raw.includes(CALLER) || m.raw.includes(CALLER_NAME)
const summary = (ms: SipMessage[]) => ms.map((m) => `    ${m.start}${m.headers['p-asserted-identity'] ? `  P-Asserted-Identity: ${m.headers['p-asserted-identity']}` : ''}${m.method === 'INFO' ? `  [${m.headers['content-type'] ?? ''}] ${m.body.trim().split('\n')[0]}` : ''}`).join('\n')

console.log(`FreeSWITCH ${FS_HOST}, phone ${self}:5080 (Yealink UA, UPDATE allowed), caller ${CALLER} "${CALLER_NAME}" -> hotline ${HOTLINE}\n`)

console.log('1+2. the leg the bridge originates (real EslClient + CommandHandler):')
const fixed = await scenario('bridge-code')
console.log(`  requests the phone received:\n${summary(fixed.phone)}`)
const invite = fixed.phone.find((m) => m.method === 'INVITE')
check(!!invite && (invite.headers.from ?? '').includes(HOTLINE), `the phone leg's INVITE presents the hotline number (${invite?.headers.from ?? 'no INVITE'})`)
check(!fixed.phone.some(mentionsCaller), "no message the phone received contains the caller's number or name")
check(fixed.inDialog.length === 1 && fixed.inDialog[0]!.method === 'INFO' && fixed.inDialog[0]!.body.includes(`Signal=${SENTINEL_DIGIT}`),
  'after answer the phone received nothing but the harness sentinel INFO (no UPDATE, no re-INVITE, no display INFO)')

console.log('\n3. control, a leg originated without ignore_display_updates:')
const control = await scenario('no-variable')
console.log(`  requests the phone received:\n${summary(control.phone)}`)
check(control.phone.some((m) => m.method === 'UPDATE' && mentionsCaller(m) && (m.headers['p-asserted-identity'] ?? '').includes(CALLER)),
  "control: WITHOUT the variable the phone is sent an UPDATE whose P-Asserted-Identity carries the caller's number")

// Not a check — what this FreeSWITCH does on its own, so nobody has to guess: bridge a leg
// without the variable and ask for nothing.
console.log('\n4. for the record, a leg without the variable that is only bridged (nothing asks for a display):')
const bridgedOnly = await scenario('no-variable', false)
console.log(`  requests the phone received:\n${summary(bridgedOnly.phone)}`)
console.log(`  -> ${bridgedOnly.phone.some((m) => m.method === 'UPDATE' || (m.method === 'INFO' && !m.body.includes('Signal='))) ? 'this FreeSWITCH sent a display update by itself' : 'this FreeSWITCH sent no display update by itself; the variable closes the path for the versions and profiles that do'}`)

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nOK')
process.exit(0)
