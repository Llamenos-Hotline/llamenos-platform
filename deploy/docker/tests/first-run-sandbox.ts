/**
 * Runs `first-run.sh --secrets-only` for real, against a throwaway copy of the files it
 * reads, so a test can inspect the `.env` a self-hoster would get.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')

const INPUTS = [
  'deploy/docker/first-run.sh',
  'deploy/docker/check-legacy-env.sh',
  'deploy/docker/signal-webhook-check.sh',
  'deploy/docker/.env.example',
  'deploy/docker/docker-compose.yml',
  'deploy/docker/docker-compose.production.yml',
  'scripts/lib/server-hash-keys.sh',
]

export interface FirstRunSandbox {
  /** The sandbox's `deploy/docker/`. */
  docker: string
  run: () => { status: number | null; output: string }
  /** `NAME -> value` for every uncommented assignment in the generated `.env`. */
  env: () => Map<string, string>
  /** One `<mode> <file>` line per `.env*` file present each time a random value was drawn. */
  modesAtGeneration: () => string[]
  edit: (file: string, change: (text: string) => string) => void
  dispose: () => void
}

export function firstRunSandbox(): FirstRunSandbox {
  const root = mkdtempSync(join(tmpdir(), 'first-run-'))
  for (const file of INPUTS) cpSync(join(ROOT, file), join(root, file), { recursive: true })
  const docker = join(root, 'deploy/docker')

  const bin = join(root, 'bin')
  mkdirSync(bin)
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const modeLog = join(root, 'modes.log')
  const openssl = spawnSync('sh', ['-c', 'command -v openssl'], { encoding: 'utf8' }).stdout.trim()
  stub('openssl', `find . -maxdepth 1 -name '.env*' ! -name .env.example -printf '%m %f\\n' >> '${modeLog}'\nexec '${openssl}' "$@"`)
  // Generating secrets must neither need nor touch Docker.
  stub('docker', 'echo "docker must not be called by --secrets-only" >&2\nexit 97')

  return {
    docker,
    run: () => {
      // umask 000 so a mode that depends on the caller's umask cannot pass by luck.
      const r = spawnSync('bash', ['-c', 'umask 000; exec bash first-run.sh --secrets-only'], {
        cwd: docker,
        env: { PATH: `${bin}:${process.env.PATH ?? ''}` },
        input: '',
        encoding: 'utf8',
      })
      return { status: r.status, output: `${r.stdout}${r.stderr}` }
    },
    env: () =>
      new Map(
        [...readFileSync(join(docker, '.env'), 'utf8').matchAll(/^([A-Z0-9_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!]),
      ),
    modesAtGeneration: () => (existsSync(modeLog) ? readFileSync(modeLog, 'utf8').split('\n').filter(Boolean) : []),
    edit: (file, change) => {
      const path = join(docker, file)
      writeFileSync(path, change(existsSync(path) ? readFileSync(path, 'utf8') : ''))
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  }
}
