import { describe, it, expect } from 'vitest'
import { isGrantExcluded } from '../../orchestrator/src/fragments.js'
import { SUPPLY_CHAIN_PATHS, GRANT_EXCLUSION_EXCEPTIONS, supplyChainFiles } from '../../orchestrator/src/config.js'
import { trackedFiles } from './codeowners.js'

/**
 * #3213. `deploy/` is supply chain as a bare prefix, so it also caught the
 * Playwright specs under `deploy/docker/tests/`, which build, sign, publish and
 * deploy nothing.
 *
 * Proved by mutation, both directions, through the same `supplyChainFiles` call
 * `fleet/verify` and `fleet/review` make:
 *
 *   - test sources under `deploy/docker/tests/` are NOT supply chain;
 *   - `deploy/ansible/`, a compose file, a Dockerfile, a Caddyfile, a Helm
 *     chart, or a NON-source file inside the tests directory (shell runner,
 *     compose overlay, pjsip config) still is, and earns the security review.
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
  // writes the checksums every Android release download is verified against (#3583)
  'scripts/ci/android-verification-metadata.sh',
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

describe('the supply-chain carve-out for deploy test sources (#3213)', () => {
  it('deploy test sources are not supply chain', () => {
    expect(supplyChainFiles(TEST_SOURCES)).toEqual([])
  })

  it.each(STILL_SUPPLY_CHAIN)('%s is still supply chain', (file) => {
    expect(supplyChainFiles([file])).toEqual([file])
  })

  it('one supply-chain file in an otherwise test-only diff is the only one named', () => {
    expect(supplyChainFiles([...TEST_SOURCES, 'deploy/ansible/playbooks/deploy.yml']))
      .toEqual(['deploy/ansible/playbooks/deploy.yml'])
  })

  it('fails closed: without the exceptions list the strict reading applies', () => {
    for (const f of TEST_SOURCES) expect(isGrantExcluded(f, SUPPLY_CHAIN_PATHS), f).toBe(true)
  })

  it('still lists deploy/ itself: the carve-out is a hole in it, not a removal', () => {
    expect(SUPPLY_CHAIN_PATHS).toContain('deploy/')
    expect(isGrantExcluded('deploy/ansible/x.yml', SUPPLY_CHAIN_PATHS, GRANT_EXCLUSION_EXCEPTIONS)).toBe(true)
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
      (f) => SUPPLY_CHAIN_PATHS.some((p) => isGrantExcluded(f, [p])) && !isGrantExcluded(f, SUPPLY_CHAIN_PATHS, GRANT_EXCLUSION_EXCEPTIONS),
    )
    expect(freed.length).toBeGreaterThan(0)
    for (const f of freed) expect(f.startsWith('deploy/docker/tests/') && f.endsWith('.ts'), f).toBe(true)
  })
})
