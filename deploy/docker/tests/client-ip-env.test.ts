/**
 * Every deploy option hands the app an environment in which a request resolves to a
 * client IP, never to a fingerprint of headers the client chose (#3584).
 *
 * `getClientIp` honours `X-Forwarded-For` only when `TRUST_PROXY_HEADERS=true` AND the
 * connecting peer is in `TRUSTED_PROXY_ADDRESSES` (#4148), and the app's own proxy is
 * always in front of it. Ansible and the Compose production overlay set the switch; base
 * Compose and Helm did not, so on those two every per-client rate limit keyed on a header
 * the client writes, every provider webhook shared one bucket, and the webhook IP
 * allowlist compared a fingerprint string against CIDRs and refused everything.
 *
 * What this does, per option: read the variables the option renders, set them as the
 * process environment, and ask the REAL `getClientIp` for the address of a request
 * that arrives from the proxy's own address carrying the forwarded address the proxy
 * added, and of the same request arriving from any other peer.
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
import { bindSocketAddress, CLIENT_FINGERPRINT_PREFIX, getClientIp, invalidTrustedProxyEntries, trustedProxyEntries } from '@worker/lib/client-ip'
import { configuredOrigins, invalidConfiguredOrigins } from '@worker/lib/allowed-origins'
import { isIpInCidrs } from '@worker/lib/ip-cidr'
import { validateConfig } from '@worker/lib/config'
import { secretFiles } from '@worker/__tests__/helpers/secret-files'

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
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([\s\S]*))?$/.exec(body)
    if (!m) throw new Error(`cannot interpolate ${body}`)
    const [, name, op, arg] = m
    const value = vars[name] ?? ''
    if (op === ':-' || op === '-') out += value !== '' ? value : interpolate(arg, vars)
    else if (op === ':+' || op === '+') out += value !== '' ? interpolate(arg, vars) : ''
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
  trustedProxyAddresses: string | undefined
  /** The address the option's proxy connects from, as the app sees it. */
  proxyAddress: string
  corsAllowedOrigins: string | undefined
}

const compose = composeAppEnv(['deploy/docker/docker-compose.yml'], COMPOSE_VARS)
const composeProduction = composeAppEnv(
  ['deploy/docker/docker-compose.yml', 'deploy/docker/docker-compose.production.yml'],
  COMPOSE_VARS,
)
const composeFile = parseYaml(read('deploy/docker/docker-compose.yml')) as {
  services: { caddy: { networks: { web: { ipv4_address: string } } } }
  networks: { web: { ipam: { config: { subnet: string; ip_range: string }[] } } }
}
const composeCaddyAddress = interpolate(composeFile.services.caddy.networks.web.ipv4_address, COMPOSE_VARS)
const composeWebSubnet = interpolate(composeFile.networks.web.ipam.config[0].subnet, COMPOSE_VARS)
const composeWebRange = interpolate(composeFile.networks.web.ipam.config[0].ip_range, COMPOSE_VARS)

/** The Ansible var file's `name: "value"` assignment. */
function ansibleVar(file: string, name: string): string {
  const value = new RegExp(`^${name}: "([^"]+)"`, 'm').exec(read(file))?.[1]
  if (!value) throw new Error(`${name} is not set in ${file}`)
  return value
}
const ANSIBLE_VARS = 'deploy/ansible/vars.example.yml'
const ansibleCaddyAddress = ansibleVar(ANSIBLE_VARS, 'caddy_web_ip')

const helmValues = parseYaml(read('deploy/helm/llamenos/values.yaml')) as {
  app: { trustProxyHeaders: boolean; trustedProxyAddresses: string[]; env: Record<string, string> }
}
const helmCiValues = parseYaml(read('deploy/helm/llamenos/ci-values.yaml')) as {
  app: { trustedProxyAddresses: string[] }
}
const helmTemplate = read('deploy/helm/llamenos/templates/deployment-app.yaml')

const OPTIONS: Option[] = [
  {
    name: 'docker compose (base)',
    trustProxyHeaders: compose.TRUST_PROXY_HEADERS,
    trustedProxyAddresses: compose.TRUSTED_PROXY_ADDRESSES,
    proxyAddress: composeCaddyAddress,
    corsAllowedOrigins: compose.CORS_ALLOWED_ORIGINS,
  },
  {
    name: 'docker compose (production overlay)',
    trustProxyHeaders: composeProduction.TRUST_PROXY_HEADERS,
    trustedProxyAddresses: composeProduction.TRUSTED_PROXY_ADDRESSES,
    proxyAddress: composeCaddyAddress,
    corsAllowedOrigins: composeProduction.CORS_ALLOWED_ORIGINS,
  },
  {
    name: 'ansible',
    trustProxyHeaders: ansibleValue('TRUST_PROXY_HEADERS'),
    // The template renders the pinned address variable; resolve it the way Ansible would.
    trustedProxyAddresses: ansibleValue('TRUSTED_PROXY_ADDRESSES')?.replace('{{ caddy_web_ip }}', ansibleCaddyAddress),
    proxyAddress: ansibleCaddyAddress,
    // The template builds the list from the domain variables; with `domain` set it renders https://<domain>.
    corsAllowedOrigins: /^CORS_ALLOWED_ORIGINS=\{\{[\s\S]*?'https:\/\/' ~ domain/m.test(read('deploy/ansible/templates/env/_worker-required-env.j2'))
      ? 'https://hotline.example'
      : undefined,
  },
  {
    name: 'helm (default values)',
    // The template preserves an explicit boolean false; absent or null uses the chart default.
    trustProxyHeaders: /\$trustProxy := ternary true \$trust \(kindIs "invalid" \$trust\)[\s\S]*name: TRUST_PROXY_HEADERS\s+value: \{\{ \$trustProxy \| quote \}\}/.test(helmTemplate)
      ? String(helmValues.app.trustProxyHeaders)
      : undefined,
    // The chart renders whatever the operator lists, and refuses to render without one.
    trustedProxyAddresses: /name: TRUSTED_PROXY_ADDRESSES\s+value: \{\{ join "," \.Values\.app\.trustedProxyAddresses \| quote \}\}/.test(helmTemplate)
      ? helmCiValues.app.trustedProxyAddresses.join(',')
      : undefined,
    proxyAddress: '192.0.2.77',
    corsAllowedOrigins: /name: CORS_ALLOWED_ORIGINS/.test(helmTemplate) ? 'https://app.hotline.example' : undefined,
  },
]

const SAVED = {
  TRUST_PROXY_HEADERS: process.env.TRUST_PROXY_HEADERS,
  TRUSTED_PROXY_ADDRESSES: process.env.TRUSTED_PROXY_ADDRESSES,
}
afterEach(() => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

/** A request as the app sees it from `peer`, carrying the forwarded address a proxy added. */
function requestFrom(peer: string, forwardedFor: string | null): Request {
  const req = new Request('http://app/api/auth/login', {
    headers: {
      'User-Agent': 'client-chosen-agent',
      ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}),
    },
  })
  bindSocketAddress(req, { requestIP: () => ({ address: peer }) })
  return req
}

describe.each(OPTIONS)('$name', ({ trustProxyHeaders, trustedProxyAddresses, proxyAddress, corsAllowedOrigins }) => {
  it('trusts the proxy it always has in front of it, and names the address it connects from', () => {
    expect(trustProxyHeaders).toBe('true')
    expect(trustedProxyAddresses).toBeTruthy()
    expect(invalidTrustedProxyEntries(trustedProxyAddresses)).toEqual([])
  })

  it('resolves the client behind the proxy to its address, not a fingerprint', () => {
    process.env.TRUST_PROXY_HEADERS = trustProxyHeaders
    process.env.TRUSTED_PROXY_ADDRESSES = trustedProxyAddresses
    // The client wrote the left entry; the proxy appended the right one.
    expect(getClientIp(requestFrom(proxyAddress, '9.9.9.9, 198.51.100.9'))).toBe('198.51.100.9')
    // No header at all still resolves to the socket address.
    const ip = getClientIp(requestFrom(proxyAddress, null))
    expect(ip).toBe(proxyAddress)
    expect(ip.startsWith(CLIENT_FINGERPRINT_PREFIX)).toBe(false)
  })

  it('does not believe the header from any other peer on the network', () => {
    process.env.TRUST_PROXY_HEADERS = trustProxyHeaders
    process.env.TRUSTED_PROXY_ADDRESSES = trustedProxyAddresses
    // A neighbouring container, or a host that reached the app port directly.
    for (const peer of ['172.30.254.99', '172.30.254.1', '127.0.0.1', '10.0.0.9', '::1']) {
      if (isIpInCidrs(peer, trustedProxyEntries(trustedProxyAddresses))) continue
      expect(getClientIp(requestFrom(peer, '203.0.113.1')), peer).toBe(peer)
    }
  })

  it('names the browser origins itself', () => {
    expect(corsAllowedOrigins).toBeTruthy()
    expect(configuredOrigins({ CORS_ALLOWED_ORIGINS: corsAllowedOrigins }).length).toBeGreaterThan(0)
    expect(invalidConfiguredOrigins({ CORS_ALLOWED_ORIGINS: corsAllowedOrigins })).toEqual([])
  })
})

describe('docker compose proxy address', () => {
  it('pins Caddy to the address the app trusts, inside the web subnet and outside the range others draw from', () => {
    expect(compose.TRUSTED_PROXY_ADDRESSES).toBe(composeCaddyAddress)
    expect(isIpInCidrs(composeCaddyAddress, [composeWebSubnet])).toBe(true)
    // Docker hands unpinned containers the lowest free address; the app starts before
    // Caddy, so without the range it would take Caddy's.
    expect(isIpInCidrs(composeCaddyAddress, [composeWebRange])).toBe(false)
    expect(isIpInCidrs('172.30.254.2', [composeWebRange])).toBe(false)
    expect(isIpInCidrs('172.30.254.129', [composeWebRange])).toBe(true)
  })

  it('lets an operator move both together', () => {
    const vars = { ...COMPOSE_VARS, CADDY_WEB_IP: '10.99.0.10', WEB_NETWORK_SUBNET: '10.99.0.0/24', WEB_NETWORK_IP_RANGE: '10.99.0.128/25' }
    expect(composeAppEnv(['deploy/docker/docker-compose.yml'], vars).TRUSTED_PROXY_ADDRESSES).toBe('10.99.0.10')
  })

  it('the test overlays name the private ranges their runners connect from', () => {
    const test = composeAppEnv(['deploy/docker/docker-compose.test.yml'], { ...COMPOSE_VARS, ARI_PASSWORD: 'x', BRIDGE_SECRET: 'x' })
    const carrier = read('deploy/docker/tests/telephony/docker-compose.carrier.yml')
    const carrierList = /^\s+- TRUSTED_PROXY_ADDRESSES=(.+)$/m.exec(carrier)?.[1]
    expect(carrier).toMatch(/^\s+- TRUST_PROXY_HEADERS=true$/m)
    for (const list of [test.TRUSTED_PROXY_ADDRESSES, carrierList]) {
      expect(test.TRUST_PROXY_HEADERS).toBe('true')
      expect(trustedProxyEntries(list).length).toBeGreaterThan(0)
      expect(invalidTrustedProxyEntries(list)).toEqual([])
    }
  })
})

describe('ansible proxy address', () => {
  const subnet = ansibleVar(ANSIBLE_VARS, 'llamenos_web_subnet')
  const range = ansibleVar(ANSIBLE_VARS, 'llamenos_web_ip_range')

  it("pins Caddy inside llamenos-web's subnet and outside the range unpinned containers draw from", () => {
    expect(isIpInCidrs(ansibleCaddyAddress, [subnet])).toBe(true)
    expect(isIpInCidrs(ansibleCaddyAddress, [range])).toBe(false)
  })

  it('declares the same values in vars.yml', () => {
    for (const name of ['llamenos_web_subnet', 'llamenos_web_ip_range', 'caddy_web_ip']) {
      expect(ansibleVar('deploy/ansible/vars.yml', name), name).toBe(ansibleVar(ANSIBLE_VARS, name))
    }
  })

  it('creates the network with that subnet, and pins Caddy to the address on both deploy paths', () => {
    expect(read('deploy/ansible/roles/docker/tasks/main.yml')).toMatch(/name: llamenos-web\n[\s\S]*?subnet: "\{\{ llamenos_web_subnet \}\}"[\s\S]*?iprange: "\{\{ llamenos_web_ip_range \}\}"/)
    expect(read('deploy/ansible/roles/llamenos-caddy/templates/compose/caddy.j2')).toMatch(/llamenos-web:[\s\S]*?ipv4_address: "\{\{ caddy_web_ip \}\}"/)
    const monolith = read('deploy/ansible/roles/llamenos/templates/docker-compose.j2')
    expect(monolith).toMatch(/web:\s*\n\s*#[^\n]*\n\s*#[^\n]*\n\s*ipv4_address: "\{\{ caddy_web_ip \}\}"/)
    expect(monolith).toMatch(/subnet: "\{\{ llamenos_web_subnet \}\}"/)
  })
})

describe('docker compose origins', () => {
  it('base: the origin its Caddy serves', () => {
    expect(compose.CORS_ALLOWED_ORIGINS).toBe('https://hotline.example')
  })

  // #4148: `https://localhost` used to fill in, which passes the production boot check
  // for a stack nobody can reach from a browser.
  it('base: renders nothing, so a production app refuses to boot, when DOMAIN is unset', () => {
    const unset = composeAppEnv(['deploy/docker/docker-compose.yml'], { ...COMPOSE_VARS, DOMAIN: '' }).CORS_ALLOWED_ORIGINS
    expect(unset).toBe('')
    const productionEnv = {
      DATABASE_URL: 'postgresql://llamenos:dev@localhost:5432/llamenos', HMAC_SECRET: 'a'.repeat(64),
      SERVER_SECRET: 'b'.repeat(64), SERVER_KEK: 'c'.repeat(64), HOTLINE_NAME: 'Test Hotline',
      ENVIRONMENT: 'production', STORAGE_ACCESS_KEY: 'rustfsadmin', STORAGE_SECRET_KEY: 'rustfsadmin',
      WEBHOOK_BASE_URL: 'https://hotline.example.org', WEBHOOK_IP_ALLOWLIST: 'disabled', CORS_ALLOWED_ORIGINS: unset,
    }
    expect(() => validateConfig(productionEnv, secretFiles()))
      .toThrow(/CORS_ALLOWED_ORIGINS is required in production/)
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

  it('has no default proxy address: the operator names their ingress, and the chart refuses without it', () => {
    expect(helmValues.app.trustedProxyAddresses).toEqual([])
    expect(helmTemplate).toMatch(/app\.trustedProxyAddresses is required while app\.trustProxyHeaders is true/)
    expect(invalidTrustedProxyEntries(helmCiValues.app.trustedProxyAddresses.join(','))).toEqual([])
  })

  it('refuses a non-boolean trustProxyHeaders (the string "false" is truthy to Helm)', () => {
    expect(helmTemplate).toMatch(/not \(kindIs "bool" \$trust\)/)
    expect(helmTemplate).toMatch(/app\.trustProxyHeaders must be a boolean/)
  })

  it('refuses to render production without CORS_ALLOWED_ORIGINS', () => {
    expect(helmTemplate).toMatch(/required "app\.env\.CORS_ALLOWED_ORIGINS is required/)
  })
})
