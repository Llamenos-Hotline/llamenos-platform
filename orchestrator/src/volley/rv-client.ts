/**
 * Runs INSIDE layer 1: the harness's `rv` command (see rv-bridge.ts).
 *
 *   rv run <argv...>
 *
 * Sends the argv to the daemon over the job's bridge socket and prints what
 * comes back: the command's stdout and stderr, then exits with its status.
 * It is started by `orchestrator/volley/rv` in `/run/rv`, as
 * `bun --no-env-file --config=/dev/null`, so no `.env` or bunfig from the
 * harness's cwd (which may be the worktree) loads. It imports nothing from
 * the repo: it is bound into the sandbox as a single file.
 */
import { connect } from 'node:net'

const SOCKET = '/run/rv/rv.sock'
const [sub, ...argv] = process.argv.slice(2)
if (sub !== 'run' || argv.length === 0) {
  process.stderr.write('usage: rv run <command> [args...]\n  Runs the command on a throwaway copy of the worktree, with no network.\n')
  process.exit(2)
}

const chunks: Buffer[] = []
const sock = connect(SOCKET, () => { sock.write(`${JSON.stringify({ argv })}\n`) })
sock.on('data', (b: Buffer) => { chunks.push(b) })
sock.on('error', (err) => {
  process.stderr.write(`rv: cannot reach the rv bridge: ${err.message}\n`)
  process.exit(125)
})
sock.on('end', () => {
  let r: { code?: unknown; stdout?: unknown; stderr?: unknown; limit?: unknown; error?: unknown }
  try {
    r = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof r
  } catch {
    process.stderr.write('rv: the rv bridge sent no answer\n')
    process.exit(125)
  }
  if (typeof r.error === 'string') {
    process.stderr.write(`rv: refused: ${r.error}\n`)
    process.exit(125)
  }
  if (typeof r.stdout === 'string') process.stdout.write(r.stdout)
  if (typeof r.stderr === 'string') process.stderr.write(r.stderr)
  if (typeof r.limit === 'string') process.stderr.write(`[rv run: stopped by the ${r.limit} limit]\n`)
  const code = typeof r.code === 'number' && Number.isInteger(r.code) ? r.code : 125
  process.exitCode = Math.min(Math.max(code, 0), 255)
})
