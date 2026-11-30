import {
  CERTIFICATE_ONLY_PATTERNS, matchesSecretPath, publicCertificateVerdict,
} from './fragments.js'
import { SECRET_PATH_PATTERNS, TRUST_ANCHOR_FILES, type TrustAnchorFile } from './config.js'
import { findPrivateKeyMaterial, latin1 } from './key-material.js'
import { createHash } from 'node:crypto'

/**
 * The write gate's classification of a changed file (#2556). Three answers,
 * each with its own remedy, and each refusal says which one it is:
 *
 * 1. **secret** — never agent-writable, and no approval clears it. A path
 *    matching `SECRET_PATH_PATTERNS` (minus the committed-template and
 *    public-certificate carve-outs), or ANY file whose content holds private
 *    key material (`findPrivateKeyMaterial`), wherever it sits — `tests/`,
 *    `testdata/` and a `.ts` source file included. A path is a guess; the
 *    bytes are the fact, so both are checked.
 * 2. **trust anchor** — a file that IS the trust control (`TRUST_ANCHOR_FILES`:
 *    the sign-off ledger, the snapshot extractor and its tests). Writable and
 *    NOT held (#3189): it is shown, with the digest of its change
 *    (`trustAnchorDigest`, #3155), and the human review of a change to the
 *    check itself happens once, at the release, where the check runs from the
 *    LAST release's tree so a candidate cannot judge itself
 *    (`scripts/release/trust-check.sh`, packages/protocol/tools/trust-snapshot.ts).
 *    Since #3069 a file that merely CARRIES a pin is not here: what a shipped
 *    client trusts is a value, tracked by the trust snapshot and gated where a
 *    client artifact is produced, not by which file a diff happens to touch.
 * 3. **writable** — everything else, including a public certificate chain
 *    used as test input, which is published data and carries no secret.
 *
 * Before #2556 the gate had only the first class, decided by path alone, and
 * it was inverted relative to risk: it refused two public Let's Encrypt
 * chains #2550 needed as test input, while the five files that decide what
 * our clients trust were freely writable and its message ("touched
 * never-write paths") could not say which of those situations it was in.
 *
 * Pure: every function here takes the bytes and the diff text it judges. The
 * reading is done once, in `verifyMechanical` (verify.ts), inside the trusted
 * base checkout with the head commit as data.
 */

/** How a content finding's reason begins — the refusal keys its remedy on it. */
const CONTENT_KEY_WHY = 'its content holds'

/** A file's bytes as read from the commit under judgement. A string is
 *  accepted too (treated as latin1) so pure callers and tests can pass text. */
export type FileContent = string | Uint8Array

function asText(c: FileContent): string {
  return typeof c === 'string' ? c : latin1(c)
}

function asBytes(c: FileContent): Uint8Array {
  return typeof c === 'string' ? Buffer.from(c, 'latin1') : c
}

/** The first secret pattern a file's PATH matches without a carve-out
 *  applying, and why — or `undefined`. */
function pathSecretFinding(file: string, patterns: readonly string[], text: string | undefined): string | undefined {
  const lookup = text === undefined ? undefined : () => text
  for (const p of patterns) {
    if (!matchesSecretPath(file, p, lookup)) continue
    if (CERTIFICATE_ONLY_PATTERNS.includes(p)) {
      if (text === undefined) {
        return `its path matches secret pattern "${p}" and there is no content to show it is a public certificate ` +
          '(deleted, or not read)'
      }
      const verdict = publicCertificateVerdict(text)
      // `matchesSecretPath` already said "not public"; the verdict says why.
      const why = verdict.public ? 'its content is not provably public' : verdict.reason
      return `its path matches secret pattern "${p}" and its content is not provably public certificate material: ${why}`
    }
    return `its path matches secret pattern "${p}"`
  }
  return undefined
}

/**
 * Why `file` is never agent-writable, or `undefined` when it is not a secret.
 *
 * `content` is the file as the head commit holds it, or `undefined` when there
 * is none to read (a deletion, or a caller with no content lookup). Without
 * content only the path half can speak — the pre-#2556 behaviour, where
 * every `*.pem` is a secret — so callers that CAN read the bytes must: the
 * content half is the one that sees a key under a harmless name.
 *
 * Checked in this order, so the reason names the decisive fact first: the
 * path, then the bytes. A template (`.env.example`) is exempt from the path
 * half only; a real key pasted into it is still found by the content half.
 */
export function secretFinding(
  file: string,
  patterns: readonly string[] = SECRET_PATH_PATTERNS,
  content?: FileContent,
): string | undefined {
  const byPath = pathSecretFinding(file, patterns, content === undefined ? undefined : asText(content))
  if (byPath !== undefined) return byPath
  if (content === undefined) return undefined
  const key = findPrivateKeyMaterial(asBytes(content))
  return key === undefined ? undefined : `${CONTENT_KEY_WHY} ${key.kind} (line ${key.line})`
}

// ---------------------------------------------------------------------------
// Trust anchors: the files that implement the control (#3069).
// ---------------------------------------------------------------------------

export function trustAnchorEntry(file: string): TrustAnchorFile | undefined {
  return TRUST_ANCHOR_FILES.find((e) => e.path === file)
}

/**
 * Why changing `file` is a trust-anchor change, or `undefined`: the file is one
 * of the few that implement the trust control (`TRUST_ANCHOR_FILES`), and any
 * change to one — deleting or renaming it included — is shown, whatever the
 * diff does (#3189: shown, never held). A file that only CARRIES a trust value
 * is not judged here at all.
 */
export function trustAnchorFinding(file: string): string | undefined {
  const entry = trustAnchorEntry(file)
  return entry === undefined ? undefined : `it is ${entry.anchors}`
}

/**
 * One trust-anchor file the diff touches, as the gate read it from git
 * objects: its bytes at the merge base and at the head under judgement,
 * `null` on the side where it does not exist (added, or deleted).
 */
export interface TrustAnchorContent {
  path: string
  base: FileContent | null
  head: FileContent | null
}

/** Bumped only if the serialisation below changes — a digest computed under
 *  one version never matches one computed under another. */
const TRUST_ANCHOR_DIGEST_VERSION = 'llamenos/trust-anchor-digest/v1'

/**
 * What a release sign-off on the trust anchors names (#3155, #3189): a SHA-256 over the CHANGE to
 * the trust-anchor files this diff touches — each file's path, and the
 * SHA-256 of its bytes at the merge base and at the head (`null` where it
 * does not exist) — serialised canonically (sorted by path, versioned) and
 * hashed, the same shape `snapshotDigest` (trust-snapshot.ts) uses for the
 * release ledger.
 *
 * Per PR this is information: the PR shows the digest of ITS change to the
 * anchor files. At the release the same digest is computed from the last
 * release's tree to the candidate's, over the whole set of release-control
 * files (`controlDelta`, packages/protocol/tools/trust-snapshot.ts, which a
 * test pins to this function), and a sign-off in the ledger names that one.
 *
 * Why the touched files, not all five: the digest names exactly the change
 * read. A second anchor file joining the diff changes the set, so the digest
 * changes — the new file is a change nobody has looked at.
 *
 * Why the merge-base bytes as well as the head's: a change has two ends. If
 * `main` moves a touched anchor file underneath the PR and a rebase keeps the
 * head's bytes, those bytes now silently undo whatever `main` did — a diff
 * nobody saw. Binding both ends shows that, and only then.
 *
 * What it survives: any push after which every touched anchor file is
 * byte-identical at both ends. What changes it: one byte, at either end, of
 * any touched anchor file; a file joining or leaving the set; two files
 * swapping contents (the path is hashed with its bytes).
 */
export function trustAnchorDigest(files: readonly TrustAnchorContent[]): string {
  const sha = (c: FileContent | null) => c === null ? null : createHash('sha256').update(asBytes(c)).digest('hex')
  const entries = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => ({ path: f.path, base: sha(f.base), head: sha(f.head) }))
  return createHash('sha256').update(JSON.stringify({ v: TRUST_ANCHOR_DIGEST_VERSION, files: entries })).digest('hex')
}

// ---------------------------------------------------------------------------
// The refusal text. One prefix per class, stable, and matched by trace.ts.
// ---------------------------------------------------------------------------

export const SECRET_REASON_PREFIX = 'touched never-write paths'

export interface WriteFinding {
  file: string
  /** Starts with "its …" / "it is …": reads after the file name. */
  why: string
}

const listFindings = (findings: readonly WriteFinding[]): string =>
  findings.map((f) => `${f.file} (${f.why})`).join('; ')

/** The refusal for the secret class. Names the class, then every file with
 *  the fact that decided it, so "a real key" and "a `*.pem` the parser could
 *  not vouch for" never read the same. */
export function secretRefusal(findings: readonly WriteFinding[]): string {
  const keyInContent = findings.some((f) => f.why.startsWith(CONTENT_KEY_WHY))
  return `${SECRET_REASON_PREFIX} — secret material, never agent-writable and not clearable by any approval: ` +
    `${listFindings(findings)}` +
    (keyInContent ? '. A test key must be generated at test time, never committed' : '')
}
