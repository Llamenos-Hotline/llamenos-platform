/**
 * Temp directories that remove themselves (#3893).
 *
 * The suites used to call `mkdtempSync(join(tmpdir(), 'prefix-'))` and leave the
 * directory behind: one `test:fleet` run leaked 249 directories, and the shared
 * dev/review host reached ~118,000 of them (~100 GB) and filled its root disk.
 * `tmpDir(prefix)` is the same call with the removal registered, so a test cannot
 * forget it. The temp-directory guard rail in the orchestrator suite fails a test
 * file that reaches for `mkdtemp` directly instead.
 *
 * Cleanup is registered with the runner that loaded this module — vitest for the
 * orchestrator suite, `bun:test` for the repo tier. Registering once at import is
 * not enough for `bun test`: it runs every file in ONE process and caches this
 * module, so an import-time hook belongs to the first file that imported it and
 * every later file would leak. Bun also does not run `process.on('exit')`
 * handlers. So the hook is re-armed by `tmpDir()` itself whenever no hook is
 * pending, which under bun happens inside the file that is creating the directory.
 *
 * The directory set lives on the process and the exit hook is installed once, so
 * a runner that reuses a process across files neither leaks a listener per file
 * nor loses a directory created by an earlier module instance. The exit hook is
 * the boundary for a plain script or a Playwright step, which has no runner hooks.
 *
 * Removal is `force: true`: a test that removes its own directory mid-run is still
 * correct, and the registered cleanup must not then fail the file.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface Registry {
  dirs: Set<string>
  exitHooked: boolean
  /** A runner hook is armed and has not run yet. */
  armed: boolean
  afterAll?: (fn: () => void) => void
}

const REGISTRY_KEY = Symbol.for('llamenos.tests.tmpDirs')
const globals = globalThis as unknown as Record<symbol, Registry | undefined>
const registry: Registry = (globals[REGISTRY_KEY] ??= { dirs: new Set<string>(), exitHooked: false, armed: false })

/** Removes every directory this process created through {@link tmpDir}. */
export function cleanupTmpDirs(): void {
  for (const dir of registry.dirs) rmSync(dir, { recursive: true, force: true })
  registry.dirs.clear()
}

function arm(): void {
  if (registry.armed || registry.afterAll === undefined) return
  registry.armed = true
  registry.afterAll(() => {
    registry.armed = false
    cleanupTmpDirs()
  })
}

/**
 * A fresh temp directory under `os.tmpdir()`, removed when the test file finishes.
 * `prefix` is the same name prefix `mkdtemp` takes — keep the trailing `-`.
 */
export function tmpDir(prefix: string): string {
  arm()
  const dir = mkdtempSync(join(tmpdir(), prefix))
  registry.dirs.add(dir)
  return dir
}

if (!registry.exitHooked) {
  registry.exitHooked = true
  process.on('exit', cleanupTmpDirs)
}

// The specifier is a variable so neither bundler tries to resolve the runner this
// file is NOT running under: `bun:test` does not exist for vite, and `vitest` is not
// importable from a plain `bun test` process.
const runner = process.env['VITEST'] ? 'vitest' : 'bun:test'
try {
  const { afterAll } = (await import(/* @vite-ignore */ runner)) as { afterAll: (fn: () => void) => void }
  registry.afterAll = afterAll
  arm()
} catch {
  // No runner hooks here (a script, a config module, a Playwright step): the exit hook above is the boundary.
}
