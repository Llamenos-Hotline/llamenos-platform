/**
 * Backup restore step definitions.
 * Matches: packages/test-specs/features/platform/desktop/auth/backup-restore.feature
 *
 * The backup is written by the app itself — `generateRecoveryKey` and
 * `generateBackupFromState` through `window.__TEST_PLATFORM`, i.e. the same
 * calls `onboarding.tsx` and `AdminBootstrap.tsx` make — and then read back
 * through the login UI. No step re-implements the container, because a test
 * that builds its own backup proves only that the test agrees with itself
 * (#1709: that is exactly how three incompatible implementations survived).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { Given, When, Then } from '../fixtures'
import { TestIds } from '../../test-ids'
import { Timeouts } from '../../helpers'
import { tmpDir } from '../../helpers/tmp'

const BACKUP_PIN = 'backup-pin-7'

function writeTempBackup(name: string, content: string): string {
  const path = join(tmpDir('llamenos-backup-'), name)
  writeFileSync(path, content, 'utf-8')
  return path
}

Given('I have downloaded an encrypted backup of my device key', async ({ page, backupWorld }) => {
  await page.goto('/login')
  await page.evaluate(() => {
    localStorage.clear()
    sessionStorage.clear()
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForFunction(
    () => !!(window as unknown as Record<string, unknown>).__TEST_PLATFORM,
    undefined, { timeout: Timeouts.AUTH },
  )

  // Mint a device key, then write a backup of it exactly as onboarding does.
  const written = await page.evaluate(async (pin) => {
    const platform = (window as unknown as Record<string, unknown>).__TEST_PLATFORM as {
      generateKeypairAndLoad(pin: string): Promise<{ publicKey: string }>
      generateRecoveryKey(): Promise<string>
      generateBackupFromState(pin: string, recoveryKey: string): Promise<string>
      getDevicePubkeys(): Promise<{ encryptionPubkeyHex: string } | null>
    }
    const generated = await platform.generateKeypairAndLoad(pin)
    const device = await platform.getDevicePubkeys()
    const recoveryKey = await platform.generateRecoveryKey()
    const backupJson = await platform.generateBackupFromState(pin, recoveryKey)
    return {
      recoveryKey,
      backupJson,
      pubkeyHex: generated.publicKey,
      encryptionPubkeyHex: device?.encryptionPubkeyHex ?? '',
    }
  }, BACKUP_PIN)

  // The displayed key must be base32 with dashes — the shape a user retypes.
  expect(written.recoveryKey).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{2,4})+$/)

  backupWorld.recoveryKey = written.recoveryKey
  backupWorld.pin = BACKUP_PIN
  backupWorld.pubkeyHex = written.pubkeyHex
  expect(written.encryptionPubkeyHex).toMatch(/^[0-9a-f]{64}$/)
  backupWorld.encryptionPubkeyHex = written.encryptionPubkeyHex
  backupWorld.filePath = writeTempBackup('backup-roundtrip.json', written.backupJson)

  // Start the restore from a clean slate: a stored key would show PIN entry
  // instead of the recovery view.
  await page.evaluate(() => {
    localStorage.clear()
    sessionStorage.clear()
  })
})

When('I upload my encrypted backup file', async ({ page, backupWorld }) => {
  await page.getByTestId(TestIds.BACKUP_FILE_INPUT).setInputFiles(backupWorld.filePath)
  await expect(page.getByTestId(TestIds.RECOVERY_KEY_INPUT)).toBeVisible({ timeout: Timeouts.ELEMENT })
})

When('I upload a version 3 backup file', async ({ page }) => {
  // The container the pre-#1709 Rust writer emitted. No build can read it.
  const legacy = JSON.stringify({
    v: 3,
    deviceId: '00000000-0000-4000-8000-000000000000',
    signingPubkeyHex: '11'.repeat(32),
    encryptionPubkeyHex: '22'.repeat(32),
    encryptedPayload: '33'.repeat(76),
  })
  await page.getByTestId(TestIds.BACKUP_FILE_INPUT)
    .setInputFiles(writeTempBackup('backup-legacy-v3.json', legacy))
})

When('I upload a version 5 backup file', async ({ page }) => {
  // A real v5 backup, written by packages/crypto before backups carried the
  // X-Wing seed (#3053) — the crate's own refusal vector.
  const fixture = JSON.parse(readFileSync(
    join(process.cwd(), 'packages/crypto/tests/fixtures/backup-v5-without-xwing-seed.json'), 'utf-8',
  )) as { backup: unknown }
  await page.getByTestId(TestIds.BACKUP_FILE_INPUT)
    .setInputFiles(writeTempBackup('backup-v5.json', JSON.stringify(fixture.backup)))
})

When('I enter my recovery key', async ({ page, backupWorld }) => {
  await page.getByTestId(TestIds.RECOVERY_KEY_INPUT).fill(backupWorld.recoveryKey)
})

When('I enter a different recovery key', async ({ page }) => {
  // Valid shape, wrong key — so the rejection comes from the AEAD tag check and
  // not from a format guard.
  await page.getByTestId(TestIds.RECOVERY_KEY_INPUT).fill('AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GG')
})

When('I enter the PIN the backup was made with', async ({ page, backupWorld }) => {
  await page.getByTestId(TestIds.RECOVERY_PIN_INPUT).fill(backupWorld.pin)
})

When('I submit the backup for decryption', async ({ page }) => {
  await page.getByTestId(TestIds.DECRYPT_BACKUP_BTN).click()
})

When('I set a new PIN of {string}', async ({ page }, pin: string) => {
  const pinField = page.getByTestId(TestIds.PIN_INPUT).locator('input')
  await expect(pinField).toBeVisible({ timeout: Timeouts.ELEMENT })
  await pinField.fill(pin)
  await pinField.press('Enter')
  // Confirmation pass.
  await expect(pinField).toHaveValue('', { timeout: Timeouts.ELEMENT })
  await pinField.fill(pin)
  await pinField.press('Enter')
})

Then('I should be asked to create a new PIN', async ({ page }) => {
  await expect(page.getByTestId(TestIds.PIN_INPUT)).toBeVisible({ timeout: Timeouts.AUTH })
})

Then('the restored device key matches the one the backup was made from', async ({ page, backupWorld }) => {
  // The behavioural assertion: the key manager is unlocked holding the SAME
  // public key the backup was written from. The signing seed itself never
  // crossed into the webview — only Rust (or, here, the IPC mock) ever saw it.
  const readKeyManager = () => page.evaluate(() => {
    const km = (window as unknown as Record<string, unknown>).__TEST_KEY_MANAGER as {
      getPublicKeyHex(): string | null
      isUnlocked(): boolean
    }
    return { pubkeyHex: km.getPublicKeyHex(), unlocked: km.isUnlocked() }
  })
  await expect.poll(async () => (await readKeyManager()).pubkeyHex, { timeout: Timeouts.AUTH })
    .toBe(backupWorld.pubkeyHex)
  expect((await readKeyManager()).unlocked).toBe(true)
  // And the SAME decryption key (#2140): a restore that kept the identity but
  // re-derived the X25519 key would open nothing sealed before the backup.
  const restored = await page.evaluate(async () => {
    const platform = (window as unknown as Record<string, unknown>).__TEST_PLATFORM as {
      getDevicePubkeys(): Promise<{ encryptionPubkeyHex: string } | null>
    }
    return (await platform.getDevicePubkeys())?.encryptionPubkeyHex ?? null
  })
  expect(restored).toBe(backupWorld.encryptionPubkeyHex)
})

// --- Keyboard-only restore (#2215) ------------------------------------------
// Nothing below clicks, hovers or fills: every interaction is Tab, Enter or
// typed keys, and every assertion is about where focus is and what the field
// is called to assistive technology.

When('I choose my encrypted backup file using only the keyboard', async ({ page, backupWorld }) => {
  // Walk the tab order until the file button is focused. If the picker were a
  // div, or the hidden input were the only control, this walk would never land.
  const focusedTestId = () => page.evaluate(
    () => document.activeElement?.getAttribute('data-testid') ?? null,
  )
  // The walk starts once the login page has rendered. "I am on the login
  // screen" waits only for domcontentloaded, and a Tab pressed before React
  // renders moves nothing: on a loaded runner the page appeared with four of
  // the twelve presses left, and focus stopped on the theme buttons.
  await expect(page.getByTestId('backup-file-btn')).toBeVisible({ timeout: Timeouts.ELEMENT })
  for (let i = 0; i < 12 && (await focusedTestId()) !== 'backup-file-btn'; i++) {
    await page.keyboard.press('Tab')
  }
  expect(await focusedTestId(), 'the backup file button must be reachable by Tab').toBe('backup-file-btn')

  // Enter on the button must reach the file input, which is what opens the
  // chooser. The native dialog itself is not asserted: headless Chromium drops
  // it intermittently when workers run in parallel, even though the click on
  // the input is dispatched every time.
  //
  // The listener is installed and AWAITED before the key goes down. Starting
  // the evaluate and pressing Enter without awaiting it lets the keypress
  // overtake the registration, the click lands before anyone is listening, and
  // the step fails on a correct app (~10% of runs on a fast local machine, both
  // attempts on the slower ubuntu-26.04 runner, #2379).
  await page.evaluate(() => {
    const probe = window as unknown as { __fileInputClicked?: boolean }
    probe.__fileInputClicked = false
    document.addEventListener('click', e => {
      if ((e.target as HTMLElement).tagName === 'INPUT') probe.__fileInputClicked = true
    }, true)
  })
  await page.keyboard.press('Enter')
  await expect
    .poll(
      () => page.evaluate(() => (window as unknown as { __fileInputClicked?: boolean }).__fileInputClicked),
      { message: 'Enter on the button must activate the file input' },
    )
    .toBe(true)
  await page.getByTestId(TestIds.BACKUP_FILE_INPUT).setInputFiles(backupWorld.filePath)
})

Then('focus should be on the recovery key field named {string}', async ({ page }, name: string) => {
  const field = page.getByLabel(name, { exact: true })
  await expect(field).toBeFocused({ timeout: Timeouts.ELEMENT })
  await expect(field).toHaveAttribute('data-testid', TestIds.RECOVERY_KEY_INPUT)
  // The step's heading is the field group's name, so entering it announces both.
  await expect(page.getByRole('group', { name: 'Decrypt backup file' })).toBeVisible()
})

When('I type my recovery key and move to the decrypt button using only the keyboard', async ({ page, backupWorld }) => {
  await page.keyboard.type(backupWorld.recoveryKey)
  // Recovery key → PIN field → Decrypt button.
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(page.getByTestId(TestIds.DECRYPT_BACKUP_BTN)).toBeFocused()
})

Then('focus should be on the new PIN field named {string}', async ({ page }, name: string) => {
  const field = page.getByLabel(name, { exact: true })
  await expect(field).toBeFocused({ timeout: Timeouts.AUTH })
  await expect(field).toHaveAttribute('type', 'password')
})

Then('the new PIN field should be described by the create PIN heading', async ({ page }) => {
  const field = page.getByTestId(TestIds.PIN_INPUT).locator('input')
  await expect(field).toHaveAccessibleDescription(/Create a PIN or passphrase/)
})

When('I type the PIN {string} and press Enter using only the keyboard', async ({ page }, pin: string) => {
  await page.keyboard.type(pin)
  await page.keyboard.press('Enter')
})

Then('the new PIN field should announce the confirm PIN heading', async ({ page }) => {
  const field = page.getByTestId(TestIds.PIN_INPUT).locator('input')
  // Focus stays in the field across create → confirm, so the change has to
  // arrive through the live region and the field's description.
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('')
  await expect(page.getByRole('status').filter({ hasText: 'Confirm your PIN or passphrase' })).toBeVisible()
  await expect(field).toHaveAccessibleDescription(/Confirm your PIN or passphrase/)
})

Then('the new PIN field name should not contain the PIN {string}', async ({ page }, pin: string) => {
  const field = page.getByTestId(TestIds.PIN_INPUT).locator('input')
  await page.keyboard.type(pin)
  await expect(field).toHaveValue(pin)
  await expect(field).toHaveAccessibleName('Enter your PIN or passphrase')
  expect(await field.evaluate((el: HTMLInputElement) => el.getAttribute('aria-label') ?? '')).not.toContain(pin)
  await expect(field).not.toHaveAccessibleDescription(new RegExp(pin))
})
