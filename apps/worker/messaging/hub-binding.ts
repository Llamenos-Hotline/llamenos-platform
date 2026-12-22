/**
 * Which hub an inbound delivery belongs to (#3938).
 *
 * The webhook URL names a hub in `?hub=`, but only some providers sign the URL.
 * For the rest, the same authenticated delivery would pass at any hub's URL, so
 * the hub it names has to be confirmed, and only by instance authority:
 *
 * 1. A signature that covers the URL settles it.
 * 2. Otherwise the hub an instance administrator gave the receiving number to
 *    (`hub_numbers`, `platform` scope, exactly as for a call the platform account
 *    delivers).
 * 3. Otherwise the hub an instance administrator assigned the channel to
 *    (`channel_assignments`). The messaging settings are deployment-wide, one
 *    sender per channel, and a Telegram bot or an RCS agent has no number.
 * 4. Otherwise the deployment's only active hub. With several there is no
 *    telling, and the delivery is refused until the channel is assigned.
 *
 * A hub's own channel switches are not read. They turn its channel off; if they
 * also chose whose deliveries are accepted, any hub's administrator could cut
 * off another hub's messages.
 */
import type { MessagingChannelType } from '@shared/types'
import type { Services } from '../services'
import { normalizeE164 } from '../lib/phone-number'
import type { DeliveryTarget } from './adapter'

/** `bound`: the delivery is this hub's. `other-hub`: it is not. `unassigned`: nobody has said whose it is. */
export type HubBinding = 'bound' | 'other-hub' | 'unassigned'

export async function bindDeliveryToHub(
  services: Pick<Services, 'hubs'>,
  hubId: string,
  channel: MessagingChannelType,
  target: DeliveryTarget,
): Promise<HubBinding> {
  if (target.proof === 'signed-url') return 'bound'

  const { assignedHubId, activeHubIds } = await services.hubs.getMessagingAssignment(channel, target.number)
  if (!activeHubIds.includes(hubId)) return 'other-hub'
  const owner = assignedHubId ?? (activeHubIds.length === 1 ? hubId : null)
  if (owner === hubId) return 'bound'
  // A hub that is no longer active can take nothing, so its assignment has to be moved.
  return owner !== null && activeHubIds.includes(owner) ? 'other-hub' : 'unassigned'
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
