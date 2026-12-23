#!/usr/bin/env bun
/**
 * Crypto context strings come from the crypto-labels constants, never from a raw
 * `llamenos:` string literal (ci.yml `crypto-guardrails`).
 *
 * A violation is a string literal, in any quoting the language has, whose text
 * begins with `llamenos:` — single, double or template quotes in TypeScript;
 * plain, raw and byte strings in Rust; plain, multi-line and raw strings in Swift
 * and Kotlin (#3965: the old substring match only saw `"llamenos:`, so a
 * single-quoted label on main went unseen). The `llamenos:` URL scheme
 * (`'llamenos:'` alone, or `llamenos://…`) is not a label and is not flagged.
 * Only literals are read: a comment that names a label is documentation, and a
 * string that merely contains `llamenos:` further in is not a context.
 *
 * What is read is derived from git, not listed: every tracked source file that
 * is not test code (and, in Rust, not inside a `#[cfg(test)] mod`). A new tree
 * is scanned the day it is committed. The one list, REQUIRED_ROOTS, makes a
 * rename or removal of a known product tree a failure instead of a silently
 * smaller scan (#3920).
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

export type Lang = 'ts' | 'rust' | 'swift' | 'kotlin'

const LANG_BY_EXT: Record<string, Lang> = {
  ts: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  rs: 'rust',
  swift: 'swift',
  kt: 'kotlin',
  kts: 'kotlin',
}

const SOURCE_FILE = /\.(ts|tsx|mts|cts|rs|swift|kt|kts)$/
const TEST_PATH = /(^|\/)(tests|Tests|test|androidTest|__tests__)\/|\.(test|spec)\./

/**
 * Files that define the label constants, so spell every label out: the crate
 * registry and the TypeScript constants codegen writes from crypto-labels.json.
 */
const DEFINING_FILES = /^packages\/crypto\/src\/labels\.rs$|^packages\/shared\/crypto-labels\.ts$/

/** A literal that is a crypto context: `llamenos:` and then anything but the URL scheme's `//`. */
const LABEL_LITERAL = /^llamenos:(?!\/\/)./s

export const isTestPath = (path: string): boolean => TEST_PATH.test(path)

export const langOf = (path: string): Lang | undefined => LANG_BY_EXT[path.slice(path.lastIndexOf('.') + 1)]

export interface Literal {
  /** Offset of the opening quote. */
  offset: number
  /** The literal's text between its delimiters (a template literal: up to its first `${`). */
  text: string
}

const IDENT = /[\w$]/
/** Characters after which a TypeScript `/` begins a regular expression, not a division. */
const REGEX_AFTER = new Set('(,=:[!&|?{};+-*%<>~^'.split(''))
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await'])
const RUST_RAW = /b?r(#*)"/y
const RUST_CHAR = /'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]{1,6}\}|.)|[^\\'\n])'/y
const KOTLIN_CHAR = /'(?:\\(?:u[0-9a-fA-F]{4}|.)|[^\\'\n])'/y
const SWIFT_RAW = /(#+)("""|")/y
const RUST_TEST_MOD = /#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/y

/**
 * Every string literal in `src`, with comments skipped. A lexer, not a parser:
 * it knows each language's quotes, escapes and comments, and in TypeScript tells
 * a regular expression from a division by the token before the `/`. Literals in
 * a Rust `#[cfg(test)] mod` are left out, as test files are.
 */
export function stringLiterals(src: string, lang: Lang): Literal[] {
  const out: Literal[] = []
  const n = src.length
  const ts = lang === 'ts'
  let i = 0
  let depth = 0
  /** TypeScript: brace depths at which a `}` closes a template's `${` and resumes the template. */
  const templates: number[] = []
  /** Rust: the brace depth outside the current `#[cfg(test)] mod`, or -1 outside one. */
  let testModDepth = -1

  const record = (offset: number, text: string): void => {
    if (testModDepth < 0) out.push({ offset, text })
  }

  /** Skip a block comment starting at `i` (`/*`); Rust, Swift and Kotlin nest them. */
  const skipBlockComment = (): void => {
    let nest = 0
    while (i < n) {
      if (src.startsWith('/*', i)) {
        nest++
        i += 2
      } else if (src.startsWith('*/', i)) {
        nest--
        i += 2
        if (nest === 0 || ts) return
      } else i++
    }
  }

  /** Read a quoted literal whose body starts at `i`; `close` ends it, `\` escapes unless `raw`. */
  const readQuoted = (open: number, close: string, raw: boolean, endsAtNewline: boolean): void => {
    const start = i
    // A multi-line string's text begins on the line after its opening `"""`.
    const body = (from: number, to: number): string => {
      const text = src.slice(from, to)
      return close.startsWith('"""') ? text.replace(/^[ \t]*\r?\n[ \t]*/, '') : text
    }
    while (i < n) {
      const c = src[i]
      if (!raw && c === '\\') {
        i += 2
        continue
      }
      if (src.startsWith(close, i)) {
        record(open, body(start, i))
        i += close.length
        return
      }
      if (endsAtNewline && c === '\n') break
      i++
    }
    record(open, body(start, i))
  }

  /** Read template text from `i` up to its closing backtick or next `${`. */
  const readTemplate = (open: number, head: boolean): void => {
    const start = i
    while (i < n) {
      const c = src[i]
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '`') {
        if (head) record(open, src.slice(start, i))
        i++
        return
      }
      if (c === '$' && src[i + 1] === '{') {
        if (head) record(open, src.slice(start, i))
        i += 2
        depth++
        templates.push(depth)
        return
      }
      i++
    }
    if (head) record(open, src.slice(start, i))
  }

  const regexMayStart = (): boolean => {
    let j = i - 1
    while (j >= 0 && /\s/.test(src[j])) j--
    if (j < 0) return true
    if (IDENT.test(src[j])) {
      let k = j
      while (k >= 0 && IDENT.test(src[k])) k--
      return REGEX_AFTER_WORD.has(src.slice(k + 1, j + 1))
    }
    // `</` is a JSX closing tag, never a regular expression.
    return src[j] !== '<' && REGEX_AFTER.has(src[j])
  }

  const skipRegex = (): void => {
    i++
    let inClass = false
    while (i < n && src[i] !== '\n') {
      const c = src[i]
      if (c === '\\') i += 2
      else {
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          i++
          return
        }
        i++
      }
    }
  }

  while (i < n) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      skipBlockComment()
      continue
    }
    const identBefore = i > 0 && IDENT.test(src[i - 1])

    if (ts) {
      if (c === '`') {
        i++
        readTemplate(i - 1, true)
        continue
      }
      if (c === '}' && templates.length > 0 && templates[templates.length - 1] === depth) {
        templates.pop()
        depth--
        i++
        readTemplate(i - 1, false)
        continue
      }
      if (c === '"' || c === "'") {
        i++
        readQuoted(i - 1, c, false, true)
        continue
      }
      if (c === '/' && regexMayStart()) {
        skipRegex()
        continue
      }
    } else if (lang === 'rust') {
      if (c === '#' && testModDepth < 0) {
        RUST_TEST_MOD.lastIndex = i
        if (RUST_TEST_MOD.exec(src)) {
          testModDepth = depth
          i = RUST_TEST_MOD.lastIndex
          depth++
          continue
        }
      }
      if (!identBefore && (c === 'r' || c === 'b')) {
        RUST_RAW.lastIndex = i
        const m = RUST_RAW.exec(src)
        if (m) {
          i = RUST_RAW.lastIndex
          readQuoted(i - 1, `"${m[1]}`, true, false)
          continue
        }
      }
      if (c === '"') {
        i++
        readQuoted(i - 1, '"', false, false)
        continue
      }
      if (c === "'") {
        RUST_CHAR.lastIndex = i
        i = RUST_CHAR.exec(src) ? RUST_CHAR.lastIndex : i + 1 // otherwise a lifetime
        continue
      }
    } else {
      if (lang === 'swift' && c === '#') {
        SWIFT_RAW.lastIndex = i
        const m = SWIFT_RAW.exec(src)
        if (m) {
          i = SWIFT_RAW.lastIndex
          readQuoted(i - 1, `${m[2]}${m[1]}`, true, m[2] === '"')
          continue
        }
      }
      if (src.startsWith('"""', i)) {
        i += 3
        readQuoted(i - 1, '"""', lang === 'kotlin', false)
        continue
      }
      if (c === '"') {
        i++
        readQuoted(i - 1, '"', false, true)
        continue
      }
      if (lang === 'kotlin' && c === "'") {
        KOTLIN_CHAR.lastIndex = i
        i = KOTLIN_CHAR.exec(src) ? KOTLIN_CHAR.lastIndex : i + 1
        continue
      }
    }

    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === testModDepth) testModDepth = -1
    }
    i++
  }
  return out
}

/** `path:line:text` for every raw label in `content`, as `grep -n` would print it. */
export function findViolations(path: string, content: string): string[] {
  const lang = langOf(path)
  if (lang === undefined || DEFINING_FILES.test(path)) return []
  const lines = content.split('\n')
  const lineStarts = [0]
  for (let k = 0; k < content.length; k++) if (content[k] === '\n') lineStarts.push(k + 1)
  const lineOf = (offset: number): number => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  return stringLiterals(content, lang)
    .filter((literal) => LABEL_LITERAL.test(literal.text))
    .map((literal) => {
      const line = lineOf(literal.offset)
      return `${path}:${line + 1}:${lines[line]}`
    })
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
