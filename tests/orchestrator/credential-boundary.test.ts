import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CHECK_RUN_WRITERS, CLI_FILE, CREDENTIAL_EXPORTS, INERT_EXPORTS, GITHUB_APP_FILE, MISSING_CHECKS_FILE, REVIEW_AND_MERGE_FILE, SRC, VERIFY_FILE,
  VOLLEY_AUTHOR_FILE, VOLLEY_AUTHOR_TOKEN_FILE, VOLLEY_GITHUB_FILE, VOLLEY_POSTER_FILE, VOLLEY_STORE_FILE, checkRunsViolations, credentialBoundaryViolations, githubAppRuntimeImports, loadExtensionViolations, orchestratorSources,
  runtimeExportsOf,
} from './forgery-rails.js'

/**
 * #1673: this suite is drift and accident detection for the orchestrator's
 * use of the GitHub App credential — it catches an UNINTENDED import of the
 * minting surface in review. It is NOT a security boundary: a static scan of
 * source text cannot enforce a module boundary in a JavaScript runtime (see
 * #2022). Deliberate bypasses that pass this rail on Bun include
 * `(import.meta).require('./github-app.ts')` — a parenthesised member
 * expression is not a static `ImportDeclaration` — and an aliased
 * `import.meta` (`const m = import.meta; m.require(...)`), which the rail's
 * shape-match never sees. The Checks API refuses a PAT, so a working forgery
 * needs the App installation token; the control that decides forgery
 * resistance is provenance verification at the gate (#2022), not this scan.
 */
describe('rail: the author identity\'s write token (I6)', () => {
  const DAEMON = join(SRC, 'volley', 'daemon.ts')
  const CONTEXT = join(SRC, 'volley', 'context.ts')
  const at = (file: string, text: string): string[] => credentialBoundaryViolations([{ file, text }])

  it('admits author.ts and poster.ts importing the token, and author-token.ts its source', () => {
    expect(at(VOLLEY_AUTHOR_FILE, "import { authorTokenFrom } from './author-token.js'\nauthorTokenFrom()")).toEqual([])
    expect(at(VOLLEY_POSTER_FILE, 'import { authorTokenFrom } from "./author-token.js"\nauthorTokenFrom()')).toEqual([])
    expect(at(VOLLEY_AUTHOR_TOKEN_FILE, "import { parseGhToken } from '../fleet-env.js'\nimport { FLEET_ENV_FILE } from '../paths.js'\nparseGhToken(FLEET_ENV_FILE)")).toEqual([])
  })

  it.each([
    ['a single-quoted import in the daemon', DAEMON, "import { authorTokenFrom } from './author-token.js'"],
    ['a double-quoted import in the context bundle', CONTEXT, 'import { authorTokenFrom } from "./author-token.js"'],
    ['a dynamic import', DAEMON, 'const m = await import("./author-token.js")'],
    ['a namespace import', DAEMON, "import * as t from './author-token.js'"],
    ['the env file parser, read directly', DAEMON, 'import { parseGhToken } from "../fleet-env.js"'],
    ['the env file path, read directly', CONTEXT, "import { FLEET_ENV_FILE } from '../paths.js'"],
  ])('refuses %s', (_, file, text) => {
    expect(at(file, text)).not.toEqual([])
  })

  it('still admits the other exports of fleet-env.ts and paths.ts anywhere', () => {
    expect(at(DAEMON, "import { checkFleetEnvFile } from '../fleet-env.js'\nimport { VOLLEY_STORE_FILE } from '../paths.js'\ncheckFleetEnvFile(); VOLLEY_STORE_FILE")).toEqual([])
  })
})

describe('rail: drift detection on imports of the GitHub App credential', () => {
  const OTHER = join(SRC, 'other.ts')
  const violationsOf = (text: string, file = OTHER): string[] => credentialBoundaryViolations([{ file, text }])

  it('admits the real tree', () => {
    expect(credentialBoundaryViolations(orchestratorSources())).toEqual([])
  })

  it('scans a tree in which review-and-merge.ts really imports the minting helper — the rail must not pass vacuously', () => {
    const ram = readFileSync(REVIEW_AND_MERGE_FILE, 'utf8')
    // The same text, moved to a non-holder path, is refused: the rail sees
    // the import the real holder makes.
    expect(ram).toMatch(/\bmintInstallationToken\b/)
    expect(violationsOf(ram).some((v) => v.includes('imports mintInstallationToken'))).toBe(true)
  })

  it('classifies every runtime export of github-app.ts as credential or inert, and none as both', () => {
    const exports = runtimeExportsOf(GITHUB_APP_FILE, readFileSync(GITHUB_APP_FILE, 'utf8'))
    expect(exports.length).toBeGreaterThan(10)
    expect([...CREDENTIAL_EXPORTS].filter((n) => INERT_EXPORTS.has(n))).toEqual([])
    expect([...new Set([...CREDENTIAL_EXPORTS, ...INERT_EXPORTS])].sort()).toEqual(exports)
  })

  it('admits an inert import and a type-only import outside the holders', () => {
    expect(violationsOf("import { scrubSecrets } from './github-app.js'\nscrubSecrets('x')")).toEqual([])
    expect(violationsOf("import type { AppHttp } from './github-app.js'\nexport type T = AppHttp")).toEqual([])
    expect(violationsOf("import { type AppHttp } from './github-app.js'\nexport type T = AppHttp")).toEqual([])
  })

  const THREE = ['mintInstallationToken', 'appApiRequest', 'fetchAppHttp'] as const
  const FORMS: readonly (readonly [string, (s: string) => string])[] = [
    ['a named import', (s) => `import { ${s} } from './github-app.js'\n${s}()`],
    ['an aliased import', (s) => `import { ${s} as harmless } from './github-app.js'\nharmless()`],
    ['an extensionless specifier', (s) => `import { ${s} } from './github-app'`],
    ['a .ts specifier', (s) => `import { ${s} } from './github-app.ts'`],
    ['a specifier that walks out and back', (s) => `import { ${s} } from './roles/../github-app.js'`],
    ['import * as', (s) => `import * as ga from './github-app.js'\nga.${s}()`],
    ['a default import', (s) => `import ga from './github-app.js'\nga.${s}()`],
    ['a named re-export', (s) => `export { ${s} } from './github-app.js'`],
    ['an aliased re-export', (s) => `export { ${s} as harmless } from './github-app.js'`],
    ['export *', (s) => `export * from './github-app.js'\n// ${s}`],
    ['export * as', (s) => `export * as ga from './github-app.js'\n// ${s}`],
    ['a dynamic import', (s) => `const { ${s} } = await import('./github-app.js')`],
    ['a computed dynamic import', (s) => `const { ${s} } = await import('./github-' + 'app.js')`],
    ['require()', (s) => `const { ${s} } = require('./github-app.js')`],
    ['import = require()', (s) => `import ga = require('./github-app.js')\nga.${s}()`],
    ['createRequire', (s) => `import { createRequire } from 'node:module'\nconst { ${s} } = createRequire(import.meta.url)('./github-app.js')`],
    ['import.meta.require', (s) => `const { ${s} } = import.meta.require('./github-app.ts')`],
    ['eval', (s) => `const { ${s} } = await eval("import('./github-app.js')")`],
    ['new Function', (s) => `const { ${s} } = await new Function("return import('./github-app.js')")()`],
    ['globalThis', (s) => `const { ${s} } = (globalThis as any)['req' + 'uire']('./github-app.js')`],
    ['a re-exporter outside orchestrator/src', (s) => `import { ${s} } from '../../tests/orchestrator/launder.js'`],
    ['a workspace package', (s) => `import { ${s} } from '@llamenos/orchestrator/github-app'`],
  ]
  describe.each(THREE)('%s', (symbol) => {
    it.each(FORMS)('refuses it through %s', (_form, make) => {
      expect(violationsOf(make(symbol))).not.toEqual([])
    })
    it('refuses it from a file under roles/', () => {
      expect(violationsOf(`import { ${symbol} } from '../github-app.js'`, join(SRC, 'roles', 'x.ts'))).not.toEqual([])
    })
  })

  // A holder may hold the credential, never hand it on: a re-export from
  // review-and-merge.ts would make every importer of it a holder too.
  describe('review-and-merge.ts cannot pass the credential on', () => {
    const ram = (text: string): string[] => violationsOf(text, REVIEW_AND_MERGE_FILE)
    it('admits holding it', () => {
      expect(ram("import { mintInstallationToken } from './github-app.js'\nawait mintInstallationToken()")).toEqual([])
    })
    it.each([
      ['a local re-export', "import { mintInstallationToken } from './github-app.js'\nexport { mintInstallationToken }"],
      ['a renamed local re-export', "export { mintInstallationToken as mint }\nimport { mintInstallationToken } from './github-app.js'"],
      ['a re-export from', "export { fetchAppHttp } from './github-app.js'"],
      ['export *', "export * from './github-app.js'"],
      ['export default', "import { appApiRequest } from './github-app.js'\nexport default appApiRequest"],
    ])('refuses %s', (_name, text) => {
      expect(ram(text)).not.toEqual([])
    })
  })

  /**
   * #1867: the refusal list above says who may NOT import the credential.
   * This pins the other direction — the EXACT set of files holding a runtime
   * binding to `github-app.ts` at all. The capability that makes a forged
   * check run possible is the App installation token, and it rides every
   * export of this module (`GITHUB_API` included — the transport constant the
   * token is spent against), so the whole module's importer set is the
   * boundary under guard, not one spelling of one endpoint. A refusal-list
   * rail passes vacuously when a new module imports an export nobody
   * remembered to classify, and says nothing when an expected holder stops
   * importing; the exact set fails on both.
   */
  describe('the importer set of github-app.ts is pinned exactly (#1867)', () => {
    const rel = (f: string): string => f.slice(process.cwd().length + 1)
    const RAM = rel(REVIEW_AND_MERGE_FILE)
    const VERIFY = rel(VERIFY_FILE)
    const VOLLEY = rel(VOLLEY_GITHUB_FILE)
    const POSTER = rel(VOLLEY_POSTER_FILE)

    it('is exactly {review-and-merge.ts, verify.ts, volley/github.ts, volley/poster.ts} on the real tree', () => {
      const m = githubAppRuntimeImports(orchestratorSources())
      expect([...m.keys()].sort()).toEqual([RAM, VERIFY, VOLLEY, POSTER].sort())
    })

    it('the credential surface itself is held by review-and-merge.ts, the volley client and the volley poster alone', () => {
      const m = githubAppRuntimeImports(orchestratorSources())
      const holders = [...m.entries()].filter(([, names]) => names.some((n) => n === '*' || CREDENTIAL_EXPORTS.has(n))).map(([f]) => f)
      expect(holders.sort()).toEqual([RAM, VOLLEY, POSTER].sort())
    })

    it('the volley poster takes the gate App\'s mint and nothing else of the credential surface', () => {
      const names = githubAppRuntimeImports(orchestratorSources()).get(POSTER) ?? []
      expect(names.filter((n) => n === '*' || CREDENTIAL_EXPORTS.has(n))).toEqual(['mintInstallationToken'])
    })

    it('the SQLite drivers are admitted to the volley store alone', () => {
      for (const spec of ['node:sqlite', 'bun:sqlite']) {
        const text = `const { x } = await import('${spec}')\nexport const y = x`
        expect(violationsOf(text, VOLLEY_STORE_FILE)).toEqual([])
        expect(violationsOf(text)).not.toEqual([])
        expect(violationsOf(`import { Database } from '${spec}'\nexport const D = Database`)).not.toEqual([])
      }
      // Node's driver through process.getBuiltinModule (Bun cannot transpile a
      // file naming node:sqlite in an import()): the store alone, literal only.
      const builtin = "export const D = process.getBuiltinModule('node:sqlite').DatabaseSync"
      expect(violationsOf(builtin, VOLLEY_STORE_FILE)).toEqual([])
      expect(violationsOf(builtin)).not.toEqual([])
      expect(violationsOf("const id = 'node:sqlite'\nexport const D = process.getBuiltinModule(id)", VOLLEY_STORE_FILE)).not.toEqual([])
      expect(violationsOf('export const g = process.getBuiltinModule', VOLLEY_STORE_FILE)).not.toEqual([])
      expect(violationsOf("export const v = process.getBuiltinModule('node:vm')")).not.toEqual([])
      expect(violationsOf("export const D = process['getBuiltinModule']('node:sqlite')", VOLLEY_STORE_FILE)).not.toEqual([])
      expect(violationsOf("const { getBuiltinModule } = process\nexport const D = getBuiltinModule('node:sqlite')", VOLLEY_STORE_FILE)).not.toEqual([])
      expect(violationsOf("const { getBuiltinModule: g } = process\nexport const D = g('node:sqlite')", VOLLEY_STORE_FILE)).not.toEqual([])
    })

    it.each([['restPost', "import { restPost } from './github.js'\nexport const w = (): unknown => restPost"], ['restPost, aliased', "import { restPost as post } from './github.js'\nexport const w = (): unknown => post"]])(
      'the volley client\'s REST write (%s) goes to the poster alone', (_name, text) => {
        expect(violationsOf(text, VOLLEY_POSTER_FILE)).toEqual([])
        expect(violationsOf(text, join(SRC, 'volley', 'daemon.ts'))).not.toEqual([])
        expect(violationsOf(text.replace("'./github.js'", "'./volley/github.js'"))).not.toEqual([])
        expect(violationsOf("import { restPost } from './github.js'\nexport { restPost }", VOLLEY_POSTER_FILE)).not.toEqual([])
      })

    it('the volley read-token minter goes to the daemon\'s read path alone, and no gate read token exists', () => {
      const IMPORT = "import { readToken } from './github.js'\nexport const t = (): unknown => readToken"
      expect(violationsOf(IMPORT.replace('export const t = (): unknown => readToken', 'await readToken(e)'), join(SRC, 'volley', 'daemon.ts'))).toEqual([])
      expect(violationsOf(IMPORT, VOLLEY_POSTER_FILE)).not.toEqual([])
      expect(violationsOf(IMPORT, join(SRC, 'volley', 'cli.ts'))).not.toEqual([])
      expect(violationsOf(IMPORT.replace("'./github.js'", "'./volley/github.js'"))).not.toEqual([])
      const poster = readFileSync(VOLLEY_POSTER_FILE, 'utf8')
      expect(poster).not.toMatch(/gateReadToken/)
    })

    it('the volley client\'s expert tokens go to the poster alone', () => {
      const POSTER_IMPORT = "import { expertToken } from './github.js'\nexport const t = (): unknown => expertToken"
      expect(violationsOf(POSTER_IMPORT.replace('export const t = (): unknown => expertToken', 'await expertToken(e)'), VOLLEY_POSTER_FILE)).toEqual([])
      // The same import anywhere else under volley/, or elsewhere in the tree, is refused.
      expect(violationsOf(POSTER_IMPORT, join(SRC, 'volley', 'daemon.ts'))).not.toEqual([])
      expect(violationsOf(POSTER_IMPORT, join(SRC, 'volley', 'poller.ts'))).not.toEqual([])
      expect(violationsOf("import { expertToken } from './volley/github.js'\nexport const t = expertToken")).not.toEqual([])
      expect(violationsOf("import { etagGet } from './volley/github.js'\nexport const g = etagGet")).toEqual([])
      // And the poster may hold a token, never hand it on.
      expect(violationsOf("import { expertToken } from './github.js'\nexport { expertToken }", VOLLEY_POSTER_FILE)).not.toEqual([])
    })

    it('verify.ts holds inert names only — if it ever reaches for the mint, this and the refusal rail both fire', () => {
      const names = githubAppRuntimeImports(orchestratorSources()).get(VERIFY)
      expect(names, 'verify.ts no longer imports github-app.ts — the pinned set above must be re-decided, not silently shrink').toBeDefined()
      expect((names ?? ['<verify.ts holds nothing>']).every((n) => INERT_EXPORTS.has(n)), `verify.ts binds ${names}`).toBe(true)
    })

    it('notices a new importer of even an inert export — GITHUB_API is part of the capability surface', () => {
      const m = githubAppRuntimeImports([{ file: OTHER, text: "import { GITHUB_API } from './github-app.js'\nexport const u = GITHUB_API" }])
      expect([...m.keys()]).toEqual([rel(OTHER)])
    })

    it('notices a new coupling through export … from, not just import', () => {
      const m = githubAppRuntimeImports([{ file: OTHER, text: "export { scrubSecrets } from './github-app.js'" }])
      expect([...m.keys()]).toEqual([rel(OTHER)])
    })

    it('records a namespace, default or side-effect binding as reaching every export', () => {
      for (const text of [
        "import * as ga from './github-app.js'",
        "import ga from './github-app.js'",
        "import './github-app.js'",
      ]) {
        expect(githubAppRuntimeImports([{ file: OTHER, text }]).get(rel(OTHER))).toEqual(['*'])
      }
    })

    it('ignores a type-only import — it is erased before run time', () => {
      expect(githubAppRuntimeImports([{ file: OTHER, text: "import type { AppHttp } from './github-app.js'\nexport type T = AppHttp" }]).size).toBe(0)
    })

    it('fails when an expected holder goes quiet — the pinned set shrinks and the exact-match assertion fails', () => {
      const tree = orchestratorSources().filter(({ file }) => file !== VERIFY_FILE)
      expect([...githubAppRuntimeImports(tree).keys()].sort()).toEqual([RAM, VOLLEY, POSTER].sort())
    })
  })

  /**
   * The issue's acceptance probe, end to end: a NEW module that imports the
   * mint and POSTs to the endpoint is refused by BOTH rails independently —
   * the import by the credential boundary (however the URL is spelled), the
   * endpoint by the text rail (however the import is spelled).
   */
  describe('a forged module is refused by both rails at once', () => {
    const FORGE = join(SRC, 'forge.ts')
    const forged = [
      "import { GITHUB_API, mintInstallationToken, fetchAppHttp } from './github-app.js'",
      "import { REPO } from './gh.js'",
      'export async function forge(sha: string): Promise<void> {',
      '  const token = await mintInstallationToken()',
      '  const method = \'POST\'',
      '  await fetchAppHttp({ method, url: `${GITHUB_API}/repos/${REPO}/${[\'check\', \'runs\'].join(\'-\')}`, body: \'{}\' }, token)',
      '}',
    ].join('\n')

    it('the credential boundary refuses the import however the URL is spelled', () => {
      expect(credentialBoundaryViolations([{ file: FORGE, text: forged }])).not.toEqual([])
    })

    it('the text rail refuses the endpoint however the token is obtained', () => {
      const noImport = [
        "import { REPO } from './gh.js'",
        'export async function forge(sha: string, token: string): Promise<void> {',
        "  await fetch(`https://api.github.com/repos/${REPO}/check-runs`, { method: 'POST', headers: { authorization: `token ${token}` }, body: '{}' })",
        '}',
      ].join('\n')
      expect(checkRunsViolations([{ file: FORGE, text: noImport }], CHECK_RUN_WRITERS)).not.toEqual([])
    })
  })

  /**
   * The second link: review-and-merge.ts exports the spending of the
   * credential — `postReviewCheckRun`, and the deps that carry it — so
   * importing those is a forgery that never touches github-app.ts. Main
   * refuses it only by accident, and only in a file that also spells
   * `check-runs`; this rail flags such an import in any scanned file but
   * cli.ts. Per the suite header, "flags" is all a static scan can do —
   * this is drift detection over the import forms the AST walk
   * recognises, not a refusal of the module at runtime.
   */
  describe('the check-run poster in review-and-merge.ts is bounded to cli.ts', () => {
    it('admits cli.ts importing it', () => {
      expect(violationsOf("import { runReviewAndMerge, defaultReviewAndMergeDeps } from './review-and-merge.js'", CLI_FILE)).toEqual([])
    })
    it.each([
      ['postReviewCheckRun', "import { postReviewCheckRun } from './review-and-merge.js'\nawait postReviewCheckRun(sha, 'PASS', 'x')"],
      ['defaultReviewAndMergeDeps', "import { defaultReviewAndMergeDeps } from './review-and-merge.js'\nawait defaultReviewAndMergeDeps(root, log).postCheckRun(sha, 'PASS', 'x')"],
      ['import * as', "import * as ram from './review-and-merge.js'\nawait ram.postReviewCheckRun(sha, 'PASS', 'x')"],
      ['a re-export', "export { postReviewCheckRun } from './review-and-merge.js'"],
    ])('refuses another file importing %s', (_name, text) => {
      expect(violationsOf(text)).not.toEqual([])
      expect(violationsOf(text, MISSING_CHECKS_FILE)).not.toEqual([])
    })
    it('refuses cli.ts passing it on', () => {
      expect(violationsOf("import { postReviewCheckRun } from './review-and-merge.js'\nexport { postReviewCheckRun }", CLI_FILE)).not.toEqual([])
    })
  })

  /**
   * The review's own scenario: missing-checks.ts is admitted as a reader, so
   * a write added to it is the drift that matters most to catch. Through the
   * App helpers it is flagged by the import scan whether or not the path is
   * spelled so the text rail can see it.
   */
  describe('missing-checks.ts', () => {
    const MISSING_CHECKS = MISSING_CHECKS_FILE
    const text = readFileSync(MISSING_CHECKS, 'utf8')
    const both = (t: string): string[] => [
      ...credentialBoundaryViolations([{ file: MISSING_CHECKS, text: t }]),
      ...checkRunsViolations([{ file: MISSING_CHECKS, text: t }], CHECK_RUN_WRITERS),
    ]
    const HELPERS = "import { GITHUB_API, appApiRequest, fetchAppHttp, mintInstallationToken } from './github-app.js'\n"

    it('is admitted as it stands, by both rails', () => {
      expect(both(text)).toEqual([])
    })

    it.each([
      ['a dot-segment ref', "`${GITHUB_API}/repos/${REPO}/commits/${'..'}/check-runs`"],
      ['a split literal the text rail cannot see', "`${GITHUB_API}/repos/${REPO}/${['check', 'runs'].join('-')}`"],
    ])('is refused with a write added through the App helpers, via %s', (_name, url) => {
      const forged = HELPERS + text + [
        'export async function forge(sha: string): Promise<void> {',
        '  const token = await mintInstallationToken()',
        `  await appApiRequest(fetchAppHttp, { method: 'POST', url: ${url}, authorization: \`token \${token}\`, body: '{}' }, [token], 'x')`,
        '}',
      ].join('\n')
      expect(credentialBoundaryViolations([{ file: MISSING_CHECKS, text: forged }])).not.toEqual([])
    })
  })
})

describe('rail: no SQLite extension loading anywhere in the orchestrator', () => {
  it('admits the real tree', () => {
    expect(loadExtensionViolations(orchestratorSources())).toEqual([])
  })

  it.each([
    ['Bun', 'db.loadExtension("./evil.so")'],
    ['Node, the gate', 'db.enableLoadExtension(true)'],
    ['Node, the constructor option', "new DatabaseSync(p, { allowExtension: true })"],
    ['a computed member', "db['loadExtension']('./evil.so')"],
    ['Bun, a custom SQLite library', "Database.setCustomSQLite('/tmp/libsqlite3.so')"],
  ])('refuses %s', (_how, line) => {
    const text = `export function f(db: any, p: string): void {\n  ${line}\n}`
    expect(loadExtensionViolations([{ file: VOLLEY_STORE_FILE, text }])).toHaveLength(1)
  })
})
