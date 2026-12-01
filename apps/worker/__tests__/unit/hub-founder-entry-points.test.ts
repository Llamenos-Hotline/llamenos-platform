/**
 * A hub is founded on a chain, or by an act that says it has none (#3237).
 *
 * `HubService.createHub` requires the founder's signed genesis, and the one
 * chainless founder grant (pinned by exact text in hub-roles-writers.test.ts,
 * #3185) is reachable only through `HubService.createHubWithoutChain`, which
 * exists for service-level test fixtures over pseudo-pubkeys with no key to
 * sign a genesis with. Two things keep a production call site from taking the
 * chainless branch by omission, and this file makes each of them fail:
 *
 *  - the TYPE: `createHub`'s founder has a required `genesis`, so a call that
 *    omits it does not compile (asserted below with `@ts-expect-error`, which
 *    itself fails the typecheck the day the field turns optional again);
 *  - this SCAN of the production source (apps/worker and src/server, tests
 *    excluded), which defeats what the type cannot see — an `as any`, a
 *    `['createHubWithoutChain']`, a string-dispatched method name, a spread
 *    founder:
 *      · `createHubWithoutChain` and the private `insertHubWithFounder` appear
 *        nowhere in production but their own declaration and the two calls
 *        `HubService` itself makes;
 *      · every production `createHub(` call passes an object literal with a
 *        `genesis` member and no spread.
 *
 * A chainless hub in a test is `createHubWithoutChain`, named at the call site.
 * It is never a production path: found a hub by signing a genesis.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import type { HubService } from '../../services/hubs'

const REPO = resolve(__dirname, '../../../..')
const SCANNED_ROOTS = ['apps/worker', 'src/server']
const HUBS_SERVICE = 'apps/worker/services/hubs.ts'

const CHAINLESS = 'createHubWithoutChain'
const SHARED_INSERT = 'insertHubWithFounder'

interface Finding {
  file: string
  /** Why it is a finding. */
  kind: 'chainless-reference' | 'insert-reference' | 'create-without-genesis'
  text: string
}

function scanSource(file: string, source: string): Finding[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const found: Finding[] = []
  const visit = (node: ts.Node) => {
    // Any mention of a name, however spelled: an identifier (a call, a property
    // access, a destructuring) or a string (`['…']`, a dispatch table).
    const name =
      !node.parent ? undefined
      : ts.isIdentifier(node) ? node.text
      : ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text
      : undefined
    const isDeclarationName = name !== undefined && ts.isMethodDeclaration(node.parent) && node.parent.name === node
    if (name === CHAINLESS && !(isDeclarationName && file === HUBS_SERVICE)) {
      found.push({ file, kind: 'chainless-reference', text: node.parent.getText() })
    }
    if (name === SHARED_INSERT && !(file === HUBS_SERVICE && (isDeclarationName || isThisCall(node)))) {
      found.push({ file, kind: 'insert-reference', text: node.parent.getText() })
    }

    if (ts.isCallExpression(node) && calleeName(node) === 'createHub') {
      const founder = node.arguments[1]
      const members = founder && ts.isObjectLiteralExpression(founder) ? founder.properties : undefined
      const passesGenesis =
        members !== undefined &&
        !members.some(p => ts.isSpreadAssignment(p)) &&
        members.some(p => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText() === 'genesis')
      if (!passesGenesis) found.push({ file, kind: 'create-without-genesis', text: node.getText() })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/** `x.createHub(…)`, `x?.createHub(…)` and `x['createHub'](…)` all name `createHub`. */
function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) return callee.argumentExpression.text
  return undefined
}

/** `this.insertHubWithFounder(…)`: the one way `HubService` reaches its shared insert. */
function isThisCall(id: ts.Node): boolean {
  const access = id.parent
  return (
    ts.isIdentifier(id) &&
    ts.isPropertyAccessExpression(access) &&
    access.name === id &&
    access.expression.kind === ts.SyntaxKind.ThisKeyword &&
    ts.isCallExpression(access.parent) &&
    access.parent.expression === access
  )
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === 'dist') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

describe('a hub is founded on a genesis, or by naming the chainless entry point (#3237)', () => {
  const files = SCANNED_ROOTS.flatMap(root => walk(join(REPO, root)))
  const production = files.map(path => ({ file: relative(REPO, path), source: readFileSync(path, 'utf8') }))
  const findings = production.flatMap(({ file, source }) => scanSource(file, source))

  it('no production source reaches the chainless entry point or the shared insert', () => {
    expect(
      findings.filter(f => f.kind !== 'create-without-genesis'),
      `${CHAINLESS} is for service-level test fixtures. A production hub is founded with a signed genesis (createHub).`,
    ).toEqual([])
  })

  it('every production createHub call passes a genesis', () => {
    expect(
      findings.filter(f => f.kind === 'create-without-genesis'),
      'createHub needs `{ pubkey, genesis }` as an object literal, so the genesis is visible at the call site',
    ).toEqual([])
  })

  it('scans what it claims to: the production create paths are seen, and the declarations are where it expects', () => {
    // A scan that sees nothing refuses nothing. The three production callers of
    // createHub — the hub route, the setup route, the dev/sample fixtures — must
    // each be found, and the chainless declaration must exist exactly once.
    const callers = production
      .filter(({ file, source }) => file !== HUBS_SERVICE && /\bcreateHub\(/.test(source))
      .map(p => p.file)
      .sort()
    expect(callers).toEqual(['apps/worker/routes/hubs.ts', 'apps/worker/routes/setup.ts', 'apps/worker/services/dev-fixtures.ts'])
    const hubs = production.find(p => p.file === HUBS_SERVICE)?.source ?? ''
    expect(hubs.match(new RegExp(`async ${CHAINLESS}\\(`, 'g'))).toHaveLength(1)
    expect(hubs.match(new RegExp(`this\\.${SHARED_INSERT}\\(`, 'g'))).toHaveLength(2)
  })

  describe('the scan itself catches what it claims to', () => {
    const scan = (code: string, file = 'apps/worker/routes/stray.ts') => scanSource(file, code).map(f => f.kind)

    it('flags a production call to the chainless entry point, however it is spelled', () => {
      expect(scan(`await services.hubs.${CHAINLESS}(hub, { pubkey })`)).toEqual(['chainless-reference'])
      expect(scan(`await services.hubs['${CHAINLESS}'](hub, { pubkey })`)).toEqual(['chainless-reference'])
      expect(scan(`const { ${CHAINLESS}: make } = services.hubs`)).toEqual(['chainless-reference'])
      expect(scan(`const table = { create: '${CHAINLESS}' }`)).toEqual(['chainless-reference'])
    })

    it('flags a reach for the shared insert, from anywhere but HubService itself', () => {
      expect(scan(`await (services.hubs as any).${SHARED_INSERT}(hub, { pubkey })`)).toEqual(['insert-reference'])
      expect(scan(`await this.${SHARED_INSERT}(hub, founder)`, HUBS_SERVICE)).toEqual([])
      expect(scan(`await this.${SHARED_INSERT}(hub, founder)`)).toEqual(['insert-reference'])
      expect(scan(`await other.${SHARED_INSERT}(hub, founder)`, HUBS_SERVICE)).toEqual(['insert-reference'])
    })

    it('flags a createHub call that omits the genesis, or hides it', () => {
      expect(scan(`await services.hubs.createHub(hub, { pubkey })`)).toEqual(['create-without-genesis'])
      expect(scan(`await services.hubs.createHub(hub, { pubkey, roleIds })`)).toEqual(['create-without-genesis'])
      expect(scan(`await services.hubs.createHub(hub, founder)`)).toEqual(['create-without-genesis'])
      expect(scan(`await services.hubs.createHub(hub, { ...founder })`)).toEqual(['create-without-genesis'])
      expect(scan(`await services.hubs.createHub(hub)`)).toEqual(['create-without-genesis'])
      expect(scan(`await services.hubs['createHub'](hub, { pubkey })`)).toEqual(['create-without-genesis'])
      expect(scan(`await services.hubs?.createHub(hub, { pubkey })`)).toEqual(['create-without-genesis'])
    })

    it('passes a createHub call that carries its genesis', () => {
      expect(scan(`await services.hubs.createHub(hub, { pubkey, genesis: founded.genesis })`)).toEqual([])
      expect(scan(`await services.hubs.createHub(hub, { pubkey, genesis })`)).toEqual([])
    })
  })

  it('the type refuses a createHub founder with no genesis', () => {
    type Founder = Parameters<HubService['createHub']>[1]
    // @ts-expect-error — `genesis` is required: omitting it is a compile error, not the chainless branch.
    const omitted: Founder = { pubkey: 'p' }
    // @ts-expect-error — and `roleIds` is not a createHub option: the chainless founder grant has its own entry point.
    const roles: Founder = { pubkey: 'p', roleIds: ['role-hub-admin'] }
    void [omitted, roles]
    type Chainless = Parameters<HubService['createHubWithoutChain']>[1]
    // @ts-expect-error — the chainless entry point takes no genesis: a genesis goes to createHub.
    const signed: Chainless = { pubkey: 'p', genesis: undefined as never }
    void signed
  })
})
