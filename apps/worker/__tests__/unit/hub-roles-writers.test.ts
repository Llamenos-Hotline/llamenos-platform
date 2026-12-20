/**
 * `users.hub_roles` has ONE writer of role grants (#3185).
 *
 * `hub_roles` is a cache of what each hub's verified authority chain grants
 * (services/hub-chain.ts). Reader sets, membership, routing and the
 * permission guards read it, so a grant written by any other path leaves a user
 * the server believes in and no client does — or the reverse: an admin every
 * client sees and the server never seals to. #3133 found three such paths by
 * review; this test makes a fourth fail the build instead.
 *
 * It scans the production source (apps/worker and src/server, tests excluded)
 * for any write to the column and fails on every one that is not on the
 * allowlist below:
 *
 *  - TypeScript: a `hubRoles` property in the value of a `.set()` / `.values()`
 *    / `.onConflictDoUpdate()` call or of a row typed `$inferInsert`, an
 *    assignment to `.hubRoles`, and an update or insert of `users` whose values
 *    are not a literal the scan can read (a variable, a call, a spread);
 *  - raw SQL: any literal that assigns `hub_roles`, or updates or inserts
 *    `users`, because a statement the scan cannot parse as a removal could grant.
 *
 * What it allows, and why each is not a second grant writer:
 *  - the derivation, `cacheChainRoles` in services/hub-chain.ts — THE writer;
 *  - the removal-only sites (hub deletion, hub shred, erasure): each writes `[]`
 *    or a statement that can only filter entries OUT of the existing array,
 *    checked below by shape rather than by trust;
 *  - the chainless-hub founder grant in `HubService.createHub`, pinned by its
 *    exact text below: a hub created with no genesis has no chain to derive
 *    from. No route reaches it — the client paths, the dev surface and the
 *    sample seeder all found hubs with a signed genesis and sign members in
 *    (#3139, services/dev-fixtures.ts) — only service-level test fixtures do.
 *
 * To add a site, it must be one of those kinds — never a new grant path.
 * A new grant goes through the chain: sign a link, append it, let
 * `cacheChainRoles` derive the cache.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const REPO = resolve(__dirname, '../../../..')
const SCANNED_ROOTS = ['apps/worker', 'src/server']

type Kind = 'derivation' | 'removal'

interface Site {
  file: string
  kind: 'property' | 'assignment' | 'opaque-values' | 'sql'
  /** The source text of the written value, or the SQL text. */
  text: string
}

/** A call whose argument is the value written to a table row. */
const WRITE_CALLS = new Set(['set', 'values', 'onConflictDoUpdate'])

function literalText(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(s => s.literal.text).join('\u0000')
  return undefined
}

/** True when `node` is, at any depth, the value of a column write. */
function inWritePosition(node: ts.Node): boolean {
  for (let child: ts.Node = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (
      ts.isCallExpression(parent) &&
      ts.isPropertyAccessExpression(parent.expression) &&
      WRITE_CALLS.has(parent.expression.name.text) &&
      parent.arguments.some(a => a === child)
    ) {
      return true
    }
    if (ts.isVariableDeclaration(parent) && parent.type?.getText().includes('inferInsert')) return true
    if ((ts.isFunctionDeclaration(parent) || ts.isArrowFunction(parent) || ts.isMethodDeclaration(parent)) && parent.type?.getText().includes('inferInsert')) {
      return true
    }
  }
  return false
}

/** `.update(users)` / `.insert(users)` at the root of a `.set(...)` / `.values(...)` chain. */
function writesUsersTable(call: ts.CallExpression): boolean {
  let expr: ts.Expression = call
  while (ts.isCallExpression(expr) || ts.isPropertyAccessExpression(expr)) {
    if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
      const name = expr.expression.name.text
      const arg = expr.arguments[0]
      if ((name === 'update' || name === 'insert') && arg && /^(schema\.)?users$/.test(arg.getText())) return true
      expr = expr.expression.expression
    } else if (ts.isPropertyAccessExpression(expr)) {
      expr = expr.expression
    } else {
      return false
    }
  }
  return false
}

/** Every write to `hub_roles` the scan can see in one source file. */
export function scanSource(file: string, source: string): Site[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const sites: Site[] = []
  const visit = (node: ts.Node) => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && node.name.getText() === 'hubRoles' && inWritePosition(node)) {
      sites.push({ file, kind: 'property', text: ts.isPropertyAssignment(node) ? node.initializer.getText() : 'hubRoles' })
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ((ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'hubRoles') ||
        (ts.isElementAccessExpression(node.left) && node.left.argumentExpression.getText().replace(/['"`]/g, '') === 'hubRoles'))
    ) {
      sites.push({ file, kind: 'assignment', text: node.right.getText() })
    }
    // The values of a users write must be a literal this scan reads through.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['set', 'values'].includes(node.expression.name.text) && writesUsersTable(node)) {
      const arg = node.arguments[0]
      const rows = arg && ts.isArrayLiteralExpression(arg) ? [...arg.elements] : arg ? [arg] : []
      for (const row of rows) {
        if (!ts.isObjectLiteralExpression(row) || row.properties.some(p => ts.isSpreadAssignment(p))) {
          sites.push({ file, kind: 'opaque-values', text: row.getText() })
        }
      }
    }
    const sql = literalText(node)
    if (sql !== undefined && (/\bhub_roles\s*=(?!=)/i.test(sql) || /\b(UPDATE|INSERT\s+INTO)\s+"?users"?\b/i.test(sql) || /jsonb_set\s*\(\s*(\w+\.)?hub_roles/i.test(sql))) {
      sites.push({ file, kind: 'sql', text: sql })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return sites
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
 * A removal can only take entries out: `[]`, or the filter statement
 * `SET hub_roles = (SELECT COALESCE(jsonb_agg(hr), '[]') FROM jsonb_array_elements(hub_roles) hr WHERE hr->>'hubId' != …)`.
 */
function isRemoval(site: Site): boolean {
  if (site.kind === 'property') return site.text === '[]'
  if (site.kind !== 'sql') return false
  return /SET\s+hub_roles\s*=\s*\(\s*SELECT\s+COALESCE\(\s*jsonb_agg\(hr\)\s*,\s*'\[\]'::jsonb\)\s+FROM\s+jsonb_array_elements\(hub_roles\)\s+AS\s+hr\s+WHERE\s+hr->>'hubId'\s*!=/i.test(site.text.replace(/\s+/g, ' '))
}

/** The allowlist: file → what kind of writer it is, and how many sites it may hold. */
const ALLOWED: Record<string, { kind: Kind; sites: number }> = {
  // THE writer: derives each cache entry from the crate-verified chain state.
  'apps/worker/services/hub-chain.ts': { kind: 'derivation', sites: 1 },
  // Hub deletion (purgeHub): drops the deleted hub from every remaining user.
  'apps/worker/services/hubs.ts': { kind: 'removal', sites: 1 },
  // Hub shred: drops the shredded hub from every remaining user.
  'apps/worker/services/hub-shred.ts': { kind: 'removal', sites: 1 },
  // Erasure anonymises the user row (anonymiseUserRow): hub_roles becomes [].
  'apps/worker/services/erasure-user-references.ts': { kind: 'removal', sites: 1 },
}

/**
 * The one grant outside the derivation, allowed by exact file and text, each
 * entry exactly once: `HubService.createHub` giving a CHAINLESS hub's founder
 * the roles it validated confer admin (`founderRoleIds`), for this hub only.
 * Only service-level test fixtures create a hub without a genesis (#3139).
 * Any other write in services/hubs.ts must still prove itself a removal.
 */
const FIXTURE_SITES: ReadonlyArray<{ file: string; text: string }> = [
  {
    file: 'apps/worker/services/hubs.ts',
    text: 'replaceHubRole((founderRow.hubRoles as HubRoleAssignment[] | null) ?? [], hub.id, founderRoleIds, Object.fromEntries(founderRoleIds.map(id => [id, CATALOG_VERSION])))',
  },
]
const isFixtureSite = (s: Site) => s.kind === 'property' && FIXTURE_SITES.some(f => f.file === s.file && f.text === s.text)

/**
 * Users writes whose values are not an inline literal, allowed by exact text.
 * Each is safe because what feeds it is itself scanned: `updates` is only ever
 * filled by statements in services/identity.ts, where an assignment to
 * `.hubRoles` is a stray write, and `platformAdminRow` is a function returning a
 * row typed `$inferInsert`, whose literal is scanned for a `hubRoles` property.
 */
const OPAQUE_ALLOWED: ReadonlyArray<{ file: string; text: string }> = [
  { file: 'apps/worker/services/identity.ts', text: 'updates' },
  { file: 'apps/worker/services/identity.ts', text: 'platformAdminRow(adminPubkey, this.sealName(adminPubkey, DEFAULT_ADMIN_NAME))' },
  { file: 'apps/worker/services/identity.ts', text: 'platformAdminRow(this.adminPubkey, this.sealName(this.adminPubkey, DEFAULT_ADMIN_NAME))' },
]

describe('users.hub_roles has one grant writer (#3185)', () => {
  const scanned = SCANNED_ROOTS.flatMap(root => walk(join(REPO, root)))
    .flatMap(path => scanSource(relative(REPO, path), readFileSync(path, 'utf8')))
    .filter(s => !(s.kind === 'opaque-values' && OPAQUE_ALLOWED.some(a => a.file === s.file && a.text === s.text)))
  const sites = scanned.filter(s => !isFixtureSite(s))

  it('scans the production source, and finds the writers the allowlist names', () => {
    // A scan that finds nothing proves nothing: every allowlisted file must be seen.
    const seen = new Set(sites.map(s => s.file))
    for (const file of Object.keys(ALLOWED)) expect(seen.has(file), `${file} holds no scanned write: the allowlist is stale`).toBe(true)
  })

  it('the chainless-hub founder grant is found exactly once, as pinned', () => {
    // Stale (the text drifted or the site is gone) and duplicated both fail.
    for (const f of FIXTURE_SITES) {
      expect(scanned.filter(s => s.kind === 'property' && s.file === f.file && s.text === f.text), `${f.file}: ${f.text}`).toHaveLength(1)
    }
  })

  it('every write to hub_roles is on the allowlist, within its site count', () => {
    const stray = sites.filter(s => !(s.file in ALLOWED))
    expect(stray, 'a write to users.hub_roles outside the allowlist: grants go through the hub chain (cacheChainRoles)').toEqual([])
    for (const [file, { sites: max }] of Object.entries(ALLOWED)) {
      expect(sites.filter(s => s.file === file).length, file).toBeLessThanOrEqual(max)
    }
  })

  it('a removal-only site can only remove, and the pinned fixture and the derivation are the only other writers', () => {
    for (const site of sites) {
      const { kind } = ALLOWED[site.file] ?? { kind: undefined }
      if (kind === 'removal') expect(isRemoval(site), `${site.file} is on the removal list but does not provably only remove: ${site.text}`).toBe(true)
    }
  })

  describe('the scan itself catches what it claims to', () => {
    const scan = (code: string) => scanSource('apps/worker/services/stray.ts', code)

    it('flags a stray .set({ hubRoles })', () => {
      expect(scan(`await tx.update(users).set({ hubRoles, updatedAt: now }).where(eq(users.pubkey, p))`)).toHaveLength(1)
      expect(scan(`await tx.update(users).set({ hubRoles: [{ hubId: h, roleIds: ['role-hub-admin'] }] })`)).toHaveLength(1)
    })

    it('flags hubRoles in an insert, an upsert and a typed row', () => {
      expect(scan(`await db.insert(users).values({ pubkey, hubRoles: grants })`)).toHaveLength(1)
      expect(scan(`await db.insert(users).values(row).onConflictDoUpdate({ target: users.pubkey, set: { hubRoles: grants } })`).some(s => s.kind === 'property')).toBe(true)
      expect(scan(`const row: typeof users.$inferInsert = { pubkey, hubRoles: grants }`)).toHaveLength(1)
      expect(scan(`function row(): typeof users.$inferInsert { return { pubkey, hubRoles: grants } }`)).toHaveLength(1)
    })

    it('flags an assignment to .hubRoles, and values it cannot read through', () => {
      expect(scan(`updates.hubRoles = grants`)).toHaveLength(1)
      expect(scan(`updates['hubRoles'] = grants`)).toHaveLength(1)
      expect(scan(`await db.update(users).set(updates).where(w)`).map(s => s.kind)).toEqual(['opaque-values'])
      expect(scan(`await db.insert(users).values({ ...base, pubkey })`).map(s => s.kind)).toEqual(['opaque-values'])
    })

    it('flags raw SQL that assigns hub_roles or writes users', () => {
      expect(scan('await tx.execute(sql`UPDATE users SET hub_roles = ${json} WHERE pubkey = ${p}`)')).not.toHaveLength(0)
      expect(scan('await tx.execute(sql`INSERT INTO users (pubkey, hub_roles) VALUES (${p}, ${json})`)')).not.toHaveLength(0)
      expect(scan('await tx.execute(sql`UPDATE users SET x = jsonb_set(hub_roles, \'{0}\', ${v})`)')).not.toHaveLength(0)
    })

    it('does not flag reads, or writes to other columns', () => {
      expect(scan(`await db.select({ hubRoles: users.hubRoles }).from(users)`)).toEqual([])
      expect(scan(`adminStateOf({ active: true, status: 'active', hubRoles: current.hubRoles })`)).toEqual([])
      expect(scan(`await db.update(users).set({ displayName: 'x', active: false }).where(w)`)).toEqual([])
      expect(scan('await tx.execute(sql`SELECT 1 FROM users u, jsonb_array_elements(u.hub_roles) AS hr WHERE hr->>\'hubId\' = ${h}`)')).toEqual([])
    })

    it('accepts the chainless-hub founder grant only by its exact text and file', () => {
      const pinned = `await tx.update(users).set({ hubRoles: ${FIXTURE_SITES[0].text}, updatedAt: now })`
      expect(scanSource(FIXTURE_SITES[0].file, pinned).filter(isFixtureSite)).toHaveLength(1)
      expect(scanSource('apps/worker/services/roles.ts', pinned).filter(isFixtureSite)).toEqual([])
      const widened = scanSource(FIXTURE_SITES[0].file, `await tx.update(users).set({ hubRoles: replaceHubRole(current, hub.id, ['role-hub-admin']) })`)
      expect(widened.filter(isFixtureSite)).toEqual([])
      expect(isRemoval(widened[0])).toBe(false)
      // The catalogue bound is part of the pinned text (#3648): the same grant
      // under any other bound — a variable, another version — is not the fixture.
      for (const bound of ['foundedUnder', 'Object.fromEntries(founderRoleIds.map(id => [id, CATALOG_VERSION + 1]))']) {
        const rebound = FIXTURE_SITES[0].text.replace('Object.fromEntries(founderRoleIds.map(id => [id, CATALOG_VERSION]))', bound)
        expect(rebound).not.toBe(FIXTURE_SITES[0].text)
        expect(scanSource(FIXTURE_SITES[0].file, `await tx.update(users).set({ hubRoles: ${rebound}, updatedAt: now })`).filter(isFixtureSite)).toEqual([])
      }
    })

    it('does not accept a statement that could grant as a removal', () => {
      const granting = scan('await tx.execute(sql`UPDATE users SET hub_roles = hub_roles || ${json}::jsonb`)')[0]
      expect(isRemoval(granting)).toBe(false)
      expect(isRemoval({ file: 'x', kind: 'property', text: '[{ hubId: h, roleIds: [] }]' })).toBe(false)
    })
  })
})
