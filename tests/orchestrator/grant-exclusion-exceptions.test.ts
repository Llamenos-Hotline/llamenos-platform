import { describe, it, expect, beforeAll } from 'vitest'
import { checkScopeRouting } from '../../orchestrator/src/scope.js'
import { isGrantExcluded, loadLaneScopes, type LaneScope } from '../../orchestrator/src/fragments.js'
import { GRANT_EXCLUDED_PATHS, GRANT_EXCLUSION_EXCEPTIONS, NEVER_WRITE_PATHS } from '../../orchestrator/src/config.js'
import { trackedFiles } from './codeowners.js'

/**
 * #3213. `deploy/` is grant-excluded as a bare prefix, so it also caught the
 * Playwright specs under `deploy/docker/tests/`, which build, sign, publish and
 * deploy nothing. A cross-lane fix that removed an API route could not migrate
 * the e2e that called it, and the test migration became a stacked PR that could
 * not merge first (#3133 / #3212).
 *
 * Proved by mutation, both directions, through the same `checkScopeRouting`
 * call `fleet/verify` makes (verify.ts passes the same two lists):
 *
 *   - a non-infra PR touching only test sources under `deploy/docker/tests/`
 *     has NO supply-chain finding;
 *   - the same PR touching `deploy/ansible/`, a compose file, a Dockerfile, a
 *     Caddyfile, a Helm chart, or a NON-source file inside the tests directory
 *     (shell runner, compose overlay, pjsip config) still does.
 */

const TEST_SOURCES = [
  'deploy/docker/tests/telephony/asterisk-register.e2e.ts',
  'deploy/docker/tests/telephony/sip-ua.ts',
  'deploy/docker/tests/sip-tls/sip-tls-cert.test.ts',
  'deploy/docker/tests/smoke.spec.ts',
]

const STILL_SUPPLY_CHAIN = [
  // the supply chain proper
  'deploy/ansible/playbooks/deploy.yml',
  'deploy/ansible/roles/llamenos-caddy/templates/caddy.j2',
  'deploy/ansible/scripts/check-caddy-compression.test.ts',
  'deploy/docker/docker-compose.yml',
  'deploy/docker/docker-compose.ci.yml',
  'deploy/docker/Dockerfile',
  'deploy/docker/Dockerfile.asterisk',
  'deploy/helm/llamenos/Chart.yaml',
  'deploy/docker/Caddyfile',
  'Dockerfile.build',
  // TypeScript, but not under a tests directory: the extension alone is not the discriminator
  'deploy/docker/some-deploy-helper.ts',
  'deploy/scripts/anything.ts',
  // under the tests directory, but things that run, provision or configure
  'deploy/docker/tests/telephony/run-register-e2e.sh',
  'deploy/docker/tests/telephony/docker-compose.carrier.yml',
  'deploy/docker/tests/telephony/pjsip.d/e2e-nat.conf',
  'deploy/docker/tests/telephony/sip-blocks.awk',
  'deploy/docker/tests/telephony/e2e-rtp.conf',
  // a lookalike that only ends in .ts after something else
  'deploy/docker/tests/telephony/run.sh.ts.sh',
  // a lookalike directory
  'deploy/docker/tests-extra/evil.ts',
]

describe('grant-exclusion carve-out for deploy test sources (#3213)', () => {
  let backend: LaneScope
  let infra: LaneScope
  const gate = (files: string[], own: LaneScope) =>
    checkScopeRouting(files, own, NEVER_WRITE_PATHS, GRANT_EXCLUDED_PATHS, undefined, GRANT_EXCLUSION_EXCEPTIONS)

  beforeAll(async () => {
    const scopes = await loadLaneScopes(process.cwd())
    if (!scopes.backend || !scopes.infra) throw new Error('backend and infra fragments must parse')
    backend = scopes.backend
    infra = scopes.infra
  })

  it('a non-infra PR touching only deploy test sources has no supply-chain finding', () => {
    const r = gate(TEST_SOURCES, backend)
    expect(r.supplyChain).toEqual([])
    expect(r.forbidden).toEqual([])
    // routed to infra for review, not refused
    expect(r.outside).toEqual(TEST_SOURCES)
  })

  it.each(STILL_SUPPLY_CHAIN)('a non-infra PR touching %s is still refused', (file) => {
    expect(gate([file], backend).supplyChain).toEqual([file])
  })

  it('one supply-chain file in an otherwise test-only PR is the only refusal', () => {
    const r = gate([...TEST_SOURCES, 'deploy/ansible/playbooks/deploy.yml'], backend)
    expect(r.supplyChain).toEqual(['deploy/ansible/playbooks/deploy.yml'])
  })

  it('infra, the owning lane, still writes all of it on its own PR', () => {
    expect(gate([...TEST_SOURCES, ...STILL_SUPPLY_CHAIN], infra).supplyChain).toEqual([])
  })

  it('fails closed: without the exceptions list the strict reading applies', () => {
    const strict = checkScopeRouting(TEST_SOURCES, backend, NEVER_WRITE_PATHS, GRANT_EXCLUDED_PATHS)
    expect(strict.supplyChain).toEqual(TEST_SOURCES)
  })

  it('still lists deploy/ itself: the carve-out is a hole in it, not a removal', () => {
    expect(GRANT_EXCLUDED_PATHS).toContain('deploy/')
    expect(isGrantExcluded('deploy/ansible/x.yml', GRANT_EXCLUDED_PATHS, GRANT_EXCLUSION_EXCEPTIONS)).toBe(true)
  })

  it('every carve-out names a reason and a directory that exists', () => {
    const tracked = trackedFiles()
    for (const e of GRANT_EXCLUSION_EXCEPTIONS) {
      expect(e.reason.length, `${e.under} needs a written reason`).toBeGreaterThan(20)
      expect(e.under.endsWith('/'), `${e.under} must be a directory`).toBe(true)
      expect(
        tracked.some((f) => f.startsWith(e.under) && f.endsWith(e.extension)),
        `${e.under}*${e.extension} matches nothing — a dead carve-out`,
      ).toBe(true)
    }
  })

  it('every tracked file the carve-out frees is a test source under deploy/docker/tests/', () => {
    const freed = trackedFiles().filter(
      (f) => GRANT_EXCLUDED_PATHS.some((p) => isGrantExcluded(f, [p])) && !isGrantExcluded(f, GRANT_EXCLUDED_PATHS, GRANT_EXCLUSION_EXCEPTIONS),
    )
    expect(freed.length).toBeGreaterThan(0)
    for (const f of freed) expect(f.startsWith('deploy/docker/tests/') && f.endsWith('.ts'), f).toBe(true)
  })
})
