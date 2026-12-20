/**
 * Conventional Comments review format (#3861).
 *
 * The reviewer's verdict is no longer a line the model is asked to write
 * separately. The review IS a numbered list of Conventional Comments
 * findings — `F1 issue (blocking): …` — and the verdict derives mechanically
 * from the labels: any `(blocking)` finding means changes requested, none
 * means pass. This module owns the grammar (the contract text the reviewer
 * reads), the parser, the derivation, and the GitHub review payload the
 * publish job posts.
 *
 * The derivation is appended to the reviewer's text as the internal
 * `VERDICT:` line the rest of the pipeline already reads (`parseVerdict`,
 * `verdictSummary`, chunk composition, salvage). That line is DERIVED here
 * from the labels — never asked of the model — so the model writes findings
 * only, and every downstream consumer keeps one verdict grammar.
 */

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
- Only \`(blocking)\` findings gate the pull request. The verdict is derived from these labels:
  any blocking finding means changes requested; none means pass. Do NOT write a separate verdict
  line — the gate reads the labels.
- A finding you cannot anchor to a changed line still names its best \`path:line\` and says in the
  problem where it belongs; the gate keeps it in the review body.
- If you found nothing, write exactly one line under the heading:

  None.

- Nothing follows the findings section. Out-of-scope findings (defects this diff did not introduce)
  go in their own section ABOVE the findings section, as before — they are never blocking.`

interface ReviewFinding {
  /** The finding's number in its reviewer's list (F1 → 1). */
  n: number
  label: string
  decorations: string[]
  blocking: boolean
  subject: string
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

/** A `- path: …` / `- problem: …` / `- fix: …` detail line (dash optional,
 *  bold markdown tolerated). */
const DETAIL_LINE_RE = /^\s*(?:[-*+]\s*)?(?:\*\*)?(path|problem|fix)(?:\*\*)?:\s*(.*)$/i

/** Where the findings section ends: the next heading, a horizontal rule, or
 *  the derived `VERDICT:` line. The verdict line is a terminator because
 *  `normalizeFindingsVerdict` appends it AFTER the section (and a model that
 *  writes one anyway puts it last) — without this, that line reads as a
 *  malformed non-indented body line and the whole section parses to
 *  `undefined`, which is exactly how a real rejection lost its findings and
 *  fell back to the verdict line a prompt-injected diff could write (#3868 F2). */
const FINDINGS_SECTION_END_RE = /^(?:\s{0,3}#{1,6}\s+\S|\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$|VERDICT:)/

const PATH_LINE_RE = /^(.+):(\d+)$/

/**
 * The findings under the LAST findings heading in `text`, or `undefined`
 * when no well-formed section exists. The LAST section is authoritative for
 * the same reason the old grammar judged only the final line: the reviewer's
 * own answer comes after everything it read, so a findings section printed
 * by diff content mid-transcript can never outrank the one the reviewer
 * wrote last.
 *
 * `[]` means the section says `None.` (or is empty). A section whose body is
 * neither `None.` nor parseable finding blocks is `undefined` — unreadable,
 * never a pass.
 */
export function parseFindings(text: string): ReviewFinding[] | undefined {
  const lines = text.split('\n')
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (FINDINGS_HEADING_RE.test(lines[i] as string)) start = i
  }
  if (start === -1) return undefined
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (FINDINGS_SECTION_END_RE.test(line)) break
    body.push(line)
  }
  const trimmed = body.map((l) => l.trim()).filter((l) => l.length > 0)
  if (trimmed.length === 0) return []
  if (trimmed.length === 1 && /^none\.?$/i.test(trimmed[0] as string)) return []

  const findings: ReviewFinding[] = []
  let current: ReviewFinding | undefined
  let detail: 'problem' | 'fix' | undefined
  for (const line of body) {
    const m = FINDING_LINE_RE.exec(line.trim())
    if (m !== null) {
      const decorations = (m[3] ?? '').split(',').map((d) => d.trim().toLowerCase()).filter((d) => d.length > 0)
      // A finding without a blocking/non-blocking decoration is malformed:
      // the verdict derives from that word, so guessing it would guess the
      // gate's answer.
      const blocking = decorations.includes('blocking')
      if (!blocking && !decorations.includes('non-blocking')) return undefined
      current = {
        n: Number(m[1]), label: m[2] as string, decorations, blocking, subject: (m[4] ?? '').trim(),
        problem: '', fix: '',
      }
      findings.push(current)
      detail = undefined
      continue
    }
    if (current === undefined) {
      // Prose before the first finding block (other than a None. handled
      // above) is not the contract's shape.
      if (line.trim().length > 0) return undefined
      continue
    }
    const d = DETAIL_LINE_RE.exec(line)
    if (d !== null) {
      const key = (d[1] ?? '').toLowerCase()
      const value = (d[2] ?? '').trim()
      if (key === 'path') {
        const pl = PATH_LINE_RE.exec(value)
        if (pl !== null) {
          current.path = pl[1]
          current.line = Number(pl[2])
        }
        detail = undefined
      } else {
        if (key === 'problem') current.problem = value
        else current.fix = value
        detail = key as 'problem' | 'fix'
      }
      continue
    }
    // An INDENTED non-empty line is a wrapped continuation of the detail
    // above it; anything else is not the contract's shape.
    const cont = line.trim()
    if (cont.length === 0) {
      detail = undefined
      continue
    }
    if (detail !== undefined && /^\s/.test(line)) {
      current[detail] = `${current[detail]} ${cont}`.trim()
    } else {
      return undefined
    }
  }
  if (findings.length === 0) return undefined
  // Every finding must carry its problem and fix — a finding that names no
  // defect and no remedy is not actionable, and the review body is the
  // canonical list the author works from.
  if (findings.some((f) => f.problem === '' || f.fix === '')) return undefined
  return findings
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
 * blocking finding cannot turn a rejection into a green. Text with no
 * readable findings section is returned unchanged (the missing-verdict
 * recovery handles it exactly as before).
 */
export function normalizeFindingsVerdict(text: string): string {
  const findings = parseFindings(text)
  if (findings === undefined) return text
  const derived = findingsVerdict(findings)
  const trailing = lastNonEmpty(text) ?? ''
  const written = /^VERDICT: (PASS|FAIL)\b/.exec(trailing)
  if (written !== null) {
    const said = written[1] as 'PASS' | 'FAIL'
    if (said === derived) return text
    return `${text.trimEnd()}\n\nVERDICT: UNREADABLE — the findings labels say ${derived} but the verdict line says ${said}; ` +
      'the labels are the contract, so this review cannot be read as a verdict (#3868 F2)'
  }
  const line = derived === 'PASS' ? 'VERDICT: PASS' : `VERDICT: FAIL — ${failReasonOf(findings)}`
  return `${text.trimEnd()}\n\n${line}`
}

function lastNonEmpty(text: string): string | undefined {
  const lines = text.split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0)
  return lines[lines.length - 1]
}

// ---------------------------------------------------------------------------
// The GitHub review payload.
// ---------------------------------------------------------------------------

export interface ReviewInlineComment {
  path: string
  line: number
  body: string
}

export interface ReviewPayload {
  event: 'REQUEST_CHANGES' | 'COMMENT'
  body: string
  comments: ReviewInlineComment[]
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
 *  `id` is the finding's ID in the COMPOSED list (F1..Fn across reviewers). */
function renderFinding(f: ReviewFinding, id: number, reviewer: string | undefined, anchored: boolean): string {
  const who = reviewer === undefined ? '' : ` [${reviewer}]`
  const where = f.path !== undefined && f.line !== undefined ? `${f.path}:${f.line}` : '(no line named)'
  const anchorNote = f.path !== undefined && f.line !== undefined && !anchored
    ? ' — not a line this diff changes, so it stays in the body here'
    : ''
  return [
    `F${id} ${f.label} (${f.decorations.join(', ')}):${who} ${f.subject}`,
    `- path: ${where}${anchorNote}`,
    `- problem: ${f.problem}`,
    `- fix: ${f.fix}`,
  ].join('\n')
}

/**
 * Compose the GitHub review the publish job posts (#3861):
 *  - any blocking finding → `REQUEST_CHANGES`, with an inline comment for
 *    every blocking finding whose `path:line` the diff can anchor (each
 *    prefixed with its ID); a finding that cannot be anchored stays in the
 *    body, saying where it belongs;
 *  - no blocking finding → `COMMENT` (this CI composer never APPROVEs;
 *    the code-owner approval is the local approver's act, review-gate.ts), findings listed in the body, NO inline
 *    comments.
 *
 * Only substantive verdicts compose a payload; UNREADABLE inputs are the
 * infrastructure path (comment + re-run), never a review.
 */
export function buildReviewPayload(inputs: readonly ReviewPayloadInput[], diff: string): ReviewPayload | undefined {
  const substantive = inputs.filter((i) => i.verdict === 'PASS' || i.verdict === 'FAIL')
  if (substantive.length === 0) return undefined
  const anchors = diffAnchors(diff)
  const multi = substantive.length > 1
  const blocks: string[] = []
  const comments: ReviewInlineComment[] = []
  let anyBlocking = false
  let id = 0
  for (const input of substantive) {
    // The verdict is authoritative over the parsed labels: a substantive FAIL
    // is a rejection even when its text's LAST findings section happens to
    // parse as a pass (cached multi-reviewer text is composed from several
    // sections, and only the last is parsed). Without this, a cached FAIL
    // whose last reviewer passed would post COMMENT and dismiss the block
    // (#3868 F2).
    const failByVerdict = input.verdict === 'FAIL'
    anyBlocking ||= failByVerdict
    const findings = parseFindings(input.text)
    if (findings === undefined) {
      // A substantive verdict whose text carries no readable findings
      // section (a carried/cached verdict composed before this format, or
      // a chunk-composed text). Its verdict still gates; the body carries
      // the text as-is under a note.
      id += 1
      blocks.push(
        `F${id} ${failByVerdict ? 'issue (blocking)' : 'note (non-blocking)'}:${multi ? ` [${input.reviewer}]` : ''} ` +
        `${failByVerdict ? 'this reviewer rejected the diff' : 'this reviewer passed the diff'} (findings not in the numbered format)`,
        `- path: (see the reviewer's full text in the PR comments)`,
        `- problem: ${failByVerdict ? 'the reviewer found a blocking defect; its full text is posted as a comment on this PR' : 'no blocking defect found'}`,
        '- fix: see the reviewer\'s full text on this PR',
      )
      continue
    }
    let emittedBlocking = false
    for (const f of findings) {
      id += 1
      const anchored = f.path !== undefined && f.line !== undefined && anchors.has(`${f.path}:${f.line}`)
      blocks.push(renderFinding(f, id, multi ? input.reviewer : undefined, anchored))
      if (f.blocking) {
        anyBlocking = true
        emittedBlocking = true
        if (anchored && f.path !== undefined && f.line !== undefined) {
          comments.push({
            path: f.path,
            line: f.line,
            body: `F${id} ${f.label} (${f.decorations.join(', ')}): ${f.subject}\n\n${f.problem}\n\nFix: ${f.fix}`,
          })
        }
      }
    }
    // A FAIL whose readable findings carry no blocking label still rejects:
    // state it as a blocking finding so the body and the event agree.
    if (failByVerdict && !emittedBlocking) {
      id += 1
      blocks.push(
        `F${id} issue (blocking):${multi ? ` [${input.reviewer}]` : ''} this reviewer rejected the diff ` +
        '(its verdict is FAIL; the findings section names no blocking label)',
        `- path: (see the reviewer's full text in the PR comments)`,
        `- problem: the reviewer's verdict is a rejection; its full text is posted as a comment on this PR`,
        '- fix: see the reviewer\'s full text on this PR',
      )
    }
  }
  const event = anyBlocking ? 'REQUEST_CHANGES' as const : 'COMMENT' as const
  const verdictLine = anyBlocking
    ? `**Changes requested** — ${id} finding${id === 1 ? '' : 's'}, at least one blocking. Fix the blocking findings and push a new head; a PASS on the new head dismisses this review.`
    : `**Pass** — no blocking findings${id > 0 ? ` (${id} non-blocking finding${id === 1 ? '' : 's'} below, for follow-up)` : ''}.`
  const body = [
    verdictLine,
    '',
    'Conventional Comments — the verdict derives from the labels: any `(blocking)` finding means changes requested.',
    '',
    FINDINGS_HEADING,
    '',
    ...(blocks.length === 0 ? ['None.'] : blocks.flatMap((b) => [b, ''])),
  ].join('\n').trimEnd()
  return { event, body, comments: event === 'REQUEST_CHANGES' ? comments : [] }
}
