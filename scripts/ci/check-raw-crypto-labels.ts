#!/usr/bin/env bun
/**
 * Crypto context strings come from the crypto-labels constants, never from a raw
 * `"llamenos:` literal (ci.yml `crypto-guardrails`).
 *
 * What is read is derived from git, not listed: every tracked source file that
 * is not test code. A new tree is scanned the day it is committed. The one list,
 * REQUIRED_ROOTS, makes a rename or removal of a known product tree a failure
 * instead of a silently smaller scan (#3920).
 *
 * Exit codes: 0 clean, 1 violations, 2 the scan could not read what it must
 * (git failed, a required root has no tracked source, a tracked file is
 * unreadable). "Could not look" is never "clean".
 *
 *   bun scripts/ci/check-raw-crypto-labels.ts [repo-root]
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnGit } from '../lib/git-ancestry'

export const REQUIRED_ROOTS: readonly string[] = [
  'apps/android/app/src/main/',
  'apps/desktop/src/',
  'apps/ios/Sources/',
  'apps/worker/',
  'packages/crypto/src/',
  'packages/protocol/',
  'packages/shared/',
  'signal-notifier/src/',
  'sip-bridge/src/',
  'src/client/',
]

const SOURCE_FILE = /\.(ts|tsx|mts|cts|rs|swift|kt|kts)$/
const TEST_PATH = /(^|\/)(tests|Tests|test|androidTest|__tests__)\/|\.(test|spec)\./

/** Files that may spell a label out: where the constants are defined, and this checker. */
const DEFINING_FILES = /labels\.rs$|hub-event-crypto\.ts$|^scripts\/ci\/check-raw-crypto-labels\.ts$/

const NEEDLE = '"llamenos:'

/** Lines that hold the needle without being a crypto context used in code. */
const ALLOWED_LINES: readonly RegExp[] = [
  /\/\/.*llamenos:/, // line and doc comments
  /\*.*"llamenos:/, // block comments
  /pub const.*=.*"llamenos:/, // Rust constant definitions
  /private let LABEL_/, // Swift constant definitions
  /private const val LABEL_/, // Kotlin constant definitions
  /assert_eq!/,
  /#\[test\]/,
  /let aad = b"llamenos:/,
  /"llamenos:event"/, // WebSocket event tags at the protocol boundary
  /"llamenos:provision-/,
  /"llamenos:stronghold/, // desktop vault salt
  /"llamenos:\/\//, // deep-link URLs
]

export const isTestPath = (path: string): boolean => TEST_PATH.test(path)

/** `path:line:text` for every raw label in `content`, as `grep -n` would print it. */
export function findViolations(path: string, content: string): string[] {
  if (DEFINING_FILES.test(path)) return []
  return content.split('\n').flatMap((line, i) =>
    line.includes(NEEDLE) && !ALLOWED_LINES.some((allowed) => allowed.test(line)) ? [`${path}:${i + 1}:${line}`] : [],
  )
}

export interface ScanResult {
  scanned: string[]
  /** Tracked source files left out because they are test code. */
  excluded: string[]
  violations: string[]
  missingRoots: string[]
}

/** Throws when git cannot list the tree or a tracked file cannot be read. */
export function scan(root: string): ScanResult {
  const ls = spawnGit(root)(['ls-files', '-z'])
  if (ls.exitCode !== 0) throw new Error(`git ls-files failed in ${root}: ${ls.stderr.trim() || ls.signal}`)
  const sources = ls.stdout.split('\0').filter((path) => SOURCE_FILE.test(path))
  const scanned = sources.filter((path) => !isTestPath(path))
  return {
    scanned,
    excluded: sources.filter(isTestPath),
    violations: scanned.flatMap((path) => findViolations(path, readFileSync(join(root, path), 'utf8'))),
    missingRoots: REQUIRED_ROOTS.filter((dir) => !scanned.some((path) => path.startsWith(dir))),
  }
}

export function run(root: string, log: (line: string) => void = console.log): 0 | 1 | 2 {
  let result: ScanResult
  try {
    result = scan(root)
  } catch (error) {
    log(`::error::Raw crypto label scan could not run: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  const { scanned, excluded, violations, missingRoots } = result
  log(`Scanned ${scanned.length} of ${scanned.length + excluded.length} tracked source files (${excluded.length} are test code).`)
  for (const dir of REQUIRED_ROOTS) log(`  ${dir}: ${scanned.filter((path) => path.startsWith(dir)).length}`)

  if (violations.length > 0) {
    log('::error::Raw crypto label string literals found — use constants from crypto-labels instead:')
    for (const violation of violations) log(violation)
  }
  for (const dir of missingRoots) {
    log(`::error::No tracked source under ${dir}: it was renamed or removed. Update REQUIRED_ROOTS in scripts/ci/check-raw-crypto-labels.ts.`)
  }
  if (missingRoots.length > 0) return 2
  if (violations.length > 0) return 1
  log('No raw crypto label violations found.')
  return 0
}

if (import.meta.main) process.exit(run(process.argv[2] ?? join(import.meta.dir, '..', '..')))
