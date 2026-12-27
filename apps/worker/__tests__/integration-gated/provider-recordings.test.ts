/**
 * ProviderRecordingsService, the server's own call-recording copies, and the
 * retention purge, against real PostgreSQL (#2297, #2309).
 *
 * The ledger is the server's record of caller audio the telephony provider
 * still holds. These pin its one invariant: a row disappears ONLY when the
 * provider confirmed the deletion — a refusal stays, with its error, and a
 * call record whose recording could not be deleted is not purged out from
 * under it (that would leave the audio at the provider with nothing left to
 * find it by).
 */
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { insertHubFounder } from '../helpers/hub-founder'
import * as schema from '../../db/schema'
import { RetentionService } from '../../services/retention'
import { DeletionService } from '../../services/deletion'
import type { TelephonyAdapter } from '../../telephony/adapter'

vi.mock('@llamenos/crypto/ffi', async () => await import('../mocks/llamenos-crypto-ffi'))
import { freshHubDb } from './hub-shred-helpers'

const fresh = freshHubDb('provider_recordings')

beforeAll(fresh.setup, 180_000)
afterAll(fresh.teardown, 60_000)

let hubCounter = 0
async function createHub(): Promise<string> {
  const id = `hub-pr-${++hubCounter}-${Math.random().toString(36).slice(2, 8)}`
  await fresh.hubs.createHubWithoutChain({
    id,
    name: `Hub ${id}`,
    slug: id,
    status: 'active',
    createdBy: 'integration-test',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as never, await insertHubFounder(fresh.db))
  return id
}

const ACCOUNT = { providerAccountId: () => 'twilio:AC-one' }

const AUDIO = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])

/**
 * A provider that deletes everything except the handles it is told to refuse,
 * and hands over audio for every handle except those in `noAudio`.
 */
function provider(refuse: string[] = [], account = ACCOUNT, noAudio: string[] = []) {
  const deleted: string[] = []
  const fetched: string[] = []
  const adapter = {
    ...account,
    deleteRecording: async (sid: string) => {
      if (refuse.includes(sid)) throw new Error(`refused ${sid}: 500`)
      deleted.push(sid)
    },
    getRecordingAudio: async (sid: string) => {
      fetched.push(sid)
      return noAudio.includes(sid) ? null : AUDIO.slice().buffer
    },
  } as unknown as TelephonyAdapter
  return { adapter, deleted, fetched, resolve: async () => adapter }
}

describe('ProviderRecordingsService', () => {
  it('removes a row only once the provider confirms, and records a refusal', async () => {
    const hubId = await createHub()
    await fresh.recordings.track({ hubId, callId: 'c1', recordingSid: 'ok-1', kind: 'voicemail', adapter: ACCOUNT })
    await fresh.recordings.track({ hubId, callId: 'c2', recordingSid: 'no-1', kind: 'voicemail', adapter: ACCOUNT })
    // Tracking twice is harmless — the webhook route and the processor both track.
    await fresh.recordings.track({ hubId, callId: 'c1', recordingSid: 'ok-1', kind: 'voicemail', adapter: ACCOUNT })

    const { deleted, resolve } = provider(['no-1'])
    const result = await fresh.recordings.deleteHeld(resolve, { hubId })

    expect(deleted).toEqual(['ok-1'])
    expect(result.deleted).toBe(1)
    expect(result.failed).toEqual([{ callId: 'c2', kind: 'voicemail', error: 'refused no-1: 500' }])
    const held = await fresh.recordings.listHeld(hubId)
    expect(held).toHaveLength(1)
    expect(held[0]).toMatchObject({ callId: 'c2', kind: 'voicemail', deleteAttempts: 1, lastError: 'refused no-1: 500' })

    const { entries } = await fresh.audit.list(hubId)
    expect(entries.map(e => e.action)).toContain('providerRecordingDeleteFailed')
  })

  it('treats a hub with no provider configured as a failure, never as deleted', async () => {
    const hubId = await createHub()
    await fresh.recordings.track({ hubId, callId: 'c3', recordingSid: 'orphan', kind: 'call', adapter: ACCOUNT })
    const result = await fresh.recordings.deleteHeld(async () => null, { hubId })
    expect(result.deleted).toBe(0)
    expect(result.failed).toHaveLength(1)
    expect(await fresh.recordings.listHeld(hubId)).toHaveLength(1)
  })

  it('never reaches another hub', async () => {
    const hubA = await createHub()
    const hubB = await createHub()
    await fresh.recordings.track({ hubId: hubA, callId: 'a', recordingSid: 'shared-handle', kind: 'voicemail', adapter: ACCOUNT })
    await fresh.recordings.track({ hubId: hubB, callId: 'b', recordingSid: 'shared-handle', kind: 'voicemail', adapter: ACCOUNT })
    const { deleted, resolve } = provider()
    await fresh.recordings.deleteHeld(resolve, { hubId: hubA })
    expect(deleted).toEqual(['shared-handle'])
    expect(await fresh.recordings.listHeld(hubA)).toEqual([])
    expect(await fresh.recordings.listHeld(hubB)).toHaveLength(1)
  })

  it('reports which handles it tracks, across hubs', async () => {
    const hubId = await createHub()
    await fresh.recordings.track({ hubId, callId: 'c4', recordingSid: 'tracked-x', kind: 'call', adapter: ACCOUNT })
    const tracked = await fresh.recordings.trackedAmong(['tracked-x', 'never-requested'], ACCOUNT)
    expect([...tracked]).toEqual(['tracked-x'])
    // The same handle on another account is not one this server requested there.
    expect([...await fresh.recordings.trackedAmong(['tracked-x'], { providerAccountId: () => 'twilio:AC-two' })]).toEqual([])
  })

  it('refuses to delete through a different provider account — its 404 would read as deleted', async () => {
    const hubId = await createHub()
    await fresh.recordings.track({ hubId, callId: 'moved', recordingSid: 'RE-moved', kind: 'call', adapter: ACCOUNT })
    const { deleted, resolve } = provider([], { providerAccountId: () => 'twilio:AC-new' })
    const result = await fresh.recordings.deleteHeld(resolve, { hubId })
    expect(deleted, 'the other account must not even be asked').toEqual([])
    expect(result.failed[0]!.error).toMatch(/account has changed/)
    expect(await fresh.recordings.listHeld(hubId)).toHaveLength(1)
  })

  it('the sweep retries voicemails and call recordings older than the grace period, copying a call recording first', async () => {
    const hubId = await createHub()
    await fresh.db.insert(schema.callRecords).values({
      callId: 'rec', hubId, startedAt: new Date(), status: 'completed', encryptedContent: 'x',
    })
    await fresh.recordings.track({ hubId, callId: 'old', recordingSid: 'vm-old', kind: 'voicemail', adapter: ACCOUNT })
    await fresh.recordings.track({ hubId, callId: 'new', recordingSid: 'vm-new', kind: 'voicemail', adapter: ACCOUNT })
    await fresh.recordings.track({ hubId, callId: 'rec', recordingSid: 'call-old', kind: 'call', adapter: ACCOUNT })
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
    await fresh.db.update(schema.providerRecordings).set({ createdAt: hourAgo })
      .where(eq(schema.providerRecordings.recordingSid, 'vm-old'))
    await fresh.db.update(schema.providerRecordings).set({ createdAt: hourAgo })
      .where(eq(schema.providerRecordings.recordingSid, 'call-old'))

    const { deleted, resolve, fetched } = provider()
    await fresh.recordings.eraser(resolve).retryPending(15 * 60 * 1000)

    // The young voicemail is still being processed by its own webhook.
    expect(deleted.sort()).toEqual(['call-old', 'vm-old'])
    expect(fetched, 'only the call recording is copied; a voicemail has no playback').toEqual(['call-old'])
    expect((await fresh.recordings.listHeld(hubId)).map(r => r.callId)).toEqual(['new'])
    // Playback now comes from our copy, which opens to the provider's bytes.
    expect(await fresh.callRecordings.hasCopy(hubId, 'rec')).toBe(true)
    expect([...(await fresh.callRecordings.read(hubId, 'rec'))!]).toEqual([...AUDIO])
  })

  it('keeps the provider copy — visibly — when the server cannot make its own', async () => {
    const hubId = await createHub()
    await fresh.recordings.track({ hubId, callId: 'nocopy', recordingSid: 'RE-noaudio', kind: 'call', adapter: ACCOUNT })
    await fresh.db.update(schema.providerRecordings).set({ createdAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(schema.providerRecordings.recordingSid, 'RE-noaudio'))

    const { deleted, resolve } = provider([], ACCOUNT, ['RE-noaudio'])
    const result = await fresh.recordings.eraser(resolve).retryPending(15 * 60 * 1000)

    expect(deleted, 'the provider copy is the only copy; it must not be deleted').toEqual([])
    expect(result.failed).toHaveLength(1)
    const [held] = await fresh.recordings.listHeld(hubId)
    expect(held).toMatchObject({ callId: 'nocopy', kind: 'call', deleteAttempts: 1 })
    expect(held!.lastError).toMatch(/could not keep its own copy.*no audio/)
    expect(await fresh.callRecordings.hasCopy(hubId, 'nocopy')).toBe(false)
    const { entries } = await fresh.audit.list(hubId)
    expect(entries.map(e => e.action)).toContain('providerRecordingDeleteFailed')
  })
})

describe('provider call logs (#2309)', () => {
  /** A provider whose call-log deletion succeeds except for the SIDs in `refuse`. */
  function logProvider(refuse: string[] = []) {
    const deletedLogs: string[] = []
    const adapter = {
      ...ACCOUNT,
      deleteRecording: async () => {},
      deleteCallLog: async (sid: string) => {
        if (refuse.includes(sid)) throw new Error(`Twilio call log deletion failed: 400 ${sid} in progress`)
        deletedLogs.push(sid)
      },
    } as unknown as TelephonyAdapter
    return { deletedLogs, resolve: async () => adapter }
  }
  async function trackLogs(hubId: string, callId: string, sids: string[]) {
    for (const sid of sids) await fresh.recordings.track({ hubId, callId, recordingSid: sid, kind: 'call-log', adapter: ACCOUNT })
    await fresh.db.update(schema.providerRecordings).set({ createdAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(schema.providerRecordings.callId, callId))
  }

  it('the sweep leaves the logs of a call still in progress alone, and deletes them once it has ended', async () => {
    const hubId = await createHub()
    await fresh.db.insert(schema.activeCalls).values({ callId: 'CA-live', hubId, status: 'in-progress' })
    await trackLogs(hubId, 'CA-live', ['CA-live', 'CA-leg-1', 'CA-leg-2'])

    const { deletedLogs, resolve } = logProvider()
    await fresh.recordings.eraser(resolve).retryPending(15 * 60 * 1000)
    expect(deletedLogs.filter(sid => sid.startsWith('CA-l')), 'the provider refuses to delete a call in progress; it must not even be asked').toEqual([])
    expect(await fresh.recordings.listHeld(hubId)).toHaveLength(3)

    await fresh.db.delete(schema.activeCalls).where(eq(schema.activeCalls.callId, 'CA-live'))
    await fresh.recordings.eraser(resolve).retryPending(15 * 60 * 1000)
    expect(deletedLogs.filter(sid => sid.startsWith('CA-l')).sort()).toEqual(['CA-leg-1', 'CA-leg-2', 'CA-live'])
    expect(await fresh.recordings.listHeld(hubId)).toEqual([])
  })

  it('a refused call-log deletion stays held, with the refusal, and is audited as a call-log failure', async () => {
    const hubId = await createHub()
    await trackLogs(hubId, 'CA-stuck', ['CA-stuck'])
    const { resolve } = logProvider(['CA-stuck'])
    const result = await fresh.recordings.eraser(resolve).retryPending(15 * 60 * 1000)
    // The sweep covers every hub; judge only this test's call.
    expect(result.failed.filter(f => f.callId === 'CA-stuck')).toEqual([{ callId: 'CA-stuck', kind: 'call-log', error: expect.stringMatching(/call log deletion failed: 400/) }])
    const [held] = await fresh.recordings.listHeld(hubId)
    expect(held).toMatchObject({ kind: 'call-log', deleteAttempts: 1, lastError: expect.stringMatching(/in progress/) })
    const { entries } = await fresh.audit.list(hubId)
    expect(entries.map(e => e.action)).toContain('providerCallLogDeleteFailed')
  })

  it('a provider without call-log deletion never reports one as deleted', async () => {
    const hubId = await createHub()
    await trackLogs(hubId, 'CA-nolog', ['CA-nolog'])
    const { deleted, resolve } = provider()
    const result = await fresh.recordings.eraser(resolve).retryPending(15 * 60 * 1000)
    expect(deleted).not.toContain('CA-nolog')
    expect(result.failed.find(f => f.callId === 'CA-nolog')!.error).toMatch(/offers no call log deletion/)
    expect(await fresh.recordings.listHeld(hubId)).toHaveLength(1)
  })
})

describe('ProviderRecordingsService — recordings the provider holds without a handle', () => {
  it('records the residue, reports it as unaddressable, and fails every deletion without asking the provider', async () => {
    const hubId = await createHub()
    await fresh.recordings.trackUnaddressable({ hubId, callId: 'u1', kind: 'voicemail', adapter: ACCOUNT })
    // A redelivered webhook does not duplicate it.
    await fresh.recordings.trackUnaddressable({ hubId, callId: 'u1', kind: 'voicemail', adapter: ACCOUNT })

    const held = await fresh.recordings.listHeld(hubId)
    expect(held).toHaveLength(1)
    expect(held[0]).toMatchObject({ callId: 'u1', kind: 'voicemail', addressable: false, deleteAttempts: 0 })
    expect(held[0]!.lastError, 'the residue says why it is there before any eraser runs').toMatch(/without a handle/)
    const { entries } = await fresh.audit.list(hubId)
    expect(entries.filter(e => e.action === 'providerRecordingUnaddressable')).toHaveLength(1)

    const { deleted, resolve } = provider()
    const result = await fresh.recordings.deleteHeld(resolve, { hubId })
    expect(deleted, 'there is no handle to hand the provider').toEqual([])
    expect(result.deleted).toBe(0)
    expect(result.failed).toEqual([{ callId: 'u1', kind: 'voicemail', error: expect.stringMatching(/without a handle/) }])
    expect(await fresh.recordings.listHeld(hubId)).toMatchObject([{ callId: 'u1', addressable: false, deleteAttempts: 1 }])
  })

  it('residue and a tracked recording of the same call coexist — the handle index never collides on NULL', async () => {
    const hubId = await createHub()
    await fresh.recordings.trackUnaddressable({ hubId, callId: 'u2', kind: 'call', adapter: ACCOUNT })
    await fresh.recordings.trackUnaddressable({ hubId, callId: 'u3', kind: 'call', adapter: ACCOUNT })
    await fresh.recordings.track({ hubId, callId: 'u2', recordingSid: 'RE-u2', kind: 'call', adapter: ACCOUNT })
    const held = await fresh.recordings.listHeld(hubId)
    expect(held.map(r => [r.callId, r.addressable]).sort()).toEqual([['u2', false], ['u2', true], ['u3', false]])
  })

  it('the sweep leaves residue alone — retrying a recording with no handle cannot succeed', async () => {
    const hubId = await createHub()
    await fresh.recordings.trackUnaddressable({ hubId, callId: 'u4', kind: 'voicemail', adapter: ACCOUNT })
    // #2309: the sweep also covers call recordings now; their residue is never
    // handed to the copy step or the provider either.
    await fresh.recordings.trackUnaddressable({ hubId, callId: 'u5', kind: 'call', adapter: ACCOUNT })
    // Distinct ages: `listHeld` is oldest first, and two rows with one timestamp have no order.
    // Which comes back first is then up to the driver's plan, not the product.
    for (const [callId, minutesAgo] of [['u4', 61], ['u5', 60]] as const) {
      await fresh.db.update(schema.providerRecordings).set({ createdAt: new Date(Date.now() - minutesAgo * 60 * 1000) })
        .where(and(eq(schema.providerRecordings.hubId, hubId), eq(schema.providerRecordings.callId, callId)))
    }
    const { deleted, resolve } = provider()
    const result = await fresh.recordings.eraser(resolve).retryPending(15 * 60 * 1000)
    expect(result.failed.filter(f => f.callId === 'u4' || f.callId === 'u5')).toEqual([])
    expect(deleted).toEqual([])
    // Not swept away either: both are still reported.
    expect(await fresh.recordings.listHeld(hubId)).toMatchObject([
      { callId: 'u4', addressable: false, deleteAttempts: 0 },
      { callId: 'u5', addressable: false, deleteAttempts: 0 },
    ])
  })
})

describe('RetentionService.executePurge — call records', () => {
  it('deletes the provider copy first and keeps a record whose copy the provider would not delete', async () => {
    const hubId = await createHub()
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000)
    for (const callId of ['purge-ok', 'purge-stuck']) {
      await fresh.db.insert(schema.callRecords).values({
        callId,
        hubId,
        startedAt: old,
        createdAt: old,
        status: 'ended',
        encryptedContent: 'x',
        recordingSid: `RE-${callId}`,
      })
      await fresh.recordings.track({ hubId, callId, recordingSid: `RE-${callId}`, kind: 'call', adapter: ACCOUNT })
      // #2309: the server's own sealed copy, the playback source.
      await fresh.callRecordings.copyFromProvider(provider().adapter, { hubId, callId, recordingSid: `RE-${callId}` })
    }
    // A hub has its row from creation (#2186); the test only shortens the window.
    await fresh.db.update(schema.retentionSettings).set({ retentionDays: 30 }).where(and(eq(schema.retentionSettings.hubId, hubId), eq(schema.retentionSettings.category, 'call_records')))

    const { deleted, resolve } = provider(['RE-purge-stuck'])
    const results = await new RetentionService(fresh.db, new DeletionService(fresh.db)).executePurge(fresh.audit, fresh.recordings.eraser(resolve))

    expect(deleted).toEqual(['RE-purge-ok'])
    expect(results.find(r => r.hubId === hubId)).toMatchObject({ category: 'call_records', deletedCount: 1 })
    const remaining = await fresh.db.select({ callId: schema.callRecords.callId }).from(schema.callRecords)
      .where(eq(schema.callRecords.hubId, hubId))
    expect(remaining.map(r => r.callId), 'the stuck record keeps the only handle to its audio').toEqual(['purge-stuck'])
    expect((await fresh.recordings.listHeld(hubId)).map(r => r.callId)).toEqual(['purge-stuck'])
    // Our copies are gone either way: the data is past retention, and our copy
    // is ours to delete whatever the provider answered.
    expect(await fresh.callRecordings.read(hubId, 'purge-ok')).toBeNull()
    expect(await fresh.callRecordings.read(hubId, 'purge-stuck')).toBeNull()

    // The audit entry says what was left behind, not just what went — in counts, never ids.
    const { entries } = await fresh.audit.list(hubId)
    const purge = entries.find(e => e.action === 'retentionPurgeExecuted')
    expect(purge?.details).toEqual({
      hubId,
      category: 'call_records',
      deletedCount: 1,
      keptCount: 1,
      providerRecordingsDeleted: 1,
      providerRecordingsRemaining: 1,
      retentionDays: 30,
    })
  })

  it('keeps a record whose recording has no handle, and audits a run that only kept', async () => {
    const hubId = await createHub()
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000)
    await fresh.db.insert(schema.callRecords).values({
      callId: 'purge-unaddressable',
      hubId,
      startedAt: old,
      createdAt: old,
      status: 'ended',
      encryptedContent: 'x',
      hasVoicemail: true,
    })
    await fresh.recordings.trackUnaddressable({ hubId, callId: 'purge-unaddressable', kind: 'voicemail', adapter: ACCOUNT })
    // A hub has its row from creation (#2186); the test only shortens the window.
    await fresh.db.update(schema.retentionSettings).set({ retentionDays: 30 }).where(and(eq(schema.retentionSettings.hubId, hubId), eq(schema.retentionSettings.category, 'call_records')))

    const { resolve } = provider()
    const results = await new RetentionService(fresh.db, new DeletionService(fresh.db)).executePurge(fresh.audit, fresh.recordings.eraser(resolve))

    expect(results.find(r => r.hubId === hubId)).toEqual({
      hubId,
      category: 'call_records',
      deletedCount: 0,
      keptCount: 1,
      providerRecordingsDeleted: 0,
      providerRecordingsRemaining: 1,
    })
    const remaining = await fresh.db.select({ callId: schema.callRecords.callId }).from(schema.callRecords)
      .where(eq(schema.callRecords.hubId, hubId))
    expect(remaining.map(r => r.callId), 'the record of audio nothing can delete is not purged').toEqual(['purge-unaddressable'])
    const { entries } = await fresh.audit.list(hubId)
    const purge = entries.find(e => e.action === 'retentionPurgeExecuted')
    expect(purge?.details, 'a run that deleted nothing but kept records is still audited').toMatchObject({ deletedCount: 0, keptCount: 1, providerRecordingsRemaining: 1 })
  })
})
