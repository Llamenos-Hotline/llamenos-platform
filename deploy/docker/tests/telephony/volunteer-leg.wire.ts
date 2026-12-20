/**
 * Wire proof for #3707: a volunteer who answers a leg the bridge dialled is joined to the
 * waiting caller, and is never treated as a new caller.
 *
 * Runs the real bridge code — CommandHandler over the real PBX client — against a real PBX:
 * FreeSWITCH over ESL (run-freeswitch-wire.sh) or Asterisk over ARI (run-asterisk-wire.sh).
 * Only the worker's answers are stubbed. Two scenarios:
 *
 *  1. THE ANSWER. A caller is queued and two volunteers are rung. Asserted: both phones ring
 *     before either answers; one picks up and the PBX bridges that leg to the caller; the other
 *     leg is cancelled; the worker is told of one incoming call (the caller's) and one answer;
 *     and when the caller leaves, the leg is reported `completed`.
 *  2. A LEG WITH NO ARGS. A leg of the bridge's whose app args cannot be recovered is picked up.
 *     Asserted: it is hung up, and the worker is told nothing at all.
 *
 * Only 555-01xx numbers appear anywhere here.
 */
import { networkInterfaces } from 'node:os'
import type { BridgeClient } from '../../../../sip-bridge/src/bridge-client'
import { newBridgeLegId } from '../../../../sip-bridge/src/bridge-client'
import { createBridgeClient } from '../../../../sip-bridge/src/client-factory'
import { CommandHandler, ringEndpoint } from '../../../../sip-bridge/src/command-handler'
import { WORKER_PATHS, type BridgeCommand, type BridgeConfig, type WebhookPayload } from '../../../../sip-bridge/src/types'
import type { WebhookSender } from '../../../../sip-bridge/src/webhook-sender'
import { Caller, RingingPhone, type SipMessage } from './freeswitch-wire/sip-peers'

const PASSWORD = process.env.WIRE_PBX_PASSWORD
if (!PASSWORD) throw new Error('WIRE_PBX_PASSWORD is not set: run this through run-freeswitch-wire.sh or run-asterisk-wire.sh')

const HOTLINE = '15550100'
const VOLUNTEER_A = '15550101'
const VOLUNTEER_B = '15550102'
const CALLER = '15550142'

const shared = {
  ariUrl: '', ariRestUrl: '', ariUsername: '', ariPassword: '', eslHost: '', eslPort: 0, eslPassword: '', kamailioJsonrpcUrl: '',
  workerWebhookUrl: 'http://worker.invalid', bridgeSecret: 'wire-harness', bridgePort: 3000, bridgeHost: '0.0.0.0',
  stasisApp: 'llamenos', connectionTimeoutMs: 60_000,
}

interface Pbx {
  config: BridgeConfig
  host: string
  sipPort: number
  /** Whether the PBX has these two channels joined to each other */
  joined(client: BridgeClient, callerId: string, legId: string): Promise<boolean>
}

function pbxUnderTest(): Pbx {
  const { FS_HOST, AST_HOST } = process.env
  if (FS_HOST) {
    return {
      config: { ...shared, pbxType: 'freeswitch', eslHost: FS_HOST, eslPort: 8021, eslPassword: PASSWORD! },
      host: FS_HOST,
      sipPort: 5080,
      joined: async (client, callerId, legId) => (await client.getChannelVar(legId, 'bridge_uuid')) === callerId,
    }
  }
  if (AST_HOST) {
    return {
      config: {
        ...shared, pbxType: 'asterisk', ariUrl: `ws://${AST_HOST}:8088/ari/events`, ariRestUrl: `http://${AST_HOST}:8088/ari`,
        ariUsername: 'llamenos', ariPassword: PASSWORD!,
      },
      host: AST_HOST,
      sipPort: 5060,
      joined: async (client, callerId, legId) =>
        (await client.listBridges()).some((b) => b.channels.includes(callerId) && b.channels.includes(legId)),
    }
  }
  throw new Error('set FS_HOST or AST_HOST')
}

const pbx = pbxUnderTest()
const self = Object.values(networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address
if (!self) throw new Error('the harness container has no network address')

const failures: string[] = []
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures.push(what) }

/** Wait for a state that no event announces to this harness, with a deadline */
async function until(what: string, probe: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

interface Post {
  path: string
  channelId: string
  status?: string
  callToken?: string
}

interface Rig {
  client: BridgeClient
  handler: CommandHandler
  phone: RingingPhone
  caller: Caller
  posts: Post[]
}

/** The bridge connected to the PBX as index.ts wires it, a caller and a phone; torn down afterwards */
async function withBridge(run: (rig: Rig) => Promise<void>): Promise<void> {
  const posts: Post[] = []
  let callSid = ''
  // The only stub: what the worker says. It queues the caller, and bridges whoever answers.
  const worker = {
    sendWebhookForCommands: async (path: string, payload: WebhookPayload, query?: Record<string, string>): Promise<BridgeCommand[]> => {
      posts.push({ path, channelId: payload.channelId, status: payload.status, callToken: query?.callToken })
      if (path === WORKER_PATHS.incoming) {
        callSid ||= payload.channelId
        return [{ action: 'queue', queueName: payload.channelId, waitMusicEvent: 'wait_music', exitEvent: 'queue_exit' }]
      }
      if (path === WORKER_PATHS.userAnswer) return [{ action: 'bridge', queueName: callSid, record: false }]
      return []
    },
  } as unknown as WebhookSender
  const phone = new RingingPhone(5080, 'Yealink SIP-T54W 96.86.0.5', self!)
  const caller = new Caller(5070, 'caller-ua/1.0', self!)
  await Promise.all([phone.listen(), caller.listen()])
  const client = createBridgeClient(pbx.config)
  const handler = new CommandHandler(client, worker, pbx.config)
  client.onEvent((e) => { handler.handleEvent(e).catch((err) => console.error('handler error', err)) })
  try {
    await client.connect()
    await run({ client, handler, phone, caller, posts })
  } finally {
    for (const channel of await client.listChannels().catch(() => [])) await client.hangup(channel.id).catch(() => {})
    await until('the PBX to be rid of the scenario', async () => (await client.listChannels()).length === 0).catch((e: unknown) => console.error(String(e)))
    handler.dispose()
    client.disconnect()
    phone.close()
    caller.close()
  }
}

const invite = (number: string) => (m: SipMessage) => m.method === 'INVITE' && m.start.includes(`sip:${number}@`)
const sameCall = (method: string, of: SipMessage) => (m: SipMessage) => m.method === method && m.headers['call-id'] === of.headers['call-id']
const described = (posts: Post[]) => posts.map((p) => `    ${p.path} ${p.channelId}${p.status ? ` ${p.status}` : ''}`).join('\n')

console.log(`\n${pbx.config.pbxType}: 1. a volunteer answers`)
await withBridge(async ({ client, handler, phone, caller, posts }) => {
  await caller.dial({ pbxHost: pbx.host, pbxPort: pbx.sipPort, number: HOTLINE, callerNumber: CALLER, callerName: 'Test Caller' })
  await until('the caller to be queued', () => posts.some((p) => p.path === WORKER_PATHS.incoming))
  const callSid = posts[0]!.channelId

  const legs = await handler.ringVolunteers({
    parentCallSid: callSid,
    volunteers: [{ pubkey: 'token-a', phone: VOLUNTEER_A }, { pubkey: 'token-b', phone: VOLUNTEER_B }],
  })
  const [legA = '', legB = ''] = legs
  const ringA = await phone.waitFor(invite(VOLUNTEER_A), 'the first phone to ring')
  const ringB = await phone.waitFor(invite(VOLUNTEER_B), 'the second phone to ring')
  check(legs.length === 2, `both volunteers are ringing at once, neither having answered (${legs.length} leg(s) placed)`)

  phone.answer(ringA)
  await until('the answered leg to be joined to the caller', () => pbx.joined(client, callSid, legA))
  check(true, 'the PBX has the answered leg and the caller bridged')

  await phone.waitFor(sameCall('CANCEL', ringB), 'the other phone to stop ringing')
  check(true, 'the other phone stops ringing')

  await client.hangup(callSid)
  await phone.waitFor(sameCall('BYE', ringA), 'the volunteer to be released when the caller leaves')
  await until('the leg to be reported', () => posts.some((p) => p.path === WORKER_PATHS.callStatus && p.channelId === legA))

  console.log(`  the worker was told:\n${described(posts)}`)
  check(posts.filter((p) => p.path === WORKER_PATHS.incoming).map((p) => p.channelId).join() === callSid, 'one incoming call: the caller, never a volunteer leg')
  const answers = posts.filter((p) => p.path === WORKER_PATHS.userAnswer)
  check(answers.length === 1 && answers[0]!.channelId === legA && answers[0]!.callToken === 'token-a', "one answer, for the answered leg, with that volunteer's token")
  const statuses = posts.filter((p) => p.path === WORKER_PATHS.callStatus)
  check(statuses.length === 1 && statuses[0]!.channelId === legA && statuses[0]!.status === 'completed' && legB !== '', 'the answered leg is reported completed, and the cancelled one reports nothing')
})

console.log(`\n${pbx.config.pbxType}: 2. a leg of the bridge's with no args is answered`)
await withBridge(async ({ client, phone, posts }) => {
  const legId = newBridgeLegId()
  await client.originate({ channelId: legId, endpoint: ringEndpoint(pbx.config.pbxType, VOLUNTEER_A), callerId: HOTLINE, timeout: 30 })
  const ring = await phone.waitFor(invite(VOLUNTEER_A), 'the phone to ring')
  phone.answer(ring)
  await phone.waitFor(sameCall('BYE', ring), 'the leg to be hung up')
  await until('the PBX to drop the channel', async () => !(await client.listChannels()).some((c) => c.id === legId))
  check(true, 'the leg is hung up')
  check(posts.length === 0, `the worker is told nothing — no incoming call (${posts.length} post(s))\n${described(posts)}`)
})

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nOK')
process.exit(0)
