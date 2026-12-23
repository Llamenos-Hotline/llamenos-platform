/**
 * Which hub an inbound delivery belongs to (#3938, #3954).
 *
 * Only an instance administrator says, and the webhook URL is never read for it.
 * Its `?hub=` says where the provider was told to send deliveries, at the time it
 * was told: a signature over the URL (Twilio) proves that much and no more, and
 * for the other providers the same authenticated delivery would pass at any hub's
 * URL. A channel or number given to another hub since, or a hub archived since,
 * would otherwise keep its messages going to whoever the URL names. So:
 *
 * 1. The hub an instance administrator gave the receiving number to
 *    (`hub_numbers`, `platform` scope, exactly as for a call the platform account
 *    delivers).
 * 2. Otherwise the hub an instance administrator assigned the channel to
 *    (`channel_assignments`). The messaging settings are deployment-wide, one
 *    sender per channel, and a Telegram bot or an RCS agent has no number.
 * 3. Otherwise the deployment's only active hub.
 *
 * The delivery reaches that hub if it is active. It is refused, and the provider
 * told to retry, when the hub is archived (what it held is never handed to another
 * hub) or when nothing is assigned and several hubs are active. The instance
 * administrator is shown the same decision (`deliveryStatus`), so a channel never
 * shows as working while its deliveries are refused.
 *
 * A hub's own channel switches are not read. They turn its channel off; if they
 * also chose whose deliveries are accepted, any hub's administrator could cut
 * off another hub's messages.
 */
import type { MessagingChannelType } from '@shared/types'
import type { Services } from '../services'
import { normalizeE164 } from '../lib/phone-number'
import { deliveryStatus } from '../services/hub-numbers'
import type { DeliveryTarget } from './adapter'

/**
 * `bound`: the delivery is `hubId`'s, an active hub. `archived-hub`: the hub it
 * belongs to (`hubId`) is archived. `unassigned`: nobody has said whose it is.
 */
export type HubBinding =
  | { status: 'bound'; hubId: string }
  | { status: 'archived-hub'; hubId: string }
  | { status: 'unassigned' }

export async function bindDeliveryToHub(
  services: Pick<Services, 'hubs'>,
  channel: MessagingChannelType,
  target: DeliveryTarget,
): Promise<HubBinding> {
  const { assignedHubId, activeHubIds } = await services.hubs.getMessagingAssignment(channel, target.number)
  const status = deliveryStatus(assignedHubId, activeHubIds)
  if (assignedHubId !== null) return { status: status === 'assigned' ? 'bound' : 'archived-hub', hubId: assignedHubId }
  const [only] = activeHubIds
  return status === 'only-hub' && only !== undefined ? { status: 'bound', hubId: only } : { status: 'unassigned' }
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
