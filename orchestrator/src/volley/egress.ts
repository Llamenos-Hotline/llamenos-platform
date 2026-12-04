/**
 * Layer 1's only way out (ruling R33). The harness runs with no network of
 * its own (`--unshare-net`), so nothing on the host is reachable from inside:
 * not loopback services, not abstract unix sockets (they are per network
 * namespace, so sharing the host's would expose X11, adb, databases). The
 * daemon serves one CONNECT proxy per job on a unix socket that layer 1 binds
 * in; a forwarder inside the namespace relays `127.0.0.1:FORWARDER_PORT` to it
 * and the engine gets `HTTPS_PROXY`.
 *
 * The proxy allows `CONNECT <host>:443` only, and only to the hosts the
 * engine's allowlist names (`orchestrator/volley/egress.json`, read from
 * main). It resolves an allowed name once, refuses it if ANY address is
 * loopback, private, link-local or otherwise special-use, and connects to the
 * address it checked (no second lookup to race). Everything else is refused,
 * logged and the connection destroyed. It never speaks plain HTTP, so it
 * cannot be turned into a request forger for internal services.
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { lstatSync } from 'node:fs'
import { chmod } from 'node:fs/promises'
import { BlockList, connect, createServer, isIP, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { z } from 'zod'
import { VOLLEY_ENGINES, type VolleyEngine } from './roster.js'

/** The port the in-namespace forwarder listens on; each job has its own namespace. */
export const FORWARDER_PORT = 3128
/** A CONNECT head larger than this is refused. */
const MAX_HEAD_BYTES = 8192

const Hostname = z.string().regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'a lowercase DNS name')
const EgressConfigSchema = z.strictObject(
  Object.fromEntries(VOLLEY_ENGINES.map((e) => [e, z.array(Hostname)])) as Record<VolleyEngine, z.ZodArray<typeof Hostname>>,
)
export type EgressAllowlist = Readonly<Record<VolleyEngine, readonly string[]>>

/** Validates `orchestrator/volley/egress.json`. Every engine must be listed, even with no hosts. */
export function loadEgressAllowlist(raw: unknown): EgressAllowlist {
  return EgressConfigSchema.parse(raw)
}

/**
 * Refused destinations: every block in the IANA IPv4 and IPv6 Special-Purpose
 * Address Registries (checked 2026-12-03), refused whole even where a block
 * is marked globally reachable, plus multicast, reserved (240/4), the
 * deprecated site-local and IPv4-compatible (::/96) IPv6 blocks.
 */
const SPECIAL_USE = (() => {
  const b = new BlockList()
  for (const [net, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24],
    ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
    ['224.0.0.0', 4], ['240.0.0.0', 4],
  ] as const) b.addSubnet(net, bits, 'ipv4')
  for (const [net, bits] of [
    ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['100:0:0:1::', 64], ['2001::', 23],
    ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3fff::', 20], ['5f00::', 16],
    ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  ] as const) b.addSubnet(net, bits, 'ipv6')
  return b
})()

/** True when `address` (an IP literal) is loopback, private, link-local or otherwise special-use. */
export function isSpecialUseAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return true
  // IPv4-mapped IPv6 (either spelling): refused outright rather than unwrapped.
  if (family === 6 && address.toLowerCase().startsWith('::ffff:')) return true
  return SPECIAL_USE.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

export interface EgressEvent { decision: 'allow' | 'deny'; target: string; reason?: string }
export interface EgressProxy { socketPath: string; close: () => Promise<void> }
export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>

export interface EgressOptions {
  /**
   * Created by the proxy (it must not exist yet). Its directory must be
   * private to this user (no group or other bits), so the socket is never
   * reachable by anyone else, even before its own mode is set.
   */
  socketPath: string
  allow: readonly string[]
  log: (e: EgressEvent) => void
  /** Concurrent client connections (default 32); Node closes each one accepted beyond that at once. */
  maxConnections?: number
  /** A client must finish its CONNECT head within this (default 10 s). */
  headTimeoutMs?: number
  /** A tunnel idle (no bytes either way) this long is closed (default 300 s). */
  idleTimeoutMs?: number
  /** Name resolution; tests inject one. Default: the system resolver, every address. */
  lookup?: Lookup
}

const systemLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true })

/** Why `head` (a CONNECT request head) is refused, or the target host when it is allowed. */
export function judgeConnect(head: string, allow: readonly string[]): { host: string } | { reason: string } {
  const line = head.split('\r\n', 1)[0] ?? ''
  const m = /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]$/.exec(line)
  if (m === null) return { reason: 'not a CONNECT request' }
  const [, host = '', port = ''] = m
  if (port !== '443') return { reason: `port ${port} is not 443` }
  if (!allow.includes(host)) return { reason: `host ${host} is not on the allowlist` }
  return { host }
}

/**
 * Throws unless `socketPath` does not exist yet and its directory is a
 * private (no group or other bits) directory owned by this user, so a socket
 * created there is never reachable by anyone else, even before its own mode
 * is set. `what` prefixes the error. Shared with the rv-run bridge.
 */
export function assertFreshPrivateSocketPath(what: string, socketPath: string): void {
  let exists = true
  try { lstatSync(socketPath) } catch { exists = false }
  if (exists) throw new Error(`${what}: socket path already exists: ${socketPath}`)
  const dir = lstatSync(dirname(socketPath))
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid?.()) {
    throw new Error(`${what}: the socket's directory must be a private (0700) directory owned by this user: ${dirname(socketPath)}`)
  }
}

export async function startEgressProxy(opts: EgressOptions): Promise<EgressProxy> {
  assertFreshPrivateSocketPath('egress', opts.socketPath)
  const lookup = opts.lookup ?? systemLookup
  const headTimeoutMs = opts.headTimeoutMs ?? 10_000
  const idleTimeoutMs = opts.idleTimeoutMs ?? 300_000
  const open = new Set<Socket>()
  const server = createServer({ allowHalfOpen: false }, (client) => {
    open.add(client)
    client.on('close', () => open.delete(client))
    client.on('error', () => client.destroy())
    let head = Buffer.alloc(0)
    let denied = false
    const deny = (target: string, reason: string): void => {
      if (denied) return
      denied = true
      opts.log({ decision: 'deny', target, reason })
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n', () => client.destroy())
      client.setTimeout(1000, () => client.destroy())
    }
    client.setTimeout(headTimeoutMs, () => { deny('', 'no CONNECT head in time') })
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) {
        if (head.length > MAX_HEAD_BYTES) { client.off('data', onData); deny('', 'CONNECT head too large') }
        return
      }
      client.off('data', onData)
      client.pause()
      const text = head.subarray(0, end).toString('latin1')
      const rest = head.subarray(end + 4)
      const target = (text.split('\r\n', 1)[0] ?? '').slice(0, 300)
      const verdict = judgeConnect(text, opts.allow)
      if ('reason' in verdict) { deny(target, verdict.reason); return }
      void lookup(verdict.host).then((addrs) => {
        const special = addrs.filter((a) => isSpecialUseAddress(a.address))
        const first = addrs[0]
        if (first === undefined) { deny(target, `${verdict.host} did not resolve`); return }
        if (special.length > 0) { deny(target, `${verdict.host} resolves to special-use ${special.map((a) => a.address).join(', ')}`); return }
        // The client may have gone, or timed out, while the name resolved.
        if (denied || client.destroyed) return
        tunnel(client, target, first.address, rest)
      }, (err: unknown) => { deny(target, `lookup: ${err instanceof Error ? err.message : String(err)}`) })
    }
    client.on('data', onData)
  })
  const tunnel = (client: Socket, target: string, address: string, rest: Buffer): void => {
    // The checked address, never the name: no second lookup can swap it.
    client.setTimeout(0)
    const upstream = connect({ host: address, port: 443, allowHalfOpen: false })
    open.add(upstream)
    upstream.on('close', () => { open.delete(upstream); client.destroy() })
    // Aborts a connect still in flight, too.
    client.on('close', () => upstream.destroy())
    upstream.once('error', (err) => {
      if (upstream.connecting) {
        opts.log({ decision: 'deny', target, reason: `upstream ${address}: ${err.message}` })
        client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n', () => client.destroy())
      }
      upstream.destroy()
    })
    upstream.once('connect', () => {
      if (client.destroyed) { upstream.destroy(); return }
      opts.log({ decision: 'allow', target, reason: `via ${address}` })
      client.setTimeout(idleTimeoutMs, () => { client.destroy() })
      upstream.setTimeout(idleTimeoutMs, () => { upstream.destroy() })
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (rest.length > 0) upstream.write(rest)
      client.pipe(upstream)
      upstream.pipe(client)
      client.resume()
    })
  }
  server.maxConnections = opts.maxConnections ?? 32
  await new Promise<void>((res, rej) => {
    server.once('error', rej)
    server.listen(opts.socketPath, () => { server.off('error', rej); res() })
  })
  await chmod(opts.socketPath, 0o600)
  return {
    socketPath: opts.socketPath,
    close: () => new Promise<void>((res) => {
      for (const s of open) s.destroy()
      server.close(() => { res() })
    }),
  }
}
