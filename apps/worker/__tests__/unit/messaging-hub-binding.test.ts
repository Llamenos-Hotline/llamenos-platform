import { describe, expect, it } from 'vitest'
import { bindDeliveryToHub, receivingNumber } from '../../messaging/hub-binding'
import type { HubChannelSwitch } from '../../services/messaging-config'
import { ServiceError } from '../../services/service-error'

type BindingServices = Parameters<typeof bindDeliveryToHub>[0]

const NUMBER = '+15551230001'

/** Active hubs with their channel switches, and who holds {@link NUMBER} (an Error is thrown by the lookup). */
function services(switches: Record<string, HubChannelSwitch>, owner?: string | Error): BindingServices {
  return {
    messagingConfig: { listHubChannelSwitches: async () => new Map(Object.entries(switches)) },
    hubs: {
      getHubByPhone: async () => {
        if (owner instanceof Error) throw owner
        if (owner === undefined) throw new ServiceError(404, 'No hub found for this phone number')
        return { hub: { id: owner } }
      },
    },
  } as unknown as BindingServices
}

const byNumber = { proof: 'receiving-address', number: NUMBER } as const
const noNumber = { proof: 'receiving-address' } as const

describe('bindDeliveryToHub', () => {
  it('takes a signature that covers the URL as settling the hub', async () => {
    expect(await bindDeliveryToHub(services({ a: 'on', b: 'on' }), 'a', 'sms', { proof: 'signed-url' })).toBe('bound')
  })

  it('lets the hub holding the receiving number outrank every switch', async () => {
    const held = services({ a: 'unset', b: 'on' }, 'a')
    expect(await bindDeliveryToHub(held, 'a', 'whatsapp', byNumber)).toBe('bound')
    expect(await bindDeliveryToHub(held, 'b', 'whatsapp', byNumber)).toBe('other-hub')
  })

  it('binds the only hub of a deployment that never touched the switches', async () => {
    expect(await bindDeliveryToHub(services({ a: 'unset' }), 'a', 'telegram', noNumber)).toBe('bound')
    expect(await bindDeliveryToHub(services({ a: 'unset' }), 'a', 'signal', byNumber)).toBe('bound')
  })

  it.each([
    ['one hub switched it on', { a: 'on', b: 'unset' }, 'bound', 'other-hub'],
    ['every other hub switched it off', { a: 'unset', b: 'off' }, 'bound', 'bound'],
    ['no hub chose', { a: 'unset', b: 'unset' }, 'ambiguous', 'ambiguous'],
    ['two hubs switched it on', { a: 'on', b: 'on' }, 'ambiguous', 'ambiguous'],
  ] as const)('without a number, when %s', async (_when, switches, a, b) => {
    // A hub's own "off" is left to the switched-off refusal, which still records a STOP.
    expect(await bindDeliveryToHub(services(switches), 'a', 'rcs', noNumber)).toBe(a)
    expect(await bindDeliveryToHub(services(switches), 'b', 'rcs', noNumber)).toBe(b)
  })

  it('refuses a hub that is not active', async () => {
    expect(await bindDeliveryToHub(services({ a: 'unset' }), 'archived', 'rcs', noNumber)).toBe('other-hub')
  })

  it('does not read a failed number lookup as an unheld number', async () => {
    const failing = services({ a: 'on' }, new Error('connection lost'))
    await expect(bindDeliveryToHub(failing, 'a', 'whatsapp', byNumber)).rejects.toThrow('connection lost')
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
