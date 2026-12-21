/**
 * Secret hygiene for every line of runner-derived text the orchestrator
 * prints (`verify.ts`'s job log above all): a PEM, a JWT and every GitHub
 * token form are redacted wherever they appear.
 */

const REDACTED = '[redacted]'

/**
 * The one GitHub-token shape, shared with `credential-scan.ts` and `identity.ts`
 * so the copies cannot drift (#3899): every short `gh*_` prefix and the
 * fine-grained `github_pat_` form. After a letter only a real prefix with a full
 * 36-character body counts; no trailing boundary, so `ghp_<36>_x` is caught whole.
 */
export const GITHUB_TOKEN_RE =
  /(?<![A-Za-z])gh[a-z]_[A-Za-z0-9_]{16,}|gh[oprsu]_[A-Za-z0-9]{36}[A-Za-z0-9_]*|github_pat_[A-Za-z0-9_]{16,}/g

/** Shortest literal this will substitute. A 1-3 character "secret" (an empty
 *  or truncated env value) would otherwise redact ordinary prose into
 *  unreadable noise, which is its own way of losing a diagnostic. */
const MIN_SCRUBBABLE_SECRET = 8

/**
 * Removes the three things that must never be printed: the PEM, the signed
 * JWT, and an installation token.
 *
 * Belt AND braces, deliberately. The literal pass handles the values this
 * process actually holds; the pattern pass catches a secret that arrived from
 * somewhere this call never had in a variable — most importantly a token
 * echoed back inside an API response body. Either pass alone has a gap, and a
 * scrubber with a gap is indistinguishable from no scrubber the one time it
 * matters.
 */
export function scrubSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const s of secrets) {
    if (s.length < MIN_SCRUBBABLE_SECRET) continue
    out = out.split(s).join(REDACTED)
    // The same secret after someone else flattened its newlines — the shape
    // a PEM arrives in once it has been through a one-line log formatter.
    const flat = s.replace(/\s+/g, ' ').trim()
    if (flat !== s && flat.length >= MIN_SCRUBBABLE_SECRET) out = out.split(flat).join(REDACTED)
  }
  return out
    // A whole PEM block, however it got into the string.
    .replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, REDACTED)
    // A PEM whose END marker was cut off by a length cap: everything from
    // the BEGIN marker onwards is key material, so none of it survives. This
    // is the shape the paired pattern above misses, and the one a truncated
    // error message actually produces.
    .replace(/-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*/, REDACTED)
    // Every GitHub token form, by the one shared shape (GITHUB_TOKEN_RE above).
    .replace(GITHUB_TOKEN_RE, REDACTED)
    // The pre-prefix installation-token form GitHub still emits in places.
    .replace(/\bv1\.[0-9a-f]{40}\b/g, REDACTED)
    // Any JWT: a base64url triplet whose header starts with the `{"` of JSON.
    .replace(/eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, REDACTED)
}
