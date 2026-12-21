/**
 * Conventional Comments review format (#3861).
 *
 * The reviewer's verdict is no longer a line the model is asked to write
 * separately. The review IS a numbered list of Conventional Comments
 * findings — `F1 issue (blocking): …` — and the verdict derives mechanically
 * from the labels: any `(blocking)` finding means changes requested, none
 * means pass. This module owns the grammar (the contract text the reviewer
 * reads), the parser, the derivation, and the ONE GitHub review fleet-review.yml
 * posts (#3868): APPROVE, COMMENT or REQUEST_CHANGES.
 *
 * The derivation is appended to the reviewer's text as the internal
 * `VERDICT:` line the rest of the pipeline already reads (`parseVerdict`,
 * `verdictSummary`, chunk composition, salvage). That line is DERIVED here
 * from the labels — never asked of the model — so the model writes findings
 * only, and every downstream consumer keeps one verdict grammar.
 */

import { reviewIdPrefix } from './review-profiles.js'

/** The heading the reviewer's findings section must carry. */
export const FINDINGS_HEADING = '## Findings'

/** What the reviewer is told to write. Replaces the old "end with exactly
 *  one VERDICT line" contract: the verdict is parsed from the labels below,
 *  never requested separately. */
export const FINDINGS_CONTRACT = `End your response with a section headed exactly:

  ${FINDINGS_HEADING}

Under it, list EVERY finding as a numbered Conventional Comments block, in this exact shape:

  F1 issue (blocking): <one-line subject>
  - path: <repo-relative path>:<line>
  - problem: <what is wrong, citing the code you actually read>
  - fix: <the expected fix, concrete enough to act on>

Rules:
- Number findings F1, F2, F3, … in the order you present them. Every finding has all four lines.
- The label is one of: issue, todo, suggestion, nitpick, question, thought, note, praise.
- The decoration list always contains exactly one of \`blocking\` or \`non-blocking\`, and may add
  domain tags (e.g. \`(blocking, security)\`, \`(non-blocking, test)\`).
- \`issue\` and \`todo\` are normally \`(blocking)\`; \`suggestion\` and \`nitpick\` are \`(non-blocking)\`.
  A blocking finding is a defect this diff introduced that must be fixed before merge.
- Only \`(blocking)\` findings gate the pull request. The review is derived from these labels:
  any blocking finding requests changes; otherwise a \`question\` you need answered before you can
  sign off makes it a comment; otherwise it approves. Do NOT write a separate verdict line — the
  labels decide.
- A finding you cannot anchor to a changed line still names its best \`path:line\` and says in the
  problem where it belongs; the gate keeps it in the review body.
- If you found nothing, write exactly one line under the heading:

  None.

- Write nothing else in the section: no summary, no prose between findings. A code block belongs
  inside a finding's problem or fix, and must be closed. A section that cannot be read with
  certainty posts no review at all.
- Write exactly one findings section, last. Above it, never begin a line with a finding number
  (F1, F2, …) and write no other findings heading: a finding outside the section posts no review
  at all. To quote such a line, put it in a closed code block.
- Nothing follows the findings section. Out-of-scope findings (defects this diff did not introduce)
  go in their own section ABOVE the findings section, as before — they are never blocking.`

interface ReviewFinding {
  /** The finding's number in its reviewer's list (F1 → 1). */
  n: number
  label: string
  decorations: string[]
  blocking: boolean
  subject: string
  /** The `- path:` value exactly as written, parseable or not. */
  where: string
  /** Repo-relative path, when the finding named a parseable `path:line`. */
  path?: string
  line?: number
  problem: string
  fix: string
}

/** A findings-section heading at any level/case, with an optional colon —
 *  tolerant where the contract is exact, so a near-miss spelling still has
 *  its findings read rather than silently swallowed. */
const FINDINGS_HEADING_RE = /^\s{0,3}#{1,6}\s+findings\s*:?\s*$/i

/** `F<n> <label> (<decorations>): <subject>` — the Conventional Comments
 *  line, numbered. Case-sensitive on the F prefix: it is an ID, not prose. */
const FINDING_LINE_RE = /^F(\d+)\s+([a-z]+)\s*\(([^)]*)\):\s*(\S.*)$/

/** Anything that LOOKS like a numbered finding, however it is decorated: a
 *  bullet or list number, bold text, a heading, a missing colon. A line that
 *  matches this but not `FINDING_LINE_RE` is a finding the parser would
 *  otherwise lose. */
const FINDING_LIKE_RE = /^(?:[\W_]|\d+[.)])*F\d+(?:[\W_]+(?:issue|todo|suggestion|nitpick|question|thought|note|praise)\b|(?![a-z0-9]).*\bblocking\b)/i

/** A `- path: …` / `- problem: …` / `- fix: …` detail line (dash optional,
 *  bold markdown tolerated). */
const DETAIL_LINE_RE = /^\s*(?:[-*+]\s*)?(?:\*\*)?(path|problem|fix)(?:\*\*)?:\s*(.*)$/i

const HEADING_RE = /^\s{0,3}(#{1,6})\s+\S/
const RULE_RE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/
const NONE_RE = /^none\.?$/i

/** The derived verdict line `normalizeFindingsVerdict` appends AFTER the
 *  section. It ends the section, so normalized text parses exactly as the
 *  reviewer's own did (#3868 F2). */
const VERDICT_LINE_RE = /^VERDICT:/

const PATH_LINE_RE = /^(.+):(\d+)$/

/** Which lines belong to a fenced code block (its two fence lines included),
 *  and the closing fence still owed when the text ends inside one. A fence is
 *  read at any indentation, because findings nest them under their details. */
function scanFences(lines: readonly string[]): { fenced: boolean[]; unclosed: string | undefined } {
  let open: string | undefined
  const fenced = lines.map((line) => {
    if (open !== undefined) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1]
      if (close !== undefined && close[0] === open[0] && close.length >= open.length) open = undefined
      return true
    }
    // A backtick fence's info string cannot itself hold a backtick.
    open = /^\s*(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line)?.slice(1).find((m) => m !== undefined)
    return open !== undefined
  })
  return { fenced, unclosed: open }
}

const linesOf = (text: string): string[] => text.split(/\r?\n/)

/** What the text says about its findings. `unreadable` is not `absent`: a
 *  section that is there but cannot be read with certainty may hold a blocking
 *  finding, so no verdict may be formed over it (#3896). */
type FindingsReading =
  | { kind: 'absent' }
  | { kind: 'unreadable'; why: string }
  | { kind: 'read'; findings: ReviewFinding[]; start: number; end: number }

/**
 * Read the LAST findings section of `text`. The last one is authoritative
 * because the reviewer's own answer comes after everything it read, so a
 * findings section printed by diff content mid-transcript can never outrank
 * the one the reviewer wrote last.
 *
 * Last does not mean only: a diff can also talk the reviewer into CLOSING with
 * an empty section. So outside code blocks a numbered finding above the
 * section makes the reading `unreadable`, and an earlier findings section that
 * says anything but `None.` does too, unless the last one blocks anyway.
 *
 * The section runs to the next heading of its own level or higher, or to the
 * `VERDICT:` line. Sub-headings and rules inside it are layout, and a fenced
 * code block is part of the detail it follows: neither ends the section.
 *
 * Nothing is ever skipped (#3896). Every line is either understood or makes
 * the reading `unreadable`, because a line passed over is a finding that may
 * have been lost, and a lost blocking finding posts as an approval. Zero
 * findings come only from a section whose whole content is `None.`.
 */
function readFindings(text: string): FindingsReading {
  const unreadable = (why: string): FindingsReading => ({ kind: 'unreadable', why })
  const lines = linesOf(text)
  const { fenced, unclosed } = scanFences(lines)

  let start = -1
  let level = 0
  let inSection = false
  let lastFencedHeading = -1
  /** Where each unfenced findings section above the last one starts and ends. */
  const earlier: { start: number; end: number }[] = []
  lines.forEach((line, i) => {
    const heading = HEADING_RE.exec(line)?.[1]
    if (heading === undefined) return
    const isFindings = FINDINGS_HEADING_RE.test(line)
    if (fenced[i] === true) {
      if (isFindings) lastFencedHeading = i
      return
    }
    // A deeper heading inside the section is one of its sub-headings, even
    // when it is itself called "Findings".
    if (inSection && heading.length > level) return
    if (inSection) earlier.push({ start, end: i })
    inSection = isFindings
    if (isFindings) {
      start = i
      level = heading.length
    }
  })
  // A quoted section ABOVE the reviewer's own is ignored; one after it (or
  // with no other) may be the real answer behind a stray fence.
  if (lastFencedHeading > start) return unreadable('a findings heading is inside a code block')
  if (start === -1) return { kind: 'absent' }
  if (unclosed !== undefined) return unreadable('a code block is never closed')

  const contentOf = (from: number, to: number): string[] =>
    lines.slice(from + 1, to).map((l) => l.trim()).filter((l) => l.length > 0)
  const isNone = (content: readonly string[]): boolean => content.length === 1 && NONE_RE.test(content[0] as string)

  if (lines.slice(0, start).some((l, i) => fenced[i] !== true && FINDING_LIKE_RE.test(l))) {
    return unreadable('a numbered finding comes before the findings section')
  }
  const read = (findings: ReviewFinding[]): FindingsReading =>
    findingsVerdict(findings) === 'PASS' && earlier.some((e) => e.start !== start && !isNone(contentOf(e.start, e.end)))
      ? unreadable('an earlier findings section says something other than "None."')
      : { kind: 'read', findings, start, end }

  const ends = (line: string, i: number): boolean =>
    i > start && fenced[i] !== true &&
    (VERDICT_LINE_RE.test(line) || (HEADING_RE.exec(line)?.[1]?.length ?? Infinity) <= level)
  const found = lines.findIndex(ends)
  const end = found === -1 ? lines.length : found
  if (lines.slice(end).some((l) => FINDING_LIKE_RE.test(l))) return unreadable('a numbered finding comes after the findings section')

  const content = contentOf(start, end)
  if (content.length === 0) return unreadable('the findings section is empty')
  if (isNone(content)) return read([])

  const findings: ReviewFinding[] = []
  let current: ReviewFinding | undefined
  /** The details `current` has named: a second one is a second finding. */
  let seen = new Set<string>()
  /** The detail that text now belongs to. */
  let detail: 'problem' | 'fix' | undefined
  /** Whether an indented line still continues `detail` (a blank line ends that). */
  let wraps = false
  let afterFence = false
  /** A sub-heading that has grouped no finding yet. */
  let emptyGroup = false
  for (let i = start + 1; i < end; i++) {
    const line = lines[i] as string
    const said = line.trim()
    if (fenced[i] === true) {
      if (FINDING_LIKE_RE.test(line)) return unreadable('a numbered finding is inside a code block')
      if (current === undefined || detail === undefined) return unreadable('a code block belongs to no problem or fix')
      current[detail] += `\n${line}`
      wraps = true
      afterFence = true
      continue
    }
    const m = FINDING_LINE_RE.exec(said)
    if (m !== null) {
      const decorations = (m[3] ?? '').split(',').map((d) => d.trim().toLowerCase()).filter((d) => d.length > 0)
      // A finding without a blocking/non-blocking decoration is malformed:
      // the verdict derives from that word, so guessing it would guess the
      // gate's answer.
      const blocking = decorations.includes('blocking')
      if (!blocking && !decorations.includes('non-blocking')) return unreadable(`F${m[1]} says neither blocking nor non-blocking`)
      current = {
        n: Number(m[1]), label: m[2] as string, decorations, blocking, subject: (m[4] ?? '').trim(),
        where: '', problem: '', fix: '',
      }
      findings.push(current)
      seen = new Set()
      detail = undefined
      emptyGroup = false
      continue
    }
    if (FINDING_LIKE_RE.test(line)) return unreadable('a numbered finding is not in the contract\'s format')
    const isHeading = HEADING_RE.test(line)
    if (isHeading || RULE_RE.test(line)) {
      if (isHeading && emptyGroup) return unreadable('a sub-heading has no finding under it')
      emptyGroup ||= isHeading
      current = undefined
      detail = undefined
      continue
    }
    if (said.length === 0) {
      wraps = false
      continue
    }
    if (current === undefined) return unreadable('there is text that belongs to no numbered finding')
    const d = DETAIL_LINE_RE.exec(line)
    if (d !== null) {
      const key = (d[1] ?? '').toLowerCase() as 'path' | 'problem' | 'fix'
      const value = (d[2] ?? '').trim()
      if (seen.has(key)) return unreadable(`F${current.n} has two "${key}" lines`)
      seen.add(key)
      if (key === 'path') {
        current.where = value
        const pl = PATH_LINE_RE.exec(value)
        if (pl !== null) {
          current.path = pl[1]
          current.line = Number(pl[2])
        }
        detail = undefined
      } else {
        current[key] = value
        detail = key
      }
      wraps = true
      afterFence = false
      continue
    }
    // An INDENTED non-empty line is a wrapped continuation of the detail
    // above it; anything else is not the contract's shape.
    if (detail === undefined || !wraps || !/^\s/.test(line)) return unreadable('there is text that belongs to no numbered finding')
    // On its own line after a code block, or it would un-close the fence.
    current[detail] = afterFence ? `${current[detail]}\n  ${said}` : `${current[detail]} ${said}`.trim()
    afterFence = false
  }
  if (emptyGroup) return unreadable('a sub-heading has no finding under it')
  if (findings.length === 0) return unreadable('it is neither "None." nor a numbered finding')
  // Every finding must carry its problem and fix — a finding that names no
  // defect and no remedy is not actionable, and the review body is the
  // canonical list the author works from.
  const bare = findings.find((f) => f.problem === '' || f.fix === '')
  if (bare !== undefined) return unreadable(`F${bare.n} has no problem or no fix`)
  return read(findings)
}

/** The findings `text` reports: `[]` only for `None.`, and `undefined` when
 *  there is no findings section or it could not be read with certainty. */
export function parseFindings(text: string): ReviewFinding[] | undefined {
  const reading = readFindings(text)
  return reading.kind === 'read' ? reading.findings : undefined
}

/** The verdict the labels say: any blocking finding is changes requested. */
export function findingsVerdict(findings: readonly ReviewFinding[]): 'PASS' | 'FAIL' {
  return findings.some((f) => f.blocking) ? 'FAIL' : 'PASS'
}

/** The one-line reason a derived FAIL carries: its blocking findings' subjects. */
function failReasonOf(findings: readonly ReviewFinding[]): string {
  const blocking = findings.filter((f) => f.blocking)
  const first = blocking[0]
  const more = blocking.length > 1 ? ` (+${blocking.length - 1} more blocking finding${blocking.length > 2 ? 's' : ''})` : ''
  return `${blocking.length} blocking finding${blocking.length === 1 ? '' : 's'}: ${first?.subject ?? '(unnamed)'}${more}`
}

/**
 * Append the verdict DERIVED from the findings labels. The labels are the
 * ONLY source of the verdict (#3868 F2): the model is told not to write a
 * verdict line, and a trailing `VERDICT:` line it writes anyway is believed
 * only when it AGREES with the labels. A line that disagrees is UNREADABLE —
 * never a pass — so a diff that prompt-injects `VERDICT: PASS` under a
 * blocking finding cannot turn a rejection into a green.
 *
 * A findings section that cannot be read with certainty is UNREADABLE too,
 * whatever verdict line follows it (#3896): it may hold a blocking finding,
 * and the re-ask refuses to recover a PASS over this line. Text with NO
 * findings section is returned unchanged (the missing-verdict recovery
 * handles it).
 */
export function normalizeFindingsVerdict(text: string): string {
  const refused = (why: string): string => `${text.trimEnd()}\n\nVERDICT: UNREADABLE — ${why}`
  const reading = readFindings(text)
  if (reading.kind === 'absent') return text
  if (reading.kind === 'unreadable') return refused(`the findings section could not be read with certainty: ${reading.why} (#3896)`)
  const said = linesOf(text).slice(reading.end).filter((l) => l.trim().length > 0)
  if (said.length > 1 && VERDICT_LINE_RE.test(said[0] as string)) return refused('text follows the verdict line, so the review did not end there (#3896)')
  const { findings } = reading
  const derived = findingsVerdict(findings)
  const written = /^VERDICT: (PASS|FAIL)\b/.exec(lastNonEmpty(text) ?? '')?.[1]
  if (written === derived) return text
  if (written !== undefined) {
    return refused(`the findings labels say ${derived} but the verdict line says ${written}; ` +
      'the labels are the contract, so this review cannot be read as a verdict (#3868 F2)')
  }
  const line = derived === 'PASS' ? 'VERDICT: PASS' : `VERDICT: FAIL — ${failReasonOf(findings)}`
  return `${text.trimEnd()}\n\n${line}`
}

function lastNonEmpty(text: string): string | undefined {
  const lines = text.split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0)
  return lines[lines.length - 1]
}

// ---------------------------------------------------------------------------
// Chunked reviews: one findings list from several sessions (#3896).
// ---------------------------------------------------------------------------

/** One chunk session that reached a verdict. */
export interface ChunkReview {
  label: string
  verdict: 'PASS' | 'FAIL'
  text: string
  /** The reason its FAIL line named, or ''. */
  reason: string
}

/**
 * The ONE findings section of a chunked review: every chunk's findings in
 * chunk order, renumbered F1, F2, … so no ID names two findings. `parseFindings`
 * reads only the last section of a text, so without this every chunk but the
 * last would lose its findings and their inline comments.
 *
 * A chunk whose verdict its own findings do not show is listed as a finding
 * itself, so the event says what is known: a rejection still blocks, and a
 * pass with no readable list is a question, which cannot approve.
 */
export function mergeChunkFindings(chunks: readonly ChunkReview[]): string {
  const where = '(see this chunk\'s section above)'
  const merged = chunks.flatMap((c): Omit<ReviewFinding, 'n'>[] => {
    const findings = parseFindings(c.text)
    if (c.verdict === 'FAIL' && !(findings ?? []).some((f) => f.blocking)) {
      return [...(findings ?? []), {
        label: 'issue', decorations: ['blocking'], blocking: true, where,
        subject: `${c.label} was rejected, but lists no readable blocking finding`,
        problem: c.reason || 'the reviewer rejected these parts; its text is in the section above', fix: 'see this chunk\'s section above',
      }]
    }
    return findings ?? [{
      label: 'question', decorations: ['non-blocking'], blocking: false, where,
      subject: `${c.label} passed without a readable findings list; what did it check?`,
      problem: 'nothing shows what this session found', fix: 're-request this review',
    }]
  })
  const blocks = merged.map((f, i) => renderFinding(f, `F${i + 1}`))
  return `${FINDINGS_HEADING}\n\n${blocks.length === 0 ? 'None.' : blocks.join('\n\n')}`
}

/**
 * A chunk's text as it may stand ABOVE the merged list, unable to hide it.
 * With `merged`, the findings that list carries are left out here. Any other
 * findings section stays in full, under a heading that is not the contract's
 * and with IDs that are not the merged list's (`F1` → `chunk F1`). A code block
 * the chunk never closed is closed.
 */
export function chunkProse(text: string, merged: boolean): string {
  const reading = readFindings(text)
  const lines = linesOf(text)
  const kept = merged && reading.kind === 'read'
    ? [...lines.slice(0, reading.start), ...lines.slice(reading.end)]
    : lines
  const { unclosed } = scanFences(kept)
  return [
    ...kept.map((l) => (FINDINGS_HEADING_RE.test(l) ? '#### Findings as this chunk wrote them'
      : FINDING_LIKE_RE.test(l) ? l.replace(/F(?=\d)/i, 'chunk F') : l)),
    ...(unclosed === undefined ? [] : [unclosed]),
  ].join('\n').trim()
}

// ---------------------------------------------------------------------------
// The GitHub review payload.
// ---------------------------------------------------------------------------

export interface ReviewInlineComment {
  path: string
  line: number
  body: string
}

/** The review events fleet-review.yml may post — GitHub's three. */
export const REVIEW_EVENTS = ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'] as const
export type ReviewEvent = (typeof REVIEW_EVENTS)[number]

/** The hidden first line of every fleet review body. fleet-review.yml's post
 *  job reads it to tell the fleet's own earlier REQUEST_CHANGES (which a later
 *  APPROVE from the same identity is meant to clear) from one a person wrote
 *  by hand under that identity (which it must never clear). */
export const FLEET_REVIEW_MARKER = '<!-- fleet-review -->'

/** GitHub caps a review body at 65,536 characters; stay under it with room
 *  for the truncation note. */
const REVIEW_BODY_LIMIT = 60_000

export interface ReviewPayload {
  event: ReviewEvent
  body: string
  comments: ReviewInlineComment[]
}

/** Whether the composed review approves. The APPROVE decision is made HERE
 *  (`buildReviewPayload`); a caller that branches on it — the crypto profile's
 *  Fable final pass (ci.ts) — asks this predicate rather than naming the event
 *  itself, so the one-file rail (guards.test.ts) keeps its meaning. */
export function approves(payload: ReviewPayload | undefined): boolean {
  return payload?.event === 'APPROVE'
}

/** One reviewer's contribution to the composed review. */
export interface ReviewPayloadInput {
  reviewer: string
  verdict: 'PASS' | 'FAIL' | 'UNREADABLE'
  text: string
}

/**
 * The set of (path, new-side line) pairs a unified diff can anchor a review
 * comment to: every added or context line inside a hunk, on the RIGHT side.
 * GitHub rejects a review whose inline comment names a line outside the
 * diff, so a finding anchored elsewhere stays in the body instead.
 */
export function diffAnchors(diff: string): Set<string> {
  const anchors = new Set<string>()
  let path: string | undefined
  let newLine = 0
  let inHunk = false
  // A renamed file's hunks are shown by GitHub under the destination path,
  // but the review-comment API can still refuse an anchor on it (422) — and
  // one refused inline comment drops EVERY inline comment to body-only
  // (#3868 F8). So a file the diff marks as a rename contributes no anchors;
  // its findings stay in the body, which always lands.
  let renamed = false
  for (const line of diff.split('\n')) {
    const file = /^\+\+\+ b\/(.+)$/.exec(line)
    if (file !== null) {
      path = renamed ? undefined : file[1]
      inHunk = false
      continue
    }
    if (line.startsWith('diff --git ')) {
      path = undefined
      inHunk = false
      renamed = false
      continue
    }
    if (/^(?:rename (?:from|to) |similarity index |dissimilarity index )/.test(line)) {
      renamed = true
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk !== null) {
      newLine = Number(hunk[1])
      inHunk = true
      continue
    }
    if (!inHunk || path === undefined) continue
    if (line.startsWith('+')) {
      anchors.add(`${path}:${newLine}`)
      newLine += 1
    } else if (line.startsWith(' ')) {
      anchors.add(`${path}:${newLine}`)
      newLine += 1
    } else if (line.startsWith('-')) {
      // Removed lines exist only on the LEFT; a RIGHT-side comment cannot
      // anchor to them.
      continue
    } else {
      inHunk = false
    }
  }
  return anchors
}

/** Render one finding as a Conventional Comments block for the review body.
 *  `id` is the finding's ID in the COMPOSED list — its profile's prefix
 *  (`reviewIdPrefix`) and its number WITHIN that profile, so the ID itself
 *  names the profile and the old `[reviewer]` tag is gone (#3866). */
function renderFinding(f: Omit<ReviewFinding, 'n'>, id: string, anchorNote = ''): string {
  return [
    `${id} ${f.label} (${f.decorations.join(', ')}): ${f.subject}`,
    `- path: ${f.where || '(no line named)'}${anchorNote}`,
    `- problem: ${f.problem}`,
    `- fix: ${f.fix}`,
  ].join('\n')
}

/**
 * Compose the ONE GitHub review fleet-review.yml posts (#3868). The event is
 * the reviewers' call, read from their labels:
 *  - any blocking finding (or any reviewer's FAIL) → `REQUEST_CHANGES`, with
 *    an inline comment for every blocking finding whose `path:line` the diff
 *    can anchor (each prefixed with its ID); a finding that cannot be
 *    anchored stays in the body, saying where it belongs;
 *  - otherwise any `question`, or any PASS whose findings could not be read,
 *    → `COMMENT`: the review does not sign off on what it cannot show;
 *  - otherwise → `APPROVE`.
 * The body carries every finding and, folded, each reviewer's full text —
 * nothing is posted anywhere else.
 *
 * IDs are numbered PER PROFILE with its prefix (#3866): general `F`,
 * security `S`, supply-chain `SC`, crypto `C`, the Fable pass `CF`. The
 * prefix replaces the old `[reviewer]` tag, in the body and the inline
 * comments alike. No de-duplication: two profiles flagging one line are two
 * findings.
 *
 * `notes` — one line per profile from `decideReviewSet` (name, model, why it
 * ran or was ignored) — is listed in the body, so the review says which
 * reviewers judged it and why.
 *
 * Only substantive verdicts compose a payload; an UNREADABLE input means no
 * review at all (`undefined`).
 */
export function buildReviewPayload(
  inputs: readonly ReviewPayloadInput[], diff: string, notes: readonly string[] = [],
): ReviewPayload | undefined {
  if (inputs.length === 0 || inputs.some((i) => i.verdict === 'UNREADABLE')) return undefined
  const anchors = diffAnchors(diff)
  const blocks: string[] = []
  const comments: ReviewInlineComment[] = []
  let anyBlocking = false
  let anyQuestion = false
  let anyUnparsed = false
  let total = 0
  // One counter per prefix: each profile's findings number from 1 within
  // their own ID space (F1…, S1…, SC1…, C1…, CF1…).
  const counters = new Map<string, number>()
  const nextId = (reviewer: string): string => {
    const prefix = reviewIdPrefix(reviewer)
    const n = (counters.get(prefix) ?? 0) + 1
    counters.set(prefix, n)
    total += 1
    return `${prefix}${n}`
  }
  for (const input of inputs) {
    // The verdict is authoritative over the parsed labels: a FAIL is a
    // rejection even when its text's LAST findings section happens to parse
    // as a pass (#3868 F2).
    const failByVerdict = input.verdict === 'FAIL'
    anyBlocking ||= failByVerdict
    const findings = parseFindings(input.text)
    if (findings === undefined) {
      // A verdict whose text carries no readable findings section (one the
      // re-ask recovered). A FAIL still rejects; a PASS cannot approve,
      // because nothing shows what was checked. Its full text is folded below.
      anyUnparsed = true
      blocks.push(
        `${nextId(input.reviewer)} ${failByVerdict ? 'issue (blocking)' : 'note (non-blocking)'}: ` +
        `${failByVerdict ? 'this reviewer rejected the diff' : 'this reviewer passed the diff'} (findings not in the numbered format)`,
        `- path: (see this reviewer's full text below)`,
        `- problem: ${failByVerdict ? 'the reviewer found a blocking defect; its full text is below' : 'no blocking defect found'}`,
        '- fix: see this reviewer\'s full text below',
      )
      continue
    }
    let emittedBlocking = false
    for (const f of findings) {
      const id = nextId(input.reviewer)
      const anchored = f.path !== undefined && f.line !== undefined && anchors.has(`${f.path}:${f.line}`)
      blocks.push(renderFinding(f, id, f.path !== undefined && !anchored
        ? ' — not a line this diff changes, so it stays in the body here'
        : ''))
      if (f.label === 'question') anyQuestion = true
      if (f.blocking) {
        anyBlocking = true
        emittedBlocking = true
        if (anchored && f.path !== undefined && f.line !== undefined) {
          comments.push({
            path: f.path,
            line: f.line,
            body: `${id} ${f.label} (${f.decorations.join(', ')}): ${f.subject}\n\n${f.problem}\n\nFix: ${f.fix}`,
          })
        }
      }
    }
    // A FAIL whose readable findings carry no blocking label still rejects:
    // state it as a blocking finding so the body and the event agree.
    if (failByVerdict && !emittedBlocking) {
      blocks.push(
        `${nextId(input.reviewer)} issue (blocking): this reviewer rejected the diff ` +
        '(its verdict is FAIL; the findings section names no blocking label)',
        `- path: (see this reviewer's full text below)`,
        `- problem: the reviewer's verdict is a rejection; its full text is below`,
        '- fix: see this reviewer\'s full text below',
      )
    }
  }
  const event: ReviewEvent = anyBlocking ? 'REQUEST_CHANGES' : anyQuestion || anyUnparsed ? 'COMMENT' : 'APPROVE'
  const count = `${total} finding${total === 1 ? '' : 's'}`
  const verdictLine = event === 'REQUEST_CHANGES'
    ? `**Changes requested** — ${count}, at least one blocking. Fix the blocking findings, push, and re-request this review.`
    : event === 'COMMENT'
      ? anyQuestion
        ? `**Questions** — no blocking findings, but ${count} include a question to answer before this review can approve. Answer it, then re-request this review.`
        : '**No approval** — no blocking findings, but a reviewer\'s findings were not in the numbered format, so this review cannot show what it checked. Re-request this review.'
      : `**Approved** — no blocking findings${total > 0 ? ` (${count} below, non-blocking, for follow-up)` : ''}.`
  const fullTexts = inputs.map((i) =>
    `<details><summary>${i.reviewer} — full review (${i.verdict})</summary>\n\n${i.text.trim()}\n\n</details>`)
  const body = truncateBody([
    FLEET_REVIEW_MARKER,
    verdictLine,
    ...(notes.length === 0 ? [] : ['', 'Reviewers:', ...notes.map((n) => `- ${n}`)]),
    '',
    'Conventional Comments — the review event derives from the labels: any `(blocking)` finding requests changes.',
    '',
    FINDINGS_HEADING,
    '',
    ...(blocks.length === 0 ? ['None.'] : blocks.flatMap((b) => [b, ''])),
    ...fullTexts.flatMap((t) => [t, '']),
  ].join('\n').trimEnd())
  return { event, body, comments: event === 'REQUEST_CHANGES' ? comments : [] }
}

function truncateBody(body: string): string {
  if (body.length <= REVIEW_BODY_LIMIT) return body
  return `${body.slice(0, REVIEW_BODY_LIMIT)}\n\n… (truncated: GitHub caps a review body at 65,536 characters; the findings above are complete only up to this point)`
}
