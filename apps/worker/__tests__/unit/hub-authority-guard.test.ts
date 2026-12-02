/**
 * Claimed versus effective authority (#3229, #3230).
 *
 * A hub must always keep two capabilities in hands the SERVER will honour: an
 * admin who can open its records and a role manager who can sign a role link.
 * Who the signed chain (or the cache that mirrors it) says holds them is a
 * CLAIM; who the server will honour is EFFECTIVE (deactivated, erased,
 * mid-erasure and revoked-key users are not). The chain cannot carry the
 * difference — erasure must be removable and a burned key cannot vouch for
 * itself — so it is a distinction of types, and this file holds the three
 * checks that keep it from eroding:
 *
 *  1. TYPES: a guard accepts only an `EffectiveAuthority`; a claimed one, a
 *     plain list of pubkeys, or a hand-built object does not compile
 *     (`@ts-expect-error` — a line that STOPS failing to compile fails
 *     `bun run typecheck`, so the proof cannot rot silently).
 *  2. WRITERS: every production write that can reduce effective authority —
 *     a deactivation, a deletion, an erasure, a hub chain link, a role
 *     definition edit — sits in a function that calls the one guard. A new
 *     write path that skips it fails here, the way a stray `hub_roles` grant
 *     fails hub-roles-writers.test.ts. The scan is itself proven by mutation.
 *  3. The pure rules: what strands a hub, and the claim a chain makes.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import type { HubChainState } from '@protocol/schemas/hub-chain'
import {
  CAPABILITIES,
  assertAppendKeepsAdminReaders,
  claimedFromChain,
  claimedFromMembers,
  strandsHub,
  type ClaimedAuthority,
  type EffectiveAuthority,
} from '../../lib/hub-admin'
import vocabulary from '../../../../packages/protocol/hub-chain-permissions.json'

const HUB = 'hub-1'
const ADMIN = ['settings:manage', 'notes:read-all']
const MANAGER = [vocabulary.roleManagement]
const catalog = [
  { id: 'r-admin', permissions: ADMIN, hubId: null },
  { id: 'r-manager', permissions: MANAGER, hubId: null },
  { id: 'r-both', permissions: [...ADMIN, ...MANAGER], hubId: null },
]
const member = (pubkey: string, ...roleIds: string[]) => ({ pubkey, hubRoles: [{ hubId: HUB, roleIds }] })

/** The claim for one capability in `HUB`, out of the batch builder. */
const claimOf = (members: ReturnType<typeof member>[], capability: keyof typeof CAPABILITIES, excluding?: string): ClaimedAuthority =>
  claimedFromMembers(members, catalog, [HUB], excluding).filter(c => c.capability === capability)[0]

describe('the types keep claimed and effective authority apart', () => {
  const effective = (holders: string[]): EffectiveAuthority => ({ hubId: HUB, capability: 'roleManager', holders }) as unknown as EffectiveAuthority

  it('a guard accepts an EffectiveAuthority', () => {
    expect(() => assertAppendKeepsAdminReaders(effective(['a']), effective(['a']))).not.toThrow()
    expect(() => assertAppendKeepsAdminReaders(effective(['a']), effective([]))).toThrow(/no admin/)
  })

  // Never called: these lines exist to be compiled. Each must FAIL to compile,
  // and `@ts-expect-error` turns a line that starts compiling into a typecheck
  // error — so the proof is enforced by `bun run typecheck`, not by running it.
  const compileOnly = (): void => {
    const claimed = claimOf([member('a', 'r-both')], 'roleManager')
    // @ts-expect-error a ClaimedAuthority is not an EffectiveAuthority: it has not been through effectiveAuthority()
    assertAppendKeepsAdminReaders(claimed, claimed)
    // @ts-expect-error a plain list of pubkeys carries neither brand
    assertAppendKeepsAdminReaders(['a'], ['a'])
    // @ts-expect-error a hand-built object cannot name the module-private brand
    assertAppendKeepsAdminReaders({ hubId: HUB, capability: 'adminReader', holders: ['a'] }, { hubId: HUB, capability: 'adminReader', holders: ['a'] })
    // @ts-expect-error the stranding rule takes effective authority too
    strandsHub(null, claimed)
    // @ts-expect-error the intersection runs one way only: an EffectiveAuthority is no ClaimedAuthority
    const asClaimed: ClaimedAuthority = effective(['a'])
    void asClaimed
  }

  it('anything else is refused at compile time', () => {
    expect(compileOnly).toBeTypeOf('function')
  })
})

describe('what strands a hub', () => {
  const holders = (...h: string[]) => ({ holders: h }) as unknown as EffectiveAuthority

  it('refuses a change that leaves nobody, having had somebody', () => {
    expect(strandsHub(holders('a'), holders())).toBe(true)
  })

  it('refuses nobody when nobody must be preserved: before is null', () => {
    expect(strandsHub(null, holders())).toBe(true)
    expect(strandsHub(null, holders('a'))).toBe(false)
  })

  it('never refuses a change that leaves someone, nor wedges a hub that already had nobody', () => {
    expect(strandsHub(holders('a'), holders('b'))).toBe(false)
    expect(strandsHub(holders(), holders())).toBe(false)
  })
})

describe('the claim, by capability — permissions only, never a role name', () => {
  it('claims a capability for whoever holds its permissions, through whichever role', () => {
    const members = [member('admin', 'r-admin'), member('manager', 'r-manager'), member('both', 'r-both'), member('none')]
    expect(claimOf(members, 'adminReader').holders).toEqual(['admin', 'both'])
    expect(claimOf(members, 'roleManager').holders).toEqual(['manager', 'both'])
  })

  it('does not count the excluded user, and claims nothing for an empty hub', () => {
    expect(claimOf([member('both', 'r-both')], 'roleManager', 'both').holders).toEqual([])
    expect(claimOf([], 'adminReader').holders).toEqual([])
  })

  it('splits per hub: a role held in another hub confers nothing here', () => {
    const elsewhere = { pubkey: 'x', hubRoles: [{ hubId: 'hub-2', roleIds: ['r-both'] }] }
    expect(claimOf([elsewhere], 'roleManager').holders).toEqual([])
  })

  const state = (over: Partial<HubChainState>): HubChainState => ({
    hub: HUB,
    head: { seq: 1, hash: 'h' },
    founder: 'f'.repeat(64),
    bootstrap: 0,
    bundles: [],
    members: [],
    userHeads: [],
    groups: [],
    connectors: [],
    rotations: [],
    ...over,
  }) as HubChainState
  const chainMember = (user: string, permissions: string[]) => ({ user, bundles: ['b'], permissions }) as HubChainState['members'][number]

  it('claims, from a chain, every member whose bundles cover the capability, and the founder in bootstrap', () => {
    const s = state({ members: [chainMember('m1', [...ADMIN, ...MANAGER]), chainMember('m2', ADMIN)] })
    expect(claimedFromChain(s, 'roleManager').holders).toEqual(['m1'])
    expect(claimedFromChain(s, 'adminReader').holders).toEqual(['m1', 'm2'])
    expect(claimedFromChain({ ...s, bootstrap: 1 }, 'roleManager').holders).toEqual(['m1', 'f'.repeat(64)])
  })

  it('an empty chain claims nobody: an authority check over nothing establishes nothing', () => {
    expect(claimedFromChain(state({}), 'roleManager').holders).toEqual([])
    expect(claimedFromChain(state({}), 'adminReader').holders).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Every writer that can reduce effective authority goes through the guard
// ---------------------------------------------------------------------------

const REPO = resolve(__dirname, '../../../..')
const SCANNED_ROOTS = ['apps/worker', 'src/server']

/** The guards: calling one of these in the function that writes is what "guarded" means. */
const GUARDS = new Set([
  'assertHubsKeepEffectiveAuthority',
  'assertChainKeepsRoleManagers',
  'assertRoleChangeKeepsAdmins',
  // A pinned wrapper that adds the erasure wording; its own body is checked to call the guard below.
  'assertErasureKeepsHubAdmins',
])

type SiteKind = 'lock' | 'chain-link-write' | 'user-delete' | 'user-state-write'

interface Site {
  file: string
  fn: string
  kind: SiteKind
  guarded: boolean
}

function enclosingFunction(node: ts.Node): ts.Node | undefined {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
      // An arrow inside a method (a transaction callback) belongs to the method.
      const outer = enclosingFunction(p)
      return outer && !ts.isFunctionDeclaration(p) && !ts.isMethodDeclaration(p) ? outer : p
    }
  }
  return undefined
}

function nameOf(fn: ts.Node | undefined): string {
  if (!fn) return '<module>'
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name) return fn.name.getText()
  const parent = fn.parent
  if (parent && ts.isVariableDeclaration(parent)) return parent.name.getText()
  return '<anonymous>'
}

function callsGuard(fn: ts.Node | undefined): boolean {
  if (!fn) return false
  let found = false
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText()
      if (GUARDS.has(callee)) found = true
    }
    if (!found) ts.forEachChild(n, visit)
  }
  visit(fn)
  return found
}

function literalText(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(s => s.literal.text).join('\u0000')
  return undefined
}

/** Every site in `source` that can reduce effective authority, and whether its function calls a guard. */
export function scanSource(file: string, source: string): Site[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const sites: Site[] = []
  const add = (node: ts.Node, kind: SiteKind) => {
    const fn = enclosingFunction(node)
    const fnName = nameOf(fn)
    // A guard is guarded by definition: it is the thing the others must call.
    sites.push({ file, fn: fnName, kind, guarded: GUARDS.has(fnName) || callsGuard(fn) })
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText()
      if (callee === 'lockHubAdminSets') add(node, 'lock')
      // The helpers erasure-user-references.ts removes or shreds a users row through (#3278): the
      // call is the write, so its caller must hold a guard — the helper bodies are pinned below.
      if (callee === 'removeUserRow') add(node, 'user-delete')
      if (callee === 'anonymiseUserRow') add(node, 'user-state-write')
      if (ts.isPropertyAccessExpression(node.expression) && ['update', 'insert', 'delete'].includes(callee) && node.arguments[0]) {
        const table = node.arguments[0].getText().replace(/^schema\./, '')
        if (table === 'hubChainLinks') add(node, 'chain-link-write')
        if (table === 'users' && callee === 'delete') add(node, 'user-delete')
        if (table === 'users' && callee === 'update') {
          // The value the chain writes: an `active` or `status` key, or one this scan cannot read through.
          const set = findSetArgument(node)
          const reads = set && ts.isObjectLiteralExpression(set) && !set.properties.some(p => ts.isSpreadAssignment(p))
          const touches = !reads || (set as ts.ObjectLiteralExpression).properties.some(p => p.name && ['active', 'status'].includes(p.name.getText()))
          if (touches) add(node, 'user-state-write')
        }
      }
    }
    const sql = literalText(node)
    if (sql !== undefined) {
      if (/\bDELETE\s+FROM\s+"?users"?\b/i.test(sql)) add(node, 'user-delete')
      if (/\bUPDATE\s+"?users"?\b[\s\S]*\b(active|status)\s*=(?!=)/i.test(sql)) add(node, 'user-state-write')
      if (/\b(INSERT\s+INTO|DELETE\s+FROM|UPDATE)\s+"?hub_chain_links"?\b/i.test(sql)) add(node, 'chain-link-write')
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return sites
}

/** The argument of the `.set(...)` that follows `update(users)` in the same chain. */
function findSetArgument(updateCall: ts.CallExpression): ts.Expression | undefined {
  const access = updateCall.parent
  if (access && ts.isPropertyAccessExpression(access) && access.name.text === 'set' && access.parent && ts.isCallExpression(access.parent)) {
    return access.parent.arguments[0]
  }
  return undefined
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

/**
 * Sites that write but need no guard, each pinned by file, function and kind
 * with the reason it is not an authority-reducing write.
 */
const UNGUARDED: ReadonlyArray<{ file: string; fn: string; kind: SiteKind; why: string }> = [
  {
    file: 'apps/worker/services/hubs.ts',
    fn: 'insertHubWithFounder',
    kind: 'lock',
    why: 'founds a hub: takes the lock to add its founder, removes nobody. The one hub insert, shared by both entry points (createHub with a genesis, createHubWithoutChain for fixtures, #3237) — neither takes a lock of its own',
  },
  {
    file: 'apps/worker/services/hubs.ts',
    fn: 'purgeHub',
    kind: 'user-delete',
    why: 'deletes the users who belong only to the hub in the transaction that deletes the hub itself: no hub is left to strand',
  },
  {
    file: 'apps/worker/services/erasure-user-references.ts',
    fn: 'removeUserRow',
    kind: 'user-delete',
    why: 'the helper body: every call to it is itself a user-delete site, so each caller (executeErasure, deleteUser) must hold the guard, and purgeHub is pinned above',
  },
  {
    file: 'apps/worker/services/erasure-user-references.ts',
    fn: 'removeUserRow',
    kind: 'user-state-write',
    why: 'the helper body again: it shreds a chain-holder\'s row through anonymiseUserRow, and its own callers hold the guard as above',
  },
  {
    file: 'apps/worker/services/erasure-user-references.ts',
    fn: 'anonymiseUserRow',
    kind: 'user-state-write',
    why: 'the helper body: every call to it is itself a user-state-write site, so each caller must hold the guard',
  },
  {
    file: 'apps/worker/services/hub-chain.ts',
    fn: 'cacheChainRolesOfRegistrant',
    kind: 'lock',
    why: 'a registration takes the shared catalog lock; it adds a cache entry and removes nobody',
  },
]

describe('every write that can reduce effective authority goes through the guard (#3229)', () => {
  const sites = SCANNED_ROOTS.flatMap(root => walk(join(REPO, root)))
    .flatMap(path => scanSource(relative(REPO, path), readFileSync(path, 'utf8')))
  const pinned = (s: Site) => UNGUARDED.some(u => u.file === s.file && u.fn === s.fn && u.kind === s.kind)

  it('finds the writers it claims to police', () => {
    // A scan that finds nothing proves nothing: each guarded writer must be seen.
    const seen = (file: string, kind: SiteKind) => sites.some(s => s.file === file && s.kind === kind && s.guarded)
    expect(seen('apps/worker/services/identity.ts', 'user-state-write'), 'deactivation').toBe(true)
    expect(seen('apps/worker/services/identity.ts', 'user-delete'), 'deletion').toBe(true)
    expect(seen('apps/worker/services/erasure.ts', 'user-state-write'), 'erasure').toBe(true)
    expect(seen('apps/worker/services/hub-chain.ts', 'chain-link-write'), 'chain append').toBe(true)
    expect(seen('apps/worker/lib/hub-admin.ts', 'lock'), 'the guard itself locks').toBe(true)
  })

  it('every site is in a function that calls a guard, or is pinned with its reason', () => {
    const stray = sites.filter(s => !s.guarded && !pinned(s)).map(s => `${s.file} :: ${s.fn} (${s.kind})`)
    expect(stray, 'a write that can take authority away, outside the guard: call assertHubsKeepEffectiveAuthority in its transaction').toEqual([])
  })

  it('every pinned exception is still a site, and not guarded by accident', () => {
    for (const u of UNGUARDED) {
      expect(sites.some(s => s.file === u.file && s.fn === u.fn && s.kind === u.kind), `${u.file} :: ${u.fn} (${u.kind}) is stale`).toBe(true)
    }
  })

  it('the erasure wrapper really calls the guard', () => {
    const source = readFileSync(join(REPO, 'apps/worker/services/erasure.ts'), 'utf8')
    const sf = ts.createSourceFile('erasure.ts', source, ts.ScriptTarget.Latest, true)
    let wrapper: ts.Node | undefined
    const find = (n: ts.Node) => {
      if (ts.isMethodDeclaration(n) && n.name.getText() === 'assertErasureKeepsHubAdmins') wrapper = n
      ts.forEachChild(n, find)
    }
    find(sf)
    expect(wrapper).toBeDefined()
    expect(callsGuard(wrapper) && /assertHubsKeepEffectiveAuthority/.test(wrapper?.getText() ?? '')).toBe(true)
  })

  describe('the scan catches what it claims to (mutation proof)', () => {
    const scan = (code: string) => scanSource('apps/worker/services/stray.ts', code)
    const unguarded = (code: string) => scan(code).filter(s => !s.guarded)

    it('flags a deactivation that skips the guard', () => {
      const code = `class S { async deactivate(pk: string) { await this.db.update(users).set({ active: false }).where(eq(users.pubkey, pk)) } }`
      expect(unguarded(code).map(s => s.kind)).toEqual(['user-state-write'])
    })

    it('passes the same deactivation once its transaction calls the guard', () => {
      const code = `class S { async deactivate(pk: string) { await this.db.transaction(async tx => {
        await assertHubsKeepEffectiveAuthority(tx, pk, before, after, 'deactivate')
        await tx.update(users).set({ active: false }).where(eq(users.pubkey, pk)) }) } }`
      expect(scan(code).map(s => [s.kind, s.guarded])).toEqual([['user-state-write', true]])
    })

    it('flags a status write, an opaque set(), a delete, raw SQL, a chain-link write and a stray lock', () => {
      expect(unguarded(`async function f() { await db.update(users).set({ status: 'erased' }) }`)).toHaveLength(1)
      expect(unguarded(`async function f() { await db.update(users).set(updates) }`)).toHaveLength(1)
      expect(unguarded(`async function f() { await db.delete(users).where(w) }`)).toHaveLength(1)
      expect(unguarded('async function f() { await tx.execute(sql`DELETE FROM users WHERE pubkey = ${p}`) }')).toHaveLength(1)
      expect(unguarded('async function f() { await tx.execute(sql`UPDATE users SET active = false WHERE pubkey = ${p}`) }')).toHaveLength(1)
      expect(unguarded(`async function f() { await tx.insert(hubChainLinks).values(row) }`)).toHaveLength(1)
      expect(unguarded(`async function f() { await lockHubAdminSets(tx, [hubId]) }`)).toHaveLength(1)
    })

    it('does not flag writes that cannot reduce authority', () => {
      expect(scan(`async function f() { await db.update(users).set({ displayName: 'x', updatedAt: now }) }`)).toEqual([])
      expect(scan(`async function f() { await db.update(shifts).set({ active: false }) }`)).toEqual([])
      expect(scan('async function f() { await tx.execute(sql`UPDATE shifts SET active = false`) }')).toEqual([])
      expect(scan(`async function f() { await db.select().from(users) }`)).toEqual([])
    })

    it('a site is pinned by file, function and kind: the same function elsewhere is not excused', () => {
      const [site] = scanSource('apps/worker/services/hubs.ts', `class H { async purgeHub() { await tx.delete(users).where(w) } }`)
      expect(pinned(site)).toBe(true)
      const [moved] = scanSource('apps/worker/services/other.ts', `class H { async purgeHub() { await tx.delete(users).where(w) } }`)
      expect(pinned(moved)).toBe(false)
      const [renamed] = scanSource('apps/worker/services/hubs.ts', `class H { async somethingElse() { await tx.delete(users).where(w) } }`)
      expect(pinned(renamed)).toBe(false)
    })
  })
})
