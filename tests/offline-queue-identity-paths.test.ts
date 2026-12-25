// @suite: repo
/**
 * One list of routes no offline queue may hold, on all three platforms (#4083).
 *
 * Desktop (`src/client/lib/offline-queue.ts`), iOS (`OfflineQueue.swift`) and
 * Android (`OfflineQueue.kt`) each carry `NEVER_QUEUED_IDENTITY_PATHS`; each
 * platform's own unit tests prove its queue refuses them. This file proves the
 * three lists are the same, entry for entry, and that every server route module
 * of the identity class is mounted at a path the list covers — so moving one of
 * those mounts, or dropping an entry on one platform, fails here.
 *
 * The lists are read as text: importing the desktop module would pull in Tauri.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')

/** The string literals of the array literal that follows `name`'s declaration in `source`. */
function listAfter(source: string, name: string, path: string): string[] {
  const at = source.indexOf(name)
  if (at < 0) throw new Error(`${path} declares no ${name}`)
  const open = source.indexOf('[', source.indexOf('=', at))
  const openParen = source.indexOf('(', source.indexOf('=', at))
  const start = openParen >= 0 && openParen < open ? openParen : open
  const close = source.indexOf(start === openParen ? ')' : ']', start)
  const body = source.slice(start + 1, close)
  return [...body.matchAll(/"([^"]*)"|'([^']*)'/g)].map(m => m[1] ?? m[2])
}

const desktop = listAfter(read('src/client/lib/offline-queue.ts'), 'export const NEVER_QUEUED_IDENTITY_PATHS', 'offline-queue.ts')
const ios = listAfter(read('apps/ios/Sources/Services/OfflineQueue.swift'), 'static let neverQueuedIdentityPaths', 'OfflineQueue.swift')
const android = listAfter(
  read('apps/android/app/src/main/java/org/llamenos/hotline/service/OfflineQueue.kt'),
  'val NEVER_QUEUED_IDENTITY_PATHS',
  'OfflineQueue.kt',
)

/**
 * The server's identity-class route modules (apps/worker/app.ts): what each
 * signs, seals or authorises is a protocol step, never a write to replay.
 */
const IDENTITY_ROUTE_MODULES = [
  'authRoutes',
  'webauthnRoutes',
  'provisioningRoutes',
  'sigchainRoutes',
  'pukRoutes',
  'devicesRoutes',
  'adminDevicesRoutes',
  'sessionRoutes',
  'recoveryGroupRoutes.public',
  'recoveryGroupRoutes.authenticated',
  'groupKeysRoutes',
  'hubChainRoutes',
  'mlsRoutes',
]

/**
 * A literal route segment that names key material, a grant, an envelope or a
 * chain link (#4083). Every write route with one must be on the list; the
 * `:param` segments are not read (`:targetPubkey` names no key write).
 */
const KEY_MATERIAL_SEGMENT = /chain|envelope|grant|epoch|wrap|key|seal|claim|share|lockdown/i

/**
 * Write routes with such a segment that no client sends and so no offline queue
 * ever sees, each with why.
 */
const KEY_SEGMENT_EXEMPT: Record<string, string> = {
  'POST /test-crypto/hub-chain': 'dev-only test route (devRoutes), refused outside a test environment; no client calls it',
  'POST /test-simulate/signal-unknown-envelope': 'dev-only simulation of an inbound Signal delivery; "envelope" is the Signal message, not key material',
}

/** Mirrors `routeSegments` + `isIdentityPath` (src/client/lib/offline-queue.ts), with `:param` as `*`. */
function coveredByList(route: string): boolean {
  let segments = route.split('/').filter(Boolean).map(s => (s.startsWith(':') ? '*' : s))
  if (segments.length >= 3 && segments[0] === 'hubs') segments = segments.slice(2)
  return desktop.some(pattern => {
    const want = pattern.split('/').filter(Boolean)
    return want.length <= segments.length && want.every((part, i) => part === '*' || segments[i] === '*' || part === segments[i])
  })
}

/** Every write route the server mounts: `METHOD /full/path`, the hub scope written `/hubs/:hubId`. */
function mountedWriteRoutes(): string[] {
  const app = read('apps/worker/app.ts')
  const files = new Map<string, string>()
  for (const m of app.matchAll(/^import ([\w\s,{}]+?) from '\.\/((?:routes|messaging)\/[\w/-]+)'/gm)) {
    const [, clause, file] = m
    const named = clause.match(/\{([^}]*)\}/)?.[1] ?? ''
    const fallback = clause.replace(/\{[^}]*\}/, '').replace(/,/g, '').trim()
    if (fallback) files.set(fallback, file)
    for (const n of named.split(',').map(x => x.trim()).filter(Boolean)) files.set(n.split(/\s+as\s+/).pop()!, file)
  }
  const routes: string[] = []
  for (const m of app.matchAll(/(\w+)\.route\('([^']+)', (\w+)(?:\.\w+)?\)/g)) {
    const [, receiver, mount, module] = m
    if (['api', 'authenticated', 'hubScoped'].includes(module)) continue // the sub-app mounts themselves
    const file = files.get(module)
    if (!file) throw new Error(`apps/worker/app.ts mounts ${module}, imported from no route file this test can read`)
    const source = read(`apps/worker/${file}.ts`)
    for (const r of source.matchAll(/\b\w+\.(post|put|patch|delete)\(\s*'([^']*)'/g)) {
      const path = (receiver === 'hubScoped' ? '/hubs/:hubId' : '') + (mount === '/' ? '' : mount) + (r[2] === '/' ? '' : r[2])
      routes.push(`${r[1].toUpperCase()} ${path || '/'}`)
    }
  }
  return routes
}

describe('NEVER_QUEUED_IDENTITY_PATHS (#4083)', () => {
  it('is a non-empty list on desktop', () => {
    expect(desktop.length).toBeGreaterThan(0)
  })

  it('is the same list, in the same order, on iOS', () => {
    expect(ios).toEqual(desktop)
  })

  it('is the same list, in the same order, on Android', () => {
    expect(android).toEqual(desktop)
  })

  it('covers the mount of every identity-class route module', () => {
    const app = read('apps/worker/app.ts')
    const covered = (mount: string) => {
      const segments = mount.split('/').filter(Boolean).map(s => (s.startsWith(':') ? '*' : s))
      return desktop.some(pattern => {
        const want = pattern.split('/').filter(Boolean)
        return want.length <= segments.length && want.every((part, i) => part === '*' || part === segments[i])
      })
    }
    for (const module of IDENTITY_ROUTE_MODULES) {
      const escaped = module.replace(/[.]/g, '\\.')
      const mounts = [...app.matchAll(new RegExp(`\\.route\\('([^']+)', ${escaped}\\)`, 'g'))].map(m => m[1])
      expect(mounts.length, `${module} is mounted in apps/worker/app.ts`).toBeGreaterThan(0)
      for (const mount of mounts) expect(covered(mount), `${module} at ${mount}`).toBe(true)
    }
  })

  it('covers every write route that names key material, a grant, an envelope or a chain link', () => {
    const routes = mountedWriteRoutes()
    expect(routes.length).toBeGreaterThan(100)
    const keyWrites = routes.filter(r => r.split(' ')[1].split('/').some(seg => !seg.startsWith(':') && KEY_MATERIAL_SEGMENT.test(seg)))
    // The ones #4083 named, so a parser that stops finding them fails here rather than passing on nothing.
    for (const named of [
      'POST /hubs/:hubId/chain',
      'POST /hubs/:hubId/conversations/:id/thread-keys',
      'POST /hubs/:hubId/conversations/:id/claim',
      'POST /hubs/:hubId/reports/:id/assignee-envelopes',
      'POST /puk/envelopes',
      'POST /users/:targetPubkey/sigchain',
    ]) expect(keyWrites).toContain(named)
    const uncovered = keyWrites.filter(r => !(r in KEY_SEGMENT_EXEMPT) && !coveredByList(r.split(' ')[1]))
    expect(uncovered).toEqual([])
    for (const exempt of Object.keys(KEY_SEGMENT_EXEMPT)) expect(keyWrites, `${exempt} is still mounted`).toContain(exempt)
  })

  it('holds back the hub creation, which carries the hub chain\'s genesis, and nothing under a hub by its scope alone', () => {
    expect(coveredByList('/hubs')).toBe(true)
    expect(coveredByList('/hubs/:hubId/notes')).toBe(false)
    expect(coveredByList('/hubs/:hubId/chain')).toBe(true)
  })

  it('names the invite redemption, the one identity write of a public route module', () => {
    expect(desktop).toContain('/invites/redeem')
  })
})
