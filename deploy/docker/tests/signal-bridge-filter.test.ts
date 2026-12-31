/**
 * The app server reaches the Signal bridge only through an allowlist (#4281).
 *
 * The app and the notifier share one Signal account on one bridge, whose API has no
 * authentication and answers "which number is behind this username", "list the contacts"
 * and "link a device". So the bridge is on a network the app is not on, and
 * `signal-bridge-filter` (Caddyfile.signal-bridge) is the only thing on both.
 *
 * What this pins, without starting anything:
 *   1. in every stack that runs the bridge, no network is shared by the app and the
 *      bridge, and nothing but the filter and the notifier shares one with the bridge;
 *   2. the filter forwards exactly ALLOWED, and refuses the rest;
 *   3. every call apps/worker makes to a bridge is either in ALLOWED or in REFUSED with
 *      the reason, so a new call is a decision and not a 404 found in production.
 *
 * That the running containers behave this way is signal-bridge/run.sh, which starts the
 * real networks and the real filter against stubs.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parse } from 'yaml'

const ROOT = resolve(__dirname, '../../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name: string) => {
    if (name === 'node_modules') return []
    const full = join(dir, name)
    return statSync(full).isDirectory() ? walk(full) : [full]
  })
}

// ── What the filter lets through ──────────────────────────────────────────

const NUMBER = '%2B[1-9][0-9]{4,14}'

/** App -> bridge: the worker's own route shape, and the rule that lets it through. */
const ALLOWED: Record<string, string> = {
  'GET /v1/about': '^/v1/about$',
  'POST /v2/send': '^/v2/send$',
  'POST /v1/register/{}': `^/v1/register/${NUMBER}$`,
  'POST /v1/register/{}/verify/{}': `^/v1/register/${NUMBER}/verify/([0-9]{3,8}|[0-9]{3}-[0-9]{3})$`,
  'POST /v1/unregister/{}': `^/v1/unregister/${NUMBER}$`,
}

/** Bridge calls in apps/worker that the filter refuses on purpose. */
const REFUSED: Record<string, string> = {
  'GET /v1/accounts/{}': 'the pinned bridge has no such route: it answered 404 before the filter did',
  'DELETE /v1/accounts/{}': 'the pinned bridge has no such route: it answered 404 before the filter did',
  'GET /v1/devices/{}': 'only reached after GET /v1/accounts/{} succeeds, which it never does',
  'GET /v1/attachments/{}': 'the URL is recorded to note that a message had an attachment; nothing downloads it',
  'POST /v1/reactions/{}': 'SignalAdapter.sendReaction has no caller',
  'POST /v1/receipts/{}': 'SignalAdapter.sendReceipt has no caller',
  'PUT /v1/identities/{}/trust/{}': 'SignalIdentityService.trustOnBridge has no caller',
}

const WEBHOOK = { method: 'POST', uri: '^/api/messaging/signal/webhook(\\?hub=[0-9a-z][0-9a-z-]{0,63})?$' }

interface Site {
  matchers: Map<string, { method: string; uri: string }>
  /** Matcher name of each `handle`, in order; '' for the catch-all. */
  handles: Array<{ matcher: string; body: string }>
}

/** One `:port { ... }` block of the filter's Caddyfile. Throws on a shape it does not know. */
function site(caddyfile: string, port: string): Site {
  const text = caddyfile.replace(/^\s*#.*$/gm, '')
  const block = new RegExp(`^${port} \\{\\n([\\s\\S]*?)^\\}`, 'm').exec(text)?.[1]
  if (!block) throw new Error(`no ${port} site in the filter's Caddyfile`)
  const matchers: Site['matchers'] = new Map()
  const handles: Site['handles'] = []
  const rest = block
    .replace(/^\t@(\w+) \{\n\t\tmethod (\w+)\n\t\tvars_regexp \{uri\} (\S+)\n\t\}$/gm, (_m, name: string, method: string, uri: string) => {
      matchers.set(name, { method, uri })
      return ''
    })
    .replace(/^\thandle(?: @(\w+))? \{\n([\s\S]*?)^\t\}$/gm, (_m, matcher: string | undefined, body: string) => {
      handles.push({ matcher: matcher ?? '', body })
      return ''
    })
  // Anything left over is a directive this test would otherwise silently not judge.
  if (rest.trim() !== '') throw new Error(`unrecognised directives in the ${port} site: ${rest.trim()}`)
  return { matchers, handles }
}

/** The rules of a site that forward anything, as `METHOD regex`. */
function forwarded(s: Site): string[] {
  return s.handles.filter((h) => h.body.includes('reverse_proxy')).map((h) => {
    const rule = s.matchers.get(h.matcher)
    return rule ? `${rule.method} ${rule.uri}` : 'ANYTHING'
  }).sort()
}

const FILTER = 'deploy/docker/Caddyfile.signal-bridge'

describe('the filter forwards the allowlist and nothing else', () => {
  const app = site(read(FILTER), ':8080')
  const bridge = site(read(FILTER), ':8081')

  it('app -> bridge: exactly the allowed calls', () => {
    const want = Object.entries(ALLOWED).map(([route, uri]) => `${route.split(' ')[0]} ${uri}`).sort()
    expect(forwarded(app)).toEqual(want)
  })

  it('bridge -> app: the Signal webhook only', () => {
    expect(forwarded(bridge)).toEqual([`${WEBHOOK.method} ${WEBHOOK.uri}`])
  })

  it.each([['app -> bridge', app], ['bridge -> app', bridge]])('%s: the last handler refuses whatever matched nothing', (_label, s) => {
    const last = s.handles.at(-1)
    expect(last?.matcher).toBe('')
    expect(last?.body.trim()).toMatch(/^respond ".*" 404$/)
  })

  it('sees a widened allowlist (the parser is not blind)', () => {
    const text = read(FILTER)
    const wider = text.replace('\thandle {\n', '\t@contacts {\n\t\tmethod GET\n\t\tvars_regexp {uri} ^/v1/contacts\n\t}\n\thandle @contacts {\n\t\treverse_proxy signal-cli:8080\n\t}\n\n\thandle {\n')
    expect(forwarded(site(wider, ':8080'))).toContain('GET ^/v1/contacts')
    expect(forwarded(site(text.replace('respond "Not allowed by the Signal bridge filter" 404', 'reverse_proxy signal-cli:8080'), ':8080'))).toContain('ANYTHING')
    expect(() => site(text.replace(':8080 {\n', ':8080 {\n\treverse_proxy signal-cli:8080\n'), ':8080')).toThrow(/unrecognised/)
  })
})

// ── What the worker calls ─────────────────────────────────────────────────

/** `METHOD /route/{}` for each request a source file builds from a `bridgeUrl`. */
function bridgeCalls(text: string): string[] {
  const urls = [...text.matchAll(/`\$\{(?:\w+\.)*bridgeUrl\}(\/v\d[^`]*)`/g)]
  return urls.map((m, i) => {
    const end = Math.min(m.index + m[0].length + 200, urls[i + 1]?.index ?? Infinity)
    const method = /^\s*,\s*\{[^}]*?method: '([A-Z]+)'/.exec(text.slice(m.index + m[0].length, end))?.[1] ?? 'GET'
    return `${method} ${m[1].replace(/\$\{[^}]*\}/g, '{}')}`
  })
}

describe('every bridge call in apps/worker is allowed, or refused for a stated reason', () => {
  const calls = new Set(
    walk(join(ROOT, 'apps/worker'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('__tests__'))
      .flatMap((f) => bridgeCalls(readFileSync(f, 'utf8'))),
  )

  it('the two lists are the calls the worker makes, no more and no fewer', () => {
    expect([...calls].sort()).toEqual([...Object.keys(ALLOWED), ...Object.keys(REFUSED)].sort())
  })

  it.each(['sendReaction', 'sendReceipt', 'trustOnBridge'])('%s still has no caller (when it gains one, decide its route)', (name) => {
    const callers = walk(join(ROOT, 'apps/worker'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('__tests__'))
      .filter((f) => new RegExp(`\\.${name}\\(`).test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
    expect(callers).toEqual([])
  })
})

// ── Which containers can reach which ──────────────────────────────────────

interface Service {
  image?: string
  networks?: string[] | Record<string, unknown>
  network_mode?: string
  ports?: unknown[]
  extra_hosts?: unknown
}
interface Compose {
  services: Record<string, Service>
  networks?: Record<string, { internal?: boolean; external?: boolean; name?: string } | null>
}

const yaml = (text: string) => parse(text, { merge: true, uniqueKeys: false }) as Compose

/** Compose merges `networks` as a union; a service that names none is on `default`. */
const networksOf = (...parts: Array<Service | undefined>): string[] => {
  const named = parts.flatMap((s) => (Array.isArray(s?.networks) ? s.networks : Object.keys(s?.networks ?? {})))
  return named.length > 0 ? [...new Set(named)] : ['default']
}

interface Stack {
  label: string
  parts: Compose[]
}
const DOCKER = 'deploy/docker'
const composeFiles = readdirSync(join(ROOT, DOCKER)).filter((f) => /^docker-compose\..+\.yml$/.test(f))
const base = yaml(read(`${DOCKER}/docker-compose.yml`))
const STACKS: Stack[] = [
  { label: 'docker-compose.yml', parts: [base] },
  ...composeFiles
    .filter((f) => f !== 'docker-compose.dev.yml')
    .map((f) => ({ label: `docker-compose.yml + ${f}`, parts: [base, yaml(read(`${DOCKER}/${f}`))] })),
  { label: 'docker-compose.dev.yml', parts: [yaml(read(`${DOCKER}/docker-compose.dev.yml`))] },
]

const jinjaFree = (text: string) =>
  text.replace(/\{#[\s\S]*?#\}/g, '').replace(/^[ \t]*\{%.*%\}[ \t]*$/gm, '').replace(/\{\{[\s\S]*?\}\}/g, 'x')
const ANSIBLE_SIGNAL = 'deploy/ansible/roles/llamenos-signal/templates/compose/signal.j2'

describe('no network is shared by the app and the bridge', () => {
  it('finds the overlays it is meant to merge', () => {
    expect(composeFiles).toEqual(expect.arrayContaining(['docker-compose.production.yml', 'docker-compose.test.yml', 'docker-compose.dev.yml']))
  })

  for (const { label, parts } of STACKS) {
    describe(label, () => {
      const names = [...new Set(parts.flatMap((p) => Object.keys(p.services)))]
      const service = (name: string) => parts.map((p) => p.services[name])
      const nets = (name: string) => networksOf(...service(name))
      const bridge = nets('signal-cli')

      it('only the filter and the notifier share a network with the bridge', () => {
        const neighbours = names.filter((n) => n !== 'signal-cli' && nets(n).some((net) => bridge.includes(net)))
        expect(neighbours.sort()).toEqual(['signal-bridge-filter', 'signal-notifier'])
      })

      it('the bridge publishes no port, and no container uses its network namespace', () => {
        expect(service('signal-cli').flatMap((s) => s?.ports ?? [])).toEqual([])
        expect(names.flatMap((n) => service(n).map((s) => s?.network_mode)).filter((m) => /^(service|container):/.test(m ?? ''))).toEqual([])
        expect(service('signal-cli').map((s) => s?.network_mode).filter(Boolean)).toEqual([])
      })
    })
  }

  it('Ansible: the bridge is not on llamenos-internal, and only the filter is on both', () => {
    const { services, networks } = yaml(jinjaFree(read(ANSIBLE_SIGNAL)))
    expect(networksOf(services['signal-cli']).sort()).toEqual(['signal-bridge', 'signal-egress'])
    expect(networksOf(services['signal-bridge-filter']).sort()).toEqual(['llamenos-internal', 'signal-bridge'])
    expect(Object.keys(services).sort()).toEqual(['signal-bridge-filter', 'signal-cli'])
    expect(services['signal-cli'].ports).toBeUndefined()
    expect(networks?.['signal-bridge']).toEqual({ name: 'llamenos-signal-bridge', internal: true })
  })

  it('Ansible: no other template joins the bridge network', () => {
    const joined = walk(join(ROOT, 'deploy/ansible'))
      .filter((f) => /\.(j2|ya?ml)$/.test(f) && relative(ROOT, f) !== ANSIBLE_SIGNAL)
      .filter((f) => /llamenos-signal-bridge|signal-egress|^\s*- signal-bridge$/m.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
    expect(joined).toEqual([])
  })

  it('Ansible installs the same allowlist file', () => {
    expect(read('deploy/ansible/roles/llamenos-signal/tasks/main.yml')).toContain('/../../../docker/Caddyfile.signal-bridge"')
  })

  it('Helm runs no bridge (when it does, it needs the filter and a NetworkPolicy)', () => {
    const templates = walk(join(ROOT, 'deploy/helm/llamenos/templates'))
    expect(templates.length).toBeGreaterThan(5)
    expect(templates.filter((f) => /signal-cli|\.Values\.signal\b/.test(readFileSync(f, 'utf8')))).toEqual([])
  })
})

describe('the filter runs the pinned Caddy image', () => {
  it.each([
    ['docker-compose.yml', base.services['signal-bridge-filter'].image],
    ['docker-compose.dev.yml', yaml(read(`${DOCKER}/docker-compose.dev.yml`)).services['signal-bridge-filter'].image],
    ['Ansible', /llamenos_caddy_image \| default\('([^']+)'\)/.exec(read(ANSIBLE_SIGNAL))?.[1]],
  ])('%s', (_label, image) => {
    expect(image).toMatch(/@sha256:[0-9a-f]{64}$/)
    expect(image).toBe(base.services.caddy.image)
  })
})
