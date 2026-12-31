import { afterAll, describe, it, expect } from 'vitest'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { cleanupTmpDirs, tmpDir } from '../helpers/tmp'
import { runShellStep } from './helpers/workflow-shell'

afterAll(cleanupTmpDirs)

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

/**
 * The bootstrap action started each sidecar profile with a bare `up`, which also starts every
 * service that has no profile: caddy, on host port 443. Some GitHub-hosted runners have the
 * platform's own `outbound-proxy` listening on 127.0.0.2:443, so caddy could not bind, compose
 * aborted the whole `up`, and signal-notifier never started. The step only warned, and the job
 * failed minutes later in six @signal scenarios (run 53031989656).
 */
describe('bootstrap-backend sidecar steps', () => {
  type Service = ComposeService & { profiles?: string[]; depends_on?: string[] | Record<string, unknown> }
  type Step = { name?: string; run?: string; env?: Record<string, string>; with?: Record<string, string>; uses?: string }
  const read = (file: string) => parseYaml(readFileSync(join(process.cwd(), file), 'utf8'), { merge: true })
  const layers = ['docker-compose.yml', 'docker-compose.test.yml'].map((f) => load(f).services as Record<string, Service>)
  const steps = (read('.github/actions/bootstrap-backend/action.yml') as { runs: { steps: Step[] } }).runs.steps
  const script = (name: string): string => {
    const run = steps.find((s) => s.name === name)?.run
    if (run === undefined) throw new Error(`bootstrap-backend has no step "${name}"`)
    return run
  }

  /** The services each `compose up` in `run` names. An empty list is a bare `up`. */
  const namedServices = (run: string): string[][] =>
    run
      .replace(/\\\n\s*/g, ' ')
      .split('\n')
      .flatMap((line) => /docker compose .*?\sup\s+([^;|&]*)/.exec(line)?.[1] ?? [])
      .map((args) => args.split(/\s+/).filter((a) => a !== '' && !a.startsWith('-')))

  /** What compose starts for `roots`: the services and everything they depend on, in either file. */
  function started(roots: string[]): string[] {
    const seen = new Set<string>()
    const queue = [...roots]
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      if (seen.has(name)) continue
      seen.add(name)
      for (const layer of layers) {
        const deps = layer[name]?.depends_on ?? []
        queue.push(...(Array.isArray(deps) ? deps : Object.keys(deps)))
      }
    }
    return [...seen].sort()
  }

  const SIDECARS = [
    { step: 'Start signal sidecar profile', wait: 'Wait for signal-notifier health', profile: 'signal' },
    { step: 'Start telephony (asterisk) sidecar profile', wait: 'Wait for sip-bridge health', profile: 'asterisk' },
  ]

  it('names the services in every `up`, and none of them brings up the reverse proxy', () => {
    const ups = steps.flatMap((s) => namedServices(s.run ?? ''))
    expect(ups).toHaveLength(3)
    for (const services of ups) {
      expect(services).not.toEqual([])
      expect(started(services)).not.toContain('caddy')
    }
  })

  it('reads a bare `up` as naming nothing', () => {
    expect(namedServices('docker compose --profile signal \\\n  -f a.yml \\\n  up -d --no-build --no-recreate; then')).toEqual([[]])
  })

  it.each(SIDECARS)('$step still starts every service of its profile', ({ step, profile }) => {
    const inProfile = Object.entries(layers[0] ?? {}).filter(([, s]) => s.profiles?.includes(profile)).map(([n]) => n)
    expect(inProfile.length).toBeGreaterThan(0)
    expect(started(namedServices(script(step)).flat())).toEqual(expect.arrayContaining(inProfile))
  })

  /** Runs a step with `docker` and `curl` replaced by stubs that exit `code`; `sleep` returns at once. */
  function runStep(name: string, code: number, env: Record<string, string>) {
    const bin = tmpDir('bootstrap-stubs-')
    for (const [tool, body] of [['docker', `exit ${code}`], ['curl', `exit ${code}`], ['sleep', 'exit 0']] as const) {
      writeFileSync(join(bin, tool), `#!/bin/sh\n${body}\n`)
      chmodSync(join(bin, tool), 0o755)
    }
    return runShellStep(script(name), { PATH: `${bin}:${process.env['PATH'] ?? ''}`, TIMEOUT_CMD: 'timeout', SIGNAL_PULL_OK: 'true', ...env })
  }

  describe.each(SIDECARS)('$profile', ({ step, wait }) => {
    it.each([step, wait])('"%s" fails the job when the tests require the sidecar', (name) => {
      const r = runStep(name, 1, { REQUIRE_SIDECARS: 'true' })
      expect(r.status).toBe(1)
      expect(r.stdout).toContain('::error')
    })

    it.each([step, wait])('"%s" only warns when they do not', (name) => {
      const r = runStep(name, 1, { REQUIRE_SIDECARS: 'false' })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('::warning::')
    })

    it.each([step, wait])('"%s" passes quietly when the sidecar is up', (name) => {
      const r = runStep(name, 0, { REQUIRE_SIDECARS: 'true' })
      expect(r.status).toBe(0)
      expect(r.stdout).not.toMatch(/::(error|warning)/)
    })

    it.each([step, wait])('"%s" takes the requirement from the action input', (name) => {
      expect(steps.find((s) => s.name === name)?.env?.['REQUIRE_SIDECARS']).toBe('${{ inputs.require_sidecars }}')
    })
  })

  it('still tolerates a registry outage: no signal image means a warning, not a failed job', () => {
    const r = runStep('Wait for signal-notifier health', 1, { REQUIRE_SIDECARS: 'true', SIGNAL_PULL_OK: 'false' })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('::warning::')
  })

  it('is required by the job that runs the @signal and @telephony scenarios', () => {
    const { jobs } = read('.github/workflows/ci.yml') as { jobs: Record<string, { steps?: Step[] }> }
    const callers = Object.entries(jobs).filter(([, j]) =>
      j.steps?.some((s) => s.uses === './.github/actions/bootstrap-backend' && s.with?.['require_sidecars'] === 'true'))
    expect(callers.map(([name]) => name)).toEqual(['backend-bdd'])
  })
})
