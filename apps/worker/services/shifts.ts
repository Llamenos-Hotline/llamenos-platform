/**
 * ShiftsService — replaces ShiftManagerDO.
 *
 * Manages shift schedules, determines on-shift volunteers,
 * and tracks push reminder delivery.
 * All state is stored in PostgreSQL via Drizzle ORM.
 */
import { eq, and } from 'drizzle-orm'
import type { Database } from '../db'
import { shifts, pushRemindersSent, hubs, ringGroups } from '../db/schema'
import { HubNotFoundError, ServiceError } from './service-error'
import { permissionGranted } from '@shared/permissions'

/** Validate HH:MM format (00:00-23:59) */
function isValidTimeFormat(time: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(time)
}

/**
 * Check whether a shift is active right now given the current UTC day and time.
 *
 * A shift belongs to the day it STARTS on. For an overnight shift
 * (startTime >= endTime, e.g. Fri 22:00-06:00 with days=[5]) the part after
 * midnight (Sat 00:00-06:00) is still that Friday shift, so it is active on
 * the day AFTER a listed day while currentTime < endTime, and it is NOT active
 * on a listed day before its startTime.
 */
export function isShiftActive(
  shift: { startTime: string; endTime: string; days: number[] },
  currentDay: number,
  currentTime: string,
): boolean {
  if (shift.startTime < shift.endTime) {
    return (
      shift.days.includes(currentDay) &&
      currentTime >= shift.startTime &&
      currentTime < shift.endTime
    )
  }
  // Crosses midnight: e.g., 22:00 - 06:00
  const prevDay = (currentDay + 6) % 7
  return (
    (shift.days.includes(currentDay) && currentTime >= shift.startTime) ||
    (shift.days.includes(prevDay) && currentTime < shift.endTime)
  )
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

const wallClockFormatters = new Map<string, Intl.DateTimeFormat>()

function wallClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = wallClockFormatters.get(timeZone)
  if (!formatter) {
    // `en-US` + `h23` pins the part names and the 00-23 hour range regardless of
    // the server's locale; only the zone varies.
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    wallClockFormatters.set(timeZone, formatter)
  }
  return formatter
}

/**
 * The wall-clock weekday (0 = Sunday) and `HH:MM` that `now` reads in `timeZone`.
 *
 * Shift schedules are wall-clock values in the hub's IANA zone, so the roster is
 * evaluated against the zone's own clock — never the server's `TZ` and never UTC.
 * Going through `Intl` rather than a stored offset is what makes DST automatic:
 * the zone's rules, not a constant, decide what hour it is. On the spring-forward
 * night the skipped hour never occurs (a 02:30 shift start is first reached at
 * 03:00); on the fall-back night the repeated hour occurs twice (a shift
 * spanning it is on for both).
 */
export function shiftWallClock(now: Date, timeZone: string): { day: number; time: string; minutes: number } {
  let weekday = ''
  let hour = ''
  let minute = ''
  for (const part of wallClockFormatter(timeZone).formatToParts(now)) {
    if (part.type === 'weekday') weekday = part.value
    else if (part.type === 'hour') hour = part.value
    else if (part.type === 'minute') minute = part.value
  }
  const day = WEEKDAY_INDEX[weekday]
  if (day === undefined || !hour || !minute) {
    throw new Error(`Cannot read the wall clock in time zone "${timeZone}"`)
  }
  return { day, time: `${hour}:${minute}`, minutes: Number(hour) * 60 + Number(minute) }
}

type ShiftRow = typeof shifts.$inferSelect

/**
 * A shift as a caller without `shifts:read` may see it: neither who else is on it nor who
 * else made it. Every response carrying a shift to such a caller goes through this.
 */
export function narrowShiftTo(shift: ShiftRow, pubkey: string): ShiftRow {
  return {
    ...shift,
    userPubkeys: shift.userPubkeys.filter(pk => pk === pubkey),
    createdBy: shift.createdBy === pubkey ? pubkey : null,
  }
}
type ShiftInsert = Omit<typeof shifts.$inferInsert, 'id' | 'createdAt' | 'hubId' | 'createdBy'>
type CallerContext = { callerPubkey: string; permissions: string[] }
type ShiftUpdate = Partial<Pick<ShiftInsert, 'encryptedName' | 'startTime' | 'endTime' | 'days' | 'ringGroupId'>> & {
  /** Who joins and who leaves; applied to the roster as it is now, not as the caller read it. */
  addUserPubkeys?: string[]
  removeUserPubkeys?: string[]
}

export class ShiftsService {
  constructor(protected db: Database) {}

  /**
   * The IANA zone the hub's schedules are written in. A hub that cannot be found
   * is an error, not "UTC": evaluating a schedule in a zone nobody chose is how
   * the roster ends up hours off with no sign anything is wrong.
   */
  private async hubTimezone(hubId: string): Promise<string> {
    const [row] = await this.db
      .select({ timezone: hubs.timezone })
      .from(hubs)
      .where(eq(hubs.id, hubId))
      .limit(1)
    if (!row) throw new HubNotFoundError()
    return row.timezone
  }

  /**
   * A shift's ring group must be this hub's. The same 404 for "no such ring group"
   * and "another hub's ring group", so the response never says whether an id exists
   * elsewhere (#3442). The database refuses it too (shifts_ring_group_hub_fk); this
   * is the answer a client can read.
   */
  private async assertRingGroupInHub(hubId: string, ringGroupId: string | null | undefined): Promise<void> {
    if (!ringGroupId) return
    const [ringGroup] = await this.db
      .select({ id: ringGroups.id })
      .from(ringGroups)
      .where(and(eq(ringGroups.id, ringGroupId), eq(ringGroups.hubId, hubId)))
      .limit(1)
    if (!ringGroup) {
      throw new ServiceError(404, 'Ring group not found')
    }
  }

  // =========================================================================
  // CRUD
  // =========================================================================

  /** List all shifts for a hub */
  async list(hubId: string): Promise<{ shifts: ShiftRow[] }> {
    const rows = await this.db
      .select()
      .from(shifts)
      .where(eq(shifts.hubId, hubId))
    return { shifts: rows }
  }

  /** Create a new shift, return the created row */
  async create(hubId: string, data: ShiftInsert, caller?: CallerContext): Promise<ShiftRow> {
    if (!isValidTimeFormat(data.startTime) || !isValidTimeFormat(data.endTime)) {
      throw new ServiceError(400, 'Invalid time format — expected HH:MM (00:00-23:59)')
    }

    await this.assertRingGroupInHub(hubId, data.ringGroupId)

    const [row] = await this.db
      .insert(shifts)
      .values({
        ...data,
        hubId,
        createdBy: caller?.callerPubkey ?? null,
      } as typeof shifts.$inferInsert)
      .returning()

    return row
  }

  /**
   * Update specific fields on a shift. The row is locked while the roster change is
   * applied to it, so concurrent changes to who is on the shift all survive.
   */
  async update(
    hubId: string,
    shiftId: string,
    data: ShiftUpdate,
    caller?: CallerContext,
  ): Promise<ShiftRow> {
    const { addUserPubkeys = [], removeUserPubkeys = [], ...fields } = data
    const changesRoster = addUserPubkeys.length > 0 || removeUserPubkeys.length > 0
    if (fields.startTime && !isValidTimeFormat(fields.startTime)) {
      throw new ServiceError(400, 'Invalid time format — expected HH:MM (00:00-23:59)')
    }
    if (fields.endTime && !isValidTimeFormat(fields.endTime)) {
      throw new ServiceError(400, 'Invalid time format — expected HH:MM (00:00-23:59)')
    }
    // Without shifts:read the caller is served each roster narrowed to themselves
    // (GET /shifts): who is on a shift is not theirs to see, nor to change.
    if (caller && changesRoster && !permissionGranted(caller.permissions, 'shifts:read')) {
      throw new ServiceError(403, 'Changing who is on a shift needs permission to see its whole roster (shifts:read)')
    }
    await this.assertRingGroupInHub(hubId, fields.ringGroupId)

    const thisShift = and(eq(shifts.id, shiftId), eq(shifts.hubId, hubId))
    const updated = await this.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(shifts).where(thisShift).for('update')
      if (!existing) {
        throw new ServiceError(404, 'Shift not found')
      }
      if (caller) this.assertMayChange(existing, caller)

      const changes: Partial<typeof shifts.$inferInsert> = { ...fields }
      if (changesRoster) {
        const roster = new Set(existing.userPubkeys)
        for (const pubkey of removeUserPubkeys) roster.delete(pubkey)
        for (const pubkey of addUserPubkeys) roster.add(pubkey)
        changes.userPubkeys = [...roster]
      }
      if (Object.keys(changes).length === 0) return existing

      const [row] = await tx.update(shifts).set(changes).where(thisShift).returning()
      return row
    })
    return caller && !permissionGranted(caller.permissions, 'shifts:read')
      ? narrowShiftTo(updated, caller.callerPubkey)
      : updated
  }

  /** Only the shift's creator, or a holder of `shifts:manage`, may change or delete it. */
  private assertMayChange(shift: Pick<ShiftRow, 'createdBy'>, caller: CallerContext): void {
    if (shift.createdBy !== caller.callerPubkey && !permissionGranted(caller.permissions, 'shifts:manage')) {
      throw new ServiceError(403, 'Only the shift creator or an admin can modify this shift')
    }
  }

  /** Delete a shift */
  async delete(hubId: string, shiftId: string, caller?: CallerContext): Promise<{ ok: true }> {
    if (caller) {
      const [existing] = await this.db
        .select({ createdBy: shifts.createdBy })
        .from(shifts)
        .where(and(eq(shifts.id, shiftId), eq(shifts.hubId, hubId)))
        .limit(1)

      if (!existing) {
        throw new ServiceError(404, 'Shift not found')
      }
      this.assertMayChange(existing, caller)
    }

    const result = await this.db
      .delete(shifts)
      .where(and(eq(shifts.id, shiftId), eq(shifts.hubId, hubId)))
      .returning({ id: shifts.id })

    if (result.length === 0) {
      throw new ServiceError(404, 'Shift not found')
    }

    return { ok: true }
  }

  // =========================================================================
  // Shift Status
  // =========================================================================

  /**
   * Determine whether a specific volunteer is currently on-shift.
   * Returns current shift info and next upcoming shift.
   */
  async getMyStatus(hubId: string, pubkey: string): Promise<{
    onShift: boolean
    currentShift: { id: string; encryptedName: string; startTime: string; endTime: string } | null
    nextShift: { id: string; encryptedName: string; startTime: string; endTime: string; day: number } | null
  }> {
    const { shifts: allShifts } = await this.list(hubId)
    const myShifts = allShifts.filter(s => s.userPubkeys.includes(pubkey))
    // Nothing scheduled for this volunteer: the zone cannot change the answer.
    if (myShifts.length === 0) return { onShift: false, currentShift: null, nextShift: null }
    const { day: currentDay, time: currentTime, minutes: currentMinutes } =
      shiftWallClock(new Date(), await this.hubTimezone(hubId))

    // Find current active shift
    let currentShift: { id: string; encryptedName: string; startTime: string; endTime: string } | null = null
    for (const shift of myShifts) {
      if (isShiftActive(shift, currentDay, currentTime)) {
        currentShift = { id: shift.id, encryptedName: shift.encryptedName, startTime: shift.startTime, endTime: shift.endTime }
        break
      }
    }

    // Find next upcoming shift
    let nextShift: { id: string; encryptedName: string; startTime: string; endTime: string; day: number } | null = null
    if (myShifts.length > 0) {
      let bestMinutesAway = Infinity

      for (const shift of myShifts) {
        for (const day of shift.days) {
          const [h, m] = shift.startTime.split(':').map(Number)
          const shiftMinutes = h * 60 + m

          let daysAway = day - currentDay
          if (daysAway < 0) daysAway += 7
          if (daysAway === 0 && shiftMinutes <= currentMinutes) daysAway = 7

          const minutesAway = daysAway * 24 * 60 + (shiftMinutes - currentMinutes)
          if (minutesAway > 0 && minutesAway < bestMinutesAway) {
            // Skip if this is the currently active shift
            if (currentShift && shift.id === currentShift.id && daysAway === 0) continue
            bestMinutesAway = minutesAway
            nextShift = { id: shift.id, encryptedName: shift.encryptedName, startTime: shift.startTime, endTime: shift.endTime, day }
          }
        }
      }
    }

    return { onShift: currentShift !== null, currentShift, nextShift }
  }

  /**
   * List pubkeys of all currently on-shift volunteers in the hub.
   *
   * Strictly the shift roster — the hub's fallback group is a ringing policy owned by
   * `startParallelRinging` (services/ringing.ts), which applies it together with the
   * availability and hub-membership rules. Other callers (records, messaging, push)
   * want the on-shift set only.
   */
  async getCurrentVolunteers(hubId: string): Promise<string[]> {
    const { shifts: allShifts } = await this.list(hubId)
    // No shifts: the zone cannot change the answer, so don't ask for it.
    if (allShifts.length === 0) return []
    const { day: currentDay, time: currentTime } = shiftWallClock(new Date(), await this.hubTimezone(hubId))

    const activeVolunteers = new Set<string>()

    for (const shift of allShifts) {
      if (isShiftActive(shift, currentDay, currentTime)) {
        for (const pubkey of shift.userPubkeys) {
          activeVolunteers.add(pubkey)
        }
      }
    }

    return Array.from(activeVolunteers)
  }

  // =========================================================================
  // Push Reminder Tracking
  // =========================================================================

  /** Record that a reminder was sent for a shift/date/volunteer */
  async markReminderSent(hubId: string, shiftId: string, date: string, pubkey: string): Promise<void> {
    await this.db
      .insert(pushRemindersSent)
      .values({ hubId, shiftId, reminderDate: date, pubkey })
      .onConflictDoNothing()
  }

  /** Check whether a reminder has already been sent */
  async hasReminderBeenSent(shiftId: string, date: string, pubkey: string): Promise<boolean> {
    const [row] = await this.db
      .select({ shiftId: pushRemindersSent.shiftId })
      .from(pushRemindersSent)
      .where(
        and(
          eq(pushRemindersSent.shiftId, shiftId),
          eq(pushRemindersSent.reminderDate, date),
          eq(pushRemindersSent.pubkey, pubkey),
        ),
      )
      .limit(1)

    return !!row
  }

  // =========================================================================
  // Reset (the secret-gated dev surface only)
  // =========================================================================

  /** Truncate all shifts and reminder tracking for a hub */
  async reset(hubId: string): Promise<{ ok: true }> {
    // A shift's reminders, overrides and join requests go with it (ON DELETE CASCADE).
    await this.db.delete(shifts).where(eq(shifts.hubId, hubId))
    return { ok: true }
  }
}
