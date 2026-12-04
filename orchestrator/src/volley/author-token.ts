/**
 * The author identity's write token (contract 28): `GH_TOKEN` in the fleet's
 * env file, as fleet workers push today, else the process env.
 *
 * It can push and write as the author, so it is spent in exactly two places:
 * the author side's push (author.ts) and the author's thread replies
 * (poster.ts `githubSink`). The credential rail (tests/orchestrator/
 * forgery-rails.ts `BOUNDS`) holds the importers of this module to those two
 * files, and of its source (`parseGhToken`, `FLEET_ENV_FILE`) to this one. Every read the daemon makes
 * uses the down-scoped read token instead (github.ts `readToken`).
 */
import { existsSync, readFileSync } from 'node:fs'
import { parseGhToken } from '../fleet-env.js'
import { FLEET_ENV_FILE } from '../paths.js'

export function authorTokenFrom(file: string = FLEET_ENV_FILE, env: Record<string, string | undefined> = process.env): string {
  const fromFile = existsSync(file) ? parseGhToken(readFileSync(file, 'utf8')) : undefined
  const token = (fromFile ?? env['GH_TOKEN'] ?? '').trim()
  if (token === '') throw new Error(`volley: no author token: set GH_TOKEN in ${file}`)
  return token
}
