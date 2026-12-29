import { describe, expect, test } from 'vitest'
import { ConfigError, legacyNamesNotice, legacyNamesSet, loadConfig } from './config'

describe('legacy config names (#3514)', () => {
  test('reports NOTIFIER_API_KEY_PREVIOUS when the main token IS set — the case that was silent', () => {
    const env = {
      SIGNAL_NOTIFIER_BEARER_TOKEN: 'main-token',
      NOTIFIER_API_KEY_PREVIOUS: 'old-token',
    }
    const legacy = legacyNamesSet(env)
    expect(legacy).toEqual([
      { name: 'NOTIFIER_API_KEY_PREVIOUS', renameTo: 'SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS' },
    ])
    expect(legacyNamesNotice(legacy)).toBe(
      'NOTIFIER_API_KEY_PREVIOUS is no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS',
    )
  })

  test('reports NOTIFIER_API_KEY alongside the main token', () => {
    const legacy = legacyNamesSet({ SIGNAL_NOTIFIER_BEARER_TOKEN: 'main', NOTIFIER_API_KEY: 'old' })
    expect(legacy.map((l) => l.name)).toEqual(['NOTIFIER_API_KEY'])
  })

  test('reports both when both are set, and names each rename', () => {
    const legacy = legacyNamesSet({ NOTIFIER_API_KEY: 'a', NOTIFIER_API_KEY_PREVIOUS: 'b' })
    expect(legacyNamesNotice(legacy)).toBe(
      'NOTIFIER_API_KEY is no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN; ' +
        'NOTIFIER_API_KEY_PREVIOUS is no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS',
    )
  })

  test('reports nothing for the current names or an empty legacy value', () => {
    expect(
      legacyNamesSet({
        SIGNAL_NOTIFIER_BEARER_TOKEN: 'main',
        SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS: 'prev',
        NOTIFIER_API_KEY_PREVIOUS: '',
      }),
    ).toEqual([])
  })
})

const VALID = {
  SIGNAL_NOTIFIER_BEARER_TOKEN: 'bearer-token',
  NOTIFIER_TOKEN_SECRET: 'registration-token-secret',
  SIGNAL_NOTIFIER_AT_REST_SECRET: 'at-rest-secret',
  DATABASE_URL: 'postgres://x',
}

describe('loadConfig', () => {
  test('accepts a complete environment', () => {
    const cfg = loadConfig(VALID)
    expect(cfg.atRestSecret).toBe('at-rest-secret')
    expect(cfg.atRestSecretPrevious).toBeUndefined()
  })

  test('refuses to start without the at-rest secret, even with a bearer token', () => {
    const { SIGNAL_NOTIFIER_AT_REST_SECRET: _omit, ...env } = VALID
    expect(() => loadConfig(env)).toThrow(ConfigError)
    expect(() => loadConfig(env)).toThrow(/SIGNAL_NOTIFIER_AT_REST_SECRET is required/)
    expect(() => loadConfig({ ...env, SIGNAL_NOTIFIER_AT_REST_SECRET: '' })).toThrow(/AT_REST_SECRET is required/)
  })

  test.each([
    ['SIGNAL_NOTIFIER_BEARER_TOKEN', 'bearer-token'],
    ['NOTIFIER_TOKEN_SECRET', 'registration-token-secret'],
  ])('refuses an at-rest secret equal to %s', (name, value) => {
    expect(() => loadConfig({ ...VALID, SIGNAL_NOTIFIER_AT_REST_SECRET: value })).toThrow(
      new RegExp(`must differ from ${name}`),
    )
  })

  test('refuses an at-rest secret equal to the previous bearer token', () => {
    expect(() =>
      loadConfig({ ...VALID, SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS: 'at-rest-secret' }),
    ).toThrow(/must differ from SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS/)
  })

  test('refuses a previous at-rest secret equal to the current one', () => {
    expect(() =>
      loadConfig({ ...VALID, SIGNAL_NOTIFIER_AT_REST_SECRET_PREVIOUS: 'at-rest-secret' }),
    ).toThrow(/_PREVIOUS must differ/)
  })

  test('reads the previous at-rest secret for rotation', () => {
    expect(loadConfig({ ...VALID, SIGNAL_NOTIFIER_AT_REST_SECRET_PREVIOUS: 'older' }).atRestSecretPrevious).toBe('older')
  })

  test('still names the renamed bearer variable', () => {
    const { SIGNAL_NOTIFIER_BEARER_TOKEN: _omit, ...env } = VALID
    expect(() => loadConfig({ ...env, NOTIFIER_API_KEY: 'x' })).toThrow(/rename it to SIGNAL_NOTIFIER_BEARER_TOKEN/)
  })

  test('trusts no proxy by default', () => {
    const config = loadConfig(VALID)
    expect(config.trustedProxies).toEqual([])
    expect(config.trustedProxyHeader).toBeUndefined()
  })

  test('reads SIGNAL_NOTIFIER_TRUSTED_PROXIES as addresses and CIDR ranges, with the one header they overwrite', () => {
    const config = loadConfig({
      ...VALID,
      SIGNAL_NOTIFIER_TRUSTED_PROXIES: '10.0.0.2, 172.16.0.0/12',
      SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER: ' X-Real-IP ',
    })
    expect(config.trustedProxies).toEqual(['10.0.0.2', '172.16.0.0/12'])
    expect(config.trustedProxyHeader).toBe('x-real-ip')
  })

  test('refuses trusted proxies with no header named rather than guessing which one they overwrite', () => {
    expect(() => loadConfig({ ...VALID, SIGNAL_NOTIFIER_TRUSTED_PROXIES: '10.0.0.2' })).toThrow(
      /SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER is required with SIGNAL_NOTIFIER_TRUSTED_PROXIES/,
    )
  })

  test('refuses a header that is not one of the two it can read', () => {
    expect(() =>
      loadConfig({ ...VALID, SIGNAL_NOTIFIER_TRUSTED_PROXIES: '10.0.0.2', SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER: 'forwarded' }),
    ).toThrow(/SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER: 'forwarded' is not one of x-forwarded-for, x-real-ip/)
  })

  test('refuses an unparseable trusted proxy rather than trusting nothing silently', () => {
    expect(() =>
      loadConfig({ ...VALID, SIGNAL_NOTIFIER_TRUSTED_PROXIES: 'caddy', SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER: 'x-real-ip' }),
    ).toThrow(/SIGNAL_NOTIFIER_TRUSTED_PROXIES: 'caddy' is not an IP address or CIDR range/)
  })

  test('a header named with no proxies listed is ignored: nothing is trusted', () => {
    expect(loadConfig({ ...VALID, SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER: 'x-real-ip' }).trustedProxyHeader).toBeUndefined()
  })
})
