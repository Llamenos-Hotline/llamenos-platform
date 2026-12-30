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
import { buildAllowedOrigins, configuredOrigins, invalidConfiguredOrigins, isAllowedOrigin, isValidOrigin, TAURI_ORIGINS } from '@worker/lib/allowed-origins'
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

// #4148: `null` is the origin a browser sends from a sandboxed iframe, a file:// page
// or a data: document. Allowing it would grant credentialed CORS to any page an
// attacker can sandbox.
describe('only plain http(s) origins are allowed', () => {
  it.each(['null', 'NULL', '*', 'file://', 'file:///tmp/x', 'data:text/html,x', 'javascript:alert(1)',
    'https://a.example/', 'https://a.example/path', 'https://a.example?x=1', 'https://a.example#x', 'https://A.example',
    'https://user@a.example', 'a.example', 'https://'])('refuses %j', (entry) => {
    expect(isValidOrigin(entry)).toBe(false)
    expect(configuredOrigins({ CORS_ALLOWED_ORIGINS: entry })).toEqual([])
    expect(buildAllowedOrigins({ CORS_ALLOWED_ORIGINS: entry }).has(entry)).toBe(false)
  })

  it.each(['https://a.example', 'https://a.example:8443', 'http://localhost:3000', 'https://[2001:db8::1]'])('accepts %s', (entry) => {
    expect(isValidOrigin(entry)).toBe(true)
    expect(configuredOrigins({ CORS_ALLOWED_ORIGINS: entry })).toEqual([entry])
  })

  it('never grants a request from the null origin, even when it is listed', () => {
    const production = { ENVIRONMENT: 'production', CORS_ALLOWED_ORIGINS: 'null,https://a.example' }
    expect(isAllowedOrigin('null', production)).toBe(false)
    expect(isAllowedOrigin('https://a.example', production)).toBe(true)
    // …nor in development with no list, where localhost origins are admitted.
    expect(isAllowedOrigin('null', { ENVIRONMENT: 'development' })).toBe(false)
  })

  it('reports the entries it dropped', () => {
    expect(invalidConfiguredOrigins({ CORS_ALLOWED_ORIGINS: 'https://a.example, null, *, https://b.example/' }))
      .toEqual(['null', '*', 'https://b.example/'])
  })
})

describe('validateConfig: CORS_ALLOWED_ORIGINS holds only valid origins in production (#4148)', () => {
  it('refuses a list that names null, a wildcard or a path next to a valid origin', () => {
    for (const value of ['https://a.example,null', 'https://a.example,*', 'https://a.example,https://a.example/path']) {
      expect(() => validateConfig(env({ CORS_ALLOWED_ORIGINS: value })), value)
        .toThrow(/not a plain http\(s\) origin/)
    }
  })

  it('names the offending entries', () => {
    expect(() => validateConfig(env({ CORS_ALLOWED_ORIGINS: 'https://a.example,null' }))).toThrow(/: null\./)
  })

  // #4141: a page served over http can be rewritten on the network path.
  it('refuses an http:// origin, alone or next to an https:// one, and names it', () => {
    for (const value of ['http://a.example', 'https://b.example,http://a.example']) {
      expect(() => validateConfig(env({ CORS_ALLOWED_ORIGINS: value })), value)
        .toThrow(/not https:\/\/ origins: http:\/\/a\.example\./)
    }
    expect(() => validateConfig(env({ CORS_ALLOWED_ORIGINS: 'http://localhost:3000' }))).toThrow(/not https:\/\/ origins/)
  })

  it('does not refuse outside production', () => {
    for (const value of ['https://a.example,null', 'http://localhost:13000']) {
      expect(() => validateConfig(env({ ENVIRONMENT: 'staging', CORS_ALLOWED_ORIGINS: value })), value).not.toThrow()
    }
  })
})

describe('validateConfig: TRUSTED_PROXY_ADDRESSES (#4148)', () => {
  const production = (extra: Record<string, string> = {}) =>
    env({ CORS_ALLOWED_ORIGINS: 'https://app.hotline.example', ...extra })

  it('refuses production with proxy trust on and no proxy address named', () => {
    for (const value of [undefined, '', '  ,  ']) {
      const extra: Record<string, string> = { TRUST_PROXY_HEADERS: 'true' }
      if (value !== undefined) extra.TRUSTED_PROXY_ADDRESSES = value
      expect(() => validateConfig(production(extra)), String(value)).toThrow(/TRUST_PROXY_HEADERS=true needs TRUSTED_PROXY_ADDRESSES/)
    }
  })

  it('boots with proxy trust on and a proxy address, IPv4, IPv6 or CIDR', () => {
    for (const value of ['172.30.254.10', '10.42.0.0/16, 2001:db8:1::/48', '::1']) {
      expect(() => validateConfig(production({ TRUST_PROXY_HEADERS: 'true', TRUSTED_PROXY_ADDRESSES: value })), value).not.toThrow()
    }
  })

  it('boots with proxy trust off and no list', () => {
    expect(() => validateConfig(production())).not.toThrow()
    expect(() => validateConfig(production({ TRUST_PROXY_HEADERS: 'false' }))).not.toThrow()
  })

  it('refuses an entry that is not an address or CIDR, whatever the switch says', () => {
    for (const trust of ['true', 'false']) {
      expect(() => validateConfig(production({ TRUST_PROXY_HEADERS: trust, TRUSTED_PROXY_ADDRESSES: '172.30.254.10,caddy' })), trust)
        .toThrow(/not an IP address or CIDR: caddy/)
    }
    expect(() => validateConfig(production({ TRUSTED_PROXY_ADDRESSES: '10.0.0.0/33' }))).toThrow(/not an IP address or CIDR/)
  })

  it('only warns outside production', () => {
    expect(() => validateConfig(env({ ENVIRONMENT: 'development', TRUST_PROXY_HEADERS: 'true' }))).not.toThrow()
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
