/**
 * How a WhatsApp sender is named: a phone number as Meta or Twilio writes it, or a
 * business-scoped user id (BSUID) under `bsuid:`. The adapter tags it from the field
 * it arrived in, so every hash of it (thread, subscriber, opt-out) has `bsuid:<id>`
 * as its input and can never equal a phone number's, whatever either value looks
 * like. The tag is sealed into the reply address with the id, and the clients take
 * it off to address a send.
 */
const USER_ID_TAG = 'bsuid:'

export const userIdIdentifier = (userId: string): string => `${USER_ID_TAG}${userId}`

/** The BSUID a tagged identifier holds, or null for a phone number. */
export function taggedUserId(identifier: string): string | null {
  return identifier.startsWith(USER_ID_TAG) ? identifier.slice(USER_ID_TAG.length) : null
}
