import { describe, expect, it, vi } from 'vitest'
import { bindDeliveryToHub, receivingNumber } from '../../messaging/hub-binding'

type BindingServices = Parameters<typeof bindDeliveryToHub>[0]

const NUMBER = '+15551230001'

/** What instance authority has said: the assigned hub, if any, and the active hubs. */
function services(assignedHubId: string | null, activeHubIds: string[]) {
  const getMessagingAssignment = vi.fn(async () => ({ assignedHubId, activeHubIds }))
  return { hubs: { getMessagingAssignment }, getMessagingAssignment } as unknown as BindingServices & {
    getMessagingAssignment: typeof getMessagingAssignment
  }
}

const noNumber = { proof: 'receiving-address' } as const

describe('bindDeliveryToHub', () => {
  it('takes a signature that covers the URL as settling the hub', async () => {
    expect(await bindDeliveryToHub(services('b', ['a', 'b']), 'a', 'sms', { proof: 'signed-url' })).toBe('bound')
  })

  it('asks about the channel and the number the message was sent to', async () => {
    const asked = services(null, ['a'])
    await bindDeliveryToHub(asked, 'a', 'signal', { proof: 'receiving-address', number: NUMBER })
    expect(asked.getMessagingAssignment).toHaveBeenCalledWith('signal', NUMBER)
  })

  it.each([
    ['the assigned hub', 'a', ['a', 'b'], 'a', 'bound'],
    ['a hub another one is assigned instead of', 'a', ['a', 'b'], 'b', 'other-hub'],
    ['the only hub, with nothing assigned', null, ['a'], 'a', 'bound'],
    ['one of several hubs, with nothing assigned', null, ['a', 'b'], 'a', 'unassigned'],
    ['a hub while the assigned one is no longer active', 'gone', ['a', 'b'], 'a', 'unassigned'],
    ['the only hub while the assigned one is no longer active', 'gone', ['a'], 'a', 'unassigned'],
    ['a hub that is not active', 'archived', ['b'], 'archived', 'other-hub'],
  ] as const)('%s', async (_who, assigned, active, url, expected) => {
    expect(await bindDeliveryToHub(services(assigned, [...active]), url, 'rcs', noNumber)).toBe(expected)
  })
})

describe('receivingNumber', () => {
  it.each([
    ['+15551230001', NUMBER],
    ['15551230001', NUMBER],
    [' 15551230001 ', NUMBER],
    ['HOTLINE', undefined],
    ['', undefined],
    [undefined, undefined],
  ])('%j → %j', (raw, expected) => {
    expect(receivingNumber(raw)).toBe(expected)
  })
})
