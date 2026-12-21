import { eq, isNull } from 'drizzle-orm'
import type { Database } from '../db'
import { hubs, hubSettings, systemSettings, providerConfigs } from '../db/schema'
import type {
  MessagingConfig,
  MessagingChannelType,
  EnabledChannels,
} from '@shared/types'
import { DEFAULT_MESSAGING_CONFIG } from '@shared/types'
import type { HubChannelType } from '@protocol/schemas/provider-setup'
import { webhookSecretProblem } from '../messaging/webhook-secret'
import { ServiceError } from './service-error'
import { SINGLETON_ID, getSettings } from './system-settings-row'
import type { HubSettingsService } from './hub-settings'
import {
  carryOverSecrets,
  hasPlaintextSecrets,
  openMessagingConfig,
  sealMessagingConfig,
} from './messaging-secrets'

/**
 * What a hub's `hub_settings.channels` says about one channel: `unset` when the
 * hub has never recorded any switch (the deployment-wide answer stands).
 */
export type HubChannelSwitch = 'on' | 'off' | 'unset'

function hubChannelSwitch(channels: unknown, channel: HubChannelType): HubChannelSwitch {
  if (!channels || typeof channels !== 'object' || Object.keys(channels).length === 0) return 'unset'
  return (channels as Partial<Record<HubChannelType, boolean>>)[channel] === true ? 'on' : 'off'
}

/**
 * Messaging channel configuration and which channels are enabled.
 */
export class MessagingConfigService {
  constructor(
    protected db: Database,
    private readonly hubSettings: HubSettingsService,
    /** SERVER_KEK: seals the channel credentials at rest (#3031). */
    private readonly serverKek?: string,
  ) {}

  /**
   * The messaging config with its credentials in the clear, for the adapters
   * that send with them. Never return this from an API: go through
   * `redactMessagingConfig`.
   */
  async getMessagingConfig(): Promise<MessagingConfig> {
    const row = await getSettings(this.db)
    const stored = row.messagingConfig as Record<string, unknown> | null
    return stored && Object.keys(stored).length > 0
      ? (openMessagingConfig(stored, this.serverKek) as unknown as MessagingConfig)
      : DEFAULT_MESSAGING_CONFIG
  }

  /**
   * Seal any credential still stored in the clear. Run at boot: a row written
   * before #3031 holds them as plain jsonb, and a SQL migration cannot seal
   * them because the key lives in the application's environment. Idempotent;
   * returns whether a row was rewritten.
   */
  async sealStoredSecrets(): Promise<boolean> {
    const row = await getSettings(this.db)
    const stored = row.messagingConfig as Record<string, unknown> | null
    if (!stored || !hasPlaintextSecrets(stored)) return false
    const sealed = sealMessagingConfig(openMessagingConfig(stored, this.serverKek), this.serverKek)
    await this.db
      .update(systemSettings)
      .set({ messagingConfig: sealed })
      .where(eq(systemSettings.id, SINGLETON_ID))
    return true
  }

  async updateMessagingConfig(
    data: Partial<MessagingConfig>,
  ): Promise<MessagingConfig> {
    // Judge only what this request writes: a stored config that predates the
    // requirement must not block an unrelated edit, and it stays fail-closed
    // anyway (its adapter refuses to build and its webhook is rejected).
    const current = await this.getMessagingConfig()
    // A client that read the redacted config never held the secrets, so a
    // channel it sends back keeps the stored ones it leaves out.
    const incoming = carryOverSecrets(data, current)

    const secretProblem = webhookSecretProblem(incoming)
    if (secretProblem) throw new ServiceError(400, secretProblem)

    const updated = { ...current, ...incoming }

    // Derive enabledChannels from individual channel configs unless caller set it explicitly
    if (!('enabledChannels' in data)) {
      const derived: MessagingChannelType[] = []
      if (updated.sms?.enabled) derived.push('sms')
      if (updated.whatsapp) derived.push('whatsapp')
      if (updated.signal) derived.push('signal')
      if (updated.rcs) derived.push('rcs')
      if (updated.telegram?.enabled) derived.push('telegram')
      updated.enabledChannels = derived
    }

    if (updated.inactivityTimeout < 5 || updated.inactivityTimeout > 1440) {
      throw new ServiceError(
        400,
        'Inactivity timeout must be between 5 and 1440 minutes',
      )
    }
    if (
      updated.maxConcurrentPerUser < 1 ||
      updated.maxConcurrentPerUser > 20
    ) {
      throw new ServiceError(
        400,
        'Max concurrent must be between 1 and 20',
      )
    }

    await this.db
      .update(systemSettings)
      .set({ messagingConfig: sealMessagingConfig(updated, this.serverKek) })
      .where(eq(systemSettings.id, SINGLETON_ID))
    return updated
  }

  /**
   * Has this hub switched `channel` on? The switches are `hub_settings.channels`
   * (written by `PUT /hubs/:hubId/onboard/channels`).
   *
   * A hub that has never recorded any — one not set up through hub onboarding —
   * has no per-hub restriction, so the deployment-wide answer stands and this
   * is true. Once recorded the object is the whole truth for the hub: a channel
   * it does not name is off, exactly as `enableChannel` seeds every channel false.
   */
  async isHubChannelEnabled(hubId: string, channel: HubChannelType): Promise<boolean> {
    const { channels } = await this.hubSettings.getHubSettings(hubId)
    return hubChannelSwitch(channels, channel) !== 'off'
  }

  /** Every active hub's switch for `channel`, by hub id. */
  async listHubChannelSwitches(channel: HubChannelType): Promise<Map<string, HubChannelSwitch>> {
    const rows = await this.db
      .select({ hubId: hubs.id, settings: hubSettings.settings })
      .from(hubs)
      .leftJoin(hubSettings, eq(hubSettings.hubId, hubs.id))
      .where(eq(hubs.status, 'active'))
    return new Map(rows.map(({ hubId, settings }) => [
      hubId,
      hubChannelSwitch((settings as Record<string, unknown> | null)?.channels, channel),
    ]))
  }

  async getEnabledChannels(env: {
    TWILIO_ACCOUNT_SID?: string
    TWILIO_AUTH_TOKEN?: string
    TWILIO_PHONE_NUMBER?: string
  }): Promise<EnabledChannels> {
    const row = await getSettings(this.db)
    const [providerConfig] = await this.db
      .select()
      .from(providerConfigs)
      .where(isNull(providerConfigs.hubId))
      .limit(1)
    // `messaging_config` is partially-written JSON: a fresh install stores `{}`,
    // so every field is optional until a channel is configured, and `Partial<>`
    // makes the guards below mandatory. (Casting it as complete threw a TypeError
    // on `{}`, `GET /api/config` reported every channel disabled, and the desktop
    // showed "No messaging channels enabled" on a deployment that had them.)
    const messagingConfig = row.messagingConfig as Partial<MessagingConfig> | null

    const voiceEnabled =
      !!providerConfig ||
      !!(
        env.TWILIO_ACCOUNT_SID &&
        env.TWILIO_AUTH_TOKEN &&
        env.TWILIO_PHONE_NUMBER
      )

    return {
      voice: voiceEnabled,
      sms: messagingConfig?.enabledChannels?.includes('sms') ?? false,
      whatsapp: messagingConfig?.enabledChannels?.includes('whatsapp') ?? false,
      signal: messagingConfig?.enabledChannels?.includes('signal') ?? false,
      rcs: messagingConfig?.enabledChannels?.includes('rcs') ?? false,
      telegram: messagingConfig?.enabledChannels?.includes('telegram') ?? false,
      reports: row.reportsEnabled,
    }
  }
}
