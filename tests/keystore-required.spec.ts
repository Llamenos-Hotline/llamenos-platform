/**
 * With no OS keystore the desktop refuses to run, and says how to fix it (#2145).
 *
 * The device key is sealed under a key that lives only in the OS keystore
 * (apps/desktop/src/keystore.rs). A passphrase-only mode is the offline-guessable
 * state that issue exists to remove, so there is no fallback: the app puts up a
 * blocking notice with the system's own words and a help link, and it clears the
 * moment a keystore answers. The webview-side stand-in for "no keystore" is the
 * mock's MOCK_KEYSTORE_UNAVAILABLE_FLAG (tests/mocks/vault-storage.ts).
 */
import { test, expect } from './console-guard'
import { TestIds } from './test-ids'
import { MOCK_KEYSTORE_UNAVAILABLE_FLAG } from './mocks/vault-storage'

test.describe('No OS keystore', () => {
  test('refuses with an explanation, the reason and a help link', async ({ page }) => {
    await page.addInitScript((flag) => {
      ;(window as unknown as Record<string, unknown>)[flag] = true
    }, MOCK_KEYSTORE_UNAVAILABLE_FLAG)
    await page.goto('/login')

    const screen = page.getByTestId(TestIds.KEYSTORE_REQUIRED_SCREEN)
    await expect(screen).toBeVisible()
    await expect(page.getByTestId(TestIds.KEYSTORE_REQUIRED_REASON)).toContainText('no Secret Service is running')
    await expect(page.getByTestId(TestIds.KEYSTORE_REQUIRED_HELP)).toHaveAttribute(
      'href',
      /DESKTOP_BUILD\.md#os-keystore-required$/,
    )
  })

  test('nothing is enrolled: the device key is refused, not kept in memory', async ({ page }) => {
    await page.addInitScript((flag) => {
      ;(window as unknown as Record<string, unknown>)[flag] = true
    }, MOCK_KEYSTORE_UNAVAILABLE_FLAG)
    await page.goto('/login')
    await page.waitForFunction(() => !!(window as unknown as Record<string, unknown>).__TEST_PLATFORM)

    const outcome = await page.evaluate(async () => {
      const platform = (window as unknown as Record<string, unknown>).__TEST_PLATFORM as {
        deviceImportAndLoad(seedHex: string, pin: string, deviceId: string): Promise<unknown>
        persistAndUnlockDeviceKeys(encrypted: unknown, pin: string): Promise<unknown>
        isCryptoUnlocked(): Promise<boolean>
      }
      const encrypted = await platform.deviceImportAndLoad('ab'.repeat(32), 'a-passphrase-1', 'keystore-test')
      let refusal: string | null = null
      try {
        await platform.persistAndUnlockDeviceKeys(encrypted, 'a-passphrase-1')
      } catch (err) {
        refusal = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      }
      return { refusal, unlocked: await platform.isCryptoUnlocked(), stored: Object.keys(localStorage).filter(k => k.includes('VAULT')) }
    })

    expect(outcome.refusal).toMatch(/^KeystoreUnavailableError: keystore_unavailable/)
    expect(outcome.unlocked, 'a key that could not be stored must not stay loaded').toBe(false)
    expect(outcome.stored, 'nothing reaches the vault').toEqual([])
  })

  test('with a keystore the notice never appears', async ({ page }) => {
    await page.goto('/login')
    await page.waitForFunction(() => !!(window as unknown as Record<string, unknown>).__TEST_PLATFORM)
    const status = await page.evaluate(() => {
      const platform = (window as unknown as Record<string, unknown>).__TEST_PLATFORM as {
        getKeystoreStatus(): Promise<{ available: boolean }>
      }
      return platform.getKeystoreStatus()
    })
    expect(status.available).toBe(true)
    await expect(page.getByTestId(TestIds.KEYSTORE_REQUIRED_SCREEN)).toHaveCount(0)
  })
})
