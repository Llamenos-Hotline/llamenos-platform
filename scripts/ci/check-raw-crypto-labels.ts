#!/usr/bin/env bun
/**
 * Crypto context strings come from the crypto-labels constants, never from a raw
 * `llamenos:` string literal (ci.yml `crypto-guardrails`).
 *
 * The check is one regular expression run over each line, with no lexer: a
 * lexer that loses its place (an apostrophe in JSX text, `${}` or `\(…)`
 * interpolation, a `/` it took for a regex) stops seeing literals, and for a
 * guard every such slip is a missed label (#3965). A line is flagged when a
 * quote — `"`, `'` or a backtick, with any `b`/`r#` prefix — is immediately
 * followed by `llamenos:` and not by the URL scheme's `//`, or when a line
 * starts with `llamenos:` (the body of a Swift/Kotlin multi-line string). It can
 * only over-flag. Over-flagging is settled in the code: a trailing comment that
 * quotes a label is reworded, a label split by concatenation is a failure too.
 *
 * Exempt: comment-only lines (opening with a line or block comment marker, with
 * no code after a block comment's end), the two files that define the labels,
 * test code (see TEST_PATH), and in Rust a `#[cfg(test)] mod`.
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

/**
 * Files that define the label constants, so spell every label out: the crate
 * registry and the TypeScript constants codegen writes from crypto-labels.json.
 */
const DEFINING_FILES = /^packages\/crypto\/src\/labels\.rs$|^packages\/shared\/crypto-labels\.ts$/

/**
 * A quote and then `llamenos:` — the start of a label, anything but `llamenos://`;
 * a line that starts with `llamenos:` — a multi-line string's body; and a literal
 * that is or ends in `llamenos` and is then added to, the front half of a label
 * split by concatenation. (`'llamenos'` alone is the app, scheme and database name.)
 */
const RAW_LABEL = /["'`})]llamenos:(?!\/\/)|^\s*llamenos:(?!\/\/)|llamenos["'`]\s*\+/
// A comment line opens with `//`, `/*`, a block comment's ` * ` or its `*/`. A `*` hugging an
// identifier is Rust's dereference, and code after a `*/` is code: neither is exempt.
const COMMENT_START = /^\s*(?:\/\/|\/\*|\*(?=\s|$)|\*\/)/
const CODE_AFTER_COMMENT = /\*\/\s*\S/
const CFG_TEST = /^\s*#\[cfg\(test\)\]\s*$/
const MOD_OPEN = /^(\s*)(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/

export const isTestPath = (path: string): boolean => TEST_PATH.test(path)

/** Net `{` minus `}` in `line`, outside its string and char literals and comments. */
const braces = (line: string): number =>
  [...line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'|\/\/.*|\/\*.*?\*\//g, '')].reduce(
    (depth, c) => depth + (c === '{' ? 1 : c === '}' ? -1 : 0),
    0,
  )

/**
 * `path:line:text` for every raw label in `content`, as `grep -n` would print it.
 * A Rust `#[cfg(test)] mod` ends where its braces balance, or at the first line
 * that is just `}` at the indent of the `mod`, whichever comes first: a miscount
 * can only end the skip early (more is read), never run past the module.
 */
export function findViolations(path: string, content: string): string[] {
  if (!SOURCE_FILE.test(path) || DEFINING_FILES.test(path)) return []
  const rust = path.endsWith('.rs')
  const out: string[] = []
  let testMod: { indent: string; depth: number } | undefined
  let afterCfgTest = false
  content.split('\n').forEach((line, index) => {
    if (testMod) {
      testMod.depth += braces(line)
      if (testMod.depth <= 0 || line === `${testMod.indent}}`) testMod = undefined
      return
    }
    const mod = rust && afterCfgTest ? MOD_OPEN.exec(line) : null
    afterCfgTest = rust && CFG_TEST.test(line)
    if (mod) {
      const depth = braces(line)
      if (depth > 0) testMod = { indent: mod[1], depth }
    } else if (!(COMMENT_START.test(line) && !CODE_AFTER_COMMENT.test(line)) && RAW_LABEL.test(line)) out.push(`${path}:${index + 1}:${line}`)
  })
  return out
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
