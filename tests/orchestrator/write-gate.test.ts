import { describe, it, expect } from 'vitest'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { derPrivateKeyKind, findPrivateKeyMaterial, MIN_KEY_BODY_CHARS, textViews } from '../../orchestrator/src/key-material.js'
import {
  secretFinding, secretRefusal, signOffComments, signedOffDigests, trustAnchorApprovers, trustAnchorDigest, trustAnchorFinding,
  trustAnchorRefusal, SECRET_REASON_PREFIX, TRUST_ANCHOR_REASON_PREFIX, type FileContent, type TrustAnchorContent,
} from '../../orchestrator/src/write-gate.js'
import { NEVER_WRITE_PATHS, TRUST_ANCHOR_FILES } from '../../orchestrator/src/config.js'
import { ISRG_ROOT_X1, ISRG_ROOT_X2, SHOWCERTS_CHAIN, throwawayPrivateKeyPem, throwawayPublicKeyPem } from './pem-fixtures.js'

/**
 * Unit tests for the pure halves of the write gate (#2556): private key
 * recognition (key-material.ts) and classification/rendering (write-gate.ts).
 * The end-to-end proof of the six properties, through `verifyMechanical`
 * against real git objects, is `write-gate-properties.test.ts`.
 *
 * Every private key here is GENERATED at test time — the same rule, for the
 * same reason, as `pem-fixtures.ts`: `gitleaks` is a required check and a
 * committed key literal would trip it whether or not the key was real. Every
 * PuTTY/age "key" is assembled from parts for the same reason.
 */

const bytes = (s: string) => Buffer.from(s, 'latin1')
/** PEM boundaries assembled at runtime, so this file holds no literal that a
 *  secret scanner reads as a key block. */
const PK = ['PRIVATE', 'KEY'].join(' ')
const BEGIN = (label: string) => `-----BEGIN ${label}-----`
const END = (label: string) => `-----END ${label}-----`
const der = (pem: string) => Buffer.from(pem.split('\n').filter((l) => !l.startsWith('-----')).join(''), 'base64')

const ed25519 = () => generateKeyPairSync('ed25519')
const rsa = () => generateKeyPairSync('rsa', { modulusLength: 1024 })
const ec = () => generateKeyPairSync('ec', { namedCurve: 'P-256' })

describe('findPrivateKeyMaterial — recognises every key encoding it claims to', () => {
  it.each<[string, () => string]>([
    ['PKCS#8 PEM (Ed25519)', () => ed25519().privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()],
    ['PKCS#1 "RSA PRIVATE KEY" PEM', () => rsa().privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()],
    ['SEC1 "EC PRIVATE KEY" PEM', () => ec().privateKey.export({ type: 'sec1', format: 'pem' }).toString()],
    ['"ENCRYPTED PRIVATE KEY" PEM', () => ed25519().privateKey.export({
      type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'not-a-secret',
    }).toString()],
    ['an "OPENSSH PRIVATE KEY" block', () =>
      `${BEGIN(`OPENSSH ${PK}`)}\n${randomBytes(300).toString('base64').match(/.{1,70}/g)?.join('\n')}\n` +
      `${END(`OPENSSH ${PK}`)}\n`],
  ])('finds %s', (_name, make) => {
    const found = findPrivateKeyMaterial(bytes(make()))
    expect(found).toBeDefined()
    expect(found?.kind).toMatch(/^a PEM ".*PRIVATE KEY" block$/)
  })

  it.each<[string, () => Buffer, RegExp]>([
    ['a DER PKCS#8 key', () => ed25519().privateKey.export({ type: 'pkcs8', format: 'der' }), /PKCS#8 private key/],
    ['a DER PKCS#1 RSA key', () => rsa().privateKey.export({ type: 'pkcs1', format: 'der' }), /RSA \/ DSA private key/],
    ['a DER SEC1 EC key', () => ec().privateKey.export({ type: 'sec1', format: 'der' }), /SEC1 EC private key/],
    ['a DER encrypted PKCS#8 key', () => ed25519().privateKey.export({
      type: 'pkcs8', format: 'der', cipher: 'aes-256-cbc', passphrase: 'not-a-secret',
    }), /encrypted PKCS#8 private key/],
  ])('finds %s with no PEM armour at all', (_name, make, kind) => {
    expect(findPrivateKeyMaterial(make())?.kind).toMatch(kind)
  })

  it('finds a key pasted into source as a one-line string with \\n escapes', () => {
    const pem = throwawayPrivateKeyPem().trimEnd().split('\n').join('\\n')
    const src = `export const privateKey = '${pem}'\n`
    expect(findPrivateKeyMaterial(bytes(`// a test\n${src}`))).toEqual({ kind: 'a PEM "PRIVATE KEY" block', line: 2 })
  })

  it('finds a key whose END line is missing — a truncated paste is still a key', () => {
    const truncated = throwawayPrivateKeyPem().replace(`${END(PK)}\n`, '')
    expect(truncated).not.toContain(END(PK))
    expect(findPrivateKeyMaterial(bytes(truncated))).toBeDefined()
  })

  it('finds a key appended to an annotated certificate chain', () => {
    expect(findPrivateKeyMaterial(bytes(`${SHOWCERTS_CHAIN}\n${throwawayPrivateKeyPem()}`))?.line).toBeGreaterThan(30)
  })

  it('finds a PuTTY key file and an age secret key', () => {
    const putty = [`PuTTY-User-Key-File-3: ssh-ed25519`, 'Encryption: none', 'Public-Lines: 2', 'AAAA', 'Private-Lines: 1', 'AAAA']
    expect(findPrivateKeyMaterial(bytes(putty.join('\n')))?.kind).toBe('a PuTTY private key file')
    const age = ['AGE', 'SECRET', 'KEY', '1'].join('-') + 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L'.repeat(2).slice(0, 58)
    expect(findPrivateKeyMaterial(bytes(`# created: today\n${age}\n`))).toEqual({ kind: 'an age secret key', line: 2 })
  })
})

describe('findPrivateKeyMaterial — and nothing that is not a key', () => {
  it.each<[string, string | Buffer]>([
    ['a certificate', ISRG_ROOT_X1],
    ['a certificate bundle', `${ISRG_ROOT_X1}\n${ISRG_ROOT_X2}`],
    ['an annotated chain', SHOWCERTS_CHAIN],
    ['a PUBLIC KEY block', throwawayPublicKeyPem()],
    ['a DER certificate', der(ISRG_ROOT_X1)],
    ['a DER SubjectPublicKeyInfo', ed25519().publicKey.export({ type: 'spki', format: 'der' })],
    // The tracked repo shapes that a marker-only scan would have refused:
    ['a provider doc naming the boundaries',
      `- **Private key errors**: Paste the full PEM content including the \`${BEGIN(PK)}\` and \`${END(PK)}\` lines.\n`],
    ['a placeholder body', `private_key: '${BEGIN(PK)}\\nfake\\n${END(PK)}\\n',\n`],
    ['a fixture body the gate must not confuse with a key',
      `"apns_key_p8": "${BEGIN(PK)}\\nCHECKREQUIREDENVFIXTUREKEYNOTREAL\\n${END(PK)}\\n",\n`],
    ['a truncated header-only body', `'${BEGIN(PK)}\\nMIIEvAIBADANBgkqhkiG9w0BAQEFAAS=\\n${END(PK)}'\n`],
    ['a template saying where a key goes', `ASC_KEY=${BEGIN(PK)}\n# ... (paste p8 key contents here)\n${END(PK)}\n`],
    ['code that checks for the phrase', 'check(!pem.contains("PRIVATE KEY")) { "refusing it" }\n'],
    ['a file that merely starts with "0" (0x30)', '0\n1\n2\n'],
    ['random bytes', randomBytes(4096)],
  ])('ignores %s', (_name, content) => {
    expect(findPrivateKeyMaterial(typeof content === 'string' ? bytes(content) : content)).toBeUndefined()
  })

  it('needs a key-sized body: one character short of the smallest real key is not one', () => {
    const body = (n: number) => `${BEGIN(PK)}\n${'A'.repeat(n)}\n${END(PK)}\n`
    expect(findPrivateKeyMaterial(bytes(body(MIN_KEY_BODY_CHARS - 1)))).toBeUndefined()
    expect(findPrivateKeyMaterial(bytes(body(MIN_KEY_BODY_CHARS)))).toBeDefined()
    // ...and the smallest real key, an Ed25519 PKCS#8, sits exactly at it.
    const smallest = throwawayPrivateKeyPem().split('\n').filter((l) => l.length > 0 && !l.startsWith('-----')).join('')
    expect(smallest.length).toBe(MIN_KEY_BODY_CHARS)
  })

  it('does not credit a neighbouring certificate\'s body to an empty key boundary', () => {
    expect(findPrivateKeyMaterial(bytes(`${BEGIN(PK)}\n${ISRG_ROOT_X1}`))).toBeUndefined()
  })
})

describe('textViews', () => {
  const text = 'serverTrust\n'
  it.each<[string, Buffer]>([
    ['UTF-16LE with a BOM', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])],
    ['UTF-16BE with a BOM', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()])],
    ['UTF-16LE with no BOM', Buffer.from(text.repeat(8), 'utf16le')],
    ['UTF-32LE with a BOM', Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]),
      Buffer.from([...text].flatMap((c) => [c.charCodeAt(0), 0, 0, 0]))])],
  ])('decodes %s alongside the latin1 view', (_name, b) => {
    const views = textViews(b)
    expect(views[0]).not.toContain('serverTrust')
    expect(views.slice(1).some((v) => v.includes('serverTrust'))).toBe(true)
  })

  it('decodes the WHOLE buffer at every alignment — never a sniff of its first bytes', () => {
    const b = Buffer.concat([Buffer.from(`${'x'.repeat(1025)}\n`), Buffer.from(text, 'utf16le')])
    expect(textViews(b).some((v) => v.includes('serverTrust'))).toBe(true)
  })

  it('adds no decoded view for text with no NUL byte', () => {
    expect(textViews(Buffer.from(text))).toHaveLength(1)
  })

  it('finds a key in UTF-16 that starts after a kilobyte of ASCII', () => {
    const b = Buffer.concat([Buffer.from(`${'#'.repeat(1025)}\n`), Buffer.from(throwawayPrivateKeyPem(), 'utf16le')])
    expect(findPrivateKeyMaterial(b)?.kind).toBe('a PEM "PRIVATE KEY" block')
  })
})

describe('derPrivateKeyKind', () => {
  it('refuses anything whose outer SEQUENCE does not span the whole input', () => {
    const key = ed25519().privateKey.export({ type: 'pkcs8', format: 'der' })
    expect(derPrivateKeyKind(key)).toBe('PKCS#8 private key')
    expect(derPrivateKeyKind(Buffer.concat([key, Buffer.from([0])]))).toBeUndefined()
    expect(derPrivateKeyKind(key.subarray(0, key.length - 1))).toBeUndefined()
  })
})

describe('secretFinding', () => {
  it('names the path half for a pattern match', () => {
    expect(secretFinding('deploy/docker/.env', NEVER_WRITE_PATHS)).toBe('its path matches secret pattern ".env"')
  })

  it('names the parse failure for a *.pem the content could not vouch for', () => {
    expect(secretFinding('certs/x.pem', NEVER_WRITE_PATHS, `${ISRG_ROOT_X1}\nSession-ID: ${'ab'.repeat(32)}\n`))
      .toMatch(/^its path matches secret pattern "\*\.pem" and its content is not provably public certificate material: line \d+, outside any PEM block, carries a 64-character/)
  })

  it('says so when a *.pem has no content to read', () => {
    expect(secretFinding('certs/x.pem', NEVER_WRITE_PATHS)).toMatch(/no content to show it is a public certificate/)
  })

  it('admits a public certificate chain', () => {
    expect(secretFinding('certs/le-chain.pem', NEVER_WRITE_PATHS, SHOWCERTS_CHAIN)).toBeUndefined()
  })

  it('finds a key under ANY name, and inside a committed template', () => {
    const key = throwawayPrivateKeyPem()
    expect(secretFinding('tests/fixtures/key.ts', NEVER_WRITE_PATHS, key)).toBe('its content holds a PEM "PRIVATE KEY" block (line 1)')
    expect(secretFinding('deploy/docker/.env.example', NEVER_WRITE_PATHS, `X=1\n${key}`)).toMatch(/content holds a PEM/)
    expect(secretFinding('deploy/docker/.env.example', NEVER_WRITE_PATHS, 'X=change-me\n')).toBeUndefined()
  })
})

describe('trustAnchorFinding (#3069 — the control, not the carriers of a value)', () => {
  it('names what a registered file anchors', () => {
    for (const a of TRUST_ANCHOR_FILES) expect(trustAnchorFinding(a.path)).toBe(`it is ${a.anchors}`)
  })

  it('holds nothing else — a file that merely carries a trust value is judged by the snapshot, not by its path', () => {
    for (const f of [
      'apps/android/app/src/main/java/org/llamenos/hotline/api/ApiService.kt',
      'apps/android/app/src/main/res/xml/network_security_config.xml',
      'apps/android/app/src/main/AndroidManifest.xml',
      'apps/ios/Sources/Services/CertificatePinning.swift',
      'apps/ios/Sources/App/Info.plist',
      'apps/ios/project.yml',
      'apps/desktop/src/cert_pin.rs',
      'apps/desktop/src/api_config.rs',
      'apps/desktop/src/net.rs',
      'packages/protocol/trust.snapshot.json',
    ]) expect(trustAnchorFinding(f), f).toBeUndefined()
  })

  it('the registry is the trust control: the ledger, the extractor, the CLI and the tests that break them', () => {
    expect(TRUST_ANCHOR_FILES.map((a) => a.path).sort()).toEqual([
      'docs/security/trust-signoffs.json',
      'packages/protocol/tools/trust-release.test.ts',
      'packages/protocol/tools/trust-snapshot-cli.ts',
      'packages/protocol/tools/trust-snapshot.test.ts',
      'packages/protocol/tools/trust-snapshot.ts',
    ])
  })
})

describe('trustAnchorApprovers', () => {
  const SHA = 'a'.repeat(40)
  const r = (login: string, state: string, commitId = SHA) => ({ login, state, commitId })
  const judge = (reviews: ReturnType<typeof r>[], author: string | undefined) =>
    trustAnchorApprovers({ reviews, author, approvedSha: SHA, anchorDigest: undefined })

  it('counts an approver\'s approval of exactly this commit', () => {
    expect(judge([r('rhonda-rodododo', 'APPROVED')], 'llamenos-auto')).toEqual(['rhonda-rodododo'])
  })

  it.each<[string, ReturnType<typeof r>[], string | undefined]>([
    ['an approval of an earlier head', [r('rhonda-rodododo', 'APPROVED', 'b'.repeat(40))], 'llamenos-auto'],
    ['an approval later withdrawn by a change request', [r('rhonda-rodododo', 'APPROVED'), r('rhonda-rodododo', 'CHANGES_REQUESTED')], undefined],
    ['an approval later dismissed', [r('rhonda-rodododo', 'APPROVED'), r('rhonda-rodododo', 'DISMISSED')], undefined],
    ['the fleet\'s own reviewer identity', [r('llamenos-auto', 'APPROVED')], 'someone'],
    ['a bot', [r('dependabot[bot]', 'APPROVED')], 'someone'],
    ['the PR author approving themself', [r('rhonda-rodododo', 'APPROVED')], 'rhonda-rodododo'],
    ['a plain comment', [r('rhonda-rodododo', 'COMMENTED')], undefined],
  ])('does not count %s', (_name, reviews, author) => {
    expect(judge(reviews, author)).toEqual([])
  })

  it('does not let a later plain comment withdraw an approval — GitHub does not either', () => {
    expect(judge([r('rhonda-rodododo', 'APPROVED'), r('rhonda-rodododo', 'COMMENTED')], undefined)).toEqual(['rhonda-rodododo'])
  })
})

// #3155: what a sign-off comment names — the CHANGE to the touched anchor
// files, by content, not the commit that happens to carry it.
describe('trustAnchorDigest', () => {
  const A = 'packages/protocol/tools/trust-snapshot.ts'
  const B = 'docs/security/trust-signoffs.json'
  const change = (path: string, base: FileContent | null, head: FileContent | null): TrustAnchorContent => ({ path, base, head })

  it('is a 64-hex SHA-256, and a function of the content alone — not of the order it is handed in', () => {
    const d = trustAnchorDigest([change(A, 'a\n', 'b\n'), change(B, '{}\n', '{"x":1}\n')])
    expect(d).toMatch(/^[0-9a-f]{64}$/)
    expect(trustAnchorDigest([change(B, '{}\n', '{"x":1}\n'), change(A, 'a\n', 'b\n')])).toBe(d)
    expect(trustAnchorDigest([change(A, Buffer.from('a\n'), Buffer.from('b\n')), change(B, '{}\n', '{"x":1}\n')])).toBe(d)
  })

  it('moves on one byte at the head, and on one byte at the merge base', () => {
    const d = trustAnchorDigest([change(A, 'a\n', 'b\n')])
    expect(trustAnchorDigest([change(A, 'a\n', 'c\n')])).not.toBe(d)
    expect(trustAnchorDigest([change(A, 'z\n', 'b\n')])).not.toBe(d)
  })

  it('tells an added file and a deleted file from an empty one', () => {
    const digests = [
      trustAnchorDigest([change(A, null, '')]), trustAnchorDigest([change(A, '', '')]),
      trustAnchorDigest([change(A, '', null)]), trustAnchorDigest([change(A, null, null)]),
    ]
    expect(new Set(digests).size).toBe(4)
  })

  it('names the file set: a file joining the diff, or the same bytes under another path, is another digest', () => {
    const one = trustAnchorDigest([change(A, 'a\n', 'b\n')])
    expect(trustAnchorDigest([change(A, 'a\n', 'b\n'), change(B, '{}\n', '{}\n')])).not.toBe(one)
    expect(trustAnchorDigest([change(B, 'a\n', 'b\n')])).not.toBe(one)
    // Two anchors swapping contents: same multiset of bytes, different change.
    expect(trustAnchorDigest([change(A, 'x', 'p'), change(B, 'y', 'q')]))
      .not.toBe(trustAnchorDigest([change(A, 'y', 'q'), change(B, 'x', 'p')]))
  })
})

describe('the trust-anchor sign-off comment', () => {
  const SHA = 'c'.repeat(40)
  const DIGEST = 'e'.repeat(64)
  const OTHER = 'f'.repeat(64)
  const comment = (login: string, body: string, viaApp = false) => ({ login, body, viaApp })
  type Comments = Array<{ login: string; body: string; viaApp?: boolean; edited?: boolean }>
  const judgeWith = (comments: Comments, anchorDigest: string | undefined) =>
    trustAnchorApprovers({ reviews: [], comments, author: 'rhonda-rodododo', approvedSha: SHA, anchorDigest })
  const judge = (comments: Comments) => judgeWith(comments, DIGEST)

  // This repo's operator opens every PR, so GitHub will never record their
  // approval of one. The sign-off line is how they clear a trust anchor.
  it('lets the PR\'s own author sign off, naming the change\'s content digest', () => {
    expect(judge([comment('rhonda-rodododo', `Checked all four pins.\ntrust-anchor sign-off: anchors-sha256:${DIGEST}\n`)]))
      .toEqual(['rhonda-rodododo'])
  })

  it('does not read review bodies — their edits cannot be seen, so they cannot be refused', () => {
    expect(trustAnchorApprovers({
      reviews: [{ login: 'rhonda-rodododo', state: 'COMMENTED', commitId: SHA }],
      comments: [], author: 'rhonda-rodododo', approvedSha: SHA, anchorDigest: DIGEST,
    })).toEqual([])
  })

  it('refuses an EDITED sign-off — a stale one rewritten to name the new digest is the shortcut this blocks', () => {
    expect(judge([{ login: 'rhonda-rodododo', body: `trust-anchor sign-off: anchors-sha256:${DIGEST}`, edited: true }])).toEqual([])
  })

  it('matches nothing when the gate could not compute a digest — "could not read" never clears', () => {
    expect(judgeWith([comment('rhonda-rodododo', `trust-anchor sign-off: anchors-sha256:${DIGEST}`)], undefined)).toEqual([])
    expect(signOffComments([comment('rhonda-rodododo', `trust-anchor sign-off: anchors-sha256:${DIGEST}`)], undefined)).toEqual([])
  })

  it('exposes exactly the comments it accepted, with their URLs, for the gate log', () => {
    const ok = { login: 'rhonda-rodododo', body: `trust-anchor sign-off: anchors-sha256:${DIGEST}`, url: 'https://x/1' }
    expect(signOffComments([ok, { ...ok, edited: true, url: 'https://x/2' }], DIGEST).map((c) => c.url)).toEqual(['https://x/1'])
  })

  it.each<[string, ReturnType<typeof comment>]>([
    ['a sign-off on another change', comment('rhonda-rodododo', `trust-anchor sign-off: anchors-sha256:${OTHER}`)],
    ['a short digest', comment('rhonda-rodododo', `trust-anchor sign-off: anchors-sha256:${DIGEST.slice(0, 40)}`)],
    ['the digest without its tag', comment('rhonda-rodododo', `trust-anchor sign-off: ${DIGEST}`)],
    ['the line inside other prose', comment('rhonda-rodododo', `ok, trust-anchor sign-off: anchors-sha256:${DIGEST} later`)],
    ['the line still wrapped in the refusal\'s backticks', comment('rhonda-rodododo', `\`trust-anchor sign-off: anchors-sha256:${DIGEST}\``)],
    ['the fleet\'s reviewer identity', comment('llamenos-auto', `trust-anchor sign-off: anchors-sha256:${DIGEST}`)],
    ['a GitHub App posting as an approver', comment('rhonda-rodododo', `trust-anchor sign-off: anchors-sha256:${DIGEST}`, true)],
    ['a different capitalisation', comment('rhonda-rodododo', `Trust-Anchor Sign-Off: anchors-sha256:${DIGEST}`)],
  ])('does not count %s', (_name, c) => {
    expect(judge([c])).toEqual([])
  })

  // #3155 replaced the head-SHA form rather than keeping it beside the digest.
  // Asserted at the PARSE, not the match: a SHA can never equal a digest, so a
  // match-level check would pass even if the old form were still read.
  it('does not read the retired head-SHA form as a sign-off at all', () => {
    expect(signedOffDigests(`trust-anchor sign-off: ${SHA}`)).toEqual([])
    expect(signedOffDigests(`trust-anchor sign-off: anchors-sha256:${SHA}`)).toEqual([])
    expect(signedOffDigests(`trust-anchor sign-off: anchors-sha256:${DIGEST}`)).toEqual([DIGEST])
  })

  // The gate PUBLISHES its refusal — in check output and in review report
  // comments. If that text parsed as a sign-off, the gate would clear itself.
  it('the gate\'s own refusal text never parses as a sign-off, however it is re-wrapped', () => {
    const text = trustAnchorRefusal([{ file: 'packages/protocol/tools/trust-snapshot.ts', why: 'it is x' }], SHA, [], DIGEST)
    expect(text).toContain(`trust-anchor sign-off: anchors-sha256:${DIGEST}`)
    expect(signedOffDigests(text)).toEqual([])
    for (const sep of ['. ', ': ', ', ', ' — ', ' (', ' ']) {
      expect(signedOffDigests(text.replaceAll(sep, `${sep}\n`)), `split after "${sep}"`).toEqual([])
      expect(signedOffDigests(text.replaceAll(sep, `\n${sep}`)), `split before "${sep}"`).toEqual([])
    }
  })

  // #3155: the approver is never asked to compute anything. What the refusal
  // prints between its backticks IS the line the gate accepts for this change.
  it('prints the exact line to post: copied out of the refusal, it clears exactly this change', () => {
    const text = trustAnchorRefusal([{ file: 'packages/protocol/tools/trust-snapshot.ts', why: 'it is x' }], SHA, [], DIGEST)
    const copied = /`(trust-anchor sign-off: [^`]+)`/.exec(text)?.[1]
    expect(copied).toBe(`trust-anchor sign-off: anchors-sha256:${DIGEST}`)
    expect(judge([comment('rhonda-rodododo', `checked it\n${copied ?? ''}\n`)])).toEqual(['rhonda-rodododo'])
    expect(judgeWith([comment('rhonda-rodododo', copied ?? '')], OTHER)).toEqual([])
  })
})

describe('the refusal text names its class', () => {
  it('a secret refusal starts with its prefix and only mentions key generation when a key was found', () => {
    const path = secretRefusal([{ file: '.env', why: 'its path matches secret pattern ".env"' }])
    expect(path.startsWith(`${SECRET_REASON_PREFIX} — secret material`)).toBe(true)
    expect(path).not.toMatch(/test key/)
    expect(secretRefusal([{ file: 'k.ts', why: 'its content holds a PEM "PRIVATE KEY" block (line 1)' }])).toMatch(/test key must be generated/)
  })

  it('a trust-anchor refusal says whose sign-off on which change is missing — and when it could not ask or read', () => {
    const f = [{ file: 'packages/protocol/tools/trust-snapshot.ts', why: 'it is the extractor' }]
    const digest = '1'.repeat(64)
    const none = trustAnchorRefusal(f, 'abc123', [], digest)
    expect(none.startsWith(`${TRUST_ANCHOR_REASON_PREFIX} — the control over a shipped client's TLS trust decision`)).toBe(true)
    expect(none).toContain('No trust-anchor approver (rhonda-rodododo) has signed off on this change (head abc123)')
    expect(none).toContain(`\`trust-anchor sign-off: anchors-sha256:${digest}\``)
    expect(none).toContain('approves this exact head abc123')
    expect(trustAnchorRefusal(f, 'abc123', undefined, digest)).toContain('reviews and comments could not be read')
    // No digest: no line is offered, because none could match.
    const unread = trustAnchorRefusal(f, 'abc123', [], undefined)
    expect(unread).toContain('could not be read from git at the merge base and at abc123')
    expect(unread).not.toContain('anchors-sha256:')
  })
})
