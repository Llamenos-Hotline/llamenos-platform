import { describe, expect, it, vi } from 'vitest'
import { bindDeliveryToHub, receivingNumber } from '../../messaging/hub-binding'

type BindingServices = Parameters<typeof bindDeliveryToHub>[0]

const NUMBER = '+15551230001'

type Holding = Awaited<ReturnType<BindingServices['hubs']['getMessagingAssignment']>>['held']

/** What instance authority has said: what it holds, if anything, and the active hubs. */
function services(held: Holding, activeHubIds: string[]) {
  const getMessagingAssignment = vi.fn(async () => ({ held, activeHubIds }))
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
    ['the assigned hub, among several', { hubId: 'a' }, ['a', 'b'], { status: 'bound', hubId: 'a' }],
    ['the only hub, with nothing assigned', null, ['a'], { status: 'bound', hubId: 'a' }],
    ['nobody, with several hubs and nothing assigned', null, ['a', 'b'], { status: 'unassigned' }],
    ['nobody, with no hub active', null, [], { status: 'unassigned' }],
    ['an archived hub, never the others', { hubId: 'gone' }, ['a', 'b'], { status: 'archived-hub', hubId: 'gone' }],
    ['an archived hub, never the only one left', { hubId: 'gone' }, ['a'], { status: 'archived-hub', hubId: 'gone' }],
    ['nobody, never the only one left, once a deleted hub released it', { hubId: null }, ['a'], { status: 'unassigned' }],
  ] as const)('a delivery given to %s', async (_who, held, active, expected) => {
    expect(await bindDeliveryToHub(services(held, [...active]), 'rcs', {})).toEqual(expected)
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
