import { serverOpen, serverSeal, type ServerSealPurpose } from '@llamenos/crypto/ffi'
import { hexToBytes, bytesToHex, utf8ToBytes } from '@shared/encoding'

/** The seal purposes a stored credential object may carry. */
export type CredentialPurpose = Extract<
  ServerSealPurpose,
  'provider-credential' | 'messaging-secrets' | 'provider-registration'
>

/** Where a sealed credential object lives: its purpose and the id of the record that holds it. */
export interface CredentialSeal {
  purpose: CredentialPurpose
  recordId: string
}

/** The record id of a telephony provider's credentials: its hub, or the platform's own. */
export function providerCredentialSeal(hubId: string | null | undefined): CredentialSeal {
  return { purpose: 'provider-credential', recordId: hubId ?? 'platform' }
}

/**
 * Encrypt credentials for at-rest storage with the crate's server seal under
 * SERVER_KEK, bound to the record they belong to. Returns hex ciphertext.
 */
export function encryptCredentials(
  creds: Record<string, unknown>,
  seal: CredentialSeal,
  serverKek: string,
): string {
  const plaintext = utf8ToBytes(JSON.stringify(creds))
  return bytesToHex(serverSeal(seal.purpose, seal.recordId, hexToBytes(serverKek), plaintext))
}

/**
 * Decrypt credentials from at-rest storage. Inverse of encryptCredentials;
 * throws if the value belongs to another record or purpose.
 */
export function decryptCredentials(
  encrypted: string,
  seal: CredentialSeal,
  serverKek: string,
): Record<string, unknown> {
  const plaintext = serverOpen(seal.purpose, seal.recordId, hexToBytes(serverKek), hexToBytes(encrypted))
  return JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>
}
