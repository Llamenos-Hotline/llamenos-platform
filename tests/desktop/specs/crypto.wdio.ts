/**
 * Crypto tests — verify Tauri IPC crypto operations work against the REAL
 * Rust backend (packages/crypto, RFC 9180 HPKE), not the Playwright mock in
 * tests/mocks/hpke-mock.ts (which implements a different, non-RFC-9180
 * primitive purely so the mocked webview build has something to decrypt —
 * see that file's header comment).
 *
 * Drives window.__TAURI_INTERNALS__.invoke() directly since browser.execute()
 * can't resolve bare module specifiers from inside the webview.
 *
 * Tauri converts Rust snake_case command args to camelCase for JS, and every
 * `#[serde(rename_all = "camelCase")]` struct returns camelCase fields too
 * (e.g. `encryptionPubkeyHex`). The IPC surface exercised here is
 * the v3 device-key API registered in apps/desktop/src/lib.rs:173-233 —
 * migrated off the pre-HPKE nsec commands (generate_keypair, is_valid_nsec,
 * get_public_key, key_pair_from_nsec, encrypt_with_pin, decrypt_with_pin)
 * that no longer exist anywhere in apps/desktop/src (#1126).
 *
 * Epic 88: Desktop & Mobile E2E Tests.
 */

/** `device_keys::DeviceKeyState` IPC response (camelCase via serde). */
interface DeviceKeyState {
  deviceId: string
  signingPubkeyHex: string
  encryptionPubkeyHex: string
}

/** `hpke_envelope::HpkeEnvelope` IPC response: `{enc, ct}`, lowercase hex. */
interface HpkeEnvelope {
  enc: string
  ct: string
}

describe('Native Crypto IPC', () => {
  it('should detect Tauri environment', async () => {
    // Wait for Tauri internals to be injected — on Windows WebView2, the
    // preload script can lag behind the first test execution.
    await browser.waitUntil(
      async () => {
        const ready = await browser.execute(
          () => typeof window.__TAURI_INTERNALS__?.invoke === 'function',
        )
        return ready === true
      },
      { timeout: 10_000, timeoutMsg: '__TAURI_INTERNALS__ not available after 10s' },
    )

    const result = await browser.execute(() => {
      const internals = window.__TAURI_INTERNALS__
      return {
        hasInternals: typeof internals !== 'undefined',
        hasInvoke: typeof internals?.invoke === 'function',
        hasMetadata: typeof internals?.metadata === 'object',
      }
    })
    expect(result.hasInternals).toBe(true)
    expect(result.hasInvoke).toBe(true)
  })

  it('should generate a device keypair and hold secrets only in Rust (device_generate_and_load)', async () => {
    const result = await browser.execute(async () => {
      try {
        const invoke = window.__TAURI_INTERNALS__?.invoke
        if (!invoke) return { success: false as const, error: 'invoke not available' }

        const state = await invoke('device_generate_and_load', {
          pin: '12345678',
          deviceId: 'wdio-test-device-1',
        }) as DeviceKeyState

        const unlocked = await invoke('is_crypto_unlocked') as boolean

        return {
          success: true as const,
          deviceId: state.deviceId,
          hasSigningPubkey: typeof state.signingPubkeyHex === 'string'
            && state.signingPubkeyHex.length === 64,
          hasEncryptionPubkey: typeof state.encryptionPubkeyHex === 'string'
            && state.encryptionPubkeyHex.length === 64,
          // The PIN-encrypted blob stays in Rust: only public fields come back.
          responseKeys: Object.keys(state).sort(),
          stored: await invoke('has_device_keys') as boolean,
          unlocked,
        }
      } catch (e: unknown) {
        return { success: false as const, error: e instanceof Error ? e.message : String(e) }
      }
    })

    if (!result.success) throw new Error(`IPC failed: ${result.error}`)
    expect(result.deviceId).toBe('wdio-test-device-1')
    expect(result.hasSigningPubkey).toBe(true)
    expect(result.hasEncryptionPubkey).toBe(true)
    expect(result.responseKeys).toEqual(['deviceId', 'encryptionPubkeyHex', 'signingPubkeyHex'])
    expect(result.stored).toBe(true)
    // device_generate_and_load loads the freshly generated secrets into
    // CryptoState immediately — no separate unlock step needed.
    expect(result.unlocked).toBe(true)
  })

  it('should lock, then unlock with the correct PIN via unlock_with_pin (and reject the wrong one)', async () => {
    const result = await browser.execute(async () => {
      try {
        const invoke = window.__TAURI_INTERNALS__?.invoke
        if (!invoke) return { success: false as const, error: 'invoke not available' }

        const pin = '87654321'
        // Generating stores the key in the vault; Rust unlocks from there.
        await invoke('device_generate_and_load', { pin, deviceId: 'wdio-test-device-2' })

        await invoke('lock_crypto')
        const lockedAfterLock = !(await invoke('is_crypto_unlocked') as boolean)

        // Wrong PIN must be rejected and must NOT unlock the state.
        let wrongPinRejected = false
        try {
          await invoke('unlock_with_pin', { pin: 'wrong-pin' })
        } catch {
          wrongPinRejected = true
        }
        const stillLockedAfterWrongPin = !(await invoke('is_crypto_unlocked') as boolean)

        // Correct PIN unlocks and returns the public device state.
        const deviceState = await invoke('unlock_with_pin', { pin }) as DeviceKeyState
        const unlockedAfterCorrectPin = await invoke('is_crypto_unlocked') as boolean

        return {
          success: true as const,
          lockedAfterLock,
          wrongPinRejected,
          stillLockedAfterWrongPin,
          deviceIdMatches: deviceState.deviceId === 'wdio-test-device-2',
          unlockedAfterCorrectPin,
        }
      } catch (e: unknown) {
        return { success: false as const, error: e instanceof Error ? e.message : String(e) }
      }
    })

    if (!result.success) throw new Error(`IPC failed: ${result.error}`)
    expect(result.lockedAfterLock).toBe(true)
    expect(result.wrongPinRejected).toBe(true)
    expect(result.stillLockedAfterWrongPin).toBe(true)
    expect(result.deviceIdMatches).toBe(true)
    expect(result.unlockedAfterCorrectPin).toBe(true)
  })

  it('should refuse the device key record to the secure-store commands', async () => {
    const result = await browser.execute(async () => {
      const invoke = window.__TAURI_INTERNALS__?.invoke
      if (!invoke) return { error: 'invoke not available', refusals: [], stored: false }

      await invoke('device_generate_and_load', { pin: '12345678', deviceId: 'wdio-test-device-4' })
      const name = 'llamenos-encrypted-device-keys'
      const refusals: string[] = []
      for (const [command, args] of [
        ['secure_store_get', { name }],
        ['secure_store_set', { name, value: {} }],
        ['secure_store_delete', { name }],
      ] as const) {
        try {
          await invoke(command, args)
          refusals.push(`${command} accepted`)
        } catch (e) {
          refusals.push(String(e))
        }
      }
      return { error: null, refusals, stored: await invoke('has_device_keys') as boolean }
    })

    expect(result.error).toBe(null)
    expect(result.refusals).toHaveLength(3)
    for (const refusal of result.refusals) expect(refusal).toContain('is not a record this vault keeps')
    expect(result.stored).toBe(true)
  })

  it('should round-trip a shape seal/open through the real Rust crate', async () => {
    const result = await browser.execute(async () => {
      try {
        const invoke = window.__TAURI_INTERNALS__?.invoke
        if (!invoke) return { success: false as const, error: 'invoke not available' }

        const state = await invoke('device_generate_and_load', {
          pin: '11112222',
          deviceId: 'wdio-test-device-3',
        }) as DeviceKeyState
        const recipientPubkeyHex = state.encryptionPubkeyHex

        const plaintext = 'hello from a real RFC 9180 HPKE roundtrip'
        const plaintextHex = Array.from(new TextEncoder().encode(plaintext))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('')

        // The webview names a shape and its fields; Rust supplies label and AAD.
        const envelope = await invoke('shape_seal', {
          shape: 'platform-role-name',
          recipientPubkeyHex,
          aadFields: ['role-wdio'],
          plaintextHex,
        }) as HpkeEnvelope

        const decryptedHex = await invoke('shape_open_from_state', {
          shape: 'platform-role-name',
          aadFields: ['role-wdio'],
          envelope,
        }) as string
        const decrypted = decryptedHex.match(/.{1,2}/g)?.map((byte) => parseInt(byte, 16)) ?? []
        const decryptedText = new TextDecoder().decode(new Uint8Array(decrypted))

        // Another shape (so another label as HPKE info) must fail.
        let wrongShapeRejected = false
        try {
          await invoke('shape_open_from_state', { shape: 'platform-role-description', aadFields: ['role-wdio'], envelope })
        } catch (e) {
          wrongShapeRejected = /decryption_failed/.test(String(e))
        }

        // The hub-key and PUK-seed envelopes stay in Rust: sealed as their OWN
        // shape (so a mismatch cannot be the reason), they are still refused.
        const refused: Record<string, boolean> = {}
        for (const [shape, aadFields] of [['hub-key', []], ['puk-seed', ['wdio-test-device-3']]] as const) {
          const sealed = await invoke('shape_seal', {
            shape,
            recipientPubkeyHex,
            aadFields,
            plaintextHex: '07'.repeat(32),
          }) as HpkeEnvelope
          try {
            await invoke('shape_open_from_state', { shape, aadFields, envelope: sealed })
            refused[shape] = false
          } catch (e) {
            refused[shape] = /not openable from the webview/.test(String(e))
          }
        }

        return {
          success: true as const,
          envelopeKeys: Object.keys(envelope).sort(),
          roundTrip: decryptedText === plaintext,
          wrongShapeRejected,
          refused,
        }
      } catch (e: unknown) {
        return { success: false as const, error: e instanceof Error ? e.message : String(e) }
      }
    })

    if (!result.success) throw new Error(`IPC failed: ${result.error}`)
    expect(result.envelopeKeys).toEqual(['ct', 'enc'])
    expect(result.roundTrip).toBe(true)
    expect(result.wrongShapeRejected).toBe(true)
    expect(Object.values(result.refused)).toEqual([true, true])
  })
})
