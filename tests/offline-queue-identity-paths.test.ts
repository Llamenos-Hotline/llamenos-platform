// @suite: repo
/**
 * The routes no offline queue may hold, the same on all three platforms:
 * identity steps (#4083), real-time actions (#4297) and writes that cannot be
 * taken back (#4247).
 *
 * Desktop (`src/client/lib/offline-queue.ts`), iOS (`OfflineQueue.swift`) and
 * Android (`OfflineQueue.kt`) each carry the three lists; each platform's own
 * unit tests prove its queue refuses them. This file proves the lists are the
 * same, entry for entry, and that they cover every server route of their class
 * — so moving a mount, or dropping an entry on one platform, fails here.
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

const DESKTOP = 'src/client/lib/offline-queue.ts'
const IOS = 'apps/ios/Sources/Services/OfflineQueue.swift'
const ANDROID = 'apps/android/app/src/main/java/org/llamenos/hotline/service/OfflineQueue.kt'

/** The three never-queue lists, by the name each client declares them under. */
const LISTS = {
  identity: ['NEVER_QUEUED_IDENTITY_PATHS', 'neverQueuedIdentityPaths'],
  realtime: ['NEVER_QUEUED_REALTIME_PATHS', 'neverQueuedRealtimePaths'],
  irreversible: ['NEVER_QUEUED_IRREVERSIBLE_PATHS', 'neverQueuedIrreversiblePaths'],
} as const
const listsOf = ([constant, swift]: readonly [string, string]) => ({
  desktop: listAfter(read(DESKTOP), `export const ${constant}`, DESKTOP),
  ios: listAfter(read(IOS), `static let ${swift}`, IOS),
  android: listAfter(read(ANDROID), `val ${constant}`, ANDROID),
})
const { desktop } = listsOf(LISTS.identity)
const realtime = listsOf(LISTS.realtime).desktop
const irreversible = listsOf(LISTS.irreversible).desktop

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

/** Mirrors `routeSegments` + `matchesAny` (src/client/lib/offline-queue.ts), with `:param` as `*`. */
function coveredByList(route: string, list: readonly string[] = desktop): boolean {
  let segments = route.split('/').filter(Boolean).map(s => (s.startsWith(':') ? '*' : s))
  if (segments.length >= 3 && segments[0] === 'hubs') segments = segments.slice(2)
  return list.some(pattern => {
    const exact = pattern.endsWith('$')
    const want = pattern.replace(/\$$/, '').split('/').filter(Boolean)
    return (exact ? want.length === segments.length : want.length <= segments.length)
      && want.every((part, i) => part === '*' || part === segments[i])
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

describe.each(Object.entries(LISTS))('the %s never-queue list', (_name, names) => {
  const lists = listsOf(names)

  it('is a non-empty list on desktop', () => {
    expect(lists.desktop.length).toBeGreaterThan(0)
  })

  it('is the same list, in the same order, on iOS', () => {
    expect(lists.ios).toEqual(lists.desktop)
  })

  it('is the same list, in the same order, on Android', () => {
    expect(lists.android).toEqual(lists.desktop)
  })

  it('names only routes the server has: an entry for a route that moved would protect nothing', () => {
    // Reads too: /admin/devices has no write yet, and is held back before it gets one.
    const routes = [...mountedApi(join(ROOT, 'apps/worker')).routes].map(r => r.replace(/^\/api/, ''))
    expect(lists.desktop.filter(entry => !routes.some(route => coveredByList(route, [entry])))).toEqual([])
  })
})

describe('the real-time list (#4297)', () => {
  it('covers every write on a live call, and clocking in, out and the heartbeat', () => {
    const live = mountedWriteRoutes().filter(r => {
      const segments = r.split(' ')[1].split('/')
      return segments.includes('calls') || segments.some(s => /^(clock-in|clock-out|heartbeat)$/.test(s))
    })
    for (const named of [
      'POST /hubs/:hubId/calls/:callId/answer',
      'POST /hubs/:hubId/calls/:callId/hangup',
      'POST /hubs/:hubId/calls/:callId/ban',
      'POST /hubs/:hubId/calls/:callId/spam',
      'POST /hubs/:hubId/shifts/clock-in',
      'POST /hubs/:hubId/shifts/clock-out',
      'POST /hubs/:hubId/shifts/heartbeat',
    ]) expect(live).toContain(named)
    expect(live.filter(r => !coveredByList(r.split(' ')[1], realtime))).toEqual([])
  })

  it('leaves the shift schedule and the ban list queueable', () => {
    for (const route of ['/hubs/:hubId/shifts', '/hubs/:hubId/shifts/availability', '/hubs/:hubId/bans']) {
      expect(coveredByList(route, realtime), route).toBe(false)
    }
  })
})

describe('the irreversible list (#4247)', () => {
  it('covers every erasure, device wipe, account deletion, retention, merge and buffer-delete route', () => {
    const IRREVERSIBLE_SEGMENT = /^(erasure|wipe-device|retention|merge|buffer)$/
    const writes = mountedWriteRoutes()
    const irreversibleWrites = writes.filter(r => r.split(' ')[1].split('/').some(s => IRREVERSIBLE_SEGMENT.test(s))
      || /^DELETE .*\/(users|volunteers)\/:[^/]+$/.test(r))
    for (const named of [
      'POST /hubs/:hubId/erasure/:userId',
      'POST /hubs/:hubId/erasure/:userId/wipe-device/:devicePubkey',
      'POST /erasure/me/emergency',
      'DELETE /users/:targetPubkey',
      'DELETE /hubs/:hubId/volunteers/:targetPubkey',
      // Both clients' retention saves and the orphan delete (#3507).
      'PATCH /hubs/:hubId/retention',
      'PATCH /hubs/:hubId/retention/platform-floors',
      'POST /hubs/:hubId/retention/orphans/delete',
    ]) expect(irreversibleWrites).toContain(named)
    expect(irreversibleWrites.filter(r => !coveredByList(r.split(' ')[1], irreversible))).toEqual([])
  })
})

describe('the irreversible list: sends and access (#4247)', () => {
  const uncovered = (routes: string[]) => routes.filter(r => !coveredByList(r.split(' ')[1], irreversible))

  it('covers every route that sends to people outside the hub', () => {
    const sends = mountedWriteRoutes().filter(r => /\/(blasts|send|schedule|retry|retry-failed|notify-contacts)(\/|$)/.test(r.split(' ')[1]))
    for (const named of [
      // Creating a blast with `scheduledAt` schedules it.
      'POST /hubs/:hubId/blasts',
      'POST /hubs/:hubId/blasts/:id/send',
      'POST /hubs/:hubId/blasts/:id/schedule',
      'POST /hubs/:hubId/blasts/:id/retry-failed',
      'POST /hubs/:hubId/blasts/:id/deliveries/:deliveryId/retry',
      'POST /hubs/:hubId/messaging/signal/queue/retry/:id',
      'POST /hubs/:hubId/records/:id/notify-contacts',
    ]) expect(sends).toContain(named)
    expect(uncovered(sends)).toEqual([])
  })

  it('covers every route that changes who may do or see what: roles, team members, invites, assignment', () => {
    const access = mountedWriteRoutes().filter(r => /\/(roles|teams\/:[^/]+\/members|invites|pending-members|assign|unassign)(\/|$)/.test(r.split(' ')[1]))
    for (const named of [
      'PATCH /hubs/:hubId/settings/roles/:id',
      'POST /hubs/:hubId/teams/:teamId/members',
      'POST /invites',
      'DELETE /invites/:code',
      'DELETE /hubs/:hubId/pending-members/:pubkey',
      'POST /hubs/:hubId/records/:id/assign',
      'POST /hubs/:hubId/reports/:id/assign',
    ]) expect(access).toContain(named)
    expect(uncovered(access)).toEqual([])
  })

  it('covers the conversation update, which reassigns a thread, and no message below it', () => {
    const update = mountedWriteRoutes().filter(r => /\/conversations\/:[^/]+$/.test(r.split(' ')[1]))
    expect(update).toEqual(['PATCH /hubs/:hubId/conversations/:id'])
    expect(uncovered(update)).toEqual([])
    expect(mountedWriteRoutes()).toContain('POST /hubs/:hubId/conversations/:id/messages')
    expect(coveredByList('/hubs/:hubId/conversations/:id/messages', irreversible)).toBe(false)
  })

  it('covers every provider and hub channel setup write: numbers, carriers, Signal, sub-accounts', () => {
    const setup = mountedWriteRoutes().filter(r => /\/(provider-setup|onboard)(\/|$)/.test(r.split(' ')[1]))
    for (const named of [
      'POST /hubs/:hubId/provider-setup/phone-numbers/provision',
      'POST /provider-setup/configure',
      'POST /provider-setup/a2p/brand',
      'POST /provider-setup/signal/register',
      'POST /hubs/:hubId/onboard/sub-account',
    ]) expect(setup).toContain(named)
    expect(uncovered(setup)).toEqual([])
  })

  it('leaves editing a team, writing a record or report and other hub settings queueable', () => {
    for (const route of ['/hubs/:hubId/teams/:teamId', '/hubs/:hubId/records/:id', '/hubs/:hubId/reports', '/hubs/:hubId/settings/spam']) {
      expect(coveredByList(route, irreversible), route).toBe(false)
    }
  })
})

describe('NEVER_QUEUED_IDENTITY_PATHS (#4083)', () => {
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

