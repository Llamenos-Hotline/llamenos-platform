/**
 * The allowed browser origins have no built-in default (#3584).
 *
 * `lib/allowed-origins.ts` used to fall back to this project's own host when
 * CORS_ALLOWED_ORIGINS was unset, so a deployment that forgot the variable
 * allowed another instance's origin. Only Ansible rendered it, and Compose
 * and Helm did not. The fallback is gone, and a production process with no
 * origin refuses to start rather than answer no browser at all.
 */
import { describe, expect, it } from 'vitest'
import { validateConfig as validateConfigWithFiles } from '@worker/lib/config'
import { buildAllowedOrigins, configuredOrigins, TAURI_ORIGINS } from '@worker/lib/allowed-origins'
import { secretFiles } from '../helpers/secret-files'

const validateConfig = (env: Parameters<typeof validateConfigWithFiles>[0]) =>
  validateConfigWithFiles(env, secretFiles())

function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    DATABASE_URL: 'postgresql://llamenos:dev@localhost:5432/llamenos',
    HMAC_SECRET: 'a'.repeat(64),
    SERVER_SECRET: 'b'.repeat(64),
    SERVER_KEK: 'c'.repeat(64),
    HOTLINE_NAME: 'Test Hotline',
    ENVIRONMENT: 'production',
    STORAGE_ACCESS_KEY: 'rustfsadmin',
    STORAGE_SECRET_KEY: 'rustfsadmin',
    WEBHOOK_BASE_URL: 'https://hotline.example.org',
    WEBHOOK_IP_ALLOWLIST: 'disabled',
    ...extra,
  }
}

describe('buildAllowedOrigins', () => {
  it('holds only the desktop origins when nothing is configured', () => {
    expect([...buildAllowedOrigins({})].sort()).toEqual([...TAURI_ORIGINS].sort())
    expect([...buildAllowedOrigins({ CORS_ALLOWED_ORIGINS: '' })].sort()).toEqual([...TAURI_ORIGINS].sort())
  })

  it('adds the configured origins, trimmed, and never a wildcard', () => {
    const origins = buildAllowedOrigins({ CORS_ALLOWED_ORIGINS: ' https://a.example , *, ,https://b.example' })
    expect(origins.has('https://a.example')).toBe(true)
    expect(origins.has('https://b.example')).toBe(true)
    expect(origins.has('*')).toBe(false)
    expect(origins.size).toBe(TAURI_ORIGINS.length + 2)
  })
})

describe('validateConfig: CORS_ALLOWED_ORIGINS is required in production', () => {
  it('refuses to boot with none', () => {
    expect(() => validateConfig(env())).toThrow(/CORS_ALLOWED_ORIGINS is required in production/)
  })

  it('counts a blank or wildcard-only list as none', () => {
    for (const value of ['', '   ', '*', ' * , ']) {
      expect(() => validateConfig(env({ CORS_ALLOWED_ORIGINS: value })), JSON.stringify(value))
        .toThrow(/CORS_ALLOWED_ORIGINS is required in production/)
    }
  })

  it('boots with an origin named', () => {
    expect(() => validateConfig(env({ CORS_ALLOWED_ORIGINS: 'https://app.hotline.example' }))).not.toThrow()
  })

  it('does not require it outside production', () => {
    for (const environment of ['development', 'staging']) {
      expect(() => validateConfig(env({ ENVIRONMENT: environment })), environment).not.toThrow()
    }
  })

  it('has a configuredOrigins that agrees with the check', () => {
    expect(configuredOrigins({ CORS_ALLOWED_ORIGINS: '*,  ' })).toEqual([])
  })
})
