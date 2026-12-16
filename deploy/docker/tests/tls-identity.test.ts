/**
 * The Compose path refuses a domain or ACME contact Let's Encrypt will refuse (#3585).
 *
 * `admin@example.org` as ACME_EMAIL is accepted by Caddy and refused by Let's Encrypt
 * (`invalidContact`); Caddy then never obtains a certificate, every container reports
 * healthy and :443 aborts every handshake. Ansible's preflight has refused that since
 * #1803; Compose did not. Both now run ONE script, tls-identity-check.sh (the Ansible
 * side is proven by deploy/ansible/scripts/check-acme-email-guard.py, which judges the
 * same cases through the playbook and through this script and requires them to agree).
 * Pinned here, each by breaking it on purpose:
 *
 *   1. the `compose` mode refuses what Let's Encrypt refuses, names the variable and why,
 *      and accepts a stack that serves only `localhost` with no contact address;
 *   2. `tls-preflight` really gates Caddy and sees the raw .env values, and the production
 *      overlay passes every variable its Caddyfile uses as a site address.
 */
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

const ROOT = resolve(__dirname, '../../..')
const SCRIPT = join(ROOT, 'deploy/docker/tls-identity-check.sh')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

type Verdict = { status: number | null; out: string }
const run = (args: string[], env: Record<string, string> = {}): Verdict => {
  const r = spawnSync('sh', [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' })
  return { status: r.status, out: r.stdout + r.stderr }
}

describe('tls-identity-check.sh compose', () => {
  it('serves only localhost: no contact address is needed', () => {
    expect(run(['compose'], {}).status).toBe(0)
    expect(run(['compose'], { DOMAIN: 'localhost' }).status).toBe(0)
    expect(run(['compose'], { DOMAIN: 'LocalHost', ACME_EMAIL: '' }).status).toBe(0)
  })

  it('a public domain needs a real contact address', () => {
    const ok = run(['compose'], { DOMAIN: 'hotline-ops.org', ACME_EMAIL: 'ops@hotline-ops.org' })
    expect(ok.status, ok.out).toBe(0)
    const none = run(['compose'], { DOMAIN: 'hotline-ops.org' })
    expect(none.status).toBe(1)
    expect(none.out).toContain('ACME_EMAIL the value is empty or not set')
  })

  it.each([
    ['admin@example.org', 'domain "example.org"'],
    ['ops@mail.example.com', 'domain "mail.example.com"'],
    ['ops@hotline.test', 'domain "hotline.test"'],
    ['admin@yourdomain.org', 'placeholder'],
    ['not-an-address', 'local@domain'],
  ])('refuses the contact %s, by name and reason, without a stack trace', (email, reason) => {
    const r = run(['compose'], { DOMAIN: 'hotline-ops.org', ACME_EMAIL: email })
    expect(r.status).toBe(1)
    expect(r.out).toContain('REFUSING TO START: ACME_EMAIL')
    expect(r.out).toContain(reason)
  })

  it('a contact address that is set is judged even when only localhost is served', () => {
    expect(run(['compose'], { DOMAIN: 'localhost', ACME_EMAIL: 'admin@example.org' }).status).toBe(1)
  })

  it.each(['APP_DOMAIN', 'API_DOMAIN', 'CRYPTO_DOMAIN', 'DOWNLOADS_DOMAIN', 'UPDATES_DOMAIN', 'DOMAIN'])(
    'refuses a reserved %s, naming it',
    (name) => {
      const r = run(['compose'], { ACME_EMAIL: 'ops@hotline-ops.org', [name]: 'hotline.example.org' })
      expect(r.status).toBe(1)
      expect(r.out).toContain(`REFUSING TO START: ${name} `)
    },
  )

  it('never prints a value it accepted', () => {
    const r = run(['compose'], { DOMAIN: 'hotline-ops.org', ACME_EMAIL: 'secret-local-part@hotline-ops.org' })
    expect(r.status).toBe(0)
    expect(r.out).not.toContain('secret-local-part')
    expect(r.out).not.toContain('hotline-ops.org')
  })

  it('has a usage error, not a pass, for an unknown mode', () => {
    expect(run([]).status).toBe(2)
    expect(run(['wat']).status).toBe(2)
    expect(run(['email']).status).toBe(2)
  })
})

type Service = { depends_on?: Record<string, { condition: string }>; environment?: string[]; entrypoint?: string[]; volumes?: string[] }
const compose = (file: string) =>
  (parseYaml(read(`deploy/docker/${file}`), { merge: true }) as { services: Record<string, Service> }).services

describe('docker-compose.yml wiring', () => {
  const base = compose('docker-compose.yml')

  it('Caddy does not start until tls-preflight has exited 0', () => {
    expect(base.caddy?.depends_on?.['tls-preflight']?.condition).toBe('service_completed_successfully')
  })

  it('tls-preflight runs the shared script in `compose` mode and is told the raw values', () => {
    const pre = base['tls-preflight']!
    expect(pre.entrypoint?.join(' ')).toContain('tls-identity-check.sh compose')
    expect(pre.volumes?.join(' ')).toContain('./tls-identity-check.sh:')
    const env = (pre.environment ?? []).join('\n')
    for (const name of ['DOMAIN', 'ACME_EMAIL', 'APP_DOMAIN', 'API_DOMAIN', 'CRYPTO_DOMAIN', 'DOWNLOADS_DOMAIN', 'UPDATES_DOMAIN']) {
      // `${NAME:-}`: no fallback, so what is judged is what the operator wrote.
      expect(env).toContain(`${name}=\${${name}:-}`)
    }
  })

  it('the production overlay passes every variable a Caddyfile.production site address names', () => {
    const caddyfile = read('deploy/docker/Caddyfile.production')
    const addresses = [...caddyfile.matchAll(/^\{\$([A-Z_]+)\}\s*\{$/gm)].map((m) => m[1]!)
    expect(addresses.length).toBeGreaterThanOrEqual(5)
    const passed = new Set((compose('docker-compose.production.yml').caddy?.environment ?? []).map((e) => e.split('=')[0]))
    expect(addresses.filter((name) => !passed.has(name))).toEqual([])
  })
})

describe('both Compose Caddyfiles pin Let\'s Encrypt production', () => {
  it.each(['Caddyfile', 'Caddyfile.production'])('%s', (file) => {
    const globals = read(`deploy/docker/${file}`).split('\n')
    const line = globals.find((l) => /^\tacme_ca\s/.test(l))
    expect(line?.trim()).toBe('acme_ca https://acme-v02.api.letsencrypt.org/directory')
  })
})
