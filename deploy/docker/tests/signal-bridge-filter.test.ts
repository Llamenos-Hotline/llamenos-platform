/**
 * The app server reaches the Signal bridge only through an allowlist (#4281).
 *
 * The app and the notifier share one Signal account on one bridge, whose API has no
 * authentication and answers "which number is behind this username", "list the contacts"
 * and "link a device". So the bridge is on a network the app is not on, and
 * `signal-bridge-filter` (signal-bridge-filter.ts) is the only thing on both.
 *
 * What this pins, without starting anything:
 *   1. in every stack that runs the bridge, no network is shared by the app and the
 *      bridge, and nothing but the filter and the notifier shares one with the bridge;
 *   2. the filter forwards exactly ALLOWED, and what it rebuilds still means the same to
 *      SignalAdapter;
 *   3. every call apps/worker makes to a bridge is either in ALLOWED or in REFUSED with
 *      the reason, so a new call is a decision and not a 404 found in production.
 *
 * That the running containers behave this way is signal-bridge/run.sh, which starts the
 * real networks and the real filter against stubs, and has what a delivery may tell the app.
 * Size limits and timeouts are signal-bridge-filter-limits.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parse } from 'yaml'
import { SignalAdapter } from '../../../apps/worker/messaging/signal/adapter'
import { ROUTES, registerBody, sendBody, sendReply, webhookBody, type Decision, type Route } from '../signal-bridge-filter'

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

describe('the filter forwards the allowlist and nothing else', () => {
  const rules = (routes: Route[]) => routes.map((r) => `${r.method} ${r.uri.source.replaceAll('\\/', '/')}`).sort()

  it('app -> bridge: exactly the allowed calls', () => {
    const want = Object.entries(ALLOWED).map(([route, uri]) => `${route.split(' ')[0]} ${uri}`).sort()
    expect(rules(ROUTES.appToBridge)).toEqual(want)
  })

  it('bridge -> app: the Signal webhook only', () => {
    expect(rules(ROUTES.bridgeToApp)).toEqual([`${WEBHOOK.method} ${WEBHOOK.uri}`])
  })
})

/** What SignalAdapter really sends and reads, through the filter: signal-bridge/run.sh has the refusals. */
describe('the filter keeps what SignalAdapter needs', () => {
  const adapter = new SignalAdapter({
    bridgeUrl: 'http://signal-bridge-filter:8080', bridgeApiKey: 'k', webhookSecret: 'w', registeredNumber: '+15551234567',
  } as ConstructorParameters<typeof SignalAdapter>[0])
  const forwarded = (decision: Decision): string => {
    if (!('forward' in decision) || decision.forward === null) throw new Error(`not forwarded: ${JSON.stringify(decision)}`)
    return decision.forward
  }
  const who = { source: '+15550001111', sourceNumber: '+15550001111', sourceUuid: 'uuid-who', sourceName: 'Some Name', sourceDevice: 2 }
  const posted = (envelope: object) =>
    JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: { envelope: { ...who, timestamp: 5, ...envelope }, account: '+15551234567' } })
  const asRequest = (body: string) => new Request('http://app/api/messaging/signal/webhook', { method: 'POST', body })
  const events = async (body: string) => adapter.splitDelivery(asRequest(body))

  it.each([
    ['delivered', { isDelivery: true, isRead: false, isViewed: false }],
    ['read', { isDelivery: false, isRead: true, isViewed: false }],
    ['read', { isDelivery: false, isRead: false, isViewed: true }],
  ])('a receipt still marks its messages %s', async (status, flags) => {
    const body = posted({ receiptMessage: { when: 5, timestamps: [1, 2], ...flags } })
    const [before] = await events(body)
    const [after] = await events(forwarded(webhookBody(body)))
    expect(await adapter.parseStatusWebhook(after.clone())).toEqual(await adapter.parseStatusWebhook(before.clone()))
    expect((await adapter.parseStatusWebhook(after.clone())).map((u) => [u.externalId, u.status])).toEqual([['1', status], ['2', status]])
    expect(await adapter.deliveryTarget(after)).toEqual(await adapter.deliveryTarget(before))
  })

  it('a message parses to the same thing', async () => {
    const body = posted({ dataMessage: { timestamp: 5, message: 'hi', groupInfo: { groupId: 'g', type: 'DELIVER' }, attachments: [{ contentType: 'image/png', id: 'a', size: 1 }] } })
    const [before] = await events(body)
    const [after] = await events(forwarded(webhookBody(body)))
    expect(await adapter.parseIncomingMessage(after)).toEqual(await adapter.parseIncomingMessage(before))
  })

  it.each([
    ['a picture with no text', { message: null, attachments: [{ contentType: 'image/png', id: 'a', size: 1 }] }],
    ['a STOP', { message: 'STOP' }],
  ])('%s parses to the same thing', async (_label, data) => {
    const body = posted({ dataMessage: { timestamp: 5, ...data } })
    const [before] = await events(body)
    const [after] = await events(forwarded(webhookBody(body)))
    expect(await adapter.parseIncomingMessage(after)).toEqual(await adapter.parseIncomingMessage(before))
  })

  it('a send whose recipient the bridge could not reach still has its timestamp, and names nobody', () => {
    const reply = sendReply(201, JSON.stringify({ timestamp: '17', errors: { unregistered_users: ['+15550001111'] } }))
    expect(JSON.parse(reply)).toEqual({ timestamp: '17' })
    expect(sendReply(400, '{"error":"+15550001111","timestamp":"17"}')).toBe('')
    expect(sendReply(201, '{"timestamp":"+15550001111"}')).toBe('')
  })

  it.each([
    ['text', { message: 'm' }],
    ['a picture', { message: 'm', base64_attachments: ['data:image/png;base64,AA=='] }],
    ['a picture with no text', { base64_attachments: ['data:image/svg+xml;base64,AAAA'] }],
  ])('sends %s unchanged', (_label, content) => {
    const body = JSON.stringify({ number: '+15551234567', recipients: ['+15550001111'], ...content })
    expect(forwarded(sendBody(body))).toBe(body)
  })

  it.each([[{ use_voice: false }], [{ use_voice: true, captcha: 'signalcaptcha://x' }]])('registers with %j unchanged', (body) => {
    expect(forwarded(registerBody(JSON.stringify(body)))).toBe(JSON.stringify(body))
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
    expect(read('deploy/ansible/roles/llamenos-signal/tasks/main.yml')).toContain('/../../../docker/signal-bridge-filter.ts"')
  })

  it('Helm runs no bridge (when it does, it needs the filter and a NetworkPolicy)', () => {
    const templates = walk(join(ROOT, 'deploy/helm/llamenos/templates'))
    expect(templates.length).toBeGreaterThan(5)
    expect(templates.filter((f) => /signal-cli|\.Values\.signal\b/.test(readFileSync(f, 'utf8')))).toEqual([])
  })
})

describe('the filter runs as deployed everywhere', () => {
  interface Deployed extends Service {
    command?: string[]
    volumes?: string[]
    read_only?: boolean
    user?: string
    labels?: Record<string, string>
    healthcheck?: { test: string[] }
    depends_on?: Record<string, { condition: string; restart?: boolean }>
  }
  const files: Array<[string, string]> = [
    ['docker-compose.yml', read(`${DOCKER}/docker-compose.yml`)],
    ['docker-compose.dev.yml', read(`${DOCKER}/docker-compose.dev.yml`)],
    ['Ansible', jinjaFree(read(ANSIBLE_SIGNAL))],
  ]
  const service = (text: string, name: string) => yaml(text).services[name] as Deployed
  const stacks = files.map(([label, text]) => [label, service(text, 'signal-bridge-filter'), service(text, 'signal-cli')] as const)
  // The notifier's own base image: one pin to review and refresh.
  const image = /^FROM (oven\/bun:\S+@sha256:[0-9a-f]{64}) AS runtime-base$/m.exec(read('signal-notifier/Dockerfile'))?.[1]

  it.each(stacks)('%s: the pinned Bun image, the mounted file, read-only and unprivileged', (_label, s) => {
    expect(image).toBeDefined()
    expect(s.image).toBe(image)
    expect(s.command).toEqual(['bun', '/srv/signal-bridge-filter.ts'])
    expect(s.volumes).toEqual(['./signal-bridge-filter.ts:/srv/signal-bridge-filter.ts:ro'])
    expect([s.read_only, s.user]).toEqual([true, '65534:65534'])
  })

  // The bridge offers each received message once. `restart`: `up` stops it while it replaces the filter.
  it.each(stacks)('%s: the bridge runs only while the filter answers', (_label, s, bridge) => {
    expect(s.healthcheck?.test.join(' ')).toContain('http://127.0.0.1:8082')
    expect(bridge.depends_on?.['signal-bridge-filter']).toEqual({ condition: 'service_healthy', restart: true })
  })

  it('a changed filter replaces the running one: update org.llamenos.filter-sha256 in both Compose files', () => {
    const hash = createHash('sha256').update(readFileSync(join(ROOT, DOCKER, 'signal-bridge-filter.ts'))).digest('hex')
    expect(stacks.slice(0, 2).map(([label, s]) => [label, s.labels?.['org.llamenos.filter-sha256']])).toEqual([
      ['docker-compose.yml', hash],
      ['docker-compose.dev.yml', hash],
    ])
  })

  it('Ansible replaces both on a change, in that order (`restarted` would leave the bridge running)', () => {
    const [handler] = parse(read('deploy/ansible/roles/llamenos-signal/handlers/main.yml')) as Array<Record<string, unknown>>
    expect(handler['community.docker.docker_compose_v2']).toMatchObject({ state: 'present', recreate: 'always' })
    const tasks = parse(read('deploy/ansible/roles/llamenos-signal/tasks/main.yml')) as Array<Record<string, unknown>>
    expect(tasks.find((t) => t.name === 'Install the signal bridge filter')?.notify).toBe(handler.name)
  })
})

describe('the bridge does not start on a webhook URL that bypasses the filter', () => {
  const check = (url?: string) => {
    const r = spawnSync('sh', [join(ROOT, DOCKER, 'signal-webhook-check.sh')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...(url === undefined ? {} : { SIGNAL_RECEIVE_WEBHOOK_URL: url }) } })
    return { status: r.status, out: `${r.stdout}${r.stderr}` }
  }
  const HOOK = '/api/messaging/signal/webhook?hub=h'

  it.each([
    ['the filter', `http://signal:s3cret@signal-bridge-filter:8081${HOOK}`],
    ['the filter, without credentials', `http://signal-bridge-filter:8081${HOOK}`],
    ['nothing', ''],
    ['an unset variable', undefined],
  ])('accepts %s', (_label, url) => {
    expect(check(url)).toEqual({ status: 0, out: '' })
  })

  it.each([
    ['the old address', `http://signal:s3cret@app:3000${HOOK}`],
    ['the app at its public address', `https://signal:s3cret@api.hotline.example${HOOK}`],
    ['the filter as a user name', `http://signal-bridge-filter:8081@app:3000${HOOK}`],
    ['the filter in the path', `http://app:3000/@signal-bridge-filter:8081${HOOK}`],
    ['the wrong port of the filter', `http://signal:s3cret@signal-bridge-filter:8080${HOOK}`],
  ])('refuses %s, without printing the secret', (_label, url) => {
    const r = check(url)
    expect(r.status).toBe(1)
    expect(r.out).toContain('signal-bridge-filter:8081')
    expect(r.out).not.toContain('s3cret')
  })

  it('docker-compose.yml: the bridge waits for the check, which sees the raw value', () => {
    const services = base.services as Record<string, Service & { depends_on?: Record<string, { condition: string }>; environment?: string[]; entrypoint?: string[]; profiles?: string[] }>
    expect(services['signal-cli'].depends_on?.['signal-webhook-preflight']).toEqual({ condition: 'service_completed_successfully' })
    const preflight = services['signal-webhook-preflight']
    expect(preflight.profiles).toEqual(services['signal-cli'].profiles)
    expect(preflight.entrypoint?.at(-1)).toMatch(/\/signal-webhook-check\.sh$/)
    expect(preflight.environment).toEqual(['SIGNAL_RECEIVE_WEBHOOK_URL=${SIGNAL_RECEIVE_WEBHOOK_URL:-}'])
  })

  it('Ansible asserts the same rule in preflight and in the role', () => {
    const rule = "is match('(http://([^/@]*@)?signal-bridge-filter:8081/|$)')"
    expect(read('deploy/ansible/playbooks/preflight.yml')).toContain(rule)
    expect(read('deploy/ansible/roles/llamenos-signal/tasks/main.yml')).toContain(rule)
  })
})
