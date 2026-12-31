/**
 * The outbound opt-out backstop.
 *
 * Every adapter the messaging factory hands out (`getMessagingAdapterFromService`)
 * is wrapped here, so every send — conversation replies, blasts, the Signal retry
 * queue, case-contact notifications — asks the suppression record first. A bug in
 * any upstream path (an import that resurrected a row, a stale queue entry, a
 * caller that never looked) still cannot message someone who sent STOP.
 *
 * A refused send is a failed `SendResult` with `suppressed: true` and
 * {@link SUPPRESSED_SEND_ERROR}, never a silent no-op: the record counts it, and
 * the caller marks its delivery or queue row terminally.
 *
 * On Signal a username is refused too, as {@link OPT_OUT_UNKNOWN_ERROR}: a STOP arrives under the
 * sender's account id and never names their username, so nothing says whether this one is theirs
 * (#4281). Notifications a user asked for go through the signal-notifier, not through here.
 */
import type { MessagingAdapter, SendMessageParams, SendMediaParams, SendResult } from './adapter'
import type { SendFailure } from './send-failure'
import type { MessagingChannelType } from '@shared/types'
import { normalizeSignalUsername } from '@protocol/schemas/signal-username'

/** The error a suppressed send reports — what a delivery, queue row or message shows as its reason. */
export const SUPPRESSED_SEND_ERROR = 'recipient-suppressed' satisfies SendFailure

/** The error a send reports when no opt-out could ever be matched to its recipient. */
export const OPT_OUT_UNKNOWN_ERROR = 'opt-out-unknown' satisfies SendFailure

/** What the backstop needs: whether a send to this recipient is refused (and, if so, record the refusal). */
export interface OutboundSuppression {
  blocksOutbound(channel: MessagingChannelType, recipientIdentifier: string): Promise<boolean>
}

const SUPPRESSED: SendResult = { success: false, error: SUPPRESSED_SEND_ERROR, suppressed: true }

/**
 * The adapter with its two send methods gated on the suppression record. A Proxy
 * rather than a wrapper object, so `instanceof SignalAdapter` / `TelegramAdapter`
 * still hold for the callers that need the concrete adapter; every other member
 * is the adapter's own, bound to it. A failed suppression lookup throws — the
 * send does not happen.
 */
export function guardOutbound(adapter: MessagingAdapter, suppression: OutboundSuppression): MessagingAdapter {
  const refusal = async (recipient: string): Promise<SendResult | null> => {
    if (await suppression.blocksOutbound(adapter.channelType, recipient)) return SUPPRESSED
    if (adapter.channelType === 'signal' && normalizeSignalUsername(recipient) !== null) {
      return { success: false, error: OPT_OUT_UNKNOWN_ERROR }
    }
    return null
  }
  const sendMessage = async (params: SendMessageParams): Promise<SendResult> =>
    await refusal(params.recipientIdentifier) ?? adapter.sendMessage(params)
  const sendMediaMessage = async (params: SendMediaParams): Promise<SendResult> =>
    await refusal(params.recipientIdentifier) ?? adapter.sendMediaMessage(params)

  return new Proxy(adapter, {
    get(target, prop) {
      if (prop === 'sendMessage') return sendMessage
      if (prop === 'sendMediaMessage') return sendMediaMessage
      const value: unknown = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
