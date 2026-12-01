/**
 * Vitest global setup for the worker unit tier: make sure the server crypto
 * cdylib exists before any test runs.
 *
 * The unit tier aliases `@llamenos/crypto/ffi` to a Node mock, but the mock's
 * `hubChainCallJson` deliberately does NOT re-implement the hub chain — a JS
 * verifier would be a second verifier a test could pass against while the
 * crate differs (#2104). It runs the real crate in a `bun` subprocess
 * (./hub-chain-crate.ts, beside this file), and that subprocess loads
 * packages/crypto/ffi.ts, which `dlopen`s the cdylib at module scope. Without
 * the library every chain-verifying test fails at `dlopen` (#3241).
 *
 * So: when the library is absent, build it with the same script every other
 * tier uses (packages/crypto/scripts/build-server.sh). When it is present,
 * do nothing — keeping it current with the crate is the job of the
 * `crypto-ffi-build` lefthook hook and `bun run worktree-setup`, as for every
 * other tier that loads it.
 *
 * A path supplied through LLAMENOS_CRYPTO_LIB is the caller's library: it is
 * never built, and a missing one is an error here rather than nine `dlopen`
 * failures later.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

// apps/worker/__tests__/mocks → repo root, the same walk the mock's own
// `../../../../tests/mocks/sigchain-mock` import makes.
const CRATE_DIR = path.resolve(__dirname, '../../../../packages/crypto')
const BUILD_SCRIPT = path.join(CRATE_DIR, 'scripts/build-server.sh')

/** The library packages/crypto/ffi.ts will `dlopen` — the same resolution it uses. */
function libraryPath(): { path: string; fromEnv: boolean } {
  const fromEnv = process.env.LLAMENOS_CRYPTO_LIB
  if (fromEnv) return { path: fromEnv, fromEnv: true }
  // build-server.sh names the file by platform; ffi.ts's default is the Linux name.
  const name = process.platform === 'darwin' ? 'libllamenos_core.dylib' : 'libllamenos_core.so'
  return { path: path.join(CRATE_DIR, 'dist/server', name), fromEnv: false }
}

export default function setup(): void {
  const lib = libraryPath()
  if (existsSync(lib.path)) return

  if (lib.fromEnv) {
    throw new Error(
      `LLAMENOS_CRYPTO_LIB points at ${lib.path}, which does not exist. ` +
        'Unset it to have the unit tier build the default library, or build that one yourself.',
    )
  }

  console.log(`[vitest.unit] ${lib.path} is absent — building the server crypto cdylib (${BUILD_SCRIPT})`)
  const started = Date.now()
  const out = spawnSync(BUILD_SCRIPT, {
    stdio: 'inherit',
    env: {
      ...process.env,
      // packages/crypto/rust-toolchain.toml pins `stable` plus eleven cross
      // targets that rustup would install on the first `cargo` call; a host
      // cdylib needs none of them. Same override as the crate-building jobs in
      // .github/workflows/ci.yml. A caller's own choice wins.
      RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN ?? 'stable',
    },
  })
  if (out.error) {
    throw new Error(`[vitest.unit] could not run ${BUILD_SCRIPT}: ${out.error.message} (is cargo installed?)`)
  }
  if (out.status !== 0) {
    throw new Error(`[vitest.unit] ${BUILD_SCRIPT} exited ${out.status ?? `on ${out.signal}`}`)
  }
  if (!existsSync(lib.path)) {
    throw new Error(`[vitest.unit] ${BUILD_SCRIPT} succeeded but ${lib.path} still does not exist`)
  }
  console.log(`[vitest.unit] built ${lib.path} in ${Math.round((Date.now() - started) / 1000)}s`)
}
