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
const noBody = (raw: string): Decision => (raw === '' ? { forward: null } : { answer: 413 })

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
 * A received message, rebuilt from what SignalAdapter reads.
 *
 * Receipts come back for the notifier's messages too, and for anything the app sends to a
 * username. The bridge puts the reader's number and account ID on them, so a receipt goes
 * on without any field that says whose it is.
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
  const { timestamp, source, sourceNumber, sourceUuid, sourceName, sourceDevice } = envelope
  const deliver = (kept: Json): Decision => ({
    forward: JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: { account, envelope: { timestamp, ...kept } } }),
  })

  // The app shows who is typing or reacted by account ID, or by number when that is all there is.
  const sender = sourceUuid ?? source
  const { receiptMessage: receipt, typingMessage: typing, dataMessage } = envelope
  if (receipt !== undefined && receipt !== null) {
    if (!isObject(receipt)) return REFUSED
    const { when, isDelivery, isRead, isViewed, timestamps } = receipt
    if (!isTimestamp(when) || ![isDelivery, isRead, isViewed].every((flag) => typeof flag === 'boolean')) return REFUSED
    if (!Array.isArray(timestamps) || !timestamps.every(isTimestamp)) return REFUSED
    return deliver({ receiptMessage: { when, isDelivery, isRead, isViewed, timestamps } })
  }
  if (typing !== undefined && typing !== null) {
    if (!isObject(typing) || typeof typing.action !== 'string' || !isTimestamp(typing.timestamp)) return REFUSED
    return deliver({ source: sender, typingMessage: { action: typing.action, timestamp: typing.timestamp } })
  }
  if (dataMessage !== undefined && dataMessage !== null) {
    if (!isObject(dataMessage)) return REFUSED
    const { timestamp: sentAt, message, attachments, groupInfo, reaction } = dataMessage
    if (isObject(reaction)) {
      // Signal names the author of the message reacted to by number when it knows it, and that
      // can be the sender or another group member. Only the account's own number is passed on.
      const targetAuthor = reaction.targetAuthor === account ? account : reaction.targetAuthorUuid
      return deliver({
        source: sender,
        dataMessage: { timestamp: sentAt, reaction: { ...pick(reaction, ['emoji', 'targetSentTimestamp', 'isRemove']), targetAuthor } },
      })
    }
    // Not passed on: quotes, mentions and shared contacts, which name other people.
    return deliver({
      source, sourceNumber, sourceUuid, sourceName, sourceDevice,
      dataMessage: {
        timestamp: sentAt,
        message,
        attachments: Array.isArray(attachments) ? attachments.filter(isObject).map((a) => pick(a, ['contentType', 'id', 'size'])) : undefined,
        groupInfo: isObject(groupInfo) ? pick(groupInfo, ['groupId', 'type']) : undefined,
      },
    })
  }
  // Calls, edits, stories, sync messages: the app would acknowledge them and do nothing.
  return DROPPED
}

const NUMBER = '%2B[1-9][0-9]{4,14}'
const whole = (_status: number, body: string): string => body

export const ROUTES: { appToBridge: Route[]; bridgeToApp: Route[] } = {
  appToBridge: [
    { method: 'GET', uri: /^\/v1\/about$/, body: noBody, reply: whole },
    { method: 'POST', uri: /^\/v2\/send$/, body: sendBody, reply: sendReply },
    { method: 'POST', uri: new RegExp(`^/v1/register/${NUMBER}$`), body: registerBody, reply: whole },
    { method: 'POST', uri: new RegExp(`^/v1/register/${NUMBER}/verify/([0-9]{3,8}|[0-9]{3}-[0-9]{3})$`), body: noBody, reply: whole },
    { method: 'POST', uri: new RegExp(`^/v1/unregister/${NUMBER}$`), body: noBody, reply: whole },
  ],
  bridgeToApp: [
    { method: 'POST', uri: /^\/api\/messaging\/signal\/webhook(\?hub=[0-9a-z][0-9a-z-]{0,63})?$/, body: webhookBody },
  ],
}

/** Room for a 20 MB attachment as base64. Handling one takes about ten times its size in memory. */
export const MAX_BODY = 28 * 1024 * 1024

/** The whole body, or null once it is over `MAX_BODY`. */
async function read(message: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of message as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** One request on a connection of its own: no redirect followed, no retry, nothing of the caller's but `headers`. */
function forward(upstream: string, method: string, path: string, headers: Record<string, string>, body: string | null): Promise<{ status: number; type: string; body: string }> {
  const [hostname, port] = upstream.split(':')
  const payload = Buffer.from(body ?? '')
  return new Promise((resolve, reject) => {
    const sent = request({ hostname, port, method, path, agent: false, headers: { ...headers, 'Content-Length': String(payload.length) } }, (answer) => {
      read(answer).then(
        (text) => (text === null ? reject(new Error('reply too large')) : resolve({ status: answer.statusCode ?? 502, type: answer.headers['content-type'] ?? 'text/plain', body: text })),
        reject,
      )
    })
    sent.on('error', reject)
    sent.end(payload)
  })
}

async function handle(routes: Route[], upstream: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const answer = (status: number, text = '', type = 'text/plain') => {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(text) })
    res.end(text)
  }
  const uri = req.url ?? ''
  const route = routes.find((r) => r.method === req.method && r.uri.test(uri))
  if (!route) return answer(404, 'Not allowed by the Signal bridge filter')
  const raw = await read(req)
  if (raw === null) return answer(413)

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
  try {
    const reply = await forward(upstream, route.method, uri, headers, decision.forward)
    const text = route.reply?.(reply.status, reply.body) ?? ''
    return answer(reply.status, text, text === '' ? undefined : reply.type)
  } catch (err) {
    console.error(`${upstream} did not answer: ${(err as NodeJS.ErrnoException).code ?? 'error'}`)
    return answer(502)
  }
}

export const filter = (routes: Route[], upstream: string) =>
  createServer((req, res) => {
    handle(routes, upstream, req, res).catch(() => {
      // The caller went away while sending.
      res.destroy()
    })
  })

if (import.meta.main) {
  filter(ROUTES.appToBridge, 'signal-cli:8080').listen(8080, '0.0.0.0')
  filter(ROUTES.bridgeToApp, process.env.SIGNAL_WEBHOOK_UPSTREAM ?? 'app:3000').listen(8081, '0.0.0.0')
  // Container health check. Loopback only, and independent of the bridge being up.
  createServer((_req, res) => res.writeHead(204).end()).listen(8082, '127.0.0.1')
  // PID 1 has no default signal handling, so without this a stop waits for the kill.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0))
}
