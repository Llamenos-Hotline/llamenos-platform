/**
 * #2192 — a phone number the hotline will RING is refused at the boundary unless
 * it is a dialable E.164 number. The audit created invites from the real field and
 * found a national-format number stored as another country's (`(555) 555-0133` →
 * `+5555550133`, Brazil), later dialled with the hotline caller ID.
 *
 * What `isDialablePhone` guarantees is the SHAPE of a routable number — a real
 * country code and a length that country allows. It does not say the digits
 * belong to the country the user meant: `+5555550133` is a possible Brazilian
 * length and is accepted (pinned below, #3563). Reading national input in the
 * right country is the phone field's job (`phone-input.test.tsx`).
 */
import { readFileSync } from 'node:fs'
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

describe('isDialablePhone — the limit (#3563)', () => {
  // These are accepted. A tightening that refuses them must change this test on purpose.
  it.each([
    ['a possible Brazilian length, however the digits came to be there', '+5555550133'],
    ['a NANP number no area code can start with', '+10555550133'],
    ['a NANP number in an unassigned exchange range', '+11115550133'],
  ])('accepts %s', (_label, n) => {
    expect(isDialablePhone(n)).toBe(true)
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

  describe('createUserBodySchema (#3556: a phone, if present, must be dialable)', () => {
    const base = { pubkey: 'a'.repeat(64), name: 'No Phone' }

    it('refuses a malformed phone', () => {
      expect(createUserBodySchema.safeParse({ ...base, phone: bad }).success).toBe(false)
      expect(createUserBodySchema.safeParse({ ...base, phone: '(555) 555-0133' }).success).toBe(false)
    })

    it('accepts a dialable phone, an empty phone and no phone at all', () => {
      expect(createUserBodySchema.safeParse({ ...base, phone: '+15555550122' }).success).toBe(true)
      expect(createUserBodySchema.safeParse({ ...base, phone: '' }).success).toBe(true)
      expect(createUserBodySchema.safeParse(base).success).toBe(true)
    })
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

/**
 * Every API-connected iOS UI test launches through `AppState.registerTestIdentity`, which
 * creates the device's user with `POST /api/users`. The app answers a refusal there with
 * `fatalError`, so a phone `createUserBodySchema` refuses fails every launch at once (#2192).
 */
describe('the iOS UI-test registration phone', () => {
  const read = (p: string) => readFileSync(new URL(`../../../../${p}`, import.meta.url), 'utf8')

  it('is a number createUserBodySchema accepts', () => {
    const phone = /static let testIdentityPhone = "([^"]*)"/.exec(read('apps/ios/Sources/App/AppState.swift'))?.[1]
    expect(phone, 'AppState.testIdentityPhone').toBeDefined()
    expect(createUserBodySchema.safeParse({
      pubkey: 'a'.repeat(64), name: 'iOS UI Test Admin', phone, roleIds: ['role-super-admin'],
    }).success).toBe(true)
  })

  it('is what registerTestIdentity sends, never an empty phone', () => {
    const src = read('apps/ios/Sources/App/AppState.swift')
    expect(src).toContain('"phone": Self.testIdentityPhone')
    expect(src).not.toMatch(/"phone":\s*""/)
  })

  it('seeds AdminFlowUITests volunteers across the whole range it draws from', () => {
    const src = read('apps/ios/Tests/UI/AdminFlowUITests.swift')
    expect(src).toContain('"+1212555" + String(format: "%04d", Int.random(in: 100...199))')
    for (let i = 100; i <= 199; i++) expect(isDialablePhone(`+1212555${String(i).padStart(4, '0')}`)).toBe(true)
  })
})
