/**
 * What a failed or refused erasure says about itself (#3669).
 *
 * A hub shred and an account erasure each run inside one transaction, so a
 * failure rolls back everything that transaction wrote, its audit entry
 * included. The outcome is therefore recorded AFTER the rollback, on its own
 * transaction (`ErasureService.markFailed`), from the record built here: the
 * stage that stopped, a named reason, and whether anything was left changed.
 *
 * Nothing in a record names a person, a caller or a record: a stage and a reason
 * come from the closed sets below, `detail` is the (truncated) message of the
 * error, and `residue` is table and column names.
 */
import { ServiceError } from './service-error'

/** Where in the operation it stopped. Closed, so an entry is never filed under a string a caller made up. */
export const ERASURE_STAGES = [
  /** Reading the hub the shred is for. */
  'lookup',
  /** The platform retention floor, checked before the shred starts. */
  'retention-floor',
  /** Deleting the caller audio the telephony provider holds (before the transaction). */
  'provider-media',
  /** Taking the hub's chain lock and listing its files. */
  'lock-and-collect',
  /** Clearing wraps and deleting the rows of every shred target. */
  'destroy-keys',
  /** Nulling the hub's audit entries. */
  'scrub-audit',
  /** Setting the hub `shredded` and removing it from members' roles. */
  'mark-shredded',
  /** The completeness assertion. */
  'verify',
  /** The shred's own audit entry and the mirror-deletion marker, or an account erasure's audit entry. */
  'record',
  /** An account erasure's transaction. */
  'erase-account',
  /** An error nothing classified: the stage is not known. */
  'unknown',
] as const
export type ErasureStage = (typeof ERASURE_STAGES)[number]

/** Why it stopped. A refusal is the operation declining to run; the others are the operation breaking. */
export const ERASURE_FAILURE_REASONS = [
  'hub-not-found',
  'retention-floor',
  'provider-media-held',
  'provider-media-unreachable',
  'blob-store-unavailable',
  'residue-remains',
  'refused-by-guard',
  'statement-failed',
] as const
export type ErasureFailureReason = (typeof ERASURE_FAILURE_REASONS)[number]

const REFUSALS: ReadonlySet<ErasureFailureReason> = new Set(['retention-floor', 'provider-media-held', 'refused-by-guard'])

export interface ErasureFailureRecord {
  stage: ErasureStage
  reason: ErasureFailureReason
  /** The operation declined to run (retention floor, provider media, a guard), as opposed to breaking part-way. */
  refused: boolean
  /**
   * Whether anything outside the rolled-back transaction may have changed:
   * recordings the provider already deleted, or an account already erased.
   * `false` means the hub or account is exactly as it was; an error from no
   * known stage reports `true`, because nothing says it did not.
   */
  dataChanged: boolean
  /** The error's message, truncated. */
  detail: string
  /** Tables and columns the completeness assertion found still holding data. */
  residue?: string[]
  /** Provider recordings still held (provider-media-held). */
  providerRecordingsRemaining?: number
  /** Provider recordings deleted before the refusal. */
  providerRecordingsDeleted?: number
  /** The retention-floor category that blocked the shred. */
  floor?: string
}

const DETAIL_LIMIT = 300

/**
 * The message of the error that actually stopped the operation: a query wrapper
 * ("Failed query: <sql> params: …") says what was run, and the error under it
 * says why it failed.
 */
function rootMessage(err: unknown): string {
  let current: unknown = err
  while (current instanceof Error && current.cause instanceof Error) current = current.cause
  return current instanceof Error ? current.message : String(current)
}

/**
 * An error's message as an audit entry may hold it: the root cause's, truncated,
 * and with any 64-hex run (a pubkey a database error quotes back) replaced, so a
 * failed account erasure never writes the subject's key into the platform chain.
 */
export function failureDetail(err: unknown): string {
  return rootMessage(err).replace(/\b[0-9a-f]{64}\b/gi, '[hex]').slice(0, DETAIL_LIMIT)
}

/**
 * The error an erasure operation throws once it knows where and why it stopped.
 * It keeps the status and code of what it wraps, so a caller that read them off
 * the original error still can.
 */
export class ErasureStageError extends ServiceError {
  constructor(readonly failure: ErasureFailureRecord, cause?: unknown) {
    super(
      cause instanceof ServiceError ? cause.status : 500,
      cause instanceof Error ? cause.message : failure.detail,
      cause instanceof ServiceError ? cause.code : undefined,
    )
    this.name = 'ErasureStageError'
    if (cause !== undefined) this.cause = cause
  }
}

/** A failure with a stage and reason, and nothing else to say about its cause. */
export function stageFailure(
  stage: ErasureStage,
  reason: ErasureFailureReason,
  message: string,
  extra: Partial<Pick<ErasureFailureRecord, 'dataChanged' | 'residue' | 'providerRecordingsRemaining' | 'providerRecordingsDeleted' | 'floor'>> = {},
): ErasureFailureRecord {
  return { stage, reason, refused: REFUSALS.has(reason), dataChanged: false, detail: failureDetail(message), ...extra }
}

/**
 * The record for whatever an operation threw. An `ErasureStageError` carries its
 * own; anything else is filed under `fallbackStage` — a stage the caller knows
 * the error came from — with the one reason that is true of it: it broke, or,
 * for a 4xx `ServiceError` a guard threw, it refused.
 */
export function describeFailure(err: unknown, fallbackStage: ErasureStage): ErasureFailureRecord {
  if (err instanceof ErasureStageError) return err.failure
  const guard = err instanceof ServiceError && err.status < 500
  // An error from no known stage cannot be said to have changed nothing.
  return stageFailure(fallbackStage, guard ? 'refused-by-guard' : 'statement-failed', failureDetail(err), {
    dataChanged: fallbackStage === 'unknown',
  })
}
