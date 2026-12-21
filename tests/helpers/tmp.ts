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
 * orchestrator suite, `bun:test` for the repo tier — and, because a helper can also
 * be loaded by a plain script or a Playwright step, with `process.on('exit')` as
 * well. The exit hook is installed once per process and the directory set lives on
 * the process, so a runner that reuses a process across files neither leaks a
 * listener per file nor loses a directory created by an earlier module instance.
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
}

const REGISTRY_KEY = Symbol.for('llamenos.tests.tmpDirs')
const globals = globalThis as unknown as Record<symbol, Registry | undefined>
const registry: Registry = (globals[REGISTRY_KEY] ??= { dirs: new Set<string>(), exitHooked: false })

/** Removes every directory this process created through {@link tmpDir}. */
export function cleanupTmpDirs(): void {
  for (const dir of registry.dirs) rmSync(dir, { recursive: true, force: true })
  registry.dirs.clear()
}

/**
 * A fresh temp directory under `os.tmpdir()`, removed when the test file finishes.
 * `prefix` is the same name prefix `mkdtemp` takes — keep the trailing `-`.
 */
export function tmpDir(prefix: string): string {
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
  afterAll(cleanupTmpDirs)
} catch {
  // No runner hooks here (a script, a config module, a Playwright step): the exit hook above is the boundary.
}
