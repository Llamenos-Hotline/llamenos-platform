/**
 * #2176: the fingerprint the database keeps of each server secret, and the drill compares.
 * Recomputed here with node's HMAC: a change of label or input makes every recorded one wrong.
 */
import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { CHECKED_SERVER_SECRETS, serverSecretFingerprint } from '../../lib/crypto'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))

const SECRET = '1a'.repeat(32)

describe('serverSecretFingerprint', () => {
  it('is HMAC-SHA256(secret, "llamenos:server-secret-check:v1:" || name)', () => {
    for (const name of CHECKED_SERVER_SECRETS) {
      const expected = createHmac('sha256', Buffer.from(SECRET, 'hex')).update(`llamenos:server-secret-check:v1:${name}`).digest('hex')
      expect(serverSecretFingerprint(name, SECRET)).toBe(expected)
    }
  })

  it('differs between secrets that share a value, so equal rows never say two secrets are equal', () => {
    expect(new Set(CHECKED_SERVER_SECRETS.map((name) => serverSecretFingerprint(name, SECRET))).size).toBe(CHECKED_SERVER_SECRETS.length)
  })
})
