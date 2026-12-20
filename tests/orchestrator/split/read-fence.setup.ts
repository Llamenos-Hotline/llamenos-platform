import childProcess from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, expect } from 'vitest'
import { NARROW_INPUTS, NARROW_UNTRACKED_INPUTS } from './narrow-inputs'
import { describeViolations, ReadFence, type ReadKind } from './read-fence'

/**
 * Installs the read fence (read-fence.ts) over `node:fs` for the narrow
 * orchestrator project (#3817). Runs once per test file, before it loads.
 *
 * A violation does NOT throw at the read: the test may wrap the read in a
 * `try`/`existsSync` and swallow it, and the fence must not change what a test does.
 * It is recorded and fails the file in `afterAll`, naming every path.
 *
 * `FLEET_READ_FENCE=audit` records instead of failing and appends each file's
 * observed reads to `FLEET_READ_FENCE_REPORT` (JSON lines). That report is how
 * `narrow-inputs.ts` is derived and re-derived; it is a diagnostic, never a CI mode.
 */

const root = process.env['FLEET_READ_FENCE_ROOT'] ?? join(__dirname, '..', '..', '..')
const fence = new ReadFence({
  root,
  ownTrees: ['orchestrator/', 'tests/orchestrator/'],
  inputs: [...NARROW_INPUTS, ...NARROW_UNTRACKED_INPUTS],
})

type Fn = (...args: unknown[]) => unknown

/** fs function name -> the kind of read it is, and which argument is the path. */
const WATCHED: Record<string, ReadKind> = {
  readFileSync: 'content', readFile: 'content', createReadStream: 'content',
  openSync: 'content', open: 'content', readlinkSync: 'content', readlink: 'content',
  statSync: 'exists', stat: 'exists', lstatSync: 'exists', lstat: 'exists',
  realpathSync: 'exists', realpath: 'exists',
  readdirSync: 'listing', readdir: 'listing', opendirSync: 'listing', opendir: 'listing',
  existsSync: 'exists', accessSync: 'exists', access: 'exists',
}
/** Copies read their SOURCE; a recursive copy enumerates it. */
const COPIES = ['copyFileSync', 'copyFile', 'cpSync', 'cp']

function wrap(owner: Record<string, unknown>, name: string, kind: ReadKind, label: string): void {
  const original = owner[name] as Fn | undefined
  if (typeof original !== 'function') return
  const wrapped: Fn = function (this: unknown, ...args: unknown[]) {
    fence.check(`${label}${name}`, kind, args[0])
    return original.apply(this, args)
  }
  // `realpathSync.native` and friends live on the function object.
  Object.assign(wrapped, original)
  owner[name] = wrapped
}

function wrapCopy(owner: Record<string, unknown>, name: string, label: string): void {
  const original = owner[name] as Fn | undefined
  if (typeof original !== 'function') return
  owner[name] = function (this: unknown, ...args: unknown[]) {
    const opts = args[2] as { recursive?: boolean } | undefined
    fence.check(`${label}${name}`, opts?.recursive ? 'listing' : 'content', args[0])
    return original.apply(this, args)
  }
}

const fsObj = fs as unknown as Record<string, unknown>
const promisesObj = fs.promises as unknown as Record<string, unknown>
for (const [name, kind] of Object.entries(WATCHED)) {
  wrap(fsObj, name, kind, 'fs.')
  wrap(promisesObj, name, kind, 'fs.promises.')
}
for (const name of COPIES) {
  wrapCopy(fsObj, name, 'fs.')
  wrapCopy(promisesObj, name, 'fs.promises.')
}
// `fs.realpathSync.native` is a separate function the wrapper above does not cover.
const realpath = fs.realpathSync as unknown as { native?: Fn }
if (realpath.native) {
  const nativeOriginal = realpath.native
  realpath.native = (...args: unknown[]) => { fence.check('fs.realpathSync.native', 'exists', args[0]); return nativeOriginal(...args) }
}

// Child processes: the fence sees where one starts and which repo paths it is handed.
const procObj = childProcess as unknown as Record<string, unknown>
/** `command` is the file for these; `shell` ones take a command LINE instead. */
function checkSpawn(name: string, args: unknown[]): void {
  const argv = args.find((a, i) => i > 0 && Array.isArray(a)) as string[] | undefined
  const opts = args.find((a, i) => i > 0 && a !== null && typeof a === 'object' && !Array.isArray(a)) as
    { cwd?: unknown; shell?: unknown } | undefined
  const first = typeof args[0] === 'string' ? args[0] : ''
  const shell = name === 'exec' || name === 'execSync' || Boolean(opts?.shell)
  const line = shell ? first.split(/\s+/) : [first]
  fence.checkSpawn(`child_process.${name}`, opts?.cwd, [...line, ...(argv ?? [])].filter((w) => typeof w === 'string'), {
    program: first, argv: (argv ?? []).filter((w) => typeof w === 'string'), shell,
  })
}
const SPAWNERS = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync']
for (const name of SPAWNERS) {
  const original = procObj[name] as Fn | undefined
  if (typeof original !== 'function') continue
  procObj[name] = function (this: unknown, ...args: unknown[]) {
    checkSpawn(name, args)
    return original.apply(this, args)
  }
  // `promisify(exec)` / `promisify(execFile)` find their own implementation under a
  // symbol on the function; losing it changes what the promise resolves to.
  const custom = (original as unknown as Record<symbol, Fn | undefined>)[promisify.custom]
  if (custom) {
    const patched = procObj[name] as unknown as Record<symbol, Fn>
    patched[promisify.custom] = function (this: unknown, ...args: unknown[]) {
      checkSpawn(name, args)
      return custom.apply(this, args)
    }
  }
}
// Test files import named bindings from `node:fs`; those only see the patched
// functions after the ESM wrapper is re-synced.
syncBuiltinESMExports()

const audit = process.env['FLEET_READ_FENCE'] === 'audit'

afterAll(() => {
  const report = process.env['FLEET_READ_FENCE_REPORT']
  if (audit && report) {
    const file = expect.getState().testPath ?? 'unknown'
    const reads = [...fence.observed].map(([path, kinds]) => ({ path, kinds: [...kinds], ops: [...kinds].map((k) => fence.ops.get(`${k} ${path}`)) }))
    fs.appendFileSync(report, `${JSON.stringify({ file, reads })}\n`)
    return
  }
  if (fence.violations.length === 0) return
  throw new Error(
    `read fence (#3817): this test file read repo paths that the narrow orchestrator group does not declare.\n` +
    `${describeViolations(fence.violations)}\n` +
    `The narrow group runs only when the CI \`orchestrator\` flag is true, so a path it reads must be in\n` +
    `tests/orchestrator/split/narrow-inputs.ts AND matched by ORCHESTRATOR_RE in .github/scripts/detect-changed-platforms.sh.\n` +
    `If the read is real and broad (it enumerates a large tree, runs git in the repo, or must run on a backend-only change), move the file to\n` +
    `WIDE_TEST_FILES in tests/orchestrator/split/groups.ts instead.`,
  )
})
