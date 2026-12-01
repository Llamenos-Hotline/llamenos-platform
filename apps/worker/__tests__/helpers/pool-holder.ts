/**
 * A process that holds a server-shaped pool, for pool-idle-reclaim.test.ts (#3251).
 *
 *   bun apps/worker/__tests__/helpers/pool-holder.ts
 *
 * Environment: DATABASE_URL (with an application_name the parent counts by),
 * POOL_MAX, and either IDLE_TIMEOUT (explicit seconds) or nothing, in which case
 * the pool takes the server's own environment-derived options. It opens the pool
 * through openDatabase — the gated client the server uses — fills every
 * connection, prints `ready`, then answers each `query` line on stdin with `ok`
 * or `err <message>`. It never closes its pool: like an orphaned dev server, it
 * holds whatever the pool keeps until it exits or is killed.
 */
import { sql } from 'drizzle-orm'
import { databaseOptionsFromEnv, openDatabase } from '../../db'

const url = process.env.DATABASE_URL
if (!url) throw new Error('pool-holder: DATABASE_URL is required')
const max = Number(process.env.POOL_MAX ?? '4')
const fromEnv = databaseOptionsFromEnv()
const idleTimeout = process.env.IDLE_TIMEOUT !== undefined ? Number(process.env.IDLE_TIMEOUT) : fromEnv.idleTimeout

const db = openDatabase(url, { ...fromEnv, name: 'pool-holder', max, idleTimeout })

// Hold every connection at once, so the pool opens `max` of them.
await Promise.all(Array.from({ length: max }, () => db.execute(sql`select pg_sleep(0.3)`)))
process.stdout.write('ready\n')

const decoder = new TextDecoder()
let buffered = ''
for await (const chunk of Bun.stdin.stream()) {
  buffered += decoder.decode(chunk)
  let nl: number
  while ((nl = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, nl).trim()
    buffered = buffered.slice(nl + 1)
    if (line !== 'query') continue
    try {
      await db.execute(sql`select 1`)
      process.stdout.write('ok\n')
    } catch (err) {
      process.stdout.write(`err ${(err as Error).message}\n`)
    }
  }
}
