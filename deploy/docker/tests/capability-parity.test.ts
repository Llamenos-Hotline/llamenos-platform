/**
 * The capability set of a container must be the same on the Docker Compose path
 * and on the Ansible path (#3925).
 *
 * Every long-running service drops every Linux capability and adds back only what
 * it needs, with `no-new-privileges`. The two paths are written separately —
 * deploy/docker/docker-compose.yml and the Compose templates under
 * deploy/ansible — and the same image behaves the same on both, so a
 * `cap_add` that exists on one and not the other is a service that starts on one
 * path and crash-loops on the other (the failure shows up on whichever path
 * nobody ran). What each list is FOR was measured by starting the service with
 * the capability removed; it is written beside each `cap_add`.
 *
 * Reads the files rather than starting containers: the property is a set of
 * directives that is either the same in both places or not. The Ansible files
 * are templates, so Jinja is cut out first and the union of every branch is read.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'

const DEPLOY = path.resolve(__dirname, '../..')
const ANSIBLE = path.join(DEPLOY, 'ansible')

interface Service {
  /** Where it is declared, relative to deploy/. */
  file: string
  name: string
  capDrop: string[]
  capAdd: string[]
  securityOpt: string[]
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : [])

function servicesOf(file: string, doc: unknown): Service[] {
  const services = (doc as { services?: Record<string, Record<string, unknown>> } | null)?.services ?? {}
  return Object.entries(services).map(([name, body]) => ({
    file,
    name,
    capDrop: list(body.cap_drop),
    capAdd: list(body.cap_add).sort(),
    securityOpt: list(body.security_opt),
  }))
}

/** A Compose template with its Jinja cut out: every branch kept, every expression a placeholder. */
function plain(template: string, partial: (name: string) => string): string {
  return template
    .replace(/\{#[\s\S]*?#\}/g, '')
    .replace(/^[ \t]*\{\{\s*lookup\([^)]*\/(_[\w-]+\.j2)'\)[^}]*\}\}[ \t]*$/gm, (_all, name: string) =>
      plain(partial(name), partial)
        .split('\n')
        .map((line) => (line === '' ? line : `    ${line}`))
        .join('\n'),
    )
    .replace(/^[ \t]*\{%.*%\}[ \t]*$/gm, '')
    .replace(/\{\{[\s\S]*?\}\}/g, 'x')
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry: string) => {
    const full = path.join(dir, entry)
    return statSync(full).isDirectory() ? walk(full) : [full]
  })
}

/** The shared service bodies (`_name.j2`) the templates look up; today only ntfy's. */
const partial = (name: string) => readFileSync(path.join(ANSIBLE, 'roles/llamenos-ntfy/templates/compose', name), 'utf8')

function composeServices(): { docker: Service[]; ansible: Service[] } {
  const compose = path.join(DEPLOY, 'docker/docker-compose.yml')
  const docker = servicesOf('docker/docker-compose.yml', parse(readFileSync(compose, 'utf8'), { merge: true, uniqueKeys: false }))

  const ansible = walk(ANSIBLE)
    .filter((file) => /\.j2$/.test(file) && !path.basename(file).startsWith('_'))
    .filter((file) => /(^|\/)templates\/compose\/[^/]+\.j2$/.test(file) || path.basename(file) === 'docker-compose.j2')
    .flatMap((file) => {
      const text = plain(readFileSync(file, 'utf8'), partial)
      return servicesOf(path.relative(DEPLOY, file), parse(text, { merge: true, uniqueKeys: false }))
    })
  return { docker, ansible }
}

const { docker, ansible } = composeServices()

/** Not long-running: one-shot checks that run to completion and exit. */
const ONE_SHOT = /^(secrets-preflight-|tls-preflight$|signal-webhook-preflight$|notifier-db-init$|glitchtip-db-init$|glitchtip-migrate$)/

/**
 * Services that do not carry `no-new-privileges`, and why. The Docker side has
 * none: every service takes it from the `hardened` anchor.
 */
const MAY_ESCALATE = new Map<string, string>([
  // Nothing here yet: the coturn template drops the capabilities it does not need
  // and sets no-new-privileges as well.
])

describe('every long-running service drops every capability', () => {
  it('reads the services it is meant to compare', () => {
    // A parser that silently finds nothing would pass every check below.
    expect(docker.length).toBeGreaterThan(15)
    expect(ansible.length).toBeGreaterThan(15)
    for (const name of ['postgres', 'caddy', 'asterisk', 'kamailio', 'coturn', 'signal-cli', 'ntfy', 'rustfs', 'whisper']) {
      expect(docker.map((s) => s.name)).toContain(name)
      expect(ansible.map((s) => s.name)).toContain(name)
    }
  })

  for (const [label, services] of [['Docker Compose', docker], ['Ansible', ansible]] as const) {
    it(`${label}: cap_drop is ALL and no-new-privileges is set`, () => {
      const loose = services
        .filter((s) => !ONE_SHOT.test(s.name))
        .filter((s) => s.capDrop.join() !== 'ALL' || (!s.securityOpt.includes('no-new-privileges:true') && !MAY_ESCALATE.has(s.name)))
        .map((s) => `${s.file}: ${s.name}`)
      expect(loose).toEqual([])
    })
  }

  it('Docker Compose: the one-shot preflights drop every capability too', () => {
    const loose = docker.filter((s) => ONE_SHOT.test(s.name) && s.capDrop.join() !== 'ALL').map((s) => s.name)
    expect(loose).toEqual([])
  })
})

describe('cap_add is the same on both paths', () => {
  const dockerByName = new Map(docker.map((s) => [s.name, s]))
  const shared = ansible.filter((s) => dockerByName.has(s.name))

  it('has services to compare', () => {
    expect(new Set(shared.map((s) => s.name)).size).toBeGreaterThanOrEqual(9)
  })

  for (const service of shared) {
    it(`${service.name} (${service.file}) adds what docker-compose.yml adds`, () => {
      expect(service.capAdd).toEqual(dockerByName.get(service.name)?.capAdd)
    })
  }

  it('only adds capabilities from a short list, none of which hands over the host', () => {
    const forbidden = ['SYS_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'NET_ADMIN', 'NET_RAW', 'ALL']
    const added = [...docker, ...ansible].flatMap((s) => s.capAdd.map((cap) => `${s.name}: ${cap}`))
    expect(added.filter((entry) => forbidden.some((cap) => entry.endsWith(`: ${cap}`)))).toEqual([])
  })
})

/**
 * Compose merges the production overlay into the base file by concatenating
 * sequences, and refuses a merged service whose set-like list repeats an entry
 * ("security_opt items at 0 and 1 are equal"). The base file's `hardened` anchor
 * already carries cap_drop and no-new-privileges, so an overlay that repeats them
 * fails `docker compose config` on the merged stack. Newer Compose releases
 * de-duplicate silently, so the rendered config cannot be trusted to show it:
 * this merges the YAML the way Compose does and looks at the result itself.
 */
describe('the merged Compose stacks repeat no entry of a set-like list', () => {
  const SET_LIKE = ['cap_add', 'cap_drop', 'security_opt', 'group_add'] as const
  const dockerDir = path.join(DEPLOY, 'docker')
  const load = (name: string) =>
    (parse(readFileSync(path.join(dockerDir, name), 'utf8'), { merge: true, uniqueKeys: false }) as {
      services?: Record<string, Record<string, unknown>>
    }).services ?? {}

  const base = load('docker-compose.yml')
  const overlays = readdirSync(dockerDir).filter((f) => /^docker-compose\..+\.yml$/.test(f))

  it('finds the overlays it is meant to merge', () => {
    expect(overlays).toContain('docker-compose.production.yml')
    expect(Object.keys(base).length).toBeGreaterThan(15)
  })

  const repeats = (entries: string[]) => entries.filter((entry, i) => entries.indexOf(entry) !== i)

  it('docker-compose.yml: no service repeats an entry on its own', () => {
    const found = Object.entries(base).flatMap(([name, body]) =>
      SET_LIKE.flatMap((key) => repeats(list(body[key])).map((entry) => `${name}.${key}: ${entry}`)),
    )
    expect(found).toEqual([])
  })

  for (const overlayName of overlays) {
    it(`docker-compose.yml + ${overlayName}: every merged service lists each option once`, () => {
      const found = Object.entries(load(overlayName)).flatMap(([name, body]) =>
        SET_LIKE.flatMap((key) =>
          repeats([...list(base[name]?.[key]), ...list(body[key])]).map((entry) => `${name}.${key}: ${entry}`),
        ),
      )
      expect(found).toEqual([])
    })
  }
})

describe('the files this reads exist', () => {
  it('finds the Ansible partial the ntfy templates include', () => {
    expect(existsSync(path.join(ANSIBLE, 'roles/llamenos-ntfy/templates/compose/_ntfy-service.j2'))).toBe(true)
  })
})
