/**
 * An arbitrary, per-run stand-in for a telephony provider credential. Generated
 * so that no credential-looking literal is committed for the secret scanner to
 * find; the prefix only says which field a value came from when a test fails.
 */
export function fixtureCredential(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`
}
