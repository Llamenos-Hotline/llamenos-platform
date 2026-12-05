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
    // One name end to end (#3340). The previous names are NOT read — no fallback, no
    // default — but a deployment still setting one is told what to rename it to.
    const legacy = ['NOTIFIER_API_KEY', 'NOTIFIER_API_KEY_PREVIOUS'].filter((name) => env[name])
    throw new ConfigError(
      'SIGNAL_NOTIFIER_BEARER_TOKEN is required' +
        (legacy.length > 0
          ? ` (${legacy.join(', ')} is no longer read: rename it to ${legacy.map((n) => n.replace('NOTIFIER_API_KEY', 'SIGNAL_NOTIFIER_BEARER_TOKEN')).join(', ')})`
          : ''),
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
  }
}
