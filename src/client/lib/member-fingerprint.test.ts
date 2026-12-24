/**
 * #3971 — the member key fingerprint is one derivation on every platform. The packaged
 * desktop calls the crate over IPC (`apps/desktop/src/crypto.rs` asserts the same vector);
 * the Playwright build calls `tests/mocks/member-fingerprint-mock.ts`, which this pins to
 * the crate's committed vector so a test build can never show a number the app would not.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { memberKeyFingerprintMock } from '../../../tests/mocks/member-fingerprint-mock'
import { LABEL_MEMBER_KEY_FINGERPRINT } from '@shared/crypto-labels'

interface Fixture {
  label: string
  positives: Array<{ name: string; signingPubkey: string; fingerprint: string }>
  negatives: Array<{ name: string; signingPubkey: string; expect: string }>
}

const fixture: Fixture = JSON.parse(
  readFileSync(resolve(__dirname, '../../../packages/crypto/tests/fixtures/member-fingerprint.json'), 'utf8'),
)

describe('member key fingerprint vectors', () => {
  it('names the registered label', () => {
    expect(fixture.label).toBe(LABEL_MEMBER_KEY_FINGERPRINT)
  })

  it('gives every positive its fingerprint', () => {
    expect(fixture.positives).toHaveLength(4)
    for (const p of fixture.positives) {
      expect(memberKeyFingerprintMock(p.signingPubkey), p.name).toBe(p.fingerprint)
    }
  })

  it('refuses every negative with its closed code', () => {
    expect(fixture.negatives).toHaveLength(7)
    for (const n of fixture.negatives) {
      expect(() => memberKeyFingerprintMock(n.signingPubkey), n.name).toThrow(n.expect)
    }
  })
})
