/**
 * Registering a Signal contact reaches the signal-notifier from outside, and nothing else
 * about the notifier does (#4282).
 *
 * A packaged desktop build may reach only its backend's origin, so the proxy there sends one
 * path to the notifier. What this pins, without starting anything:
 *   1. every shipped proxy site that serves the app either sends that path (GET and POST, with
 *      the client's address overwritten) to the notifier or refuses it, and never passes anything under /notifier to the app server, which would
 *      then hold the username in the clear;
 *   2. Caddy and the notifier meet on a network of their own, and the notifier believes a
 *      forwarded client address only from there;
 *   3. Ansible and Helm deploy no notifier.
 *
 * That it works through the running containers is notifier-route/, which the production-smoke
 * job in .github/workflows/ci.yml runs.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parse } from 'yaml'
import { NOTIFIER_REGISTER_PATH } from '@protocol/schemas/signal-notification'

const DEPLOY = resolve(__dirname, '../..')
const read = (rel: string) => readFileSync(join(DEPLOY, rel), 'utf8')

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name: string) => {
    if (['node_modules', 'tests', 'scripts', 'secrets'].includes(name)) return []
    const full = join(dir, name)
    return statSync(full).isDirectory() ? walk(full) : [full]
  })
}
/** Comments dropped and whitespace collapsed. */
const normalise = (text: string) => text.replace(/^\s*#.*$/gm, '').replace(/\s+/g, ' ')

const caddyConfigs = walk(DEPLOY).filter((f) => /(?:Caddyfile[^/]*|caddy\.j2)$/.test(f) && /reverse_proxy app:3000/.test(readFileSync(f, 'utf8')))
/** Top-level blocks that proxy to the app. */
const appSites = caddyConfigs.flatMap((file) =>
  (readFileSync(file, 'utf8').match(/^\S[^\n]*\{\n(?:(?:[ \t][^\n]*|\{%[^\n]*|#[^\n]*)?\n)*?\}/gm) ?? [])
    .filter((block) => /reverse_proxy app:3000/.test(block))
    .map((block) => ({ file: relative(DEPLOY, file), site: block.split('\n')[0], config: normalise(block) })),
)

// GET and POST only, and no header naming a client address is the client's own: Caddy overwrites
// X-Forwarded-For unasked, X-Real-IP only when told to.
const FORWARDED =
  `@register-client { path ${NOTIFIER_REGISTER_PATH} method GET POST } ` +
  'handle @register-client { rewrite * /api/register-client reverse_proxy signal-notifier:3100 { header_up X-Real-IP {remote_host} } }'
const REFUSED = 'handle /notifier* { respond 404 }'

describe('the proxies', () => {
  it('are all found', () => {
    expect([...new Set(appSites.map((s) => s.file))].sort()).toEqual([
      'ansible/roles/llamenos-caddy/templates/caddy.j2',
      'ansible/roles/llamenos/templates/caddy.j2',
      'docker/Caddyfile',
      'docker/Caddyfile.production',
    ])
    expect(appSites.length).toBeGreaterThanOrEqual(7)
  })

  it.each(appSites)('$file $site never passes /notifier to the app', ({ config }) => {
    expect(config).toContain(REFUSED)
  })

  it.each(appSites)('$file $site forwards the one path where a notifier runs, and nothing else to it', ({ file, config }) => {
    const mentions = config.split('signal-notifier').length - 1
    if (file.startsWith('docker/')) {
      expect(config).toContain(FORWARDED)
      expect(mentions).toBe(1)
    } else {
      expect(mentions).toBe(0)
    }
  })
})

interface Service { networks?: string[] | Record<string, unknown>; environment?: string[] }
interface Compose {
  services: Record<string, Service>
  networks: Record<string, { internal?: boolean; ipam?: { config: Array<{ subnet: string }> } }>
}
const base = parse(read('docker/docker-compose.yml'), { merge: true, uniqueKeys: false }) as Compose
const networksOf = (s: Service) => (Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {}))

describe('docker-compose.yml', () => {
  const members = (network: string) =>
    Object.entries(base.services).filter(([, s]) => networksOf(s).includes(network)).map(([name]) => name).sort()

  it('Caddy and the notifier share one internal network, and nothing else is on it', () => {
    expect(members('notifier-edge')).toEqual(['caddy', 'signal-notifier'])
    expect(base.networks['notifier-edge'].internal).toBe(true)
    expect(networksOf(base.services.caddy).filter((n) => networksOf(base.services['signal-notifier']).includes(n))).toEqual(['notifier-edge'])
  })

  it('the notifier believes the client address only from that network, in the header Caddy overwrites', () => {
    const subnet = base.networks['notifier-edge'].ipam?.config[0].subnet
    const env = base.services['signal-notifier'].environment ?? []
    expect(subnet).toMatch(/^\$\{NOTIFIER_EDGE_SUBNET:-[\d.]+\/\d+\}$/)
    expect(env).toContain(`SIGNAL_NOTIFIER_TRUSTED_PROXIES=\${SIGNAL_NOTIFIER_TRUSTED_PROXIES:-${subnet}}`)
    expect(env).toContain('SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER=${SIGNAL_NOTIFIER_TRUSTED_PROXY_HEADER:-x-forwarded-for}')
  })
})

it('the Helm ingress sends /notifier to a port nothing listens on, not to the app', () => {
  const ingress = normalise(read('helm/llamenos/templates/ingress.yaml'))
  expect(ingress).toContain('- path: /notifier pathType: Prefix backend: service: name: {{ include "llamenos.fullname" $ }}-refused port: number: 9')
  expect(ingress).toContain('- name: refused port: 9 targetPort: 9')
  const values = parse(read('helm/llamenos/values.yaml')) as { app: { port: number } }
  expect(values.app.port).not.toBe(9)
})

it('the notifier-edge subnet is documented for every Compose deployment, not only Signal ones', () => {
  const webBlock = read('docker/.env.example').split('\n\n').find((block) => block.includes('WEB_NETWORK_SUBNET='))
  expect(webBlock).toContain('NOTIFIER_EDGE_SUBNET=')
  expect(webBlock).toContain('with or without the `signal` profile')
  expect(read('../docs/OPERATOR_HANDBOOK.md')).toMatch(/with or without the `signal` profile[^\n]*NOTIFIER_EDGE_SUBNET/)
})

it('Ansible and Helm deploy no notifier', () => {
  const runsOne = [...walk(join(DEPLOY, 'ansible/roles')), ...walk(join(DEPLOY, 'helm'))]
    .filter((f) => /^\s*signal-notifier:|image:.*signal-notifier/m.test(readFileSync(f, 'utf8')))
    .map((f) => relative(DEPLOY, f))
  expect(runsOne).toEqual([])
})
