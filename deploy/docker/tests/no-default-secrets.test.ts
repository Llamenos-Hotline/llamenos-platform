/**
 * No deployment path starts a service on a public default secret (#2147).
 *
 * `${TURN_SECRET:-changeme}` is "unset" to Compose whenever the variable is empty, and
 * `.env.example` ships every secret empty, so `cp .env.example .env && docker compose up`
 * ran coturn, GlitchTip, Asterisk's ARI and the SIP bridge on a string the whole internet
 * knows. Two things are pinned here, each by breaking it on purpose:
 *
 *   1. `secrets-preflight.sh`, the one-shot every profile's services wait on, refuses an
 *      empty, short, placeholder or non-random value, names the variable and never prints
 *      the value, and accepts what `openssl rand` produces.
 *   2. `check-no-default-secrets.py`, the CI guard, passes on the repository and FAILS on a
 *      copy with each defect put back. A guard that has never been seen to fail proves
 *      nothing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const PREFLIGHT = join(ROOT, 'deploy/docker/secrets-preflight.sh')
const GUARD = join(ROOT, 'deploy/ansible/scripts/check-no-default-secrets.py')

const hex = (n: number) => Array.from({ length: n }, (_, i) => ((i * 7 + 3) % 16).toString(16)).join('')
const RANDOM_64 = 'f3d7f940dc53b5d468a1c20e97b86d34e1a5f0c9b2784d63a91e07fc5d3b8a26'

function preflight(env: Record<string, string>, names: string[]) {
  const result = spawnSync('sh', [PREFLIGHT, ...names], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
  })
  return { code: result.status, out: `${result.stdout}${result.stderr}` }
}

describe('secrets-preflight.sh', () => {
  const refused: Array<[string, string, RegExp]> = [
    ['empty', '', /empty or not set/],
    ['changeme', 'changeme', /well-known placeholder/],
    ['CHANGEME in any case', 'ChangeMe', /well-known placeholder/],
    ['password', 'password', /well-known placeholder/],
    ['too short', 'abc123def456', /12 characters; at least 32/],
    ['31 characters', RANDOM_64.slice(0, 31), /31 characters; at least 32/],
    ['a placeholder inside a long value', `xx-change-me-${RANDOM_64}`, /contains a placeholder/],
    ['one repeated character', 'a'.repeat(48), /distinct characters/],
    ['a short alphabet', '01'.repeat(24), /distinct characters/],
  ]

  it.each(refused)('refuses %s', (_label, value, reason) => {
    const r = preflight({ TURN_SECRET: value }, ['TURN_SECRET'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('REFUSING TO START: TURN_SECRET')
    expect(r.out).toMatch(reason)
  })

  it('refuses a variable that is not set at all', () => {
    const r = preflight({}, ['TURN_SECRET'])
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/TURN_SECRET is empty or not set/)
  })

  it('accepts what openssl rand -hex 32 and -hex 16 produce', () => {
    expect(preflight({ TURN_SECRET: RANDOM_64 }, ['TURN_SECRET']).code).toBe(0)
    expect(preflight({ ARI_PASSWORD: RANDOM_64.slice(0, 32) }, ['ARI_PASSWORD']).code).toBe(0)
  })

  it('checks every name it is given and fails if any one fails', () => {
    const r = preflight({ ARI_PASSWORD: RANDOM_64, BRIDGE_SECRET: 'changeme' }, ['ARI_PASSWORD', 'BRIDGE_SECRET'])
    expect(r.code).toBe(1)
    expect(r.out).toContain('ARI_PASSWORD ok')
    expect(r.out).toMatch(/BRIDGE_SECRET is a well-known placeholder/)
  })

  it('never prints a value it was given, good or bad', () => {
    const good = preflight({ TURN_SECRET: RANDOM_64 }, ['TURN_SECRET'])
    expect(good.out).not.toContain(RANDOM_64)
    const marker = `ZZ-distinctive-bad-value-${hex(8)}`
    const bad = preflight({ TURN_SECRET: marker }, ['TURN_SECRET'])
    expect(bad.out).not.toContain(marker)
  })

  it('requires a *_PASSWORD to be URL-safe, since it is embedded in a connection URL', () => {
    const slash = preflight({ NOTIFIER_DB_PASSWORD: `${RANDOM_64.slice(0, 40)}/ab+cd=` }, ['NOTIFIER_DB_PASSWORD'])
    expect(slash.code).toBe(1)
    expect(slash.out).toMatch(/not URL-safe/)
    expect(preflight({ NOTIFIER_DB_PASSWORD: RANDOM_64 }, ['NOTIFIER_DB_PASSWORD']).code).toBe(0)
    // Only a *_PASSWORD is held to that: a token is never put in a URL.
    expect(preflight({ NOTIFIER_TOKEN_SECRET: `${RANDOM_64.slice(0, 40)}/ab+cd=` }, ['NOTIFIER_TOKEN_SECRET']).code).toBe(0)
  })

  // The app and the edge take only [A-Za-z0-9_-]; a value they would refuse must
  // be refused here, by name, before anything starts (#3579).
  it.each(['SIP_TRUNK_HEADER_SECRET', 'SIP_EDGE_TOKEN'])('holds %s to characters a SIP header can carry', (name) => {
    const base64 = preflight({ [name]: `${RANDOM_64.slice(0, 40)}/ab+cd=` }, [name])
    expect(base64.code).toBe(1)
    expect(base64.out).toContain(`REFUSING TO START: ${name}`)
    expect(base64.out).toMatch(/other than A-Z a-z 0-9 _ -/)
    expect(preflight({ [name]: RANDOM_64 }, [name]).code).toBe(0)
  })

  it('refuses to run with no names rather than pass vacuously', () => {
    expect(preflight({}, []).code).toBe(2)
  })
})

describe('check-no-default-secrets.py', () => {
  const trees: string[] = []
  afterEach(() => {
    for (const t of trees.splice(0)) rmSync(t, { recursive: true, force: true })
  })

  /** A copy of everything the guard reads, with `mutate` applied to it. */
  function copyOfRepo(mutate?: (path: (rel: string) => string) => void): string {
    const dir = mkdtempSync(join(tmpdir(), 'no-default-secrets-'))
    trees.push(dir)
    cpSync(join(ROOT, 'deploy'), join(dir, 'deploy'), { recursive: true })
    for (const name of ['.env.example']) cpSync(join(ROOT, name), join(dir, name))
    mutate?.((rel) => join(dir, rel))
    return dir
  }
  function edit(file: string, fn: (text: string) => string) {
    const before = readFileSync(file, 'utf8')
    const after = fn(before)
    expect(after, `the mutation did not change ${file}`).not.toBe(before)
    writeFileSync(file, after)
  }
  function runGuard(root: string) {
    const r = spawnSync('python3', [GUARD, '--root', root], { encoding: 'utf8' })
    return { code: r.status, out: `${r.stdout}${r.stderr}` }
  }

  it('passes on the repository as it is', () => {
    const r = runGuard(ROOT)
    expect(r.out).toContain('OK:')
    expect(r.code).toBe(0)
  })

  const defects: Array<[string, (p: (rel: string) => string) => void, RegExp]> = [
    [
      'a changeme default put back on the TURN secret',
      (p) => edit(p('deploy/docker/docker-compose.yml'), (t) => t.replace('--static-auth-secret=${TURN_SECRET:-}', '--static-auth-secret=${TURN_SECRET:-changeme}')),
      /TURN_SECRET:-changeme.*public placeholder/,
    ],
    [
      'a non-placeholder default on a secret-named variable',
      (p) => edit(p('deploy/docker/docker-compose.yml'), (t) => t.replace('SECRET_KEY=${GLITCHTIP_SECRET_KEY:-}', 'SECRET_KEY=${GLITCHTIP_SECRET_KEY:-dev-key}')),
      /gives a secret-named variable a default/,
    ],
    [
      'coturn no longer waiting on its preflight',
      (p) =>
        edit(p('deploy/docker/docker-compose.yml'), (t) =>
          t.replace('      secrets-preflight-turn:\n        condition: service_completed_successfully\n', ''),
        ),
      /service coturn consumes TURN_SECRET but does not wait/,
    ],
    [
      'a preflight that stopped checking a secret its consumer needs',
      (p) => edit(p('deploy/docker/docker-compose.yml'), (t) => t.replace('command: ["ARI_PASSWORD", "BRIDGE_SECRET"]\n    environment:\n      - "ARI_PASSWORD=${ARI_PASSWORD:-}"\n      - "BRIDGE_SECRET=${BRIDGE_SECRET:-}"', 'command: ["ARI_PASSWORD"]\n    environment:\n      - "ARI_PASSWORD=${ARI_PASSWORD:-}"')),
      /service sip-bridge consumes BRIDGE_SECRET but does not wait/,
    ],
    [
      'a preflight handed a fallback, so it would pass on the default it exists to refuse',
      (p) => edit(p('deploy/docker/docker-compose.yml'), (t) => t.replace('- "TURN_SECRET=${TURN_SECRET:-}"', '- "TURN_SECRET=${TURN_SECRET:-fallback-value}"')),
      /TURN_SECRET has a default/,
    ],
    [
      'the notifier at-rest secret dropped from the signal preflight (#3422)',
      (p) =>
        edit(p('deploy/docker/docker-compose.yml'), (t) => {
          const line = '      - "SIGNAL_NOTIFIER_AT_REST_SECRET=${SIGNAL_NOTIFIER_AT_REST_SECRET:-}"\n'
          const i = t.lastIndexOf(line) // the preflight's copy comes after the sidecar's
          return t.slice(0, i) + t.slice(i + line.length)
        }),
      /signal-notifier consumes SIGNAL_NOTIFIER_AT_REST_SECRET but does not wait/,
    ],
    [
      'the notifier connecting as the database owner again',
      (p) => edit(p('deploy/docker/docker-compose.yml'), (t) => t.replace('postgres://llamenos_notifier:${NOTIFIER_DB_PASSWORD:-}@', 'postgres://llamenos:${PG_PASSWORD}@')),
      /connects as the database owner/,
    ],
    [
      'an example secret with a value',
      (p) => edit(p('deploy/docker/.env.example'), (t) => t.replace(/^TURN_SECRET=$/m, 'TURN_SECRET=changeme')),
      /TURN_SECRET has an example value/,
    ],
    [
      'a secret missing from an example',
      (p) => edit(p('.env.example'), (t) => t.replace(/^NOTIFIER_DB_PASSWORD=$/m, '')),
      /NOTIFIER_DB_PASSWORD is not listed/,
    ],
    [
      'host key checking switched off',
      (p) => edit(p('deploy/ansible/ansible.cfg'), (t) => t.replace('host_key_checking = true', 'host_key_checking = false')),
      /host_key_checking is off/,
    ],
    [
      'a persistent on-disk fact cache',
      (p) => edit(p('deploy/ansible/ansible.cfg'), (t) => t.replace('fact_caching = memory', 'fact_caching = jsonfile')),
      /fact cache is persistent/,
    ],
    [
      'an inventory example that does not pin a known-hosts file',
      (p) => edit(p('deploy/ansible/inventory.example.yml'), (t) => t.replace('-o StrictHostKeyChecking=yes', '-o ForwardAgent=no')),
      /inventory\.example\.yml: does not set ansible_ssh_common_args/,
    ],
    [
      'accept-new back in the OpenTofu module',
      (p) => edit(p('deploy/opentofu/modules/generic/main.tf'), (t) => t.replace('StrictHostKeyChecking=yes', 'StrictHostKeyChecking=accept-new')),
      /main\.tf:\d+: trusts an unverified host key/,
    ],
    [
      'a collection pinned to a range',
      (p) => edit(p('deploy/ansible/requirements.yml'), (t) => t.replace('version: 5.2.1', 'version: ">=5.0.0"')),
      /community\.docker is '>=5\.0\.0', not an exact version/,
    ],
    [
      'a collection the roles use but nothing pins',
      (p) => edit(p('deploy/ansible/requirements.yml'), (t) => t.replace(/  - name: community\.crypto\n    version: 3\.2\.2\n/, '')),
      /the roles use community\.crypto but it is not pinned/,
    ],
    [
      'a pip requirement with no hash',
      (p) => edit(p('deploy/ansible/requirements.txt'), (t) => t.replace(/^jinja2==3\.1\.6 \\\n(    --hash=sha256:[0-9a-f]+ \\\n)*    --hash=sha256:[0-9a-f]+\n/m, 'jinja2==3.1.6\n')),
      /jinja2==3\.1\.6 is not pinned with a hash/,
    ],
  ]

  it.each(defects)('fails on %s', (_label, mutate, expected) => {
    const root = copyOfRepo(mutate)
    const r = runGuard(root)
    expect(r.out).toMatch(expected)
    expect(r.code).toBe(1)
  })
})
