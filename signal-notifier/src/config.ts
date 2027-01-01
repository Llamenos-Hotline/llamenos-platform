import { parseForwardedHeader, parseTrustedProxies, TrustedProxies, type ForwardedHeader } from './client-address'

/**
 * One name end to end (#3340). The previous names are NOT read — no fallback, no
 * default — so a deployment still setting one gets nothing from it. Silence is the
 * failure mode this module exists to remove (#3514): with the main token present, a
 * legacy `_PREVIOUS` name just stops authenticating the old token mid-rotation, and
 * nothing names a cause.
 */
export const LEGACY_ENV_RENAMES: Readonly<Record<string, string>> = {
  NOTIFIER_API_KEY: 'SIGNAL_NOTIFIER_BEARER_TOKEN',
  NOTIFIER_API_KEY_PREVIOUS: 'SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS',
}

export interface LegacyName {
  readonly name: string
  readonly renameTo: string
}

/** Legacy names that are set (non-empty) in `env`, in registry order. */
export function legacyNamesSet(env: Readonly<Record<string, string | undefined>>): LegacyName[] {
  return Object.entries(LEGACY_ENV_RENAMES)
    .filter(([name]) => Boolean(env[name]))
    .map(([name, renameTo]) => ({ name, renameTo }))
}

/** `NAME is no longer read: rename it to NEW` for every legacy name set, or '' if none. */
export function legacyNamesNotice(legacy: readonly LegacyName[]): string {
  return legacy.map(({ name, renameTo }) => `${name} is no longer read: rename it to ${renameTo}`).join('; ')
}

/**
 * Startup configuration. Pure over an env map so every refusal is testable.
 */
export interface NotifierConfig {
  port: number
  apiKey: string
  apiKeyPrevious: string | undefined
  tokenSecret: string
  /** Encrypts the identifier store. Its own secret, never derived from the bearer token. */
  atRestSecret: string
  atRestSecretPrevious: string | undefined
  databaseUrl: string
  bridgeUrl: string
  bridgeApiKey: string
  registeredNumber: string
  /**
   * Peers (IPs or CIDR ranges) whose forwarded client address the rate limiter may
   * believe (#3555). Empty by default: the transport peer address is the client. Docker
   * Compose sets it to the network its Caddy reaches the sidecar on (#4282).
   */
  trustedProxies: string[]
  /** The one header those proxies overwrite; the other is never read (#4147). Set iff `trustedProxies` is non-empty. */
  trustedProxyHeader: ForwardedHeader | undefined
}

export class ConfigError extends Error {}

export function loadConfig(env: Record<string, string | undefined>): NotifierConfig {
  const apiKey = env.SIGNAL_NOTIFIER_BEARER_TOKEN ?? ''
  const apiKeyPrevious = env.SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS || undefined
  const tokenSecret = env.NOTIFIER_TOKEN_SECRET ?? ''
  const atRestSecret = env.SIGNAL_NOTIFIER_AT_REST_SECRET ?? ''
  const atRestSecretPrevious = env.SIGNAL_NOTIFIER_AT_REST_SECRET_PREVIOUS || undefined
  const databaseUrl = env.DATABASE_URL ?? ''

  if (!apiKey) {
    // A deployment still setting a legacy name is told what to rename it to.
    const legacy = legacyNamesSet(env)
    throw new ConfigError(
      'SIGNAL_NOTIFIER_BEARER_TOKEN is required' + (legacy.length > 0 ? ` (${legacyNamesNotice(legacy)})` : ''),
    )
  }
  if (!tokenSecret) throw new ConfigError('NOTIFIER_TOKEN_SECRET is required')
  if (!atRestSecret) {
    throw new ConfigError(
      'SIGNAL_NOTIFIER_AT_REST_SECRET is required: it encrypts the stored identifiers and is not derived from the bearer token',
    )
  }
  // The point of a dedicated secret is that rotating or leaking one does not move the other.
  const others: Array<[string, string | undefined]> = [
    ['SIGNAL_NOTIFIER_BEARER_TOKEN', apiKey],
    ['SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS', apiKeyPrevious],
    ['NOTIFIER_TOKEN_SECRET', tokenSecret],
  ]
  for (const [name, value] of others) {
    if (value && value === atRestSecret) {
      throw new ConfigError(`SIGNAL_NOTIFIER_AT_REST_SECRET must differ from ${name}`)
    }
  }
  if (atRestSecretPrevious === atRestSecret) {
    throw new ConfigError('SIGNAL_NOTIFIER_AT_REST_SECRET_PREVIOUS must differ from SIGNAL_NOTIFIER_AT_REST_SECRET')
  }
  if (!databaseUrl) throw new ConfigError('DATABASE_URL is required')
  const trustedProxies = parseTrustedProxies(env.SIGNAL_NOTIFIER_TRUSTED_PROXIES)
  let trustedProxyHeader: ForwardedHeader | undefined
  try {
    trustedProxyHeader = parseForwardedHeader(env.SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER)
  } catch (err) {
    throw new ConfigError(`SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER: ${err instanceof Error ? err.message : 'invalid'}`)
  }
  if (trustedProxies.length > 0 && !trustedProxyHeader) {
    throw new ConfigError(
      'SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER is required with SIGNAL_NOTIFIER_TRUSTED_PROXIES: ' +
        'name the one header your proxy overwrites (x-forwarded-for or x-real-ip)',
    )
  }
  try {
    new TrustedProxies(trustedProxies, trustedProxyHeader)
  } catch (err) {
    throw new ConfigError(`SIGNAL_NOTIFIER_TRUSTED_PROXIES: ${err instanceof Error ? err.message : 'invalid'}`)
  }
  if (trustedProxies.length === 0) trustedProxyHeader = undefined

  return {
    port: Number(env.PORT ?? 3100),
    apiKey,
    apiKeyPrevious,
    tokenSecret,
    atRestSecret,
    atRestSecretPrevious,
    databaseUrl,
    bridgeUrl: env.SIGNAL_BRIDGE_URL ?? 'http://signal-cli-rest-api:8080',
    bridgeApiKey: env.SIGNAL_BRIDGE_API_KEY ?? '',
    registeredNumber: env.SIGNAL_REGISTERED_NUMBER ?? '',
    trustedProxies,
    trustedProxyHeader,
  }
}
