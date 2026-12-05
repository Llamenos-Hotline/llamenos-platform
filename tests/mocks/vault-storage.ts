/**
 * Where the Tauri IPC mock (tests/mocks/tauri-core.ts) keeps the records the
 * real app seals into its OS-keystore vault (apps/desktop/src/keystore.rs).
 *
 * Shared so a step that seeds or inspects a persisted device key, the
 * runner-side resets in tests/helpers.ts and the browser-side mock cannot drift
 * apart. Records are plain JSON here: the mock has no keystore to seal under.
 */

const VAULT_PREFIX = '__TEST_MOCK_VAULT__:'

/** The record the vault keeps the passphrase-encrypted device key under. */
export const MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY = `${VAULT_PREFIX}llamenos-encrypted-device-keys`

/** The records the real vault accepts (`ALLOWED_RECORDS` in keystore.rs). */
export const MOCK_VAULT_RECORDS = [
  'llamenos-encrypted-device-keys',
  'llamenos-verified-sigchain-head',
  'llamenos-verified-hub-chain-anchors',
] as const

export function mockVaultStorageKey(name: string): string {
  return `${VAULT_PREFIX}${name}`
}

/**
 * `window[MOCK_KEYSTORE_UNAVAILABLE_FLAG] = true`, set by an init script before
 * the app loads, makes the mock behave as an OS with no keystore: the vault
 * refuses to read, write or unlock, and `keystore_status` reports it.
 */
export const MOCK_KEYSTORE_UNAVAILABLE_FLAG = '__TEST_KEYSTORE_UNAVAILABLE__'
