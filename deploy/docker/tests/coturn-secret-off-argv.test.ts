/**
 * The TURN shared secret is never on coturn's command line (#3530).
 *
 * A container's argv is /proc/<pid>/cmdline, readable by every account on the host.
 * With the secret, a local account can mint TURN credentials and relay to the allowed
 * media peer. So `static-auth-secret` lives in a config file only coturn's uid can read
 * (`-c`), `--use-auth-secret` stays, and the rendered `command` carries no secret value.
 *
 * Nothing here prints a secret: the assertions are on the ABSENCE of a value and on a
 * file's mode, so a failure says "expected true to be false", never the value. The
 * secret is a fresh random one per run, written only to a temp `.env` of its own.
 *
 * The Ansible half (turnserver.conf rendered, installed 0400, equal to the app's
 * TURN_SECRET, absent from the compose file) is deploy/ansible/scripts/check-required-env.py.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

const ROOT = resolve(__dirname, '../../..')
const COMPOSE = join(ROOT, 'deploy/docker/docker-compose.yml')

interface Coturn {
  command?: string | string[]
  configs?: Array<string | { source: string; target?: string; uid?: string; gid?: string; mode?: number | string }>
}
interface Compose {
  services: Record<string, Coturn>
  configs: Record<string, { content?: string }>
}
const compose = () => parseYaml(readFileSync(COMPOSE, 'utf8'), { merge: true }) as Compose

/**
 * Compose's own interpolation for the three forms the coturn service uses (`${A}`,
 * `${A:-d}`, `${A:+x}`), innermost first so `${A:+--flag=${A}}` resolves.
 */
function interpolate(text: string, env: Record<string, string>): string {
  const innermost = /\$\{([A-Z0-9_]+)(?::([-+])([^${}]*))?\}/
  let out = text
  for (let guard = 0; guard < 50 && innermost.test(out); guard++) {
    out = out.replace(innermost, (_m, name: string, op: string | undefined, arg: string | undefined) => {
      const value = env[name] ?? ''
      if (op === '-') return value !== '' ? value : (arg ?? '')
      if (op === '+') return value !== '' ? (arg ?? '') : ''
      return value
    })
  }
  return out
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const newSecret = () => randomBytes(32).toString('hex')

describe('coturn in deploy/docker/docker-compose.yml', () => {
  const command = (svc: Coturn) => (Array.isArray(svc.command) ? svc.command.join(' ') : String(svc.command ?? ''))

  it('passes the secret in a config file read with -c, keeps --use-auth-secret, and names no secret flag', () => {
    const raw = command(compose().services.coturn!)
    expect(raw).toMatch(/(^|\s)-c \/run\/llamenos\/coturn-auth\.conf(\s|$)/)
    expect(raw).toContain('--use-auth-secret')
    expect(raw).not.toContain('static-auth-secret')
    expect(raw).not.toContain('TURN_SECRET')
  })

  it('renders a command with no secret value in it, and the config file with it', () => {
    const secret = newSecret()
    const env = { TURN_SECRET: secret, DOMAIN: 'hotline.example.org', TURN_RELAY_IP: '203.0.113.5', TURN_LISTENING_IP: '203.0.113.4', TURN_MEDIA_PEER_IP: '10.0.0.9' }
    const doc = compose()
    const rendered = interpolate(command(doc.services.coturn!), env)
    // The interpolation is real, not a no-op that would pass vacuously.
    expect(rendered.includes('--relay-ip=203.0.113.5')).toBe(true)
    expect(rendered.includes('--allowed-peer-ip=10.0.0.9')).toBe(true)
    expect(rendered.includes('${')).toBe(false)
    expect(rendered.includes(secret)).toBe(false)
    // Positive control: the same secret does reach the file coturn reads.
    const file = interpolate(doc.configs.coturn_auth!.content ?? '', env)
    expect(file.includes(secret)).toBe(true)
    expect(/^static-auth-secret=\S+$/m.test(file)).toBe(true)
  })

  it('places that file in the container as 0400, owned by the uid coturn runs as', () => {
    const mount = compose().services.coturn!.configs!.find((c) => typeof c !== 'string' && c.source === 'coturn_auth')
    expect(mount).toMatchObject({ target: '/run/llamenos/coturn-auth.conf', uid: '65534', gid: '65534' })
    expect(Number.parseInt(String((mount as { mode: number | string }).mode), 8)).toBe(0o400)
  })

  it('is told the same secret as the app (both read TURN_SECRET)', () => {
    const doc = compose()
    expect(doc.configs.coturn_auth!.content).toContain('${TURN_SECRET:-}')
    expect(readFileSync(COMPOSE, 'utf8')).toMatch(/- TURN_SECRET=\$\{TURN_SECRET:-\}/)
  })

  const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0
  it.skipIf(!hasCompose)('`docker compose config` renders the same: no secret in the command, the secret in the config', () => {
    const secret = newSecret()
    const dir = mkdtempSync(join(tmpdir(), 'coturn-argv-'))
    dirs.push(dir)
    // Every other required variable, so Compose will render the file at all. The
    // values are not secrets and are never read back.
    const envFile = join(dir, 'test.env')
    writeFileSync(
      envFile,
      [
        'PG_PASSWORD=x', 'ADMIN_PUBKEY=x', 'ADMIN_DECRYPTION_PUBKEY=x', 'WEBHOOK_BASE_URL=https://x.example.org',
        'HMAC_SECRET=x', 'SERVER_SECRET=x', 'SERVER_KEK=x', 'STORAGE_ACCESS_KEY=x', 'STORAGE_SECRET_KEY=x',
        `TURN_SECRET=${secret}`,
      ].join('\n') + '\n',
      { mode: 0o600 },
    )
    const r = spawnSync('docker', ['compose', '--env-file', envFile, '-f', COMPOSE, '--profile', 'telephony', 'config', '--format', 'json'], {
      encoding: 'utf8',
      cwd: join(ROOT, 'deploy/docker'),
      env: { PATH: process.env.PATH ?? '', HOME: dir },
    })
    // A render that fails for some other reason must not read as a pass.
    expect(r.status, r.stderr.replaceAll(secret, '<secret>').slice(0, 2000)).toBe(0)
    const out = JSON.parse(r.stdout) as { services: Record<string, { command?: string[] }>; configs: Record<string, { content?: string }> }
    const argv = (out.services.coturn!.command ?? []).join(' ')
    expect(argv).toContain('--use-auth-secret')
    expect(argv.includes(secret)).toBe(false)
    expect(out.configs.coturn_auth!.content!.includes(secret)).toBe(true)
  })
})
