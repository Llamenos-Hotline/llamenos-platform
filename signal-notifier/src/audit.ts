import { lt } from 'drizzle-orm'
import { signalAuditLog } from './db/schema'
import type { Db } from './db/connection'
import type { NotifyFailureCode } from './signal-client'

export type AuditAction =
  | 'register'
  | 'unregister'
  | 'notify'
  | 'notify_failed'
  | 'lookup'
  | 'rate_limited'

/** The only failure reasons the audit log can hold. No free text (#2138). */
export type AuditErrorCode = 'not_found' | 'unclassified' | NotifyFailureCode

/** The route a rate-limit refusal happened on. The caller's address is never recorded. */
export type AuditRoute = 'register' | 'check' | 'unregister' | 'notify'

export interface AuditEntry {
  action: AuditAction
  identifierHash?: string
  success: boolean
  errorCode?: AuditErrorCode
  route?: AuditRoute
}

/** How long an audit row is kept. Fixed, not configurable: a longer window is a decision, not a knob. */
export const AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const AUDIT_SWEEP_INTERVAL_MS = 60 * 60 * 1000

const ERROR_CODE_SHAPE = /^(not_found|unclassified|unregistered|rate_limited|untrusted_identity|bridge_unreachable|expiration_failed|http_\d{3})$/

export class AuditLogger {
  constructor(private db: Db) {}

  async log(entry: AuditEntry): Promise<void> {
    // The type already forbids free text; this is the backstop for a cast or a
    // future caller, so a stray string degrades to a code rather than a stored number.
    const errorCode =
      entry.errorCode === undefined ? null : ERROR_CODE_SHAPE.test(entry.errorCode) ? entry.errorCode : 'unclassified'
    await this.db.insert(signalAuditLog).values({
      action: entry.action,
      identifierHash: entry.identifierHash ?? null,
      success: entry.success ? 'true' : 'false',
      errorMessage: errorCode,
      metadata: entry.route ?? null,
    })
  }

  /** Delete every row older than the retention window. Returns how many went. */
  async sweepExpired(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - AUDIT_RETENTION_MS)
    const deleted = await this.db
      .delete(signalAuditLog)
      .where(lt(signalAuditLog.createdAt, cutoff))
      .returning({ id: signalAuditLog.id })
    return deleted.length
  }

  /**
   * Sweep now and then on an interval. Returns a stop function. A failed sweep
   * is logged by class only and retried next tick; it never takes the process down.
   */
  startSweep(intervalMs: number = AUDIT_SWEEP_INTERVAL_MS): () => void {
    const run = () =>
      this.sweepExpired().catch((err) => {
        console.error('[signal-notifier] audit retention sweep failed:', err instanceof Error ? err.name : 'error')
      })
    void run()
    const timer = setInterval(run, intervalMs)
    timer.unref()
    return () => clearInterval(timer)
  }
}
