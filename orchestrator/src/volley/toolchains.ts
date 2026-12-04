/**
 * The language toolchains `rv run` (layer 2) may use, found on this host
 * (ruling R31). Layer 2 has no `HOME`, so a toolchain installed under the
 * operator's home is bound in read-only, at its own path, one directory or
 * file at a time:
 * - bun: the binary itself (`~/.bun/bin/bun`, resolved through symlinks);
 * - node: volta's image of its default node (`~/.volta/tools/image/node/<v>`);
 * - rust: rustup's home (`~/.rustup`: settings and every toolchain, so a
 *   repo's `rust-toolchain.toml` pin resolves) and cargo's `bin` (the rustup
 *   proxies and installed cargo tools). Never all of `~/.cargo`: it holds
 *   cargo's registry `credentials`.
 *
 * Credential files are never bound: `layer2Argv` refuses a toolchain that
 * contains, or is inside, a forbidden path or a `TOOLCHAIN_EXCLUDED` one.
 * A toolchain that is not installed is left out, never guessed at.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Toolchain } from './sandbox.js'

/** Where layer 2's cargo keeps its (empty, throwaway) registry and cache. */
export const LAYER2_CARGO_HOME = '/tmp/cargo-home'

const isDir = (p: string): boolean => existsSync(p) && lstatSync(p).isDirectory()

/** Volta's default node version, from its platform file. */
function voltaNodeVersion(home: string): string | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(join(home, '.volta/tools/user/platform.json'), 'utf8'))
    const runtime = (v as { node?: { runtime?: unknown } }).node?.runtime
    return typeof runtime === 'string' && /^\d+\.\d+\.\d+$/.test(runtime) ? runtime : undefined
  } catch {
    return undefined
  }
}

/** The toolchains installed under `home` (default: the operator's home). */
export function resolveToolchains(home: string = homedir()): Toolchain[] {
  const out: Toolchain[] = []
  const bunLink = join(home, '.bun/bin/bun')
  if (existsSync(bunLink)) {
    const bun = realpathSync(bunLink)
    if (lstatSync(bun).isFile()) out.push({ name: 'bun', src: bun, path: [dirname(bun)] })
  }
  const nodeVersion = voltaNodeVersion(home)
  const nodeImage = nodeVersion === undefined ? undefined : join(home, '.volta/tools/image/node', nodeVersion)
  if (nodeImage !== undefined && isDir(join(nodeImage, 'bin'))) {
    const nodeDir = realpathSync(nodeImage)
    out.push({ name: 'node', src: nodeDir, path: [join(nodeDir, 'bin')] })
  }
  if (isDir(join(home, '.rustup/toolchains')) && readdirSync(join(home, '.rustup/toolchains')).length > 0) {
    const rustup = realpathSync(join(home, '.rustup'))
    out.push({ name: 'rustup', src: rustup, path: [], env: [['RUSTUP_HOME', rustup]] })
  }
  if (isDir(join(home, '.cargo/bin'))) {
    const cargoBin = realpathSync(join(home, '.cargo/bin'))
    out.push({ name: 'cargo', src: cargoBin, path: [cargoBin], env: [['CARGO_HOME', LAYER2_CARGO_HOME]] })
  }
  return out
}
