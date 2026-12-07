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
    delete mutated.services['signal-notifier']!.networks
    expect(unreachablePublishers(base, mutated)).toEqual(['signal-notifier'])
  })
})
