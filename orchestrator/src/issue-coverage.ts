import { extractPaths, onTree, type TreeIndex } from './route.js'

/**
 * Does a PR that says `Closes #N` actually cover what issue #N asks for? (#3219)
 *
 * The dispatch contract requires `Closes #N`, because issues used to stay open
 * after their fix shipped. The same line made a PARTIAL close the default
 * outcome: a PR doing one platform's share of a cross-platform issue carried
 * `Closes #N`, merged, and closed the issue with the rest never done (#3174
 * closed #3168 with Android and desktop untouched).
 *
 * The resolution this module implements is a REFUSAL, not a rewrite: a PR
 * claiming `Closes #N` while the issue's target surface spans deliverable
 * trees the PR does not touch fails `fleet/verify`, and the way through is one
 * of exactly two honest things —
 *
 *   1. widen the PR so it covers the trees (the default under the full-stack
 *      model, #2979), or
 *   2. say `Part of #N` and declare the remainder: a line
 *      `Remainder: <what is left> #M` naming a DIFFERENT, open issue that
 *      carries it.
 *
 * Refuse rather than "silently downgrade to Part of" because a downgrade
 * would let a worker's shortfall merge unannounced; a refusal makes the
 * worker choose, in the PR, in words a reviewer reads.
 *
 * ## What counts as a claim
 *
 * A claim is what GitHub will act on, not every token that looks like one. A
 * `Closes #N` inside a fenced or indented code block is documentation: GitHub
 * does not close on it, so neither does this check (`codeBlockLines`). The
 * same token in an inline code span or in quotation marks DOES close the issue
 * on GitHub, so it stays a claim, and the refusal explains how to quote it
 * safely. `Part of #N` closes nothing, so it is read only where the dispatch
 * contract puts it: at the start of a line.
 *
 * ## Why trees, and why this cannot demand a file be touched
 *
 * Issues cite paths as CONTEXT at least as often as targets ("found at
 * `apps/worker/routes/hubs.ts:217`", "mirror the pattern in
 * `src/client/lib/platform.ts`", "do not touch `packages/crypto/src/sframe.rs`").
 * A per-file "every citation must be touched" rule would refuse legitimate
 * closes and be cleared by a gratuitous edit. So:
 *
 * - The unit is a PLATFORM TREE (`platformTreeOf`), the deliverable boundary,
 *   never a file. Naming five files in one tree is one tree.
 * - It needs two or more required trees to say anything at all. One tree is
 *   one deliverable however many files are cited.
 * - Citations that are plainly not targets are discounted (`targetCitations`):
 *   anything under a must-not / context heading or a line's own must-not /
 *   context label (`**Must not:** …`, `Out of scope: …`, a bold lead-in such
 *   as `**One file is off-limits to this lane.**`), every path in a clause a
 *   must-not governs ("do not touch A, B or C", "A and B must not change",
 *   "leave A alone"), and a path a reference cue introduces ("found at",
 *   "mirror the pattern in", "e.g."). A path counts if ANY citation of it is
 *   in target position. A must-not path counted as a target is the failure
 *   this guards hardest against: it turns "do not touch the iOS tree" into
 *   "this PR must touch the iOS tree".
 * - The discount is deliberately lenient. Prose parsing is fragile, so a miss
 *   lands on the side of letting the PR through, never on refusing a
 *   legitimate close. Tree granularity is the primary signal; the prose
 *   discount only removes false positives from it.
 *
 * Honest limit: this is a gate on the DECLARATION, not proof of coverage. A PR
 * can still clear it by touching one file in each required tree. That is the
 * price of not parsing intent from prose; the reviewer lanes, who are shown
 * this verdict, are the check on whether the touch is real.
 */

/** The deliverable boundaries. A tree is a thing one platform lane ships. */
export const PLATFORM_TREES = ['android', 'ios', 'desktop', 'worker', 'packages'] as const
export type PlatformTree = (typeof PLATFORM_TREES)[number]

/** The tree a path belongs to, or `undefined` for paths that are not a
 *  platform deliverable (docs, orchestrator, CI, tests at the root, …). */
export function platformTreeOf(path: string): PlatformTree | undefined {
  const p = path.replace(/^\.?\//, '')
  if (p === 'apps/android' || p.startsWith('apps/android/')) return 'android'
  if (p === 'apps/ios' || p.startsWith('apps/ios/')) return 'ios'
  if (p === 'apps/desktop' || p.startsWith('apps/desktop/') || p === 'src/client' || p.startsWith('src/client/')) return 'desktop'
  if (p === 'apps/worker' || p.startsWith('apps/worker/')) return 'worker'
  if (p === 'packages' || p.startsWith('packages/')) return 'packages'
  return undefined
}

// ---------------------------------------------------------------------------
// What the PR body claims
// ---------------------------------------------------------------------------

export interface IssueClaims {
  /** Issues the body closes (`Closes|Fixes|Resolves #N`). */
  closes: number[]
  /** Issues the body says it is only part of, each with the remainder issues
   *  declared on a `Remainder:` line. */
  partOf: { issue: number; remainder: number[] }[]
}

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi
// A CLAIM, not a mention: `Part of #N` opens its line (after list/quote/bold
// markers), the way the dispatch contract tells a worker to write it. Mid-sentence
// ("the stage 2 PR (#3247, part of #2961)") describes some OTHER PR's relation to
// an issue and says nothing about what THIS PR finishes. Unanchored, it made #3289
// — `Closes #3269`, one `.gitleaks.toml` edit — refuse for declaring no remainder
// of #2961, which it never claimed to be part of (#3295). Refusing to read a
// mention as a claim cannot let a partial close through: `Part of` closes nothing
// on GitHub, so a PR whose claim is missed simply claims nothing.
const PART_OF = /^[\s>*_-]*part\s+of\s+#(\d+)\b/gim
const REMAINDER_LINE = /^[\s>*_-]*(?:remainder|remaining|what\s+remains)\b[^\n]*$/gim

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/
/** CommonMark line endings: CRLF, a lone CR, or LF. */
const LINE_END = /\r\n|\r|\n/

/**
 * How an HTML block that opens on this line ends (CommonMark 4.6), or
 * undefined when the line opens none. Types 1–5 end on a marker; 6 and 7 end
 * at a blank line. Inside one, GitHub treats the text as HTML, not markdown, so
 * a fence there is not a fence. Any `<` that looks like a tag is taken as an
 * opener, which can only mean more lines are read.
 */
function htmlBlockEnd(line: string): RegExp | 'blank' | undefined {
  const m = /^ {0,3}<(.*)$/.exec(line)
  if (m === null) return undefined
  const rest = m[1]
  if (/^(?:script|pre|style|textarea)(?:[\s>]|$)/i.test(rest)) return /<\/(?:script|pre|style|textarea)>/i
  if (rest.startsWith('!--')) return /-->/
  if (rest.startsWith('?')) return /\?>/
  if (rest.startsWith('![CDATA[')) return /\]\]>/
  if (/^![A-Za-z]/.test(rest)) return />/
  if (/^\/?[A-Za-z]/.test(rest)) return 'blank'
  return undefined
}

/** Leading indentation in columns, a tab advancing to the next multiple of 4. */
function indentOf(line: string): number {
  let col = 0
  for (const ch of line) {
    if (ch === ' ') col += 1
    else if (ch === '\t') col += 4 - (col % 4)
    else break
  }
  return col
}

/**
 * The 0-based indices of the lines of a markdown body that sit inside a fenced
 * or an indented code block, following CommonMark (#3297).
 *
 * The claim scan skips these lines because GitHub does: it reads no closing
 * keyword inside a code block. Measured, not assumed. #3297's first body
 * carried a fenced copy of a refusal naming `Closes` of another PR's issue, and
 * its `closingIssuesReferences` listed only its own bottom-line issue. The
 * deployed gate, reading the fence, refused #3297 for #3289's claims.
 *
 * An inline code span is NOT a code block, and GitHub DOES close on a keyword
 * inside one: #3220's body used a backticked `Closes` of #3168 purely as an
 * illustration. #3168 is in #3220's `closingIssuesReferences`, and it closed
 * three seconds after #3220 merged (the token never stood outside backticks in
 * any revision of that body). Text in quotation marks is plain text to GitHub
 * too. So neither is discounted here. Each is a real close, and counting it is
 * how the gate catches an accidental one. `quotedCloseOnly` lets the refusal
 * say so instead.
 *
 * This fails closed. Where this scanner and GitHub might disagree, the line is
 * read as prose, so a disagreement can only produce a refusal and never let a
 * close through. A fence opens CommonMark-style: up to 3 spaces of indent, then
 * 3+ backticks or tildes. It closes on a run of the same character at least as
 * long. It is discounted only once it closes (an unclosed fence is read) and
 * only outside a list (a fence inside a list item is tracked so it still pairs
 * correctly, but its contents are read). An indented line (4+ columns) is code
 * only after a blank line, and only outside a list: inside a list the same
 * indentation is a continuation paragraph, and so is a lazy line after one.
 * Blank means spaces and tabs only, and a lone CR ends a line as CRLF and LF
 * do. Fences inside a blockquote are not recognised, so their contents are
 * read.
 *
 * HTML blocks (`<details>`, `<!-- … -->`) are the one place where guessing
 * wrong in EITHER direction could hide a claim. Inside a real HTML block a
 * fence is raw text, and if the scanner misses the block it discounts that
 * text. If the scanner wrongly sees a block, it skips a real opening fence,
 * pairs the closing run with a later one, and discounts the prose between them.
 * So the body is scanned twice, once taking every tag-like line as an HTML
 * block and once taking none as one, and a line is discounted only if BOTH
 * scans call it code. Whichever reading GitHub uses, a discounted line is code
 * under it.
 */
export function codeBlockLines(body: string): Set<number> {
  const lines = body.split(LINE_END)
  const asHtml = scanCodeLines(lines, true)
  return new Set([...scanCodeLines(lines, false)].filter((i) => asHtml.has(i)))
}

/** One reading of the body: `readHtml` decides whether tag-like lines open
 *  HTML blocks. See `codeBlockLines` for why both readings are taken. */
function scanCodeLines(lines: readonly string[], readHtml: boolean): Set<number> {
  const code = new Set<number>()
  // `counted` is false for a fence opened inside a list: it is still tracked,
  // so its closing run is not mistaken for an opener that would swallow the
  // prose after it, but its contents are read.
  let fence: { char: string; len: number; counted: boolean; lines: number[] } | undefined
  let inList = false
  let html: RegExp | 'blank' | undefined
  let prevBlank = true
  let prevCode = false
  lines.forEach((line, i) => {
    if (html !== undefined) {
      // Inside an HTML block nothing is code: no fence opens, no indent counts.
      if (html === 'blank' ? /^[ \t]*$/.test(line) : html.test(line)) html = undefined
      prevBlank = /^[ \t]*$/.test(line)
      prevCode = false
      return
    }
    if (fence !== undefined) {
      fence.lines.push(i)
      const close = new RegExp(String.raw`^ {0,3}${fence.char === '`' ? '`' : '~'}{${fence.len},}[ \t]*$`)
      if (close.test(line)) {
        // Only an explicitly closed fence is discounted: GitHub renders an
        // unclosed one as code to the end, but a mismatch with its parser
        // here must fall on the side of reading the claim.
        if (fence.counted) for (const n of fence.lines) code.add(n)
        fence = undefined
      }
      prevBlank = false
      prevCode = false
      return
    }
    // Blank means spaces and tabs only, as in CommonMark; `trim()` would also
    // call a line of U+00A0 or U+3000 blank and open an indented block GitHub
    // never sees.
    const blank = /^[ \t]*$/.test(line)
    if (!blank) {
      if (LIST_ITEM.test(line)) inList = true
      // A column-0 block after a blank line ends the list; a lazy line
      // straight after list content does not.
      else if (prevBlank && indentOf(line) === 0) inList = false
    }
    const htmlEnd = readHtml ? htmlBlockEnd(line) : undefined
    if (htmlEnd !== undefined) {
      // A marker-ended block may close on its own opening line.
      html = htmlEnd !== 'blank' && htmlEnd.test(line.slice(line.indexOf('<') + 1)) ? undefined : htmlEnd
      prevBlank = false
      prevCode = false
      return
    }
    const open = FENCE_OPEN.exec(line)
    // A backtick fence's info string may not contain a backtick (CommonMark 4.5).
    if (open !== null && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0], len: open[1].length, counted: !inList, lines: [i] }
      prevBlank = false
      prevCode = false
      return
    }
    if (!blank && indentOf(line) >= 4 && (prevBlank || prevCode) && !inList) {
      code.add(i)
      prevBlank = false
      prevCode = true
      return
    }
    // A blank line inside an indented block keeps it open for the next line.
    prevCode = blank && prevCode
    prevBlank = blank
  })
  return code
}

/** The body with every code-block line blanked: the text a claim is read from. */
function claimText(prBody: string): string {
  const code = codeBlockLines(prBody)
  return prBody.split(LINE_END).map((line, i) => (code.has(i) ? '' : line)).join('\n')
}

/**
 * True when every `Closes #n` token outside code blocks sits inside an inline
 * code span or opens a quotation, which is how an author writes an example.
 * GitHub still closes the issue for such a token (see `codeBlockLines`), so it
 * stays a claim. The refusal names it so the author can move the example into
 * a fenced block or replace the number with a placeholder.
 */
export function quotedCloseOnly(prBody: string, n: number): boolean {
  const text = claimText(prBody)
  const hits = [...text.matchAll(CLOSING)].filter((m) => Number(m[1]) === n)
  return hits.length > 0 && hits.every((m) => {
    const lineStart = text.lastIndexOf('\n', m.index) + 1
    const before = text.slice(lineStart, m.index)
    const inSpan = ((before.match(/`/g) ?? []).length % 2) === 1
    return inSpan || /["“'‘]$/.test(before)
  })
}

export function claimsOf(prBody: string): IssueClaims {
  const text = claimText(prBody)
  const closes = [...new Set([...text.matchAll(CLOSING)].map((m) => Number(m[1])))]
  const partOfIssues = [...new Set([...text.matchAll(PART_OF)].map((m) => Number(m[1])))]
    // `Closes #N` wins over a stray `Part of #N` for the same issue: it is the
    // stronger claim and is the one that must be checked.
    .filter((n) => !closes.includes(n))
  const remainderRefs = [...text.matchAll(REMAINDER_LINE)]
    .flatMap((m) => [...m[0].matchAll(/#(\d+)\b/g)].map((r) => Number(r[1])))
  return {
    closes,
    partOf: partOfIssues.map((issue) => ({ issue, remainder: [...new Set(remainderRefs.filter((r) => r !== issue))] })),
  }
}

// ---------------------------------------------------------------------------
// What the issue asks for
// ---------------------------------------------------------------------------

/** A heading (or an inline label / bold lead-in) whose scope lists things
 *  that are NOT targets. */
const NON_TARGET_HEADING =
  /\b(must\s+not|do\s+not|don['’]?t|never|out\s+of\s+scope|not\s+in\s+scope|off[-\s]limits|not\s+a\s+target|non-?goals?|context|background|prior\s+art|references?|related|ruled\s+out|leave\s+alone)\b/i

/** A verb that edits a file, as a stem: `touch`, `changes`, `modified`, … */
const EDIT_VERB = String.raw`(?:touch|edit|chang|modif|rewrit|writ|alter|regress)\w*`

/** A negation in front of an edit verb: `do not`, `don’t`, `must not`,
 *  `never`, `cannot`, `without`, `instead of`. */
const NEGATED_EDIT = String.raw`(?:(?:(?:do|does|must|should|may|can|need)\s+not|(?:don|doesn|mustn|shouldn|can)['’]?t|never|cannot)\s+(?:be\s+)?${EDIT_VERB}|(?:without|instead\s+of)\s+${EDIT_VERB})`

/** A must-not BEFORE a citation, anywhere earlier in the same clause. It
 *  scopes every citation after it up to the end of the clause — `do not touch
 *  A, B or the runner in C` discounts all three, not just A. */
const MUST_NOT_BEFORE = new RegExp(
  String.raw`(?:${NEGATED_EDIT}|off[-\s]limits|out\s+of\s+scope|not\s+in\s+scope)`,
  'i',
)

/** A reference cue immediately BEFORE a citation ("found at", "mirror the
 *  pattern in", "e.g."). Unlike a must-not it reaches only the citation it
 *  introduces (and a bare list chained to it), so `mirror the pattern in A
 *  when fixing B` still counts B. Narrow on purpose: every cue added here is a
 *  way for a real target to be discounted. */
const REFERENCE_BEFORE = new RegExp(
  String.raw`(?:found\s+(?:at|in)|mirror(?:s|ed|ing)?|pattern\s+in|for\s+(?:context|reference)|as\s+context|reference\s+implementation|e_g_|for\s+example` +
  // "The only consumers outside the fixtures directory are A, B and C" DESCRIBES
  // who reads a file; it is not an instruction to change them (#3295: that
  // sentence in #3269 made a gitleaks allowlist "span" the worker tree). Needs
  // "outside/other than/besides/of … are/is" so "update the consumers: A" and
  // "the consumers to change are A" stay targets.
  String.raw`|\bconsumers?\s+(?:outside|other\s+than|besides|of)\b[^\u0000]{0,80}?\b(?:are|is)\b)`,
  'i',
)

/** What may stand between two citations for the second to share the first's
 *  standing: list punctuation and conjunctions only (`A, B and C`). */
const LIST_JOIN = /^(?:[\s,\x60'"*_()/]|\b(?:and|or|nor)\b)*$/i

/** Wording AFTER a citation that does the same — `A and B must not change`,
 *  `A is off-limits`, `A (context only)`. It applies to a citation only when
 *  nothing but further citations and list connectors stand between the two,
 *  so `fix A so that B must not change` still counts A. */
const CUE_AFTER = new RegExp(
  String.raw`^(?:[\s,\x60'"*_()\u0000:—–-]|\b(?:and|or|nor|both|either|neither)\b)*` +
  String.raw`(?:(?:is|are)\s+)?(?:(?:must|should|may|can|need)\s+not|(?:mustn|shouldn|can)['’]?t|cannot)\s+(?:be\s+)?${EDIT_VERB}` +
  String.raw`|^(?:[\s,\x60'"*_()\u0000:—–-]|\b(?:and|or|nor|both|either|neither)\b)*` +
  String.raw`(?:(?:is|are)\s+(?:not\s+to\s+be\s+\w+|context\b|unrelated\b)|(?:(?:is|are)\s+)?(?:off[-\s]limits|out\s+of\s+scope|not\s+in\s+scope|untouched\b|read[-\s]only\b)|(?:stays?|remains?)\s+(?:untouched|unchanged|as[-\s]is|alone)\b|(?:for\s+)?(?:context|reference)\s+only\b|(?:\(\s*)?for\s+(?:context|reference)\b)`,
  'i',
)

/** `leave A alone` / `leave A and B untouched` — the cue is split around the
 *  citations, so neither half alone discounts. */
const LEAVE_BEFORE = /\bleave\b/i
const LEAVE_AFTER = /\b(?:alone|untouched|unchanged|as[-\s]is)\b/i

/** Where a clause starts: a sentence end, a semicolon, or a contrast word.
 *  A cue never reaches across one — `do not touch A; fix B` and `do not touch
 *  A but fix B` both still count B. */
const CLAUSE_BREAK = /[.;!?](?=\s|$)|\b(?:but|however|whereas|although)\b/gi

/** A line that is a heading: a markdown heading, or a whole-line bold label,
 *  or a short line ending in a colon. */
function headingText(line: string): string | undefined {
  const md = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line)
  if (md !== null) return md[1]
  const bold = /^\s*\*\*([^*]+)\*\*:?\s*$/.exec(line)
  if (bold !== null) return bold[1]
  const colon = /^\s*([A-Za-z][^:]{0,60}):\s*$/.exec(line)
  if (colon !== null) return colon[1]
  return undefined
}

/** The label a line OPENS with, when the line carries its own content: an
 *  inline label (`Must not: touch A`, `**Context:** seen in A`, `- Out of
 *  scope: A`) or a bold lead-in sentence (`**One file is off-limits to this
 *  lane.** The runner A …`). Such a label scopes the whole line, the way a
 *  heading scopes its section. */
function leadLabel(line: string): string | undefined {
  const body = line.replace(/^\s*(?:>\s*)*(?:[-*+]\s+|\d+[.)]\s+)?/, '')
  const bold = /^\*\*([^*]{1,120})\*\*/.exec(body)
  if (bold !== null) return bold[1]
  const colon = /^([A-Za-z][^:`]{0,60}):\s+\S/.exec(body)
  if (colon !== null) return colon[1]
  return undefined
}

/** Every citation on a line with its position, in reading order. */
function citationsIn(line: string): { path: string; start: number; end: number }[] {
  const out: { path: string; start: number; end: number }[] = []
  for (const path of extractPaths(line)) {
    for (let i = line.indexOf(path); i !== -1; i = line.indexOf(path, i + path.length)) {
      out.push({ path, start: i, end: i + path.length })
    }
  }
  return out.sort((x, y) => x.start - y.start)
}

/**
 * The line with every citation blanked to `\u0000` (so a path's own dots are
 * never read as a sentence end) and `e.g.`/`i.e.` written dotless for the
 * same reason. Same length as the line, so citation offsets still index it.
 */
function maskLine(line: string, cites: readonly { start: number; end: number }[]): string {
  const masked = line.replace(/\b(?:e\.g|i\.e)\./gi, (m) => m.replace(/\./g, '_')).split('')
  for (const c of cites) for (let i = c.start; i < c.end; i += 1) masked[i] = '\u0000'
  return masked.join('')
}

/** The start of the clause that contains offset `at`. */
function clauseStart(masked: string, at: number): number {
  let start = 0
  for (const m of masked.slice(0, at).matchAll(CLAUSE_BREAK)) start = m.index + m[0].length
  return start
}

/** The end of the clause that starts at or after offset `from`. */
function clauseEnd(masked: string, from: number): number {
  const re = new RegExp(CLAUSE_BREAK.source, 'gi')
  re.lastIndex = from
  const m = re.exec(masked)
  return m === null ? masked.length : m.index
}

/** Which citations on a line are passing mentions (context or a must-not)
 *  rather than targets, each judged from its own clause. */
function passingFlags(masked: string, cites: readonly { start: number; end: number }[]): boolean[] {
  const flags: boolean[] = []
  cites.forEach((c, i) => {
    const prev = cites[i - 1]
    const clause = clauseStart(masked, c.start)
    const before = masked.slice(clause, c.start)
    const sincePrev = masked.slice(Math.max(clause, prev?.end ?? 0), c.start)
    const after = masked.slice(c.end, clauseEnd(masked, c.end))
    flags.push(
      MUST_NOT_BEFORE.test(before) ||
      REFERENCE_BEFORE.test(sincePrev) ||
      CUE_AFTER.test(after) ||
      (LEAVE_BEFORE.test(before) && LEAVE_AFTER.test(after)) ||
      (prev !== undefined && flags[i - 1] === true && LIST_JOIN.test(masked.slice(prev.end, c.start))),
    )
  })
  return flags
}

/**
 * The paths the issue cites as TARGETS (not context), resolved against the
 * tracked tree. A path is a target if at least one of its citations is in
 * target position: outside a non-target section (a heading's, or a line's own
 * inline label or bold lead-in), and not inside a clause that marks it as
 * passing — introduced by a cue ("found at", "mirror the pattern in", "do not
 * touch", "without changing") or followed by one ("must not change", "is
 * off-limits", "leave … alone"). A cue scopes its whole clause, so a list of
 * must-nots discounts every path in it; it never crosses a sentence end, a
 * semicolon or a contrast word, so a line that names the defect's file and
 * then, in its own clause, where it was found still counts the first.
 */
export function targetCitations(issueBody: string, tree: TreeIndex | undefined): string[] {
  const targets = new Set<string>()
  let nonTargetSection = false
  for (const line of issueBody.split('\n')) {
    const heading = headingText(line)
    if (heading !== undefined) {
      nonTargetSection = NON_TARGET_HEADING.test(heading)
      continue
    }
    if (nonTargetSection) continue
    const label = leadLabel(line)
    if (label !== undefined && NON_TARGET_HEADING.test(label)) continue
    const cites = citationsIn(line)
    const passing = passingFlags(maskLine(line, cites), cites)
    cites.forEach((c, i) => {
      if (passing[i]) return
      // A slashless citation is the root anchor (`/deny.toml`) and names a root FILE.
      if (tree === undefined || (c.path.includes('/') ? onTree(c.path, tree) : tree.files.has(c.path))) targets.add(c.path)
    })
  }
  return [...targets]
}

/** The platform trees the issue's target citations span. */
export function requiredTrees(issueBody: string, tree: TreeIndex | undefined): PlatformTree[] {
  const trees = new Set<PlatformTree>()
  for (const p of targetCitations(issueBody, tree)) {
    const t = platformTreeOf(p)
    if (t !== undefined) trees.add(t)
  }
  return PLATFORM_TREES.filter((t) => trees.has(t))
}

/** The platform trees a diff touches. */
export function touchedTrees(changedFiles: readonly string[]): PlatformTree[] {
  const trees = new Set<PlatformTree>()
  for (const f of changedFiles) {
    const t = platformTreeOf(f)
    if (t !== undefined) trees.add(t)
  }
  return PLATFORM_TREES.filter((t) => trees.has(t))
}

// ---------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------

/** What the gate can read about an issue. `undefined` is "could not read". */
export interface IssueFacts {
  body: string
  open: boolean
}

export interface CoverageInput {
  prBody: string
  changedFiles: readonly string[]
  tree: TreeIndex | undefined
  /** Facts for every issue number the check may need to look at. */
  issues: ReadonlyMap<number, IssueFacts | undefined>
}

export interface CoverageVerdict {
  ok: boolean
  /** Why it refused; empty when `ok`. */
  reasons: string[]
  /** One line per issue judged, for the gate trace — a defence must be visible. */
  notes: string[]
}

/** Every issue number whose facts `judgeCoverage` will want: the ones the body
 *  closes, plus the remainder issues it declares under `Part of`. */
export function issuesToRead(prBody: string): number[] {
  const { closes, partOf } = claimsOf(prBody)
  return [...new Set([...closes, ...partOf.flatMap((p) => p.remainder)])]
}

export function judgeCoverage(input: CoverageInput): CoverageVerdict {
  const { closes, partOf } = claimsOf(input.prBody)
  const touched = touchedTrees(input.changedFiles)
  const reasons: string[] = []
  const notes: string[] = []

  for (const n of closes) {
    const issue = input.issues.get(n)
    if (issue === undefined) {
      notes.push(`#${n}: issue could not be read — coverage not judged`)
      continue
    }
    const required = requiredTrees(issue.body, input.tree)
    const missing = required.filter((t) => !touched.includes(t))
    if (required.length < 2 || missing.length === 0) {
      notes.push(`#${n}: closes covers its target trees (${required.join(', ') || 'none'})`)
      continue
    }
    reasons.push(
      `this PR says "Closes #${n}" but the issue's target surface spans ${required.join(', ')} and the PR does not touch ` +
      `${missing.join(', ')} (it touches ${touched.join(', ') || 'no platform tree'}). Merging would close #${n} with that work ` +
      `undone. Either widen the PR to cover ${missing.join(', ')}, or replace "Closes #${n}" with "Part of #${n}" and add a ` +
      `line "Remainder: <what is left> #<M>" naming the open issue that carries it.` +
      (quotedCloseOnly(input.prBody, n)
        ? ` "Closes #${n}" appears here only inside inline code or quotation marks, and GitHub closes the issue for it all the ` +
          `same. If it is an example rather than this PR's claim, move it into a fenced code block (which GitHub and this check ` +
          `both ignore) or write the number as a placeholder such as "#N".`
        : ''),
    )
  }

  for (const { issue: n, remainder } of partOf) {
    const carriers = remainder.filter((m) => input.issues.get(m)?.open === true)
    if (carriers.length === 0) {
      reasons.push(
        remainder.length === 0
          ? `this PR says "Part of #${n}" but declares no remainder. Add a line "Remainder: <what is left> #<M>" naming the open issue ` +
            `that carries the rest, or take the rest and use "Closes #${n}".`
          : `this PR says "Part of #${n}" and names ${remainder.map((m) => `#${m}`).join(', ')} as the remainder, but ` +
            `${remainder.length === 1 ? 'that issue is' : 'none of those issues is'} an open issue the gate could read. A remainder that cannot ` +
            `be found is work nobody carries.`,
      )
      continue
    }
    notes.push(`#${n}: part-of, remainder carried by ${carriers.map((m) => `#${m}`).join(', ')}`)
  }

  return { ok: reasons.length === 0, reasons, notes }
}
