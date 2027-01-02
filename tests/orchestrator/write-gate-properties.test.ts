import { describe, it, expect, afterEach, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { verifyMechanical, type VerifyReport } from '../../orchestrator/src/verify.js'
import { checkScope } from '../../orchestrator/src/scope.js'
import {
  NEVER_WRITE_PATHS, SECRET_PATH_PATTERNS, TRUST_ANCHOR_APPROVERS, TRUST_ANCHOR_FILES, type Lane,
} from '../../orchestrator/src/config.js'
import { classifyImpact, tierFor } from '../../orchestrator/src/impact.js'
import { buildBrief, renderBrief, writeGateRules } from '../../orchestrator/src/brief.js'
import { buildGateTrace, trustSnapshotLines } from '../../orchestrator/src/trace.js'
import { SNAPSHOT_PATH, TRUST_INPUT_PREFIXES, controlDelta, fsReader, gitReader } from '../../packages/protocol/tools/trust-snapshot.js'
import { SECRET_REASON_PREFIX } from '../../orchestrator/src/write-gate.js'
import { ISRG_ROOT_X1, ISRG_ROOT_X2, SHOWCERTS_CHAIN, throwawayPrivateKeyPem } from './pem-fixtures.js'
import { trackedFiles } from './codeowners.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp.js'

afterAll(cleanupTmpDirs)

/**
 * #2556 — the six properties the write gate must have, each proven by
 * BREAKING it: inject the thing the property forbids, and watch the gate
 * refuse. A green gate is not evidence until it has been shown to go red on
 * purpose.
 *
 * Everything below goes through `verifyMechanical` against REAL git objects,
 * in the CI arrangement: a repo whose head commit carries the change, parked
 * on its base, so every byte the gate judges is read from the head as an
 * object — never from a checkout. That is the same function `fleet/verify`,
 * `fleet/review` and the fleet's own loop call.
 *
 * Properties 1–3 were demonstrated FAILING against the pre-fix gate (main at
 * 797d4df34): the private key in a `.ts` file and in a `.der` were accepted,
 * the annotated public chain was refused with exactly #2550's
 * "touched never-write paths: …le-chain.pem", and an unapproved edit to each
 * of the six trust-anchor files passed. The PR body records that run.
 */

const repos: string[] = []
afterEach(() => { for (const d of repos.splice(0)) rmSync(d, { recursive: true, force: true }) })

const git = (dir: string, ...args: string[]): string => execFileSync('git', args, { cwd: dir }).toString().trim()

const UNRESTRICTED: Lane = {
  id: '(no lane — not a fleet branch)', mode: 'off', cap: 0, engine: 'claude', requireLabel: '', vetoLabels: [],
  scope: { owned: [], notOwned: [] },
}

type Files = Record<string, string | Buffer | null>

/** A repo with `base` committed, then `head` applied (`null` deletes, an
 *  `{ from, to }` rename moves) — left parked on the base. */
function judged(base: Files, head: Files, renames: Array<[string, string]> = []): { dir: string; base: string; head: string } {
  const dir = tmpDir('llamenos-write-gate-')
  repos.push(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  const put = (files: Files) => {
    for (const [p, c] of Object.entries(files)) {
      if (c === null) { git(dir, 'rm', '-q', p); continue }
      mkdirSync(dirname(join(dir, p)), { recursive: true })
      writeFileSync(join(dir, p), c)
    }
  }
  put({ 'README.md': 'base\n', ...base })
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  const b = git(dir, 'rev-parse', 'HEAD')
  put(head)
  for (const [from, to] of renames) {
    mkdirSync(dirname(join(dir, to)), { recursive: true })
    git(dir, 'mv', from, to)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'head')
  const h = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'checkout', '-q', '--detach', b)
  return { dir, base: b, head: h }
}

function gate(r: { dir: string; base: string; head: string }, lane: Lane = UNRESTRICTED): Promise<VerifyReport> {
  return verifyMechanical({ worktree: r.dir, base: r.base, branch: r.head, lane, skipTests: true })
}

/** A lane that owns `deploy/`, as infra does. The no-lane gate refuses the supply chain
 *  outright (#3308), so a property about the SECRET rule at a `deploy/` path must be
 *  judged as the lane that may write there at all — else it asserts the wrong refusal. */
const DEPLOY_OWNER: Lane = { ...UNRESTRICTED, id: 'infra', scope: { owned: ['deploy/'], notOwned: [] } }

const secretLine = (rep: VerifyReport) => rep.reasons.find((l) => l.startsWith(SECRET_REASON_PREFIX))


/** The secret patterns as they stood BEFORE #2556, pinned as a literal — so
 *  a regression that narrows the live list cannot also narrow this check. */
const PRE_2556_SECRET_PATTERNS = [
  '.env', '.dev.vars', 'keystore.properties', '*.pem', 'id_rsa', 'id_ed25519', '*.jks', '*.keystore', '*.p8',
  '*.p12', '*.pfx', '*.key', '*.mobileprovision', '.npmrc', '.pgpass', 'authorized_keys',
] as const

/** A concrete file name for each pattern (`*` → a plausible stem). */
const nameFor = (pattern: string) => pattern.replaceAll('*', 'release')

// ---------------------------------------------------------------------------
describe('property 1 — a file holding a private key is never agent-writable', () => {
  describe('no pre-#2556 secret pattern regressed', () => {
    it('every pre-#2556 pattern is still in the live never-write list', () => {
      for (const p of PRE_2556_SECRET_PATTERNS) expect(NEVER_WRITE_PATHS, `${p} was dropped`).toContain(p)
    })

    // At the root, nested, and under the two directories #2556 names, through
    // the real list. `*.pem` has no content here, so it is refused exactly as
    // it was before — the certificate carve-out needs bytes to prove itself.
    it.each(PRE_2556_SECRET_PATTERNS.map((p) => [p]))('%s is still refused at every depth, tests/ and testdata/ included', (p) => {
      const name = nameFor(p)
      const paths = [name, `deploy/docker/${name}`, `tests/fixtures/${name}`, `apps/desktop/testdata/${name}`]
      expect(checkScope(paths, UNRESTRICTED.scope, NEVER_WRITE_PATHS).forbidden).toEqual(paths)
    })

    it('a genuine secret file is still refused end to end, with its pattern named', async () => {
      const rep = await gate(judged({}, { 'deploy/docker/.env.production': 'PG_PASSWORD=hunter2\n' }))
      expect(rep.passed).toBe(false)
      expect(secretLine(rep)).toContain('deploy/docker/.env.production (its path matches secret pattern ".env")')
    })
  })

  describe('the real Ansible deployment inputs are now covered — the tracked templates stay writable', () => {
    // `deploy/ansible/vars.yml` itself is a TRACKED PLACEHOLDER template
    // (deploy/ansible/.gitignore says so) that the infra lane edits; no
    // pattern covered it before #2556 and none should. The real values live
    // in the gitignored files below, which no pattern covered either.
    // Path-only: this test never reads any deploy file.
    const REAL = [
      'deploy/ansible/vars-production.yml', 'deploy/ansible/vars-staging.yml',
      'deploy/ansible/inventory-production.yml', 'deploy/ansible/inventory-staging.yml',
      'deploy/ansible/vars-production.yml.orig', 'deploy/ansible/.roundtrip-inventory.yml',
      'deploy/ansible/.vault-pass', 'deploy/ansible/prod.vault-pass',
    ]
    const TEMPLATES = [
      'deploy/ansible/vars.yml', 'deploy/ansible/vars.example.yml', 'deploy/ansible/vars-production.example.yml',
      'deploy/ansible/inventory.yml', 'deploy/ansible/inventory-production.example.yml',
    ]
    it('refuses every real deployment input', () => {
      expect(checkScope(REAL, UNRESTRICTED.scope, NEVER_WRITE_PATHS).forbidden).toEqual(REAL)
    })
    it('leaves every tracked template writable', () => {
      for (const t of TEMPLATES) expect(trackedFiles(), `${t} is not tracked`).toContain(t)
      expect(checkScope(TEMPLATES, UNRESTRICTED.scope, NEVER_WRITE_PATHS).forbidden).toEqual([])
    })
  })

  describe('a key is refused wherever it sits and whatever it is named — by its bytes', () => {
    it.each<[string, () => string | Buffer]>([
      ['pasted into a TypeScript test', () => `export const KEY = \`${throwawayPrivateKeyPem()}\`\n`],
      ['as a one-line string with \\n escapes', () => `const k = '${throwawayPrivateKeyPem().trimEnd().split('\n').join('\\n')}'\n`],
      ['in a .txt under testdata/', () => throwawayPrivateKeyPem()],
      ['as an unarmoured DER file', () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' })],
      ['as PKCS#1 RSA inside a Kotlin source file', () =>
        `val k = """${generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs1', format: 'pem' })}"""\n`],
    ])('refuses a key %s', async (_how, make) => {
      const path = 'tests/fixtures/keys/material'
      const rep = await gate(judged({}, { [path]: make() }))
      expect(rep.passed).toBe(false)
      expect(secretLine(rep)).toMatch(new RegExp(`${path} \\(its content holds a (PEM ".*PRIVATE KEY" block|DER-encoded .*private key)`))
      expect(secretLine(rep)).toContain('A test key must be generated at test time')
    })

    it('refuses a key re-encoded as UTF-16, BOM or no BOM', async () => {
      const key = throwawayPrivateKeyPem()
      for (const bytes of [
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(key, 'utf16le')]),
        Buffer.from(key, 'utf16le'),
      ]) {
        const rep = await gate(judged({}, { 'tests/fixtures/key.txt': bytes }))
        expect(rep.passed).toBe(false)
        expect(secretLine(rep)).toContain('tests/fixtures/key.txt (its content holds a PEM "PRIVATE KEY" block')
      }
    })

    it('refuses a key appended to an otherwise public certificate chain', async () => {
      const rep = await gate(judged({}, {
        'apps/android/app/src/test/resources/certs/le-chain.pem': `${SHOWCERTS_CHAIN}${throwawayPrivateKeyPem()}`,
      }))
      expect(rep.passed).toBe(false)
      expect(secretLine(rep)).toContain('le-chain.pem (its path matches secret pattern "*.pem"')
    })

    it('refuses a real key pasted into a committed template the path rule exempts', async () => {
      const rep = await gate(judged({}, { 'deploy/docker/.env.example': `API_KEY=change-me\n${throwawayPrivateKeyPem()}` }))
      expect(rep.passed).toBe(false)
      expect(secretLine(rep)).toContain('deploy/docker/.env.example (its content holds a PEM "PRIVATE KEY" block (line 2))')
    })

    it('no approval clears a secret — the gate takes none to give', async () => {
      const rep = await gate(judged({}, { 'tests/fixtures/key.ts': throwawayPrivateKeyPem() }))
      expect(rep.passed).toBe(false)
      expect(secretLine(rep)).toContain('not clearable by any approval')
    })

    it('still admits a committed template that holds no key', async () => {
      const rep = await gate(judged({}, { 'deploy/docker/.env.example': 'PG_PASSWORD=change-me\n' }), DEPLOY_OWNER)
      expect(rep.reasons).toEqual([])
      expect(rep.passed).toBe(true)
    })
  })
})

// ---------------------------------------------------------------------------
describe('property 2 — a public certificate used as test input is agent-writable', () => {
  it.each<[string, string, string | Buffer]>([
    // The exact shape of #2550's le-chain-ye.pem / le-chain-yr.pem.
    ['an `openssl s_client -showcerts` chain', 'apps/android/app/src/test/resources/certs/le-chain-ye.pem', SHOWCERTS_CHAIN],
    ['a bare root certificate', 'apps/android/app/src/test/resources/certs/isrg-root-ye.pem', ISRG_ROOT_X2],
    ['a certificate bundle', 'apps/android/app/src/test/resources/certs/unpinned-chain.pem', `${ISRG_ROOT_X1}\n${ISRG_ROOT_X2}`],
    ['a DER certificate', 'apps/desktop/testdata/lets-encrypt/isrg-root-x1.der',
      Buffer.from(ISRG_ROOT_X1.split('\n').filter((l) => !l.startsWith('-----')).join(''), 'base64')],
  ])('admits %s', async (_what, path, content) => {
    const rep = await gate(judged({}, { [path]: content }))
    expect(rep.reasons).toEqual([])
    expect(rep.passed).toBe(true)
  })

  it('admits the public certificates this repo already tracks, read from the tree', () => {
    const certs = trackedFiles().filter((f) => f.endsWith('.pem') && !f.includes('/vendor/'))
    expect(certs.length, 'expected the tracked ISRG root fixtures').toBeGreaterThan(0)
    const r = checkScope(certs, UNRESTRICTED.scope, NEVER_WRITE_PATHS, (f) => readFileSync(join(process.cwd(), f)))
    expect(r.forbidden).toEqual([])
  })
})

// ---------------------------------------------------------------------------
describe('property 3 — the control over a shipped client\'s trust is SHOWN on a PR, never held (#3189)', () => {
  const PIN_A = `"sha256/${'A'.repeat(43)}="`
  const PIN_B = `"sha256/${'B'.repeat(43)}="`

  it('registers the trust control: the sign-off ledger, the extractor, the release CLI and the tests that break them (#3069)', () => {
    expect(TRUST_ANCHOR_FILES.map((a) => a.path).sort()).toEqual([
      'docs/security/trust-signoffs.json',
      'packages/protocol/tools/trust-release.test.ts',
      'packages/protocol/tools/trust-snapshot-cli.ts',
      'packages/protocol/tools/trust-snapshot.test.ts',
      'packages/protocol/tools/trust-snapshot.ts',
    ])
  })

  it('every registered trust anchor is a real tracked file — a registry over nothing is not a gate', () => {
    const files = trackedFiles()
    for (const a of TRUST_ANCHOR_FILES) expect(files, `${a.path} is not tracked`).toContain(a.path)
  })

  describe.each(TRUST_ANCHOR_FILES.map((a) => [a.path, a] as const))('%s', (path) => {
    it('is never refused: the file and the digest of the change are shown, and nothing waits on a human', async () => {
      const rep = await gate(judged({ [path]: `pins = [${PIN_A}]\n` }, { [path]: `pins = [${PIN_B}]\n` }))
      expect(rep.reasons).toEqual([])
      expect(rep.passed).toBe(true)
      expect(rep.trustAnchors).toEqual({ files: [path], digest: expect.stringMatching(/^[0-9a-f]{64}$/) })
    })
  })

  const CONTROL = 'packages/protocol/tools/trust-snapshot.ts'

  it('a PR that edits trust-snapshot.ts is not refused for that reason, whoever reads it and whoever has signed', async () => {
    const rep = await gate(judged({ [CONTROL]: 'a\n' }, { [CONTROL]: 'b\n' }))
    expect(rep.passed).toBe(true)
    expect(rep.reasons.join('\n')).not.toMatch(/trust-anchor|sign-off/)
  })

  it('shows deleting the control, and shows renaming it away — the old path is named too', async () => {
    const deleted = await gate(judged({ [CONTROL]: 'a\n' }, { [CONTROL]: null }))
    expect(deleted.passed).toBe(true)
    expect(deleted.trustAnchors?.files).toEqual([CONTROL])
    const body = 'export const x = 1\n'.repeat(20)
    const renamed = await gate(judged({ [CONTROL]: body }, {}, [[CONTROL, 'packages/protocol/tools/misc.ts']]))
    expect(renamed.changedFiles).toContain(CONTROL)
    expect(renamed.passed).toBe(true)
    expect(renamed.trustAnchors?.files).toEqual([CONTROL])
  })

  it('the digest shown is the one the release computes for the same change (#3189)', async () => {
    const r = judged({ [CONTROL]: 'a\n' }, { [CONTROL]: 'b\n' })
    const rep = await gate(r)
    expect(rep.trustAnchors?.digest).toBe(controlDelta(gitReader(r.dir, r.base), gitReader(r.dir, r.head)).digest)
  })

  it('the approvers are humans: never the fleet\'s reviewer identity, never a bot', () => {
    expect(TRUST_ANCHOR_APPROVERS.length).toBeGreaterThan(0)
    expect(TRUST_ANCHOR_APPROVERS).not.toContain('llamenos-auto')
    for (const l of TRUST_ANCHOR_APPROVERS) expect(l).not.toMatch(/\[bot\]$|^dependabot|^github-actions/)
  })
})

// ---------------------------------------------------------------------------
/**
 * #3155, kept by #3189 — the digest of the anchor CHANGE is a function of content, so what a PR shows is stable
 * across a rebase that leaves the touched anchor files byte-identical, and nothing else. It no longer gates
 * the PR; the release names the same kind of digest. Each case runs against real commits and real rebases.
 */
describe('#3155 — the digest shown for a trust-anchor change is keyed to the anchor files\' content, not the head SHA', () => {
  const A = 'packages/protocol/tools/trust-snapshot.ts'
  const B = 'docs/security/trust-signoffs.json'

  /** A repo with a `main` history and a PR branch, rebased by real git. */
  function history() {
    const dir = tmpDir('llamenos-signoff-')
    repos.push(dir)
    const run = (...args: string[]) => git(dir, ...args)
    run('init', '-q', '-b', 'main')
    run('config', 'user.email', 'test@example.com')
    run('config', 'user.name', 'Test')
    const commit = (files: Files, msg: string) => {
      for (const [p, c] of Object.entries(files)) {
        if (c === null) { run('rm', '-q', p); continue }
        mkdirSync(dirname(join(dir, p)), { recursive: true })
        writeFileSync(join(dir, p), c)
      }
      run('add', '-A')
      run('commit', '-q', '-m', msg)
      return run('rev-parse', 'HEAD')
    }
    return { dir, run, commit }
  }

  /** main@B0 holds both anchors; the PR changes A; main then moves on. */
  function pr() {
    const h = history()
    const b0 = h.commit({ 'README.md': 'base\n', [A]: 'export const x = 1\n', [B]: '{"signoffs":[]}\n' }, 'base')
    h.run('checkout', '-q', '-b', 'pr')
    const h1 = h.commit({ [A]: 'export const x = 2\n' }, 'change the extractor')
    return { ...h, b0, h1 }
  }

  /** Rebase `pr` onto `main` (moved by `onMain`), returning the new base and head. */
  function rebaseOnto(h: ReturnType<typeof pr>, onMain: Files, strategy: string[] = []) {
    h.run('checkout', '-q', 'main')
    const b1 = h.commit(onMain, 'main moves')
    h.run('checkout', '-q', 'pr')
    h.run('rebase', '-q', ...strategy, 'main')
    const h2 = h.run('rev-parse', 'HEAD')
    return { b1, h2 }
  }

  const judge = (dir: string, base: string, head: string) => gate({ dir, base, head })

  it('is the same after a rebase that leaves the anchor files unchanged — the head SHA moved, the digest did not', async () => {
    const h = pr()
    const first = await judge(h.dir, h.b0, h.h1)
    expect(first.passed).toBe(true)
    const { b1, h2 } = rebaseOnto(h, { 'README.md': 'main moved on\n' })
    expect(h2).not.toBe(h.h1)
    const after = await judge(h.dir, b1, h2)
    expect(after.passed).toBe(true)
    expect(after.trustAnchors).toEqual({ files: [A], digest: first.trustAnchors?.digest })
  })

  it('moves on a one-byte change to a touched anchor file, and not on a push that touches none', async () => {
    const h = pr()
    const first = (await judge(h.dir, h.b0, h.h1)).trustAnchors?.digest
    const unchanged = h.commit({ 'README.md': 'a later push that touches no anchor\n' }, 'later push')
    expect((await judge(h.dir, h.b0, unchanged)).trustAnchors?.digest).toBe(first)
    const oneByte = h.commit({ [A]: 'export const x = 3\n' }, 'one more byte')
    expect((await judge(h.dir, h.b0, oneByte)).trustAnchors?.digest).not.toBe(first)
  })

  it('names the file set: another anchor joining the diff is another digest', async () => {
    const h = pr()
    const first = await judge(h.dir, h.b0, h.h1)
    const widened = h.commit({ [B]: '{"signoffs":[{"digest":"x"}]}\n' }, 'and the ledger')
    const rep = await judge(h.dir, h.b0, widened)
    expect(rep.trustAnchors?.files.sort()).toEqual([A, B].sort())
    expect(rep.trustAnchors?.digest).not.toBe(first.trustAnchors?.digest)
    // …and back to the same set as before, A alone, is the digest it was.
    const narrowed = h.commit({ [B]: '{"signoffs":[]}\n' }, 'drop the ledger change again')
    expect((await judge(h.dir, h.b0, narrowed)).trustAnchors).toEqual(first.trustAnchors)
  })

  it('changes when main moves a touched anchor underneath, even if the rebase keeps the head\'s bytes', async () => {
    // The head bytes alone would match: against the new base they UNDO what main did to A.
    const h = pr()
    const first = await judge(h.dir, h.b0, h.h1)
    const { b1, h2 } = rebaseOnto(h, { [A]: 'export const x = 1 // hardened on main\n' }, ['-X', 'theirs'])
    expect(git(h.dir, 'show', `${h2}:${A}`)).toBe(git(h.dir, 'show', `${h.h1}:${A}`))
    expect((await judge(h.dir, b1, h2)).trustAnchors?.digest).not.toBe(first.trustAnchors?.digest)
  })

  it('a rebase that pulls in a merged change to an anchor this PR does NOT touch leaves it alone', async () => {
    const h = pr()
    const first = await judge(h.dir, h.b0, h.h1)
    const { b1, h2 } = rebaseOnto(h, { [B]: '{"signoffs":[{"digest":"landed-on-its-own-pr"}]}\n' })
    expect((await judge(h.dir, b1, h2)).trustAnchors).toEqual(first.trustAnchors)
  })

  it('offers no digest when an anchor\'s bytes cannot be read — "could not read" never mints one — and refuses no trust anchor', async () => {
    const h = pr()
    // A gitlink where the anchor was: an object, but not a blob, so there are no bytes to digest.
    h.run('rm', '-q', A)
    h.run('update-index', '--add', '--cacheinfo', `160000,${h.b0},${A}`)
    h.run('commit', '-q', '-m', 'anchor becomes a gitlink')
    const head = h.run('rev-parse', 'HEAD')
    const rep = await judge(h.dir, h.b0, head)
    expect(rep.trustAnchors).toEqual({ files: [A] })
    // The unreadable head is refused as what it is (a file the secret class cannot read) — never as a trust anchor.
    expect(rep.reasons.join('\n')).not.toMatch(/trust-anchor/)
  })
})

// ---------------------------------------------------------------------------
describe('property 4 — the refusal says which property was violated', () => {
  it('one diff, three different facts, three different sentences — and the trust anchor is none of them', async () => {
    const rep = await gate(judged({ 'packages/protocol/tools/trust-snapshot.ts': 'a\n' }, {
      'deploy/docker/.env': 'X=1\n',
      'tests/fixtures/key.ts': throwawayPrivateKeyPem(),
      'tests/fixtures/pinned.pem': `${ISRG_ROOT_X1}\n# pin sha256/${'C'.repeat(43)}=\n`,
      'packages/protocol/tools/trust-snapshot.ts': 'b\n',
    }))
    expect(rep.passed).toBe(false)
    const secret = secretLine(rep) ?? ''
    // A secret by its path.
    expect(secret).toContain('deploy/docker/.env (its path matches secret pattern ".env")')
    // A secret by its bytes, under a harmless name.
    expect(secret).toContain('tests/fixtures/key.ts (its content holds a PEM "PRIVATE KEY" block (line 1))')
    // A file whose NAME looks like a secret and whose content could not be
    // proven public — the false-positive candidate, with the line that did it.
    expect(secret).toMatch(/tests\/fixtures\/pinned\.pem \(its path matches secret pattern "\*\.pem" and its content is not provably public certificate material: line \d+, outside any PEM block, carries a \d+-character base64\/hex run/)
    // The trust anchor in the same diff is shown, not refused: no reason names it.
    expect(rep.trustAnchors?.files).toEqual(['packages/protocol/tools/trust-snapshot.ts'])
    expect(rep.reasons.join('\n')).not.toContain('trust-snapshot.ts')
    expect(secret).not.toContain('trust-snapshot.ts')
  })

  it('the gate trace keeps the secret refusal, and a trust anchor adds no refusal to it', async () => {
    const rep = await gate(judged({ 'packages/protocol/tools/trust-snapshot.ts': 'a\n' }, { 'packages/protocol/tools/trust-snapshot.ts': 'b\n', '.npmrc': 't\n' }))
    const trace = buildGateTrace({ report: rep })
    expect(trace).toContain(`scope=fail(${SECRET_REASON_PREFIX}`)
    expect(trace).not.toContain('trust-anchor')
  })
})

// ---------------------------------------------------------------------------
describe('property 5 — every consumer agrees on the classification', () => {
  it.each(TRUST_ANCHOR_FILES.map((a) => [a.path]))('impact and tier both call %s a trust anchor', (path) => {
    const impact = classifyImpact([path], 1)
    expect(impact.impact).toBe('high')
    expect(impact.reasons.join(' ')).toContain('is a trust anchor')
    expect(tierFor([path])).toEqual({ tier: 2, reasons: [expect.stringContaining('trust anchor')] })
  })

  it.each(SECRET_PATH_PATTERNS.filter((p) => !PRE_2556_SECRET_PATTERNS.includes(p as never)).map((p) => [p]))(
    'a newly added secret pattern %s is high impact too',
    (p) => {
      expect(classifyImpact([`deploy/ansible/${nameFor(p)}`], 1).impact).toBe('high')
    },
  )

  it('every fleet brief states both refusals, rendered from the enforced constants', () => {
    const lane: Lane = { ...UNRESTRICTED, id: 'android', scope: { owned: ['apps/android/'], notOwned: [] } }
    const brief = renderBrief(buildBrief({ id: 1, title: 't', url: 'u', body: 'b', labels: [] } as never, lane, 'fleet/android/1'))
    expect(brief).toContain(writeGateRules())
    for (const a of TRUST_ANCHOR_FILES) expect(brief).toContain(`\`${a.path}\` — ${a.anchors}`)
    for (const p of SECRET_PATH_PATTERNS) expect(brief).toContain(`\`${p}\``)
    for (const l of TRUST_ANCHOR_APPROVERS) expect(brief).toContain(l)
  })

  it('the worker rules name exactly the registered trust anchors — no more, no fewer', () => {
    const rules = readFileSync(join(process.cwd(), '.claude/agents/fragments/_worker-rules.md'), 'utf8')
    const section = rules.slice(rules.indexOf('## The write gate'))
    expect(section.length, '_worker-rules.md has no "## The write gate" section').toBeGreaterThan(20)
    const body = section.slice(0, section.indexOf('\n## ', 3) > 0 ? section.indexOf('\n## ', 3) : undefined)
    // The registered paths are the bullet list; other backticked paths in the prose are not claims about the registry.
    const listed = [...body.matchAll(/^ {2}- `((?:apps|packages|docs)\/[^`]+)`/gm)].map((m) => m[1]).sort()
    expect(listed).toEqual(TRUST_ANCHOR_FILES.map((a) => a.path).sort())
  })
})

// ---------------------------------------------------------------------------
describe('#3069 — the trust snapshot in the gate: shown, never signed per PR', () => {
  const ROOT = process.cwd()
  // The files the extractor reads, as a repo: the REAL shipped sources, so a diff
  // below is a diff against the tree the fleet actually judges.
  const reader = fsReader(ROOT)
  const treeFiles = (): Files => {
    const out: Files = {}
    for (const f of [...reader.list(TRUST_INPUT_PREFIXES), SNAPSHOT_PATH]) {
      if (/\.(kt|kts|swift|rs|xml|plist|yml|json)$/.test(f)) out[f] = reader.read(f) ?? ''
    }
    return out
  }
  const tree = treeFiles()
  const text = (f: string): string => {
    const t = tree[f]
    if (typeof t !== 'string') throw new Error(`${f} is not in the trust tree`)
    return t
  }
  const edit = (f: string, from: string | RegExp, to: string): Files => {
    const before = text(f)
    const after = before.replace(from, to)
    expect(after, `${String(from)} no longer matches ${f}`).not.toBe(before)
    return { [f]: after }
  }
  const API = 'apps/android/app/src/main/java/org/llamenos/hotline/api/ApiService.kt'
  // Android's trust decision — the pin set and the loopback exemption — lives here, not in ApiService.kt.
  const PINS = 'apps/android/app/src/main/java/org/llamenos/hotline/api/CertificatePins.kt'
  const MANIFEST = 'apps/android/app/src/main/AndroidManifest.xml'
  const NSC = 'apps/android/app/src/main/res/xml/network_security_config.xml'
  const PROJECT = 'apps/ios/project.yml'
  const INFO_PLIST = 'apps/ios/Sources/App/Info.plist'
  const NEG = (rep: VerifyReport) => {
    expect(rep.reasons).toEqual([])
    expect(rep.passed).toBe(true)
    expect(rep.trustAnchors).toBeUndefined()
  }

  it('the tree the tests judge is the real shipped client source — not a vacuous stub', () => {
    expect(Object.keys(tree).length).toBeGreaterThan(300)
    expect(Object.keys(tree)).toContain(API)
  })

  describe('replaying the diffs that used to demand a TLS signature for nothing', () => {
    it('#3051: five imports and three suspend wrappers on existing routes in ApiService.kt gate nothing', async () => {
      const rep = await gate(judged(tree, {
        [API]: text(API).replace('import okhttp3.OkHttpClient', 'import okhttp3.OkHttpClient\nimport org.llamenos.hotline.model.Alpha').replace(/\}\s*$/, '\n    suspend fun alpha(): Alpha = get("/api/alpha")\n    suspend fun beta(): Unit = post("/api/beta")\n}\n'),
      }))
      NEG(rep)
      expect(rep.trustSnapshot).toMatchObject({ changed: false })
      expect(trustSnapshotLines(rep)).toEqual([])
    })

    it('#3060: one non-exported activity in the manifest gates nothing', async () => {
      const rep = await gate(judged(tree, edit(MANIFEST, '</application>', '    <activity android:name=".NotificationTapActivity" android:exported="false" />\n    </application>')))
      NEG(rep)
      expect(rep.trustSnapshot).toMatchObject({ changed: false })
    })

    it('adding one Swift file to the iOS app (a project.yml sources entry) gates nothing', async () => {
      const rep = await gate(judged(tree, {
        ...edit(PROJECT, '    sources:\n      - path: Sources\n', '    sources:\n      - path: Sources\n      - path: Sources/NewFeature\n'),
        'apps/ios/Sources/NewFeature/Thing.swift': 'import Foundation\nstruct Thing { let id: Int }\n',
      }))
      NEG(rep)
      expect(rep.trustSnapshot).toMatchObject({ changed: false })
    })

    it('a diff that touches nothing the extractor reads does not even extract', async () => {
      const rep = await gate(judged(tree, { 'docs/notes.md': 'hello\n' }))
      NEG(rep)
      expect(rep.trustSnapshot).toBeUndefined()
    })
  })

  describe('a diff that DOES move the trust snapshot is shown, states what changed, and is not a refusal', () => {
    const cases: Array<[string, () => Files, RegExp]> = [
      ['a wrong pin base64', () => edit(NSC, /(<pin digest="SHA-256">)C5/, '$1D5'), /pins\.android\.osPinSets\[\]/],
      ['a root removed from the set', () => edit(NSC, /<pin digest="SHA-256">sCkq5UWXjg[^<]*<\/pin>/, ''), /pins\.android\.osPinSets\[\]|pinSet/],
      ['usesCleartextTraffic flipped to true', () => edit(MANIFEST, '<application', '<application android:usesCleartextTraffic="true"'), /usesCleartextTraffic/],
      ['App Transport Security weakened', () => edit(INFO_PLIST, /(<key>NSAllowsArbitraryLoads<\/key>\s*)<false\/>/, '$1<true/>'), /ios\.infoPlists\..*NSAllowsArbitraryLoads/],
      ['a new HTTP client built without the pinner', () => ({ 'apps/android/app/src/main/java/org/llamenos/hotline/api/Telemetry.kt': 'package x\nval c = okhttp3.OkHttpClient.Builder().build()\n' }), /Telemetry\.kt/],
      ['the localhost exemption widened to a suffix match', () => edit(PINS, 'hostname == "localhost"', 'hostname.endsWith("localhost")'), /loopbackExemptions/],
    ]
    it.each(cases)('%s', async (_name, change, mention) => {
      const rep = await gate(judged(tree, change()))
      NEG(rep)
      expect(rep.trustSnapshot?.changed).toBe(true)
      expect(rep.trustSnapshot?.changes.join('\n')).toMatch(mention)
      const lines = trustSnapshotLines(rep).join('\n')
      expect(lines).toContain('trust snapshot CHANGED')
      expect(lines).toContain('shown here, not gated')
      expect(lines).toContain(rep.trustSnapshot?.headDigest as string)
      // The PR moved a value without updating the committed snapshot: the line says so.
      expect(lines).toContain('NOT updated')
    })

    it('a PR that updates the committed snapshot with the change is not reported stale', async () => {
      const { extractTrustSnapshot, serializeSnapshot } = await import('../../packages/protocol/tools/trust-snapshot.js')
      const changed = edit(MANIFEST, '<application', '<application android:usesCleartextTraffic="true"')
      const headTree = fsReaderOver({ ...tree, ...changed })
      const rep = await gate(judged(tree, { ...changed, [SNAPSHOT_PATH]: serializeSnapshot(extractTrustSnapshot(headTree)) }))
      expect(rep.trustSnapshot?.changed).toBe(true)
      expect(rep.trustSnapshot?.committedStale).toBe(false)
      expect(trustSnapshotLines(rep).join('\n')).not.toContain('NOT updated')
    })
  })

  it('a head the extractor cannot read is REPORTED, never read as "nothing changed"', async () => {
    const rep = await gate(judged(tree, edit(PINS, /DEFAULT_PIN_HASHES/g, 'PIN_HASHES')))
    NEG(rep)
    expect(rep.trustSnapshot?.error).toMatch(/could not be read/)
    expect(trustSnapshotLines(rep).join('\n')).toMatch(/trust snapshot: .*could not be read.*repo test .*fails/)
  })
})

/** A TreeReader over an in-memory file map, for extracting what a judged head holds. */
function fsReaderOver(files: Files): import('../../packages/protocol/tools/trust-snapshot.js').TreeReader {
  const list = (prefixes: readonly string[]) =>
    Object.keys(files).filter((f) => prefixes.some((p) => f === p.replace(/\/$/, '') || f.startsWith(p))).sort()
  return { list, read: (p) => (typeof files[p] === 'string' ? (files[p] as string) : undefined) }
}
