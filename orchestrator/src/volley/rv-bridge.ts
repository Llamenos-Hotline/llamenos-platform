/**
 * The daemon side of `rv run` (ruling R31): the harness's only way to run
 * code. Layer 1 has no shell grant but `rv run <argv...>`; that command
 * (`orchestrator/volley/rv`, then `rv-client.ts`) sends its argv over a
 * per-job unix socket bound into layer 1, and this listener runs it with
 * `rvRun` in layer 2, against a throwaway copy of THIS job's worktree only.
 * The worktree is fixed when the bridge starts; nothing in a request can name
 * another path.
 *
 * Protocol: one request per connection, one JSON line each way.
 *   -> {"argv": ["bun", "test"]}
 *   <- {"code": 0, "stdout": "...", "stderr": "...", "limit"?: "memory"|"wall"|"cpu"}
 *   <- {"error": "..."}            (refused, or the run could not start)
 *
 * Limits: one run at a time per job (a second is refused, not queued), the
 * argv capped in count and size, a request head that must arrive in time,
 * `RunLimits` on the run itself (its wall clock under claude's Bash
 * timeout), and each output stream truncated, with a marker, to
 * `RV_BRIDGE_OUTPUT_MAX_BYTES`. A run whose caller disconnects, or that is
 * still going when the bridge closes (the job ended), is killed at once, so
 * it neither holds the job's slot nor burns CPU into the next job.
 */
import { chmod } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { z } from 'zod'
import { assertFreshPrivateSocketPath } from './egress.js'
import { DEFAULT_RV_LIMITS, rvRun, type RunLimits, type RvResult, type Toolchain } from './sandbox.js'

/** At most this many argv entries, each at most `RV_ARG_MAX_BYTES`. */
export const RV_ARGV_MAX = 256
export const RV_ARG_MAX_BYTES = 8192
/** A request line larger than this is refused unread. */
export const RV_REQUEST_MAX_BYTES = 64 * 1024
/** Each of stdout and stderr is cut to this before it goes back to the harness. */
export const RV_BRIDGE_OUTPUT_MAX_BYTES = 128 * 1024

const Request = z.strictObject({
  argv: z.array(z.string().min(1).max(RV_ARG_MAX_BYTES).refine((a) => !a.includes('\0'), 'no NUL bytes'))
    .min(1).max(RV_ARGV_MAX),
})

export type RvBridgeEvent =
  | { kind: 'run'; argv: string[]; code: number; limit?: RvResult['limit']; ms: number }
  | { kind: 'refused'; reason: string }
  | { kind: 'error'; argv: string[]; message: string }
  | { kind: 'cancelled'; argv: string[]; why: 'client-gone' | 'bridge-closed' }

export interface RvBridgeOptions {
  /** Created by the bridge; its directory must be private (see `assertFreshPrivateSocketPath`). */
  socketPath: string
  /** This job's worktree: every run gets a fresh copy of it. */
  worktree: string
  limits?: RunLimits
  toolchains?: readonly Toolchain[]
  log?: (e: RvBridgeEvent) => void
  /** The request line must arrive within this (default 10 s). */
  requestTimeoutMs?: number
  /** Runs one command; tests inject one. Default: `rvRun`. */
  run?: (argv: string[], worktree: string, limits: RunLimits, toolchains: readonly Toolchain[], signal: AbortSignal) => Promise<RvResult>
}

export interface RvBridge { socketPath: string; close: () => Promise<void> }

/** `s` cut to `max` UTF-8 bytes, with a marker naming how much was dropped. */
export function capOutput(s: string, max = RV_BRIDGE_OUTPUT_MAX_BYTES): string {
  const b = Buffer.from(s, 'utf8')
  if (b.length <= max) return s
  return `${b.subarray(0, max).toString('utf8')}\n[rv run: output truncated, ${b.length - max} more bytes dropped]\n`
}

export async function startRvBridge(opts: RvBridgeOptions): Promise<RvBridge> {
  assertFreshPrivateSocketPath('rv bridge', opts.socketPath)
  const run = opts.run ?? rvRun
  const limits = opts.limits ?? DEFAULT_RV_LIMITS
  const toolchains = opts.toolchains ?? []
  const log = opts.log ?? (() => undefined)
  const timeoutMs = opts.requestTimeoutMs ?? 10_000
  let busy = false
  const open = new Set<Socket>()
  /** In-flight runs: their cancel and their settling. */
  const inflight = new Map<AbortController, { argv: string[]; settled: Promise<unknown> }>()

  const reply = (s: Socket, body: object): void => {
    if (!s.destroyed) s.end(`${JSON.stringify(body)}\n`)
  }
  const refuse = (s: Socket, reason: string): void => {
    log({ kind: 'refused', reason })
    reply(s, { error: reason })
  }

  const server = createServer({ allowHalfOpen: true }, (s) => {
    open.add(s)
    s.on('close', () => open.delete(s))
    s.on('error', () => s.destroy())
    s.setTimeout(timeoutMs, () => { refuse(s, 'no request in time'); s.destroy() })
    let buf = Buffer.alloc(0)
    let handled = false
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk])
      const nl = buf.indexOf('\n')
      if (nl < 0 && buf.length <= RV_REQUEST_MAX_BYTES) return
      s.off('data', onData)
      handled = true
      if (nl < 0 || nl > RV_REQUEST_MAX_BYTES) { refuse(s, `request larger than ${RV_REQUEST_MAX_BYTES} bytes`); return }
      handle(s, buf.subarray(0, nl).toString('utf8'))
    }
    s.on('data', onData)
    s.on('end', () => { if (!handled) refuse(s, 'connection closed before a full request') })
  })

  const handle = (s: Socket, line: string): void => {
    let parsed: z.infer<typeof Request>
    try {
      const r = Request.safeParse(JSON.parse(line))
      if (!r.success) { refuse(s, `bad request: ${z.prettifyError(r.error)}`); return }
      parsed = r.data
    } catch {
      refuse(s, 'bad request: not JSON')
      return
    }
    if (busy) { refuse(s, 'another rv run is still running for this job; run one command at a time'); return }
    busy = true
    // The run's own wall clock bounds it; the connection waits for it.
    s.setTimeout(0)
    const started = Date.now()
    const cancel = new AbortController()
    const onGone = (): void => {
      if (cancel.signal.aborted) return
      log({ kind: 'cancelled', argv: parsed.argv, why: 'client-gone' })
      cancel.abort()
    }
    // A half-close counts: the rv client never ends its side while it waits.
    s.once('close', onGone)
    s.once('end', onGone)
    const settled = run(parsed.argv, opts.worktree, limits, toolchains, cancel.signal).then((r) => {
      log({ kind: 'run', argv: parsed.argv, code: r.code, ...(r.limit === undefined ? {} : { limit: r.limit }), ms: Date.now() - started })
      reply(s, { code: r.code, stdout: capOutput(r.stdout), stderr: capOutput(r.stderr), ...(r.limit === undefined ? {} : { limit: r.limit }) })
    }, (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      log({ kind: 'error', argv: parsed.argv, message })
      reply(s, { error: message })
    }).finally(() => {
      s.off('close', onGone)
      s.off('end', onGone)
      inflight.delete(cancel)
      busy = false
    })
    inflight.set(cancel, { argv: parsed.argv, settled })
  }

  server.maxConnections = 4
  await new Promise<void>((res, rej) => {
    server.once('error', rej)
    server.listen(opts.socketPath, () => { server.off('error', rej); res() })
  })
  await chmod(opts.socketPath, 0o600)
  return {
    socketPath: opts.socketPath,
    close: async () => {
      const runs = [...inflight]
      for (const [cancel, { argv }] of runs) {
        if (!cancel.signal.aborted) {
          log({ kind: 'cancelled', argv, why: 'bridge-closed' })
          cancel.abort()
        }
      }
      await Promise.allSettled(runs.map(([, r]) => r.settled))
      for (const s of open) s.destroy()
      await new Promise<void>((res) => { server.close(() => { res() }) })
    },
  }
}
