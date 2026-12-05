/**
 * The production compose's telephony services can actually be reached, and can
 * actually reach a carrier (#1319).
 *
 * `internal` in `deploy/docker/docker-compose.yml` is `internal: true`: a bridge
 * with no route out. Two things follow, both MEASURED rather than assumed:
 *
 *   - a service attached ONLY to it publishes nothing. Docker accepts the
 *     `ports:` entry, records the binding, installs no port mapping, and the host
 *     port is closed — so Kamailio's 5060/5061 and Asterisk's RTP range were
 *     published on paper and unreachable in fact;
 *   - nothing on it can open a connection to the outside, so Asterisk could
 *     neither REGISTER to a carrier nor send the INVITE for a volunteer's
 *     outbound leg.
 *
 * Neither failure is visible to the telephony E2E (`run-call-e2e.sh`): it puts
 * the carrier, the edge and the PBX on ONE Docker network, where both work.
 *
 * What this pins on the base compose file, from the topology outward:
 *   1. every service that publishes a port is on at least one network that is NOT
 *      `internal: true` — for the whole file, so a new published service cannot
 *      repeat the mistake;
 *   2. Asterisk has a route to a carrier (a non-internal network) and Kamailio
 *      has one for its published ports;
 *   3. ARI (8088) is published by nothing, and the only thing on Asterisk's
 *      non-internal network is Asterisk, so ARI stays reachable from `internal`
 *      alone;
 *   4. Asterisk publishes its RTP range and no SIP port: signalling enters
 *      through Kamailio, which authenticates the carrier (#3232);
 *   5. Kamailio and Asterisk share exactly ONE network. The edge authenticates the
 *      PBX by the address `asterisk` resolves to and the PBX dials `kamailio` the
 *      same way; a second shared network lets a name resolve to an address the
 *      packets do not come from.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'

interface Compose {
  services: Record<string, { ports?: unknown[]; networks?: string[] | Record<string, unknown> }>
  networks: Record<string, { internal?: boolean } | null>
}

const COMPOSE_FILE = path.resolve(__dirname, '../../docker-compose.yml')
const compose = parseYaml(readFileSync(COMPOSE_FILE, 'utf8')) as Compose

function networksOf(service: string): string[] {
  const n = compose.services[service]?.networks
  if (!n) return []
  return Array.isArray(n) ? n : Object.keys(n)
}

const isInternal = (network: string): boolean => compose.networks[network]?.internal === true

/** The container-side port of a short-syntax `ports:` entry, with its protocol. */
function containerPort(entry: unknown): { port: number; proto: string } {
  const text = String(entry)
  const [mapping, proto = 'tcp'] = text.split('/')
  const container = mapping.split(':').pop() as string
  // "10000-10199" -> the first port stands for the range
  return { port: Number(container.split('-')[0]), proto }
}

function published(service: string): { port: number; proto: string }[] {
  return (compose.services[service]?.ports ?? []).map(containerPort)
}

describe('production compose telephony topology (#1319)', () => {
  it('declares `internal` as internal: true — the premise of everything below', () => {
    expect(isInternal('internal')).toBe(true)
  })

  it('never publishes a port from a service attached only to internal: true networks', () => {
    const stranded = Object.entries(compose.services)
      .filter(([, svc]) => (svc.ports ?? []).length > 0)
      .map(([name]) => name)
      .filter((name) => {
        const nets = networksOf(name)
        // Host networking and a service with no `networks:` use the default bridge.
        return nets.length > 0 && nets.every(isInternal)
      })
    expect(stranded).toEqual([])
  })

  it('gives Kamailio a non-internal network, so its published SIP ports exist', () => {
    expect(published('kamailio').length).toBeGreaterThan(0)
    expect(networksOf('kamailio').some((n) => !isInternal(n))).toBe(true)
    expect(networksOf('kamailio')).toContain('internal')
  })

  it('gives Asterisk a route to the carrier and a path for the published RTP range', () => {
    const external = networksOf('asterisk').filter((n) => !isInternal(n))
    expect(external.length).toBeGreaterThan(0)
    expect(networksOf('asterisk')).toContain('internal')
    expect(published('asterisk').some((p) => p.proto === 'udp' && p.port === 10000)).toBe(true)
  })

  it('publishes no SIP port and no ARI port from Asterisk, and none anywhere for ARI', () => {
    for (const p of published('asterisk')) {
      expect(p.proto).toBe('udp')
      expect([5060, 5061, 8088]).not.toContain(p.port)
    }
    for (const name of Object.keys(compose.services)) {
      expect(published(name).map((p) => p.port), `${name} must not publish ARI`).not.toContain(8088)
    }
  })

  it("keeps ARI on `internal`: nothing but Asterisk is on Asterisk's non-internal network", () => {
    for (const network of networksOf('asterisk').filter((n) => !isInternal(n))) {
      const members = Object.keys(compose.services).filter((s) => networksOf(s).includes(network))
      expect(members, `members of ${network}`).toEqual(['asterisk'])
    }
  })

  it('has Kamailio and Asterisk share exactly one network, so a name resolves to the address the packets come from', () => {
    const shared = networksOf('kamailio').filter((n) => networksOf('asterisk').includes(n))
    expect(shared).toEqual(['internal'])
  })
})
