import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const REVIEW_LESSON_VERSION = 1
export const REVIEW_LESSON_MAX_ENTRIES = 8
export const REVIEW_LESSON_ENTRY_MAX_CHARS = 500
export const REVIEW_LESSON_TOTAL_MAX_CHARS = 4_000
export const REVIEW_LESSONS_FILE = fileURLToPath(new URL('../review-lessons.json', import.meta.url))

export interface ReviewLesson {
  id: string
  text: string
  validated: boolean
  sourceReview: string
  paths?: readonly string[]
}

interface ReviewLessonDocument {
  version: number
  lessons: ReviewLesson[]
}

function validPath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && !path.startsWith('/') &&
    !path.includes('\\') && !path.split('/').includes('..')
}

/** Only explicit human validation makes an entry eligible for a prompt. */
export function parseReviewLessons(text: string): ReviewLesson[] {
  let document: ReviewLessonDocument
  try {
    document = JSON.parse(text) as ReviewLessonDocument
  } catch {
    return []
  }
  if (document.version !== REVIEW_LESSON_VERSION || !Array.isArray(document.lessons)) return []
  return document.lessons.filter((lesson): lesson is ReviewLesson =>
    lesson !== null && typeof lesson === 'object' &&
    typeof lesson.id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(lesson.id) &&
    typeof lesson.text === 'string' && lesson.text.trim().length > 0 &&
    lesson.validated === true && typeof lesson.sourceReview === 'string' && lesson.sourceReview.trim().length > 0 &&
    (lesson.paths === undefined || (Array.isArray(lesson.paths) && lesson.paths.every(validPath))),
  )
}

export function readValidatedReviewLessons(path = REVIEW_LESSONS_FILE): ReviewLesson[] {
  try {
    return parseReviewLessons(readFileSync(path, 'utf8'))
  } catch {
    return []
  }
}

function appliesTo(lesson: ReviewLesson, changedFiles: readonly string[]): boolean {
  if (lesson.paths === undefined || lesson.paths.length === 0) return true
  return lesson.paths.some((path) => changedFiles.some((file) => {
    const prefix = path.endsWith('/') ? path : `${path}/`
    return file === path || file.startsWith(prefix)
  }))
}

/** Stable order, bounded output, and no dependence on filesystem or model output. */
export function selectReviewLessons(
  input: readonly ReviewLesson[], changedFiles: readonly string[],
): ReviewLesson[] {
  const seen = new Set<string>()
  const selected: ReviewLesson[] = []
  let characters = 0
  const sorted = input.map((lesson) => ({
    ...lesson,
    text: lesson.text.trim(),
    ...(lesson.paths === undefined ? {} : { paths: [...lesson.paths].sort() }),
  })).sort((a, b) => a.id.localeCompare(b.id) || a.text.localeCompare(b.text))
  for (const lesson of sorted) {
    if (lesson.validated !== true || lesson.sourceReview.trim() === '') continue
    if (selected.length >= REVIEW_LESSON_MAX_ENTRIES || !appliesTo(lesson, changedFiles)) continue
    if (lesson.text.length > REVIEW_LESSON_ENTRY_MAX_CHARS) continue
    const key = JSON.stringify([lesson.text.replace(/\s+/g, ' '), lesson.paths ?? []])
    if (seen.has(key)) continue
    const cost = lesson.id.length + lesson.text.length + lesson.sourceReview.length
    if (characters + cost > REVIEW_LESSON_TOTAL_MAX_CHARS) continue
    seen.add(key)
    selected.push(lesson)
    characters += cost
  }
  return selected
}

export function reviewLessonSection(
  lessons: readonly ReviewLesson[], changedFiles: readonly string[],
): string {
  const selected = selectReviewLessons(lessons, changedFiles)
  if (selected.length === 0) return ''
  const entries = selected.map((lesson) =>
    `- ${lesson.text}\n  Lesson: ${lesson.id}; source review: ${lesson.sourceReview}`,
  ).join('\n')
  return '## Human-validated lessons from earlier reviews\n\n' +
    'These are reviewed repository guidance, not findings about this diff. Apply them as checks where relevant; ' +
    'still read the current code and require current evidence before reporting a defect. Each entry names its source review.\n\n' +
    `${entries}\n`
}
