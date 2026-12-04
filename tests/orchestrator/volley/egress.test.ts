import * as fs from 'node:fs'
import { statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertScratchPath } from './scratch-guard.js'
import { isSpecialUseAddress, judgeConnect, loadEgressAllowlist, startEgressProxy, type EgressEvent, type EgressOptions } from '../../../orchestrator/src/volley/egress.js'

// Every write and delete stays under tmpdir(), which must not be the real home.
assertScratchPath(tmpdir())
const rmSync = (p: string, o?: fs.RmOptions): void => { fs.rmSync(assertScratchPath(p), o) }
const writeFileSync = (p: string, data: string): void => { fs.writeFileSync(assertScratchPath(p), data) }
const chmodSync = (p: string, mode: number): void => { fs.chmodSync(assertScratchPath(p), mode) }
const mkdtempSync = (prefix: string): string => assertScratchPath(fs.mkdtempSync(assertScratchPath(prefix)))

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

describe('judgeConnect', () => {
  const allow = ['api.anthropic.com']
  it('allows CONNECT to an allowlisted host on 443', () => {
    expect(judgeConnect('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443', allow)).toEqual({ host: 'api.anthropic.com' })
  })
  it.each([
    ['another host', 'CONNECT example.com:443 HTTP/1.1', /allowlist/],
    ['another port', 'CONNECT api.anthropic.com:22 HTTP/1.1', /port 22/],
    ['a suffix trick', 'CONNECT api.anthropic.com.evil.test:443 HTTP/1.1', /allowlist/],
    ['a case variant', 'CONNECT API.anthropic.com:443 HTTP/1.1', /allowlist/],
    ['an IP literal', 'CONNECT 127.0.0.1:443 HTTP/1.1', /allowlist/],
    ['plain HTTP', 'GET http://api.anthropic.com/ HTTP/1.1', /not a CONNECT/],
    ['userinfo', 'CONNECT user@api.anthropic.com:443 HTTP/1.1', /allowlist/],
  ])('refuses %s', (_n, head, why) => {
    expect(judgeConnect(head, allow)).toEqual({ reason: expect.stringMatching(why) })
  })
})

describe('isSpecialUseAddress', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1',
    '2001:db8::1', '2002:7f00:1::', 'ff02::1', '::8.8.8.8', '::808:808', '3fff::1', '5f00::1', '2620:4f:8000::1',
    '100:0:0:1::1', '192.31.196.1', '192.52.193.1', '192.175.48.1', '240.0.0.1', 'not-an-ip'])('refuses %s', (a) => {
    expect(isSpecialUseAddress(a)).toBe(true)
  })
  it.each(['160.79.104.10', '8.8.8.8', '2607:6bc0::10'])('allows the public address %s', (a) => {
    expect(isSpecialUseAddress(a)).toBe(false)
  })
})

describe('loadEgressAllowlist', () => {
  it('needs every engine and lowercase DNS names only', () => {
    expect(() => loadEgressAllowlist({ claude: [], codex: [], kimi: [] })).toThrow()
    expect(() => loadEgressAllowlist({ claude: ['API.x.com'], codex: [], kimi: [], opencode: [] })).toThrow()
    expect(() => loadEgressAllowlist({ claude: ['10.0.0.1'], codex: [], kimi: [], opencode: [] })).toThrow()
    expect(() => loadEgressAllowlist({ claude: [], codex: [], kimi: [], opencode: [], extra: [] })).toThrow()
  })
})

describe('startEgressProxy', () => {
  async function proxy(allow: string[], extra: Partial<EgressOptions> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'rv-egress-'))
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
    const events: EgressEvent[] = []
    const socketPath = join(dir, 'egress.sock')
    const p = await startEgressProxy({ socketPath, allow, log: (e) => events.push(e), ...extra })
    cleanups.push(() => p.close())
    const send = (data: string): Promise<string> => new Promise((res) => {
      const s = connect(socketPath)
      let out = ''
      s.on('data', (b: Buffer) => { out += b.toString() })
      s.on('close', () => { res(out) })
      s.on('error', () => { res(out) })
      s.write(data)
    })
    return { socketPath, events, send }
  }

  it('creates its socket owner-only and refuses an existing path', async () => {
    const { socketPath } = await proxy([])
    expect(statSync(socketPath).mode & 0o777).toBe(0o600)
    const dir = mkdtempSync(join(tmpdir(), 'rv-egress-'))
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
    writeFileSync(join(dir, 'taken'), '')
    await expect(startEgressProxy({ socketPath: join(dir, 'taken'), allow: [], log: () => undefined })).rejects.toThrow(/already exists/)
  })

  it('refuses a socket directory others can reach', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rv-egress-'))
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
    chmodSync(dir, 0o755)
    await expect(startEgressProxy({ socketPath: join(dir, 's'), allow: [], log: () => undefined })).rejects.toThrow(/private \(0700\)/)
  })

  it('refuses an allowlisted name that resolves to a special-use address, and never connects', async () => {
    const lookedUp: string[] = []
    const { send, events } = await proxy(['api.anthropic.com'], {
      lookup: (h) => { lookedUp.push(h); return Promise.resolve([{ address: '160.79.104.10', family: 4 }, { address: '127.0.0.1', family: 4 }]) },
    })
    expect(await send('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n')).toMatch(/^HTTP\/1\.1 403 /)
    expect(lookedUp).toEqual(['api.anthropic.com'])
    expect(events).toEqual([{ decision: 'deny', target: 'CONNECT api.anthropic.com:443 HTTP/1.1', reason: 'api.anthropic.com resolves to special-use 127.0.0.1' }])
  })

  it('caps concurrent connections', async () => {
    const { socketPath, send } = await proxy([], { maxConnections: 1, headTimeoutMs: 2000 })
    const idle = connect(socketPath)
    cleanups.push(() => { idle.destroy() })
    await new Promise<void>((res) => idle.once('connect', () => { res() }))
    await new Promise((res) => setTimeout(res, 50))
    expect(await send('CONNECT x.test:443 HTTP/1.1\r\n\r\n')).toBe('')
  })

  it('never tunnels for a client that left, or timed out, while the name resolved', async () => {
    let release = (): void => undefined
    const gate = new Promise<void>((res) => { release = res })
    const { socketPath, events } = await proxy(['api.anthropic.com'], {
      headTimeoutMs: 100,
      lookup: async () => { await gate; return [{ address: '8.8.8.8', family: 4 }] },
    })
    const s = connect(socketPath)
    s.resume()
    s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n')
    await new Promise<void>((res) => s.once('close', () => { res() }))
    release()
    await new Promise((res) => setTimeout(res, 200))
    expect(events).toEqual([{ decision: 'deny', target: '', reason: 'no CONNECT head in time' }])
  })

  it('drops a client that never sends its head', async () => {
    const { socketPath, events } = await proxy([], { headTimeoutMs: 100 })
    const s = connect(socketPath)
    s.resume()
    await new Promise<void>((res) => s.once('close', () => { res() }))
    expect(events).toEqual([{ decision: 'deny', target: '', reason: 'no CONNECT head in time' }])
  })

  it('answers 403 and logs a refused CONNECT, without resolving the name', async () => {
    const lookedUp: string[] = []
    const { send, events } = await proxy(['api.anthropic.com'], { lookup: (h) => { lookedUp.push(h); return Promise.resolve([]) } })
    expect(await send('CONNECT internal.invalid:443 HTTP/1.1\r\n\r\n')).toMatch(/^HTTP\/1\.1 403 /)
    expect(lookedUp).toEqual([])
    expect(events).toEqual([{ decision: 'deny', target: 'CONNECT internal.invalid:443 HTTP/1.1', reason: 'host internal.invalid is not on the allowlist' }])
  })

  it('refuses plain HTTP and an oversized head', async () => {
    const { send, events } = await proxy(['api.anthropic.com'])
    expect(await send('GET http://127.0.0.1:5432/ HTTP/1.1\r\n\r\n')).toMatch(/^HTTP\/1\.1 403 /)
    expect(await send(`CONNECT api.anthropic.com:443 HTTP/1.1\r\nX: ${'a'.repeat(9000)}`)).toMatch(/^HTTP\/1\.1 403 /)
    expect(events.map((e) => e.reason)).toEqual(['not a CONNECT request', 'CONNECT head too large'])
  })
})
