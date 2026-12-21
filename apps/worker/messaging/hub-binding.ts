/**
 * Which hub an inbound delivery belongs to (#3938).
 *
 * The webhook URL names a hub in `?hub=`, but only some providers sign the URL.
 * For the rest, the same authenticated delivery would pass at any hub's URL, so
 * the hub it names has to be confirmed by something the delivery or the
 * deployment's own configuration says.
 *
 * The channel settings are deployment-wide (`messagingConfig`): one WhatsApp
 * number, one Signal number, one bot, one RCS agent. So, in order:
 *
 * 1. A signature that covers the URL settles it.
 * 2. A receiving number that instance authority gave to a hub settles it: a number
 *    belongs to one hub (`hub_numbers`). A number only a hub's own administrator
 *    declared does not count, exactly as for a call the platform account delivers.
 * 3. Otherwise the channel's one sender belongs to the one hub that takes the
 *    channel. If more than one could, nothing says which, and the delivery is
 *    refused rather than filed under whichever hub the URL happened to name.
 */
import type { MessagingChannelType } from '@shared/types'
import type { Services } from '../services'
import type { HubChannelSwitch } from '../services/messaging-config'
import { ServiceError } from '../services/service-error'
import { normalizeE164 } from '../lib/phone-number'
import type { DeliveryTarget } from './adapter'

/** `bound`: the delivery is this hub's. `other-hub`: it is not. `ambiguous`: nothing says whose it is. */
export type HubBinding = 'bound' | 'other-hub' | 'ambiguous'

/** A hub that switched the channel on outranks one that never recorded a choice. */
const CLAIM: Record<HubChannelSwitch, number> = { on: 2, unset: 1, off: 0 }

export async function bindDeliveryToHub(
  services: Pick<Services, 'hubs' | 'messagingConfig'>,
  hubId: string,
  channel: MessagingChannelType,
  target: DeliveryTarget,
): Promise<HubBinding> {
  if (target.proof === 'signed-url') return 'bound'

  if (target.number) {
    const owner = await numberOwner(services, target.number)
    if (owner) return owner === hubId ? 'bound' : 'other-hub'
  }

  const switches = await services.messagingConfig.listHubChannelSwitches(channel)
  const own = switches.get(hubId)
  if (own === undefined) return 'other-hub'
  // The hub's own switch refuses everything next, and records a STOP while doing so.
  if (own === 'off') return 'bound'

  const strongest = Math.max(...[...switches.values()].map((s) => CLAIM[s]))
  if (CLAIM[own] < strongest) return 'other-hub'
  const claimants = [...switches.values()].filter((s) => CLAIM[s] === strongest)
  return claimants.length === 1 ? 'bound' : 'ambiguous'
}

async function numberOwner(services: Pick<Services, 'hubs'>, number: string): Promise<string | null> {
  try {
    return (await services.hubs.getHubByPhone(number)).hub.id
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) return null
    throw err
  }
}

/**
 * The E.164 form of a receiving number a messaging provider reports, or undefined
 * when it is not one (a short code, a sender name). Providers send the country
 * code and often leave the "+" off.
 */
export function receivingNumber(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return normalizeE164(trimmed.startsWith('+') ? trimmed : `+${trimmed}`) ?? undefined
}
