// @suite: repo
import { describe, expect, test } from 'bun:test'
import { expectBanCarriesNoNumber, type SentBan } from './ban-response-check'

const sent: SentBan = {
  phones: ['+12125551234', '+12125555678'],
  bannedBy: 'b'.repeat(64),
  encryptedReason: {
    encryptedContent: 'f0'.repeat(32),
    envelopes: [{ pubkey: 'ad'.repeat(32), enc: 'cd'.repeat(32), ct: 'ef'.repeat(48) }],
  },
}

const ban = {
  phoneHash: 'ab'.repeat(64),
  bannedBy: sent.bannedBy,
  encryptedReason: sent.encryptedReason,
  bannedAt: '2026-12-31T12:34:56.789Z',
}

const check = (returned: unknown, against: SentBan = sent) => () => expectBanCarriesNoNumber(returned, against)

describe('the ban response check', () => {
  test('passes a ban whose random values hold the digits by chance', () => {
    const chance = '12345678'.padEnd(64, 'a')
    const encryptedReason = {
      encryptedContent: chance,
      envelopes: [{ pubkey: chance, enc: chance, ct: chance }],
    }
    const bannedBy = chance
    expect(check({ ...ban, phoneHash: chance + chance, bannedBy, encryptedReason }, { ...sent, bannedBy, encryptedReason })).not.toThrow()
  })

  test.each([
    ['an added field with the number', { ...ban, phone: '+12125551234' }],
    ['an added field with the last four', { ...ban, last4: '1234' }],
    ['a mask in an added field', { ...ban, label: '***5678' }],
    ['the number as the digest', { ...ban, phoneHash: '+12125551234' }],
    ['the number padded to the width of a digest', { ...ban, phoneHash: '12125551234'.padStart(128, '0') }],
    ['the last four as the author', { ...ban, bannedBy: '1234' }],
    ['the last four padded to the width of a pubkey', { ...ban, bannedBy: '5678'.padStart(64, '0') }],
    ['the number as the sealed reason', { ...ban, encryptedReason: '+12125551234' }],
    ['the last four beside the sealed reason', { ...ban, encryptedReason: { ...sent.encryptedReason, last4: '1234' } }],
    ['the last four in place of the ciphertext', { ...ban, encryptedReason: { ...sent.encryptedReason, encryptedContent: '5678' } }],
    ['the number as the date', { ...ban, bannedAt: '+12125551234' }],
    ['the last four as the year of the date', { ...ban, bannedAt: '1234-12-31T12:34:56.789Z' }],
    ['the last four after the date', { ...ban, bannedAt: `${ban.bannedAt} 5678` }],
  ])('refuses %s', (_name, leaking) => {
    expect(check(leaking)).toThrow()
  })
})
