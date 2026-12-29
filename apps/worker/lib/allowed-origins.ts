/**
 * The single source of the deployment's allowed browser origins.
 *
 * Two call sites need the same answer and used to each compute it:
 * `middleware/cors.ts` (which origins get CORS headers) and
 * `lib/redirect-guard.ts` (which http(s) origins an OAuth redirect may
 * target). The two copies had already drifted — only the CORS one dropped
 * wildcard entries — and config lists duplicated across files is exactly how
 * #716/#771 happened in the Ansible templates. One implementation, two
 * importers.
 *
 * `CORS_ALLOWED_ORIGINS` is the whole configuration and has NO built-in default
 * (#3584): a default is one deployment's host, and it used to be this project's
 * own, so any other deployment that forgot the variable silently allowed
 * another instance's origin. Every deploy option renders it (Ansible from its
 * domain variables, Compose from `DOMAIN`/`APP_DOMAIN`, Helm from
 * `app.env.CORS_ALLOWED_ORIGINS`) and `validateConfig` refuses to boot a
 * production server without one.
 */

/** Tauri origins are always allowed (desktop client). */
export const TAURI_ORIGINS: readonly string[] = [
  'tauri://localhost',
  'https://tauri.localhost',
]

export interface OriginEnv {
  ENVIRONMENT: string
  CORS_ALLOWED_ORIGINS?: string
}

/**
 * True when `entry` is a browser origin the API may grant credentialed CORS to:
 * exactly `http(s)://host[:port]`, canonical, with no path, query or fragment.
 * This refuses the literal `null` origin (sandboxed iframes, `file://` and
 * `data:` documents all send it, so allowing it would grant credentialed CORS
 * to any page an attacker can sandbox), `*`, and any other scheme (#4148).
 */
export function isValidOrigin(entry: string): boolean {
  try {
    const parsed = new URL(entry)
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin === entry
  } catch {
    return false
  }
}

/** Every non-empty entry of CORS_ALLOWED_ORIGINS (comma-separated), trimmed. */
function listedOrigins(env: Pick<OriginEnv, 'CORS_ALLOWED_ORIGINS'>): string[] {
  return (env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '')
}

/**
 * The valid origins named in CORS_ALLOWED_ORIGINS. Anything that is not a plain
 * http(s) origin — wildcards, `null`, other schemes, paths — is dropped: it
 * bypasses or widens the same-origin policy and must never reach either call
 * site. `validateConfig` refuses to boot a production server that lists one.
 */
export function configuredOrigins(env: Pick<OriginEnv, 'CORS_ALLOWED_ORIGINS'>): string[] {
  return listedOrigins(env).filter(isValidOrigin)
}

/** The entries of CORS_ALLOWED_ORIGINS that are not valid origins (see isValidOrigin). */
export function invalidConfiguredOrigins(env: Pick<OriginEnv, 'CORS_ALLOWED_ORIGINS'>): string[] {
  return listedOrigins(env).filter((origin) => !isValidOrigin(origin))
}

/** The allowed-origins set: the configured origins plus Tauri's, which are always allowed. */
export function buildAllowedOrigins(env: Pick<OriginEnv, 'CORS_ALLOWED_ORIGINS'>): Set<string> {
  return new Set<string>([...TAURI_ORIGINS, ...configuredOrigins(env)])
}

/**
 * True when localhost origins are allowed: development only, and only while
 * no explicit allowlist is configured. Rendering CORS_ALLOWED_ORIGINS turns
 * this escape hatch off, which is why the rendered list has to be complete.
 */
export function localhostOriginsAllowed(env: OriginEnv): boolean {
  return env.ENVIRONMENT === 'development' && !env.CORS_ALLOWED_ORIGINS
}

/** True when `origin` (an exact origin string) may be granted CORS headers. */
export function isAllowedOrigin(origin: string, env: OriginEnv): boolean {
  if (buildAllowedOrigins(env).has(origin)) return true
  if (localhostOriginsAllowed(env)) {
    try {
      const parsed = new URL(origin)
      if (parsed.hostname === 'localhost' && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
        return true
      }
    } catch { /* not a valid URL */ }
  }
  return false
}
