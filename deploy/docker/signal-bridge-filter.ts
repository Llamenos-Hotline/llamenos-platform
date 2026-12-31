/**
 * The allowlist between the app server and the Signal bridge (signal-cli) (#4281).
 *
 * The app and the notifier share one Signal account on one bridge, and the bridge's
 * API has no authentication. Anyone who reaches it can list its contacts, look up
 * which number is behind a username, or link a new device to the account. So the
 * bridge is on a network the app is not on, and this proxy is the only thing on both.
 * The notifier reaches the bridge directly; it does not come through here.
 *
 * Every request not in ROUTES gets 404, and every body is parsed and written again from
 * the fields named here. Bodies are why this is not a Caddy config: Caddy can pass a
 * JSON body on or replace it with a fixed one, but not parse it. Matching the text
 * instead would not hold, because the bridge's JSON parser ignores the case of field
 * names and takes the last of a repeated one.
 *
 * Adding a route or a field: add it here, and to deploy/docker/tests/signal-bridge-filter.test.ts,
 * which fails when apps/worker starts making a bridge call neither one mentions. First
 * check that nothing it lets back can say which phone number belongs to which username.
 *
 * One file and no dependencies: it is mounted into the pinned Bun image as is, by
 * docker-compose.yml, docker-compose.dev.yml and the Ansible llamenos-signal role.
 */
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'

/** A body to forward (null: none), or the status to answer with and forward nothing. */
export type Decision = { forward: string | null } | { answer: number }

export interface Route {
  method: 'GET' | 'POST'
  /**
   * Matches the request line as it was sent (still percent-encoded, with its query), not
   * a decoded path, so an encoded slash, a `..`, a trailing slash or an extra query
   * string matches nothing. A phone number is `%2B` and digits, as the app sends it.
   */
  uri: RegExp
  /** The most bytes a body may have. A longer one gets 413 before any of it is read. */
  maxBody: number
  body: (raw: string) => Decision
  /** What the caller gets back besides the status. Default: nothing. */
  reply?: (status: number, body: string) => string
}

type Json = Record<string, unknown>

const REFUSED: Decision = { answer: 400 }
/** The bridge counts 200 and 201 as delivered, and never delivers a message twice. */
const DROPPED: Decision = { answer: 200 }

function parseObject(raw: string): Json | null {
  try {
    const value: unknown = JSON.parse(raw)
    return isObject(value) ? value : null
  } catch {
    return null
  }
}
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const isOptional = (value: unknown, type: 'string' | 'boolean'): boolean => value === undefined || typeof value === type
const isTimestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const pick = (value: Json, keys: string[]): Json => Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, value[key]]))
const onlyHas = (value: Json, keys: string[]): boolean => Object.keys(value).every((key) => keys.includes(key))

/** The app sends no body here. The bridge would accept one: a registration PIN, `delete_account`. */
const NO_BODY = { maxBody: 0, body: (): Decision => ({ forward: null }) }

export function registerBody(raw: string): Decision {
  const body = parseObject(raw)
  if (!body || !onlyHas(body, ['use_voice', 'captcha'])) return REFUSED
  if (!isOptional(body.use_voice, 'boolean') || !isOptional(body.captcha, 'string')) return REFUSED
  return { forward: JSON.stringify(body) }
}

/**
 * `data:<type>;base64,<data>`, with no parameter but the codec of a recording. The bridge
 * writes the attachment to a file named by a `filename` parameter, in any of the ways
 * MIME can spell one, and starts the data at the LAST `base64,`: hence nothing but
 * base64 after the first.
 */
function isPlainAttachment(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const comma = value.indexOf(',')
  return /^data:[\w.+-]+\/[\w.+-]+(; ?codecs="?[\w.-]+"?)?;base64,$/.test(value.slice(0, comma + 1))
    && !/[^A-Za-z0-9+/=]/.test(value.slice(comma + 1))
}

/** A message to one recipient. The bridge's other options (mentions, quotes, edits, ...) are refused. */
export function sendBody(raw: string): Decision {
  const body = parseObject(raw)
  if (!body || !onlyHas(body, ['number', 'recipients', 'message', 'base64_attachments'])) return REFUSED
  const { number, recipients, message, base64_attachments: attachments } = body
  if (typeof number !== 'string' || !isOptional(message, 'string')) return REFUSED
  if (!Array.isArray(recipients) || recipients.length !== 1 || typeof recipients[0] !== 'string') return REFUSED
  if (attachments !== undefined && !(Array.isArray(attachments) && attachments.every(isPlainAttachment))) return REFUSED
  return { forward: JSON.stringify({ number, recipients, message, base64_attachments: attachments }) }
}

/**
 * The bridge's reply to a send lists the username, number and account ID of a recipient
 * it could not deliver to, and its error text names them. The app reads the timestamp.
 */
export function sendReply(status: number, body: string): string {
  const timestamp = status < 300 ? parseObject(body)?.timestamp : undefined
  return /^\d+$/.test(String(timestamp)) ? JSON.stringify({ timestamp }) : ''
}

/**
 * A received message, rebuilt from what SignalAdapter reads. Only two things go on:
 *
 * - A receipt, without any field that says whose it is. Receipts come back for the
 *   notifier's messages too, and for anything the app sends to a username, and the bridge
 *   puts the reader's number and account ID on them.
 * - A message somebody wrote or attached a file to, with who sent it: the app needs that to
 *   answer. Signal uses the same `dataMessage` for what a phone sends by itself or for a
 *   tap, so having one is not enough: see `content`.
 *
 * Everything else is dropped, whatever it is, because it would tell the app who is there
 * without that person having written to the hotline: typing, reactions, calls, edits,
 * stories, sync messages, messages the bridge could not decrypt.
 */
export function webhookBody(raw: string): Decision {
  const notification = parseObject(raw)
  if (notification?.jsonrpc !== '2.0' || notification.method !== 'receive') return REFUSED
  const { params } = notification
  if (!isObject(params)) return REFUSED
  const { account, envelope } = params
  // Without an envelope signal-cli is reporting an error of its own.
  if (envelope === undefined || envelope === null) return DROPPED
  if (!isObject(envelope) || !isTimestamp(envelope.timestamp) || !isOptional(account, 'string')) return REFUSED
  const { timestamp, source, sourceNumber, sourceUuid, sourceName, sourceDevice, receiptMessage: receipt, dataMessage } = envelope
  const deliver = (kept: Json): Decision => ({
    forward: JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: { account, envelope: { timestamp, ...kept } } }),
  })

  if (receipt !== undefined && receipt !== null) {
    if (!isObject(receipt)) return REFUSED
    const { when, isDelivery, isRead, isViewed, timestamps } = receipt
    if (!isTimestamp(when) || ![isDelivery, isRead, isViewed].every((flag) => typeof flag === 'boolean')) return REFUSED
    if (!Array.isArray(timestamps) || !timestamps.every(isTimestamp)) return REFUSED
    return deliver({ receiptMessage: { when, isDelivery, isRead, isViewed, timestamps } })
  }
  const written = isObject(dataMessage) ? content(dataMessage) : null
  return written ? deliver({ source, sourceNumber, sourceUuid, sourceName, sourceDevice, dataMessage: written }) : DROPPED
}

/**
 * What a person wrote or attached, or null when there is neither text nor a file: a changed
 * timer, a deleted message, a new profile key, a group change, a reaction, a vote, a pin.
 * A sticker, poll, payment or contact card on its own is null too: the app reads none of
 * them, so it would show an empty message.
 *
 * Not passed on with a message: quotes, mentions and shared contacts, which name other people.
 */
function content({ timestamp, message, attachments, groupInfo }: Json): Json | null {
  const text = typeof message === 'string' && message.trim() !== '' ? message : null
  const files = (Array.isArray(attachments) ? attachments : [])
    .filter((file): file is Json => isObject(file) && typeof file.id === 'string' && file.id !== '')
    .map((file) => pick(file, ['contentType', 'id', 'size']))
  if (text === null && files.length === 0) return null
  return {
    timestamp,
    message: text,
    attachments: files.length > 0 ? files : undefined,
    groupInfo: isObject(groupInfo) ? pick(groupInfo, ['groupId', 'type']) : undefined,
  }
}

const KIB = 1024
const MIB = 1024 * KIB
/** Room for a 20 MB attachment as base64. Handling one takes about ten times its size in memory. */
export const MAX_SEND = 28 * MIB
/** A received message has the IDs of its attachments, not the files, and Signal's longest text is 64 KiB. */
export const MAX_WEBHOOK = MIB
/** Bodies over this are handled one at a time, in each direction. The others wait unread, so they take no memory. */
export const LARGE_BODY = 256 * KIB
const MAX_REPLY = MIB
/** For the whole exchange. The app gives up after 10 seconds; the bridge waits for ever, and receives nothing else meanwhile. */
const TIMEOUT_MS = 30_000

const NUMBER = '%2B[1-9][0-9]{4,14}'
const whole = (_status: number, body: string): string => body

export const ROUTES: { appToBridge: Route[]; bridgeToApp: Route[] } = {
  appToBridge: [
    { method: 'GET', uri: /^\/v1\/about$/, ...NO_BODY, reply: whole },
    { method: 'POST', uri: /^\/v2\/send$/, maxBody: MAX_SEND, body: sendBody, reply: sendReply },
    { method: 'POST', uri: new RegExp(`^/v1/register/${NUMBER}$`), maxBody: 64 * KIB, body: registerBody, reply: whole },
    { method: 'POST', uri: new RegExp(`^/v1/register/${NUMBER}/verify/([0-9]{3,8}|[0-9]{3}-[0-9]{3})$`), ...NO_BODY, reply: whole },
    { method: 'POST', uri: new RegExp(`^/v1/unregister/${NUMBER}$`), ...NO_BODY, reply: whole },
  ],
  bridgeToApp: [
    { method: 'POST', uri: /^\/api\/messaging\/signal\/webhook(\?hub=[0-9a-z][0-9a-z-]{0,63})?$/, maxBody: MAX_WEBHOOK, body: webhookBody },
  ],
}

/** The whole body. Throws once it is over `max`. */
async function read(message: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of message as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > max) throw new Error('too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** `work`, or a rejection as soon as `signal` aborts. */
function until<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    work.then(resolve, reject)
    if (signal.aborted) reject(signal.reason)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

/** Resolves when every earlier caller has called what it got, or rejects when `signal` aborts. */
function oneAtATime(): (signal: AbortSignal) => Promise<() => void> {
  let last = Promise.resolve()
  return async (signal) => {
    const before = last
    let done = () => {}
    const mine = new Promise<void>((resolve) => { done = resolve })
    last = before.then(() => mine)
    try {
      await until(signal, before)
    } catch (err) {
      done()
      throw err
    }
    return done
  }
}

/** One request on a connection of its own: no redirect followed, no retry, nothing of the caller's but `headers`. */
function forward(signal: AbortSignal, upstream: string, method: string, path: string, headers: Record<string, string>, body: string | null): Promise<{ status: number; type: string; body: string }> {
  const [hostname, port] = upstream.split(':')
  const payload = Buffer.from(body ?? '')
  return until(signal, new Promise((resolve, reject) => {
    const sent = request({ hostname, port, method, path, signal, agent: false, headers: { ...headers, 'Content-Length': String(payload.length) } }, (answer) => {
      read(answer, MAX_REPLY).then(
        (text) => resolve({ status: answer.statusCode ?? 502, type: answer.headers['content-type'] ?? 'text/plain', body: text }),
        (err) => { sent.destroy(); reject(err) },
      )
    })
    sent.on('error', reject)
    sent.end(payload)
  }))
}

interface Side {
  routes: Route[]
  upstream: string
  timeoutMs: number
  largeTurn: ReturnType<typeof oneAtATime>
}

async function handle({ routes, upstream, timeoutMs, largeTurn }: Side, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const answer = (status: number, text = '', type = 'text/plain') => {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(text) })
    res.end(text)
  }
  const uri = req.url ?? ''
  const route = routes.find((r) => r.method === req.method && r.uri.test(uri))
  if (!route) return answer(404, 'Not allowed by the Signal bridge filter')
  // The app and the bridge both say how long a body is, so its size is judged unread.
  if (req.headers['transfer-encoding'] !== undefined) return answer(411)
  const length = Number(req.headers['content-length'] ?? 0)
  if (!(length <= route.maxBody)) return answer(413)

  // Stops the work when the caller leaves (`close`; harmless once answered) or time is up.
  const stop = new AbortController()
  const { signal } = stop
  res.on('close', () => stop.abort(new Error('the caller left')))
  const timer = setTimeout(() => stop.abort(new Error('timed out')), timeoutMs)
  let done = () => {}
  try {
    const large = length > LARGE_BODY
    if (large) done = await largeTurn(signal)
    const raw = await until(signal, read(req, route.maxBody))
    // The caller may have left while this waited, and taken the message as not sent. Bun says
    // so only just after the unread body has been read, so give it the time to.
    if (large) await until(signal, new Promise((resolve) => setTimeout(resolve, 50)))
    const decision = route.body(raw)
    if ('answer' in decision) {
      // The path and body can name people, so neither is logged.
      if (decision.answer >= 400) console.error(`refused a ${route.method} body (${decision.answer})`)
      return answer(decision.answer)
    }
    const headers: Record<string, string> = {}
    if (decision.forward !== null) headers['Content-Type'] = 'application/json'
    // The app's bridge key, or the webhook secret from the URL the bridge posts to.
    if (req.headers.authorization) headers.Authorization = req.headers.authorization
    const reply = await forward(signal, upstream, route.method, uri, headers, decision.forward)
    const text = route.reply?.(reply.status, reply.body) ?? ''
    return answer(reply.status, text, text === '' ? undefined : reply.type)
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException
    console.error(`no answer from ${upstream}: ${signal.aborted ? (signal.reason as Error).message : code ?? message}`)
    // A caller still sending would fill memory with a body nobody wants.
    if (!req.complete) res.destroy()
    else if (!res.destroyed) answer(signal.aborted ? 504 : 502)
  } finally {
    clearTimeout(timer)
    done()
  }
}

export const filter = (routes: Route[], upstream: string, timeoutMs = TIMEOUT_MS) => {
  const side: Side = { routes, upstream, timeoutMs, largeTurn: oneAtATime() }
  return createServer((req, res) => void handle(side, req, res))
}

if (import.meta.main) {
  filter(ROUTES.appToBridge, 'signal-cli:8080').listen(8080, '0.0.0.0')
  filter(ROUTES.bridgeToApp, process.env.SIGNAL_WEBHOOK_UPSTREAM ?? 'app:3000').listen(8081, '0.0.0.0')
  // Container health check. Loopback only, and independent of the bridge being up.
  createServer((_req, res) => res.writeHead(204).end()).listen(8082, '127.0.0.1')
  // PID 1 has no default signal handling, so without this a stop waits for the kill.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0))
}
