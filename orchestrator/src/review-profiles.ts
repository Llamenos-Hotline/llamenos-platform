import { GRANT_EXCLUSION_EXCEPTIONS, SUPPLY_CHAIN_PATHS } from './config.js'
import { isGrantExcluded, type GrantException } from './fragments.js'

/**
 * The reviewer profiles (#3866) — ONE table that decides which reviews the
 * fleet review runs, what each contributes to the composed review, and which
 * label may ask for it. `decideReviewSet` (ci.ts) is a loop over this table
 * and nothing else: paths select, prose never does, and a `review:*` label
 * adds a profile only when the diff's paths agree (the crypto profile is
 * never added by label alone).
 *
 * Each row's `agent` is a definition in `.claude/agents/` resolved against
 * the trusted BASE checkout (specialist.ts); its `model:` line is its default
 * engine model. Routing upgrades exactly one profile — crypto — to Fable,
 * once, on the run that would otherwise approve, within the weekly ledger
 * (review-budget.ts).
 *
 * `idPrefix` prefixes the profile's findings in the ONE composed GitHub
 * review (review-findings.ts): general `F`, security `S`, supply-chain `SC`,
 * crypto `C`, and the Fable pass `CF`. The prefix replaces the old
 * `[reviewer]` tag, so a finding's ID names its profile without a second
 * annotation.
 */

export const GENERAL_REVIEWER_AGENT = 'general-reviewer'
export const SECURITY_REVIEWER_AGENT = 'security-reviewer'
export const CRYPTO_SECURITY_REVIEWER_AGENT = 'crypto-security-reviewer'
export const SUPPLY_CHAIN_REVIEWER_AGENT = 'supply-chain-reviewer'

/** The display name of the crypto profile's one Fable pass — the run that
 *  would otherwise approve, re-judged on the scarce model. Its findings are
 *  prefixed `CF`, distinct from the Opus crypto pass's `C`. */
export const FABLE_PASS_REVIEWER = 'crypto-security-reviewer (Fable)'

/** The model the routing upgrades the crypto profile to for its one final
 *  pass. Every other crypto run uses the definition's own default (Opus). */
export const FABLE_REVIEW_MODEL = 'claude-fable-5-2'

/** The model the budget guard falls back to when a Fable id arrives without
 *  a reserved weekly slot (`invokeVerifierEngine`, review.ts). */
export const FABLE_GUARD_MODEL = 'opus'

export interface ReviewProfileRow {
  agent: string
  idPrefix: string
  /** The `review:*` label that explicitly asks for this profile. The general
   *  reviewer has none — it always runs, and no label can add or remove it. */
  label: string | undefined
  /** Path patterns, matched with `matchesPath` against every changed file
   *  (both sides of a rename — `ciChangedFiles` lists them). EMPTY means
   *  "always": the general reviewer. */
  paths: readonly string[]
  /** Carve-outs from `paths` (the supply-chain test sources, #3213). */
  except?: readonly GrantException[]
}

/**
 * Security: authn/authz, permission checks, input validation, injection,
 * secrets handling, data exposure. The auth, session and WebAuthn paths that
 * used to route to the crypto reviewer live here now (#3866): they are
 * application security, not encryption-critical code.
 */
const SECURITY_PATHS: readonly string[] = [
  'apps/worker/middleware/',
  'apps/worker/lib/auth.ts',
  'apps/worker/lib/auth.test.ts',
  'apps/worker/lib/webauthn.ts',
  'apps/worker/lib/session-renewal.ts',
  'apps/worker/lib/device-eviction.ts',
  'apps/worker/lib/permission-audit.ts',
  'apps/worker/lib/hub-default-role.ts',
  'apps/worker/routes/auth.ts',
  'apps/worker/routes/sessions.ts',
  'apps/worker/routes/webauthn.ts',
  'apps/worker/routes/devices.ts',
  'apps/worker/routes/invites.ts',
  'apps/worker/routes/invite-page.ts',
  'packages/shared/permissions.ts',
  'src/client/lib/auth.tsx',
  'src/client/lib/auth.test.tsx',
  'src/client/lib/webauthn.ts',
  'src/client/lib/hub-permissions.ts',
  'src/client/lib/role-vocabulary.ts',
  'src/client/lib/invite-code.ts',
  'src/client/lib/invite-code.test.ts',
  'src/client/lib/use-invite-deep-link.ts',
  'src/client/lib/device-registration.ts',
  'src/client/lib/device-registration.test.ts',
  // Deanonymization surfaces: caller phone numbers and contact resolution.
  'sip-bridge/',
  'signal-notifier/',
]

/**
 * Crypto: encryption-critical only — the crate, the protocol schemas, the
 * label/shape/AAD files, and key, identity and sigchain code, including the
 * hub-key, hub-chain, PUK, provisioning, reader and recipient files on the
 * worker and the clients. Auth/session/WebAuthn paths are NOT here: they
 * moved to the security profile.
 */
const CRYPTO_PATHS: readonly string[] = [
  'packages/crypto/',
  'packages/protocol/schemas/',
  'packages/protocol/crypto-labels.json',
  'packages/shared/crypto-labels.ts',
  'apps/worker/lib/crypto.ts',
  'apps/worker/lib/crypto.test.ts',
  'apps/worker/lib/encryption-keys.ts',
  'apps/worker/lib/push-encryption.ts',
  'apps/worker/lib/server-identity.ts',
  'apps/worker/lib/agent-identity.ts',
  'apps/worker/lib/timing-safe.ts',
  'apps/worker/lib/blind-index-query.ts',
  'apps/worker/lib/blind-index-query.test.ts',
  'apps/worker/lib/messaging-contact-hash.ts',
  'apps/worker/lib/messaging-contact-hash.test.ts',
  'apps/worker/lib/hub-key.ts',
  'apps/worker/lib/readers.ts',
  'apps/worker/lib/device-key-claims.ts',
  'apps/worker/lib/device-recipients.ts',
  'apps/worker/lib/envelope-recipients.ts',
  'apps/worker/lib/hpke-recipient.ts',
  'apps/worker/lib/admin-envelopes.ts',
  'apps/worker/lib/sealed-shift-field.ts',
  'apps/worker/routes/sigchain.ts',
  'apps/worker/routes/puk.ts',
  'apps/worker/routes/hub-chain.ts',
  'apps/worker/routes/provisioning.ts',
  'apps/worker/routes/recovery-group.ts',
  'apps/worker/routes/identity.ts',
  'apps/worker/db/schema/sigchain.ts',
  'apps/worker/services/crypto-keys.ts',
  'src/client/lib/platform.ts',
  'src/client/lib/hub-key-manager.ts',
  'src/client/lib/hub-key-manager.test.ts',
  'src/client/lib/hub-chain.ts',
  'src/client/lib/hub-chain.test.ts',
  'src/client/lib/user-identity.ts',
  'src/client/lib/user-identity.test.ts',
  'src/client/lib/key-manager.ts',
  'src/client/lib/key-manager.test.ts',
  'src/client/lib/record-recipients.ts',
  'src/client/lib/admin-recipient.ts',
  'src/client/lib/assignee-rewrap.ts',
  'src/client/lib/assignee-rewrap.test.ts',
  'src/client/lib/file-crypto.ts',
  'src/client/lib/file-crypto.test.ts',
  'src/client/lib/backup.ts',
  'src/client/lib/backup.test.ts',
  'src/client/lib/panic-wipe.ts',
  'src/client/lib/panic-wipe.test.ts',
  'apps/desktop/src/crypto.rs',
  'apps/ios/Sources/Services/CryptoService.swift',
  'apps/ios/Sources/Services/HubChainService.swift',
  'apps/ios/Sources/Services/RecordReaders.swift',
  'apps/android/app/src/main/java/org/llamenos/hotline/crypto/',
  'apps/android/app/src/main/java/org/llamenos/hotline/hub/HubChainService.kt',
  // The Tauri IPC mock mirrors the Rust CryptoState and holds key material
  // in JS memory — a key-boundary surface, test-build only.
  'tests/mocks/',
]

export const REVIEW_PROFILES: readonly ReviewProfileRow[] = [
  { agent: GENERAL_REVIEWER_AGENT, idPrefix: 'F', label: undefined, paths: [] },
  { agent: SECURITY_REVIEWER_AGENT, idPrefix: 'S', label: 'review:security', paths: SECURITY_PATHS },
  { agent: CRYPTO_SECURITY_REVIEWER_AGENT, idPrefix: 'C', label: 'review:crypto', paths: CRYPTO_PATHS },
  {
    agent: SUPPLY_CHAIN_REVIEWER_AGENT, idPrefix: 'SC', label: 'review:supply-chain',
    // The same list fleet/verify names (config.ts), carve-outs included.
    paths: SUPPLY_CHAIN_PATHS, except: GRANT_EXCLUSION_EXCEPTIONS,
  },
]

export function profileRowFor(agent: string): ReviewProfileRow | undefined {
  return REVIEW_PROFILES.find((r) => r.agent === agent)
}

/** The row a `review:*` label names, or `undefined` for any other label.
 *  An unknown `review:*` label is a REFUSAL in `decideReviewSet`, never a
 *  silent skip — the caller distinguishes "not a review label" from "a review
 *  label nobody defines" by the prefix. */
export function profileRowForLabel(label: string): ReviewProfileRow | undefined {
  return REVIEW_PROFILES.find((r) => r.label === label)
}

export const REVIEW_LABEL_PREFIX = 'review:'

/** The changed files a row's paths select. The general reviewer (empty
 *  paths) selects every diff; the supply-chain row honours its carve-outs. */
export function profileMatchedFiles(row: ReviewProfileRow, changedFiles: readonly string[]): string[] {
  if (row.paths.length === 0) return [...changedFiles]
  return changedFiles.filter((f) => isGrantExcluded(f, row.paths, row.except ?? []))
}

/** The finding-ID prefix for a reviewer's display name in the composed
 *  review: the general reviewer (`general`, ci.ts) and its profile share `F`,
 *  the Fable pass is `CF`, and every other name resolves through the table.
 *  An unknown name keeps `F` — the composed set only ever contains table
 *  agents, the general reviewer and the Fable pass. */
export function reviewIdPrefix(reviewer: string): string {
  if (reviewer === FABLE_PASS_REVIEWER) return 'CF'
  if (reviewer === 'general' || reviewer === GENERAL_REVIEWER_AGENT) return 'F'
  return profileRowFor(reviewer)?.idPrefix ?? 'F'
}
