/**
 * Live engine tests (opt-in, `VOLLEY_LIVE_ENGINE_TESTS=1`) need a real login
 * in the suite's scratch `VOLLEY_LOGINS_DIR`. Production never copies a
 * login (`rv login` runs the engine's own login flow); this TEST helper
 * borrows one, read-only: the volley's real dedicated login when the
 * operator has run `rv login`, else the operator's own engine login, cut to
 * the same minimal files and fields. A borrowed grant must never refresh
 * (kimi and claude rotate refresh tokens; the source would be logged out),
 * so it is borrowed only when the access token has `LIVE_LOGIN_MARGIN_MS`
 * to run, and `assertNoRefresh` fails the test loudly if it refreshed anyway.
 * Reads the real home; writes only under the scratch fleet home.
 */
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assertScratchPath } from './scratch-guard.js'
import { sanitizeClaudeCredentials, sanitizeKimiConfig } from '../../../orchestrator/src/volley/logins.js'
import type { VolleyEngine } from '../../../orchestrator/src/volley/roster.js'
import { loginDir } from '../../../orchestrator/src/volley/sandbox.js'

export const LIVE_LOGIN_MARGIN_MS = 12 * 60_000

interface Grant { refresh: string; expiresAtMs: number }

/** The engine's OAuth grants under `home`: refresh-token hashes and access-token expiry. */
function grants(engine: VolleyEngine, home: string): Grant[] {
  const hash = (s: unknown): string => createHash('sha256').update(String(s)).digest('hex')
  if (engine === 'claude') {
    const f = join(home, '.claude/.credentials.json')
    if (!existsSync(f)) return []
    const o = (JSON.parse(readFileSync(f, 'utf8')) as { claudeAiOauth?: { refreshToken?: unknown; expiresAt?: unknown } }).claudeAiOauth
    return o === undefined ? [] : [{ refresh: hash(o.refreshToken), expiresAtMs: Number(o.expiresAt) }]
  }
  if (engine === 'kimi') {
    const d = join(home, '.kimi-code/credentials')
    if (!existsSync(d)) return []
    return readdirSync(d).flatMap((n) => {
      const o = JSON.parse(readFileSync(join(d, n), 'utf8')) as { refresh_token?: unknown; expires_at?: unknown }
      return Number(o.expires_at) > 0 ? [{ refresh: hash(o.refresh_token), expiresAtMs: Number(o.expires_at) * 1000 }] : []
    })
  }
  return []
}

/** The volley's real dedicated login (outside the suite's scratch fleet home), else the operator's own. */
function source(engine: VolleyEngine): string {
  const volley = join(homedir(), '.llamenos-fleet/volley/logins', engine)
  return existsSync(volley) ? volley : homedir()
}

/** Why a live test cannot borrow a login now, or undefined when it can. */
export function liveLoginSkip(engine: VolleyEngine): string | undefined {
  const g = grants(engine, source(engine))
  if (g.length === 0) return `${engine} is not logged in on this host`
  const soonest = Math.min(...g.map((x) => x.expiresAtMs))
  if (soonest - Date.now() < LIVE_LOGIN_MARGIN_MS) {
    return `${engine}'s access token expires within ${LIVE_LOGIN_MARGIN_MS / 60_000} min; a copy would refresh (and rotate) the operator's grant`
  }
  return undefined
}

/** Replaces any fixture login with a minimal borrowed one; returns the check to run after the test. */
export function borrowLogin(engine: VolleyEngine): { assertNoRefresh: () => void; release: () => void } {
  const dir = assertScratchPath(loginDir(engine))
  rmSync(dir, { recursive: true, force: true })
  const from = source(engine)
  const mk = (p: string): void => { mkdirSync(assertScratchPath(p), { recursive: true, mode: 0o700 }) }
  mk(dir)
  if (engine === 'claude') {
    mk(join(dir, '.claude'))
    writeFileSync(join(dir, '.claude/.credentials.json'), sanitizeClaudeCredentials(readFileSync(join(from, '.claude/.credentials.json'), 'utf8')), { mode: 0o600 })
  } else if (engine === 'kimi') {
    mk(join(dir, '.kimi-code/oauth'))
    writeFileSync(join(dir, '.kimi-code/config.toml'), sanitizeKimiConfig(readFileSync(join(from, '.kimi-code/config.toml'), 'utf8')), { mode: 0o600 })
    const creds = join(dir, '.kimi-code/credentials')
    cpSync(join(from, '.kimi-code/credentials'), creds, { recursive: true })
    chmodSync(creds, 0o700)
    for (const n of readdirSync(creds)) chmodSync(join(creds, n), 0o600)
  } else {
    throw new Error(`no live login for ${engine}`)
  }
  const before = grants(engine, dir).map((g) => g.refresh)
  return {
    assertNoRefresh: () => {
      const after = grants(engine, dir).map((g) => g.refresh)
      if (JSON.stringify(after) !== JSON.stringify(before)) {
        throw new Error(`${engine} refreshed its token inside the test's copy: log in to ${engine} again on this host`)
      }
    },
    release: () => { rmSync(dir, { recursive: true, force: true }) },
  }
}
