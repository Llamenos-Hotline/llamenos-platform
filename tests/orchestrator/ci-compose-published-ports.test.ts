import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/**
 * Docker drops a `ports:` mapping, without an error, for a container whose every
 * network is `internal: true`. The CI overlay published signal-notifier's 3100
 * and left the service on `internal` alone, so on every run the sidecar was
 * healthy inside the stack and unreachable from the host: the bootstrap action
 * waited 90s, warned that signal-notifier never became healthy, and that warning
 * was then read as the cause of an unrelated e2e failure (#3597).
 */

interface ComposeService {
  ports?: unknown[]
  networks?: string[] | Record<string, unknown>
  network_mode?: string
}
interface Compose {
  services: Record<string, ComposeService>
  networks?: Record<string, { internal?: boolean } | null>
}

function load(file: string): Compose {
  return parseYaml(readFileSync(join(process.cwd(), 'deploy', 'docker', file), 'utf8'), { merge: true }) as Compose
}

const networkNames = (s: ComposeService | undefined): string[] =>
  Array.isArray(s?.networks) ? s.networks : Object.keys(s?.networks ?? {})

/** Services of base+overlay that publish a port no host could reach. Compose unions both files' networks. */
function unreachablePublishers(base: Compose, overlay: Compose): string[] {
  const definitions = { ...base.networks, ...overlay.networks }
  const names = new Set([...Object.keys(base.services), ...Object.keys(overlay.services)])
  return [...names].filter((name) => {
    const layers = [base.services[name], overlay.services[name]]
    if (!layers.some((s) => s?.ports?.length) || layers.some((s) => s?.network_mode)) return false
    const attached = layers.flatMap(networkNames)
    // No `networks:` at all means the project default network, which is not internal.
    return attached.length > 0 && attached.every((n) => definitions[n]?.internal === true)
  })
}

describe('CI compose stack (docker-compose.yml + docker-compose.test.yml)', () => {
  const base = load('docker-compose.yml')
  const overlay = load('docker-compose.test.yml')

  it('attaches every service that publishes a port to a network the host can reach', () => {
    expect(unreachablePublishers(base, overlay)).toEqual([])
  })

  it('catches the notifier when the overlay leaves it on the internal network only', () => {
    const mutated = structuredClone(overlay)
    delete mutated.services['signal-notifier']?.networks
    expect(unreachablePublishers(base, mutated)).toEqual(['signal-notifier'])
  })
})

/**
 * `production-smoke` brings up the production compose file, whose ingress defaults to host ports 80
 * and 443. The job's `.env` set neither, so a runner that already had 443 taken failed the job with
 * `address already in use` and ejected an unrelated PR from the merge queue (#3664). Every host port
 * the smoke stack publishes must be one its `.env` chooses itself.
 */
describe('production-smoke host ports (ci.yml)', () => {
  const compose = load('docker-compose.yml') as Compose & { services: Record<string, { profiles?: string[] }> }
  const workflow = parseYaml(readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8'), { merge: true }) as {
    jobs: Record<string, { steps: { name?: string; run?: string }[] }>
  }
  const script = workflow.jobs['production-smoke']?.steps.find((s) => s.name === 'Write a production .env')?.run ?? ''
  const heredoc = /<<ENVEOF\n([\s\S]*?)\nENVEOF/.exec(script)?.[1] ?? ''
  const smokeEnv = new Map([...heredoc.matchAll(/^(\w+)=(.*)$/gm)].map((m): [string, string] => [m[1] ?? '', m[2] ?? '']))

  // Unprivileged, and below Linux's default ephemeral range (32768-60999), where any outbound
  // connection on the runner could be holding the port at the moment compose asks for it.
  const usable = (value: string | undefined) => /^\d+$/.test(value ?? '') && Number(value) >= 1024 && Number(value) < 32768

  /** Published mappings of the services the job starts (no profile, plus `signal`) that `env` leaves unsafe. */
  function unsafeMappings(env: Map<string, string>): string[] {
    return Object.entries(compose.services)
      .filter(([, s]) => !s.profiles?.length || s.profiles.includes('signal'))
      .flatMap(([name, s]) => (s.ports ?? []).map((mapping) => ({ name, mapping: String(mapping) })))
      .filter(({ mapping }) => {
        const variable = /^\$\{(\w+):-\d+\}:/.exec(mapping)?.[1]
        return variable === undefined || !usable(env.get(variable))
      })
      .map(({ name, mapping }) => `${name} ${mapping}`)
  }

  it('sets every host port the stack publishes to an unprivileged, non-ephemeral value', () => {
    expect(smokeEnv.size).toBeGreaterThan(0)
    expect(unsafeMappings(smokeEnv)).toEqual([])
  })

  it('catches the .env that omits HTTPS_PORT, on both the TCP and the UDP publish', () => {
    const mutated = new Map(smokeEnv)
    mutated.delete('HTTPS_PORT')
    expect(unsafeMappings(mutated)).toEqual(['caddy ${HTTPS_PORT:-443}:443', 'caddy ${HTTPS_PORT:-443}:443/udp'])
  })

  it('leaves a real deployment on 80 and 443', () => {
    expect(compose.services.caddy?.ports).toEqual(['${HTTP_PORT:-80}:80', '${HTTPS_PORT:-443}:443', '${HTTPS_PORT:-443}:443/udp'])
  })
})
