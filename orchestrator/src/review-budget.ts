import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { FLEET_DIR } from './paths.js'

export const FABLE_REVIEW_WEEKLY_LIMIT = 4
export const FABLE_REVIEW_BUDGET_SHARED_ENV = 'FLEET_REVIEW_BUDGET_SHARED'
export const FABLE_REVIEW_BUDGET_DIR = 'fable-review-budget'

export type FableReviewInvocationKind = 'review' | 'chunk' | 'salvage' | 'verdict-reask' | 'smoke'

export interface FableReviewReservationInput {
  model: string
  kind: FableReviewInvocationKind
  pr?: string
  run?: string
  pid?: number
}

export type FableReviewReservation =
  | { status: 'not-fable' }
  | { status: 'reserved'; week: string; slot: number; path: string }
  | { status: 'refused'; reason: string; week?: string }

interface ReservationOptions {
  fleetDir?: string
  now?: () => Date
  sharedStore?: boolean
}

interface SlotRecord {
  version: 1
  week: string
  slot: number
  timestamp: string
  model: string
  kind: FableReviewInvocationKind
  pr?: string
  run?: string
  pid: number
}

const SLOT_RE = /^slot-([1-4])\.json$/
/**
 * A claimant's private, still-unpublished record: `.slot-<n>.<pid>.<uuid>.tmp`.
 * It is not a reservation (a claimant that dies before publishing spends
 * nothing), so readers skip exactly this shape and still refuse any other
 * entry they do not recognise.
 */
const CLAIM_TMP_RE = /^\.slot-[1-4]\.\d+\.[0-9a-f-]{36}\.tmp$/
const KINDS: readonly FableReviewInvocationKind[] = ['review', 'chunk', 'salvage', 'verdict-reask', 'smoke']

export function isFableModel(model: string): boolean {
  return model.toLowerCase().includes('fable')
}

/** UTC ISO-8601 week key. Monday starts the week; week 1 contains 4 January. */
export function isoWeekKey(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new Error('invalid date for Fable review budget')
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const day = (monday.getUTCDay() + 6) % 7
  monday.setUTCDate(monday.getUTCDate() - day)
  const thursday = new Date(monday)
  thursday.setUTCDate(thursday.getUTCDate() + 3)
  const year = thursday.getUTCFullYear()
  const weekOneMonday = new Date(Date.UTC(year, 0, 4))
  weekOneMonday.setUTCDate(weekOneMonday.getUTCDate() - ((weekOneMonday.getUTCDay() + 6) % 7))
  const week = Math.floor((monday.getTime() - weekOneMonday.getTime()) / 604_800_000) + 1
  return `${year}-W${String(week).padStart(2, '0')}`
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function refused(reason: string, week?: string): FableReviewReservation {
  return { status: 'refused', reason: `Fable review invocation refused: ${reason}. No Claude process was started`, ...(week === undefined ? {} : { week }) }
}

async function usedSlots(weekDir: string, week: string): Promise<{ ok: true; slots: Set<number> } | { ok: false; reservation: FableReviewReservation }> {
  let names: string[]
  try {
    names = await readdir(weekDir)
  } catch (error) {
    return { ok: false, reservation: refused(`the shared budget week ${week} cannot be read: ${errorText(error)}`, week) }
  }
  const slots = new Set<number>()
  for (const name of names.sort()) {
    if (CLAIM_TMP_RE.test(name)) continue
    const match = SLOT_RE.exec(name)
    if (match === null) {
      return { ok: false, reservation: refused(`the shared budget contains unexpected entry ${name}; refusing to infer available slots`, week) }
    }
    const slot = Number(match[1])
    let record: SlotRecord
    try {
      record = JSON.parse(await readFile(join(weekDir, name), 'utf8')) as SlotRecord
    } catch (error) {
      return { ok: false, reservation: refused(`reservation ${name} is unreadable and is never refunded: ${errorText(error)}`, week) }
    }
    if (record.version !== 1 || record.week !== week || record.slot !== slot ||
        typeof record.timestamp !== 'string' || !isFableModel(record.model) ||
        typeof record.pid !== 'number' || !KINDS.includes(record.kind)) {
      return { ok: false, reservation: refused(`reservation ${name} is invalid and is never refunded`, week) }
    }
    slots.add(slot)
  }
  return { ok: true, slots }
}

/**
 * Reserve one of exactly four Fable process invocations for an ISO week.
 * A slot is published atomically: the complete record is written to the
 * claimant's own 0600 temporary file, then hard-linked to `slot-<n>.json`.
 * link(2) fails with EEXIST if the name exists, so exactly one claimant owns a
 * slot, and the name never exists half-written, so a concurrent reader cannot
 * mistake an in-progress claim for corruption. An existing or corrupt slot is
 * spent, never returned to the pool; a failure before publication spends nothing.
 *
 * The ledger is global only because every review entry point uses the one
 * designated shared FLEET_DIR. FLEET_REVIEW_BUDGET_SHARED=1 records that
 * operational choice; without it Fable is refused rather than silently
 * starting an independent per-host allowance.
 */
export async function reserveFableReviewInvocation(
  input: FableReviewReservationInput,
  options: ReservationOptions = {},
): Promise<FableReviewReservation> {
  if (!isFableModel(input.model)) return { status: 'not-fable' }
  const shared = options.sharedStore ?? process.env[FABLE_REVIEW_BUDGET_SHARED_ENV] === '1'
  if (!shared) {
    return refused(`${FABLE_REVIEW_BUDGET_SHARED_ENV}=1 is required to confirm that FLEET_HOME names the designated shared review-budget store; independent per-host ledgers are not a global cap`)
  }

  const now = (options.now ?? (() => new Date()))()
  let week: string
  try {
    week = isoWeekKey(now)
  } catch (error) {
    return refused(errorText(error))
  }
  const fleetDir = options.fleetDir ?? (process.env['FLEET_HOME'] === undefined
    ? FLEET_DIR
    : join(process.env['FLEET_HOME'], '.llamenos-fleet'))
  const weekDir = join(fleetDir, FABLE_REVIEW_BUDGET_DIR, week)
  try {
    await mkdir(weekDir, { recursive: true, mode: 0o700 })
  } catch (error) {
    return refused(`the shared budget store cannot be created or written: ${errorText(error)}`, week)
  }

  const existing = await usedSlots(weekDir, week)
  if (!existing.ok) return existing.reservation
  const occupied = new Set(existing.slots)
  for (let slot = 1; slot <= FABLE_REVIEW_WEEKLY_LIMIT; slot++) {
    if (occupied.has(slot)) continue
    const path = join(weekDir, `slot-${slot}.json`)
    const record: SlotRecord = {
      version: 1,
      week,
      slot,
      timestamp: now.toISOString(),
      model: input.model,
      kind: input.kind,
      ...(input.pr === undefined || input.pr === '' ? {} : { pr: input.pr }),
      ...(input.run === undefined || input.run === ''
        ? (process.env['GITHUB_RUN_ID'] === undefined ? {} : { run: process.env['GITHUB_RUN_ID'] })
        : { run: input.run }),
      pid: input.pid ?? process.pid,
    }
    const temp = join(weekDir, `.slot-${slot}.${process.pid}.${randomUUID()}.tmp`)
    try {
      try {
        const handle = await open(temp, 'wx', 0o600)
        try {
          await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
      } catch (error) {
        return refused(`reservation slot ${slot} could not be prepared; no slot was spent: ${errorText(error)}`, week)
      }
      try {
        await link(temp, path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          occupied.add(slot)
          continue
        }
        return refused(`the shared budget cannot publish slot ${slot}; no slot was spent: ${errorText(error)}`, week)
      }
      return { status: 'reserved', week, slot, path }
    } finally {
      // Only this claimant's own temporary file; the published slot is a separate link.
      await unlink(temp).catch(() => {})
    }
  }
  return refused(`the ISO-week ${week} budget is exhausted (${FABLE_REVIEW_WEEKLY_LIMIT}/${FABLE_REVIEW_WEEKLY_LIMIT} reservations); crashed, failed, and unreadable invocations remain spent`, week)
}
