/**
 * How long a signed webhook delivery stays acceptable, for the providers that
 * sign the time: Vonage's `iat` and `timestamp`. Twilio and Plivo sign none.
 */

/** How long after its signed time a delivery is accepted. */
export const WEBHOOK_MAX_AGE_S = 300

/** How far the provider's clock and ours may disagree, either way. */
export const WEBHOOK_CLOCK_SKEW_S = 60

/** From the earliest to the latest moment at which one delivery is accepted. */
export const WEBHOOK_ACCEPTANCE_SPAN_S = WEBHOOK_MAX_AGE_S + 2 * WEBHOOK_CLOCK_SKEW_S

/** Is `seconds`, a Unix time, at most {@link WEBHOOK_MAX_AGE_S} old and not from the future? */
export function isFreshTimestamp(seconds: number): boolean {
  const age = Date.now() / 1000 - seconds
  return Number.isSafeInteger(seconds) && age >= -WEBHOOK_CLOCK_SKEW_S && age <= WEBHOOK_MAX_AGE_S + WEBHOOK_CLOCK_SKEW_S
}
