/**
 * A pool gives its connections back when it goes idle or its process dies (#3251)
 * — real PostgreSQL, Bun-native driver.
 *
 * MUST run under `bun test`, NOT vitest (openDatabase wraps Bun's SQL client):
 *   bun run test:worker:integration-bun -- apps/worker/__tests__/integration-bun/pool-idle-reclaim.test.ts
 *
 * Every worktree's dev server and tests share one dev PostgreSQL and its
 * max_connections=100. With no idle timeout a pool held PG_POOL_SIZE connections
 * for its process's whole life, and dev servers orphaned by workers killed on wall
 * clock held theirs for hours — 20 of the 100 belonged to a worker two hours dead.
 *
 * Each pool under test runs in a child process (helpers/pool-holder.ts) connected
 * with its own application_name, so the counts below see that pool and nothing
 * else on the instance.
 */
import { describe, it, expect, afterAll, afterEach, beforeEach } from 'bun:test'
import { SQL, type Subprocess } from 'bun'
import { join } from 'node:path'
import { DEV_IDLE_TIMEOUT_SECONDS, databaseOptionsFromEnv } from '../../db'
import { requireDatabaseUrl } from '../helpers/database-url'

const DATABASE_URL = requireDatabaseUrl()
const HOLDER = join(import.meta.dir, '..', 'helpers', 'pool-holder.ts')
const POOL_MAX = 4

/** An un-pooled observer — never part of the pools under test. */
const monitor = new SQL({ url: DATABASE_URL, max: 1 })

afterAll(async () => {
  await monitor.close()
})

const suite = `${process.pid}_${Math.random().toString(36).slice(2, 8)}`
let seq = 0
const children: Subprocess<'pipe', 'pipe', 'inherit'>[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
})

async function connectionsOf(appName: string): Promise<number> {
  const rows = await monitor`
    select count(*)::int as n from pg_stat_activity
    where application_name = ${appName} and backend_type = 'client backend'`
  return Number(rows[0].n)
}

/** Poll until `predicate` holds, failing with what was last seen once `ms` passes. */
async function eventually(ms: number, what: string, read: () => Promise<number>, predicate: (n: number) => boolean): Promise<number> {
  const deadline = Date.now() + ms
  let last = await read()
  while (!predicate(last)) {
    if (Date.now() > deadline) throw new Error(`${what}: still ${last} after ${ms}ms`)
    await Bun.sleep(100)
    last = await read()
  }
  return last
}

interface Holder {
  appName: string
  child: Subprocess<'pipe', 'pipe', 'inherit'>
  /** The next line the child prints. */
  line(): Promise<string>
}

async function startHolder(env: Record<string, string>): Promise<Holder> {
  const appName = `pool_reclaim_${suite}_${++seq}`
  const url = new URL(DATABASE_URL)
  url.searchParams.set('application_name', appName)
  const child = Bun.spawn([process.execPath, HOLDER], {
    env: { ...process.env, ...env, DATABASE_URL: url.toString(), POOL_MAX: String(POOL_MAX) },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  })
  children.push(child)
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  const line = async (): Promise<string> => {
    while (!buffered.includes('\n')) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`pool-holder exited (code ${child.exitCode}) before printing a line`)
      buffered += decoder.decode(value)
    }
    const nl = buffered.indexOf('\n')
    const out = buffered.slice(0, nl)
    buffered = buffered.slice(nl + 1)
    return out
  }
  expect(await line()).toBe('ready')
  return { appName, child, line }
}

describe('databaseOptionsFromEnv idle timeout (#3251)', () => {
  const saved = { ENVIRONMENT: process.env.ENVIRONMENT, PG_IDLE_TIMEOUT: process.env.PG_IDLE_TIMEOUT }
  beforeEach(() => {
    delete process.env.ENVIRONMENT
    delete process.env.PG_IDLE_TIMEOUT
  })
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('closes idle connections by default for the dev server and for processes with no ENVIRONMENT', () => {
    expect(DEV_IDLE_TIMEOUT_SECONDS).toBeGreaterThan(0)
    process.env.ENVIRONMENT = 'development'
    expect(databaseOptionsFromEnv().idleTimeout).toBe(DEV_IDLE_TIMEOUT_SECONDS)
    delete process.env.ENVIRONMENT
    expect(databaseOptionsFromEnv().idleTimeout).toBe(DEV_IDLE_TIMEOUT_SECONDS)
  })

  it('leaves a deployed server keeping its connections unless the operator sets PG_IDLE_TIMEOUT', () => {
    for (const environment of ['production', 'staging', 'demo']) {
      process.env.ENVIRONMENT = environment
      expect(databaseOptionsFromEnv().idleTimeout).toBe(0)
    }
    process.env.ENVIRONMENT = 'production'
    process.env.PG_IDLE_TIMEOUT = '300'
    expect(databaseOptionsFromEnv().idleTimeout).toBe(300)
  })

  it('honours an explicit PG_IDLE_TIMEOUT=0 in development', () => {
    process.env.ENVIRONMENT = 'development'
    process.env.PG_IDLE_TIMEOUT = '0'
    expect(databaseOptionsFromEnv().idleTimeout).toBe(0)
  })

  it('refuses a PG_IDLE_TIMEOUT that is not a non-negative integer', () => {
    for (const bad of ['-1', '1.5', 'abc', '30s']) {
      process.env.PG_IDLE_TIMEOUT = bad
      expect(() => databaseOptionsFromEnv()).toThrow(/PG_IDLE_TIMEOUT must be a non-negative integer/)
    }
  })
})

describe('a pool gives its connections back (#3251)', () => {
  it('an idle pool in a live process closes every connection, and its next query reconnects', async () => {
    const holder = await startHolder({ IDLE_TIMEOUT: '1' })
    expect(await connectionsOf(holder.appName)).toBe(POOL_MAX)

    // The process is alive and idle — an orphaned dev server, between requests.
    await eventually(10_000, 'connections of an idle pool', () => connectionsOf(holder.appName), (n) => n === 0)
    expect(holder.child.exitCode).toBeNull()

    // Idle reclaim must not cost a query: the pool reconnects, through the gate, cleanly.
    for (let i = 0; i < 3; i++) {
      holder.child.stdin.write('query\n')
      holder.child.stdin.flush()
      expect(await holder.line()).toBe('ok')
    }
    expect(await connectionsOf(holder.appName)).toBeGreaterThan(0)
    await eventually(10_000, 'connections after the second idle period', () => connectionsOf(holder.appName), (n) => n === 0)
    expect(holder.child.exitCode).toBeNull()
  }, 30_000)

  it('a pool with idle timeout 0 keeps every connection while its process lives — what the old default did', async () => {
    const holder = await startHolder({ IDLE_TIMEOUT: '0' })
    expect(await connectionsOf(holder.appName)).toBe(POOL_MAX)
    await Bun.sleep(2_500) // more than twice the 1s the test above reclaims in
    expect(await connectionsOf(holder.appName)).toBe(POOL_MAX)
  }, 30_000)

  it('a process killed without closing its pool leaves no connection behind', async () => {
    // Idle timeout 0, so nothing but the process's death can release them.
    const holder = await startHolder({ IDLE_TIMEOUT: '0' })
    expect(await connectionsOf(holder.appName)).toBe(POOL_MAX)
    holder.child.kill('SIGKILL')
    await holder.child.exited
    await eventually(10_000, 'connections of a SIGKILLed process', () => connectionsOf(holder.appName), (n) => n === 0)
  }, 30_000)
})
