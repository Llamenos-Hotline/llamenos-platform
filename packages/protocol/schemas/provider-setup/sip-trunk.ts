import { z } from 'zod'
import { telephonyProviderTypeSchema } from '@protocol/schemas/settings'

/**
 * `POST /api/provider-setup/create-sip-trunk`: provision the SIP trunk of a
 * provider that has one. For a self-hosted Asterisk it is the carrier the PBX
 * trunks to, written into the PBX over ARI.
 */
export const createSipTrunkRequestSchema = z.object({
  provider: z.string(),
  /** Per provider: where a hosted provider sends calls, or the carrier a self-hosted PBX trunks to */
  domain: z.string().min(1),
  /** Carrier-issued credentials for a registration trunk (self-hosted PBX); both or neither */
  username: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
  /**
   * The CARRIER's own source addresses — the SIP edge's allowlist, not an identify match on the
   * PBX (which sees only the edge). Never the edge or the PBX itself. See providers/asterisk.ts
   */
  inboundMatch: z.array(z.string().min(1)).min(1).optional(),
  hubId: z.string().optional(),
})
export type CreateSipTrunkRequest = z.infer<typeof createSipTrunkRequestSchema>

/** What provisioning answers. There is no password in it, and there never is: it is write-only. */
export const sipTrunkConfigResponseSchema = z.object({
  sipProvider: z.string(),
  sipUsername: z.string().optional(),
  trunkSid: z.string().optional(),
  connectionId: z.string().optional(),
})
export type SipTrunkConfigResponse = z.infer<typeof sipTrunkConfigResponseSchema>

/**
 * Whether the PBX can reach the carrier, as the PBX's own qualify probe sees it.
 * `unknown` before the first probe, or when the PBX does not say.
 *
 * ARI reports no outbound-registration state (Registered / Rejected live in AMI
 * only), so a registration trunk with the wrong password is `reachable` here:
 * the carrier answers, it just refuses to register us.
 */
export const sipTrunkCarrierStateSchema = z.enum(['reachable', 'unreachable', 'unknown'])
export type SipTrunkCarrierState = z.infer<typeof sipTrunkCarrierStateSchema>

export const sipTrunkAuthenticationSchema = z.enum(['ip', 'registration'])
export type SipTrunkAuthentication = z.infer<typeof sipTrunkAuthenticationSchema>

/** `GET /api/provider-setup/sip-trunk` */
export const sipTrunkStatusQuerySchema = z.object({
  provider: telephonyProviderTypeSchema.optional().default('asterisk'),
  hubId: z.string().optional(),
})
export type SipTrunkStatusQuery = z.infer<typeof sipTrunkStatusQuerySchema>

export const sipTrunkStatusSchema = z.object({
  /** A trunk has been written into the PBX */
  provisioned: z.boolean(),
  /** The carrier's SIP host[:port] the trunk points at */
  domain: z.string().optional(),
  authentication: sipTrunkAuthenticationSchema.optional(),
  /** The carrier-issued username of a registration trunk. Never the password. */
  username: z.string().optional(),
  carrier: sipTrunkCarrierStateSchema.optional(),
})
export type SipTrunkStatus = z.infer<typeof sipTrunkStatusSchema>
