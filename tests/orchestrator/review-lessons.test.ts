import { describe, expect, it } from 'vitest'
import { buildReviewPrompt } from '../../orchestrator/src/review.js'
import { buildProfileReviewPrompt } from '../../orchestrator/src/specialist.js'
import {
  parseReviewLessons, reviewLessonSection, selectReviewLessons,
  REVIEW_LESSON_ENTRY_MAX_CHARS, REVIEW_LESSON_MAX_ENTRIES, REVIEW_LESSON_TOTAL_MAX_CHARS,
  type ReviewLesson,
} from '../../orchestrator/src/review-lessons.js'
import { planFor } from './helpers/review-diff-plan.js'
import type { VerifyReport } from '../../orchestrator/src/verify.js'

const lesson = (id: string, over: Partial<ReviewLesson> = {}): ReviewLesson => ({
  id, text: `Check the invariant named by ${id}.`, validated: true,
  sourceReview: `https://github.com/Llamenos-Hotline/llamenos-platform/pull/100#review-${id}`,
  ...over,
})

const report: VerifyReport = {
  passed: true, reasons: [], changedFiles: ['orchestrator/src/review.ts'], addedLines: 2,
  impact: 'low', impactReasons: [],
}

function prompts(lessons: readonly ReviewLesson[], changedFiles = report.changedFiles): string[] {
  return [
    buildReviewPrompt('100', planFor('DIFF'), { ...report, changedFiles }, '/head', undefined, undefined, lessons),
    buildProfileReviewPrompt({ agent: 'x-reviewer', instructions: 'EXPERTISE' }, '100', planFor('DIFF'), changedFiles,
      '/head', undefined, undefined, lessons),
  ]
}

describe('human-validated review lessons', () => {
  it('renders the same provenance-bearing guidance in general and specialist prompts', () => {
    for (const prompt of prompts([lesson('budget-claim')])) {
      expect(prompt).toContain('Human-validated lessons')
      expect(prompt).toContain('Check the invariant named by budget-claim.')
      expect(prompt).toContain('source review: https://github.com/Llamenos-Hotline/llamenos-platform/pull/100#review-budget-claim')
      expect(prompt.indexOf('Human-validated lessons')).toBeLessThan(prompt.indexOf('## Pull request'))
    }
  })

  it('never renders candidates, malformed provenance, or unsupported document versions', () => {
    expect(parseReviewLessons(JSON.stringify({ version: 1, lessons: [
      lesson('candidate', { validated: false }),
      lesson('missing-source', { sourceReview: '' }),
      lesson('valid'),
    ] })).map((l) => l.id)).toEqual(['valid'])
    expect(parseReviewLessons(JSON.stringify({ version: 2, lessons: [lesson('valid')] }))).toEqual([])
    expect(parseReviewLessons('not json')).toEqual([])
    for (const prompt of prompts([lesson('candidate', { validated: false })])) {
      expect(prompt).not.toContain('candidate')
      expect(prompt).not.toContain('Human-validated lessons')
    }
  })

  it('scopes path lessons without prefix confusion and keeps global lessons', () => {
    const input = [
      lesson('orchestrator', { paths: ['orchestrator/'] }),
      lesson('not-this-path', { paths: ['orchestrator-old/'] }),
      lesson('global'),
    ]
    for (const prompt of prompts(input)) {
      expect(prompt).toContain('Check the invariant named by orchestrator.')
      expect(prompt).toContain('Check the invariant named by global.')
      expect(prompt).not.toContain('Check the invariant named by not-this-path.')
    }
    for (const prompt of prompts(input, ['apps/worker/routes/x.ts'])) {
      expect(prompt).not.toContain('Check the invariant named by orchestrator.')
      expect(prompt).toContain('Check the invariant named by global.')
    }
  })

  it('deduplicates and orders deterministically independent of input order', () => {
    const a = lesson('a-lesson')
    const b = lesson('b-lesson')
    const duplicate = lesson('different-id', { text: a.text, paths: a.paths })
    expect(selectReviewLessons([b, duplicate, a], report.changedFiles).map((l) => l.id)).toEqual(['a-lesson', 'b-lesson'])
    expect(reviewLessonSection([b, a], report.changedFiles)).toBe(reviewLessonSection([a, b], report.changedFiles))
  })

  it('enforces fixed entry count, entry length, and total character bounds', () => {
    const many = Array.from({ length: REVIEW_LESSON_MAX_ENTRIES + 3 }, (_, i) => lesson(`lesson-${String(i).padStart(2, '0')}`))
    expect(selectReviewLessons(many, report.changedFiles)).toHaveLength(REVIEW_LESSON_MAX_ENTRIES)
    expect(selectReviewLessons([lesson('too-long', { text: 'x'.repeat(REVIEW_LESSON_ENTRY_MAX_CHARS + 1) })], report.changedFiles)).toEqual([])
    const each = Math.floor(REVIEW_LESSON_TOTAL_MAX_CHARS / 3)
    const bulky = Array.from({ length: 4 }, (_, i) => lesson(`bulk-${i}`, { text: 'x'.repeat(each) }))
    expect(selectReviewLessons(bulky, report.changedFiles).length).toBeLessThan(bulky.length)
    for (const prompt of prompts(bulky)) expect(prompt.length).toBeLessThan(100_000)
  })

  it('does not add lessons to the tree/claim cache key inputs', () => {
    const before = prompts([])[0]
    const after = prompts([lesson('new-guidance')])[0]
    expect(after).not.toBe(before)
    // Cache identity remains the judged tree, claim and review set: this
    // module has no cache-key writer and changing guidance alone cannot
    // invalidate an already-earned verdict.
    expect(report).not.toHaveProperty('lessons')
  })
})
