/**
 * A minimal SIP user agent over verified TLS that plays the part of a
 * volunteer's app: it REGISTERs through Kamailio with the credential
 * `/api/telephony/sip-token` issued, stays registered, and reports the
 * requests the PBX sends it.
 *
 * It exists for one claim: that an INVITE actually arrives at the volunteer's
 * AOR. Asserting that our code called a function proves nothing about that —
 * this is the receiving end, and `waitForRequest('INVITE')` returns the SIP
 * message as the volunteer's endpoint received it.
 *
 * Requests are answered the moment they arrive, not when a test happens to be
 * waiting for one. That is not a detail: the volunteer AOR is provisioned with
 * `qualify_frequency`, so an OPTIONS left unanswered for three seconds marks
 * the contact Unreachable and the endpoint `offline` — which is exactly the
 * staleness the ringing path reads endpoint state to detect, and it would be
 * self-inflicted here.
 *
 * Deliberately NOT a media endpoint. It answers 180 Ringing (which is what a
 * ringing device sends) and declines; two-way audio needs the DTLS-SRTP
 * agreement that is a separate item of #1188.
 *
 * Used by asterisk-inapp-ring.e2e.ts.
 */
import { isIP, type Socket } from 'node:net'
import { randomBytes } from 'node:crypto'
import { connect as connectTls } from 'node:tls'
import { parseDigestChallenge, digestAuthorization } from './sip-register'

/** One SIP request the PBX sent this UA. */
export interface SipRequest {
  method: string
  /** The Request-URI — for an inbound call, the AOR the PBX dialled. */
  uri: string
  headers: Record<string, string>
  body: string
  /** The whole message, verbatim, for evidence. */
  raw: string
  /** Every Record-Route header value, in the order received (the dialog's route set). */
  recordRoutes: string[]
}

interface SipResponse {
  status: number
  headers: Record<string, string>
  body: string
  /** Every Record-Route value, in the order received */
  recordRoutes: string[]
}

/** What the PBX did with a call this UA placed (see `SipUa.invite`). */
export interface InviteOutcome {
  /** The final status: 200 = the PBX answered, 488 = it refused the offered media, … */
  status: number
  /** The SDP body of the final response; empty when the PBX refused the call */
  answerSdp: string
  /** Hang the answered call up (BYE through the route set the edge gave); resolves with the PBX's status. Undefined unless the call was answered. */
  hangUp?: () => Promise<number>
}

interface ParsedMessage {
  start: string
  headers: Record<string, string>
  body: string
  raw: string
}

export interface SipUaOptions {
  host: string
  port: number
  domain: string
  username: string
  password: string
  /** Certificate published by the edge; verification is never disabled. */
  caPem: string
  /** Registration lifetime asked for, in seconds. */
  expires?: number
  /** Extra header lines to send on every REGISTER — for a test of what the edge does with a header a client should not send. */
  registerHeaders?: string[]
}

/** Every value of a header that may appear on several lines, in order. */
function headerValues(raw: string, name: string): string[] {
  const head = raw.slice(0, raw.indexOf('\r\n\r\n'))
  return head
    .split('\r\n')
    .slice(1)
    .flatMap((line) => {
      const colon = line.indexOf(':')
      if (colon <= 0 || line.slice(0, colon).trim().toLowerCase() !== name) return []
      return line.slice(colon + 1).split(',').map((v) => v.trim()).filter(Boolean)
    })
}

/**
 * A registered volunteer endpoint. `register()` leaves the TLS connection
 * open: PJSIP reuses it to reach the rewritten contact, so the INVITE for a
 * call comes back down this same socket — the way a real client behind NAT
 * receives one.
 */
export class SipUa {
  private readonly socket: Socket
  private readonly callId = `${randomBytes(16).toString('hex')}@llamenos-ua-e2e`
  private readonly fromTag = randomBytes(8).toString('hex')
  private readonly toTag = randomBytes(8).toString('hex')
  private cseq = 0
  /** CSeq of this UA's own requests inside the dialog it answered (RFC 3261 §12.2.1.1: it only has to increase) */
  private dialogCseq = 0
  /** The SDP this UA answered the call with: what it says again to a re-INVITE */
  private answerSdp = ''
  private closed = false

  /** TCP gives no message boundaries: headers end at the blank line, the body is Content-Length bytes. */
  private buffer = ''
  /** Requests received, newest last. Never dropped — a test asserts on absence too. */
  private readonly requests: SipRequest[] = []
  private readonly requestWaiters: Array<() => void> = []
  private readonly responseWaiters: Array<(r: SipResponse) => void> = []

  private constructor(socket: Socket, private readonly opts: SipUaOptions) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      this.drain()
    })
  }

  static async connect(opts: SipUaOptions): Promise<SipUa> {
    if (!opts.caPem.trim()) throw new Error('TLS SIP UA requires the published SIP edge trust anchor')
    const socket = connectTls({
      host: opts.host,
      port: opts.port,
      ca: opts.caPem,
      rejectUnauthorized: true,
      ...(isIP(opts.host) ? {} : { servername: opts.host }),
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('secureConnect', () => resolve())
      socket.once('error', reject)
    })
    socket.setNoDelay(true)
    // The PBX dropping the connection at teardown is not a test failure.
    socket.on('error', () => {})
    return new SipUa(socket, opts)
  }

  // --- Framing -------------------------------------------------------------

  private drain(): void {
    for (;;) {
      // A bare CRLFCRLF is the TCP keep-alive ping (RFC 5626 §4.4.1), not a
      // message. Treated as one it parses as a request with no method and no
      // CSeq, and the 405 this UA used to answer it with made Asterisk log
      // PJSIP_EMISSINGHDR every 30 seconds.
      if (this.buffer.startsWith('\r\n')) {
        this.buffer = this.buffer.slice(2)
        continue
      }
      const headEnd = this.buffer.indexOf('\r\n\r\n')
      if (headEnd === -1) return
      const lines = this.buffer.slice(0, headEnd).split('\r\n')
      const headers: Record<string, string> = {}
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':')
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
      }
      const length = Number(headers['content-length'] ?? 0)
      const bodyStart = headEnd + 4
      if (this.buffer.length < bodyStart + length) return
      const message: ParsedMessage = {
        start: lines[0],
        headers,
        body: this.buffer.slice(bodyStart, bodyStart + length),
        raw: this.buffer.slice(0, bodyStart + length),
      }
      this.buffer = this.buffer.slice(bodyStart + length)
      this.onMessage(message)
    }
  }

  private onMessage(message: ParsedMessage): void {
    if (message.start.startsWith('SIP/2.0')) {
      const response: SipResponse = {
        status: Number(message.start.split(' ')[1]),
        headers: message.headers,
        body: message.body,
        recordRoutes: headerValues(message.raw, 'record-route'),
      }
      this.responseWaiters.shift()?.(response)
      return
    }
    this.handleRequest(message)
  }

  // --- Registration --------------------------------------------------------

  private get contact(): string {
    return `<sip:${this.opts.username}@${this.socket.localAddress}:${this.socket.localPort};transport=tls>`
  }

  private send(message: string): void {
    if (!this.closed) this.socket.write(message)
  }

  private sendRegister(authorization?: string): void {
    this.cseq += 1
    const lines = [
      `REGISTER sip:${this.opts.domain} SIP/2.0`,
      `Via: SIP/2.0/TLS ${this.socket.localAddress}:${this.socket.localPort};branch=z9hG4bK${randomBytes(8).toString('hex')};rport`,
      `From: <sip:${this.opts.username}@${this.opts.domain}>;tag=${this.fromTag}`,
      `To: <sip:${this.opts.username}@${this.opts.domain}>`,
      `Call-ID: ${this.callId}`,
      `CSeq: ${this.cseq} REGISTER`,
      `Contact: ${this.contact};expires=${this.opts.expires ?? 300}`,
      'Max-Forwards: 70',
      'Allow: INVITE, ACK, BYE, CANCEL, OPTIONS',
      'User-Agent: llamenos-inapp-ring-e2e',
      ...(this.opts.registerHeaders ?? []),
      'Content-Length: 0',
    ]
    if (authorization) lines.splice(1, 0, `Authorization: ${authorization}`)
    this.send(lines.join('\r\n') + '\r\n\r\n')
  }

  /**
   * REGISTER, answering the digest challenge. Resolves with the final status
   * (200 = the endpoint is live on the PBX).
   */
  async register(): Promise<number> {
    this.sendRegister()
    const challenge = await this.nextResponse(10_000)
    if (challenge.status !== 401) return challenge.status
    const header = challenge.headers['www-authenticate']
    if (!header) throw new Error('401 without WWW-Authenticate')
    this.sendRegister(
      digestAuthorization(
        parseDigestChallenge(header.replace(/^Digest\s+/i, '')),
        { username: this.opts.username, password: this.opts.password },
        'REGISTER',
        `sip:${this.opts.domain}`,
        randomBytes(8).toString('hex'),
      ),
    )
    return (await this.nextResponse(10_000)).status
  }

  private nextResponse(timeoutMs: number): Promise<SipResponse> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.responseWaiters.indexOf(settle)
        if (index >= 0) this.responseWaiters.splice(index, 1)
        reject(new Error('the PBX sent no response'))
      }, timeoutMs)
      const settle = (r: SipResponse) => {
        clearTimeout(timer)
        resolve(r)
      }
      this.responseWaiters.push(settle)
    })
  }

  // --- Inbound requests ----------------------------------------------------

  /**
   * The first request with this method that has not been claimed, waiting up
   * to `timeoutMs`; null if none arrives. Null is a real answer, not a
   * failure: a volunteer who is off shift must not be INVITEd.
   */
  async waitForRequest(method: string, timeoutMs: number): Promise<SipRequest | null> {
    const claim = () => {
      const index = this.requests.findIndex((r) => r.method === method)
      return index >= 0 ? this.requests.splice(index, 1)[0] : null
    }
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = claim()
      if (found) return found
      const remaining = deadline - Date.now()
      if (remaining <= 0) return null
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const index = this.requestWaiters.indexOf(wake)
          if (index >= 0) this.requestWaiters.splice(index, 1)
          resolve()
        }, remaining)
        const wake = () => {
          clearTimeout(timer)
          resolve()
        }
        this.requestWaiters.push(wake)
      })
    }
  }

  /**
   * Answer the automatic parts of being a SIP endpoint, then record the
   * request so a test can assert on it.
   */
  private handleRequest(message: ParsedMessage): void {
    const [method, uri] = message.start.split(' ')
    const request: SipRequest = {
      method,
      uri: uri ?? '',
      headers: message.headers,
      body: message.body,
      raw: message.raw,
      recordRoutes: headerValues(message.raw, 'record-route'),
    }

    switch (method) {
      case 'OPTIONS':
        // The qualify. Answer first, record after: three seconds of silence
        // here is the endpoint going offline.
        this.respond(request, 200, 'OK')
        break
      case 'INVITE':
        if (/;\s*tag=/.test(request.headers['to'] ?? '')) {
          // A re-INVITE inside the dialog this UA answered (a hold, a media
          // change): accepted as it stands, with the media it already agreed.
          this.respond(request, 200, 'OK', {
            extra: [`Contact: ${this.contact}`, 'Content-Type: application/sdp'],
            body: this.answerSdp,
          })
          break
        }
        // What a ringing device sends. The call is then declined rather than
        // answered (declineInvite): answering needs DTLS-SRTP, #1188.
        this.respond(request, 100, 'Trying')
        this.respond(request, 180, 'Ringing')
        break
      case 'ACK':
        break
      case 'CANCEL':
      case 'BYE':
      case 'NOTIFY':
        this.respond(request, 200, 'OK')
        break
      default:
        this.respond(request, 405, 'Method Not Allowed')
    }

    this.requests.push(request)
    while (this.requestWaiters.length > 0) this.requestWaiters.shift()?.()
  }

  /** Decline a ringing call: the leg ends, as "the volunteer did not take it". */
  declineInvite(invite: SipRequest): void {
    this.respond(invite, 480, 'Temporarily Unavailable')
  }

  /**
   * Answer a ringing call: 200 OK with an SDP answer, the INVITE's Record-Route
   * set echoed back (RFC 3261 §12.1.1 — it is how the caller learns the route
   * its ACK takes) and this UA's contact.
   */
  answerInvite(invite: SipRequest, sdp: string): void {
    this.answerSdp = sdp
    this.respond(invite, 200, 'OK', {
      extra: [
        ...invite.recordRoutes.map((route) => `Record-Route: ${route}`),
        `Contact: ${this.contact}`,
        'Content-Type: application/sdp',
      ],
      body: sdp,
    })
  }

  /**
   * End an answered call from this side, addressed the way RFC 3261 §12.2.1.1
   * says a UAS addresses an in-dialog request: the route set is the INVITE's
   * Record-Route headers in order received, the request target is the caller's
   * Contact. The route set is what the proxy put there, so this is the
   * measurement that the addresses it advertised can be used — a `0.0.0.0`
   * in them is a BYE that never leaves the machine.
   */
  hangUp(invite: SipRequest): void {
    this.sendInDialog('BYE', invite, this.nextDialogCseq())
  }

  /**
   * Change the call from this side: a re-INVITE inside the dialog, addressed
   * as `hangUp` addresses a BYE, held (`a=sendonly`) so the PBX has something to
   * accept. Resolves with the PBX's final status (200 = it reached the PBX and the
   * PBX took it) and acknowledges a 2xx, completing the exchange.
   */
  async reInvite(invite: SipRequest, sdp: string): Promise<number> {
    const cseq = this.nextDialogCseq()
    this.sendInDialog('INVITE', invite, cseq, {
      extra: [`Contact: ${this.contact}`, 'Content-Type: application/sdp'],
      body: sdp,
    })
    for (;;) {
      const response = await this.nextResponse(10_000)
      if (response.status < 200) continue
      if (response.status < 300) this.sendInDialog('ACK', invite, cseq)
      return response.status
    }
  }

  /**
   * Place a call as the volunteer: INVITE `sip:<to>@<domain>` with `sdp` as the
   * offer, answering the PBX's digest challenge, and report what the PBX said.
   * It is the UAC half of what a client does when it dials out, and the one way
   * to put an offer of this test's choosing in front of the PBX's media policy:
   * what the PBX does with an offer is read off the status (200 with an answer,
   * or 488 with no media at all), not off a log line.
   *
   * A 2xx is acknowledged and the call is left up for the caller to `hangUp`.
   */
  async invite(to: string, sdp: string): Promise<InviteOutcome> {
    const callId = `${randomBytes(16).toString('hex')}@llamenos-ua-e2e-out`
    const fromTag = randomBytes(8).toString('hex')
    const target = `sip:${to}@${this.opts.domain}`
    let cseq = 0

    const build = (method: string, requestUri: string, extra: string[], toHeader: string, body: string, routes: string[] = []) =>
      [
        `${method} ${requestUri} SIP/2.0`,
        `Via: SIP/2.0/TLS ${this.socket.localAddress}:${this.socket.localPort};branch=z9hG4bK${randomBytes(8).toString('hex')};rport`,
        ...routes.map((route) => `Route: ${route}`),
        `From: <sip:${this.opts.username}@${this.opts.domain}>;tag=${fromTag}`,
        `To: ${toHeader}`,
        `Call-ID: ${callId}`,
        `CSeq: ${cseq} ${method}`,
        'Max-Forwards: 70',
        ...extra,
        `Content-Length: ${Buffer.byteLength(body)}`,
      ].join('\r\n') + '\r\n\r\n' + body

    const sendInvite = (authorization?: { header: string; value: string }) => {
      cseq += 1
      this.send(
        build(
          'INVITE',
          target,
          [`Contact: ${this.contact}`, 'Content-Type: application/sdp', ...(authorization ? [`${authorization.header}: ${authorization.value}`] : [])],
          `<${target}>`,
          sdp,
        ),
      )
    }
    const finalResponse = async (): Promise<SipResponse> => {
      for (;;) {
        const response = await this.nextResponse(10_000)
        if (response.status >= 200) return response
      }
    }
    // The ACK for a final response that is not a 2xx belongs to the transaction
    // (RFC 3261 §17.1.1.3): same request-URI, same branch rules as a new request here.
    const ackRefusal = (response: SipResponse) => {
      this.send(build('ACK', target, [], response.headers['to'] ?? `<${target}>`, ''))
    }

    sendInvite()
    let response = await finalResponse()
    if (response.status === 401 || response.status === 407) {
      const proxy = response.status === 407
      const challenge = response.headers[proxy ? 'proxy-authenticate' : 'www-authenticate']
      if (!challenge) throw new Error(`${response.status} without a challenge`)
      ackRefusal(response)
      const value = digestAuthorization(
        parseDigestChallenge(challenge.replace(/^Digest\s+/i, '')),
        { username: this.opts.username, password: this.opts.password },
        'INVITE',
        target,
        randomBytes(8).toString('hex'),
      )
      sendInvite({ header: proxy ? 'Proxy-Authorization' : 'Authorization', value })
      response = await finalResponse()
    }

    if (response.status >= 300) {
      ackRefusal(response)
      return { status: response.status, answerSdp: response.body }
    }

    // Answered: ACK it to the callee's Contact over the route set the edge wrote
    // (reversed — a UAC's route set is the Record-Route in reverse order).
    const toHeader = response.headers['to'] ?? `<${target}>`
    const remote = /<([^>]+)>/.exec(response.headers['contact'] ?? '')?.[1] ?? target
    const routes = [...response.recordRoutes].reverse()
    this.send(build('ACK', remote, [], toHeader, '', routes))
    const inviteCseq = cseq
    return {
      status: response.status,
      answerSdp: response.body,
      hangUp: async () => {
        cseq = inviteCseq + 1
        this.send(build('BYE', remote, [], toHeader, '', routes))
        for (;;) {
          const bye = await this.nextResponse(10_000)
          if (bye.status >= 200) return bye.status
        }
      },
    }
  }

  /**
   * A request that claims a dialog nobody made: a fresh Call-ID and tags, a
   * request-URI the sender picked and a Route naming `route`. Resolves with the
   * final status it gets — what the edge does with a request it cannot tie to a
   * dialog it recorded.
   */
  async sendUnknownDialogRequest(method: string, options: { target: string; route: string }): Promise<number> {
    const callId = `${randomBytes(16).toString('hex')}@llamenos-ua-e2e`
    this.send(
      [
        `${method} ${options.target} SIP/2.0`,
        `Via: SIP/2.0/TLS ${this.socket.localAddress}:${this.socket.localPort};branch=z9hG4bK${randomBytes(8).toString('hex')};rport`,
        `Route: ${options.route}`,
        `From: <sip:${this.opts.username}@${this.opts.domain}>;tag=${randomBytes(8).toString('hex')}`,
        `To: <sip:victim@${this.opts.domain}>;tag=${randomBytes(8).toString('hex')}`,
        `Call-ID: ${callId}`,
        `CSeq: 1 ${method}`,
        'Max-Forwards: 70',
        'Content-Length: 0',
        '',
        '',
      ].join('\r\n'),
    )
    for (;;) {
      const response = await this.nextResponse(10_000)
      if (response.status >= 200) return response.status
    }
  }

  private nextDialogCseq(): number {
    this.dialogCseq += 1
    return this.dialogCseq
  }

  /** One request inside the dialog `invite` formed, as the UAS that answered it sends it */
  private sendInDialog(method: string, invite: SipRequest, cseq: number, options: { extra?: string[]; body?: string } = {}): void {
    const callerContact = /<([^>]+)>/.exec(invite.headers['contact'] ?? '')?.[1]
    if (!callerContact) throw new Error(`the INVITE carried no Contact to send a ${method} to`)
    const to = invite.headers['to'] ?? ''
    const body = options.body ?? ''
    const lines = [
      `${method} ${callerContact} SIP/2.0`,
      `Via: SIP/2.0/TLS ${this.socket.localAddress}:${this.socket.localPort};branch=z9hG4bK${randomBytes(8).toString('hex')};rport`,
      ...invite.recordRoutes.map((route) => `Route: ${route}`),
      `From: ${to.includes('tag=') ? to : `${to};tag=${this.toTag}`}`,
      `To: ${invite.headers['from'] ?? ''}`,
      `Call-ID: ${invite.headers['call-id'] ?? ''}`,
      `CSeq: ${cseq} ${method}`,
      'Max-Forwards: 70',
      ...(options.extra ?? []),
      `Content-Length: ${Buffer.byteLength(body)}`,
    ]
    this.send(lines.join('\r\n') + '\r\n\r\n' + body)
  }

  private respond(
    request: SipRequest,
    status: number,
    reason: string,
    options: { extra?: string[]; body?: string } = {},
  ): void {
    const lines = [`SIP/2.0 ${status} ${reason}`]
    // Every Via, in order (RFC 3261 §8.2.6.2): a request that came through the
    // edge carries the edge's Via above the PBX's, and a response that names
    // only the PBX's is not one the edge can match to its transaction — it is
    // dropped, and the PBX hears nothing from a client that answered.
    for (const via of headerValues(request.raw, 'via')) lines.push(`Via: ${via}`)
    for (const [header, name] of [
      ['from', 'From'],
      ['call-id', 'Call-ID'],
      ['cseq', 'CSeq'],
    ] as const) {
      const value = request.headers[header]
      if (value) lines.push(`${name}: ${value}`)
    }
    const to = request.headers['to']
    if (to) lines.push(`To: ${to.includes('tag=') ? to : `${to};tag=${this.toTag}`}`)
    if (request.method === 'INVITE' && status >= 180 && status < 200) lines.push(`Contact: ${this.contact}`)
    lines.push(...(options.extra ?? []))
    const body = options.body ?? ''
    lines.push(`Content-Length: ${Buffer.byteLength(body)}`)
    this.send(lines.join('\r\n') + '\r\n\r\n' + body)
  }

  close(): void {
    this.closed = true
    this.socket.destroy()
  }
}
