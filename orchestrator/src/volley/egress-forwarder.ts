/**
 * Runs INSIDE layer 1, as its first process (see sandbox.ts and egress.ts).
 *
 *   bun --no-env-file --config=/dev/null egress-forwarder.ts \
 *     <port> <unix-socket> <engine-cwd> <ENV,KEYS> -- <engine> [args...]
 *
 * Listens on 127.0.0.1:<port> in the job's own network namespace and relays
 * every connection, byte for byte, to the daemon's egress proxy on
 * <unix-socket>; the proxy decides what is allowed. Once listening it runs the
 * engine in <engine-cwd> (the neutral cwd, never the worktree) with inherited stdio and exits with the engine's
 * status. The engine's env is built from the named keys only (the ones bwrap
 * set), never the forwarder's whole `process.env`. bun itself is started in
 * a fixed directory with no `.env` and no bunfig, so nothing from the PR's
 * worktree loads into this process. It imports nothing from the repo: it is
 * bound into the sandbox as a single file.
 */
import { spawn } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { constants } from 'node:os'

const [portArg, socketPath, cwd, keysArg, sep, cmd, ...args] = process.argv.slice(2)
const port = Number(portArg)
if (!Number.isSafeInteger(port) || port <= 0 || socketPath === undefined || cwd === undefined || keysArg === undefined
  || sep !== '--' || cmd === undefined) {
  process.stderr.write('usage: egress-forwarder <port> <unix-socket> <cwd> <ENV,KEYS> -- <cmd> [args...]\n')
  process.exit(2)
}
const env: Record<string, string> = {}
for (const k of keysArg.split(',')) {
  const v = process.env[k]
  if (k !== '' && v !== undefined) env[k] = v
}

const server = createServer((client) => {
  const upstream = connect(socketPath)
  client.on('error', () => upstream.destroy())
  upstream.on('error', () => client.destroy())
  client.on('close', () => upstream.destroy())
  upstream.on('close', () => client.destroy())
  client.pipe(upstream)
  upstream.pipe(client)
})

server.listen(port, '127.0.0.1', () => {
  const child = spawn(cmd, args, { cwd, env, stdio: 'inherit' })
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => child.kill(sig))
  child.on('error', (err) => {
    process.stderr.write(`egress-forwarder: ${err.message}\n`)
    process.exit(127)
  })
  child.on('exit', (code, signal) => {
    process.exit(code ?? 128 + (signal === null ? 0 : constants.signals[signal]))
  })
})
