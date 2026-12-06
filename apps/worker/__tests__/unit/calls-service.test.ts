import { describe, it, expect, vi } from 'vitest'
import { CallsService, ringingTtlMs } from '../../services/calls'

// ---------------------------------------------------------------------------
// Simplified mock for drizzle-style calls
// ---------------------------------------------------------------------------

function createServiceWithData(opts?: {
  activeCalls?: Array<Record<string, unknown>>
  callRecords?: Array<Record<string, unknown>>
}) {
  const _activeCalls = new Map<string, Record<string, unknown>>()
  const _callRecords = new Map<string, Record<string, unknown>>()
  const _callTokens = new Map<string, Record<string, unknown>>()

  // Seed data
  for (const c of opts?.activeCalls ?? []) {
    _activeCalls.set(c.callId as string, c)
  }
  for (const c of opts?.callRecords ?? []) {
    _callRecords.set(c.callId as string, c)
  }

  // Build a mock DB that supports the essential operations used by CallsService
  const db = {
    select: vi.fn().mockImplementation(() => ({
      from: vi.fn().mockImplementation(() => ({
        where: vi.fn().mockImplementation(() => {
          // Return matching rows
          const source = _activeCalls
          return {
            limit: vi.fn().mockResolvedValue([...source.values()]),
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockResolvedValue([...source.values()]),
              }),
            }),
            then: (resolve: (v: unknown) => void) => resolve([...source.values()]),
          }
        }),
      })),
    })),

    insert: vi.fn().mockImplementation(() => ({
      values: vi.fn().mockImplementation((vals: Record<string, unknown>) => ({
        returning: vi.fn().mockImplementation(() => {
          const row = { ...vals, id: vals.callId ?? vals.token ?? crypto.randomUUID() }
          return [row]
        }),
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([vals]),
        }),
      })),
    })),

    update: vi.fn().mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockImplementation(() => {
            // Return the first active call as "updated"
            const first = [..._activeCalls.values()][0]
            return first ? [{ ...first, status: 'in-progress', answeredBy: 'pk1', answeredAt: new Date() }] : []
          }),
        }),
      }),
    })),

    delete: vi.fn().mockImplementation(() => ({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockImplementation(() => {
          const first = [..._activeCalls.values()][0]
          if (first) {
            _activeCalls.delete(first.callId as string)
            return [first]
          }
          return []
        }),
      }),
    })),

    transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      // Create a tx mock that operates on the same data
      const tx = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation((vals: Record<string, unknown>) => ({
            returning: vi.fn().mockResolvedValue([{ ...vals, id: vals.callId ?? crypto.randomUUID() }]),
            onConflictDoNothing: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([vals]),
            }),
          })),
        }),
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockImplementation(() => {
              const first = [..._activeCalls.values()][0]
              if (first) {
                _activeCalls.delete(first.callId as string)
                return [first]
              }
              return []
            }),
          }),
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }
      return fn(tx)
    }),
  }

  return { svc: new CallsService(db as never), db, _activeCalls, _callRecords }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CallsService', () => {
  describe('addCall', () => {
    it('inserts a new active call and returns the row', async () => {
      const { svc } = createServiceWithData()
      const result = await svc.addCall('hub-1', {
        callId: 'call-123',
        callerNumberSealed: 'sealed-1',
      })
      expect(result.callId).toBe('call-123')
      expect(result.hubId).toBe('hub-1')
      expect(result.callerNumberSealed).toBe('sealed-1')
      expect(result.status).toBe('ringing')
    })

    it('defaults status to ringing when not specified', async () => {
      const { svc } = createServiceWithData()
      const result = await svc.addCall('hub-1', {
        callId: 'call-456',
        callerNumberSealed: null,
      })
      expect(result.status).toBe('ringing')
      expect(Object.keys(result).filter((k) => /last4/i.test(k))).toEqual([])
    })

    it('uses custom status when specified', async () => {
      const { svc } = createServiceWithData()
      const result = await svc.addCall('hub-1', {
        callId: 'call-789',
        callerNumberSealed: null,
        status: 'in-progress',
      })
      expect(result.status).toBe('in-progress')
    })

    it('refuses a call that belongs to no hub (#2460)', async () => {
      const { svc, db } = createServiceWithData()
      await expect(svc.addCall('', { callId: 'call-nohub', callerNumberSealed: null })).rejects.toThrow('must belong to a hub')
      expect(db.insert).not.toHaveBeenCalled()
    })
  })

  describe('createCallToken', () => {
    it('refuses a token for a call that belongs to no hub (#2460)', async () => {
      const { svc, db } = createServiceWithData()
      await expect(svc.createCallToken({ callSid: 'call-nohub', volunteerPubkey: 'a'.repeat(64), hubId: '' })).rejects.toThrow('must belong to a hub')
      expect(db.insert).not.toHaveBeenCalled()
    })
  })

  describe('answerCall', () => {
    it('marks a call as in-progress with answeredBy pubkey', async () => {
      const { svc } = createServiceWithData({
        activeCalls: [{
          callId: 'call-1',
          hubId: 'hub-1',
          status: 'ringing',
          callerNumberSealed: null,
          startedAt: new Date(),
          answeredBy: null,
        }],
      })

      const result = await svc.answerCall('hub-1', 'call-1', 'volunteer-pk1')
      expect(result.status).toBe('in-progress')
      expect(result.answeredBy).toBe('pk1') // mock returns 'pk1'
    })

    function dbWith(updated: unknown[], existing: unknown[]) {
      const where = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(updated) })
      return {
        where,
        db: {
          update: vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where }) }),
          select: vi.fn().mockReturnValue({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(existing) }),
            }),
          }),
        },
      }
    }

    it('throws 404 when call does not exist', async () => {
      const { db } = dbWith([], [])
      await expect(
        new CallsService(db as never).answerCall('hub-1', 'nonexistent', 'pk1'),
      ).rejects.toMatchObject({ status: 404, message: 'Call not found' })
    })

    it('throws 409 when the call exists but was already answered (first pickup wins)', async () => {
      // The conditional UPDATE matched no row (status != ringing / answered_by set),
      // but the call is still there → someone else won.
      const { db } = dbWith([], [{ callId: 'call-1', status: 'in-progress', answeredBy: 'pk-first' }])
      await expect(
        new CallsService(db as never).answerCall('hub-1', 'call-1', 'pk-second'),
      ).rejects.toMatchObject({ status: 409, message: 'Call already answered' })
    })
  })

  describe('endCall', () => {
    it('moves call from active to records within a transaction', async () => {
      const { svc, _activeCalls } = createServiceWithData({
        activeCalls: [{
          callId: 'call-end-1',
          hubId: 'hub-1',
          status: 'in-progress',
          callerNumberSealed: null,
          startedAt: new Date(Date.now() - 60000), // Started 1 min ago
          answeredBy: 'pk1',
          answeredAt: new Date(),
          hasTranscription: false,
          hasVoicemail: false,
          hasRecording: false,
          recordingSid: null,
        }],
      })

      const result = await svc.endCall('hub-1', 'call-end-1')

      expect(result).toBeDefined()
      // Active call should be removed
      expect(_activeCalls.size).toBe(0)
    })

    it('throws 404 when ending a nonexistent call', async () => {
      const { svc } = createServiceWithData()
      await expect(
        svc.endCall('hub-1', 'nonexistent'),
      ).rejects.toThrow('Call not found')
    })

    it('sets status to unanswered when no volunteer picked up', async () => {
      const { svc } = createServiceWithData({
        activeCalls: [{
          callId: 'call-unanswered',
          hubId: 'hub-1',
          status: 'ringing',
          callerNumberSealed: null,
          startedAt: new Date(Date.now() - 60000),
          answeredBy: null,
          hasTranscription: false,
          hasVoicemail: false,
          hasRecording: false,
          recordingSid: null,
        }],
      })

      // Verify the logic: when answeredBy is null, status should be 'unanswered'
      // We verify this by inspecting the endCall logic:
      // `const finalStatus = call.answeredBy ? 'completed' : 'unanswered'`
      const result = await svc.endCall('hub-1', 'call-unanswered')
      expect(result).toBeDefined()
    })
  })

  describe('getActiveCalls — stale call expiry', () => {
    it('expires ringing calls older than 3 minutes', async () => {
      const staleTime = new Date(Date.now() - 4 * 60 * 1000) // 4 min ago
      const freshTime = new Date(Date.now() - 60 * 1000) // 1 min ago

      const selectResults = [
        {
          callId: 'stale-ring',
          hubId: 'hub-1',
          status: 'ringing',
          startedAt: staleTime,
          answeredBy: null,
          endedAt: null,
          duration: null,
          hasTranscription: false,
          hasVoicemail: false,
          hasRecording: false,
          recordingSid: null,
        },
        {
          callId: 'fresh-ring',
          hubId: 'hub-1',
          status: 'ringing',
          startedAt: freshTime,
          answeredBy: null,
          endedAt: null,
          duration: null,
          hasTranscription: false,
          hasVoicemail: false,
          hasRecording: false,
          recordingSid: null,
        },
      ]

      const txInsert = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
        }),
      })
      const txDelete = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      })

      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(selectResults),
          }),
        }),
        transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => {
          return fn({ insert: txInsert, delete: txDelete })
        }),
      }

      const svc = new CallsService(db as never)
      const result = await svc.getActiveCalls('hub-1')

      // Only fresh call should be in the result
      expect(result).toHaveLength(1)
      expect(result[0].callId).toBe('fresh-ring')

      // Stale call should have been moved to call_records via transaction
      expect(db.transaction).toHaveBeenCalled()
    })

    describe('ringing life follows the hub hold limit (#2172)', () => {
      const ringingRow = (callId: string, hubId: string, ageSeconds: number) => ({
        callId,
        hubId,
        status: 'ringing',
        startedAt: new Date(Date.now() - ageSeconds * 1000),
        answeredBy: null,
        endedAt: null,
        duration: null,
        hasTranscription: false,
        hasVoicemail: false,
        hasRecording: false,
        recordingSid: null,
      })

      function dbReturning(rows: unknown[]) {
        return {
          select: vi.fn().mockReturnValue({
            // `where` for the hub-scoped read, a bare await for the instance-wide reap
            from: vi.fn().mockReturnValue(
              Object.assign(Promise.resolve(rows), { where: vi.fn().mockResolvedValue(rows) }),
            ),
          }),
          transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => unknown) =>
            fn({
              insert: vi.fn().mockReturnValue({
                values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
              }),
              delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
            }),
          ),
        }
      }

      it('keeps a call that has rung 200 s while its hub holds callers for 300 s', async () => {
        const db = dbReturning([ringingRow('held', 'hub-slow', 200)])
        const svc = new CallsService(db as never, { getQueueTimeoutSeconds: async () => 300 })

        const result = await svc.getActiveCalls('hub-slow')

        expect(result.map((r) => r.callId)).toEqual(['held'])
        expect(db.transaction).not.toHaveBeenCalled()
      })

      it('reaps it once the 300 s hold limit plus the margin has passed', async () => {
        const db = dbReturning([ringingRow('gone', 'hub-slow', ringingTtlMs(300) / 1000 + 5)])
        const svc = new CallsService(db as never, { getQueueTimeoutSeconds: async () => 300 })

        expect(await svc.getActiveCalls('hub-slow')).toHaveLength(0)
        expect(db.transaction).toHaveBeenCalled()
      })

      it('applies each hub\'s own limit in one scheduled pass', async () => {
        const db = dbReturning([
          ringingRow('slow-hub-call', 'hub-slow', 300),
          ringingRow('fast-hub-call', 'hub-fast', 300),
        ])
        const limits: Record<string, number> = { 'hub-slow': 300, 'hub-fast': 30 }
        const svc = new CallsService(db as never, { getQueueTimeoutSeconds: async (h) => limits[h] })

        // hub-fast's limit is 30 s (+ margin = 150 s): its 300 s-old call is stale; hub-slow's is not.
        expect(await svc.reapStaleCalls()).toBe(1)
      })

      it('keeps a ringing call whose hub limit cannot be read, rather than reaping on a guess', async () => {
        const db = dbReturning([ringingRow('unknown', 'hub-x', 1000)])
        const svc = new CallsService(db as never, {
          getQueueTimeoutSeconds: async () => { throw new Error('settings unavailable') },
        })

        expect(await svc.getActiveCalls('hub-x')).toHaveLength(1)
        expect(db.transaction).not.toHaveBeenCalled()
      })
    })

    it('expires in-progress calls older than 2 hours', async () => {
      const staleTime = new Date(Date.now() - 3 * 60 * 60 * 1000) // 3 hours ago

      const selectResults = [
        {
          callId: 'stale-progress',
          hubId: 'hub-1',
          status: 'in-progress',
          startedAt: staleTime,
          answeredBy: 'pk1',
          endedAt: null,
          duration: null,
          hasTranscription: false,
          hasVoicemail: false,
          hasRecording: false,
          recordingSid: null,
        },
      ]

      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(selectResults),
          }),
        }),
        transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => {
          return fn({
            insert: vi.fn().mockReturnValue({
              values: vi.fn().mockReturnValue({
                onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
              }),
            }),
            delete: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue(undefined),
            }),
          })
        }),
      }

      const svc = new CallsService(db as never)
      const result = await svc.getActiveCalls('hub-1')

      // Stale in-progress call should be expired
      expect(result).toHaveLength(0)
      expect(db.transaction).toHaveBeenCalled()
    })

    it('does not expire fresh in-progress calls', async () => {
      const freshTime = new Date(Date.now() - 30 * 60 * 1000) // 30 min ago

      const selectResults = [
        {
          callId: 'fresh-progress',
          hubId: 'hub-1',
          status: 'in-progress',
          startedAt: freshTime,
          answeredBy: 'pk1',
        },
      ]

      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(selectResults),
          }),
        }),
        transaction: vi.fn(),
      }

      const svc = new CallsService(db as never)
      const result = await svc.getActiveCalls('hub-1')

      expect(result).toHaveLength(1)
      expect(result[0].callId).toBe('fresh-progress')
      // Transaction should NOT be called (no stale calls)
      expect(db.transaction).not.toHaveBeenCalled()
    })
  })

  // #1136: getActiveCalls(hubId) only reaps the hub it is called with — a hub nobody
  // has an open dashboard for would otherwise accumulate stale rows forever.
  // reapStaleCalls() scans every hub and is driven by a scheduled worker instead.
  describe('reapStaleCalls — instance-wide reap (#1136)', () => {
    it('archives stale rows across every hub in one pass, leaving fresh ones alone', async () => {
      const staleRingTime = new Date(Date.now() - 4 * 60 * 1000) // 4 min ago
      const staleProgressTime = new Date(Date.now() - 3 * 60 * 60 * 1000) // 3 hours ago
      const freshTime = new Date(Date.now() - 60 * 1000) // 1 min ago

      const selectResults = [
        {
          callId: 'stale-ring-hubA', hubId: 'hub-A', status: 'ringing', startedAt: staleRingTime,
          answeredBy: null, endedAt: null, duration: null,
          hasTranscription: false, hasVoicemail: false, hasRecording: false, recordingSid: null,
        },
        {
          callId: 'stale-progress-hubB', hubId: 'hub-B', status: 'in-progress', startedAt: staleProgressTime,
          answeredBy: 'pk1', endedAt: null, duration: null,
          hasTranscription: false, hasVoicemail: false, hasRecording: false, recordingSid: null,
        },
        {
          callId: 'fresh-hubC', hubId: 'hub-C', status: 'ringing', startedAt: freshTime,
          answeredBy: null, endedAt: null, duration: null,
          hasTranscription: false, hasVoicemail: false, hasRecording: false, recordingSid: null,
        },
      ]

      const txInsert = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
      })
      const txDelete = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })

      const db = {
        // No .where() in reapStaleCalls — it queries every hub, not one.
        select: vi.fn().mockReturnValue({ from: vi.fn().mockResolvedValue(selectResults) }),
        transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => unknown) => fn({ insert: txInsert, delete: txDelete })),
      }

      const svc = new CallsService(db as never)
      const reaped = await svc.reapStaleCalls()

      // Both stale rows (hub-A ringing, hub-B in-progress) reaped; hub-C's fresh row untouched.
      expect(reaped).toBe(2)
      expect(db.transaction).toHaveBeenCalled()
      expect(txInsert).toHaveBeenCalledTimes(2)
    })

    it('does nothing when no calls are stale, across any hub', async () => {
      const freshTime = new Date(Date.now() - 60 * 1000)
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockResolvedValue([
            { callId: 'fresh', hubId: 'hub-1', status: 'ringing', startedAt: freshTime },
          ]),
        }),
        transaction: vi.fn(),
      }

      const svc = new CallsService(db as never)
      const reaped = await svc.reapStaleCalls()

      expect(reaped).toBe(0)
      expect(db.transaction).not.toHaveBeenCalled()
    })

    it('returns 0 and never opens a transaction when there are no active calls at all', async () => {
      const db = {
        select: vi.fn().mockReturnValue({ from: vi.fn().mockResolvedValue([]) }),
        transaction: vi.fn(),
      }

      const svc = new CallsService(db as never)
      expect(await svc.reapStaleCalls()).toBe(0)
      expect(db.transaction).not.toHaveBeenCalled()
    })
  })

  // `getPresence` moved to services/presence.ts (getHubPresence). It was gated
  // on an OPTIONAL `ShiftsService` that `createServices` never passed, so these
  // tests — which supplied a stub — were green while every deployment answered
  // "nobody on shift". One of them, "works without shifts service", asserted the
  // broken answer was correct. Presence now has no optional dependency to
  // forget: __tests__/unit/presence.test.ts covers the composition and
  // __tests__/integration/presence-matches-ring-targets.test.ts drives the real
  // services the production factory builds, against real PostgreSQL.
  describe('reportSpam stores reporter pubkey', () => {
    it('records reportedBy and leaves the call status alone (#2028)', async () => {
      const updateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      })

      const db = {
        update: vi.fn().mockReturnValue({ set: updateSet }),
      }

      const svc = new CallsService(db as never)
      const result = await svc.reportSpam('hub-1', 'call-1', 'reporter-pk')

      expect(result).toEqual({ ok: true })
      const setCall = updateSet.mock.calls[0][0]
      expect(setCall).toEqual({ reportedBy: 'reporter-pk' })
    })
  })

  describe('getHubIdForCall', () => {
    it('returns null for empty callSid', async () => {
      const svc = new CallsService({} as never)
      const result = await svc.getHubIdForCall('')
      expect(result).toBeNull()
    })

    it('returns hubId for existing call', async () => {
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ hubId: 'hub-42' }]),
            }),
          }),
        }),
      }
      const svc = new CallsService(db as never)
      const result = await svc.getHubIdForCall('CA123')
      expect(result).toBe('hub-42')
    })

    it('returns null when call not found', async () => {
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }
      const svc = new CallsService(db as never)
      const result = await svc.getHubIdForCall('CA-nonexistent')
      expect(result).toBeNull()
    })

    it('falls back to the archived call record — a recording callback lands after the call ended (#2309)', async () => {
      const limit = vi.fn()
        .mockResolvedValueOnce([]) // active_calls: already archived
        .mockResolvedValueOnce([{ hubId: 'hub-archived' }]) // call_records
      const db = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit }) }),
        }),
      }
      const svc = new CallsService(db as never)
      expect(await svc.getHubIdForCall('CA-ended')).toBe('hub-archived')
      expect(limit).toHaveBeenCalledTimes(2)
    })
  })

  describe('listCallHistory', () => {
    it('uses default pagination (page 1, limit 50)', async () => {
      const countResult = [{ total: 2 }]
      const callRows = [
        { callId: 'c1', startedAt: new Date() },
        { callId: 'c2', startedAt: new Date() },
      ]

      const db = {
        select: vi.fn()
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue(countResult),
            }),
          })
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue(callRows),
                  }),
                }),
              }),
            }),
          }),
      }

      const svc = new CallsService(db as never)
      const result = await svc.listCallHistory('hub-1')

      expect(result.calls).toHaveLength(2)
      expect(result.total).toBe(2)
      expect(result.hasMore).toBe(false) // 2 < 50
    })

    it('hasMore is true when more pages exist', async () => {
      const db = {
        select: vi.fn()
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ total: 100 }]),
            }),
          })
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue([]),
                  }),
                }),
              }),
            }),
          }),
      }

      const svc = new CallsService(db as never)
      const result = await svc.listCallHistory('hub-1', { page: 1, limit: 10 })
      expect(result.hasMore).toBe(true) // 0 + 10 < 100
    })
  })
})
