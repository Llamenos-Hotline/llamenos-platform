/**
 * Temp directories that remove themselves (#3893).
 *
 * The suites used to call `mkdtempSync(join(tmpdir(), 'prefix-'))` and leave the
 * directory behind: one `test:fleet` run leaked 249 directories, and the shared
 * dev/review host reached ~118,000 of them (~100 GB) and filled its root disk.
 * `tmpDir(prefix)` is the same call with the directory recorded; a suite pairs it
 * with `afterAll(cleanupTmpDirs)` at module scope. The temp-directory guard rail in
 * the orchestrator suite fails a suite that creates one without registering the
 * cleanup, and fails a test that reaches for `mkdtemp` directly instead.
 *
 * The registration is explicit because it cannot be implicit. `bun test` runs every
 * file in ONE process and caches this module, so a hook registered here at import
 * belongs to the first file that imported it and every later file would leak; and a
 * hook registered later, from inside `beforeAll`/`beforeEach`, is run by bun as soon
 * as that hook phase ends — before the tests that need the directory. Registering at
 * each suite's own module scope is the only placement both runners honour.
 *
 * `process.on('exit')` is the boundary for a caller with no runner at all (a plain
 * script, a Playwright step). Bun does not run exit handlers, which is why the
 * runner registration is not optional there.
 *
 * Removal is `force: true`: a test that removes its own directory mid-run is still
 * correct, and the registered cleanup must not then fail the file.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIRS_KEY = Symbol.for('llamenos.tests.tmpDirs')
const globals = globalThis as unknown as Record<symbol, Set<string> | undefined>
const dirs: Set<string> = (globals[DIRS_KEY] ??= new Set<string>())

/** Removes every directory this process created through {@link tmpDir}. */
export function cleanupTmpDirs(): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.clear()
}

/**
 * A fresh temp directory under `os.tmpdir()`. `prefix` is the same name prefix
 * `mkdtemp` takes — keep the trailing `-`. Register `afterAll(cleanupTmpDirs)` in
 * the suite that calls this.
 */
export function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.add(dir)
  return dir
}

// One listener per process: vitest re-evaluates this module for every test file.
const EXIT_KEY = Symbol.for('llamenos.tests.tmpDirs.exitHooked')
const exitGlobals = globalThis as unknown as Record<symbol, boolean | undefined>
if (!exitGlobals[EXIT_KEY]) {
  exitGlobals[EXIT_KEY] = true
  process.on('exit', cleanupTmpDirs)
}
