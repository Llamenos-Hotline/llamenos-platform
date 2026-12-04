/**
 * The context bundle: the ONE markdown file an expert's review job reads
 * instead of making many gh/git tool calls (spec: token lever).
 *
 * Small, relevant and deterministic: the same inputs give byte-identical
 * output, so the engine's prompt cache hits. Everything is sorted explicitly
 * (plain code-unit order, never locale), there are no timestamps, and only
 * repo-relative paths are written, never the worktree's location. No network
 * I/O: the daemon fetches the brief and PR body and hands them in.
 *
 * Layout: header, brief, PR body, this expert's prior threads, the diff
 * grouped into related files (a module with its test; a locale family
 * collapsed to a representative plus a list), then the full text of changed
 * files under `FULL_TEXT_MAX_LINES`. In threads mode only the named threads
 * and `ANCHOR_CONTEXT_LINES` lines around each anchor are written.
 *
 * The diff is the PR's OWN change, `base...head`, produced with rangediff's
 * pinned options, minus `--binary` (a base85 blob is noise to a reader) and
 * plus `--text`, so a PR's in-tree `.gitattributes` cannot hide a file's diff
 * by calling it binary. A diff is ALWAYS shown: NUL, invalid UTF-8 and other
 * control bytes are written as visible `\xNN` escapes and bidi controls as
 * `\u{XXXX}` (CR is plain text), with a count, so one
 * stray byte cannot hide a file from the expert. Only a true binary (over 10% non-text bytes, diff over
 * `maxBinaryDiffBytes`) is listed, not shown, and the header counts
 * those ("Binary changes the expert cannot see"). Deleted files and files
 * reverted since the last review are listed under "Changed files" too; a git
 * failure throws. Every path is model input: one with a control, bidi or
 * separator character is refused, and each is written in an inline code span,
 * never in a fence info string. With `since` the diff is the two-dot
 * `since..head`, never three-dot: a force push back to an ancestor of `since`
 * would diff from a merge base that already holds the lines `since` removed.
 * It is restricted to the paths the PR itself changed, plus every path in
 * `changedSince` (shown even with no diff text), so a merge from main since
 * the last review does not appear. When that shows nothing in scope while
 * `changedSince` is non-empty or unknown, the bundle is a full review instead.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { DIFF_PART_MAX_CHARS, DIFF_PART_MAX_LINES, DIFF_LINE_MAX_CHARS, wrapLine } from '../review-diff.js'
import { DIFF_ARGS, git } from './rangediff.js'
import { concernsExpert, type Expert } from './roster.js'
import type { Actor, PrBlock, SelectedBy, ThreadState } from './router.js'

/** Files shorter than this many lines are inlined in full; longer ones are referenced by path. */
export const FULL_TEXT_MAX_LINES = 400
/** Default ceiling for a whole bundle; over it the full-text sections give way to references, never the diff. */
export const DEFAULT_MAX_BUNDLE_BYTES = 400 * 1024
/** A file with non-text bytes whose diff is larger than this is a true binary: listed, not shown. */
export const DEFAULT_MAX_BINARY_DIFF_BYTES = 256 * 1024
/** Git processes run side by side when reading many files. */
const GIT_CONCURRENCY = 8
/** Lines of the head file shown on each side of a thread's anchor. */
export const ANCHOR_CONTEXT_LINES = 30

export interface ContextPr {
  number: number
  /** Base ref or sha the PR is diffed against (merge base is taken: `base...head`). */
  base: string
  head: string
  briefIssue?: number
  briefBody: string
  body: string
}

/** A prior thread with the texts of its comments, oldest first, and its anchor line at head when known. */
export interface ContextThread {
  thread: ThreadState
  line?: number
  comments: readonly string[]
}

export interface ContextOptions {
  pr: ContextPr
  expert: Expert
  /** How the expert was selected. Only path selection (`globs`, `always`) filters the diff to its area. */
  selectedBy: SelectedBy
  /** A checkout or clone holding `pr.base`, `pr.head` and `since`. */
  worktree: string
  /** The head this expert last judged: the diff becomes `since..head` (two-dot). */
  since?: string
  /** With `since`: the PR's own-diff paths whose patch id differs between
   *  `since` and head (rangediff `changedSince`), always shown; undefined when
   *  unknown. */
  changedSince?: readonly string[]
  /** Every prior thread of this PR; only the expert's own are used. */
  priorThreads?: readonly ContextThread[]
  /** Thread ids: write only those threads and their anchors. */
  threads?: readonly string[]
  /** A re-judge of these PR-level blocks (I3): the header names them, and
   *  the review's `cleared` may list any that are gone. */
  rejudge?: readonly string[]
  /** The PR's uncleared PR-level blocks; only the expert's own are written,
   *  each under its pseudo-thread id (`prBlockThread`). */
  prBlocks?: readonly PrBlock[]
  out: string
  /** Bundle size ceiling in bytes; default `DEFAULT_MAX_BUNDLE_BYTES`. */
  maxBytes?: number
  /** Non-text diffs above this many bytes are listed, not shown; default `DEFAULT_MAX_BINARY_DIFF_BYTES`. */
  maxBinaryDiffBytes?: number
}

export interface ContextResult {
  path: string
  bytes: number
  /** Changed files the bundle covers (diff, or thread anchors in threads mode). */
  files: number
}

/** `--text` makes git diff a file by its bytes whatever `.gitattributes` says
 *  (in-tree attributes are PR-controlled); real binaries are told apart by a
 *  NUL or invalid UTF-8 in the output. `core.attributesFile` neutralises the
 *  user's global attributes. */
const DIFF_ARGS_TEXT = ['-c', 'core.attributesFile=/dev/null', ...DIFF_ARGS.filter((a) => a !== '--binary'), '--text']
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const LOCALE_DIRS: ReadonlySet<string> = new Set(['locale', 'locales'])
const TEST_MARKER = /\.(?:test|spec)(?=\.[^./]+$)/
/** C0 and C1 controls, DEL, bidi controls and the line/paragraph separators: none may sit in a path. */
const UNSAFE_PATH_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const normalize = (s: string): string => s.replace(/\r\n?/g, '\n')
const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const baseOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1)

/** The longest run of backticks in `text`. */
function longestBacktickRun(text: string): number {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) if (run.length > longest) longest = run.length
  return longest
}

/** `text` as an inline code span no content can close; paths are model input. */
function code(text: string): string {
  const fence = '`'.repeat(longestBacktickRun(text) + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

/** A path with a control, bidi or separator character could break out of any line it is written on. */
function assertSafePath(path: string): void {
  if (UNSAFE_PATH_CHARS.test(path)) throw new Error(`refusing path with a control character: ${JSON.stringify(path)}`)
}

async function changedPaths(worktree: string, range: string): Promise<string[]> {
  const out = UTF8.decode(await git(worktree, [...DIFF_ARGS_TEXT, '--name-only', '-z', range, '--']))
  const paths = out.split('\0').filter((p) => p !== '').sort(byCodeUnit)
  paths.forEach(assertSafePath)
  return paths
}

const LENIENT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
/** Text as is: tab, newline, CR, printable ASCII and every non-ASCII code point. */
const PLAIN_TEXT = /^[\t\n\r\u0020-\u007e\u0080-\u{10ffff}]*$/u
/**
 * The invisible code points shown as `\u{XXXX}` in all text of the bundle,
 * never silent, by class (inclusive ranges). The expert prompt (skills.ts)
 * renders its escape list and rules from this, so the two cannot drift.
 * - `bidi`: bidi overrides and isolates, and the line/paragraph separators (Trojan Source);
 * - `zeroWidth`: zero-width characters, joiners and direction marks (normal spelling in some scripts: Persian uses U+200C);
 * - `tags`: Unicode tag characters, an invisible ASCII-smuggling channel.
 */
export const ESCAPED_CODE_POINTS = {
  bidi: [[0x202a, 0x202e], [0x2066, 0x2069], [0x2028, 0x2029]],
  zeroWidth: [[0x200b, 0x200f], [0x061c, 0x061c], [0x2060, 0x2060], [0xfeff, 0xfeff]],
  tags: [[0xe0000, 0xe007f]],
} as const satisfies Record<string, readonly (readonly [number, number])[]>

/** How the bundle writes one escaped code point. */
export const codePointEscape = (cp: number): string => `\\u{${cp.toString(16).toUpperCase()}}`

const BIDI_CHARS = new RegExp(`[${Object.values(ESCAPED_CODE_POINTS).flat()
  .map(([lo, hi]) => (lo === hi ? `\\u{${lo.toString(16)}}` : `\\u{${lo.toString(16)}}-\\u{${hi.toString(16)}}`)).join('')}]`, 'u')
const BIDI_CHARS_ALL = new RegExp(BIDI_CHARS.source, 'gu')
const hex = (b: number): string => `\\x${b.toString(16).padStart(2, '0')}`
const bidiEscape = (ch: string): string => codePointEscape(ch.codePointAt(0) as number)

/** `text` with bidi controls written as `\u{XXXX}`. */
export function escapeBidi(text: string): string {
  return text.replace(BIDI_CHARS_ALL, bidiEscape)
}

/** C0 controls but tab and newline, DEL, and the C1 controls (U+0080–U+009F). */
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/**
 * Model text made safe for a terminal or a reader: every C0 control except
 * tab and newline (CR and ESC included), DEL and every C1 control written as
 * `\xNN`, and the invisible code points (`ESCAPED_CODE_POINTS`) as
 * `\u{XXXX}`. Idempotent: its output holds none of those characters.
 */
export function escapeControls(text: string): string {
  return escapeBidi(text.replace(CONTROL_CHARS, (ch) => hex(ch.charCodeAt(0))))
}

/**
 * Bytes as text, with everything that is not text made visible: invalid UTF-8
 * as `\xNN` per byte, and NUL, DEL and every C0 control except tab, newline
 * and CR likewise; bidi controls as `\u{XXXX}`. `count` is everything escaped
 * (what the reader is told about); `nonText` is the bytes that are not text,
 * bidi controls excluded (what decides a true binary).
 */
export function escapeNonText(bytes: Uint8Array): { text: string; count: number; nonText: number } {
  try {
    const whole = LENIENT_UTF8.decode(bytes)
    if (PLAIN_TEXT.test(whole) && !BIDI_CHARS.test(whole)) return { text: whole, count: 0, nonText: 0 }
  } catch { /* some bytes are not UTF-8: escaped below */ }
  const out: string[] = []
  let count = 0
  let nonText = 0
  let i = 0
  while (i < bytes.length) {
    const b = bytes[i] as number
    if (b < 0x80) {
      if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b < 0x7f)) out.push(String.fromCharCode(b))
      else { out.push(hex(b)); count++; nonText++ }
      i++
      continue
    }
    const len = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0
    let ch: string | undefined
    if (len > 0 && i + len <= bytes.length) {
      try { ch = LENIENT_UTF8.decode(bytes.subarray(i, i + len)) } catch { ch = undefined }
    }
    if (ch === undefined) { out.push(hex(b)); count++; nonText++; i++ }
    else if (BIDI_CHARS.test(ch)) { out.push(bidiEscape(ch)); count++; i += len }
    else { out.push(ch); i += len }
  }
  return { text: out.join(''), count, nonText }
}

/** One path's diff: always shown, non-text bytes escaped; `hidden` only for a true binary over `maxBinary` bytes. */
type PathDiff = { kind: 'shown'; text: string; escaped: number } | { kind: 'hidden'; bytes: number }

async function pathDiff(worktree: string, range: string, path: string, maxBinary: number): Promise<PathDiff> {
  const bytes = await git(worktree, [...DIFF_ARGS_TEXT, range, '--', path])
  const { text, count, nonText } = escapeNonText(bytes)
  // A true binary is mostly non-text bytes; one stray byte never hides a file.
  if (bytes.length > maxBinary && nonText * 10 > bytes.length) return { kind: 'hidden', bytes: bytes.length }
  return { kind: 'shown', text, escaped: count }
}

/** `fn` over `items`, `GIT_CONCURRENCY` at a time; results in input order. */
async function inPool<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) results[i] = await fn(items[i] as T)
  }
  await Promise.all(Array.from({ length: Math.min(GIT_CONCURRENCY, items.length) }, worker))
  return results
}

type HeadFile = { kind: 'text'; text: string } | { kind: 'deleted' } | { kind: 'nontext'; bytes: number }

/** The file at `head`. A git failure throws: a file must never vanish from the bundle unnoticed. */
async function fileAtHead(worktree: string, head: string, path: string): Promise<HeadFile> {
  const entry = UTF8.decode(await git(worktree, ['--no-replace-objects', 'ls-tree', '-z', head, '--', path])).split('\0')[0] ?? ''
  const [meta = '', entryPath = ''] = entry.split('\t')
  const [, type, sha] = meta.split(' ')
  if (entry === '' || entryPath !== path || type === 'tree') return { kind: 'deleted' }
  if (type !== 'blob' || sha === undefined) return { kind: 'nontext', bytes: 0 }
  const bytes = await git(worktree, ['--no-replace-objects', 'cat-file', 'blob', sha])
  if (bytes.includes(0)) return { kind: 'nontext', bytes: bytes.length }
  try {
    return { kind: 'text', text: escapeBidi(normalize(UTF8.decode(bytes))) }
  } catch {
    return { kind: 'nontext', bytes: bytes.length }
  }
}

/** A fence longer than any backtick run in `text`, so content cannot close it. */
function fenceFor(text: string): string {
  return '`'.repeat(Math.max(3, longestBacktickRun(text) + 1))
}

/** A fenced block; `info` is a fixed word, never a path. */
export function fenced(info: string, text: string): string {
  const fence = fenceFor(text)
  return `${fence}${info}\n${text.endsWith('\n') ? text.slice(0, -1) : text}\n${fence}`
}

const quote = (text: string): string => {
  const t = escapeBidi(normalize(text)).trimEnd()
  return t === '' ? '> (empty)' : t.split('\n').map((l) => (l === '' ? '>' : `> ${l}`)).join('\n')
}

/** Splits wrapped diff lines into blocks inside the part line and char limits. */
function diffParts(diff: string): string[] {
  const lines = normalize(diff).split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const parts: string[][] = []
  let cur: string[] = []
  let chars = 0
  for (const line of lines.flatMap(wrapLine)) {
    if (cur.length > 0 && (cur.length + 1 > DIFF_PART_MAX_LINES || chars + line.length + 1 > DIFF_PART_MAX_CHARS)) {
      parts.push(cur)
      cur = []
      chars = 0
    }
    cur.push(line)
    chars += line.length + 1
  }
  if (cur.length > 0) parts.push(cur)
  return parts.map((p) => p.join('\n'))
}

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

interface Group {
  kind: 'files' | 'locales'
  /** Sorted, a source file before its test. */
  files: string[]
  /** locales only: the family's other files, sorted. */
  others: string[]
}

const isLocaleFile = (p: string): boolean => {
  const parts = p.split('/')
  return p.endsWith('.json') && parts.length >= 2 && LOCALE_DIRS.has(parts[parts.length - 2] as string)
}

function stemOf(p: string): string {
  return baseOf(p).replace(TEST_MARKER, '')
}

/**
 * Related files: a test joins the source file it tests, the same directory's
 * first, else the only changed non-test file of that name anywhere (tests
 * live in a mirrored tree); an ambiguous or missing match stands alone.
 * Locale JSON files sharing a directory collapse into one family.
 */
export function groupFiles(paths: readonly string[]): Group[] {
  const sorted = [...paths].sort(byCodeUnit)
  const families = new Map<string, string[]>()
  for (const p of sorted.filter(isLocaleFile)) families.set(dirOf(p), [...(families.get(dirOf(p)) ?? []), p])
  const groups: Group[] = []
  const rest: string[] = []
  for (const p of sorted) {
    if (isLocaleFile(p) && (families.get(dirOf(p))?.length ?? 0) >= 2) continue
    rest.push(p)
  }
  for (const [, members] of families) {
    if (members.length < 2) continue
    const rep = members.find((m) => baseOf(m) === 'en.json') ?? (members[0] as string)
    groups.push({ kind: 'locales', files: [rep], others: members.filter((m) => m !== rep) })
  }
  const sources = rest.filter((p) => !TEST_MARKER.test(baseOf(p)))
  const attached = new Map<string, string[]>(sources.map((s) => [s, []]))
  const standalone: string[] = []
  for (const t of rest.filter((p) => TEST_MARKER.test(baseOf(p)))) {
    const stem = stemOf(t)
    const sameDir = sources.filter((s) => dirOf(s) === dirOf(t) && baseOf(s).replace(/\.[^./]+$/, '') === stem.replace(/\.[^./]+$/, ''))
    const anywhere = sources.filter((s) => baseOf(s).replace(/\.[^./]+$/, '') === stem.replace(/\.[^./]+$/, ''))
    const owner = sameDir.length >= 1 ? sameDir[0] : anywhere.length === 1 ? anywhere[0] : undefined
    if (owner === undefined) standalone.push(t)
    else attached.get(owner)?.push(t)
  }
  for (const [s, tests] of attached) groups.push({ kind: 'files', files: [s, ...tests], others: [] })
  for (const t of standalone) groups.push({ kind: 'files', files: [t], others: [] })
  return groups.sort((a, b) => byCodeUnit(a.files[0] as string, b.files[0] as string))
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const actorText = (a: Actor): string => (a.kind === 'expert' ? `expert ${a.name}` : a.kind === 'unknown' ? `unknown ${escapeBidi(a.login)}` : a.kind)

function renderThread(t: ContextThread, excerpt: string | undefined): string {
  const s = t.thread
  const flags = [
    s.resolved ? `resolved by ${s.resolvedBy === undefined ? 'unknown' : actorText(s.resolvedBy)}${s.resolvedAt === undefined ? '' : ` at ${s.resolvedAt}`}` : 'open',
    s.blocking ? 'blocking' : 'non-blocking',
    ...(s.outdated ? ['outdated'] : []),
    `last by ${s.lastBy}`,
  ]
  const where = code(t.line === undefined ? s.path : `${s.path}:${t.line}`)
  const parts = [`### Thread ${s.id}`, `${where} (${flags.join(', ')})`, ...t.comments.map(quote)]
  if (excerpt !== undefined) parts.push(excerpt)
  return parts.join('\n\n')
}

/** `ANCHOR_CONTEXT_LINES` each side of `line`, numbered, from the file at head. */
function anchorExcerpt(path: string, line: number | undefined, file: HeadFile): string {
  if (file.kind === 'deleted') return `(${code(path)} is deleted at head)`
  if (file.kind === 'nontext') return `(${code(path)} is binary or non-text at head, ${file.bytes} bytes — inspect manually)`
  if (line === undefined) return `(anchor line unknown for ${code(path)})`
  const lines = file.text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const from = Math.max(1, line - ANCHOR_CONTEXT_LINES)
  const to = Math.min(lines.length, line + ANCHOR_CONTEXT_LINES)
  if (from > to) return `(${code(path)} has ${lines.length} lines; the anchor ${line} is past its end)`
  const body = lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join('\n')
  return `${code(`${path}:${from}-${to}`)}\n\n${fenced('text', body)}`
}

/** `diff`: the bundle's incremental base, or the `since` it fell back to a full review from. */
function renderHeader(o: ContextOptions, scope: string, filtered?: { excluded: number; total: number }, hiddenBinaries = 0,
  diff: { since?: string; fallbackFrom?: string } = o.since === undefined ? {} : { since: o.since }): string {
  const { pr } = o
  return [
    `# Review context: PR #${pr.number}`,
    '',
    `- PR: #${pr.number}`,
    `- Base: ${pr.base}`,
    `- Head: ${pr.head}`,
    ...(diff.since === undefined ? [] : [`- Incremental since: ${diff.since}`]),
    ...(diff.fallbackFrom === undefined ? [] : [`- Full review: the diff since ${diff.fallbackFrom} shows nothing in scope, yet the PR's own diff changed (or is unknown)`]),
    ...(o.rejudge === undefined ? [] : [`- Re-judge PR-level blocks: ${[...o.rejudge].sort(byCodeUnit).map((f) => code(prBlockThread(f))).join(', ')}`]),
    `- Brief issue: ${pr.briefIssue === undefined ? 'none' : `#${pr.briefIssue}`}`,
    `- Expert: ${o.expert.name}`,
    `- Scope: ${scope}`,
    ...(filtered === undefined ? [] : [`- Filtered out by expert globs: ${filtered.excluded} of ${filtered.total} PR files`]),
    ...(hiddenBinaries === 0 ? [] : [`- Binary changes the expert cannot see: ${hiddenBinaries}`]),
  ].join('\n')
}

function pickThreads(o: ContextOptions): ContextThread[] {
  const own = (o.priorThreads ?? []).filter((t) => t.thread.expert === o.expert.name).sort((a, b) => byCodeUnit(a.thread.id, b.thread.id))
  own.forEach((t) => assertSafePath(t.thread.path))
  if (o.threads === undefined) return own
  const ids = [...new Set(o.threads)].sort(byCodeUnit)
  const missing = ids.filter((id) => !own.some((t) => t.thread.id === id))
  if (missing.length > 0) throw new Error(`no such thread for expert ${o.expert.name}: ${missing.join(', ')}`)
  return own.filter((t) => ids.includes(t.thread.id))
}

async function threadsBundle(o: ContextOptions): Promise<{ text: string; files: number }> {
  const picked = pickThreads(o)
  const files = new Map<string, HeadFile>()
  for (const p of [...new Set(picked.map((t) => t.thread.path))].sort(byCodeUnit)) files.set(p, await fileAtHead(o.worktree, o.pr.head, p))
  const body = picked.map((t) => renderThread(t, anchorExcerpt(t.thread.path, t.line, files.get(t.thread.path) as HeadFile)))
  const text = [renderHeader(o, `threads ${picked.map((t) => t.thread.id).join(', ')} only`), '## Prior threads', ...body, ...prBlocksSection(o)].join('\n\n') + '\n'
  return { text, files: files.size }
}

/** The pseudo-thread id a follow-up names to clear a PR-level block. */
export const PR_BLOCK_THREAD_PREFIX = 'prblock-'
export const prBlockThread = (finding: string): string => `${PR_BLOCK_THREAD_PREFIX}${finding}`
/** The pseudo-thread id a follow-up uses to report a new PR-level blocking finding. */
export const NEW_PR_BLOCK_THREAD = `${PR_BLOCK_THREAD_PREFIX}new`

/** The expert's own PR-level blocks, sorted, or nothing when it has none. */
function prBlocksSection(o: ContextOptions): string[] {
  const own = (o.prBlocks ?? []).filter((b) => b.expert === o.expert.name).sort((a, b) => byCodeUnit(a.finding, b.finding))
  if (own.length === 0) return []
  own.forEach((b) => { if (b.path !== undefined) assertSafePath(b.path) })
  return [
    '## PR-level blocks',
    'Your blocking findings with no diff line, still open. Each blocks the PR until you clear it: in a follow-up, name its id as the thread of a `resolve` or `downgrade` item; in a review whose header lists `Re-judge PR-level blocks`, list the id of each listed block that is gone in the result\'s `cleared`.',
    ...own.map((b) => [`### ${code(prBlockThread(b.finding))}${b.path === undefined ? '' : ` on ${code(b.path)}`}`, quote(b.subject)].join('\n\n')),
  ]
}

/** A file listed under "Changed files" instead of shown in full. */
interface Note { path: string; text: string }

async function fullBundle(o: ContextOptions): Promise<{ text: string; files: number }> {
  const { pr, expert, worktree } = o
  const own = await changedPaths(worktree, `${pr.base}...${pr.head}`)
  const pathScoped = o.selectedBy === 'globs' || o.selectedBy === 'always'
  const inScope = (p: string): boolean => !pathScoped || concernsExpert(p, expert)
  const ownInScope = own.filter(inScope)
  let shown = ownInScope
  let range = `${pr.base}...${pr.head}`
  const notes: Note[] = []
  let since = o.since
  let fallbackFrom: string | undefined
  if (since !== undefined) {
    const ownSet = new Set(own)
    const sinceRange = `${since}..${pr.head}`
    const changed = o.changedSince ?? []
    const incremental = [...new Set([...(await changedPaths(worktree, sinceRange)).filter((p) => ownSet.has(p)), ...changed])]
      .filter(inScope).sort(byCodeUnit)
    if (incremental.length === 0 && (o.changedSince === undefined || changed.length > 0)) {
      // The PR's own diff changed (or may have) yet nothing in scope shows: judge it whole.
      fallbackFrom = since
      since = undefined
    } else {
      changed.forEach(assertSafePath)
      range = sinceRange
      shown = incremental
      const shownSet = new Set(shown)
      // The PR's own change to these was undone since the last review.
      for (const p of await changedPaths(worktree, `${pr.base}...${since}`)) {
        if (!ownSet.has(p) && !shownSet.has(p) && inScope(p)) notes.push({ path: p, text: `${code(p)} (reverted since last review)` })
      }
    }
  }
  const groups = groupFiles(shown)

  const allFiles = groups.flatMap((g) => g.files)
  const maxBinary = o.maxBinaryDiffBytes ?? DEFAULT_MAX_BINARY_DIFF_BYTES
  const diffs = new Map(await inPool(allFiles, async (p) => [p, await pathDiff(worktree, range, p, maxBinary)] as const))
  const heads = new Map(await inPool(allFiles, async (p) => [p, await fileAtHead(worktree, pr.head, p)] as const))

  const diffSections: string[] = []
  const hiddenBinaries = new Set<string>()
  for (const g of groups) {
    const title = g.kind === 'locales'
      ? `Locale family ${code(dirOf(g.files[0] as string))} (${g.files.length + g.others.length} files)`
      : g.files.map(code).join(' + ')
    const section = [`### ${title}`]
    if (g.kind === 'locales') {
      section.push(`Representative: ${code(g.files[0] as string)}`, `Also changed, diff not shown:\n${g.others.map((p) => `- ${code(p)}`).join('\n')}`)
    }
    for (const path of g.files) {
      const diff = diffs.get(path) as PathDiff
      if (diff.kind === 'hidden') {
        hiddenBinaries.add(path)
        notes.push({ path, text: `${code(path)} (binary — listed, not shown, ${diff.bytes} diff bytes)` })
        section.push(`(diff of ${code(path)} is a binary of ${diff.bytes} bytes: listed, not shown)`)
        continue
      }
      const parts = diffParts(diff.text)
      if (parts.length === 0) section.push(`(no textual change in ${code(path)})`)
      if (diff.escaped > 0) section.push(`${code(path)}: (contains ${diff.escaped} non-text bytes, shown escaped)`)
      parts.forEach((part, i) => section.push(parts.length > 1 ? `Part ${i + 1} of ${parts.length}: ${code(path)}` : '', fenced('diff', part)))
    }
    diffSections.push(section.filter((x) => x !== '').join('\n\n'))
  }

  // Every shown file is either inlined in full or has a note saying why not.
  const familyReps = new Set(groups.filter((g) => g.kind === 'locales').flatMap((g) => g.files))
  const candidates: { path: string; block: string; lines: number }[] = []
  for (const path of [...allFiles].sort(byCodeUnit)) {
    const file = heads.get(path) as HeadFile
    if (file.kind === 'deleted') notes.push({ path, text: `${code(path)} (deleted)` })
    else if (hiddenBinaries.has(path)) continue
    else if (file.kind === 'nontext') notes.push({ path, text: `${code(path)} (non-text at head, ${file.bytes} bytes, see the escaped diff)` })
    else if (familyReps.has(path)) continue
    else {
      const lines = file.text.split('\n')
      if (lines[lines.length - 1] === '') lines.pop()
      if (lines.length >= FULL_TEXT_MAX_LINES || lines.some((l) => l.length > DIFF_LINE_MAX_CHARS)) {
        notes.push({ path, text: `${code(path)} (${lines.length} lines, read it by path)` })
      } else {
        candidates.push({ path, block: `#### ${code(path)}\n\n${fenced('', file.text)}`, lines: lines.length })
      }
    }
  }

  const priors = pickThreads(o)
  const diffHeading = since === undefined ? '## Diff' : `## Diff (incremental, since ${since})`
  const scope = pathScoped ? `files concerning ${expert.name}` : `the whole diff (${expert.name} was summoned by ${o.selectedBy})`
  const omittedNote = (c: { path: string; lines: number }): Note =>
    ({ path: c.path, text: `${code(c.path)} (${c.lines} lines, omitted to keep the bundle under its size cap, read it by path)` })
  const assemble = (inline: ReadonlySet<string>): string => {
    const omitted = candidates.filter((c) => !inline.has(c.path)).map(omittedNote)
    const listed = [...notes, ...omitted].sort((a, b) => byCodeUnit(a.path, b.path)).map((n) => `- ${n.text}`)
    const blocks = candidates.filter((c) => inline.has(c.path)).map((c) => c.block)
    return [
      renderHeader(o, scope, { excluded: own.length - ownInScope.length, total: own.length }, hiddenBinaries.size,
        since !== undefined ? { since } : fallbackFrom !== undefined ? { fallbackFrom } : {}),
      '## Brief',
      quote(pr.briefBody),
      '## PR description',
      quote(pr.body),
      '## Prior threads',
      ...(priors.length === 0 ? ['(none)'] : priors.map((t) => renderThread(t, undefined))),
      ...prBlocksSection(o),
      diffHeading,
      ...(diffSections.length === 0 ? ['(no changes in scope)'] : diffSections),
      '## Changed files',
      ...(listed.length === 0 ? [] : [`Not shown in full:\n${listed.join('\n')}`]),
      ...(blocks.length === 0 && listed.length === 0 ? ['(none)'] : blocks),
    ].join('\n\n') + '\n'
  }

  // Greedy in path order: a file is inlined while the bundle stays under the
  // cap, every other candidate staying a reference. The bundle with all of
  // them as references is measured once; inlining one changes its size by the
  // block (plus its separator) minus the reference line it replaces, so the
  // pass is linear. It never cuts the diff. The estimate can only overshoot
  // the real size (it keeps the "Not shown" heading), so the cap holds.
  const cap = o.maxBytes ?? DEFAULT_MAX_BUNDLE_BYTES
  const inline = new Set<string>()
  let size = Buffer.byteLength(assemble(inline))
  if (size <= cap) {
    for (const c of candidates) {
      const delta = Buffer.byteLength(c.block) + 2 - (Buffer.byteLength(`- ${omittedNote(c).text}`) + 1)
      if (size + delta > cap) continue
      inline.add(c.path)
      size += delta
    }
  }
  return { text: assemble(inline), files: shown.length }
}

/** Writes the bundle to `opts.out` (parent directories created) and reports it. */
export async function writeContext(opts: ContextOptions): Promise<ContextResult> {
  const { text, files } = opts.threads === undefined ? await fullBundle(opts) : await threadsBundle(opts)
  await mkdir(dirname(opts.out), { recursive: true })
  await writeFile(opts.out, text)
  return { path: opts.out, bytes: Buffer.byteLength(text), files }
}
