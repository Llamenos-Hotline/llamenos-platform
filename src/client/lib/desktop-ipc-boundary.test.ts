/**
 * Guards the desktop IPC trust boundary across the three files that must agree
 * for a Tauri command to actually work in a packaged build:
 *
 *   1. `apps/desktop/src/lib.rs` — `tauri::generate_handler![...]` registers the
 *      command on the Rust side.
 *   2. `apps/desktop/isolation/index.html` — `ALLOWED_COMMANDS` is the isolation
 *      pattern's allowlist. Anything the webview invokes that is NOT listed there
 *      is rejected before it ever reaches Rust — but ONLY in a packaged build
 *      (`tauri:dev` and the Playwright IPC mock both bypass the isolation iframe),
 *      so a missing entry passes every local and E2E test and breaks in the
 *      shipped app. PR #772 shipped five `net_*` commands that way.
 *   3. `src/client/lib/platform.ts` — the single module allowed to invoke IPC.
 *
 * These are static reads of the real source files, not a mock: the property
 * under test ("the three lists agree") lives in the files themselves.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY } from '../../../tests/mocks/vault-storage'

const ROOT = path.resolve(__dirname, '../../..')
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8')

/** App (non-plugin) commands from the isolation allowlist. */
function isolationAllowedCommands(): { app: Set<string>; plugin: Set<string> } {
  const html = read('apps/desktop/isolation/index.html')
  const match = html.match(/const ALLOWED_COMMANDS = new Set\(\[([\s\S]*?)\]\)/)
  if (!match) throw new Error('ALLOWED_COMMANDS not found in apps/desktop/isolation/index.html')
  const body = match[1].replace(/\/\/.*$/gm, '')
  const all = [...body.matchAll(/'([^']+)'/g)].map(m => m[1])
  expect(all.length).toBeGreaterThan(0)
  return {
    app: new Set(all.filter(c => !c.startsWith('plugin:'))),
    plugin: new Set(all.filter(c => c.startsWith('plugin:'))),
  }
}

/** Commands registered in `tauri::generate_handler![...]`, path prefix stripped. */
function registeredCommands(): Set<string> {
  const rs = read('apps/desktop/src/lib.rs')
  const match = rs.match(/generate_handler!\[([\s\S]*?)\]/)
  if (!match) throw new Error('generate_handler![...] not found in apps/desktop/src/lib.rs')
  const body = match[1].replace(/\/\/.*$/gm, '')
  const names = body
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => s.split('::').pop() as string)
  expect(names.length).toBeGreaterThan(0)
  for (const n of names) expect(n).toMatch(/^[a-z0-9_]+$/)
  return new Set(names)
}

/** App commands the frontend invokes (all IPC goes through platform.ts's `tauriInvoke`). */
function invokedCommands(): Set<string> {
  const src = read('src/client/lib/platform.ts')
  const names = [...src.matchAll(/tauriInvoke(?:<[\s\S]*?>)?\(\s*'([a-z0-9_]+)'/g)].map(m => m[1])
  expect(names.length).toBeGreaterThan(0)
  return new Set(names)
}

/**
 * Run the REAL isolation script (the `<script>` body of isolation/index.html) in a
 * VM and return the hook the Tauri isolation iframe would call. The payload shape
 * mirrors what the webview sends: `{cmd, callback, error, payload: <args>}`.
 */
function loadIsolationHook(): (payload: unknown) => unknown {
  const html = read('apps/desktop/isolation/index.html')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  if (!script) throw new Error('no <script> in apps/desktop/isolation/index.html')
  const sandbox: { window: { __TAURI_ISOLATION_HOOK__?: (p: unknown) => unknown } } = { window: {} }
  vm.runInNewContext(script, sandbox)
  const hook = sandbox.window.__TAURI_ISOLATION_HOOK__
  if (!hook) throw new Error('isolation script did not install __TAURI_ISOLATION_HOOK__')
  return hook
}

type IpcCall = { cmd: string; args: Record<string, unknown> }

/**
 * Drive the REAL `@tauri-apps/api` `listen()` → returned unlisten function (via
 * the app's own `platformListen` / `listenNetWs`) with `window.__TAURI_INTERNALS__`
 * wired to the REAL isolation hook, exactly as the packaged webview does: each
 * `invoke(cmd, args)` is offered to the hook as `{cmd, callback, error, payload: args}`
 * and only resolves when the hook lets it through. Returns every call the app
 * actually made (so the payload shapes asserted on are the ones production sends)
 * and the hook's verdict on each.
 */
async function driveRealListen(
  subscribe: (platform: typeof import('./platform')) => Promise<() => void>,
): Promise<{ calls: IpcCall[]; verdicts: Array<'allowed' | 'refused'> }> {
  const hook = loadIsolationHook()
  const calls: IpcCall[] = []
  const verdicts: Array<'allowed' | 'refused'> = []
  const w = window as unknown as Record<string, unknown>
  w.__TAURI_INTERNALS__ = {
    transformCallback: () => 7,
    invoke: async (cmd: string, args: Record<string, unknown>) => {
      calls.push({ cmd, args })
      try {
        await hook({ cmd, callback: 1, error: 2, payload: args })
      } catch (e) {
        verdicts.push('refused')
        throw e
      }
      verdicts.push('allowed')
      return 42 // the event id native `listen` resolves with
    },
  }
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} }
  // `useTauri` in platform.ts is decided at module load from __TAURI_INTERNALS__.
  vi.resetModules()
  const platform = await import('./platform')
  const unlisten = await subscribe(platform)
  await unlisten()
  return { calls, verdicts }
}

/** Event names the frontend subscribes to via `listen(...)` from `@tauri-apps/api/event`. */
function listenedEventNames(): string[] {
  const src = read('src/client/lib/platform.ts')
  const fixed = [...src.matchAll(/platformListen\(\s*'([^']+)'/g)].map(m => m[1])
  const updater = read('src/client/lib/updater.ts')
  const fromUpdater = [...updater.matchAll(/platformListen\(\s*'([^']+)'/g)].map(m => m[1])
  // In-app audio (#1770): the channels go through `listenVoice('<channel>', …)`.
  const voice = [...src.matchAll(/listenVoice\(\s*'([^']+)'/g)].map(m => m[1])
  expect(voice.sort()).toEqual(['voice:call', 'voice:error', 'voice:registration'])
  return [...new Set([...fixed, ...fromUpdater, ...voice])]
}

function sorted(s: Set<string>): string[] {
  return [...s].sort()
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

describe('desktop IPC boundary', () => {
  afterEach(() => {
    const w = window as unknown as Record<string, unknown>
    delete w.__TAURI_INTERNALS__
    delete w.__TAURI_EVENT_PLUGIN_INTERNALS__
    vi.resetModules()
  })

  it('isolation ALLOWED_COMMANDS and generate_handler! register exactly the same app commands', () => {
    const allowed = isolationAllowedCommands().app
    const registered = registeredCommands()
    const allowedNotRegistered = sorted(allowed).filter(c => !registered.has(c))
    const registeredNotAllowed = sorted(registered).filter(c => !allowed.has(c))
    expect({ allowedNotRegistered, registeredNotAllowed }).toEqual({
      allowedNotRegistered: [],
      registeredNotAllowed: [],
    })
  })

  it('every command the frontend invokes is registered (and therefore allowlisted)', () => {
    const registered = registeredCommands()
    const missing = sorted(invokedCommands()).filter(c => !registered.has(c))
    expect(missing).toEqual([])
  })

  it('exposes no generic signer, no label-free unwrap, no plaintext-share return and no seed export (#2146, #2158)', () => {
    // These were each the device key (or a long-lived secret) exported to the
    // webview: sign arbitrary bytes, open any envelope, hand back every Shamir
    // share, encrypt the seeds to a webview-chosen key. They are gone from all
    // four places a command must exist in to work — the Rust registration, the
    // isolation allowlist, the TS command union, and the Playwright mock.
    const removed = [
      'ed25519_sign_from_state',
      'provision_encrypt_for_device',
      // The raw-label HPKE commands (spec D1): the webview named a label and an
      // AAD. It now names a shape; Rust supplies both.
      'hpke_seal',
      'hpke_seal_key',
      'hpke_open_from_state',
      'hpke_open_key_from_state',
      // The hub-key event reader and the epoch-only event opener (D9, #2999).
      'decrypt_hub_event',
      'decrypt_server_event',
    ]
    const platform = read('src/client/lib/platform.ts')
    const mock = read('tests/mocks/tauri-core.ts')
    for (const cmd of removed) {
      expect(registeredCommands().has(cmd), `${cmd} still registered in lib.rs`).toBe(false)
      expect(isolationAllowedCommands().app.has(cmd), `${cmd} still allowlisted`).toBe(false)
      expect(platform, `${cmd} still in platform.ts`).not.toContain(`'${cmd}'`)
      expect(mock, `${cmd} still in the mock`).not.toContain(cmd)
    }
    // No wrapper that signs a caller-supplied message.
    expect(platform).not.toMatch(/export async function (ed25519Sign|signMessage|signBytes)\b/)
    expect(platform).not.toMatch(/export async function provisionEncryptForDevice\b/)

    // The Rust-side shape allow-list is what refuses the hub key and the PUK seed;
    // the mock must carry the same one so the suite cannot pass against a looser surface.
    const rust = read('apps/desktop/src/crypto.rs')
    const rustShapes = [...(rust.match(/const WEBVIEW_OPENABLE_SHAPES: &\[Shape\] = &\[([\s\S]*?)\];/)?.[1] ?? '')
      .matchAll(/Shape::(\w+)/g)]
      .map(m => m[1].replace(/[A-Z]/g, (c, i) => (i ? '-' : '') + c.toLowerCase()))
      .sort()
    const mockShapes = [...(mock.match(/const WEBVIEW_OPENABLE_SHAPES: readonly Shape\[\] = \[([\s\S]*?)\]/)?.[1] ?? '')
      .matchAll(/'([a-z-]+)'/g)]
      .map(m => m[1])
      .sort()
    expect(rustShapes.length, 'WEBVIEW_OPENABLE_SHAPES not found in crypto.rs').toBeGreaterThan(0)
    expect(mockShapes, 'WEBVIEW_OPENABLE_SHAPES differs between crypto.rs and the mock').toEqual(rustShapes)
    for (const denied of ['hub-key', 'puk-seed', 'recovery-group-share', 'audit-user-key']) {
      expect(rustShapes).not.toContain(denied)
    }
  })

  it('recovery_share_contribute_from_state takes no recipient key from the webview (#2227)', () => {
    // The command reseals an opened share, so whoever picks the recipient key picks
    // who can read it. Rust reads it from the server's session record instead; the
    // webview names only the session. Pinned in all three places the argument
    // list lives so a recipient parameter cannot creep back in.
    const rust = read('apps/desktop/src/crypto.rs')
    const sig = rust.match(/pub async fn recovery_share_contribute_from_state\(([\s\S]*?)\) -> /)?.[1]
    expect(sig, 'recovery_share_contribute_from_state not found in crypto.rs').toBeDefined()
    const params = [...(sig ?? '').matchAll(/^\s*(\w+):/gm)].map(m => m[1])
    expect(params).toEqual(['app', 'state', 'pinned', 'envelope', 'commitment_hex', 'session_id'])

    const platform = read('src/client/lib/platform.ts')
    const wrapper = platform.match(/export async function recoveryShareContribute\(([\s\S]*?)\): Promise/)?.[1] ?? ''
    expect(wrapper).not.toMatch(/pubkey/i)
    const invoke = platform.match(/'recovery_share_contribute_from_state', \{([\s\S]*?)\}\)/)?.[1] ?? ''
    expect(invoke).not.toMatch(/pubkey/i)

    const mock = read('tests/mocks/tauri-core.ts')
    const handler = mock.match(/recovery_share_contribute_from_state: async \(a\) => \{([\s\S]*?)\n  \},/)?.[1] ?? ''
    expect(handler).not.toMatch(/a\.(newDevicePubkey|recipient)/)
    expect(handler).toContain('/api/recovery-group/session/')
  })

  it('the net proxy and backend-address commands are allowlisted for packaged builds', () => {
    const allowed = isolationAllowedCommands().app
    for (const cmd of [
      'net_fetch',
      'net_probe_health',
      'net_ws_connect',
      'net_ws_send',
      'net_ws_close',
      'api_config_get',
      'api_config_set',
      'api_config_request_clear',
      'api_config_clear',
      'wipe_device',
    ]) {
      expect(allowed.has(cmd), `${cmd} missing from ALLOWED_COMMANDS`).toBe(true)
    }
  })

  it('the panic wipe forgets the server address; logout and lockout wipes do not (#2199)', () => {
    // `wipe_device` is the panic wipe's one Rust command: the vault AND the configured
    // server, so a seized device does not name the organisation. `wipe_keys` is also
    // what logout and PIN lockout call, and those must keep the device pointed at its
    // server. A Rust unit test cannot build an AppHandle, so the wiring is pinned here.
    const crypto = read('apps/desktop/src/crypto.rs')
    const body = (name: string) =>
      crypto.match(new RegExp(`pub fn ${name}\\([\\s\\S]*?\\n\\}`))?.[0] ?? ''
    expect(body('wipe_device'), 'wipe_device not found in crypto.rs').toContain('forget_server')
    expect(body('wipe_device')).toContain('wipe_session_and_announce')
    expect(body('wipe_keys'), 'wipe_keys not found in crypto.rs').toContain('wipe_session_and_announce')
    expect(body('wipe_keys')).not.toContain('forget_server')

    // …and the confirmed `api_config_clear` still goes through the same helper, so the
    // address and the pinned client are always forgotten together.
    const apiConfig = read('apps/desktop/src/api_config.rs')
    const forget = apiConfig.match(/pub\(crate\) fn forget_server\([\s\S]*?\n\}/)?.[0] ?? ''
    expect(forget).toContain('clear(app)')
    expect(forget).toContain('PinnedNet')

    // The webview side: the panic wipe calls it, and the wrapper cannot be reached
    // for the ordinary vault wipe.
    expect(read('src/client/lib/panic-wipe.ts')).toContain('wipeDevice')
    expect(read('src/client/lib/key-manager.ts')).not.toContain('wipeDevice')
  })

  it('the panic wipe raises the wiped flag BEFORE it forgets the server, then restarts (#3558)', () => {
    // #788's guarantee is that a renderer can never change the egress origin without a
    // native, Rust-owned confirmation. `wipe_device` forgets the server with no dialog,
    // which leaves the app in the exact state `api_config_set` is open in. The flag that
    // closes that gate must therefore be in force before the server is gone: tauri
    // commands run concurrently, so a flag raised after the forget leaves a window. The
    // ORDER is the property — a test that only checked both happen would pass on the bug.
    const crypto = read('apps/desktop/src/crypto.rs')
    const fnBody = (src: string, signature: RegExp) => src.match(signature)?.[0] ?? ''
    const sequence = fnBody(crypto, /\nfn panic_wipe\([\s\S]*?\n\}/)
    expect(sequence, 'panic_wipe not found in crypto.rs').not.toBe('')
    const markAt = sequence.indexOf('wiped.mark()')
    const forgetAt = sequence.indexOf('forget()')
    const sessionAt = sequence.indexOf('end_session()')
    expect(markAt, 'panic_wipe must raise the wiped flag').toBeGreaterThanOrEqual(0)
    expect(forgetAt, 'panic_wipe must forget the server').toBeGreaterThanOrEqual(0)
    expect(markAt, 'the wiped flag must be raised before the server is forgotten').toBeLessThan(forgetAt)
    expect(markAt, 'the wiped flag must be raised before anything is wiped').toBeLessThan(sessionAt)

    // `wipe_device` runs that sequence with the real halves and ends by restarting, so
    // no renderer state outlives the forgotten configuration.
    const wipeDevice = fnBody(crypto, /pub fn wipe_device\([\s\S]*?\n\}/)
    expect(wipeDevice, 'wipe_device not found in crypto.rs').not.toBe('')
    expect(wipeDevice).toContain('panic_wipe(')
    expect(wipeDevice).toContain('WipedState')
    expect(wipeDevice).toContain('forget_server(&app)')
    expect(wipeDevice).toContain('wipe_session_and_announce')
    const restartAt = wipeDevice.indexOf('app.restart()')
    expect(restartAt, 'wipe_device must end with app.restart()').toBeGreaterThan(wipeDevice.indexOf('panic_wipe('))
    expect(wipeDevice.trimEnd().endsWith('app.restart()\n}'), 'restart must be the last thing wipe_device does').toBe(true)

    // The panic path stays dialog-free: the emergency wipe is instant and unconfirmed.
    const apiConfig = read('apps/desktop/src/api_config.rs')
    for (const body of [wipeDevice, sequence]) {
      expect(body).not.toMatch(/\.dialog\(|blocking_show|api_config_request_clear|MessageDialog|sleep/)
    }

    // …and it is re-pointing the server afterwards that is gated: `api_config_set`
    // consults the flag before it looks at anything else, and nothing lowers it.
    const set = fnBody(apiConfig, /pub async fn api_config_set\([\s\S]*?\n\}/)
    expect(set, 'api_config_set not found in api_config.rs').not.toBe('')
    expect(set).toContain('WipedState')
    expect(set.indexOf('authorize_set(')).toBeGreaterThanOrEqual(0)
    expect(set.indexOf('authorize_set(')).toBeLessThan(set.indexOf('require_unconfigured'))
    expect(set.indexOf('authorize_set(')).toBeLessThan(set.indexOf('capture_and_install_pins'))
    // The write itself re-checks under the lock the wipe holds, so a wipe that lands
    // during the pin capture cannot be followed by a stale write.
    expect(set.indexOf('.commit(')).toBeGreaterThan(set.indexOf('capture_and_install_pins'))
    expect(set.indexOf('store.set(CONFIG_KEY')).toBeGreaterThan(set.indexOf('.commit('))
    expect(sequence, 'the wipe must hold the gate through the forget').toContain('let _wiped = wiped.mark()')
    expect(apiConfig, 'the wiped flag must have no way back within a process').not.toMatch(/\.store\(\s*false/)
    // api_config_clear keeps its own native-token requirement.
    expect(fnBody(apiConfig, /pub fn api_config_clear\([\s\S]*?\n\}/)).toContain('consume_clear_token')
  })

  it('no module other than platform.ts touches the Tauri IPC/event API at runtime', () => {
    const offenders = listSourceFiles(path.join(ROOT, 'src/client'))
      .filter(f => !f.endsWith(path.join('lib', 'platform.ts')))
      .filter(f => /import\(\s*'@tauri-apps\/api\/(core|event)'\s*\)|from\s+'@tauri-apps\/api\/(core|event)'/.test(readFileSync(f, 'utf8')))
      .map(f => path.relative(ROOT, f))
    expect(offenders).toEqual([])
  })

  it('the isolation hook lets the relay subscribe to its net-ws channel (#2107)', async () => {
    const hook = loadIsolationHook()
    const channel = `net-ws:${'0b6f3c1e-8a52-4d0e-9f41-0c2d7a9e5b13'}`
    const msg = { cmd: 'plugin:event|listen', callback: 1, error: 2, payload: { event: channel } }
    await expect(Promise.resolve(hook(msg))).resolves.toBe(msg)
  })

  it('the relay can listen AND unlisten through the real listenNetWs (#2130)', async () => {
    const id = '0b6f3c1e-8a52-4d0e-9f41-0c2d7a9e5b13'
    const { calls, verdicts } = await driveRealListen(p => p.listenNetWs(id, () => {}))
    expect(calls.map(c => c.cmd)).toEqual(['plugin:event|listen', 'plugin:event|unlisten'])
    // The unlisten payload is whatever the stock @tauri-apps/api sends — pinned here
    // so a change to its shape fails this test instead of hanging in a packaged build.
    expect(calls[1].args).toEqual({ event: `net-ws:${id}`, eventId: 42 })
    expect(verdicts).toEqual(['allowed', 'allowed'])
  })

  it('the updater can listen AND unlisten through the real platformListen (#2130)', async () => {
    const { calls, verdicts } = await driveRealListen(p => p.platformListen('check-for-updates', () => {}))
    expect(calls.map(c => c.cmd)).toEqual(['plugin:event|listen', 'plugin:event|unlisten'])
    expect(calls[1].args).toEqual({ event: 'check-for-updates', eventId: 42 })
    expect(verdicts).toEqual(['allowed', 'allowed'])
  })

  it('the isolation hook lets every event the frontend listens for through', async () => {
    const hook = loadIsolationHook()
    const events = listenedEventNames()
    expect(events.length).toBeGreaterThan(0)
    for (const event of events) {
      const msg = { cmd: 'plugin:event|listen', callback: 1, error: 2, payload: { event } }
      await expect(Promise.resolve(hook(msg)), `listen('${event}') blocked`).resolves.toBe(msg)
    }
  })

  it('the isolation hook still refuses arbitrary event subscriptions and any emit', async () => {
    const hook = loadIsolationHook()
    const blocked = [
      { cmd: 'plugin:event|listen', payload: { event: 'tauri://window-created' } },
      { cmd: 'plugin:event|listen', payload: { event: 'net-ws:' } },
      { cmd: 'plugin:event|listen', payload: { event: 'net-ws:x y' } },
      { cmd: 'plugin:event|listen', payload: { event: 'xnet-ws:abc' } },
      { cmd: 'plugin:event|listen', payload: { event: 'voice:anything' } },
      { cmd: 'plugin:event|listen', payload: { event: 'voice:' } },
      { cmd: 'plugin:event|listen', payload: {} },
      { cmd: 'plugin:event|unlisten', payload: { event: 'anything', eventId: 1 } },
      { cmd: 'plugin:event|unlisten', payload: { event: 'net-ws:abc' } },
      { cmd: 'plugin:event|unlisten', payload: { event: 'net-ws:abc', eventId: '1' } },
      { cmd: 'plugin:event|unlisten', payload: { eventId: 1 } },
      { cmd: 'plugin:event|emit', payload: { event: 'net-ws:abc' } },
      { cmd: 'plugin:event|emit_to', payload: { event: 'net-ws:abc' } },
    ]
    for (const m of blocked) {
      await expect(Promise.resolve(hook({ callback: 1, error: 2, ...m })), JSON.stringify(m)).rejects.toThrow(/isolation policy/)
    }
  })

  it('backend address persistence needs no store plugin capability', () => {
    // `apps/desktop/capabilities/default.json` grants no `store:*` permission, and
    // tauri-plugin-store 2.x has no per-file scope to grant one narrowly. The
    // backend address is therefore persisted by the Rust `api_config_*` commands
    // (fixed file, validated value) — the webview must never reach for the store
    // plugin to read or write it, or the first-run screen is dead in a packaged build.
    const apiConfig = read('src/client/lib/api-config.ts')
    const net = read('src/client/lib/net.ts')
    expect(apiConfig).not.toMatch(/@tauri-apps\/plugin-store/)
    expect(net).not.toMatch(/@tauri-apps\/plugin-store/)

    const capabilities = JSON.parse(read('apps/desktop/capabilities/default.json')) as { permissions: unknown[] }
    const storeGrants = capabilities.permissions.filter(p => typeof p === 'string' ? p.startsWith('store:') : JSON.stringify(p).includes('"store:'))
    expect(storeGrants).toEqual([])
  })
})

/**
 * #1231: an admin creating a volunteer used to call `generate_ephemeral_ed25519`,
 * which handed the new volunteer's raw Ed25519 signing seed back over IPC into
 * the webview — where it was rendered with a copy button. Whoever provisioned a
 * volunteer could then sign as them, and the audit log's "volunteer X did this"
 * meant nothing. A device's private key is made on that device and never leaves
 * Rust; the webview only ever sees public keys.
 *
 * Static, like the checks above: the property is what the registered command
 * functions put in their return values, which lives in the Rust source.
 */
describe('no command hands a private key to the webview (#1231)', () => {
  /** A returned field name that would carry key material out of Rust. */
  const SECRET_FIELD = /seed|secret|private|nsec/i

  const rustSources = () =>
    readdirSync(path.join(ROOT, 'apps/desktop/src'))
      .filter(f => f.endsWith('.rs'))
      .map(f => read(`apps/desktop/src/${f}`))

  /** Each `#[tauri::command]` function's source, by name, up to its closing brace. */
  function commandFunctions(): Map<string, string> {
    const fns = new Map<string, string>()
    for (const src of rustSources()) {
      for (const m of src.matchAll(/#\[tauri::command\][\s\S]*?\bfn\s+([a-z0-9_]+)[\s\S]*?\n\}/g)) {
        fns.set(m[1], m[0])
      }
    }
    return fns
  }

  /** Field names of every struct declared in the desktop crate, by struct name. */
  function structFields(): Map<string, string[]> {
    const structs = new Map<string, string[]>()
    for (const src of rustSources()) {
      for (const m of src.matchAll(/\bstruct\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)\n\}/g)) {
        structs.set(m[1], [...m[2].matchAll(/^\s*(?:pub\s+)?([a-z0-9_]+)\s*:/gm)].map(f => f[1]))
      }
    }
    return structs
  }

  it('finds the registered commands it is checking', () => {
    const fns = commandFunctions()
    for (const name of registeredCommands()) expect(fns.has(name), `${name} has no #[tauri::command] fn`).toBe(true)
  })

  it('no registered command returns a field named for a seed, secret or private key', () => {
    const fns = commandFunctions()
    const structs = structFields()
    const offenders: string[] = []
    for (const name of registeredCommands()) {
      const src = fns.get(name) ?? ''
      // Keys of `serde_json::json!({ … })` literals the command builds.
      for (const key of src.matchAll(/"([A-Za-z_]+)"\s*:/g)) {
        if (SECRET_FIELD.test(key[1])) offenders.push(`${name} → "${key[1]}"`)
      }
      // Fields of a struct it returns.
      const returned = src.match(/->\s*(?:Result<\s*)?([A-Za-z0-9_]+)/)?.[1]
      for (const field of (returned && structs.get(returned)) || []) {
        if (SECRET_FIELD.test(field)) offenders.push(`${name} → ${returned}.${field}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the frontend has no call that asks Rust to mint a key for someone else', () => {
    expect(invokedCommands().has('generate_ephemeral_ed25519')).toBe(false)
    expect(registeredCommands().has('generate_ephemeral_ed25519')).toBe(false)
  })
})

/**
 * #3613: the PIN attempt limit bounds a guess only if the PIN-encrypted device
 * key blob never reaches the webview. Rust writes it, Rust reads it, and the
 * general secure-store commands refuse its name.
 */
describe('the device key record stays in Rust (#3613)', () => {
  const RECORD = 'llamenos-encrypted-device-keys'
  const vaultRs = () => read('apps/desktop/src/vault.rs')

  it('is not a record the Rust allowlist lets the webview name', () => {
    const rs = vaultRs()
    expect(rs).toContain(`pub const DEVICE_KEYS_RECORD: &str = "${RECORD}";`)
    const allowed = rs.match(/pub const ALLOWED_RECORDS: \[&str; \d+\] = \[([\s\S]*?)\];/)?.[1]
    expect(allowed, 'ALLOWED_RECORDS not found in apps/desktop/src/vault.rs').toBeDefined()
    expect(allowed).not.toContain('DEVICE_KEYS_RECORD')
    expect(allowed).not.toContain(RECORD)
  })

  it('has no way past that allowlist in the three secure-store commands', () => {
    for (const op of ['get', 'set', 'delete']) {
      const command = vaultRs().match(new RegExp(`pub fn secure_store_${op}\\([\\s\\S]*?\\n\\}`))?.[0]
      expect(command, `secure_store_${op} not found`).toContain(`vault.${op}(&name`)
      const method = vaultRs().match(new RegExp(`pub fn ${op}\\(&self[\\s\\S]*?\\n    \\}`))?.[0]
      expect(method, `Vault::${op} not found`).toContain('check_record_name(name)?')
    }
  })

  it('is refused by secure_store_get, _set and _delete in the IPC mock', async () => {
    vi.stubEnv('PLAYWRIGHT_TEST', 'true')
    localStorage.clear()
    const { invoke } = await import('../../../tests/mocks/tauri-core')
    await invoke('device_generate_and_load', { pin: '12345678', deviceId: 'boundary' })
    expect(await invoke('has_device_keys')).toBe(true)

    const stored = localStorage.getItem(MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY)
    for (const [cmd, args] of [
      ['secure_store_get', { name: RECORD }],
      ['secure_store_set', { name: RECORD, value: {} }],
      ['secure_store_delete', { name: RECORD }],
    ] as const) {
      await expect(invoke(cmd, args), cmd).rejects.toThrow('is not a record this vault keeps')
    }
    expect(localStorage.getItem(MOCK_VAULT_DEVICE_KEYS_STORAGE_KEY)).toBe(stored)
    localStorage.clear()
    vi.unstubAllEnvs()
  })

  it('no command that produces a device key returns the blob', () => {
    const crypto = read('apps/desktop/src/crypto.rs')
    for (const name of [
      'device_generate_and_load',
      'device_import_and_load',
      'restore_backup_and_load',
      'provision_decrypt_and_import',
    ]) {
      const signature = crypto.match(new RegExp(`pub fn ${name}\\(([\\s\\S]*?)\\{`))?.[0]
      expect(signature, `${name} not found`).toContain('-> Result<device_keys::DeviceKeyState, String>')
    }
  })
})
