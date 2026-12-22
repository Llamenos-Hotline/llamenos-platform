// @suite: repo
/**
 * The backend loads the Rust crypto library through bun:ffi, so a fresh clone has
 * to build it (#3974). Two halves, both running the real scripts in a throwaway
 * checkout that has no library yet:
 *
 *  - `bun run dev:server` (scripts/dev-bun.sh) stops, naming the build command,
 *    before it starts any backing service;
 *  - `worktree-setup` decides whether to build from the library itself. A
 *    `target/` left by `cargo test` says nothing about it.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cleanupTmpDirs, tmpDir } from '../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const REPO = join(import.meta.dir, '..')
const SYSTEM_PATH = '/usr/local/bin:/usr/bin:/bin'

/** A temporary checkout holding copies of `files`, with `stubs` first on PATH. */
function checkout(files: string[], stubs: Record<string, string>): { root: string; path: string } {
  const root = tmpDir('crypto-lib-')
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(join(REPO, file), join(root, file))
  }
  const bin = join(root, 'bin')
  mkdirSync(bin)
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  return { root, path: `${bin}:${SYSTEM_PATH}` }
}

/** Write an executable or plain file under `root`, creating its directory. */
function put(root: string, file: string, content: string): string {
  const target = join(root, file)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
  chmodSync(target, 0o755)
  return target
}

describe('dev:server without the server crypto library', () => {
  test('exits naming the build command, before it touches Docker', () => {
    const { root, path } = checkout(
      ['scripts/dev-bun.sh', 'packages/crypto/ffi.ts', 'packages/shared/crypto-shapes.ts'],
      // The real bun loads the real ffi.ts; docker only records that it was called.
      { docker: 'echo "$@" >> "$HOME/docker-calls"', bun: `exec '${process.execPath}' "$@"` },
    )
    cpSync(join(REPO, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })

    const run = Bun.spawnSync(['bash', join(root, 'scripts/dev-bun.sh')], {
      cwd: root,
      env: { PATH: path, HOME: root },
      // Without the check the launcher goes on to start the server and watch it.
      timeout: 30_000,
    })

    const stderr = run.stderr.toString()
    expect(stderr).toContain('bun run crypto:build:server')
    expect(stderr).toMatch(/packages\/crypto\/dist\/server\/libllamenos_core\.(so|dylib)/)
    expect(run.exitCode).toBe(1)
    expect(existsSync(join(root, 'docker-calls'))).toBe(false)
  })
})

describe('worktree-setup and the server crypto library', () => {
  /** Run worktree-setup after `cargo test` has filled target/; report whether it built the library. */
  function builds(library: 'missing' | 'current'): boolean {
    const { root, path } = checkout(['scripts/worktree-setup.sh'], { bun: 'exit 0' })
    const old = new Date(Date.now() - 60_000)
    for (const source of ['packages/crypto/src/lib.rs', 'packages/crypto/Cargo.toml']) {
      utimesSync(put(root, source, ''), old, old)
    }
    put(root, 'packages/crypto/target/debug/deps/llamenos_core.d', '')
    if (library === 'current') put(root, 'packages/crypto/dist/server/libllamenos_core.so', '')
    put(root, 'packages/crypto/scripts/build-server.sh', `#!/bin/sh\n: > '${join(root, 'built')}'\n`)

    const run = Bun.spawnSync(['bash', join(root, 'scripts/worktree-setup.sh')], {
      cwd: root,
      // CI skips the per-worktree database, which is not what is under test.
      env: { PATH: path, HOME: root, CI: 'true' },
    })
    if (run.exitCode !== 0) throw new Error(`worktree-setup.sh exited ${run.exitCode}: ${run.stdout.toString()}`)
    return existsSync(join(root, 'built'))
  }

  test('builds it when only target/ exists', () => {
    expect(builds('missing')).toBe(true)
  })

  test('leaves a library newer than its sources alone', () => {
    expect(builds('current')).toBe(false)
  })
})
