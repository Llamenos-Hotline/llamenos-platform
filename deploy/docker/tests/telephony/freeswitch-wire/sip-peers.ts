/**
 * Two minimal SIP user agents over UDP, for the wire harness: the CALLER who dials the
 * hotline and the volunteer's PHONE the bridge rings. Both record every datagram they
 * receive verbatim — that is the evidence: what arrived at the far end of each leg.
 *
 * The phone presents itself as a Yealink and allows UPDATE. That is deliberate: it is the
 * kind of handset FreeSWITCH's display update is written for (mod_sofia sends one as an
 * UPDATE carrying P-Asserted-Identity to a short list of UAs, and as an INFO to another
 * FreeSWITCH), so a PBX with anything to tell it would tell it.
 *
 * Neither is a media endpoint: no RTP is sent or expected.
 */
import { createSocket, type Socket } from 'node:dgram'
import { randomBytes } from 'node:crypto'

/** PCMU silence at 50 packets a second to `host:port`, from a socket bound to `localPort`: enough for FreeSWITCH to see a live leg. */
export class RtpSilence {
  private readonly sock = createSocket('udp4')
  private timer: ReturnType<typeof setInterval> | null = null
  private seq = 0
  private readonly ssrc = randomBytes(4)

  constructor(private readonly localPort: number) {}

  start(host: string, port: number): void {
    if (this.timer) return
    this.sock.bind(this.localPort, '0.0.0.0')
    this.timer = setInterval(() => {
      const pkt = Buffer.alloc(172, 0xff)
      pkt[0] = 0x80
      pkt[1] = 0
      pkt.writeUInt16BE(this.seq & 0xffff, 2)
      pkt.writeUInt32BE((this.seq * 160) >>> 0, 4)
      this.ssrc.copy(pkt, 8)
      this.seq += 1
      this.sock.send(pkt, port, host)
    }, 20)
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    try { this.sock.close() } catch { /* never bound */ }
  }
}

/** The media address a message's SDP names */
function mediaOf(body: string): { host: string; port: number } | null {
  const host = /^c=IN IP4 (\S+)/m.exec(body)?.[1]
  const port = /^m=audio (\d+)/m.exec(body)?.[1]
  return host && port ? { host, port: Number(port) } : null
}

/** One SIP message as it arrived. */
export interface SipMessage {
  /** Request method, or `SIP/2.0 <status>` for a response */
  start: string
  method: string | null
  headers: Record<string, string>
  body: string
  raw: string
}

export function parseSip(raw: string): SipMessage {
  const [head = '', ...rest] = raw.split('\r\n\r\n')
  const [start = '', ...lines] = head.split('\r\n')
  const headers: Record<string, string> = {}
  for (const line of lines) {
    const i = line.indexOf(':')
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] ??= line.slice(i + 1).trim()
  }
  return { start, method: start.startsWith('SIP/2.0') ? null : (start.split(' ')[0] ?? null), headers, body: rest.join('\r\n\r\n'), raw }
}

const ALLOW = 'INVITE, ACK, BYE, CANCEL, OPTIONS, UPDATE, INFO, MESSAGE, REFER, NOTIFY'

export abstract class SipEndpoint {
  /** Every message received, in order of arrival */
  readonly received: SipMessage[] = []
  protected readonly sock: Socket = createSocket('udp4')
  /** Our side of the call's audio: without media FreeSWITCH's bridged legs are idle, which no real call is */
  protected readonly rtp: RtpSilence
  private waiters: Array<{ match: (m: SipMessage) => boolean; resolve: (m: SipMessage) => void }> = []

  constructor(
    protected readonly port: number,
    protected readonly userAgent: string,
    /** This endpoint's address as the PBX sees it */
    protected readonly host: string,
  ) {
    this.rtp = new RtpSilence(port + 1000)
    this.sock.on('message', (buf, rinfo) => {
      const msg = parseSip(buf.toString('utf8'))
      this.received.push(msg)
      for (const w of this.waiters.filter((x) => x.match(msg))) w.resolve(msg)
      this.waiters = this.waiters.filter((x) => !x.match(msg))
      if (msg.method) this.onRequest(msg, rinfo.address, rinfo.port)
    })
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.sock.bind(this.port, '0.0.0.0', resolve))
  }
  close(): void {
    this.rtp.stop()
    this.sock.close()
  }

  /** Resolves with the first message (already received or yet to come) that matches */
  waitFor(match: (m: SipMessage) => boolean, what: string, timeoutMs = 15_000): Promise<SipMessage> {
    const seen = this.received.find(match)
    if (seen) return Promise.resolve(seen)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs)
      this.waiters.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m) } })
    })
  }

  protected abstract onRequest(msg: SipMessage, address: string, port: number): void

  protected send(text: string, address: string, port: number): void {
    this.sock.send(text, port, address)
  }

  /** A 200 that echoes the request's dialog headers, with an SDP answer when there is an offer */
  protected ok(req: SipMessage, address: string, port: number, extra = ''): void {
    const vias = req.raw.match(/^Via:.*$/gim)?.join('\r\n') ?? ''
    const to = req.headers.to ?? ''
    const sdp = req.body.includes('v=0')
      ? `v=0\r\no=- 1 1 IN IP4 ${this.host}\r\ns=-\r\nc=IN IP4 ${this.host}\r\nt=0 0\r\nm=audio ${this.port + 1000} RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\na=sendrecv\r\n`
      : ''
    this.send(
      `SIP/2.0 200 OK\r\n${vias}\r\nFrom: ${req.headers.from}\r\nTo: ${to.includes('tag=') ? to : `${to};tag=${randomBytes(4).toString('hex')}`}\r\n` +
        `Call-ID: ${req.headers['call-id']}\r\nCSeq: ${req.headers.cseq}\r\nUser-Agent: ${this.userAgent}\r\nAllow: ${ALLOW}\r\n` +
        `Contact: <sip:${this.host}:${this.port}>\r\n${extra}${sdp ? 'Content-Type: application/sdp\r\n' : ''}Content-Length: ${sdp.length}\r\n\r\n${sdp}`,
      address,
      port,
    )
  }
}

/** The volunteer's phone: answers every INVITE and says 200 to anything else, and remembers all of it */
export class Phone extends SipEndpoint {
  protected onRequest(msg: SipMessage, address: string, port: number): void {
    if (msg.method !== 'ACK') this.ok(msg, address, port)
    const media = msg.method === 'INVITE' ? mediaOf(msg.body) : null
    if (media) this.rtp.start(media.host, media.port)
  }
  /** Requests received, with the response noise filtered out */
  requests(): SipMessage[] {
    return this.received.filter((m) => m.method !== null)
  }
}

/** A volunteer's phone that rings until told to pick up, so a leg can be seen while it is still ringing */
export class RingingPhone extends Phone {
  private readonly ringing = new Map<string, { invite: SipMessage; address: string; port: number }>()

  protected override onRequest(msg: SipMessage, address: string, port: number): void {
    const callId = msg.headers['call-id'] ?? ''
    if (msg.method === 'INVITE' && !msg.headers.to?.includes('tag=')) {
      // One tag for the 180 and the eventual 200: they are one dialog.
      msg.headers.to = `${msg.headers.to};tag=${this.ringing.get(callId)?.invite.headers.to?.split(';tag=')[1] ?? randomBytes(4).toString('hex')}`
      this.ringing.set(callId, { invite: msg, address, port })
      this.provisional(msg, '180 Ringing', address, port)
      return
    }
    const held = msg.method === 'CANCEL' ? this.ringing.get(callId) : undefined
    super.onRequest(msg, address, port)
    if (held) {
      this.ringing.delete(callId)
      this.provisional(held.invite, '487 Request Terminated', held.address, held.port)
    }
  }

  /** Pick up the call `invite` is ringing for */
  answer(invite: SipMessage): void {
    const held = this.ringing.get(invite.headers['call-id'] ?? '')
    if (!held) throw new Error(`nothing is ringing for ${invite.start}`)
    this.ringing.delete(invite.headers['call-id'] ?? '')
    super.onRequest(held.invite, held.address, held.port)
  }

  private provisional(req: SipMessage, status: string, address: string, port: number): void {
    const vias = req.raw.match(/^Via:.*$/gim)?.join('\r\n') ?? ''
    this.send(
      `SIP/2.0 ${status}\r\n${vias}\r\nFrom: ${req.headers.from}\r\nTo: ${req.headers.to}\r\nCall-ID: ${req.headers['call-id']}\r\n` +
        `CSeq: ${req.headers.cseq}\r\nContact: <sip:${this.host}:${this.port}>\r\nContent-Length: 0\r\n\r\n`,
      address,
      port,
    )
  }
}

/** The caller: dials the hotline, takes the 200 and ACKs it, and answers whatever the PBX sends in the dialog */
export class Caller extends SipEndpoint {
  private callId = ''
  private fromTag = randomBytes(4).toString('hex')
  private to = ''
  private target: { address: string; port: number } | null = null
  private cseq = 1

  protected onRequest(msg: SipMessage, address: string, port: number): void {
    if (msg.method === 'ACK') return
    this.ok(msg, address, port)
  }

  /** INVITE the hotline. Resolves when the PBX has answered and the ACK has gone back. */
  async dial(opts: { pbxHost: string; pbxPort: number; number: string; callerNumber: string; callerName: string }): Promise<void> {
    this.callId = `${randomBytes(8).toString('hex')}@harness`
    this.target = { address: opts.pbxHost, port: opts.pbxPort }
    const sdp = `v=0\r\no=- 1 1 IN IP4 ${this.host}\r\ns=-\r\nc=IN IP4 ${this.host}\r\nt=0 0\r\nm=audio ${this.port + 1000} RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n`
    this.send(
      `INVITE sip:${opts.number}@${opts.pbxHost}:${opts.pbxPort} SIP/2.0\r\nVia: SIP/2.0/UDP ${this.host}:${this.port};branch=z9hG4bK${randomBytes(4).toString('hex')};rport\r\n` +
        `Max-Forwards: 70\r\nFrom: "${opts.callerName}" <sip:${opts.callerNumber}@${this.host}>;tag=${this.fromTag}\r\nTo: <sip:${opts.number}@${opts.pbxHost}:${opts.pbxPort}>\r\n` +
        `Call-ID: ${this.callId}\r\nCSeq: ${this.cseq} INVITE\r\nContact: <sip:${opts.callerNumber}@${this.host}:${this.port}>\r\nUser-Agent: ${this.userAgent}\r\n` +
        `Allow: ${ALLOW}\r\nContent-Type: application/sdp\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`,
      opts.pbxHost,
      opts.pbxPort,
    )
    const answered = await this.waitFor((m) => m.start === 'SIP/2.0 200 OK' && m.headers['call-id'] === this.callId, 'the PBX to answer the caller')
    this.to = answered.headers.to ?? ''
    const media = mediaOf(answered.body)
    if (media) this.rtp.start(media.host, media.port)
    const contact = /<([^>]+)>/.exec(answered.headers.contact ?? '')?.[1] ?? `sip:${opts.number}@${opts.pbxHost}:${opts.pbxPort}`
    this.send(
      `ACK ${contact} SIP/2.0\r\nVia: SIP/2.0/UDP ${this.host}:${this.port};branch=z9hG4bK${randomBytes(4).toString('hex')};rport\r\nMax-Forwards: 70\r\n` +
        `From: "${opts.callerName}" <sip:${opts.callerNumber}@${this.host}>;tag=${this.fromTag}\r\nTo: ${this.to}\r\nCall-ID: ${this.callId}\r\nCSeq: ${this.cseq} ACK\r\nContent-Length: 0\r\n\r\n`,
      this.target.address,
      this.target.port,
    )
  }

  /** Hang up (best effort — the PBX may have torn the call down already) */
  bye(callerName: string, callerNumber: string): void {
    if (!this.target || !this.to) return
    this.cseq += 1
    this.send(
      `BYE sip:${this.target.address}:${this.target.port} SIP/2.0\r\nVia: SIP/2.0/UDP ${this.host}:${this.port};branch=z9hG4bK${randomBytes(4).toString('hex')};rport\r\nMax-Forwards: 70\r\n` +
        `From: "${callerName}" <sip:${callerNumber}@${this.host}>;tag=${this.fromTag}\r\nTo: ${this.to}\r\nCall-ID: ${this.callId}\r\nCSeq: ${this.cseq} BYE\r\nContent-Length: 0\r\n\r\n`,
      this.target.address,
      this.target.port,
    )
  }
}
