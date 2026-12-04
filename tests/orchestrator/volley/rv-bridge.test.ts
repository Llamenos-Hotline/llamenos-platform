import * as fs from 'node:fs'
import { realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertScratchPath } from './scratch-guard.js'
import {
  RV_ARGV_MAX, RV_BRIDGE_OUTPUT_MAX_BYTES, RV_REQUEST_MAX_BYTES, capOutput, startRvBridge, type RvBridgeEvent, type RvBridgeOptions,
} from '../../../orchestrator/src/volley/rv-bridge.js'
import type { RvResult } from '../../../orchestrator/src/volley/sandbox.js'

assertScratchPath(tmpdir())

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

function privateDir(): string {
  const d = realpathSync(fs.mkdtempSync(assertScratchPath(join(tmpdir(), 'rv-bridge-'))))
  fs.chmodSync(d, 0o700)
  cleanups.push(() => { fs.rmSync(assertScratchPath(d), { recursive: true, force: true }) })
  return d
}

type Run = NonNullable<RvBridgeOptions['run']>
async function bridge(run: Run, over: Partial<RvBridgeOptions> = {}) {
  const dir = privateDir()
  const events: RvBridgeEvent[] = []
  const calls: { argv: string[]; worktree: string }[] = []
  const b = await startRvBridge({
    socketPath: join(dir, 'rv.sock'), worktree: '/job/worktree', log: (e) => events.push(e),
    run: (argv, worktree, limits, tc, signal) => { calls.push({ argv, worktree }); return run(argv, worktree, limits, tc, signal) },
    ...over,
  })
  cleanups.push(() => b.close())
  return { b, events, calls }
}

/** Sends `raw` (a request line, or anything) and returns the parsed reply. */
function send(socketPath: string, raw: string | Buffer, opts: { end?: boolean } = {}): Promise<Record<string, unknown>> {
  return new Promise((res, rej) => {
    const s = connect(socketPath, () => { s.write(raw); if (opts.end === true) s.end() })
    const chunks: Buffer[] = []
    s.on('data', (b: Buffer) => chunks.push(b))
    s.on('error', rej)
    s.on('close', () => {
      try { res(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) } catch (e) { rej(e as Error) }
    })
  })
}
const request = (argv: unknown): string => `${JSON.stringify({ argv })}\n`
const ok = (stdout = '', code = 0): Promise<RvResult> => Promise.resolve({ code, stdout, stderr: '' })

describe('rv bridge', () => {
  it('runs the argv on THIS job\'s worktree and returns code, stdout, stderr and the limit', async () => {
    const { b, calls, events } = await bridge(() => Promise.resolve({ code: 3, stdout: 'out\n', stderr: 'err\n', limit: 'wall' }))
    expect(await send(b.socketPath, request(['bun', 'test']))).toEqual({ code: 3, stdout: 'out\n', stderr: 'err\n', limit: 'wall' })
    expect(calls).toEqual([{ argv: ['bun', 'test'], worktree: '/job/worktree' }])
    expect(events).toContainEqual(expect.objectContaining({ kind: 'run', argv: ['bun', 'test'], code: 3, limit: 'wall' }))
  })

  it('makes its socket 0600 and refuses a socket dir others can reach', async () => {
    const { b } = await bridge(() => ok())
    expect(fs.statSync(b.socketPath).mode & 0o777).toBe(0o600)
    const open = privateDir()
    fs.chmodSync(open, 0o755)
    await expect(startRvBridge({ socketPath: join(open, 'rv.sock'), worktree: '/w' })).rejects.toThrow(/private \(0700\)/)
  })

  it.each([
    ['an empty argv', request([])],
    ['a non-string argument', request(['ls', 3])],
    ['an empty argument', request(['ls', ''])],
    ['a NUL byte', request(['ls', 'a\0b'])],
    [`more than ${RV_ARGV_MAX} arguments`, request(Array.from({ length: RV_ARGV_MAX + 1 }, () => 'x'))],
    ['an extra field (no cwd or env can be named)', `${JSON.stringify({ argv: ['ls'], cwd: '/' })}\n`],
    ['not JSON', 'rm -rf /\n'],
  ])('FIXTURE: refuses %s and runs nothing', async (_n, raw) => {
    const { b, calls } = await bridge(() => ok())
    const r = await send(b.socketPath, raw)
    expect(r['error']).toMatch(/bad request/)
    expect(calls).toEqual([])
  })

  it('FIXTURE: refuses an oversized request, and one cut off before its newline', async () => {
    const { b, calls } = await bridge(() => ok())
    expect((await send(b.socketPath, Buffer.alloc(RV_REQUEST_MAX_BYTES + 10, 'a')))['error']).toMatch(/larger than/)
    expect((await send(b.socketPath, '{"argv":["ls"]', { end: true }))['error']).toMatch(/closed before/)
    expect(calls).toEqual([])
  })

  it('runs one command at a time per job: a second, concurrent run is refused', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((res) => { release = res })
    const { b, calls } = await bridge(async () => { await gate; return { code: 0, stdout: 'first', stderr: '' } })
    const first = send(b.socketPath, request(['sleep', '1']))
    await new Promise((res) => setTimeout(res, 50))
    expect((await send(b.socketPath, request(['ls'])))['error']).toMatch(/one command at a time/)
    release()
    expect((await first)['stdout']).toBe('first')
    expect((await send(b.socketPath, request(['ls'])))['code']).toBe(0)
    expect(calls.map((c) => c.argv[0])).toEqual(['sleep', 'ls'])
  })

  it('truncates each output stream with a marker', async () => {
    const big = 'x'.repeat(RV_BRIDGE_OUTPUT_MAX_BYTES + 500)
    const { b } = await bridge(() => Promise.resolve({ code: 0, stdout: big, stderr: 'small' }))
    const r = await send(b.socketPath, request(['cat']))
    expect(r['stdout']).toBe(capOutput(big))
    expect(String(r['stdout'])).toMatch(/\[rv run: output truncated, 500 more bytes dropped\]\n$/)
    expect(r['stderr']).toBe('small')
  })

  it('returns a run that cannot start as an error, and frees the slot', async () => {
    let n = 0
    const { b, events } = await bridge(() => (n++ === 0 ? Promise.reject(new Error('refusing worktree with symlink(s) leaving it: keys')) : ok('again')))
    expect((await send(b.socketPath, request(['true'])))['error']).toMatch(/symlink/)
    expect(events).toContainEqual(expect.objectContaining({ kind: 'error' }))
    expect((await send(b.socketPath, request(['true'])))['stdout']).toBe('again')
  })

  it('times out a client that never sends a request', async () => {
    const { b, calls } = await bridge(() => ok(), { requestTimeoutMs: 100 })
    const r = await new Promise<string>((res) => {
      const s = connect(b.socketPath)
      let out = ''
      s.on('data', (d: Buffer) => { out += d.toString() })
      s.on('close', () => { res(out) })
    })
    expect(r).toMatch(/no request in time/)
    expect(calls).toEqual([])
  })

  /** A run that only ends when it is cancelled, reporting how. */
  const untilCancelled: Run = (_a, _w, _l, _t, signal) => new Promise((res) => {
    signal.addEventListener('abort', () => { res({ code: 137, stdout: '', stderr: '', limit: 'cancelled' }) }, { once: true })
  })

  it('kills an in-flight run when its client disconnects, and frees the slot', async () => {
    const { b, events } = await bridge(untilCancelled)
    const s = connect(b.socketPath, () => { s.write(request(['sleep', '900'])) })
    await new Promise((res) => setTimeout(res, 50))
    s.destroy()
    await new Promise((res) => setTimeout(res, 50))
    expect(events).toContainEqual({ kind: 'cancelled', argv: ['sleep', '900'], why: 'client-gone' })
    // The slot is free again: a new run is not refused as concurrent.
    const second = send(b.socketPath, request(['true']))
    await new Promise((res) => setTimeout(res, 50))
    await b.close()
    expect((await second.catch(() => ({ error: 'closed' })))['error'] ?? '').not.toMatch(/one command at a time/)
  })

  it('kills an in-flight run when the bridge closes (the job ended)', async () => {
    const { b, events } = await bridge(untilCancelled)
    const pending = send(b.socketPath, request(['bun', 'test'])).catch(() => ({}))
    await new Promise((res) => setTimeout(res, 50))
    await b.close()
    await pending
    expect(events).toContainEqual({ kind: 'cancelled', argv: ['bun', 'test'], why: 'bridge-closed' })
    expect(events.some((e) => e.kind === 'run' && e.limit === 'cancelled')).toBe(true)
  })
})
