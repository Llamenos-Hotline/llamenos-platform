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

describe('bindDeliveryToHub', () => {
  it('asks about the channel and the number the message was sent to', async () => {
    const asked = services(null, ['a'])
    await bindDeliveryToHub(asked, 'signal', { number: NUMBER })
    expect(asked.getMessagingAssignment).toHaveBeenCalledWith('signal', NUMBER)
  })

  // Nothing about the URL is an input: a delivery reaches the hub it was given to, or is refused.
  it.each([
    ['the assigned hub, among several', 'a', ['a', 'b'], { status: 'bound', hubId: 'a' }],
    ['the only hub, with nothing assigned', null, ['a'], { status: 'bound', hubId: 'a' }],
    ['nobody, with several hubs and nothing assigned', null, ['a', 'b'], { status: 'unassigned' }],
    ['nobody, with no hub active', null, [], { status: 'unassigned' }],
    ['an archived hub, never the others', 'gone', ['a', 'b'], { status: 'archived-hub', hubId: 'gone' }],
    ['an archived hub, never the only one left', 'gone', ['a'], { status: 'archived-hub', hubId: 'gone' }],
  ] as const)('a delivery given to %s', async (_who, assigned, active, expected) => {
    expect(await bindDeliveryToHub(services(assigned, [...active]), 'rcs', {})).toEqual(expected)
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
