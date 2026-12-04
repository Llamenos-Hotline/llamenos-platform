/**
 * The review volley's comment protocol: Conventional Comments, parsed by code.
 *
 * Every review comment and every reply starts with `<label> [(decorations)]: <subject>`,
 * optionally followed by a blank line and a free-form body. The rules that decide
 * whether a comment blocks, what state a review lands in, and whether an item may be
 * deferred live here, in code, so no model output can bend them. The agent-facing
 * statement of the same protocol is `orchestrator/volley/protocol.md`; keep the two
 * in step.
 */
import { z } from 'zod'

export const LABELS = ['issue', 'suggestion', 'todo', 'question', 'nitpick', 'thought', 'praise', 'chore', 'note'] as const
export const AUTHOR_LABELS = ['resolved', 'disagree', 'question', 'deferred'] as const
export const DECORATIONS = ['blocking', 'non-blocking', 'if-minor', 'security', 'spec', 'simplicity', 'crypto', 'pre-existing'] as const

export type Label = (typeof LABELS)[number]
export type AuthorLabel = (typeof AUTHOR_LABELS)[number]
export type Decoration = (typeof DECORATIONS)[number]

export interface CComment {
  label: Label | AuthorLabel
  decorations: Decoration[]
  subject: string
  body: string
  /** The commit sha for `resolved:`, `#N` for `deferred:`. Always derived from, and present in, the subject. */
  ref?: string
}

export type ReviewState = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'

const ALL_LABELS: ReadonlySet<string> = new Set<string>([...LABELS, ...AUTHOR_LABELS])
const DECORATION_SET: ReadonlySet<string> = new Set<string>(DECORATIONS)
/** Labels that block by default; `(non-blocking)` lifts it. */
const BLOCKING_BY_DEFAULT: ReadonlySet<CComment['label']> = new Set<CComment['label']>(['issue'])
/** Labels that block only when decorated `(blocking)`. */
const BLOCKING_WHEN_DECORATED: ReadonlySet<CComment['label']> = new Set<CComment['label']>(['suggestion', 'todo', 'question', 'chore', 'note'])

/** A commit sha in text: 7–40 lower-case hex characters with at least one digit and at
 *  least one letter a–f, so plain numbers and hex-spelled words are not shas. */
const SHA_IN_TEXT = /\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g
const ISSUE_IN_TEXT = /#\d+\b/
const ISSUE_REF = /^#\d+$/
const HEADER = /^([a-z-]+)(?:\s*\(([^)]*)\))?:[ \t]*(.*)$/

const isLabel = (s: string): s is CComment['label'] => ALL_LABELS.has(s)
const isDecoration = (s: string): s is Decoration => DECORATION_SET.has(s)

/** Duplicates, or both `blocking` and `non-blocking`, make the decoration list ambiguous. */
function decorationsAreCoherent(ds: readonly Decoration[]): boolean {
  return new Set(ds).size === ds.length && !(ds.includes('blocking') && ds.includes('non-blocking'))
}

function parseDecorations(raw: string | undefined): Decoration[] | null {
  if (raw === undefined) return []
  const parts = raw.split(',').map(p => p.trim())
  if (!parts.every(isDecoration)) return null
  return decorationsAreCoherent(parts) ? parts : null
}

function refFor(label: CComment['label'], subject: string): string | undefined {
  if (label === 'resolved') return subject.match(SHA_IN_TEXT)?.at(-1)
  if (label === 'deferred') return subject.match(ISSUE_IN_TEXT)?.[0]
  return undefined
}

/**
 * Parse one comment. Returns null for anything that is not a well-formed
 * Conventional Comment in our label and decoration sets: free text, an unknown
 * label or decoration, a duplicated or contradictory decoration, or an empty subject.
 */
export function parseComment(text: string): CComment | null {
  const [header = '', ...rest] = text.replace(/\r\n/g, '\n').trim().split('\n')
  const m = HEADER.exec(header)
  if (!m) return null
  const [, label = '', rawDecorations, rawSubject = ''] = m
  if (!isLabel(label)) return null
  const decorations = parseDecorations(rawDecorations)
  if (decorations === null) return null
  const subject = rawSubject.trim()
  if (subject === '') return null
  const body = rest.join('\n').replace(/^\n+/, '')
  const ref = refFor(label, subject)
  return ref === undefined ? { label, decorations, subject, body } : { label, decorations, subject, body, ref }
}

/** The canonical text of a comment; `formatComment(parseComment(s)!) === s` for canonical `s`. */
export function formatComment(c: CComment): string {
  if (/[\r\n]/.test(c.subject)) throw new Error(`comment subject must be one line: ${JSON.stringify(c.subject)}`)
  if (c.ref !== undefined && !c.subject.includes(c.ref)) {
    throw new Error(`comment ref ${c.ref} does not appear in its subject: ${c.subject}`)
  }
  const decorations = c.decorations.length > 0 ? ` (${c.decorations.join(', ')})` : ''
  const header = `${c.label}${decorations}: ${c.subject}`
  return c.body === '' ? header : `${header}\n\n${c.body}`
}

/** Who wrote a comment: the reviewing expert, or the PR author replying to it. */
export type Role = 'expert' | 'author'

/**
 * Nothing the author writes blocks, `question` included. For an expert: a
 * comment decorated `pre-existing` (a problem the PR did not introduce) never
 * blocks; `issue` blocks unless decorated `non-blocking`; suggestion/todo/
 * question/chore/note block only when decorated `blocking`; nitpick/praise/
 * thought and the author labels never block, whatever their decorations say.
 */
export function isBlocking(c: CComment, role: Role = 'expert'): boolean {
  if (role === 'author') return false
  if (c.decorations.includes('pre-existing')) return false
  if (BLOCKING_BY_DEFAULT.has(c.label)) return !c.decorations.includes('non-blocking')
  if (BLOCKING_WHEN_DECORATED.has(c.label)) return c.decorations.includes('blocking')
  return false
}

/**
 * REQUEST_CHANGES iff any comment blocks; otherwise APPROVE when the expert has
 * nothing left open on the PR, else COMMENT.
 */
export function reviewState(comments: readonly CComment[], openFromExpert: number): ReviewState {
  if (comments.some(c => isBlocking(c))) return 'REQUEST_CHANGES'
  return openFromExpert === 0 ? 'APPROVE' : 'COMMENT'
}

/**
 * A non-blocking item may always be deferred. A blocking item needs the expert's
 * agreement or the operator's approval (the operator outranks the expert); a
 * blocking `security` item needs the operator, whatever the expert says.
 */
export function canDefer(c: CComment, expertAgrees: boolean, operatorApproved: boolean): boolean {
  if (!isBlocking(c)) return true
  if (c.decorations.includes('security')) return operatorApproved
  return expertAgrees || operatorApproved
}

const LabelSchema = z.enum(LABELS)
const AuthorLabelSchema = z.enum(AUTHOR_LABELS)
const DecorationsSchema = z.array(z.enum(DECORATIONS))
  .refine(decorationsAreCoherent, 'decorations must not repeat or combine blocking with non-blocking')
const nonEmpty = z.string().trim().min(1)
const oneLine = nonEmpty.regex(/^[^\r\n]*$/, 'subject must be one line')
const lineNumber = z.number().int().positive()

/**
 * A finding. A line comment names `path`, `side` and `line` (or the range
 * `startLine` < `endLine`). An unanchored one, for what has no diff line (an
 * injection in the PR body, a binary file), gives no side and no line: with
 * `path` it concerns that file, without it the whole PR. Anchored or not, it
 * is a full comment and counts in `reviewState`.
 */
const ReviewComment = z.object({
  path: nonEmpty.optional(),
  line: lineNumber.optional(),
  startLine: lineNumber.optional(),
  endLine: lineNumber.optional(),
  side: z.enum(['LEFT', 'RIGHT']).optional(),
  label: LabelSchema,
  decorations: DecorationsSchema,
  subject: oneLine,
  body: z.string(),
}).refine(c => {
  if (c.line === undefined && c.startLine === undefined && c.endLine === undefined) return c.side === undefined
  if (c.path === undefined || c.side === undefined) return false
  return c.line !== undefined
    ? c.startLine === undefined && c.endLine === undefined
    : c.startLine !== undefined && c.endLine !== undefined && c.startLine < c.endLine
}, 'a line comment gives path, side, and either line or startLine and endLine with startLine < endLine; an unanchored comment gives no side and no line')

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isLineNumber = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0

/**
 * The anchor rule of `ReviewComment`, on raw model output. JSON Schema cannot
 * express it, so `--json-schema` does not stop a model breaking it; this
 * judges a comment whose anchor fields are each well-typed.
 */
function anchorIsInconsistent(c: Record<string, unknown>): boolean {
  const { line, startLine, endLine, side, path } = c
  if (![line, startLine, endLine].every(v => v === undefined || isLineNumber(v))) return false
  if (side !== undefined && side !== 'LEFT' && side !== 'RIGHT') return false
  if (path !== undefined && typeof path !== 'string') return false
  if (line === undefined && startLine === undefined && endLine === undefined) return side !== undefined
  if (path === undefined || side === undefined) return true
  return line !== undefined
    ? startLine !== undefined || endLine !== undefined
    : startLine === undefined || endLine === undefined || (startLine as number) >= (endLine as number)
}

/**
 * One badly anchored comment must not discard a whole review. Each comment of a
 * raw review result whose anchor is inconsistent becomes an unanchored one: no
 * side, no line, the path kept, and its body prefixed with the location the
 * model gave (`path:line` or `path:start-end`) so a reader still knows where
 * it meant. Nothing else changes, so a blocking comment stays blocking, and no
 * line is invented. `onNormalised` gets the index of each one. Anything that
 * is not a review-shaped object is returned as it came, for zod to judge.
 */
export function normaliseReviewAnchors(value: unknown, onNormalised?: (index: number) => void): unknown {
  if (!isPlainObject(value) || !Array.isArray(value.comments)) return value
  const comments = value.comments.map((c: unknown, index) => {
    if (!isPlainObject(c) || !anchorIsInconsistent(c)) return c
    const { side: _side, line, startLine, endLine, ...rest } = c
    onNormalised?.(index)
    const at = line ?? (startLine !== undefined && endLine !== undefined ? `${String(startLine)}-${String(endLine)}` : startLine ?? endLine)
    const where = typeof c.path === 'string' && c.path.trim() !== '' ? c.path : undefined
    const loc = at === undefined ? undefined : where === undefined ? `line ${String(at)}` : `${where}:${String(at)}`
    const body = typeof c.body === 'string' ? c.body : ''
    return { ...rest, ...(loc === undefined ? {} : { body: `\`${loc}\` ${body}`.trimEnd() }) }
  })
  return { ...value, comments }
}

export const ReviewResult = z.object({
  verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']),
  summary: z.string(),
  /** Absent means none: an approval with nothing to say is a valid review. */
  comments: z.array(ReviewComment).default([]),
  /** On a re-judge of PR-level blocks (I3): the ids (`prblock-…`) of the
   *  listed blocks that are gone. Ignored on any other review, and for any
   *  id the job was not given. */
  cleared: z.array(nonEmpty).optional(),
})
export type ReviewResult = z.infer<typeof ReviewResult>

export const FollowupResult = z.array(z.object({
  thread: nonEmpty,
  action: z.enum(['reply', 'resolve', 'downgrade']),
  label: LabelSchema,
  body: z.string(),
}))
export type FollowupResult = z.infer<typeof FollowupResult>

/**
 * The author harness has no git: it edits the worktree, and the daemon
 * commits those edits (`applyFixes`) and only then knows the fix sha. So a
 * `resolved` reply carries no ref from the model; the daemon sets `ref` to
 * the full commit sha before posting, and the poster refuses one without it.
 */
const AuthorReply = z.object({
  thread: nonEmpty,
  label: AuthorLabelSchema,
  body: z.string(),
  ref: z.string().optional(),
}).refine(r => {
  if (r.label === 'deferred') return r.ref !== undefined && ISSUE_REF.test(r.ref)
  return r.ref === undefined
}, 'deferred needs ref = #issue; other labels take no ref (the daemon adds the fix sha to resolved)')

export const AuthorResult = z.object({
  replies: z.array(AuthorReply),
  commitMessage: z.string(),
})
export type AuthorResult = z.infer<typeof AuthorResult>
