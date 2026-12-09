// @suite: repo
// deploy/ansible/scripts/check-caddy-adapt.py (#3585): what `caddy adapt` says a
// Caddy config would issue, and who is allowed to issue it.
//
// The script itself needs Docker (it runs Caddy), so the CI guard
// ci-guards/caddy-adapt.toml runs it over the real configs. This file pins the
// part that decides: `issuer_problems`, fed the JSON Caddy ACTUALLY emits (each
// fixture below was captured from `caddy adapt` on a config of that shape, on
// Caddy 2.9 and 2.11), including the shapes that must be REFUSED. A guard that
// has never been seen to fail proves nothing, and the one that matters most is
// the ZeroSSL fallback: no `acme_ca`, or a per-site `tls <email>`.
import { describe, expect, test } from 'bun:test'
import { join, resolve } from 'node:path'

const REPO = resolve(import.meta.dir, '../../..')
const SCRIPT = join(REPO, 'deploy/ansible/scripts/check-caddy-adapt.py')

const LE = 'https://acme-v02.api.letsencrypt.org/directory'
const ZEROSSL = 'https://acme.zerossl.com/v2/DV90'

const acme = (extra: Record<string, unknown> = {}) => ({ module: 'acme', ca: LE, email: 'ops@hotline-ops.org', ...extra })
const sites = (...hosts: string[]) => ({
  http: { servers: { srv0: { routes: hosts.map((host) => ({ match: [{ host: [host] }] })) } } },
})
const config = (hosts: string[], policies?: unknown[]) => ({
  apps: { ...sites(...hosts), ...(policies ? { tls: { automation: { policies } } } : {}) },
})

function problems(adapted: unknown): string[] {
  const code = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("check_caddy_adapt", sys.argv[1])',
    'm = importlib.util.module_from_spec(spec)',
    'sys.modules[spec.name] = m',
    'spec.loader.exec_module(m)',
    'print(json.dumps(m.issuer_problems(json.loads(sys.stdin.read()))))',
  ].join('\n')
  const p = Bun.spawnSync(['python3', '-I', '-c', code, SCRIPT], { stdin: Buffer.from(JSON.stringify(adapted)) })
  if (p.exitCode !== 0) throw new Error(p.stderr.toString())
  return JSON.parse(p.stdout.toString()) as string[]
}

describe('issuer_problems: what is accepted', () => {
  test('a global `acme_ca` + `email`: one default policy with one Let\'s Encrypt issuer', () => {
    expect(problems(config(['hotline-ops.org', 'api.hotline-ops.org'], [{ issuers: [acme()] }]))).toEqual([])
  })

  test('Caddy 2.9 lists the hosts in the policy beside the same single issuer', () => {
    expect(problems(config(['hotline-ops.org'], [{ subjects: ['hotline-ops.org'], issuers: [acme()] }]))).toEqual([])
  })

  test('localhost is issued from Caddy\'s own CA: a policy with no issuer for it is fine', () => {
    expect(problems(config(['localhost'], [{ subjects: ['localhost'] }, { issuers: [acme()] }]))).toEqual([])
  })

  test('a host that serves nothing public and has no TLS app at all is fine (nothing is requested)', () => {
    expect(problems(config(['localhost']))).toEqual([])
    expect(problems({ apps: {} })).toEqual([])
  })
})

describe('issuer_problems: what must FAIL', () => {
  test('no `acme_ca`: Let\'s Encrypt then ZeroSSL on a per-site policy (the outage)', () => {
    const bad = config(['hotline-ops.org'], [
      { subjects: ['hotline-ops.org'], issuers: [{ module: 'acme' }, { module: 'acme', ca: ZEROSSL }] },
    ])
    expect(problems(bad).join('\n')).toMatch(/lists 2 issuers .*ZeroSSL fallback/s)
  })

  test('a per-site `tls <email>` beside a global `acme_ca` still rebuilds the two-issuer list', () => {
    const bad = config(['hotline-ops.org'], [
      { subjects: ['hotline-ops.org'], issuers: [acme(), acme({ ca: ZEROSSL })] },
      { issuers: [{ module: 'acme', ca: LE }] },
    ])
    expect(problems(bad).join('\n')).toContain('lists 2 issuers')
  })

  test('one issuer, but its CA is Caddy\'s default rather than the pinned URL', () => {
    const bad = config(['hotline-ops.org'], [{ issuers: [{ module: 'acme', email: 'ops@hotline-ops.org' }] }])
    expect(problems(bad).join('\n')).toContain('Set `acme_ca` explicitly')
  })

  test('one issuer, but it is ZeroSSL', () => {
    const bad = config(['hotline-ops.org'], [{ issuers: [acme({ ca: ZEROSSL })] }])
    expect(problems(bad).join('\n')).toContain('not the pinned')
  })

  test('a non-ACME issuer (`tls internal`) on a public name', () => {
    const bad = config(['hotline-ops.org'], [{ subjects: ['hotline-ops.org'], issuers: [{ module: 'internal' }] }])
    expect(problems(bad).join('\n')).toContain('not ACME')
  })

  test('a public name with no policy at all gets Caddy\'s default list', () => {
    const bad = config(['hotline-ops.org', 'api.hotline-ops.org'])
    const out = problems(bad)
    expect(out.length).toBe(2)
    expect(out.join('\n')).toContain('covered by no policy that names an issuer')
  })

  test('a public name whose policy names no issuer (Caddy\'s defaults apply to it)', () => {
    const bad = config(['hotline-ops.org'], [{ subjects: ['hotline-ops.org'] }, { issuers: [acme()] }])
    expect(problems(bad).join('\n')).toContain('names no issuer')
  })

  test('preferred_chains and an ACME profile steer which root the chain ends at', () => {
    for (const key of ['preferred_chains', 'profile']) {
      const bad = config(['hotline-ops.org'], [{ issuers: [acme({ [key]: { any: true } })] }])
      expect(problems(bad).join('\n')).toContain(`sets \`${key}\``)
    }
  })

  test('a wildcard policy covers only one label, so a deeper name falls to the default policy', () => {
    const bad = config(['a.b.hotline-ops.org'], [{ subjects: ['*.hotline-ops.org'], issuers: [acme()] }, { subjects: [] }])
    expect(problems(bad).join('\n')).toContain('covered by no policy')
  })
})
