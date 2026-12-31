/**
 * What signal-bridge-filter does with a body that is too large, a caller that leaves and a
 * bridge that never answers (#4281). The bridge posts received messages one at a time and
 * waits for each without a limit, so a request held here for ever would stop it receiving.
 *
 * The filter runs under Bun, as deployed, not in this process: when a connection closes and
 * whether an unread body is buffered are up to the runtime's HTTP server.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { LARGE_BODY, MAX_SEND, MAX_WEBHOOK } from '../signal-bridge-filter'

const FILTER = join(__dirname, '../signal-bridge-filter.ts')
const TIMEOUT_MS = 3_000
const HOOK = '/api/messaging/signal/webhook'
const REGISTER = '/v1/register/%2B15551234567'

/** Stands in for both the app and the bridge: holds each request until the test answers it. */
interface Arrived { path: string; bytes: number; reply: () => void; left: Promise<void> }
const arrivals: Arrived[] = []
let wake = () => {}
const upstream: Server = createServer((req, res) => {
  let bytes = 0
  req.on('data', (chunk: Buffer) => { bytes += chunk.length })
  req.on('end', () => {
    const left = new Promise<void>((resolve) => { res.on('close', () => { if (!res.writableFinished) resolve() }) })
    arrivals.push({ path: req.url ?? '', bytes, reply: () => res.writeHead(200).end('{}'), left })
    wake()
  })
})
async function arrival(): Promise<Arrived> {
  while (arrivals.length === 0) await new Promise<void>((resolve) => { wake = resolve })
  return arrivals.shift() as Arrived
}

let child: ChildProcess
const ports = { toBridge: 0, toApp: 0 }

beforeAll(async () => {
  await once(upstream.listen(0, '127.0.0.1'), 'listening')
  const to = `127.0.0.1:${(upstream.address() as AddressInfo).port}`
  child = spawn('bun', ['-e', `
    const { filter, ROUTES } = await import(${JSON.stringify(FILTER)})
    const open = (routes) => new Promise((resolve) => { const s = filter(routes, ${JSON.stringify(to)}, ${TIMEOUT_MS}).listen(0, '127.0.0.1', () => resolve(s.address().port)) })
    console.log(JSON.stringify({ toBridge: await open(ROUTES.appToBridge), toApp: await open(ROUTES.bridgeToApp) }))
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  if (!child.stdout) throw new Error('no stdout')
  const [line] = await once(createInterface({ input: child.stdout }), 'line') as [string]
  Object.assign(ports, JSON.parse(line))
})
afterAll(() => {
  child.kill()
  upstream.closeAllConnections()
  upstream.close()
})

/** Sends a head and whatever is given of the body, and leaves the connection open. */
function open(port: number, path: string, headers: string[], body = ''): { socket: Socket; status: Promise<number | 'closed'> } {
  const socket = connect(port, '127.0.0.1')
  socket.write(`POST ${path} HTTP/1.1\r\nHost: x\r\n${headers.join('\r\n')}\r\n\r\n${body}`)
  const status = new Promise<number | 'closed'>((resolve) => {
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1')
      const found = /^HTTP\/1\.1 (\d+)/.exec(text)
      if (found) resolve(Number(found[1]))
    })
    socket.on('error', () => resolve('closed'))
    socket.on('close', () => resolve('closed'))
  })
  return { socket, status }
}
const post = (port: number, path: string, body: string) => open(port, path, [`Content-Length: ${Buffer.byteLength(body)}`], body)
const send = (length: number) => {
  const empty = JSON.stringify({ number: '+15551234567', recipients: ['+15550001111'], message: '' })
  return empty.replace('"message":""', `"message":"${'m'.repeat(length - empty.length)}"`)
}
const SMALL = send(200)
const LARGE = send(LARGE_BODY + 1)

describe('a body over the limit is refused before it is sent', () => {
  // None of the body is sent, so an answer means none of it was waited for.
  it.each([
    ['a send', 'toBridge', '/v2/send', MAX_SEND],
    ['a registration', 'toBridge', REGISTER, 64 * 1024],
    ['a body where there may be none', 'toBridge', '/v1/unregister/%2B15551234567', 0],
    ['a received message', 'toApp', HOOK, MAX_WEBHOOK],
  ] as const)('%s', async (_label, side, path, max) => {
    const { socket, status } = open(ports[side], path, [`Content-Length: ${max + 1}`])
    expect(await status).toBe(413)
    socket.destroy()
  })

  it('a body of unstated length', async () => {
    const { socket, status } = open(ports.toBridge, '/v2/send', ['Transfer-Encoding: chunked'])
    expect(await status).toBe(411)
    socket.destroy()
  })

  it('a send of exactly the limit goes through', async () => {
    const { status } = post(ports.toBridge, '/v2/send', send(MAX_SEND))
    const at = await arrival()
    expect(at.bytes).toBe(MAX_SEND)
    at.reply()
    expect(await status).toBe(200)
  })
})

describe('a request does not outlive its caller or its time', () => {
  it('the caller leaves: the bridge sees the request end', async () => {
    const { socket } = post(ports.toBridge, '/v2/send', SMALL)
    const at = await arrival()
    socket.destroy()
    await at.left
  })

  it('the bridge does not answer: 504, and the bridge sees the request end', async () => {
    const { status } = post(ports.toBridge, '/v2/send', SMALL)
    const at = await arrival()
    expect(await status).toBe(504)
    await at.left
  })

  it('the caller stops sending half way: it is cut off', async () => {
    expect(await open(ports.toBridge, '/v2/send', ['Content-Length: 100'], '{').status).toBe('closed')
  })
})

describe('large bodies are handled one at a time', () => {
  it('a second one waits for the first, and a small one does not', async () => {
    const first = post(ports.toBridge, '/v2/send', LARGE)
    const one = await arrival()
    const second = post(ports.toBridge, '/v2/send', LARGE)
    const small = post(ports.toBridge, '/v2/send', SMALL)
    // The small one was sent last and is the only one to arrive.
    const next = await arrival()
    expect([one.bytes, next.bytes]).toEqual([LARGE.length, SMALL.length])
    next.reply()
    expect(await small.status).toBe(200)
    expect(arrivals).toEqual([])
    one.reply()
    expect(await first.status).toBe(200)
    const two = await arrival()
    expect(two.bytes).toBe(LARGE.length)
    two.reply()
    expect(await second.status).toBe(200)
  })

  it('one whose caller leaves, before or during its turn, does not block the next', async () => {
    const first = post(ports.toBridge, '/v2/send', LARGE)
    const one = await arrival()
    const waiting = post(ports.toBridge, '/v2/send', LARGE)
    // A small one that arrives after it shows that it has reached the filter, and waits there.
    await new Promise<void>((resolve) => { waiting.socket.write('', () => resolve()) })
    const small = post(ports.toBridge, '/v2/send', SMALL)
    const after = await arrival()
    after.reply()
    expect(await small.status).toBe(200)
    waiting.socket.destroy()
    const last = post(ports.toBridge, '/v2/send', LARGE)
    first.socket.destroy()
    await one.left
    const next = await arrival()
    next.reply()
    expect(await last.status).toBe(200)
    expect(arrivals).toEqual([])
  })
})
