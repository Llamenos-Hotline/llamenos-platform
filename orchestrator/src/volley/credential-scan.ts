/**
 * The poster's last check before anything leaves for GitHub: a harness that
 * read a credential (its own model login, or one planted in the PR) could put
 * it in its result, and the poster would publish it on a public PR. Every
 * request body is scanned for credential-shaped strings and for the exact
 * login values the volley holds at that moment; a hit refuses the post.
 *
 * It is a backstop, not the boundary: claude's file tools are denied the job
 * HOME (claude-lockdown.json) and kimi is refused because its Read reaches
 * its token store (harness.ts). A deliberately encoded or split token is not
 * caught.
 */

/** A shape that is a credential wherever it appears. */
const SHAPES: readonly (readonly [string, RegExp])[] = [
  ['an Anthropic key or OAuth token', /sk-ant-[A-Za-z0-9_-]{16,}/],
  ['a GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ['a Stripe key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/],
  ['an OpenAI key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['a Slack token', /\bxox[abpors]-[A-Za-z0-9-]{20,}/],
  ['an AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
]

/** A long, mixed-class run right after a word that names a secret. */
const NAMED_SECRET = /(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?["'`\s]{0,3}[:=]\s*["'`]?([A-Za-z0-9+/_=.-]{24,})/gi

/** Bits per character: random tokens sit near log2 of their alphabet; prose and shas well below a mixed alphabet's. */
function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length)
  return h
}

/** Upper, lower and digits all present: a hex sha or a word is not. */
const mixedClass = (s: string): boolean => /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s)

/** Exact values shorter than this are not matched (too likely to collide with ordinary text). */
export const MIN_EXACT_SECRET = 16

/**
 * `text` with what the poster's escaping and JSON encoding put between a
 * token's characters taken out: backslashes (JSON and Markdown escapes),
 * zero-width characters (mention and fence neutralising) and the HTML
 * entities `escapeMarkdown` writes.
 */
export function normaliseForScan(text: string): string {
  return text.replace(/\\u200[b-d]|\\u2060|\\ufeff/gi, '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/\\/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/**
 * Why `text` must not be posted, or undefined. `exact` are the live secret
 * values (the volley's login tokens, read at post time). The reason never
 * contains the secret.
 */
export function credentialLeak(raw: string, exact: readonly string[] = []): string | undefined {
  const text = `${raw}\n${normaliseForScan(raw)}`
  for (const v of exact) if (v.length >= MIN_EXACT_SECRET && text.includes(v)) return 'it contains a login token the volley holds'
  for (const [what, re] of SHAPES) if (re.test(text)) return `it contains ${what}`
  for (const m of text.matchAll(NAMED_SECRET)) {
    const run = m[1] ?? ''
    if (mixedClass(run) && entropy(run) >= 3.5) return 'it contains a high-entropy value labelled as a secret'
  }
  return undefined
}
