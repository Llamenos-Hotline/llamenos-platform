import { describe, expect, test } from 'vitest'
import registry from '../../packages/protocol/crypto-labels.json'
import { deriveKey, encrypt, decrypt } from './crypto'
import labels from './crypto-labels.json'

describe('store crypto', () => {
  const secret = 'my-test-secret-for-signal-notifier'
  const key = deriveKey(secret, labels.LABEL_SIGNAL_NOTIFIER_STORE_KEY)
  const row = 'a'.repeat(64)

  test('deriveKey produces a 32-byte key', () => {
    const len = key.length
    expect(len).toBe(32)
  })

  test('encrypt + decrypt roundtrip', () => {
    const plaintext = '+15551234567'
    const ciphertext = encrypt(plaintext, key, row)
    expect(ciphertext).not.toBe(plaintext)
    expect(ciphertext.length).toBeGreaterThan(plaintext.length)

    const decrypted = decrypt(ciphertext, key, row)
    expect(decrypted).toBe(plaintext)
  })

  test('decrypt returns null for tampered ciphertext', () => {
    const plaintext = '+15551234567'
    const ciphertext = encrypt(plaintext, key, row)
    const tampered = ciphertext.slice(0, -4) + 'abcd'
    expect(decrypt(tampered, key, row)).toBeNull()
  })

  test('decrypt returns null for wrong key', () => {
    const plaintext = '+15551234567'
    const ciphertext = encrypt(plaintext, key, row)
    const wrongKey = deriveKey('wrong-secret', labels.LABEL_SIGNAL_NOTIFIER_STORE_KEY)
    expect(decrypt(ciphertext, wrongKey, row)).toBeNull()
  })

  test('decrypt returns null for a ciphertext that belongs to another row', () => {
    expect(decrypt(encrypt('+15551234567', key, row), key, 'b'.repeat(64))).toBeNull()
  })

  test('one secret gives a different key per label', () => {
    expect(deriveKey(secret, labels.LABEL_SIGNAL_NOTIFIER_HANDLE_KEY).equals(key)).toBe(false)
  })

  // The image is built from signal-notifier/ alone, so the labels it uses are a copy.
  test('every label is the registered one', () => {
    expect(Object.keys(labels)).not.toHaveLength(0)
    expect(registry.labels).toMatchObject(labels)
  })
})
