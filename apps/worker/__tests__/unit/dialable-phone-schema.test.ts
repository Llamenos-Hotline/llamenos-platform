/**
 * #2192 — a phone number the hotline will RING is refused at the boundary unless
 * it is a dialable E.164 number. The audit created invites from the real field and
 * found a national-format number stored as another country's (`(555) 555-0133` →
 * `+5555550133`, Brazil), later dialled with the hotline caller ID.
 */
import { describe, it, expect } from 'vitest'
import { dialablePhoneSchema, isDialablePhone } from '@protocol/schemas/common'
import { createInviteBodySchema } from '@protocol/schemas/invites'
import { createUserBodySchema, updateUserBodySchema, adminUpdateUserBodySchema } from '@protocol/schemas/users'
import { profileUpdateBodySchema } from '@protocol/schemas/auth'

describe('isDialablePhone', () => {
  it.each(['+15555550122', '+12125551234', '+442079460123', '+4915112345678'])('accepts %s', (n) => {
    expect(isDialablePhone(n)).toBe(true)
  })

  it.each([
    ['national format', '(555) 555-0133'],
    ['digits with no country code', '5555550111'],
    ['separators in an E.164 string', '+1 555 555 0122'],
    ['country code 0', '+05555550133'],
    ['unassigned country code', '+9995550133'],
    ['too short for its country', '+1555000000'],
    ['too long for its country', '+155555501220'],
    ['lone plus', '+'],
    ['empty', ''],
    ['text', 'not-a-phone'],
  ])('refuses %s', (_label, n) => {
    expect(isDialablePhone(n)).toBe(false)
  })
})

describe('schemas that store a number the hotline rings', () => {
  const bad = '+5555550' // not a number of any country that length

  it('dialablePhoneSchema refuses a national-format number', () => {
    expect(dialablePhoneSchema.safeParse('(555) 555-0133').success).toBe(false)
    expect(dialablePhoneSchema.safeParse('+15555550133').success).toBe(true)
  })

  it('createInviteBodySchema refuses a malformed phone', () => {
    expect(createInviteBodySchema.shape.phone.safeParse('5555550111').success).toBe(false)
    expect(createInviteBodySchema.shape.phone.safeParse('+15555550122').success).toBe(true)
  })

  it('createUserBodySchema refuses a malformed phone', () => {
    expect(createUserBodySchema.shape.phone.safeParse(bad).success).toBe(false)
    expect(createUserBodySchema.shape.phone.safeParse('').success).toBe(false)
  })

  it.each([
    ['updateUserBodySchema', updateUserBodySchema],
    ['adminUpdateUserBodySchema', adminUpdateUserBodySchema],
    ['profileUpdateBodySchema', profileUpdateBodySchema],
  ])('%s refuses a malformed phone, accepts a dialable one, an omitted one and an explicit clear', (_n, schema) => {
    expect(schema.safeParse({ phone: 'not-a-phone' }).success).toBe(false)
    expect(schema.safeParse({ phone: '5555550111' }).success).toBe(false)
    expect(schema.safeParse({ phone: '+15555550122' }).success).toBe(true)
    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ phone: '' }).success).toBe(true)
  })
})
