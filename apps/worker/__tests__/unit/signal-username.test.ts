/**
 * What a user or blast subscriber may give us to reach them on Signal (#4281): a username, by the
 * rule libsignal enforces (`rust/usernames`), and never a phone number.
 */
import { describe, expect, it } from 'vitest'
import { normalizeSignalUsername, SIGNAL_USERNAME_PATTERN, signalUsernameSchema } from '@protocol/schemas/signal-username'
import { importSubscribersBodySchema } from '@protocol/schemas/blasts'
import { notifyContactsBodySchema } from '@protocol/schemas/notifications'
import { SIGNAL_USERNAME_PATTERN as NOTIFIER_PATTERN, SignalUsername } from '../../../../signal-notifier/src/username'
import { isSignalBlastRecipient } from '../../messaging/signal/address'

const ACCEPTED: Array<[typed: string, stored: string]> = [
  ['maria.42', 'maria.42'],
  ['@Maria_K.01', 'maria_k.01'],
  ['  _ab.123456789 ', '_ab.123456789'],
  [`${'a'.repeat(32)}.10`, `${'a'.repeat(32)}.10`],
]

const REFUSED = [
  '+15551234567', '15551234567', '+1 (555) 123-4567', '555.1234567', '+49 151 23456789',
  '', 'maria', 'maria.', 'maria.1', 'maria.00', 'maria.012', '1maria.42', 'ma.42', `${'a'.repeat(33)}.10`,
  'maria k.42', 'maria@example.org', 'u:maria.42', '@@maria.42', 'maria.42\nx',
  '0b6f2c1e-1111-4222-8333-444455556666',
]

describe('a Signal username', () => {
  it.each(ACCEPTED)('%j is stored as %j, by the app and by the notifier', (typed, stored) => {
    expect(normalizeSignalUsername(typed)).toBe(stored)
    expect(SignalUsername.parse(typed)).toBe(stored)
  })

  it.each(REFUSED)('%j is refused, by the app and by the notifier', (typed) => {
    expect(normalizeSignalUsername(typed)).toBeNull()
    expect(signalUsernameSchema.safeParse(typed).success).toBe(false)
    expect(SignalUsername.safeParse(typed).success).toBe(false)
  })

  it('is one rule: the notifier, which is built on its own, holds the same pattern', () => {
    expect(NOTIFIER_PATTERN.source).toBe(SIGNAL_USERNAME_PATTERN.source)
    expect(NOTIFIER_PATTERN.flags).toBe(SIGNAL_USERNAME_PATTERN.flags)
  })
})

describe('what the API accepts on Signal', () => {
  const importOf = (identifier: string, channel: string) =>
    importSubscribersBodySchema.safeParse({ subscribers: [{ identifier, channel }] }).success
  const notifyOf = (identifier: string, channel: string) =>
    notifyContactsBodySchema.safeParse({ statusLabel: 's', recipients: [{ identifier, channel, message: 'm' }] }).success

  it('a subscriber import and a contact notification take a username there, and a number elsewhere', () => {
    for (const accepts of [importOf, notifyOf]) {
      expect(accepts('maria.42', 'signal')).toBe(true)
      expect(accepts('+15551234567', 'signal')).toBe(false)
      expect(accepts('+15551234567', 'sms')).toBe(true)
      expect(accepts('+15551234567', 'whatsapp')).toBe(true)
    }
  })

  it('a blast goes to a username or an account id, never a number', () => {
    expect(isSignalBlastRecipient('maria.42')).toBe(true)
    expect(isSignalBlastRecipient('0b6f2c1e-1111-4222-8333-444455556666')).toBe(true)
    expect(isSignalBlastRecipient('+15551234567')).toBe(false)
  })
})
