/**
 * Where the Tauri IPC mock (tests/mocks/tauri-core.ts) keeps the records the
 * real app keeps in its device-key vault (apps/desktop/src/vault.rs).
 *
 * Shared so a step that seeds or inspects a persisted device key, the
 * runner-side resets in tests/helpers.ts and the browser-side mock cannot drift
 * apart. Records are plain JSON, as they are in the real vault file.
 */

const VAULT_PREFIX = '__TEST_MOCK_VAULT__:'

/**
 * Where the passphrase-encrypted device key blob sits (`DEVICE_KEYS_RECORD` in
 * vault.rs). Only the mock's own command handlers reach it, as only Rust does:
 * it is not one of {@link MOCK_VAULT_RECORDS}. A test reads or writes this key
 * as the disk.
 */
export const MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY = `${VAULT_PREFIX}llamenos-encrypted-device-keys`

/**
 * The records the webview may read and write (`ALLOWED_RECORDS` in vault.rs),
 * and nothing else: src/client/lib/vault-records.test.ts pins the two lists equal.
 */
export const MOCK_VAULT_RECORDS = [
  'llamenos-verified-sigchain-head',
  'llamenos-verified-hub-chain-anchors',
  'llamenos-verified-hub-chain-links',
  'llamenos-group-key-grant-outbox',
  'llamenos-erasure-revoked',
] as const

export function mockVaultStorageKey(name: string): string {
  return `${VAULT_PREFIX}${name}`
}
