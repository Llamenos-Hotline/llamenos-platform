import {
  closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync,
} from 'node:fs'
import { dirname } from 'node:path'

export const LOCK_WAIT_MS = 120_000
const LOCK_POLL_MS = 100

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function readPid(file: string): number {
  try { return Number.parseInt(readFileSync(file, 'utf8').trim(), 10) } catch { return Number.NaN }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (e) {
    return e instanceof Error && 'code' in e && (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function acquirePidLock(file: string, waitMs: number): (() => void) | { heldByPid: number } {
  mkdirSync(dirname(file), { recursive: true })
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const fd = openSync(file, 'wx')
      writeSync(fd, String(process.pid))
      closeSync(fd)
      return () => { if (readPid(file) === process.pid) rmSync(file, { force: true }) }
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && (e as NodeJS.ErrnoException).code === 'EEXIST')) throw e
    }
    const holder = readPid(file)
    if (!Number.isFinite(holder) || !pidAlive(holder)) {
      try { renameSync(file, `${file}.stale.${process.pid}`); rmSync(`${file}.stale.${process.pid}`, { force: true }) } catch { /* lost the race — retry */ }
      continue
    }
    if (Date.now() >= deadline) return { heldByPid: holder }
    sleepSync(LOCK_POLL_MS)
  }
}
