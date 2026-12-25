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
]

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

  it('names the invite redemption, the one identity write of a public route module', () => {
    expect(desktop).toContain('/invites/redeem')
  })
})
