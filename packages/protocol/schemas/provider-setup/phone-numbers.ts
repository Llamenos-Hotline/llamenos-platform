import { z } from 'zod'
import { messagingChannelTypeSchema, telephonyProviderTypeSchema } from '@protocol/schemas/settings'
import { hubDetailResponseSchema } from '@protocol/schemas/hubs'

export const ownedNumberSchema = z.object({
  id: z.string(),
  phoneNumber: z.string(),
  providerType: telephonyProviderTypeSchema,
  hubId: z.string().optional(),
  friendlyName: z.string().optional(),
  capabilities: z.array(z.string()),
  voiceUrl: z.string().optional(),
  statusUrl: z.string().optional(),
  smsUrl: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type OwnedNumber = z.infer<typeof ownedNumberSchema>

export const availableNumberSchema = z.object({
  phoneNumber: z.string(),
  providerType: telephonyProviderTypeSchema,
  friendlyName: z.string().optional(),
  capabilities: z.array(z.string()),
  locality: z.string().optional(),
  region: z.string().optional(),
  monthlyPrice: z.string().optional(),
})
export type AvailableNumber = z.infer<typeof availableNumberSchema>

export const ownedNumberListSchema = z.object({ numbers: z.array(ownedNumberSchema) })
export type OwnedNumberList = z.infer<typeof ownedNumberListSchema>

export const availableNumberListSchema = z.object({ numbers: z.array(availableNumberSchema) })
export type AvailableNumberList = z.infer<typeof availableNumberListSchema>

export const numberSearchQuerySchema = z.object({
  providerType: telephonyProviderTypeSchema,
  countryCode: z.string().optional().default('US'),
  areaCode: z.string().optional(),
  contains: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  limit: z.number().int().min(1).max(50).optional().default(20),
})
export type NumberSearchQuery = z.infer<typeof numberSearchQuerySchema>

export const numberProvisionRequestSchema = z.object({
  phoneNumber: z.string(),
  providerType: telephonyProviderTypeSchema,
  friendlyName: z.string().optional(),
  hubId: z.string().optional(),
  autoConfigureWebhooks: z.boolean().optional().default(true),
})
export type NumberProvisionRequest = z.infer<typeof numberProvisionRequestSchema>

/**
 * A number a hub answers on (`hub_numbers`, #1331). `declared` numbers were
 * stated by an operator — on a self-hosted PBX the carrier delivers DIDs and no
 * API lists them; `provisioned` ones were bought through a provider's number API.
 */
export const hubNumberSchema = z.object({
  id: z.string(),
  /** E.164. */
  number: z.string(),
  source: z.enum(['declared', 'provisioned']),
  providerConfigId: z.string().nullable(),
})
export type HubNumberResponse = z.infer<typeof hubNumberSchema>

export const hubNumberListSchema = z.object({
  numbers: z.array(hubNumberSchema),
  /** The messaging channels whose inbound messages an instance administrator assigned to the hub. */
  channels: z.array(messagingChannelTypeSchema),
})

/**
 * Replace either the numbers an operator declares for a hub or the messaging
 * channels assigned to it. Each number is E.164, or a national-format number when
 * the server has a default country (`DEFAULT_PHONE_COUNTRY`). Numbers bought
 * through a provider are not affected. `channels` needs instance authority.
 */
export const declareHubNumbersRequestSchema = z.object({
  hubId: z.string().optional(),
  numbers: z.array(z.string().min(1).max(32)).max(50).optional(),
  channels: z.array(messagingChannelTypeSchema).optional(),
}).refine((body) => (body.numbers === undefined) !== (body.channels === undefined), {
  error: 'Give either numbers or channels',
})
export type DeclareHubNumbersRequest = z.infer<typeof declareHubNumbersRequestSchema>

// --- Instance-wide channel and number assignment (#3954) ---

/**
 * Whose a messaging channel's (or a receiving number's) inbound messages are, as
 * delivery decides it (`messaging/hub-binding.ts`). Delivery reads nothing else:
 * never the hub a webhook URL names.
 * - `assigned`: an instance administrator gave it to an active hub, and its
 *   deliveries reach that hub.
 * - `only-hub`: nothing is assigned and exactly one hub is active, so deliveries
 *   reach it. Creating or reactivating a second hub does not leave a channel here:
 *   the first hub keeps it (`kept` in `hubWriteResponseSchema`).
 * - `archived-hub`: it is held by a hub that is archived (`hubId` names it). Its
 *   deliveries are refused with a 503 until an instance administrator gives it to
 *   an active hub, or the hub is reactivated; never handed to another hub.
 * - `unassigned`: nothing is assigned and no single hub can take it, or the hub that
 *   held it was deleted and released it (then no hub takes it, not even the only
 *   one). Its deliveries are refused with a 503 until an instance administrator
 *   assigns it.
 * - `switched-off` (a channel): it reaches an active hub (`assigned` or `only-hub`
 *   otherwise) that has switched the channel off in its own channel settings, so its
 *   deliveries are refused with a 403 until that hub's administrator switches it on.
 * - `hub-account` (a number): its hub holds it on its own provider account's
 *   authority (its own administrator declared it, a creator without instance
 *   authority named it, or it was bought through a provider). Deliveries the
 *   deployment's account makes are not routed by it, so a message to it goes
 *   wherever its channel is assigned. Giving it to its hub here makes it the
 *   deployment's, and routed.
 *
 * A listed number is held by a hub (`assigned`, `hub-account` or `archived-hub`) or
 * was released by a deleted one (`unassigned`).
 */
export const channelAssignmentStatusSchema = z.enum(['assigned', 'only-hub', 'archived-hub', 'unassigned', 'switched-off', 'hub-account'])
export type ChannelAssignmentStatus = z.infer<typeof channelAssignmentStatusSchema>

/** One configured messaging channel as the instance administrator sees it. */
export const channelIdentitySchema = z.object({
  channel: messagingChannelTypeSchema,
  /**
   * What the channel is, to tell two of them apart: the Telegram bot's username,
   * the RCS agent id, the Signal number, the WhatsApp phone number id. Null
   * when the channel has none of its own (SMS is the telephony provider's number).
   * Never a credential.
   */
  identity: z.string().nullable(),
  /** The hub the channel is assigned to (active or archived), or null when nothing is assigned or a deleted hub released it. */
  hubId: z.string().nullable(),
  status: channelAssignmentStatusSchema,
})
export type ChannelIdentity = z.infer<typeof channelIdentitySchema>

/** A number a hub answers on, or a deleted hub released, for the instance-wide view. */
export const assignedNumberSchema = z.object({
  number: z.string(),
  /** Null when the hub that held it was deleted. */
  hubId: z.string().nullable(),
  source: z.enum(['declared', 'provisioned']),
  /**
   * `assigned` while the hub is active and the number is the deployment's;
   * `hub-account` while only the hub's own provider account reaches it;
   * `archived-hub` while the hub is archived, when its calls and messages are refused;
   * `unassigned` when a deleted hub released it, refused the same way.
   */
  status: channelAssignmentStatusSchema,
})
export type AssignedNumber = z.infer<typeof assignedNumberSchema>

/**
 * Every configured channel and every number held by a hub or released by one, for the instance
 * administrator (`system:manage-hubs`). `activeHubIds` are the hubs a channel or
 * number can be given to.
 */
export const channelAssignmentsResponseSchema = z.object({
  channels: z.array(channelIdentitySchema),
  numbers: z.array(assignedNumberSchema),
  activeHubIds: z.array(z.string()),
})
export type ChannelAssignmentsResponse = z.infer<typeof channelAssignmentsResponseSchema>

/**
 * Give a channel to a hub, or release it (`hubId` null or left out: the generated
 * mobile types leave a null out of the body). Any hub that held it loses it.
 */
export const assignChannelRequestSchema = z.object({
  channel: messagingChannelTypeSchema,
  hubId: z.string().nullish(),
})
export type AssignChannelRequest = z.infer<typeof assignChannelRequestSchema>

/**
 * Give a receiving number to a hub, or release it (`hubId` null or left out). A number is
 * E.164, or national when the server has a default country. One that was bought
 * through a provider cannot be taken from the hub that bought it (409).
 */
export const assignNumberRequestSchema = z.object({
  number: z.string().min(1).max(32),
  hubId: z.string().nullish(),
})
export type AssignNumberRequest = z.infer<typeof assignNumberRequestSchema>

/** The channels a hub kept when the set of active hubs changed (see `hubWriteResponseSchema`). */
export const hubKeptChannelsSchema = z.object({
  hubId: z.string(),
  channels: z.array(messagingChannelTypeSchema),
})
export type HubKeptChannels = z.infer<typeof hubKeptChannelsSchema>

/**
 * A hub created or updated, and the channels the call gave the hub that was alone
 * (`kept`), present only when it gave some. With one active hub the channels nobody
 * assigned reach it (`only-hub`); a second active hub would leave them refused, so
 * creating a hub, or reactivating an archived one, while exactly one is active gives
 * them to that one. Only a caller holding `system:manage-hubs` is told.
 *
 * Archiving a hub moves nothing: what it held stays with it (`archived-hub`) and is
 * refused until an instance administrator reassigns it. Archiving the only active
 * hub makes the channels nobody assigned its own first (`kept`, naming that hub), so
 * they stay with it rather than passing to whichever hub is next the only active one.
 */
export const hubWriteResponseSchema = hubDetailResponseSchema.extend({
  assignments: z.object({
    kept: hubKeptChannelsSchema.optional(),
  }).optional(),
})
export type HubWriteResponse = z.infer<typeof hubWriteResponseSchema>
