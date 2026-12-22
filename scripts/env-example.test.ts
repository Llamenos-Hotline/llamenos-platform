// @suite: repo
/**
 * `cp .env.example .env && bun run dev:server` has to work (#3961).
 *
 * Both halves run the real files: a shell sources a copy of the example, and
 * scripts/dev-bun.sh builds the server's environment from that copy, which the
 * server's own startup validator then judges. `docker` and `bun` are stand-ins on
 * PATH, so nothing is started; the launcher, its libraries and `git`/`openssl` are
 * real. A clean environment matters: `bun test` loads this checkout's own .env.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateConfig } from '../apps/worker/lib/config'
import { devSurfaceSecret, devSurfacesEnabled } from '../apps/worker/lib/dev-surfaces'
import { cleanupTmpDirs, tmpDir } from '../tests/helpers/tmp'
import { spawnGit } from './lib/git-ancestry'

afterAll(cleanupTmpDirs)

const REPO = join(import.meta.dir, '..')
const EXAMPLE = join(REPO, '.env.example')
const SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin'

/** `env -0` output as an object. */
function parseEnv(dump: string): Record<string, string> {
  return Object.fromEntries(
    dump.split('\0').filter(Boolean).map((entry) => {
      const eq = entry.indexOf('=')
      return [entry.slice(0, eq), entry.slice(eq + 1)]
    }),
  )
}

describe('.env.example sources cleanly', () => {
  test.each(['bash', 'sh'])('%s reads every line without an error', (shell) => {
    const file = join(tmpDir('env-example-'), '.env')
    copyFileSync(EXAMPLE, file)
    const run = Bun.spawnSync([shell, '-c', 'set -eu; set -a; . "$1"; env -0', shell, file], {
      env: { PATH: SYSTEM_PATH },
    })
    expect(run.stderr.toString()).toBe('')
    expect(run.exitCode).toBe(0)
    const env = parseEnv(run.stdout.toString())
    expect(env['HOTLINE_NAME']).toBe('Llamenos Hotline')
    expect(env['ENVIRONMENT']).toBe('development')
  })
})

/** Run scripts/dev-bun.sh against a copy of the example, up to the `exec` of the server. */
function launcherEnvironment(): Record<string, string> {
  const root = tmpDir('env-example-dev-')
  cpSync(join(REPO, 'scripts/dev-bun.sh'), join(root, 'scripts/dev-bun.sh'))
  cpSync(join(REPO, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  copyFileSync(EXAMPLE, join(root, '.env'))
  const init = spawnGit(root)(['init', '-q'])
  if (init.exitCode !== 0) throw new Error(init.stderr)

  const bin = join(root, 'bin')
  const dump = join(root, 'server.env')
  mkdirSync(bin)
  const stubs = {
    // "postgres is already running", so the launcher starts nothing.
    docker: 'echo postgres',
    // `bun --watch <server>` is the boot; the database-policy calls before it succeed.
    bun: `[ "$1" = --watch ] && env -0 > '${dump}'; exit 0`,
  }
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }

  const run = Bun.spawnSync(['bash', join(root, 'scripts/dev-bun.sh')], {
    cwd: root,
    env: {
      PATH: `${bin}:${SYSTEM_PATH}`,
      HOME: root,
      // Choosing a database is scripts/worktree-db.ts's job, not the example's.
      DATABASE_URL: 'postgresql://llamenos:dev@localhost:5432/llamenos_env_example',
    },
  })
  if (run.exitCode !== 0) throw new Error(`dev-bun.sh exited ${run.exitCode}: ${run.stderr.toString()}`)
  return parseEnv(readFileSync(dump, 'utf8'))
}

describe('the dev server starts from the copied example', () => {
  const env = launcherEnvironment()

  test('its startup validation accepts the environment', () => {
    expect(() => validateConfig(env)).not.toThrow()
  })

  test('the backend BDD suite can reach /api/test-* and play the reverse proxy', () => {
    expect(devSurfacesEnabled(env)).toBe(true)
    expect(devSurfaceSecret(env)).toBe('test-reset-secret')
    expect(env['TRUST_PROXY_HEADERS']).toBe('true')
  })

  test("it signs in to object storage with the dev stack's own credentials", () => {
    const compose = readFileSync(join(REPO, 'deploy/docker/docker-compose.dev.yml'), 'utf8')
    for (const key of ['ACCESS', 'SECRET']) {
      // Compose uses its default when the .env value is blank, and the documented
      // `docker compose -f deploy/docker/…` command does not read the root .env at all.
      const fallback = new RegExp(`\\$\\{STORAGE_${key}_KEY:-([^}]+)\\}`).exec(compose)?.[1] ?? ''
      expect(fallback).not.toBe('')
      expect(env[`STORAGE_${key}_KEY`]).toBe(fallback)
    }
  })
})
