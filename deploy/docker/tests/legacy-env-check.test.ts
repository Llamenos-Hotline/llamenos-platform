/**
 * A retired setting in the Compose `.env` is named on the host, where it is visible (#3559).
 *
 * Compose gives each container an explicit `environment:` list naming only the current
 * variables, and signal-notifier-credential.test.ts keeps the retired names out of it on
 * purpose. So a retired name in `.env` never reaches the app or the sidecar, and the boot
 * warnings in them ("NOTIFIER_API_KEY_PREVIOUS is no longer read…") can never fire under
 * Compose. An operator mid-rotation who upgraded lost the previous token with no message.
 * `check-legacy-env.sh` reads the `.env` as text instead, and `first-run.sh` runs it.
 *
 * Every `.env` here is written into a directory of this test's own; the operator's is never
 * read. The values are placeholders and are asserted ABSENT from the output, never printed.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LEGACY_ENV_RENAMES } from '../../../signal-notifier/src/config'
import { firstRunSandbox } from './first-run-sandbox'

const ROOT = resolve(__dirname, '../../..')
const SCRIPT = join(ROOT, 'deploy/docker/check-legacy-env.sh')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

/** Watchtower's registry login in docker-compose.production.yml (#4106). */
const REGISTRY_RENAMES = { GHCR_USERNAME: 'REGISTRY_USERNAME', GHCR_TOKEN: 'REGISTRY_TOKEN' }

/** Every retired name and what it became: the sidecar's table, the app's `NOTIFIER_URL` (#3395) and Watchtower's login. */
const RENAMES: Record<string, string> = { ...LEGACY_ENV_RENAMES, NOTIFIER_URL: 'SIGNAL_NOTIFIER_URL', ...REGISTRY_RENAMES }
const VALUE = 'placeholder-value-never-printed'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function check(envText: string | null): { status: number | null; out: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-env-'))
  dirs.push(dir)
  const file = join(dir, '.env')
  if (envText !== null) writeFileSync(file, envText, { mode: 0o600 })
  const r = spawnSync('bash', [SCRIPT, file], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } })
  return { status: r.status, out: `${r.stdout}${r.stderr}`, file }
}

describe('check-legacy-env.sh', () => {
  it('covers what the sidecar, the app and the Compose file retired', () => {
    expect(Object.keys(RENAMES).sort()).toEqual(['GHCR_TOKEN', 'GHCR_USERNAME', 'NOTIFIER_API_KEY', 'NOTIFIER_API_KEY_PREVIOUS', 'NOTIFIER_URL'])
    // The app's own warning is the third entry: pin it to the source so the table cannot drift from it.
    expect(read('src/server/index.ts')).toMatch(/NOTIFIER_URL is set but no longer read: rename it to SIGNAL_NOTIFIER_URL/)
  })

  it('the Compose file reads the new registry names and neither old one', () => {
    const compose = read('deploy/docker/docker-compose.production.yml')
    for (const [oldName, newName] of Object.entries(REGISTRY_RENAMES)) {
      expect(compose).toContain(`\${${newName}:-}`)
      expect(compose).not.toContain(`\${${oldName}`)
    }
  })

  it('says what stops working for the names that are set, and nothing about the others', () => {
    const registry = check(`GHCR_USERNAME=${VALUE}\nGHCR_TOKEN=${VALUE}\n`)
    expect(registry.status).toBe(1)
    expect(registry.out).toMatch(/Watchtower .*private image registry/)
    expect(registry.out).not.toMatch(/signal/i)

    const signal = check(`NOTIFIER_URL=${VALUE}\n`)
    expect(signal.out).toContain('Signal notifications stop')
    expect(signal.out).not.toMatch(/watchtower|registry/i)
  })

  it('with NOTIFIER_API_KEY_PREVIOUS set: prints the rename instruction and exits non-zero', () => {
    const r = check(`SIGNAL_NOTIFIER_BEARER_TOKEN=current-token-placeholder\nNOTIFIER_API_KEY_PREVIOUS=${VALUE}\n`)
    expect(r.status).toBe(1)
    expect(r.out).toContain(
      `NOTIFIER_API_KEY_PREVIOUS is set in ${r.file} but is no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS`,
    )
    expect(r.out.includes(VALUE)).toBe(false)
    // The current name is not mistaken for a retired one.
    expect(r.out.includes('ERROR: SIGNAL_NOTIFIER_BEARER_TOKEN is set')).toBe(false)
  })

  it.each(Object.entries(RENAMES))('names %s and says to rename it to %s', (oldName, newName) => {
    const r = check(`${oldName}=${VALUE}\n`)
    expect(r.status).toBe(1)
    expect(r.out).toContain(`${oldName} is set in ${r.file} but is no longer read: rename it to ${newName}`)
    expect(r.out.includes(VALUE)).toBe(false)
  })

  it('names every retired key present, not just the first', () => {
    const r = check(Object.keys(RENAMES).map((n) => `${n}=${VALUE}`).join('\n') + '\n')
    expect(r.status).toBe(1)
    for (const [oldName, newName] of Object.entries(RENAMES)) expect(r.out).toContain(`${oldName} is set in ${r.file} but is no longer read: rename it to ${newName}`)
  })

  it.each([
    ['quoted', `NOTIFIER_API_KEY_PREVIOUS="${VALUE}"`],
    ['single-quoted', `NOTIFIER_API_KEY_PREVIOUS='${VALUE}'`],
    ['exported', `export NOTIFIER_API_KEY_PREVIOUS=${VALUE}`],
    ['indented with spaces around =', `  NOTIFIER_API_KEY_PREVIOUS = ${VALUE}`],
    ['no trailing newline', `NOTIFIER_API_KEY_PREVIOUS=${VALUE}`],
  ])('finds it when %s', (_label, line) => {
    expect(check(line).status).toBe(1)
  })

  it('exits 0, saying nothing, for an .env with only the current names', () => {
    const r = check(
      `SIGNAL_NOTIFIER_BEARER_TOKEN=${VALUE}\nSIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS=${VALUE}\nSIGNAL_NOTIFIER_URL=http://signal-notifier:3100\n`,
    )
    expect(r.status).toBe(0)
    expect(r.out).toBe('')
  })

  it.each([
    ['an empty assignment (nothing is lost)', 'NOTIFIER_API_KEY_PREVIOUS=\n'],
    ['an empty quoted assignment', 'NOTIFIER_API_KEY_PREVIOUS=""\n'],
    ['a commented line', `# NOTIFIER_API_KEY_PREVIOUS=${VALUE}\n`],
    ['a name that merely ends in a retired one', `SIGNAL_NOTIFIER_URL=${VALUE}\nOLD_NOTIFIER_URL=${VALUE}\n`],
    ['a retired name inside another variable\'s value', `NOTE=NOTIFIER_URL=${VALUE}\n`],
  ])('does not flag %s', (_label, text) => {
    const r = check(text)
    expect(r.out).toBe('')
    expect(r.status).toBe(0)
  })

  it('exits 2 when the file cannot be read, rather than passing', () => {
    const r = check(null)
    expect(r.status).toBe(2)
    expect(r.out).toContain('cannot read')
  })
})

describe('first-run.sh runs it', () => {
  it('stops with the instruction, before generating the hash key files or starting anything', () => {
    const box = firstRunSandbox()
    try {
      box.edit('.env', () => `PG_PASSWORD=already-here\nNOTIFIER_API_KEY_PREVIOUS=${VALUE}\n`)
      const r = box.run()
      expect(r.status).not.toBe(0)
      expect(r.output).toContain('NOTIFIER_API_KEY_PREVIOUS is set in .env but is no longer read: rename it to SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS')
      expect(r.output.includes(VALUE)).toBe(false)
      expect(existsSync(join(box.docker, 'secrets'))).toBe(false)
    } finally {
      box.dispose()
    }
  })

  it('does not stop a clean .env', () => {
    const box = firstRunSandbox()
    try {
      box.edit('.env', () => 'PG_PASSWORD=already-here\n')
      const r = box.run()
      expect(r.status, r.output).toBe(0)
    } finally {
      box.dispose()
    }
  })
})

describe('a webhook address the Signal bridge can no longer reach (#4281)', () => {
  const url = (host: string) => `SIGNAL_RECEIVE_WEBHOOK_URL=http://signal:${VALUE}@${host}/api/messaging/signal/webhook`

  it.each([
    ['as documented before the filter', url('app:3000')],
    ['quoted, with a hub', `SIGNAL_RECEIVE_WEBHOOK_URL="http://signal:${VALUE}@app:3000/api/messaging/signal/webhook?hub=abc"`],
    ['exported', `export ${url('app:3000')}`],
    ['without credentials', 'SIGNAL_RECEIVE_WEBHOOK_URL=http://app:3000/api/messaging/signal/webhook'],
  ])('refuses the app address %s, says what to change, and does not print the secret', (_label, line) => {
    const r = check(`${line}\n`)
    expect(r.status).toBe(1)
    expect(r.out).toContain('change its host and port (app:3000 before the filter) to signal-bridge-filter:8081')
    expect(r.out).toContain('no Signal message is sent or received')
    expect(r.out.includes(VALUE)).toBe(false)
  })

  it.each([
    ['the filter address', url('signal-bridge-filter:8081')],
    ['the filter address, quoted, after an old one it replaces', `${url('app:3000')}\nSIGNAL_RECEIVE_WEBHOOK_URL="${url('signal-bridge-filter:8081').split('URL=')[1]}"`],
    ['a commented old address', `# ${url('app:3000')}`],
    ['no address', 'SIGNAL_RECEIVE_WEBHOOK_URL='],
  ])('accepts %s', (_label, line) => {
    const r = check(`${line}\n`)
    expect(r.out).toBe('')
    expect(r.status).toBe(0)
  })
})

describe('the operator docs describe what the code does', () => {
  const DOCS = ['docs/OPERATOR_HANDBOOK.md', 'site/src/content/docs/en/deploy/self-hosting.md']

  it.each(DOCS)('%s sends the operator to the host-side check, which exists', (doc) => {
    const text = read(doc)
    expect(text).toContain('bash check-legacy-env.sh')
    expect(existsSync(SCRIPT)).toBe(true)
  })

  it.each(DOCS)('%s does not promise a boot warning that Compose cannot deliver', (doc) => {
    const text = read(doc)
    // The sidecar and the app both warn, but only when their own environment carries the old
    // name, and Compose forwards none: a doc saying either "logs/warns at boot" is the claim
    // that could never be true on the deploy path these docs are for.
    expect(text).not.toMatch(/sidecar logs `NOTIFIER_API_KEY_PREVIOUS is no longer read/)
    expect(text).not.toMatch(/server warns (once )?at boot/)
    expect(text).not.toMatch(/sidecar warns the same way/)
    expect(text).toMatch(/Nothing in the stack will tell you/i)
  })
})
