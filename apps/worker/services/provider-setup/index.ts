import { clearTables } from '../../db/reset-tables'
import { eq, and, desc, sql } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import type { Database } from '../../db'
import { RETIRED_PROVIDER_FIELDS } from '@protocol/schemas/settings'
import { providerConfigs, oauthStates, signalRegistrations, a2pRegistrations, systemSettings } from '../../db/schema'
import type { TelephonyProviderType } from '@protocol/schemas/settings'
import type { MessagingChannelType } from '@shared/types'
import type {
  OwnedNumber,
  AvailableNumber,
  NumberSearchQuery,
  NumberProvisionRequest,
  ProviderStatusResponse,
  WebhookUrlsResponse,
  SipTrunkStatus,
  ChannelAssignmentsResponse,
} from '@protocol/schemas/provider-setup'
import { buildProviderWebhookUrls } from '../../lib/provider-webhook-urls'
import { ProviderConfigService } from '../provider-config'
import { assignChannel, assignNumber, loadAssignedChannels, loadChannelAssignments, loadHubNumbers, recordProvisionedNumber, replaceAssignedChannels, replaceDeclaredNumbers, setPrimaryDeclaredNumber, type HubNumber } from '../hub-numbers'
import type { HubNumberScope } from '../../db/schema'
import { getProviderCapability, hasCapability } from './registry'
import { encryptCredentials, decryptCredentials, providerCredentialSeal } from './crypto'
import type { WebhookUrls, ConnectionTestResult, SipTrunkConfig, SipTrunkRequest } from './types'
import { ProviderApiError } from './types'
import { TRUNK } from './providers/asterisk'
import { createCarrierResolver, reloadSipEdge } from '../../lib/sip-edge-carriers'
import { getSettings, SINGLETON_ID } from '../system-settings-row'

/** Fields a hub admin used to type for Asterisk that the deployment now owns (#1332) */
const ASTERISK_DEPLOYMENT_FIELDS = ['ariUrl', 'ariUsername', 'ariPassword'] as const

export class ProviderSetup {
  private readonly providerConfig: ProviderConfigService
  private readonly carrierCidrs = createCarrierResolver()

  constructor(
    private readonly db: Database,
    private readonly serverKek: string,
    /** Public webhook origin — see `webhookOrigin` in lib/provider-webhook-urls.ts. */
    private readonly webhookOrigin: string,
  ) {
    this.providerConfig = new ProviderConfigService(db)
  }

  /**
   * Save a provider's credentials. `phoneNumbers` are the numbers the operator
   * declares for the hub — on a self-hosted PBX, the DIDs the carrier delivers,
   * which no provider API can enumerate. They replace the hub's declared set;
   * the single `phoneNumber` is the hotline number and replaces only the
   * primary. Omitting both leaves the hub's numbers alone.
   *
   * `numberScope` is the authority the caller declares them with: `platform`
   * only for a caller holding instance authority (`system:manage-hubs`), else
   * `hub` — which routes only calls the hub's own provider account delivers
   * (see `hub_numbers.scope`).
   *
   * A hubless (instance-wide) provider has no hub to route to, so its number is
   * kept in its credentials, where the adapter reads the number it dials from.
   */
  async configure(
    provider: TelephonyProviderType,
    credentials: Record<string, string>,
    hubId: string | undefined,
    phoneNumber: string | undefined,
    phoneNumbers: readonly string[] | undefined,
    numberScope: HubNumberScope,
  ): Promise<{ ok: true }> {
    const impl = getProviderCapability(provider)
    if (!impl) {
      throw new ProviderApiError(`Provider ${provider} not supported`, 400, 'Unsupported provider')
    }

    // The PBX's ARI endpoint is the deployment's (ARI_REST_URL, ARI_USERNAME,
    // ARI_PASSWORD), never an admin's to name — see lib/deployment-ari.ts.
    if (provider === 'asterisk') {
      const supplied = ASTERISK_DEPLOYMENT_FIELDS.filter((field) => field in credentials)
      if (supplied.length > 0) {
        throw new ProviderApiError(
          `The Asterisk ARI endpoint is set by the deployment, not here: remove ${supplied.join(', ')}`,
          400,
          'Deployment-owned setting',
        )
      }
    }

    const stored = !hubId && phoneNumber ? { ...credentials, phoneNumber } : credentials
    const encryptedCreds = encryptCredentials(stored, providerCredentialSeal(hubId), this.serverKek)

    // Numbers first: one already held by another hub refuses the request before
    // any credential is stored.
    if (hubId) {
      if (phoneNumbers) await replaceDeclaredNumbers(this.db, hubId, phoneNumbers, numberScope)
      else if (phoneNumber) await setPrimaryDeclaredNumber(this.db, hubId, phoneNumber, numberScope)
    }

    await this.providerConfig.upsertProviderConfig({
      hubId: hubId ?? null,
      providerType: provider,
      credentials: encryptedCreds,
      status: 'connected',
      capabilities: impl.capabilities as string[],
      error: null,
      lastCheckedAt: new Date(),
    })

    return { ok: true }
  }

  /**
   * Remove the provider-WebRTC fields (`RETIRED_PROVIDER_FIELDS`) from every
   * stored provider config (#3441). An admin who switched provider WebRTC on
   * during the pilot saved a Twilio/SignalWire API key secret the platform never
   * uses; it must not linger at rest. Run at boot: the credentials are sealed
   * under SERVER_KEK, which lives in the application's environment, so a SQL
   * migration cannot reach inside them. Idempotent; returns how many rows were
   * rewritten. A row that cannot be opened (a rotated key) is left as it is and
   * reported — one unreadable row must not stop the server booting.
   */
  async stripRetiredCredentials(): Promise<number> {
    const rows = await this.db
      .select({ id: providerConfigs.id, hubId: providerConfigs.hubId, credentials: providerConfigs.credentials })
      .from(providerConfigs)
    let rewritten = 0
    for (const row of rows) {
      if (!row.credentials) continue
      let creds: Record<string, unknown>
      let sealed = true
      try {
        creds = decryptCredentials(row.credentials, providerCredentialSeal(row.hubId), this.serverKek)
      } catch {
        try {
          // A mock provider's credentials are stored as plain JSON (no secret to seal).
          creds = JSON.parse(row.credentials) as Record<string, unknown>
          sealed = false
        } catch {
          console.warn(`[llamenos] provider config ${row.id}: credentials could not be opened; retired fields not checked`)
          continue
        }
      }
      if (!RETIRED_PROVIDER_FIELDS.some((field) => field in creds)) continue
      for (const field of RETIRED_PROVIDER_FIELDS) delete creds[field]
      await this.db
        .update(providerConfigs)
        .set({ credentials: sealed ? encryptCredentials(creds, providerCredentialSeal(row.hubId), this.serverKek) : JSON.stringify(creds) })
        .where(eq(providerConfigs.id, row.id))
      rewritten++
    }
    return rewritten
  }

  async testConnection(
    provider: TelephonyProviderType,
    hubId?: string,
  ): Promise<ConnectionTestResult> {
    const config = await this.getProviderConfigRow(provider, hubId)
    if (!config?.credentials) {
      return {
        connected: false,
        latencyMs: 0,
        error: 'No credentials configured',
        errorType: 'invalid_credentials',
      }
    }

    const impl = getProviderCapability(provider)
    if (!impl) {
      return {
        connected: false,
        latencyMs: 0,
        error: `Provider ${provider} not supported`,
        errorType: 'unknown',
      }
    }

    const creds = decryptCredentials(config.credentials, providerCredentialSeal(config.hubId), this.serverKek)
    const result = await impl.testConnection(creds)

    await this.providerConfig.upsertProviderConfig({
      id: config.id,
      hubId: config.hubId,
      providerType: config.providerType,
      status: result.connected ? 'connected' : 'error',
      capabilities: config.capabilities as string[],
      error: result.error || null,
      lastCheckedAt: new Date(),
    })

    return result
  }

  async listNumbers(
    provider: TelephonyProviderType,
    hubId?: string,
  ): Promise<OwnedNumber[]> {
    const { impl, creds } = await this.resolveProvider(provider, hubId, 'listNumbers')
    return impl.listOwnedNumbers(creds)
  }

  async searchNumbers(
    provider: TelephonyProviderType,
    query: NumberSearchQuery,
    hubId?: string,
  ): Promise<AvailableNumber[]> {
    const { impl, creds } = await this.resolveProvider(provider, hubId, 'provisionNumbers')
    return impl.searchAvailableNumbers(creds, query)
  }

  async provisionNumber(
    provider: TelephonyProviderType,
    request: NumberProvisionRequest,
    hubId?: string,
  ): Promise<OwnedNumber> {
    const { impl, creds } = await this.resolveProvider(provider, hubId, 'provisionNumbers')
    const number = await impl.provisionNumber(creds, request)

    // A number bought for a hub is a number that hub answers on — the same
    // store a declared one lands in, so routing needs nothing provider-specific.
    if (hubId) {
      const config = await this.getProviderConfigRow(provider, hubId)
      await recordProvisionedNumber(this.db, hubId, number.phoneNumber, config?.id ?? null)
    }

    return number
  }

  /** The numbers a hub answers on, primary first. */
  async hubNumbers(hubId: string): Promise<HubNumber[]> {
    return (await loadHubNumbers(this.db, [hubId])).get(hubId) ?? []
  }

  /**
   * Declare the numbers an operator says belong to a hub (a self-hosted PBX's
   * DIDs). Replaces the declared set; provisioned numbers are untouched.
   */
  async declareNumbers(hubId: string, numbers: readonly string[], numberScope: HubNumberScope): Promise<HubNumber[]> {
    return replaceDeclaredNumbers(this.db, hubId, numbers, numberScope)
  }

  /** The messaging channels assigned to a hub. */
  async hubChannels(hubId: string): Promise<MessagingChannelType[]> {
    return loadAssignedChannels(this.db, hubId)
  }

  /** Replace the channels assigned to a hub, all or nothing. Instance authority only; the caller checks it. */
  async assignChannels(hubId: string, channels: readonly MessagingChannelType[]): Promise<MessagingChannelType[]> {
    return this.db.transaction((tx) => replaceAssignedChannels(tx, hubId, channels))
  }

  /** Every configured channel and held number, with how deliveries bind: the instance administrator's view. */
  async channelAssignments(): Promise<ChannelAssignmentsResponse> {
    return loadChannelAssignments(this.db)
  }

  /** Give a channel to a hub (taking it from the hub that held it), or release it. Instance authority only; the caller checks it. */
  async setChannelHub(channel: MessagingChannelType, hubId: string | null): Promise<void> {
    await this.db.transaction((tx) => assignChannel(tx, channel, hubId))
  }

  /** Give a receiving number to a hub, or release it. Instance authority only; the caller checks it. */
  async setNumberHub(number: string, hubId: string | null): Promise<void> {
    await this.db.transaction((tx) => assignNumber(tx, number, hubId))
  }

  /** Every provider-facing webhook URL for a hub (or the global config). */
  webhookUrls(hubId?: string): WebhookUrlsResponse {
    return buildProviderWebhookUrls(this.webhookOrigin, hubId || undefined)
  }

  async configureWebhooks(
    provider: TelephonyProviderType,
    numberId: string,
    options: { enableSms?: boolean; hubId: string },
  ): Promise<void> {
    const { impl, creds } = await this.resolveProvider(
      provider,
      options.hubId,
      'autoWebhooks',
    )

    // The same table GET /provider-setup/webhook-urls shows an admin (#2068).
    const all = this.webhookUrls(options.hubId)
    const urls: WebhookUrls = {
      voiceIncoming: all.voiceIncoming,
      voiceStatus: all.voiceStatus,
    }
    if (options.enableSms) {
      urls.sms = all.messaging.sms
    }

    await impl.configureWebhooks(creds, numberId, urls)
  }

  /**
   * A hosted provider's trunk is the hub's own account's, built from its
   * stored credentials.
   *
   * The self-hosted PBX's is not: it is ONE object for the whole PBX (fixed
   * ids — the sip-bridge dials `PJSIP/<n>@trunk`), written through the ARI
   * endpoint the deployment declared. So it takes no hub, reads no hub's
   * credentials and needs no hub to have configured Asterisk first; the caller
   * has already been held to a platform permission (`routes/provider-setup.ts`).
   */
  async createSipTrunk(
    provider: TelephonyProviderType,
    request: SipTrunkRequest,
    hubId?: string,
  ): Promise<SipTrunkConfig> {
    if (provider === 'asterisk') {
      const impl = getProviderCapability('asterisk')
      if (!impl?.createSipTrunk) {
        throw new ProviderApiError('Provider asterisk does not support sipTrunks', 400, 'Capability not supported')
      }
      // One writer: the PBX gets the trunk's identify and the SIP edge gets the
      // carrier's addresses from this call (#3240). Stored only once the PBX has
      // the trunk, so a refused write leaves the edge as it was.
      const trunk = await impl.createSipTrunk({}, request)
      await this.storeSipCarrierSources(trunk.carrierSources ?? [])
      await reloadSipEdge()
      return trunk
    }
    const { impl, creds } = await this.resolveProvider(provider, hubId, 'sipTrunks')
    return impl.createSipTrunk(creds, request)
  }

  private async storeSipCarrierSources(sipCarrierSources: string[]): Promise<void> {
    await this.db
      .insert(systemSettings)
      .values({ id: SINGLETON_ID, sipCarrierSources })
      .onConflictDoUpdate({ target: systemSettings.id, set: { sipCarrierSources } })
  }

  /** The carrier allowlist the SIP edge pulls: which CIDRs are which trunk (#3240). */
  async sipEdgeCarrierSources(): Promise<{ cidr: string; trunkId: string }[]> {
    const { sipCarrierSources } = await getSettings(this.db)
    return (await this.carrierCidrs(sipCarrierSources)).map((cidr) => ({ cidr, trunkId: TRUNK }))
  }

  /**
   * What the provider holds. The self-hosted PBX's one trunk is read where it
   * is written, at the deployment's ARI endpoint (#1332): like the write it
   * takes no hub and consults no saved config, and the caller has already been
   * held to a platform permission (`routes/provider-setup.ts`).
   *
   * A hosted provider the hub has not saved holds no trunk — that is an answer,
   * not a failure.
   */
  async getSipTrunkStatus(provider: TelephonyProviderType, hubId?: string): Promise<SipTrunkStatus> {
    if (provider === 'asterisk') {
      const impl = getProviderCapability('asterisk')
      if (!impl?.getSipTrunkStatus) {
        throw new ProviderApiError('Provider asterisk cannot report its SIP trunk', 400, 'Capability not supported')
      }
      return impl.getSipTrunkStatus({})
    }
    if (!(await this.getProviderConfigRow(provider, hubId))?.credentials) return { provisioned: false }
    const { impl, creds } = await this.resolveProvider(provider, hubId, 'sipTrunks')
    if (!impl.getSipTrunkStatus) {
      throw new ProviderApiError(`Provider ${provider} cannot report its SIP trunk`, 400, 'Capability not supported')
    }
    return impl.getSipTrunkStatus(creds)
  }

  async createOAuthState(opts: {
    provider: string
    redirectUrl: string
    callbackScheme?: string
    hubId?: string
    ttlMs?: number
  }): Promise<{ stateId: string; expiresAt: Date }> {
    const stateId = randomBytes(32).toString('hex')
    const expiresAt = new Date(Date.now() + (opts.ttlMs ?? 10 * 60 * 1000))
    await this.db.insert(oauthStates).values({
      id: stateId,
      provider: opts.provider,
      hubId: opts.hubId ?? null,
      status: 'pending',
      redirectUrl: opts.redirectUrl,
      callbackScheme: opts.callbackScheme ?? null,
      expiresAt,
    })
    return { stateId, expiresAt }
  }

  async getOAuthState(stateId: string): Promise<typeof oauthStates.$inferSelect | null> {
    const [row] = await this.db.select().from(oauthStates).where(eq(oauthStates.id, stateId))
    return row ?? null
  }

  async completeOAuthState(
    stateId: string,
    credentials: Record<string, unknown>,
    capabilities: string[],
    hubId: string | null,
  ): Promise<void> {
    const [stateRow] = await this.db.select().from(oauthStates).where(eq(oauthStates.id, stateId))
    if (!stateRow) return

    const encryptedCreds = encryptCredentials(credentials, providerCredentialSeal(hubId), this.serverKek)

    await this.providerConfig.upsertProviderConfig({
      hubId: hubId ?? null,
      providerType: stateRow.provider,
      credentials: encryptedCreds,
      status: 'connected',
      capabilities,
      lastCheckedAt: new Date(),
    })

    await this.db.delete(oauthStates).where(eq(oauthStates.id, stateId))
  }

  async failOAuthState(stateId: string): Promise<void> {
    await this.db.delete(oauthStates).where(eq(oauthStates.id, stateId))
  }

  async reset(): Promise<void> {
    await clearTables(this.db, [signalRegistrations, a2pRegistrations, oauthStates, providerConfigs])
  }

  async getProviderStatus(
    provider: TelephonyProviderType,
    hubId?: string,
  ): Promise<ProviderStatusResponse> {
    const config = await this.getProviderConfigRow(provider, hubId)
    if (!config) {
      return {
        provider,
        status: 'disconnected',
        capabilities: [],
      }
    }

    const numbers = config.hubId ? (await loadHubNumbers(this.db, [config.hubId])).get(config.hubId) ?? [] : []
    return {
      provider,
      status: config.status as ProviderStatusResponse['status'],
      capabilities: (config.capabilities as string[]) || [],
      phoneNumbers: numbers.length > 0 ? numbers.map((n: HubNumber) => n.number) : undefined,
      error: config.error || undefined,
      lastCheckedAt: config.lastCheckedAt?.toISOString() || undefined,
    }
  }

  private async getProviderConfigRow(
    provider: TelephonyProviderType,
    hubId?: string | null,
  ): Promise<typeof providerConfigs.$inferSelect | null> {
    // When hubId is provided, look up hub-scoped config.
    // When hubId is undefined/null, look up global config (hub_id IS NULL).
    const hubCondition = hubId
      ? eq(providerConfigs.hubId, hubId)
      : sql`${providerConfigs.hubId} IS NULL`

    const [row] = await this.db
      .select()
      .from(providerConfigs)
      .where(
        and(
          eq(providerConfigs.providerType, provider),
          hubCondition,
        ),
      )
      .orderBy(desc(providerConfigs.createdAt))
      .limit(1)
    return row ?? null
  }

  private async resolveProvider(
    provider: TelephonyProviderType,
    hubId: string | undefined,
    requiredCapability: string,
  ): Promise<{ impl: NonNullable<ReturnType<typeof getProviderCapability>>; creds: Record<string, unknown> }> {
    const config = await this.getProviderConfigRow(provider, hubId)
    if (!config?.credentials) {
      throw new ProviderApiError('Provider not configured — call /configure first', 424, 'Not configured')
    }

    const impl = getProviderCapability(provider)
    if (!impl) {
      throw new ProviderApiError(`Provider ${provider} not supported`, 400, 'Unsupported provider')
    }

    if (!hasCapability(provider, requiredCapability)) {
      throw new ProviderApiError(
        `Provider ${provider} does not support ${requiredCapability}`,
        400,
        'Capability not supported',
      )
    }

    const creds = decryptCredentials(config.credentials, providerCredentialSeal(config.hubId), this.serverKek)
    return { impl, creds }
  }
}

export { ProviderApiError } from './types'
export { getProviderCapability, hasCapability } from './registry'
export { encryptCredentials, decryptCredentials, providerCredentialSeal } from './crypto'
export { registerAllProviders } from './providers'
