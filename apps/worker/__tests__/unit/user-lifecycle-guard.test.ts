/**
 * The two ends of an identity's life are guarded, as a class (#4185).
 *
 * Erasure is final for a key: whatever removes a `users` row leaves the keyed erased-actor
 * marker in the same transaction, and whatever creates one refuses a key that carries it. A
 * path that does neither reads as fine today and re-opens the hole the day someone adds it, so
 * this walks every non-test source file under the worker and the server entrypoint:
 *
 *  - every DELETE of `users` is inside `removeUserRow`, and `removeUserRow` writes the marker
 *    (`markErasedActor`) and takes the identity's lock before it touches the row;
 *  - every INSERT into `users` is in a function that refuses an erased key first
 *    (`refuseErasedKey` / `assertKeyNotErased`);
 *  - nothing writes a `users` row through raw SQL, which this scan could not read.
 *
 * The scan itself is proven against sources written to fail it, so it cannot go quiet.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const ROOTS = ['apps/worker', 'src/server']
const SKIPPED_DIRS = new Set(['node_modules', '__tests__', 'generated'])

type Kind = 'users-delete' | 'users-insert' | 'users-raw-sql'
interface Site { file: string; fn: string; kind: Kind; hasMarker: boolean; hasLock: boolean; hasRefusal: boolean }

function enclosingFunction(node: ts.Node): ts.Node {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      // An arrow/function expression is a callback inside a named function: the name is the outer one's.
      if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) continue
      return n
    }
  }
  return node.getSourceFile()
}

function nameOf(fn: ts.Node): string {
  return (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name ? fn.name.getText() : '<module>'
}

function callsOf(fn: ts.Node): Set<string> {
  const calls = new Set<string>()
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      calls.add(ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText())
    }
    const text = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : ts.isTemplateExpression(n) ? n.head.text : undefined
    if (text && /pg_advisory_xact_lock\(/.test(text)) calls.add('pg_advisory_xact_lock')
    ts.forEachChild(n, visit)
  }
  visit(fn)
  return calls
}

export function scanSource(file: string, source: string): Site[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const sites: Site[] = []
  const add = (node: ts.Node, kind: Kind) => {
    const fn = enclosingFunction(node)
    const calls = callsOf(fn)
    sites.push({
      file,
      fn: nameOf(fn),
      kind,
      hasMarker: calls.has('markErasedActor'),
      hasLock: calls.has('pg_advisory_xact_lock'),
      hasRefusal: calls.has('refuseErasedKey') || calls.has('assertKeyNotErased'),
    })
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments[0]) {
      const table = node.arguments[0].getText().replace(/^schema\./, '')
      if (table === 'users' && node.expression.name.text === 'delete') add(node, 'users-delete')
      if (table === 'users' && node.expression.name.text === 'insert') add(node, 'users-insert')
    }
    const sql = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map(s => s.literal.text).join(' ') : undefined
    if (sql !== undefined && /\b(DELETE\s+FROM|INSERT\s+INTO)\s+"?users"?\b/i.test(sql)) add(node, 'users-raw-sql')
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return sites
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : sourceFiles(join(dir, entry.name))
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [join(dir, entry.name)] : []
  })
}

const allSites = ROOTS.flatMap(root => sourceFiles(join(REPO_ROOT, root)))
  .flatMap(file => scanSource(relative(REPO_ROOT, file), readFileSync(file, 'utf8')))

describe('the scan itself', () => {
  it('finds an unmarked delete, an unrefused insert and raw SQL', () => {
    const bad = scanSource('x.ts', `
      async function purge(tx) { await tx.delete(users).where(x) }
      async function add(tx) { await tx.insert(users).values({}) }
      async function raw(tx) { await tx.execute(sql\`DELETE FROM users WHERE pubkey = \${p}\`) }
    `)
    expect(bad.map(s => [s.fn, s.kind, s.hasMarker, s.hasRefusal])).toEqual([
      ['purge', 'users-delete', false, false],
      ['add', 'users-insert', false, false],
      ['raw', 'users-raw-sql', false, false],
    ])
  })

  it('reads a marked delete and a refused insert inside callbacks as guarded', () => {
    const good = scanSource('x.ts', `
      async function removeUserRow(tx) { await tx.execute(sql\`SELECT pg_advisory_xact_lock(1)\`); await markErasedActor(tx); await tx.delete(users) }
      async function add(db) { await db.transaction(async (tx) => { await this.refuseErasedKey(tx, p); await tx.insert(users).values({}) }) }
    `)
    expect(good.map(s => [s.fn, s.hasMarker, s.hasLock, s.hasRefusal])).toEqual([
      ['removeUserRow', true, true, false],
      ['add', false, false, true],
    ])
  })
})

describe('every path that ends or begins a user row is guarded (#4185)', () => {
  it('finds the sites it is meant to guard', () => {
    expect(allSites.filter(s => s.kind === 'users-delete').length).toBeGreaterThanOrEqual(1)
    expect(allSites.filter(s => s.kind === 'users-insert').length).toBeGreaterThanOrEqual(5)
  })

  it('deletes a users row only in removeUserRow, which marks the key erased under the identity lock', () => {
    const deletes = allSites.filter(s => s.kind === 'users-delete')
    expect(deletes.filter(s => s.fn !== 'removeUserRow' || !s.file.endsWith('services/erasure-user-references.ts')).map(s => `${s.file}:${s.fn}`)).toEqual([])
    for (const site of deletes) {
      expect(site.hasMarker, `${site.file}:${site.fn} must write the erased-actor marker`).toBe(true)
      expect(site.hasLock, `${site.file}:${site.fn} must hold the identity lock`).toBe(true)
    }
  })

  it('inserts a users row only after refusing an erased key', () => {
    const unguarded = allSites.filter(s => s.kind === 'users-insert' && !s.hasRefusal).map(s => `${s.file}:${s.fn}`)
    expect(unguarded).toEqual([])
  })

  it('writes no users row through raw SQL', () => {
    expect(allSites.filter(s => s.kind === 'users-raw-sql').map(s => `${s.file}:${s.fn}`)).toEqual([])
  })
})
