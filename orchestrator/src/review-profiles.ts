import { GRANT_EXCLUSION_EXCEPTIONS, SUPPLY_CHAIN_PATHS } from './config.js'
import { isGrantExcluded, matchesPath, type GrantException } from './fragments.js'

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
  /** Paths that NEVER select this row, even when `paths` matches them. The
   *  crypto row's basename families match at any depth, which also catches
   *  prose and tooling ABOUT crypto; this list keeps those out (#3866 N2). */
  exclude?: readonly string[]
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
 *
 * Written as DIRECTORY and BASENAME patterns, not a hand-picked file list
 * (#3866 gate F3): a basename pattern (no `/`) matches the file NAME at any
 * depth and a `*` glob matches within one segment (`matchesPath`), so a
 * sibling added tomorrow — a new `*-envelopes.ts`, another `*Readers.swift`,
 * a second `hub-chain` module — is covered without editing this table. The
 * old literal list missed files the plan named (the shared AAD/shape files,
 * the worker hub-keys/hub-chain/identity services and schema, the iOS
 * Keychain/identity/decryptor/reader services, the Android note envelopes,
 * the client hub-chain API); patterns close that whole class, not just the
 * instances. `crypto-review.test.ts` pins every file the plan names.
 *
 * The families are broad ON PURPOSE, but a basename matched at any depth
 * also catches prose and tooling ABOUT crypto — docs and site guides, the
 * crypto benchmark workflow, this reviewer's own definition, Ansible backup
 * playbooks, the fleet's identity modules, and UI that merely displays crypto
 * state. `CRYPTO_EXCLUDES` below keeps those out (#3866 gate N2): they are
 * not encryption-critical code, and each would spend a Fable slot and an
 * Opus review on an unrelated PR.
 */
const CRYPTO_PATHS: readonly string[] = [
  // Whole directories: the crate, the Android crypto module, and the protocol
  // wire formats. The schemas directory stays whole on purpose: every schema
  // defines or carries the E2EE shapes (HPKE envelopes, pubkeys, sealed
  // fields, sigchain links), so a narrower list would be a hand-maintained
  // copy of the protocol's crypto surface that drifts on each schema added —
  // the exact failure the pattern form exists to prevent. A basename narrow
  // is not available either: `notes`/`files`/`devices` would also select the
  // non-crypto `apps/worker/routes/notes.ts` and friends.
  'packages/crypto/',
  'packages/protocol/schemas/',
  'apps/android/app/src/main/java/org/llamenos/hotline/crypto/',
  // Basename families (matched at any depth). Lower- and upper-case spellings
  // are separate patterns because `matchesPath` is case-sensitive.
  '*crypto*',          // crypto.ts/.test, crypto.rs, crypto-labels, crypto-shapes, crypto-format(s), crypto-keys, file-crypto
  '*Crypto*',          // CryptoService.swift
  '*envelope*',        // envelope-aad, envelope-recipients, envelope-revocation-worker, admin-envelopes, puk-envelopes, role-envelopes
  '*Envelope*',        // NoteEnvelopes.kt
  '*recipient*',       // device-recipients, envelope-recipients, hpke-recipient, record-recipients, admin-recipient
  '*identity*',        // server-identity, agent-identity, identity.ts, user-identity
  '*Identity*',        // DeviceIdentityService.swift
  '*encryption*',      // encryption-keys, push-encryption
  '*signing-key*',     // revoked-signing-keys
  '*contact-hash*',    // messaging-contact-hash (+test)
  '*rewrap*',          // assignee-rewrap (+test)
  '*Readers*',         // RecordReaders.swift, HubAdminReaders.swift, ShiftFieldReaders.swift
  '*Decryptor*',       // WakePayloadDecryptor.swift
  '*Pubkey*',          // AccountPubkey.swift
  'hub-key',           // hub-key.ts, hub-keys.ts, hub-key-manager.ts (+test)
  'hub-chain',         // every hub-chain module: worker route/service/schema, client lib + api, mocks
  'HubChain',          // HubChainService.swift / .kt
  'sigchain',          // worker route/schema, protocol schema, sigchain-mock
  'puk',               // routes/puk.ts, puk-envelopes
  'provisioning',      // worker route, protocol schema, provisioning-mock
  'recovery-group',    // worker route/service, protocol schema
  'hpke',              // hpke-recipient, hpke-mock
  'shamir',            // shamir-mock (the crate's Shamir lives under packages/crypto/)
  'readers',           // apps/worker/lib/readers.ts
  'device-key',        // device-key-claims
  'sealed',            // sealed-shift-field
  'blind-index',       // blind-index-query (+test)
  'timing-safe',
  'key-manager',       // key-manager (+test)
  'backup',            // encrypted backup (+test)
  'panic-wipe',        // panic-wipe (+test)
  'Keychain',          // KeychainService.swift
  'WakeKey',           // WakeKeyService.swift
  // The one client file that routes every crypto IPC to Rust — a literal
  // because `platform` as a basename would also select platform-settings.
  'src/client/lib/platform.ts',
  // Key-boundary mocks, test-build only (#3866 gate F7 narrowed these from
  // the whole `tests/mocks/` directory so a ban/case-record mock-only PR no
  // longer selects crypto and spends a Fable slot). The Tauri IPC mock
  // mirrors the Rust CryptoState and holds key material in JS memory; the
  // vault/store/pin-lockout mocks keep the device-key and PIN state. The
  // hpke/shamir/sigchain/hub-chain/provisioning mocks are already covered by
  // the basename families above.
  'tauri-core',
  'tauri-store',
  'vault-storage',
  'pin-lockout',
]

/**
 * Never select crypto, even when a `CRYPTO_PATHS` family matches (#3866 gate
 * N2). Directory prefixes are rooted (`matchesPath`): `docs/` is the repo's
 * docs tree, not `apps/ios/docs/`. The basename entries are the two UI
 * lookalikes the families caught: Android's auto-backup configuration (not
 * the encrypted backup feature) and the hub-chain banners (UI that displays
 * chain state, not the chain itself). Every entry is pinned against the real
 * tracked tree in `crypto-review.test.ts` — a dead exclusion is a routing lie
 * in the other direction.
 */
const CRYPTO_EXCLUDES: readonly string[] = [
  'docs/',
  'site/',
  'orchestrator/',
  'tests/orchestrator/',
  'deploy/',
  '.github/',
  '.claude/',
  'scripts/',
  'backup_rules.xml',
  'HubChainBanner',
  'hub-chain-banner',
]

export const REVIEW_PROFILES: readonly ReviewProfileRow[] = [
  { agent: GENERAL_REVIEWER_AGENT, idPrefix: 'F', label: undefined, paths: [] },
  { agent: SECURITY_REVIEWER_AGENT, idPrefix: 'S', label: 'review:security', paths: SECURITY_PATHS },
  { agent: CRYPTO_SECURITY_REVIEWER_AGENT, idPrefix: 'C', label: 'review:crypto', paths: CRYPTO_PATHS, exclude: CRYPTO_EXCLUDES },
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
 *  paths) selects every diff; the supply-chain row honours its carve-outs,
 *  and the crypto row its `exclude` list (prose/tooling/UI about crypto). */
export function profileMatchedFiles(row: ReviewProfileRow, changedFiles: readonly string[]): string[] {
  if (row.paths.length === 0) return [...changedFiles]
  return changedFiles.filter((f) =>
    isGrantExcluded(f, row.paths, row.except ?? []) &&
    !(row.exclude ?? []).some((p) => matchesPath(f, p)))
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
