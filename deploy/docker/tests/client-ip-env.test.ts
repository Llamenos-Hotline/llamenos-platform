/**
 * Every deploy option hands the app an environment in which a request resolves to a
 * client IP, never to a fingerprint of headers the client chose (#3584).
 *
 * `getClientIp` honours `X-Forwarded-For` / `X-Real-IP` only when
 * `TRUST_PROXY_HEADERS=true`, and the app's own proxy is always in front of it.
 * Ansible and the Compose production overlay set the variable; base Compose and Helm
 * did not, so on those two every per-client rate limit keyed on a header the client
 * writes, every provider webhook shared one bucket, and the webhook IP allowlist
 * compared a fingerprint string against CIDRs and refused everything.
 *
 * What this does, per option: read the variable the option renders, set it as the
 * process environment, and ask the REAL `getClientIp` for the address of a request
 * that arrives from the proxy's socket carrying the forwarded address the proxy added.
 * Compose is resolved by interpolating the real files (base, and base plus the
 * production overlay); Ansible's template is read as text; Helm is covered here by what
 * the chart is wired to and in CI by rendering it (.github/workflows/helm-validate.yml,
 * which asserts the rendered TRUST_PROXY_HEADERS and CORS_ALLOWED_ORIGINS values).
 *
 * The same files must state their browser origins: the app has no built-in CORS origin
 * and refuses to boot in production without one, so each option renders the variable and
 * the rendered value must satisfy `validateConfig`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { bindSocketAddress, CLIENT_FINGERPRINT_PREFIX, getClientIp } from '@worker/lib/client-ip'
import { configuredOrigins } from '@worker/lib/allowed-origins'

const ROOT = resolve(__dirname, '../../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

/** Compose interpolation: ${NAME}, ${NAME:-default}, ${NAME:?message}, nested. */
function interpolate(text: string, vars: Record<string, string>): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '$' || text[i + 1] !== '{') {
      out += text[i]
      continue
    }
    let depth = 1
    let j = i + 2
    while (j < text.length && depth > 0) {
      if (text[j] === '{') depth++
      else if (text[j] === '}') depth--
      j++
    }
    const body = text.slice(i + 2, j - 1)
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([\s\S]*))?$/.exec(body)
    if (!m) throw new Error(`cannot interpolate ${body}`)
    const [, name, op, arg] = m
    const value = vars[name] ?? ''
    if (op === ':-' || op === '-') out += value !== '' ? value : interpolate(arg, vars)
    else if (op === ':?' || op === '?') {
      if (value === '') throw new Error(`${name} is required: ${arg}`)
      out += value
    } else out += value
    i = j - 1
  }
  return out
}

/** The app service's environment after layering `files` the way `docker compose -f a -f b` does. */
function composeAppEnv(files: string[], vars: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const file of files) {
    const doc = parseYaml(read(file)) as { services: { app: { environment: string[] | Record<string, string | null> } } }
    const environment = doc.services.app.environment
    const entries: [string, string][] = Array.isArray(environment)
      ? environment.map((line) => {
          const eq = line.indexOf('=')
          return [line.slice(0, eq), line.slice(eq + 1)] as [string, string]
        })
      : Object.entries(environment).map(([k, v]) => [k, v ?? ''] as [string, string])
    for (const [key, value] of entries) merged[key] = interpolate(value, vars)
  }
  return merged
}

const COMPOSE_VARS = {
  PG_PASSWORD: 'x', ADMIN_PUBKEY: 'x', ADMIN_DECRYPTION_PUBKEY: 'x', WEBHOOK_BASE_URL: 'https://api.hotline.example',
  HMAC_SECRET: 'x', SERVER_KEK: 'x', SERVER_SECRET: 'x', STORAGE_ACCESS_KEY: 'x', STORAGE_SECRET_KEY: 'x',
  DOMAIN: 'hotline.example', APP_DOMAIN: 'app.hotline.example', API_DOMAIN: 'api.hotline.example',
}

/** The Ansible worker .env template, read as text: the value of `NAME=` it renders unconditionally. */
function ansibleValue(name: string): string | undefined {
  const text = read('deploy/ansible/templates/env/_worker-required-env.j2')
  return new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1]
}

interface Option {
  name: string
  trustProxyHeaders: string | undefined
  corsAllowedOrigins: string | undefined
}

const compose = composeAppEnv(['deploy/docker/docker-compose.yml'], COMPOSE_VARS)
const composeProduction = composeAppEnv(
  ['deploy/docker/docker-compose.yml', 'deploy/docker/docker-compose.production.yml'],
  COMPOSE_VARS,
)
const helmValues = parseYaml(read('deploy/helm/llamenos/values.yaml')) as {
  app: { trustProxyHeaders: boolean; env: Record<string, string> }
}
const helmTemplate = read('deploy/helm/llamenos/templates/deployment-app.yaml')

const OPTIONS: Option[] = [
  { name: 'docker compose (base)', trustProxyHeaders: compose.TRUST_PROXY_HEADERS, corsAllowedOrigins: compose.CORS_ALLOWED_ORIGINS },
  {
    name: 'docker compose (production overlay)',
    trustProxyHeaders: composeProduction.TRUST_PROXY_HEADERS,
    corsAllowedOrigins: composeProduction.CORS_ALLOWED_ORIGINS,
  },
  { name: 'ansible', trustProxyHeaders: ansibleValue('TRUST_PROXY_HEADERS'), corsAllowedOrigins: ansibleValue('CORS_ALLOWED_ORIGINS') },
  {
    name: 'helm (default values)',
    // The template preserves an explicit boolean false; absent or null uses the chart default.
    trustProxyHeaders: /name: TRUST_PROXY_HEADERS\s+value: \{\{ if kindIs "bool" \.Values\.app\.trustProxyHeaders \}\}\{\{ \.Values\.app\.trustProxyHeaders \| quote \}\}\{\{ else \}\}\{\{ "true" \| quote \}\}\{\{ end \}\}/.test(helmTemplate)
      ? String(helmValues.app.trustProxyHeaders)
      : undefined,
    corsAllowedOrigins: /name: CORS_ALLOWED_ORIGINS/.test(helmTemplate) ? 'https://app.hotline.example' : undefined,
  },
]

const original = process.env.TRUST_PROXY_HEADERS
afterEach(() => {
  if (original === undefined) delete process.env.TRUST_PROXY_HEADERS
  else process.env.TRUST_PROXY_HEADERS = original
})

/** A request as the app sees it from the proxy: the proxy's socket, the client's address appended by it. */
function requestFromProxy(forwardedFor: string | null): Request {
  const req = new Request('http://app/api/auth/login', {
    headers: {
      'User-Agent': 'client-chosen-agent',
      ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}),
    },
  })
  bindSocketAddress(req, { requestIP: () => ({ address: '172.18.0.4' }) })
  return req
}

describe.each(OPTIONS)('$name', ({ trustProxyHeaders, corsAllowedOrigins }) => {
  it('trusts the proxy it always has in front of it', () => {
    expect(trustProxyHeaders).toBe('true')
  })

  it('resolves the client behind the proxy to its address, not a fingerprint', () => {
    process.env.TRUST_PROXY_HEADERS = trustProxyHeaders
    // The client wrote the left entry; the proxy appended the right one.
    expect(getClientIp(requestFromProxy('9.9.9.9, 198.51.100.9'))).toBe('198.51.100.9')
    // No header at all still resolves to a socket address.
    const ip = getClientIp(requestFromProxy(null))
    expect(ip).toBe('172.18.0.4')
    expect(ip.startsWith(CLIENT_FINGERPRINT_PREFIX)).toBe(false)
  })

  it('names the browser origins itself', () => {
    expect(corsAllowedOrigins).toBeTruthy()
    expect(configuredOrigins({ CORS_ALLOWED_ORIGINS: corsAllowedOrigins }).length).toBeGreaterThan(0)
  })
})

describe('docker compose origins', () => {
  it('base: the origin its Caddy serves', () => {
    expect(compose.CORS_ALLOWED_ORIGINS).toBe('https://hotline.example')
    expect(composeAppEnv(['deploy/docker/docker-compose.yml'], { ...COMPOSE_VARS, DOMAIN: '' }).CORS_ALLOWED_ORIGINS)
      .toBe('https://localhost')
  })

  it('production overlay: the SPA origin, from APP_DOMAIN', () => {
    expect(composeProduction.CORS_ALLOWED_ORIGINS).toBe('https://app.hotline.example')
  })

  it('an operator-set CORS_ALLOWED_ORIGINS wins in both', () => {
    const vars = { ...COMPOSE_VARS, CORS_ALLOWED_ORIGINS: 'https://one.example,https://two.example' }
    expect(composeAppEnv(['deploy/docker/docker-compose.yml'], vars).CORS_ALLOWED_ORIGINS).toBe(vars.CORS_ALLOWED_ORIGINS)
    expect(composeAppEnv(['deploy/docker/docker-compose.yml', 'deploy/docker/docker-compose.production.yml'], vars).CORS_ALLOWED_ORIGINS)
      .toBe(vars.CORS_ALLOWED_ORIGINS)
  })

  it('production Caddy proxies preflights so Hono applies the same configured origins', () => {
    const caddyfile = read('deploy/docker/Caddyfile.production')
    expect(caddyfile).not.toContain('@cors-preflight')
    expect(caddyfile).toContain('# Everything else, including OPTIONS → Hono backend')
  })

  it('the production overlay still refuses to render without APP_DOMAIN', () => {
    expect(() => composeAppEnv(
      ['deploy/docker/docker-compose.yml', 'deploy/docker/docker-compose.production.yml'],
      { ...COMPOSE_VARS, APP_DOMAIN: '' },
    )).toThrow(/APP_DOMAIN is required/)
  })

  it('the production overlay no longer sets variables nothing reads', () => {
    for (const name of ['APP_ORIGIN', 'API_COOKIE_DOMAIN']) {
      expect(composeProduction, name).not.toHaveProperty(name)
      expect(read('deploy/docker/docker-compose.production.yml')).not.toContain(name)
    }
  })
})

describe('helm chart', () => {
  it('defaults trustProxyHeaders to true and carries a CORS_ALLOWED_ORIGINS value', () => {
    expect(helmValues.app.trustProxyHeaders).toBe(true)
    expect(helmValues.app.env).toHaveProperty('CORS_ALLOWED_ORIGINS')
  })

  it('refuses to render production without CORS_ALLOWED_ORIGINS', () => {
    expect(helmTemplate).toMatch(/required "app\.env\.CORS_ALLOWED_ORIGINS is required/)
  })
})
