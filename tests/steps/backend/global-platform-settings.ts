/**
 * Writing the instance-wide spam / call / messaging settings from a scenario.
 *
 * `PATCH /settings/spam`, `/settings/call` and `/settings/messaging` with no hub
 * write the `system_settings` singleton — the platform values every hub without an
 * override of its own inherits (`SpamSettingsService.getSpamSettings(hubId)` layers
 * hub overrides over that row). A write there is therefore read by EVERY concurrent
 * scenario: with `voiceCaptchaEnabled` left on, `/language-selected` starts a CAPTCHA
 * instead of ringing, and every call-routing scenario that follows fails (#3143).
 *
 * So the write is only possible from a scenario tagged @global-setting (the serial
 * project, which never overlaps `backend-bdd`), and the After hook below puts back
 * exactly the settings that were there before the scenario first wrote.
 */
import type { PlatformSettingsSnapshot } from '../../db-helpers'
import { TestDB } from '../../db-helpers'
import { After, getState, setState } from './fixtures'

const KEY = 'global-platform-settings'

interface GlobalPlatformSettingsState {
  /** The platform settings as they were before this scenario's first write. */
  before?: PlatformSettingsSnapshot
}

function getGPS(world: Record<string, unknown>): GlobalPlatformSettingsState {
  return { ...getState<Partial<GlobalPlatformSettingsState> | undefined>(world, KEY) }
}

After(async ({ world }) => {
  const { before } = getGPS(world)
  if (before) await TestDB.restorePlatformSettings(before)
})

/**
 * Record the platform spam / call / messaging settings so the After hook can undo
 * the scenario's writes. Call it BEFORE the first write — a failed PATCH is then
 * still undone, and a second write in the same scenario cannot replace the snapshot
 * with its own first one. Throws unless the scenario is tagged @global-setting.
 */
export async function rememberPlatformSettings(
  world: Record<string, unknown>,
  tags: readonly string[],
): Promise<void> {
  if (!tags.includes('@global-setting')) {
    throw new Error(
      'This step writes the instance-wide spam/call/messaging settings, which every hub without '
      + 'its own override inherits. Tag the scenario @global-setting so it runs in the serial '
      + 'project and cannot reach the concurrent call and messaging scenarios.',
    )
  }
  if (getGPS(world).before === undefined) {
    setState(world, KEY, { before: await TestDB.snapshotPlatformSettings() } satisfies GlobalPlatformSettingsState)
  }
}
