// @suite: repo
/**
 * The dev server and the backend BDD runner must hold ONE SERVER_SECRET: the
 * suite opens the server's sealed audit details straight from PostgreSQL. The
 * runner once had none, and the audit-chain scenario failed on every machine
 * that did not export it by hand.
 *
 *   bun test scripts/dev-server-secret.test.ts
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = join(import.meta.dir, '..')
const LIB = join(REPO, 'scripts/lib/dev-server-secret.sh')
const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** SERVER_SECRET as a launcher in a checkout with this `.env` and environment resolves it. */
function resolve(env: Record<string, string>, dotenv?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'dev-server-secret-'))
  roots.push(root)
  if (dotenv !== undefined) writeFileSync(join(root, '.env'), dotenv)
  const run = Bun.spawnSync(
    ['bash', '-c', 'set -euo pipefail; source "$1"; dev_server_secret_export "$2"; bash -c \'printf %s "$SERVER_SECRET"\'', 'x', LIB, root],
    { env: { PATH: process.env.PATH ?? '', ...env } },
  )
  expect(run.exitCode).toBe(0)
  return run.stdout.toString()
}

describe('dev_server_secret_export', () => {
  test('with nothing set, every caller gets the same non-empty 32-byte constant', () => {
    expect(resolve({})).toMatch(/^[0-9a-f]{64}$/)
    expect(resolve({})).toBe(resolve({}, 'SERVER_SECRET=\n'))
  })

  test('the environment wins over the constant, and .env over the environment', () => {
    expect(resolve({ SERVER_SECRET: 'from-env' })).toBe('from-env')
    expect(resolve({ SERVER_SECRET: 'from-env' }, 'OTHER=1\nSERVER_SECRET="from-dotenv"\n')).toBe('from-dotenv')
  })

  test('the server launcher and the test launcher both resolve through it', () => {
    for (const file of ['scripts/dev-bun.sh', 'scripts/test-backend-bdd.sh']) {
      const source = readFileSync(join(REPO, file), 'utf8')
      expect(source, file).toMatch(/^\s*dev_server_secret_export "/m)
      expect(source, file).not.toMatch(/^\s*(export )?SERVER_SECRET=/m)
    }
  })
})
