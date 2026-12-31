/**
 * Why a message was not sent or not delivered, as it is stored (#4260).
 *
 * A provider's error text can quote the recipient, the message or a media URL,
 * so none of it is kept: a failure is one of the codes below, followed by the
 * provider's error number when it gave one (else the HTTP status of its
 * answer). `SendResult.error`, `MessageStatusUpdate.failureReason` and every
 * column that keeps a reason take this type, so free text does not type-check.
 */
export type SendFailureCode =
  /** The provider answered and refused the send. */
  | 'provider-rejected'
  /** No usable answer: network error, timeout, unreadable response. */
  | 'provider-unreachable'
  /** A delivery receipt reported that the message did not arrive. */
  | 'delivery-failed'
  /** The attachment could not be fetched to be sent. */
  | 'media-unavailable'
  /** The stored address is not one this channel can send to. */
  | 'invalid-recipient'
  /** The stored address could not be read back. */
  | 'recipient-unresolved'
  /** The recipient opted out (see `suppression-guard.ts`). */
  | 'recipient-suppressed'
  /** Whether the recipient opted out cannot be known (see `suppression-guard.ts`). */
  | 'opt-out-unknown'
  | 'rate-limited'
  /** No adapter for the channel. */
  | 'not-configured'
  /** A failure on our side of the send. */
  | 'send-failed'

export type SendFailure = SendFailureCode | `${SendFailureCode}:${number}`

/**
 * A provider's error number, or nothing. Seven digits covers every provider here
 * and is too short for a telephone number; anything that is not a number is text.
 */
function providerNumber(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d{1,7}$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 9_999_999 ? n : undefined
}

/** `code`, with the first of `candidates` that is a provider error number. */
export function sendFailure(code: SendFailureCode, ...candidates: unknown[]): SendFailure {
  for (const candidate of candidates) {
    const n = providerNumber(candidate)
    if (n !== undefined) return `${code}:${n}`
  }
  return code
}

/** A provider's refusal, thrown by a client whose caller turns it into a `SendResult`. */
export class ProviderSendError extends Error {
  constructor(readonly failure: SendFailure) {
    super(failure)
    this.name = 'ProviderSendError'
  }
}

/** The failure a caught send error stands for. Its message is never used: it may quote the provider. */
export function caughtSendFailure(err: unknown): SendFailure {
  return err instanceof ProviderSendError ? err.failure : 'provider-unreachable'
}
