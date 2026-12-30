/**
 * `first-run.sh --secrets-only` is how docs/QUICKSTART.md generates secrets (#3582).
 *
 * What a self-hoster must supply is read here from the same places that enforce it, never
 * from a list of secrets kept in this file: the `${NAME:?}` guards of the Compose files,
 * the names each `secrets-preflight-*` one-shot checks, and the variables the worker's
 * config.ts asserts (through check-required-env.py's own extractor). Everything in that set
 * is either generated into a 0600 `.env` or is one of the values only the operator can
 * know, named below.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { firstRunSandbox, type FirstRunSandbox } from './first-run-sandbox'

const ROOT = resolve(__dirname, '../../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')
const BASE_COMPOSE = 'deploy/docker/docker-compose.yml'
const COMPOSE_FILES = [BASE_COMPOSE, 'deploy/docker/docker-compose.production.yml']

/** Required, but not a random secret: public keys, addresses, and what Compose assembles itself. */
const NOT_GENERATED = [
  'ACME_EMAIL',
  'ADMIN_DECRYPTION_PUBKEY',
  'ADMIN_PUBKEY',
  'API_DOMAIN',
  'APP_DOMAIN',
  'CORS_ALLOWED_ORIGINS', // Compose derives it from DOMAIN (APP_DOMAIN with the production overlay)
  'CRYPTO_DOMAIN',
  'DOWNLOADS_DOMAIN',
  'DATABASE_URL', // built by Compose from PG_PASSWORD
  'ENVIRONMENT',
  'HOTLINE_NAME',
  'UPDATES_DOMAIN',
  'WEBHOOK_BASE_URL',
]

const guarded = COMPOSE_FILES.flatMap((f) => [...read(f).matchAll(/\$\{([A-Z0-9_]+):?\?/g)].map((m) => m[1]!))

const preflighted = Object.entries(
  (parseYaml(read(BASE_COMPOSE), { merge: true }) as { services: Record<string, { command?: string[] }> }).services,
)
  .filter(([name]) => name.startsWith('secrets-preflight-'))
  .flatMap(([, service]) => service.command ?? [])

function workerRequired(): string[] {
  const script = [
    'import json, pathlib, runpy, sys',
    'checker = runpy.run_path(sys.argv[1])',
    'unconditional, conditional = checker["extract_required_vars"](pathlib.Path(sys.argv[2]))',
    'print(json.dumps(unconditional + conditional + list(checker["PAIRED_REQUIRED_VARS"])))',
  ].join('\n')
  const r = spawnSync(
    'python3',
    ['-I', '-c', script, join(ROOT, 'deploy/ansible/scripts/check-required-env.py'), join(ROOT, 'apps/worker/lib/config.ts')],
    { encoding: 'utf8' },
  )
  if (r.status !== 0) throw new Error(r.stderr)
  return JSON.parse(r.stdout) as string[]
}

const required = [...new Set([...guarded, ...preflighted, ...workerRequired()])].sort()
const mustGenerate = required.filter((n) => !NOT_GENERATED.includes(n))

const sandboxes: FirstRunSandbox[] = []
const sandbox = () => {
  const box = firstRunSandbox()
  sandboxes.push(box)
  return box
}
afterEach(() => {
  for (const box of sandboxes.splice(0)) box.dispose()
})

describe('first-run.sh --secrets-only', () => {
  it('reads a required set large enough to mean something', () => {
    expect(guarded).toEqual(expect.arrayContaining(['PG_PASSWORD', 'SERVER_KEK', 'ADMIN_PUBKEY']))
    expect(preflighted).toEqual(expect.arrayContaining(['TURN_SECRET', 'NOTIFIER_DB_PASSWORD']))
    expect(workerRequired()).toEqual(expect.arrayContaining(['HMAC_SECRET', 'STORAGE_SECRET_KEY']))
  })

  it('generates every required secret, each a different value, and both hash key files', () => {
    const box = sandbox()
    const r = box.run()
    expect(r.status, r.output).toBe(0)
    const env = box.env()
    expect(mustGenerate.filter((n) => !env.get(n))).toEqual([])
    const values = mustGenerate.map((n) => env.get(n)!)
    expect(new Set(values).size).toBe(values.length)
    for (const key of ['ban-hash-key', 'messaging-hash-key']) {
      expect(readFileSync(join(box.docker, 'secrets', key), 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('writes values the preflight and the worker accept', () => {
    const box = sandbox()
    expect(box.run().status).toBe(0)
    const env = box.env()
    const preflight = spawnSync('sh', [join(ROOT, 'deploy/docker/secrets-preflight.sh'), ...preflighted], {
      env: { PATH: process.env.PATH ?? '', ...Object.fromEntries(env) },
      encoding: 'utf8',
    })
    expect(preflight.status, preflight.stderr).toBe(0)
    for (const name of ['HMAC_SECRET', 'SERVER_SECRET', 'SERVER_KEK']) expect(env.get(name)).toMatch(/^[0-9a-f]{64}$/)
    // Embedded unescaped in a connection URL.
    expect(env.get('PG_PASSWORD')).toMatch(/^[A-Za-z0-9._~-]{32,}$/)
  })

  it('has .env at 0600 before the first value is written to it, and prints none of them', () => {
    const box = sandbox()
    const r = box.run()
    expect(r.status, r.output).toBe(0)
    const modes = box.modesAtGeneration()
    // One draw per secret, each while the file receiving it already existed.
    expect(modes.length).toBeGreaterThanOrEqual(mustGenerate.length)
    expect(modes.filter((line) => !line.startsWith('600 '))).toEqual([])
    expect(statSync(join(box.docker, '.env')).mode & 0o777).toBe(0o600)
    const env = box.env()
    for (const name of mustGenerate) {
      expect(r.output.includes(env.get(name)!.slice(0, 8)), `${name} appears in the output`).toBe(false)
    }
  })

  it('never overwrites an existing .env', () => {
    const box = sandbox()
    box.edit('.env', () => 'PG_PASSWORD=already-here\n')
    const r = box.run()
    expect(r.status, r.output).toBe(0)
    expect(readFileSync(join(box.docker, '.env'), 'utf8')).toBe('PG_PASSWORD=already-here\n')
  })

  it('picks up a newly guarded secret with no change to the script', () => {
    const box = sandbox()
    box.edit('docker-compose.yml', (t) => `${t}\n# \${ADDED_LATER_SECRET:?ADDED_LATER_SECRET is required}\n`)
    box.edit('.env.example', (t) => `${t}\nADDED_LATER_SECRET=\n`)
    const r = box.run()
    expect(r.status, r.output).toBe(0)
    expect(box.env().get('ADDED_LATER_SECRET')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('fails by name, leaving no .env, when .env.example has no line for a required secret', () => {
    const box = sandbox()
    box.edit('.env.example', (t) => t.replace(/^SERVER_KEK=\n/m, ''))
    const r = box.run()
    expect(r.status).not.toBe(0)
    expect(r.output).toContain('SERVER_KEK')
    expect(existsSync(join(box.docker, '.env'))).toBe(false)
    expect(readdirSync(box.docker).filter((f) => f.startsWith('.env'))).toEqual(['.env.example'])
  })
})

describe('docs/QUICKSTART.md', () => {
  it('generates secrets with that command and hand-rolls none', () => {
    const doc = read('docs/QUICKSTART.md')
    expect(doc).toContain('bash first-run.sh --secrets-only')
    expect(doc).not.toContain('openssl rand -base64')
    expect(doc).not.toMatch(/\$\(openssl rand/)
  })
})
