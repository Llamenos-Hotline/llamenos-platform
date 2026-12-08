/**
 * A raw SIP INVITE sender for the carrier-authentication tests: one INVITE over
 * UDP, TCP or verified TLS, with whatever extra headers the test wants to forge,
 * and every status line that comes back.
 *
 * It deliberately does no dialog handling — no ACK, no digest. What the tests
 * ask is where the request ENDED UP: refused at the edge (403, never relayed) or
 * relayed to the PBX and refused there. The PBX's own SIP trace answers the
 * rest, from the receiving end.
 *
 * Used by asterisk-call.e2e.ts, from the host against the edge and — copied into
 * a container on the PBX's network — straight against the PBX. It imports only
 * `node:` modules so that it runs there.
 */
import { randomBytes } from 'node:crypto'
import { createSocket as createDgramSocket } from 'node:dgram'
import { connect as connectTcp, isIP } from 'node:net'
import { connect as connectTls } from 'node:tls'

export interface RawInviteOptions {
  host: string
  port: number
  transport: 'udp' | 'tcp' | 'tls'
  /** The edge's published trust anchor; required for TLS (verification is never disabled). */
  caPem?: string
  /** The From user — what the request claims to be. */
  fromUser: string
  /** The dialled number; the request-URI is `sip:<toUser>@<domain>`. */
  toUser: string
  domain: string
  /** URI parameters appended to the request-URI, verbatim — e.g. `;line=abc123`, which a client can write there. */
  uriParams?: string
  /** A To tag, making the request in-dialog: the edge relays one only for a dialog it recorded (#3239) */
  toTag?: string
  /** Extra header lines, verbatim — e.g. a forged `X-Llamenos-Trunk: trunk`. */
  headers?: string[]
  /** How long to wait for a final response before reporting what arrived. */
  timeoutMs?: number
}

export interface RawInviteOutcome {
  /** The request's Call-ID, to look for in the PBX's own SIP trace. */
  callId: string
  /** Every status code received, in order (100 Trying included). */
  statuses: number[]
  /** The first final (>= 200) status, or null if none arrived in time. */
  finalStatus: number | null
}

function buildInvite(opts: RawInviteOptions, callId: string, via: string): string {
  return [
    `INVITE sip:${opts.toUser}@${opts.domain}${opts.uriParams ?? ''} SIP/2.0`,
    `Via: SIP/2.0/${opts.transport.toUpperCase()} ${via};branch=z9hG4bK${randomBytes(8).toString('hex')};rport`,
    `From: <sip:${opts.fromUser}@${opts.domain}>;tag=${randomBytes(8).toString('hex')}`,
    `To: <sip:${opts.toUser}@${opts.domain}>${opts.toTag ? `;tag=${opts.toTag}` : ''}`,
    `Call-ID: ${callId}`,
    'CSeq: 1 INVITE',
    `Contact: <sip:${opts.fromUser}@${via}${opts.transport === 'udp' ? '' : `;transport=${opts.transport}`}>`,
    'Max-Forwards: 70',
    'User-Agent: llamenos-edge-carrier-auth-e2e',
    ...(opts.headers ?? []),
    'Content-Length: 0',
    '',
    '',
  ].join('\r\n')
}

/** Status codes of every SIP response in a stream of messages, in order. */
function statusesIn(stream: string): number[] {
  return [...stream.matchAll(/^SIP\/2\.0 (\d{3}) /gm)].map((m) => Number(m[1]))
}

export async function sendRawInvite(opts: RawInviteOptions): Promise<RawInviteOutcome> {
  const callId = `${randomBytes(16).toString('hex')}@llamenos-edge-carrier-auth-e2e`
  const timeoutMs = opts.timeoutMs ?? 8000

  const collect = (): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      let received = ''
      const finish = (socket: { destroy?: () => void; close?: () => void }) => {
        clearTimeout(timer)
        if (socket.destroy) socket.destroy()
        else socket.close?.()
        resolve(received)
      }
      let closeSocket: () => void = () => {}
      const timer = setTimeout(() => closeSocket(), timeoutMs)
      const onData = (chunk: string) => {
        received += chunk
        if (statusesIn(received).some((s) => s >= 200)) closeSocket()
      }

      if (opts.transport === 'udp') {
        const socket = createDgramSocket('udp4')
        closeSocket = () => finish(socket)
        socket.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        socket.on('message', (msg: Buffer) => onData(msg.toString('utf8')))
        // The response is addressed to the Via's sent-by unless `rport` points
        // it at the real source, which is what every request here asks for.
        socket.bind(0, () => {
          const via = `127.0.0.1:${socket.address().port}`
          socket.send(buildInvite(opts, callId, via), opts.port, opts.host, (err) => {
            if (err) {
              clearTimeout(timer)
              socket.close()
              reject(err)
            }
          })
        })
        return
      }

      if (opts.transport === 'tls' && !opts.caPem?.trim()) {
        clearTimeout(timer)
        reject(new Error('a TLS INVITE requires the published SIP edge trust anchor'))
        return
      }
      const socket =
        opts.transport === 'tls'
          ? connectTls({
              host: opts.host,
              port: opts.port,
              ca: opts.caPem,
              rejectUnauthorized: true,
              ...(isIP(opts.host) ? {} : { servername: opts.host }),
            })
          : connectTcp({ host: opts.host, port: opts.port })
      closeSocket = () => finish(socket)
      socket.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      socket.on('data', (chunk: Buffer) => onData(chunk.toString('utf8')))
      socket.once(opts.transport === 'tls' ? 'secureConnect' : 'connect', () => {
        socket.setNoDelay(true)
        socket.write(buildInvite(opts, callId, `${socket.localAddress}:${socket.localPort}`))
      })
    })

  const statuses = statusesIn(await collect())
  return { callId, statuses, finalStatus: statuses.find((s) => s >= 200) ?? null }
}
