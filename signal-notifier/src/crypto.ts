import { createCipheriv, createDecipheriv, randomBytes, createHmac, hkdfSync } from 'node:crypto'
import labels from './crypto-labels.json'

const AES_KEY_SIZE = 32
const AES_IV_SIZE = 16
const AES_TAG_SIZE = 16

/** Derive the 32-byte key `label` names from a secret string, with HKDF-SHA256. */
export function deriveKey(secret: string, label: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, labels.HKDF_SALT, label, AES_KEY_SIZE))
}

/**
 * Hash an identifier into the opaque handle the app server stores: HMAC-SHA256 under a key
 * only this sidecar holds.
 *
 * A phone number has too little entropy for the key alone to be enough. The app server can
 * have a guessed number registered, and would recognize the hash that came back. So each
 * hash also covers a fresh nonce that is not kept: no two are alike, and one can only be
 * resolved by looking up its row.
 */
export function hashIdentifier(identifier: string, key: Buffer): string {
  return createHmac('sha256', key).update(randomBytes(32)).update(identifier, 'utf8').digest('hex')
}

/**
 * Encrypt a plaintext string using AES-256-GCM.
 * Returns base64-encoded ciphertext with IV and auth tag prepended.
 *
 * `identifierHash` names the row the ciphertext is for. It is authenticated (AAD), so a
 * ciphertext put in another row does not open there.
 */
export function encrypt(plaintext: string, key: Buffer, identifierHash: string): string {
  const iv = randomBytes(AES_IV_SIZE)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(identifierHash, 'utf8'))
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const combined = Buffer.concat([iv, tag, encrypted])
  return combined.toString('base64')
}

/**
 * Decrypt a base64-encoded ciphertext string using AES-256-GCM.
 * Returns the plaintext, or null if decryption fails or it was encrypted for another row.
 */
export function decrypt(ciphertext: string, key: Buffer, identifierHash: string): string | null {
  try {
    const data = Buffer.from(ciphertext, 'base64')
    if (data.length < AES_IV_SIZE + AES_TAG_SIZE) return null
    const iv = data.subarray(0, AES_IV_SIZE)
    const tag = data.subarray(AES_IV_SIZE, AES_IV_SIZE + AES_TAG_SIZE)
    const encrypted = data.subarray(AES_IV_SIZE + AES_TAG_SIZE)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(identifierHash, 'utf8'))
    decipher.setAuthTag(tag)
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
    return decrypted.toString('utf8')
  } catch {
    return null
  }
}
