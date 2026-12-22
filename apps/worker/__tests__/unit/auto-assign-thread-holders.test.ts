/**
 * Auto-assignment picks only someone the claim accepts (#2961 review of #3247).
 *
 * `claim()` refuses (409) an assignee whose devices cannot have their user group's
 * current epoch in the hub. If auto-assignment ignored that, such a person would never
 * receive a conversation, stay at load 0, and win the least-loaded choice every time:
 * every conversation would stall in the waiting queue behind a refused claim.
 */
import { describe, expect, test } from 'vitest'
import type { Role } from '@shared/permissions'
import type { Env } from '../../types'
import { tryAutoAssign, type AutoAssignServices } from '../../messaging/auto-assign'

const HUB = 'hub-1'
const NOT_READY = 'aa'.repeat(32)
const READY = 'bb'.repeat(32)

const claimRole: Role = {
  id: 'role-claim', name: null, hubId: HUB, slug: 'role-claim', permissions: ['conversations:claim', 'conversations:claim-sms'],
  isDefault: false, isSystem: false, description: '', createdAt: '', updatedAt: '',
}

function volunteer(pubkey: string) {
  return {
    pubkey, roles: [], hubRoles: [{ hubId: HUB, roleIds: [claimRole.id] }], active: true, onBreak: false,
    createdAt: '', transcriptionEnabled: true, spokenLanguages: [], uiLanguage: 'en', profileCompleted: true,
    callPreference: 'phone' as const, specializations: [], hasPhone: false,
  }
}

function services(holders: string[], loads: Record<string, number>) {
  const claims: string[] = []
  const svc: AutoAssignServices = {
    messagingConfig: { getMessagingConfig: async () => ({ autoAssign: true, maxConcurrentPerUser: 3 }) as Awaited<ReturnType<AutoAssignServices['messagingConfig']['getMessagingConfig']>> },
    shifts: { getCurrentVolunteers: async () => [NOT_READY, READY] },
    identity: { listUserFacts: async () => ({ users: [volunteer(NOT_READY), volunteer(READY)] }) },
    roles: { getRoles: async () => ({ roles: [claimRole] }) },
    conversations: {
      threadHolders: async (_hub, _channel, candidates) => candidates.filter(c => holders.includes(c)),
      getAllVolunteerLoads: async () => loads,
      claim: async (_id, pubkey) => {
        claims.push(pubkey)
        return {} as Awaited<ReturnType<AutoAssignServices['conversations']['claim']>>
      },
    },
  }
  return { svc, claims }
}

describe('tryAutoAssign — candidates are those the claim accepts', () => {
  test('a least-loaded volunteer who cannot hold the thread is passed over for one who can', async () => {
    const { svc, claims } = services([READY], { [NOT_READY]: 0, [READY]: 2 })
    await tryAutoAssign(svc, {} as Env, 'conv-1', 'sms', HUB)
    expect(claims).toEqual([READY])
  })

  test('when nobody on shift can hold the thread, no claim is attempted', async () => {
    const { svc, claims } = services([], { [NOT_READY]: 0, [READY]: 0 })
    await tryAutoAssign(svc, {} as Env, 'conv-1', 'sms', HUB)
    expect(claims).toEqual([])
  })

  // The claim route refuses these volunteers the channel; assignment must not hand it to them.
  test.each(['telegram', 'whatsapp'] as const)('a volunteer who may not claim %s is never assigned a conversation on it', async channel => {
    const { svc, claims } = services([NOT_READY, READY], { [NOT_READY]: 0, [READY]: 0 })
    await tryAutoAssign(svc, {} as Env, 'conv-1', channel, HUB)
    expect(claims).toEqual([])
  })
})
