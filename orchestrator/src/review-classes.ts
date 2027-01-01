import { supplyChainFiles } from './config.js'
import { matchesPath } from './fragments.js'
import { HIGH_IMPACT_PATHS } from './impact.js'
import { trustAnchorFinding } from './write-gate.js'

/**
 * The review classes a PR needs (#4171): `crypto`, `security`, `supply-chain`.
 * They decide ONE thing: whether a passing advisory review may approve. A PR
 * in any class is approved by the release-engineering gate review, never by
 * the advisory loop, so a PASS there is submitted as a comment-only review.
 *
 * Classes come from the PATHS the PR changes at the reviewed head. The PR body's
 * `## Review classes` section is read too, but only to ADD a class: its author
 * controls it, so it may make the review more cautious and never less.
 */

export const REVIEW_CLASSES = ['crypto', 'security', 'supply-chain'] as const
export type ReviewClass = (typeof REVIEW_CLASSES)[number]

/**
 * Security: authn/authz, permission checks, input validation, injection,
 * secrets handling, data exposure. The auth, session and WebAuthn paths are
 * application security, not encryption-critical code.
 *
 * This list decides whether the fleet may APPROVE, not which specialist runs,
 * so an omission is the unsafe direction: a named-file list goes stale the day
 * a file is added. It is therefore directory and basename FAMILIES — the whole
 * worker server tree, the clients' service layers, and any file named for auth,
 * permissions, sessions, invites, secrets or tokens at any depth — plus the
 * named files and client code below. `SENSITIVE_WORDS` adds the key, chain,
 * pinning, transport-trust, wipe and lock families in every spelling. The
 * trust-anchor files, the trust snapshot and every `HIGH_IMPACT_PATHS` file are
 * here too. guards.test.ts holds all of it to the real tree (`git ls-files`).
 */
const SECURITY_PATHS: readonly string[] = [
  // The worker's whole server tree, root files included: every route, service
  // and lib decides who may see or change what, and validates what the network
  // sends it. The desktop shell holds the Tauri capabilities, vault and
  // certificate pinning.
  'apps/worker/',
  'apps/desktop/',
  'drizzle/',
  // Types, permissions and encodings every side trusts, and the codegen that
  // writes the crypto labels and wire types into all three clients.
  'packages/shared/',
  'packages/protocol/tools/',
  // Hashes the contact the Signal sidecar resolves.
  'signal-notification',
  // The gate scripts and the orchestrator's own tests: a PR that weakens the
  // check judging it must never be approved by the loop it feeds.
  'scripts/',
  // The iOS release gate for privacy manifests, permission prompts and the version.
  'apps/ios/scripts/release-readiness.py',
  'tests/orchestrator/',
  '.github/',
  // The root configs the test runners, linters, type checker and bundler load:
  // what they include or skip decides what a green check means.
  '/lefthook.', '/vitest.', '/vite.config.', '/playwright.', '/eslint.config.', '/tsconfig', '/drizzle.config.',
  // The clients' service layers, whole: key custody, chains, pinning, the
  // transport, wipe and the offline stores live here, often in files named for
  // something else (`ApiService.kt` builds the certificate pinner).
  'src/client/lib/',
  'src/client/main.tsx',
  'src/client/routes/__root.tsx',
  'apps/ios/Sources/App/',
  'apps/ios/Sources/Services/',
  'apps/ios/Sources/ViewModels/',
  'apps/ios/Sources/Models/',
  'apps/ios/NotificationService/',
  'apps/ios/project.yml',
  'apps/android/app/src/main/java/org/llamenos/core/',
  'apps/android/app/src/main/java/org/llamenos/hotline/*.kt',
  'apps/android/app/src/main/java/org/llamenos/hotline/api/',
  'apps/android/app/src/main/java/org/llamenos/hotline/di/',
  'apps/android/app/src/main/java/org/llamenos/hotline/hub/',
  'apps/android/app/src/main/java/org/llamenos/hotline/logging/',
  'apps/android/app/src/main/java/org/llamenos/hotline/model/',
  'apps/android/app/src/main/java/org/llamenos/hotline/service/',
  'apps/android/app/src/main/java/org/llamenos/hotline/ui/*.kt',
  '*ViewModel*',
  // The screens that run key rotations and admit members to a hub's chain.
  'admin-job-runner', 'pending-members', 'PendingMembers',
  // Platform trust and permission declarations, in every source set.
  'AndroidManifest.xml', 'network_security_config', 'proguard-rules',
  '*.plist', '*.entitlements',
  // Basename families, at any depth. `matchesPath` is case-sensitive, so the
  // PascalCase spellings Swift and Kotlin use are separate patterns.
  '*auth*', '*Auth*',
  '*permission*', '*Permission*',
  '*webauthn*', '*WebAuthn*',
  '*session*', '*Session*',
  '*invite*', '*Invite*',
  '*secret*', '*Secret*',
  '*token*', '*Token*',
  '*password*', '*Password*',
  'trust.snapshot.json',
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
 * worker and the clients.
 *
 * Written as DIRECTORY and BASENAME patterns, not a hand-picked file list: a
 * basename pattern (no `/`) matches the file NAME at any depth and a `*` glob
 * matches within one segment (`matchesPath`), so a sibling added tomorrow is
 * covered without editing this table. The families are broad ON PURPOSE, but a
 * basename matched at any depth also catches prose and tooling ABOUT crypto,
 * which `CRYPTO_EXCLUDES` keeps out.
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
 * Never select crypto, even when a `CRYPTO_PATHS` family matches. Directory
 * prefixes are rooted (`matchesPath`): `docs/` is the repo's docs tree, not
 * `apps/ios/docs/`. The basename entries are the two UI lookalikes the families
 * catch: Android's auto-backup configuration (not the encrypted backup
 * feature) and the hub-chain banners (UI that displays chain state, not the
 * chain itself).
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

/**
 * Families matched by WORD, in any path segment and any spelling: a name is
 * split at separators and case changes, so `group-keys.ts`, `GroupKeysService.kt`
 * and `group_keys.rs` all carry the word `keys`. Whole words, because the short
 * ones hide inside ordinary names (`pin` in `mapping`, `lock` in `block`,
 * `key` in `keyboard`).
 *
 * A match puts the file in the security class unless it is already in crypto:
 * either one withholds the approval.
 */
const SENSITIVE_WORDS: readonly RegExp[] = [
  // Keys and the chains that authorise them.
  /^(?:re|un)?key(?:s|ed|ing|ring|rings|chain|store|pair|pairs)?$/,
  /^passkeys?$/,
  /^(?:sig)?chains?$/,
  /^(?:en|de)?crypt(?:o|s|ed|or|ion|ing)?$/,
  /^(?:un)?seal(?:s|ed|ing)?$/,
  /^(?:sign|signer|signing|signature|signatures|signed)$/,
  /^(?:fingerprints?|nonces?|vaults?|backups?|recovery|readers?|recipients?|puk|hpke|sframe|shamir)$/,
  // Pinning and transport trust.
  /^pin(?:s|ned|ner|ning)?$/,
  /^cert(?:s|ificate|ificates)?$/,
  /^(?:tls|ssl|dtls|srtp|trust|trusted|relay|deeplink)$/,
  // Wipe, erasure and local access.
  /^wip(?:e|es|ed|er|ing)$/,
  /^eras(?:e|er|ure)$/,
  /^(?:panic|duress|emergency|biometrics?|keyguard)$/,
  /^(?:un|auto)?lock(?:s|ed|er|out|down)?$/,
  /^(?:login|logout|signin|signout)$/,
  /^(?:security|privacy|clipboard|sanitize|sanitizer|redact|redacted)$/,
  // Who may do what, and from which device.
  /^(?:access|roles?|devices?|revoke[ds]?|revocations?|settings)$/,
]

/** The words of one path, lower case: split at separators and at case changes
 *  (`PINUnlockView` is pin, unlock, view). */
export function pathWords(file: string): string[] {
  return file
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0)
    .map((w) => w.toLowerCase())
}

const hasSensitiveWord = (file: string): boolean =>
  pathWords(file).some((w) => SENSITIVE_WORDS.some((r) => r.test(w)))

/** The same match `classifyImpact` uses: a rooted prefix, or the path nested anywhere. */
const isHighImpact = (file: string): boolean =>
  HIGH_IMPACT_PATHS.some((p) => file.startsWith(p) || file.includes(`/${p}`))

const matched = (files: readonly string[], paths: readonly string[], excludes: readonly string[] = []): boolean =>
  files.some((f) => paths.some((p) => matchesPath(f, p)) && !excludes.some((p) => matchesPath(f, p)))

/** The classes the changed FILES put the PR in. Pure, and the only source of a class that
 *  can be trusted: the author controls everything else. */
export function classesFromFiles(changedFiles: readonly string[]): ReviewClass[] {
  const classes = new Set(changedFiles.flatMap(classesOfFile))
  return REVIEW_CLASSES.filter((c) => classes.has(c))
}

function classesOfFile(file: string): ReviewClass[] {
  const out: ReviewClass[] = []
  if (matched([file], CRYPTO_PATHS, CRYPTO_EXCLUDES)) out.push('crypto')
  // A trust-anchor file is what a shipped client trusts: never fleet-approved.
  if (matched([file], SECURITY_PATHS) || trustAnchorFinding(file) !== undefined) out.push('security')
  if (supplyChainFiles([file]).length > 0) out.push('supply-chain')
  // The two catch-alls only ever turn "no class" into one: a file that already
  // has a class is already withheld from approval.
  if (out.length === 0 && (hasSensitiveWord(file) || isHighImpact(file))) out.push('security')
  return out
}

/**
 * The classes the PR body's `## Review classes` section names. A class is read
 * from the section's text wherever it appears (`crypto: …`, `- supply-chain`),
 * so a negation ("not security") still adds the class: this can only make a
 * review more cautious.
 */
export function classesFromBody(body: string): ReviewClass[] {
  const lines = body.split(/\r?\n/)
  const start = lines.findIndex((l) => /^\s{0,3}#{1,6}\s+review classes\s*:?\s*$/i.test(l))
  if (start < 0) return []
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^\s{0,3}#{1,6}\s+\S/.test(l))
  const section = (end < 0 ? rest : rest.slice(0, end)).join('\n').toLowerCase()
  return REVIEW_CLASSES.filter((c) => new RegExp(`(?<![\\w-])${c}(?![\\w-])`).test(section))
}

/** The PR's classes: its files' classes, plus any the body adds. Never fewer than the files'. */
export function reviewClasses(changedFiles: readonly string[], prBody: string): ReviewClass[] {
  const fromFiles = classesFromFiles(changedFiles)
  const fromBody = classesFromBody(prBody)
  return REVIEW_CLASSES.filter((c) => fromFiles.includes(c) || fromBody.includes(c))
}
