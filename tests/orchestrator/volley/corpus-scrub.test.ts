import { posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CORPUS_REFUSED, REDACTED_LINE, isRefusedLine, redactRefused } from '../../../orchestrator/src/volley/corpus-scrub.js'

// Built at run time, so no account's directory is written into this file.
const accountPath = (root: 'home' | 'Users', ...rest: string[]): string => posix.join(posix.sep, root, 'account', ...rest)

describe('redactRefused', () => {
  it('replaces only the refused line and keeps the rest of the body', () => {
    const body = `Summary of the change.\nSee ${accountPath('home', 'notes')} for the run.\n\nTest plan: bun test.`
    expect(redactRefused(body)).toBe(`Summary of the change.\n${REDACTED_LINE}\n\nTest plan: bun test.`)
  })

  it('merges adjacent refused lines into one placeholder', () => {
    const body = 'a\nsystemd --user status\nlistening on localhost:8787\nb'
    expect(redactRefused(body)).toBe(`a\n${REDACTED_LINE}\nb`)
  })

  it('takes a whole code fence when one of its lines is refused, and leaves clean fences alone', () => {
    const body = 'before\n```\n$ cmd\nopened /tmp/claude-1000/x\n$ done\n```\nmid\n```\nok\n```\nafter'
    expect(redactRefused(body)).toBe(`before\n${REDACTED_LINE}\nmid\n\`\`\`\nok\n\`\`\`\nafter`)
  })

  it('takes the rows of a process table with its header', () => {
    const body = 'ran:\n  PID TTY      CMD\n 11 ?   node a\n 12 ?   node b\n\nthen it passed.'
    expect(redactRefused(body)).toBe(`ran:\n${REDACTED_LINE}\n\nthen it passed.`)
  })

  it('redacts a mention of a review verdict', () => {
    expect(redactRefused('Fixes the gate.\nThe review FAIL said otherwise.')).toBe(`Fixes the gate.\n${REDACTED_LINE}`)
  })

  it('leaves text that hits no refused pattern byte for byte', () => {
    const body = '## Summary\n\nChanges `a.ts`.\n\n- [x] bun test\n'
    expect(redactRefused(body)).toBe(body)
  })

  it('leaves no refused line behind', () => {
    const body = [accountPath('Users', 'y'), 'ok', '  PID CMD', ' 1 init', '', 'review: FAIL', 'localhost:3000', 'tail'].join('\n')
    const out = redactRefused(body)
    expect(out.split('\n').filter(isRefusedLine)).toEqual([])
    expect(out.split('\n')).toContain('tail')
    expect(CORPUS_REFUSED.length).toBeGreaterThan(0)
  })
})
