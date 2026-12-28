import { describe, expect, it } from 'vitest'
import { timingSafeCompare, timingSafeCompareDigest } from '@worker/lib/timing-safe'

describe('timingSafeCompareDigest', () => {
  it('accepts an identical secret', () => {
    expect(timingSafeCompareDigest('scrape-token-0123456789', 'scrape-token-0123456789')).toBe(true)
  })

  it.each([
    ['a wrong value of the same length', 'scrape-token-012345678X'],
    ['a longer value', 'scrape-token-0123456789-extra'],
    ['a shorter value', 'scrape'],
    ['an empty value', ''],
    ['a multi-byte value', 'scrape-token-0123456\u00e9\u00e9'],
  ])('rejects %s', (_label, presented) => {
    expect(timingSafeCompareDigest(presented, 'scrape-token-0123456789')).toBe(false)
  })

  it('does not throw for inputs of any length (unlike a raw timingSafeEqual)', () => {
    expect(() => timingSafeCompareDigest('a', 'a'.repeat(10_000))).not.toThrow()
  })

  it('keeps timingSafeCompare behaviour unchanged', () => {
    expect(timingSafeCompare('abc', 'abc')).toBe(true)
    expect(timingSafeCompare('abc', 'abd')).toBe(false)
    expect(timingSafeCompare('abc', 'abcd')).toBe(false)
  })
})
