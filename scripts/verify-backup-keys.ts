#!/usr/bin/env bun
/**
 * Prove that a backup of the server's secrets opens a backup of its data (#2176).
 *
 * Run by the disaster recovery drill (deploy/ansible/playbooks/dr-test.yml) in the app image,
 * once, against the database the drill has just restored:
 *
 *   <NAME=value lines> | DATABASE_URL=postgresql://... bun scripts/verify-backup-keys.ts
 *
 * The secrets arrive on stdin and nowhere else: not in the environment (`docker inspect` shows
 * it), not in the arguments (`ps` shows them), not in a file. The output is one line per secret,
 * its name and a fixed sentence with counts. Reads only. Exits 0 when every secret matches, 1 when
 * one does not, and 2 when the check could not run.
 */
import { closeDb, createDatabase } from '../apps/worker/db'
import { parseBackupSecrets, verifyBackupKeys } from '../apps/worker/services/backup-key-verification'

async function main(): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is required')
  const secrets = parseBackupSecrets(await Bun.stdin.text())
  const verdicts = await verifyBackupKeys(createDatabase(databaseUrl), secrets)
  for (const { secret, ok, detail } of verdicts) console.log(`${ok ? 'OK  ' : 'FAIL'} ${secret}: ${detail}`)
  return verdicts.every(({ ok }) => ok) ? 0 : 1
}

let code = 2
try {
  code = await main()
} catch (err) {
  // A dump from before this release has no table for the fingerprints: the driver's message says so.
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err
  console.log(`FAIL the check could not run: ${cause instanceof Error ? cause.message : 'unknown error'}`)
} finally {
  await closeDb()
}
process.exit(code)
