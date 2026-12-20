/**
 * End-to-end: the edge's and the relay's logs carry no client source address
 * (#3147 V-A, the edge threat items of #1173).
 *
 * A hotline's volunteers register from their own networks. An address in a log is
 * a record of who was reachable, from where, when — which is exactly what the
 * adversaries in the threat model seize or subpoena. So the logs are measured, not
 * trusted: this spec drives every path that used to write a source address
 * (refusals, malformed input, failed and aborted TLS handshakes, registrations,
 * calls) and then reads the logs of the running stack.
 *
 *   - Kamailio: the addresses its clients and strangers are seen from — the
 *     gateway of every network it sits on, which is what the published ports
 *     present a host-side client as, and the carrier's address — appear nowhere
 *     in its log. The log must also be non-empty and carry the refusals this spec
 *     provoked, so a silent log cannot pass for a clean one.
 *   - coturn: it runs on the host network, so a client's address is the host's own
 *     and cannot be searched for by value. The marker is the client's SOURCE PORT:
 *     a UDP socket this spec owns talks to the relay (a STUN binding and an
 *     unauthenticated TURN allocation, a garbage datagram and a garbage TCP
 *     connection) and its port must not appear in the log.
 *
 * Run with run-register-e2e.sh (it exports E2E_TURN_PORT and E2E_COTURN_CONTAINER).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { createConnection } from 'node:net'
import { connect as connectTls } from 'node:tls'
import { expect, test } from '@playwright/test'
import { probeOptions, probePlainRegister } from './sip-register'
import { sendRawInvite } from './sip-raw'

const SIP_EDGE_HOST = process.env.E2E_SIP_EDGE_HOST ?? '127.0.0.1'
const SIP_EDGE_PORT = Number(process.env.E2E_SIP_EDGE_PORT ?? 5060)
const SIP_EDGE_TLS_PORT = Number(process.env.E2E_SIP_EDGE_TLS_PORT ?? 5061)
const KAMAILIO_CONTAINER = process.env.E2E_KAMAILIO_CONTAINER ?? 'll-telephony-register-e2e-kamailio-1'
const CARRIER_CONTAINER = process.env.E2E_CARRIER_CONTAINER ?? 'll-telephony-register-e2e-sip-carrier-1'
const COTURN_CONTAINER = process.env.E2E_COTURN_CONTAINER ?? 'll-telephony-register-e2e-coturn-1'
const TURN_PORT = Number(process.env.E2E_TURN_PORT ?? 3478)
const REGISTRAR_DOMAIN = process.env.E2E_REGISTRAR_DOMAIN ?? '127.0.0.1'

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** A container's whole log: stdout AND stderr, which is where Kamailio and coturn write. */
function logsBoth(container: string): string {
  const res = spawnSync('docker', ['logs', container], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`
}

const inspect = (container: string, format: string) => docker('inspect', '-f', format, container).trim().split(/\s+/).filter(Boolean)

test('the edge\'s log holds no client source address after refusals, handshake failures and a registration', async () => {
  // Every path that wrote a source address before V-A.
  for (const transport of ['udp', 'tcp'] as const) {
    await probePlainRegister({ host: SIP_EDGE_HOST, port: SIP_EDGE_PORT, transport, domain: REGISTRAR_DOMAIN })
    await probeOptions({ host: SIP_EDGE_HOST, port: SIP_EDGE_PORT, transport, domain: REGISTRAR_DOMAIN })
  }
  // A stranger's INVITE, and an in-dialog request the edge never recorded.
  await sendRawInvite({ host: SIP_EDGE_HOST, port: SIP_EDGE_PORT, transport: 'udp', fromUser: 'stranger', toUser: 'hotline', domain: REGISTRAR_DOMAIN })
  await sendRawInvite({ host: SIP_EDGE_HOST, port: SIP_EDGE_PORT, transport: 'udp', fromUser: 'stranger', toUser: 'hotline', domain: REGISTRAR_DOMAIN, toTag: 'forged' })
  // Malformed input on both plaintext transports.
  await new Promise<void>((resolve) => {
    const socket = createSocket('udp4')
    socket.send('this is not SIP\r\n\r\n', SIP_EDGE_PORT, SIP_EDGE_HOST, () => {
      socket.close()
      resolve()
    })
  })
  await new Promise<void>((resolve) => {
    const socket = createConnection({ host: SIP_EDGE_HOST, port: SIP_EDGE_PORT }, () => socket.end('REGISTER garbage\r\n\r\n'))
    socket.on('error', () => resolve())
    socket.on('close', () => resolve())
  })
  // TLS: a client that does not trust the edge aborts its own handshake; one that
  // speaks plaintext at the TLS port fails the server's; one connects and leaves.
  await new Promise<void>((resolve) => {
    const socket = connectTls({ host: SIP_EDGE_HOST, port: SIP_EDGE_TLS_PORT, rejectUnauthorized: true })
    socket.on('error', () => resolve())
    socket.on('secureConnect', () => {
      socket.destroy()
      resolve()
    })
  })
  await new Promise<void>((resolve) => {
    const socket = createConnection({ host: SIP_EDGE_HOST, port: SIP_EDGE_TLS_PORT }, () => socket.end('REGISTER sip:x SIP/2.0\r\n\r\n'))
    socket.on('error', () => resolve())
    socket.on('close', () => resolve())
  })
  await new Promise((resolve) => setTimeout(resolve, 500))

  const log = logsBoth(KAMAILIO_CONTAINER)
  expect(log.trim().length, 'the edge logged nothing at all — an empty log proves nothing').toBeGreaterThan(0)
  expect(log, 'the refusals this spec provoked must be logged, or a clean log means nothing').toContain('refused')

  // The addresses a client or a stranger is seen from.
  const gateways = inspect(KAMAILIO_CONTAINER, '{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}')
  const carrier = inspect(CARRIER_CONTAINER, '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}')
  const sources = [...new Set([...gateways, ...carrier])]
  expect(sources.length, 'found no address to look for').toBeGreaterThan(0)
  for (const address of sources) {
    const lines = log.split('\n').filter((line) => line.includes(address))
    expect(lines, `the edge's log carries the source address ${address}:\n${lines.slice(0, 5).join('\n')}`).toEqual([])
  }
})

test('coturn\'s log holds no client source port or address after STUN, TURN and garbage', async () => {
  const log0 = logsBoth(COTURN_CONTAINER)
  expect(log0.trim().length, 'coturn logged nothing at all').toBeGreaterThan(0)

  // One socket so its source port is known, and stays the same for every datagram.
  const socket = createSocket('udp4')
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', () => resolve()))
  const sourcePort = socket.address().port
  const stunHeader = (type: number, attributes: Buffer = Buffer.alloc(0)) => {
    const header = Buffer.alloc(20)
    header.writeUInt16BE(type, 0)
    header.writeUInt16BE(attributes.length, 2)
    header.writeUInt32BE(0x2112a442, 4)
    randomBytes(12).copy(header, 8)
    return Buffer.concat([header, attributes])
  }
  // REQUESTED-TRANSPORT (UDP) — a TURN Allocate with no credentials: coturn answers 401.
  const requestedTransport = Buffer.from([0x00, 0x19, 0x00, 0x04, 17, 0, 0, 0])
  const replies: number[] = []
  socket.on('message', (msg) => replies.push(msg.readUInt16BE(0)))
  const send = (data: Buffer) => new Promise<void>((resolve) => socket.send(data, TURN_PORT, '127.0.0.1', () => resolve()))
  await send(stunHeader(0x0001))
  await send(stunHeader(0x0003, requestedTransport))
  await send(Buffer.from('not stun at all'))
  await new Promise<void>((resolve) => {
    const tcp = createConnection({ host: '127.0.0.1', port: TURN_PORT }, () => tcp.end('GET / HTTP/1.0\r\n\r\n'))
    tcp.on('error', () => resolve())
    tcp.on('close', () => resolve())
  })
  await new Promise((resolve) => setTimeout(resolve, 1000))
  socket.close()
  expect(replies.length, 'coturn answered nothing, so no session was ever created').toBeGreaterThan(0)

  const log = logsBoth(COTURN_CONTAINER)
  const withPort = log.split('\n').filter((line) => line.includes(`:${sourcePort}`))
  expect(withPort, `coturn's log carries the client's source port ${sourcePort}:\n${withPort.slice(0, 5).join('\n')}`).toEqual([])
  const remote = log.split('\n').filter((line) => /remote addr|\bfrom \d+\.\d+\.\d+\.\d+/.test(line))
  expect(remote, `coturn's log names a remote address:\n${remote.slice(0, 5).join('\n')}`).toEqual([])
})
