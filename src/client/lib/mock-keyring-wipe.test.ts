/**
 * The IPC mock's keyring goes with the device keys on every path that drops
 * them. The real app ends each of these sessions through `CryptoState::lock`
 * (apps/desktop/src/crypto.rs), which clears the format-2 keyring; a mock that
 * kept it would let a test read with group keys a wiped device has lost.
 *
 * The crate step runs on the dev server, so `fetch` stands in for it here: it
 * records the keyring each step starts from and answers with one that holds a hub.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.stubEnv('PLAYWRIGHT_TEST', 'true')
const { invoke } = await import('../../../tests/mocks/tauri-core')

const EMPTY = { hubs: [] }
const HELD = { hubs: [{ hub: 'hub-1' }] }
const PIN = '12345678'

let startedFrom: unknown[]
/** Runs while a crate step is in flight. */
let duringStep: () => Promise<void>

const newDevice = async () => {
  const { state, ...blob } = await invoke<{ state: unknown }>('device_generate_and_load', { pin: PIN, deviceId: 'dev-1' })
  await invoke('secure_store_set', { name: 'llamenos-encrypted-device-keys', value: { ...blob, state } })
}
const step = () => invoke('v2_call', { requestJson: JSON.stringify({ op: 'heldEpochs', hub: 'hub-1' }), user: 'ab'.repeat(32) })

beforeEach(async () => {
  startedFrom = []
  duringStep = async () => {}
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    startedFrom.push((JSON.parse(init.body) as { snapshot: unknown }).snapshot)
    await duringStep()
    return new Response(JSON.stringify({ answer: {}, snapshot: HELD }))
  })
  await invoke('lock_crypto')
  await newDevice()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** The wrong PIN that reaches the wipe threshold. */
async function exhaustPinAttempts(): Promise<void> {
  await invoke('set_pin_failed_attempts', { count: 9 })
  await expect(invoke('unlock_with_pin', { pin: '00000000' })).rejects.toThrow('Keys wiped')
}

it.each([
  ['lock_crypto', () => invoke('lock_crypto')],
  ['wipe_keys', () => invoke('wipe_keys')],
  ['the PIN-lockout wipe', exhaustPinAttempts],
])('%s drops the keyring, and a step in flight does not bring it back', async (_name, end) => {
  await step()
  await step()
  expect(startedFrom).toEqual([EMPTY, HELD])

  await end()
  await newDevice()
  startedFrom = []
  duringStep = async () => { duringStep = async () => {}; await end(); await newDevice() }
  await step()
  await step()
  expect(startedFrom).toEqual([EMPTY, EMPTY])
})
