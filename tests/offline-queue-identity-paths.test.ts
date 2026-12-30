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
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { mountedApi } from '../site/src/utils/worker-routes'
import { cleanupTmpDirs, tmpDir } from './helpers/tmp'

const ROOT = join(import.meta.dir, '..')
afterAll(cleanupTmpDirs)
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

/**
 * Every write route a worker mounts: `METHOD /full/path`, the hub scope written
 * `/hubs/:hubId`. Read by the one route enumerator the repo has
 * (`site/src/utils/worker-routes.ts`), which follows routers mounted by routers and
 * throws, naming the file, on a route or mount it cannot read (#4087).
 */
function mountedWriteRoutes(workerDir = join(ROOT, 'apps/worker')): string[] {
  return mountedApi(workerDir).writeRoutes.map(r => r.replace(' /api', ' ').replace(/(?<=.)\/$/, ''))
}

/** The write routes with a key-material segment (`KEY_MATERIAL_SEGMENT`) among `routes`. */
const keyMaterialWrites = (routes: string[]) =>
  routes.filter(r => r.split(' ')[1].split('/').some(seg => !seg.startsWith(':') && KEY_MATERIAL_SEGMENT.test(seg)))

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
    const keyWrites = keyMaterialWrites(routes)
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

  it('covers every retention write: a late copy would undo the windows saved since and purge data (#3507)', () => {
    const retentionWrites = mountedWriteRoutes().filter(r => r.split(' ')[1].split('/').includes('retention'))
    // Both clients' saves and the orphan delete, so a parser that stops finding them fails here.
    for (const named of [
      'PATCH /hubs/:hubId/retention',
      'PATCH /hubs/:hubId/retention/platform-floors',
      'POST /hubs/:hubId/retention/orphans/delete',
    ]) expect(retentionWrites).toContain(named)
    expect(retentionWrites.filter(r => !coveredByList(r.split(' ')[1]))).toEqual([])
  })

  it('names the invite redemption, the one identity write of a public route module', () => {
    expect(desktop).toContain('/invites/redeem')
  })
})

/**
 * The audit above is only as good as the routes it reads (#4087). Each form of
 * route declaration is injected into a throwaway worker and must come out as a
 * key-material write the audit sees — a form it cannot read must throw, never pass.
 */
describe('the key-material route audit reads every form a route can be declared in (#4087)', () => {

  /** A worker whose `app.ts` mounts `routes/leaf.ts` (and what the test adds) under `/api`. */
  function workerWith(files: Record<string, string>, appMount = "import { leaf } from './routes/leaf'\napi.route('/leaf', leaf)"): string {
    const dir = tmpDir('route-audit-')
    const write = (name: string, text: string) => {
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(join(dir, name), text)
    }
    write('app.ts', `import { Hono } from 'hono'\n${appMount.split('\n')[0]}\nconst app = new Hono()\nconst api = new Hono()\n${appMount.split('\n').slice(1).join('\n')}\napp.route('/api', api)\n`)
    for (const [name, text] of Object.entries(files)) write(name, text)
    return dir
  }
  const leaf = (body: string) => `import { Hono } from 'hono'\nexport const leaf = new Hono()\n${body}\n`

  it.each([
    ['single quotes', "leaf.post('/grant-key', h)"],
    ['double quotes', 'leaf.post("/grant-key", h)'],
    ['a template literal without interpolation', 'leaf.post(`/grant-key`, h)'],
    ['a path on the next line', "leaf.post(\n  \"/grant-key\",\n  h)"],
  ])('catches a key-material write declared with %s', (_form, declaration) => {
    const routes = mountedWriteRoutes(workerWith({ 'routes/leaf.ts': leaf(declaration) }))
    expect(keyMaterialWrites(routes)).toEqual(['POST /leaf/grant-key'])
    expect(routes.filter(r => !(r in KEY_SEGMENT_EXEMPT) && keyMaterialWrites([r]).length && !coveredByList(r.split(' ')[1]))).toEqual(['POST /leaf/grant-key'])
  })

  it('catches a key-material write in a router mounted by a router, at the nested path', () => {
    const dir = workerWith({
      'routes/leaf.ts': `import { Hono } from 'hono'\nimport { inner } from './inner'\nexport const leaf = new Hono()\nleaf.route("/nested", inner)\n`,
      'routes/inner.ts': `import { Hono } from 'hono'\nexport const inner = new Hono()\ninner.put(\`/seal-envelope\`, h)\n`,
    })
    expect(keyMaterialWrites(mountedWriteRoutes(dir))).toEqual(['PUT /leaf/nested/seal-envelope'])
  })

  it('throws, naming the file, on an interpolated template path', () => {
    const dir = workerWith({ 'routes/leaf.ts': leaf('const seg = "grant"\nleaf.post(`/${seg}-key`, h)') })
    expect(() => mountedWriteRoutes(dir)).toThrow(/leaf\.ts registers a route at an interpolated path/)
  })

  it('throws, naming the file, on a path that is not a literal', () => {
    const dir = workerWith({ 'routes/leaf.ts': leaf('const p = "/grant-key"\nleaf.post(p, h)') })
    expect(() => mountedWriteRoutes(dir)).toThrow(/leaf\.ts: leaf\.post\(\) is called with a path that is not a string literal/)
  })

  it('throws, naming the file, on a router mounted from a file it cannot follow', () => {
    const dir = workerWith({ 'routes/leaf.ts': `import { Hono } from 'hono'\nimport { inner } from '@worker/elsewhere'\nexport const leaf = new Hono()\nleaf.route('/nested', inner)\n` })
    expect(() => mountedWriteRoutes(dir)).toThrow(/leaf\.ts mounts inner at \/api\/leaf\/nested/)
  })

  it('throws, naming the file, on a mount whose prefix is not a literal', () => {
    const dir = workerWith({ 'routes/leaf.ts': `import { Hono } from 'hono'\nexport const leaf = new Hono()\nconst inner = new Hono()\nleaf.route(prefix, inner)\n` })
    expect(() => mountedWriteRoutes(dir)).toThrow(/leaf\.ts: leaf\.route\(prefix/)
  })

  it('throws, naming the file, on a route chained onto another registration', () => {
    const dir = workerWith({ 'routes/leaf.ts': leaf("leaf.get('/a', h)\n  .post('/grant-key', h)") })
    expect(() => mountedWriteRoutes(dir)).toThrow(/leaf\.ts chains a route registration/)
  })

  it('throws, naming the file, on .on()', () => {
    const dir = workerWith({ 'routes/leaf.ts': leaf("leaf.on('POST', '/grant-key', h)") })
    expect(() => mountedWriteRoutes(dir)).toThrow(/leaf\.ts registers a route with \.on\(\)/)
  })
})

