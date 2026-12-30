/**
 * The error every service method throws for a known failure condition, and its wire body.
 */
import { HUB_NOT_FOUND_CODE, type ErrorResponse } from '@protocol/schemas/common'

/** Thrown by service methods for known error conditions */
export class ServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Machine-readable code clients branch on (`errorResponseSchema.code`); absent for plain errors. */
    public readonly code?: ErrorResponse['code'],
  ) {
    super(message)
    this.name = 'ServiceError'
  }
}

/**
 * The hub row looked up by its id is not there (#2872). The ONLY error that
 * carries `HUB_NOT_FOUND`, the code a client forgets a hub on — throw it only
 * from a lookup of the hub itself. An update that matched no rows, a missing
 * resource inside a hub, and every permission refusal are plain `ServiceError`s.
 */
export class HubNotFoundError extends ServiceError {
  constructor() {
    super(404, 'Hub not found', HUB_NOT_FOUND_CODE)
    this.name = 'HubNotFoundError'
  }
}

/** The wire body for a `ServiceError`: its message, plus its code when it has one. */
export function serviceErrorBody(err: ServiceError): ErrorResponse {
  return err.code === undefined ? { error: err.message } : { error: err.message, code: err.code }
}

/** The actor was never a user and is no registered non-user actor: an audit entry naming it is refused (#3672). */
export class UnknownAuditActorError extends ServiceError {
  constructor() {
    super(403, 'Audit append refused: the actor is not a known user or registered non-user actor')
    this.name = 'UnknownAuditActorError'
  }
}

/**
 * The key belongs to an identity that was erased, so nothing may be created for it (#4185).
 * Erasure is final for a key: a person who comes back enrols through a new invite, which
 * generates a new identity key. There is no override.
 */
export class ErasedIdentityError extends ServiceError {
  constructor() {
    super(403, 'This identity was erased; enrol with a new key')
    this.name = 'ErasedIdentityError'
  }
}
