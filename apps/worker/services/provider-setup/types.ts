import type {
  OwnedNumber,
  AvailableNumber,
  NumberSearchQuery,
  NumberProvisionRequest,
  SipTrunkStatus,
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
 * Telnyx) sends calls to it — it is the operator's PBX — while a self-hosted
 * Asterisk trunks to it: there it is the carrier's SIP host[:port]. The other
 * fields are the self-hosted PBX's; a hosted provider refuses them.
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
 * No password: this server generates none and returns none.
 */
export interface SipTrunkConfig {
  sipProvider: string
  /** The carrier-issued username the operator supplied (self-hosted PBX) */
  sipUsername?: string
  trunkSid?: string
  connectionId?: string
}

/**
 * A provider-setup request this API refuses or cannot satisfy on its own terms
 * (unsupported provider, invalid input, access denied, not configured).
 *
 * `statusCode` is the status OUR API answers with — never a status some other
 * system returned to us. A failure of a system we call is a
 * {@link ProviderUpstreamError}, which carries its own answer.
 */
export class ProviderApiError extends Error {
  public readonly responseBody: string
  /** Machine-readable `code` for the response body, when the failure has a class clients may branch on. */
  public readonly code?: string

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

  /**
   * The JSON body for the client: the message (always written here, never the
   * upstream's) and the failure class. `responseBody` is deliberately absent —
   * it is what another system said, and can describe our own infrastructure.
   */
  toResponseBody(): { error: string; code?: string } {
    return this.code ? { error: this.message, code: this.code } : { error: this.message }
  }
}

/** The classes of failure of a system this API calls on an admin's behalf. */
export const PROVIDER_UPSTREAM_CODES = {
  /** It refused the credentials we hold for it (HTTP 401/403 from the provider) */
  credentialsRejected: 'PROVIDER_UPSTREAM_CREDENTIALS_REJECTED',
  /** It is throttling us (HTTP 429) */
  rateLimited: 'PROVIDER_UPSTREAM_RATE_LIMITED',
  /** It failed on its side (HTTP 5xx) */
  unavailable: 'PROVIDER_UPSTREAM_UNAVAILABLE',
  /** It refused the request for any other reason */
  rejected: 'PROVIDER_UPSTREAM_REJECTED',
} as const

function upstreamCode(upstreamStatus: number): string {
  if (upstreamStatus === 401 || upstreamStatus === 403) return PROVIDER_UPSTREAM_CODES.credentialsRejected
  if (upstreamStatus === 429) return PROVIDER_UPSTREAM_CODES.rateLimited
  if (upstreamStatus >= 500) return PROVIDER_UPSTREAM_CODES.unavailable
  return PROVIDER_UPSTREAM_CODES.rejected
}

/**
 * A system this API calls (a telephony provider, a PBX's ARI) answered with a
 * non-2xx status.
 *
 * That status is the dependency's verdict on OUR request, not on the caller's, so
 * it must never become the status this API returns: an upstream 401 relayed as a
 * 401 is read by every client as "your session ended" and signs the admin out,
 * when what failed was the credential we hold for the provider. The answer is
 * always 502, and the class of failure travels as `code`.
 *
 * `upstreamStatus` and `responseBody` are for the server's logs only.
 */
export class ProviderUpstreamError extends ProviderApiError {
  public readonly upstreamStatus: number
  public override readonly code: string

  constructor(message: string, upstreamStatus: number, responseBody: string) {
    super(message, 502, responseBody)
    this.name = 'ProviderUpstreamError'
    this.upstreamStatus = upstreamStatus
    this.code = upstreamCode(upstreamStatus)
  }

  override toSafeString(): string {
    return `${this.name}: ${this.message} (upstream HTTP ${this.upstreamStatus})`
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

  /**
   * Read the trunk back from the provider (providers whose trunk can be read).
   * Never returns a password: carrier-issued ones are write-only.
   */
  getSipTrunkStatus?(credentials: Record<string, unknown>): Promise<SipTrunkStatus>
}
