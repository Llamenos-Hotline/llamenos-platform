import type { TelephonyProviderType } from '@shared/types'

/**
 * Providers that can carry call audio into the app: the ones whose calls reach
 * volunteers through our own SIP edge (#1147).
 *
 * In-app audio is not a provider feature. A volunteer's client registers with
 * the per-volunteer SIP credential `GET /api/telephony/sip-token` issues, and
 * the server issues one only when the hub's PBX is our own Asterisk
 * (`sipCredentialsMayBeIssued`, apps/worker/telephony/sip-tokens.ts) — every
 * vendor cloud would hand each volunteer the hub's shared trunk credential
 * (#1203), so the rest ring volunteers' phones (PSTN parallel ringing) and
 * cannot carry call audio into the app. Keep this in step with that predicate;
 * `GET /api/telephony/sip-status` is the authority on whether it is on offer
 * for a given volunteer right now.
 */
const IN_APP_AUDIO_PROVIDERS: ReadonlySet<string> = new Set<TelephonyProviderType>(['asterisk'])

export function supportsInAppAudio(provider: string | null | undefined): boolean {
  return provider != null && IN_APP_AUDIO_PROVIDERS.has(provider)
}
