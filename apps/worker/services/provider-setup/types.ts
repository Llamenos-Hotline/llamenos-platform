import type {
  OwnedNumber,
  AvailableNumber,
  NumberSearchQuery,
  NumberProvisionRequest,
} from '@protocol/schemas/provider-setup'
import type { TelephonyProviderType } from '@protocol/schemas/settings'
import type { ProviderCapability } from '@protocol/schemas/provider-setup'

/**
 * Webhook URLs to configure on a provider number.
 */
export interface WebhookUrls {
  voiceIncoming: string
  voiceStatus: string
  /**
   * Where the provider asks when `voiceIncoming` is down or answers with an
   * error: a static document on a host other than the origin (#2170). Providers
   * send the caller's number to it, so every provider is told to POST — never
   * GET, which would put the number in that host's access log. Absent
   * when no fallback host is configured, or the provider answers in its own
   * dialplan.
   */
  voiceFallback?: string
  sms?: string
}

/**
 * Result of testing a provider connection.
 */
export interface ConnectionTestResult {
  connected: boolean
  latencyMs: number
  accountName?: string
  error?: string
  errorType?:
    | 'invalid_credentials'
    | 'network_error'
    | 'rate_limited'
    | 'account_suspended'
    | 'unknown'
}

/**
 * What a SIP trunk is created from.
 *
 * `domain` means different things per provider: a hosted provider (Twilio,
 * Telnyx, FreeSWITCH gateway) sends calls to it, while a self-hosted Asterisk
 * trunks to it — there it is the carrier's SIP host[:port].
 */
export interface SipTrunkRequest {
  domain: string
  /**
   * Credentials the carrier issued, for a trunk that registers with the carrier.
   * Omit both for an IP-authenticated trunk. Never returned or logged.
   */
  username?: string
  password?: string
  /**
   * The carrier's own source addresses (IPs, CIDRs of /8 or longer, hostnames). It is the SIP
   * edge's allowlist — where the carrier is authenticated — and reaches no PBX object: behind the
   * edge the PBX sees only the edge's address, and identifies the trunk by the header the edge
   * stamps. Refused when it names the edge, the PBX, a loopback address or a wide network.
   */
  inboundMatch?: string[]
}

/**
 * SIP trunk configuration returned by providers that support trunk creation.
 */
export interface SipTrunkConfig {
  sipProvider: string
  sipUsername?: string
  sipPassword?: string
  trunkSid?: string
  connectionId?: string
}

/**
 * Provider API error — thrown when a provider returns a non-2xx response.
 */
export class ProviderApiError extends Error {
  public readonly responseBody: string

  constructor(
    message: string,
    public readonly statusCode: number,
    responseBody: string,
  ) {
    super(message)
    this.name = 'ProviderApiError'
    // Truncate to prevent leaking sensitive data in logs
    this.responseBody = responseBody.length > 500 ? responseBody.slice(0, 500) + '...' : responseBody
  }

  /** Safe string representation that omits the response body. */
  toSafeString(): string {
    return `${this.name}: ${this.message} (HTTP ${this.statusCode})`
  }
}

/**
 * Capability implementation interface for a telephony provider.
 *
 * Each provider declares which capabilities it supports. Methods for unsupported
 * capabilities may throw if called directly — callers must check `capabilities`
 * via the registry before invoking.
 */
export interface ProviderCapabilityImpl {
  readonly providerType: TelephonyProviderType
  readonly capabilities: ProviderCapability[]

  /** Validate credentials by making a lightweight API call. */
  testConnection(credentials: Record<string, unknown>): Promise<ConnectionTestResult>

  /** List numbers already owned by the account. */
  listOwnedNumbers(credentials: Record<string, unknown>): Promise<OwnedNumber[]>

  /** Search for available numbers to purchase. */
  searchAvailableNumbers(
    credentials: Record<string, unknown>,
    query: NumberSearchQuery,
  ): Promise<AvailableNumber[]>

  /** Purchase/provision a number. */
  provisionNumber(
    credentials: Record<string, unknown>,
    request: NumberProvisionRequest,
  ): Promise<OwnedNumber>

  /** Configure webhooks on an existing number. */
  configureWebhooks(
    credentials: Record<string, unknown>,
    numberId: string,
    urls: WebhookUrls,
  ): Promise<void>

  /** Create a SIP trunk (providers with `sipTrunks` capability). */
  createSipTrunk(
    credentials: Record<string, unknown>,
    request: SipTrunkRequest,
  ): Promise<SipTrunkConfig>
}
