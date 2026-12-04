import { describe, expect, test } from 'vitest'
import { ConfigError, loadConfig } from './config'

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
})
