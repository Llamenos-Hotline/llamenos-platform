/**
 * Recovery Group API routes — EP09 Phase 2+3.
 *
 * Authenticated routes (permission-gated). The recovery:* permissions are HUB
 * permissions (#3292): this router is mounted outside `/hubs/:hubId`, so each
 * route checks its permission in the hub the request names (body, query, path
 * or the session's stored hub) — and, as a second, independent check, that the
 * caller holds a role in that hub at all (`callerHasHubAccess`). The route
 * guard `requirePermissionInAnyHub` only refuses a caller who holds the
 * permission in no hub, before any lookup.
 *   POST   /enroll                  — Configure recovery group (recovery:manage)
 *   POST   /rotate                  — Rotate recovery group, re-wrap envelopes (recovery:manage)
 *   GET    /sessions                — List recovery sessions for a hub (recovery:view)
 *   GET    /:hubId                  — Get recovery group config (recovery:view)
 *   POST   /session/:id/contribute  — Submit share contribution (recovery:hold-share)
 *   GET    /session/:id             — Get session status (recovery:view, hub-scoped)
 *   POST   /session/:id/emergency   — Emergency override (recovery:approve)
 *   POST   /session/:id/cancel      — Cancel session (auth required)
 *   POST   /user-envelope           — Store user recovery envelope (auth required)
 *   POST   /shares/liveness/challenge — Issue a single-use liveness challenge (recovery:hold-share)
 *   POST   /shares/liveness         — Submit + verify a liveness proof (recovery:hold-share)
 *   GET    /shares/my               — Read the caller's OWN share envelope (recovery:hold-share)
 *
 * Unauthenticated routes (rate-limited):
 *   POST   /initiate                — Start recovery (Signal verification)
 *   POST   /initiate/verify         — Verify Signal code
 *   POST   /session/:id/complete    — Complete recovery, authorize new device via sigchain
 *   GET    /user-envelope/:hubId    — Retrieve wrapped PUK seed envelope (session-scoped)
 */
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import { z } from 'zod'
import type { AppEnv } from '../types'
import { authErrors, publicErrors, notFoundError } from '../openapi/helpers'
import { routeRateLimitClient } from '../lib/route-rate-limit'
import { checkRateLimit } from '../lib/helpers'
import { NOT_A_SHARE_HOLDER, RecoveryGroupError, type SignalMatcherFn, type SignalNotifierFn } from '../services/recovery-group'
import { formatDisappearingTimerSeconds } from '../services/user-notifications'
import {
  recoveryGroupEnrollSchema,
  recoveryGroupInfoSchema,
  recoveryInitiateSchema,
  recoveryInitiateResponseSchema,
  recoveryInitiateVerifySchema,
  recoveryInitiateVerifyResponseSchema,
  recoveryContributeSchema,
  recoveryContributeResponseSchema,
  recoverySessionStatusResponseSchema,
  userRecoveryEnvelopeSchema,
  shareLivenessProofSchema,
  shareLivenessProofResponseSchema,
  shareLivenessChallengeRequestSchema,
  shareLivenessChallengeResponseSchema,
  recoveryShareEnvelopeSchema,
  recoveryCancelResponseSchema,
  recoveryEmergencyOverrideSchema,
  myShareEnvelopeQuerySchema,
  myShareEnvelopeResponseSchema,
  recoveryListSessionsResponseSchema,
} from '@protocol/schemas/recovery-group'
import { okResponseSchema } from '@protocol/schemas/common'
import { safeFetch } from '../lib/safe-fetch'
import { callerHasHubAccess, callerHasHubPermission, requirePermissionInAnyHub } from '../lib/hub-scope'
import type { Context } from 'hono'

// ---------------------------------------------------------------------------
// Inline zod schemas — small, backend-only surface not shared with other
// platforms (no desktop/mobile UI consumes these two flows yet), following
// the same precedent as routes/sigchain.ts's inline `appendLinkBodySchema`.
// ---------------------------------------------------------------------------

const rewrappedUserEnvelopeSchema = z.object({
  userPubkey: z.string(),
  envelope: z.string(),
})

const recoveryGroupRotateSchema = z.object({
  hubId: z.string().uuid(),
  threshold: z.number().int().min(2).max(5),
  totalShares: z.number().int().min(3).max(5),
  groupPublicKey: z.string(),
  shareEnvelopes: z.array(recoveryShareEnvelopeSchema),
  shareCommitments: z.array(z.string()),
  duressCommitments: z.array(z.string().nullable()).optional(),
  sigchainLinkHash: z.string(),
  delayHours: z.number().int().min(4).max(168).optional().default(24),
  emergencyFloorHours: z.number().int().min(1).max(24).optional().default(4),
  /** Every user recovery envelope for this hub, re-wrapped client-side under `groupPublicKey`. */
  rewrappedUserEnvelopes: z.array(rewrappedUserEnvelopeSchema),
})

const recoveryCompleteSchema = z.object({
  /** Next sigchain seqNo for the recovering user's chain. 1 if the chain is empty (crate verifier: first link has seq=1). */
  sigchainSeqNo: z.number().int().positive(),
  /** Must include { sessionId, contributingHolderPubkeys }. Server independently verifies both. */
  sigchainPayload: z.record(z.string(), z.unknown()),
  /** Ed25519 signature over `hash`, made with the NEW device's own key (self-authorizing). Hex. */
  signature: z.string().regex(/^[0-9a-f]{128}$/i, 'Must be 64-byte Ed25519 signature in hex'),
  /** SHA-256 hash of the previous sigchain link (hex). null if this is the genesis link ('' accepted as a legacy alias). */
  prevHash: z.string().regex(/^([0-9a-f]{64}|)$/i, 'Must be SHA-256 hex, empty string, or null').nullable(),
  /** SHA-256 hash of this link's canonical form (hex). Server recomputes and verifies. */
  hash: z.string().regex(/^[0-9a-f]{64}$/i, 'Must be SHA-256 hex'),
  /** Device ID the new device wants to register itself under. */
  signerDeviceId: z.string().min(1),
  /** ISO-8601 timestamp of link creation. */
  timestamp: z.string().min(1),
})

const recoveryCompleteResponseSchema = z.object({
  ok: z.boolean(),
  sigchainLink: z.object({
    id: z.string(),
    userPubkey: z.string(),
    seqNo: z.number(),
    linkType: z.string(),
    payload: z.unknown(),
    signature: z.string(),
    prevHash: z.string().nullable(),
    hash: z.string(),
    signerDeviceId: z.string(),
    signerPubkey: z.string(),
    createdAt: z.string(),
  }),
})

/** The signal-notifier's answer to POST /api/match. */
const sidecarMatchSchema = z.object({ identifierHash: z.string().nullable() })

const recoveryUserEnvelopeResponseSchema = z.object({
  envelope: z.string().nullable(),
})

// ---------------------------------------------------------------------------
// Authenticated routes
// ---------------------------------------------------------------------------

const authenticatedRoutes = new Hono<AppEnv>()

type RecoveryPermission = 'recovery:manage' | 'recovery:view' | 'recovery:approve' | 'recovery:hold-share'

/**
 * Both checks a hub-addressed recovery route makes (#3292): the caller holds
 * `permission` IN `hubId`, and — kept as a second check, not replaced by the
 * first — holds a role in `hubId` at all. Either failing refuses.
 */
function mayActInHub(c: Context<AppEnv>, hubId: string, permission: RecoveryPermission): boolean {
  return callerHasHubPermission(c, hubId, permission) && callerHasHubAccess(c, hubId)
}

/**
 * The refusal for a session-addressed route (#3292). A caller with no role in
 * the session's hub gets the same 404 as a session that does not exist, so a
 * session id of another hub cannot be confirmed; a member of that hub who
 * lacks `permission` there is told so. `null` means the caller may act.
 */
function sessionRefusal(
  c: Context<AppEnv>,
  sessionHubId: string,
  permission: RecoveryPermission,
): { body: { error: string; required?: string }; status: 403 | 404 } | null {
  if (!callerHasHubAccess(c, sessionHubId)) return { body: { error: 'Session not found' }, status: 404 }
  if (!callerHasHubPermission(c, sessionHubId, permission)) return { body: { error: 'Forbidden', required: permission }, status: 403 }
  return null
}

// POST /enroll — Configure recovery group
authenticatedRoutes.post('/enroll',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Configure or rotate a recovery group for a hub',
    description: 'Creates or replaces the recovery group with new Shamir shares. Requires recovery:manage in the hub named by `hubId`.',
    responses: {
      200: {
        description: 'Recovery group enrolled',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermissionInAnyHub('recovery:manage'),
  validator('json', recoveryGroupEnrollSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')

    // recovery:manage in the hub being enrolled, not in some other hub: a
    // manager of one hub must not create or replace another hub's group by
    // naming it (#847, #3292).
    if (!mayActInHub(c, body.hubId, 'recovery:manage')) {
      return c.json({ error: 'Forbidden', required: 'recovery:manage' }, 403)
    }

    try {
      await services.recoveryGroup.enrollHub({
        hubId: body.hubId,
        threshold: body.threshold,
        totalShares: body.totalShares,
        groupPublicKey: body.groupPublicKey,
        shareEnvelopes: body.shareEnvelopes,
        shareCommitments: body.shareCommitments,
        duressCommitments: body.duressCommitments,
        sigchainLinkHash: body.sigchainLinkHash,
        delayHours: body.delayHours,
        emergencyFloorHours: body.emergencyFloorHours,
      })
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /rotate — Atomically rotate a recovery group and re-wrap user envelopes
authenticatedRoutes.post('/rotate',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Rotate a recovery group, re-wrapping every user recovery envelope',
    description: 'Atomic D13 rotation: replaces the group keypair and per-holder shares (e.g. on share holder departure), and re-wraps every existing user recovery envelope under the new group public key in the same transaction. The caller performs the HPKE re-wrap client-side — the server only relays ciphertext. Requires recovery:manage in the hub named by `hubId` and an existing group for the hub (use /enroll for initial setup).',
    responses: {
      200: {
        description: 'Recovery group rotated',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermissionInAnyHub('recovery:manage'),
  validator('json', recoveryGroupRotateSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')
    const callerPubkey = c.get('pubkey')

    // recovery:manage in the hub being rotated: a manager of one hub must not
    // rotate — i.e. destroy — another hub's group and every member's recovery
    // envelope by naming it (#847, #3292).
    if (!mayActInHub(c, body.hubId, 'recovery:manage')) {
      return c.json({ error: 'Forbidden', required: 'recovery:manage' }, 403)
    }

    try {
      await services.recoveryGroup.rotateGroup({
        hubId: body.hubId,
        rotatedBy: callerPubkey,
        threshold: body.threshold,
        totalShares: body.totalShares,
        groupPublicKey: body.groupPublicKey,
        shareEnvelopes: body.shareEnvelopes,
        shareCommitments: body.shareCommitments,
        duressCommitments: body.duressCommitments,
        sigchainLinkHash: body.sigchainLinkHash,
        delayHours: body.delayHours,
        emergencyFloorHours: body.emergencyFloorHours,
        rewrappedUserEnvelopes: body.rewrappedUserEnvelopes,
      })
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// GET /sessions — List recovery sessions for a hub
// Registered BEFORE /:hubId so it isn't swallowed by that catch-all param route.
authenticatedRoutes.get('/sessions',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'List recovery sessions for a hub',
    description: 'Returns all recovery sessions (any status) for the given hub, ordered by creation time. Requires recovery:view in that hub.',
    responses: {
      200: {
        description: 'Recovery sessions',
        content: {
          'application/json': {
            schema: resolver(recoveryListSessionsResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermissionInAnyHub('recovery:view'),
  async (c) => {
    const hubId = c.req.query('hubId')
    if (!hubId) return c.json({ error: 'Missing hubId query parameter' }, 400)

    // recovery:view in the requested hub (#847, #3292): holding it in one hub
    // says nothing about another hub's sessions.
    if (!mayActInHub(c, hubId, 'recovery:view')) {
      return c.json({ error: 'Forbidden', required: 'recovery:view' }, 403)
    }

    const services = c.get('services')
    const sessions = await services.recoveryGroup.listSessions(hubId)
    return c.json(sessions)
  },
)

// GET /:hubId — Get recovery group config
authenticatedRoutes.get('/:hubId',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Get recovery group configuration for a hub',
    responses: {
      200: {
        description: 'Recovery group info',
        content: {
          'application/json': {
            schema: resolver(recoveryGroupInfoSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermissionInAnyHub('recovery:view'),
  async (c) => {
    const hubId = c.req.param('hubId')
    const services = c.get('services')

    // recovery:view in the hub whose group is read (#847, #3292).
    if (!mayActInHub(c, hubId, 'recovery:view')) {
      return c.json({ error: 'Forbidden', required: 'recovery:view' }, 403)
    }

    try {
      const group = await services.recoveryGroup.getGroup(hubId)
      return c.json(group)
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /session/:id/contribute — Submit encrypted share contribution
authenticatedRoutes.post('/session/:id/contribute',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Submit an encrypted share contribution to a recovery session',
    description: 'Share holder HPKE-seals their Shamir share to the new device pubkey. If threshold met, session transitions to active.',
    responses: {
      200: {
        description: 'Contribution accepted',
        content: {
          'application/json': {
            schema: resolver(recoveryContributeResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermissionInAnyHub('recovery:hold-share'),
  validator('json', recoveryContributeSchema),
  async (c) => {
    const sessionId = c.req.param('id')
    const contributorPubkey = c.get('pubkey')
    const body = c.req.valid('json')
    const services = c.get('services')

    try {
      // recovery:hold-share in the session's hub (#3292). The permission alone
      // is not enough: contributeShare still requires the caller to be a
      // current member AND an enrolled holder of that hub's group (#1620).
      const session = await services.recoveryGroup.getSession(sessionId)
      const refusal = sessionRefusal(c, session.hubId, 'recovery:hold-share')
      if (refusal) return c.json(refusal.body, refusal.status)

      const result = await services.recoveryGroup.contributeShare({
        sessionId,
        contributorPubkey,
        encryptedShare: body.encryptedShare,
        contributorSignature: body.contributorSignature,
      })
      return c.json(result)
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// GET /session/:id — Get recovery session status
authenticatedRoutes.get('/session/:id',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Get recovery session status',
    description: 'Returns session state, contribution count, delay remaining. HPKE ciphertext only released after delay elapsed.',
    responses: {
      200: {
        description: 'Session status',
        content: {
          'application/json': {
            schema: resolver(recoverySessionStatusResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermissionInAnyHub('recovery:view'),
  async (c) => {
    const sessionId = c.req.param('id')
    const services = c.get('services')

    try {
      const session = await services.recoveryGroup.getSession(sessionId)

      // recovery:view in the session's hub (#3292); another hub's session
      // reads as not found.
      const refusal = sessionRefusal(c, session.hubId, 'recovery:view')
      if (refusal) return c.json(refusal.body, refusal.status)

      return c.json(session)
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /session/:id/emergency — Emergency override (shortcut delay timer)
authenticatedRoutes.post('/session/:id/emergency',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Apply emergency override to a recovery session',
    description: "An approver holding recovery:approve in the session's hub can bypass the delay timer. Requires a valid Ed25519 signature from the approver over the sessionId. Approver must not be the recovering user.",
    responses: {
      200: {
        description: 'Emergency override applied',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  requirePermissionInAnyHub('recovery:approve'),
  validator('json', recoveryEmergencyOverrideSchema),
  async (c) => {
    const sessionId = c.req.param('id')
    const body = c.req.valid('json')
    const services = c.get('services')
    const callerPubkey = c.get('pubkey')

    // HIGH-W6: Enforce approverPubkey matches the authenticated caller — prevent impersonation
    if (body.approverPubkey !== callerPubkey) {
      return c.json({ error: 'approverPubkey must match authenticated user' }, 403)
    }

    try {
      // recovery:approve in the session's hub (#847, #3292): an approver of
      // one hub must not bypass another hub's delay timer. Fetch the session
      // first so its hub is known before acting.
      const session = await services.recoveryGroup.getSession(sessionId)
      const refusal = sessionRefusal(c, session.hubId, 'recovery:approve')
      if (refusal) return c.json(refusal.body, refusal.status)

      await services.recoveryGroup.applyEmergencyOverride({
        sessionId,
        approverPubkey: callerPubkey,
        justification: body.justification,
        signature: body.signature,
      })
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /session/:id/cancel — Cancel a recovery session
authenticatedRoutes.post('/session/:id/cancel',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Cancel a recovery session',
    description: "The recovering user (from another device) or a user holding recovery:manage in the session's hub can cancel.",
    responses: {
      200: {
        description: 'Session cancelled',
        content: {
          'application/json': {
            schema: resolver(recoveryCancelResponseSchema),
          },
        },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const sessionId = c.req.param('id')
    const callerPubkey = c.get('pubkey')
    const services = c.get('services')

    try {
      // The manager-bypass path takes recovery:manage in the SESSION's hub
      // (#847, #3292): a manager of one hub must not cancel another hub's
      // in-progress recovery — a denial-of-recovery attack against a
      // volunteer locked out there. The recovering user's own path is
      // self-scoped to their own session regardless of hub membership.
      // Anyone else with no role in the session's hub gets the same
      // "Session not found" as GET /session/:id, never a 403 that would
      // confirm the session exists.
      const session = await services.recoveryGroup.getSession(sessionId)
      const isRecoveringUser = callerPubkey === session.userPubkey

      if (!isRecoveringUser && !callerHasHubAccess(c, session.hubId)) {
        return c.json({ error: 'Session not found' }, 404)
      }

      await services.recoveryGroup.cancelSession({
        sessionId,
        cancelledBy: callerPubkey,
        callerPubkey,
        hasManagePermission: mayActInHub(c, session.hubId, 'recovery:manage'),
      })
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /user-envelope — Store/update user recovery envelope
authenticatedRoutes.post('/user-envelope',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Store or update user recovery envelope',
    description: 'Upserts the HPKE-encrypted PUK seed envelope for the authenticated user in a specific hub.',
    responses: {
      200: {
        description: 'Envelope stored',
        content: {
          'application/json': {
            schema: resolver(okResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', userRecoveryEnvelopeSchema),
  async (c) => {
    const userPubkey = c.get('pubkey')
    const body = c.req.valid('json')
    const services = c.get('services')

    try {
      await services.recoveryGroup.putUserEnvelope({
        userPubkey,
        hubId: body.hubId,
        envelope: body.envelope,
      })
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /shares/liveness/challenge — Issue a single-use liveness challenge
authenticatedRoutes.post('/shares/liveness/challenge',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Issue a share liveness challenge',
    description: 'Issues a fresh 32-byte challenge, valid once for five minutes, for the authenticated share holder to sign with the key derived from their Shamir share. Replaces any outstanding challenge for this holder. Refused (403, one message) unless the caller holds recovery:hold-share in the hub, is a current member of it AND is an enrolled holder; 409 if their share was enrolled without a liveness key.',
    responses: {
      200: {
        description: 'Challenge issued',
        content: {
          'application/json': {
            schema: resolver(shareLivenessChallengeResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermissionInAnyHub('recovery:hold-share'),
  validator('json', shareLivenessChallengeRequestSchema),
  async (c) => {
    const holderPubkey = c.get('pubkey')
    const body = c.req.valid('json')
    const services = c.get('services')

    // recovery:hold-share in the named hub (#3292), refused with the SAME
    // message the service gives a non-member or a non-holder: a response must
    // not tell "you lack the permission here" or "you were removed from the
    // hub" apart from "you hold no share here". The permission alone is never
    // enough — the service still requires current membership AND enrolment.
    if (!mayActInHub(c, body.hubId, 'recovery:hold-share')) {
      return c.json({ error: NOT_A_SHARE_HOLDER }, 403)
    }

    try {
      const issued = await services.recoveryGroup.issueLivenessChallenge({
        hubId: body.hubId,
        holderPubkey,
      })
      return c.json(issued)
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /shares/liveness — Submit and verify a share liveness proof
authenticatedRoutes.post('/shares/liveness',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Submit a share liveness proof',
    description: 'Verifies an Ed25519 signature, made with the key derived from the holder\'s Shamir share, over (hubId, holder pubkey, challenge) against the holder\'s enrolled liveness key, and consumes the challenge. Only a verified proof updates lastLivenessProof. A proof that does not verify clears lastLivenessProof, records lastLivenessFailure and returns 403; an unknown, expired or reused challenge returns 409 and changes nothing.',
    responses: {
      200: {
        description: 'Proof verified',
        content: {
          'application/json': {
            schema: resolver(shareLivenessProofResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermissionInAnyHub('recovery:hold-share'),
  validator('json', shareLivenessProofSchema),
  async (c) => {
    const holderPubkey = c.get('pubkey')
    const body = c.req.valid('json')
    const services = c.get('services')

    if (!mayActInHub(c, body.hubId, 'recovery:hold-share')) {
      return c.json({ error: NOT_A_SHARE_HOLDER }, 403)
    }

    try {
      const { verifiedAt } = await services.recoveryGroup.submitLivenessProof({
        hubId: body.hubId,
        holderPubkey,
        challenge: body.challenge,
        proof: body.proof,
      })
      return c.json({ ok: true, verifiedAt })
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// GET /shares/my — Read the caller's own share envelope
// Two path segments, so it cannot be swallowed by the single-segment GET /:hubId.
authenticatedRoutes.get('/shares/my',
  describeRoute({
    tags: ['Recovery Group'],
    summary: "Get the caller's own recovery share envelope",
    description: "Returns the HPKE envelope sealing the authenticated share holder's Shamir share to their own key. The holder is always the authenticated caller — there is no way to name another holder; `hubId` only selects which hub's share. Refused (403, one message) unless the caller holds recovery:hold-share in the hub, is currently a member of it AND is an enrolled holder in it.",
    responses: {
      200: {
        description: "The caller's share envelope",
        content: {
          'application/json': {
            schema: resolver(myShareEnvelopeResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  requirePermissionInAnyHub('recovery:hold-share'),
  validator('query', myShareEnvelopeQuerySchema),
  async (c) => {
    const { hubId } = c.req.valid('query')
    const holderPubkey = c.get('pubkey')
    const services = c.get('services')

    if (!mayActInHub(c, hubId, 'recovery:hold-share')) {
      return c.json({ error: NOT_A_SHARE_HOLDER }, 403)
    }

    try {
      const result = await services.recoveryGroup.getMyShareEnvelope({ hubId, holderPubkey })
      return c.json(result)
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// ---------------------------------------------------------------------------
// Unauthenticated routes (rate-limited)
// ---------------------------------------------------------------------------

const publicRoutes = new Hono<AppEnv>()

// POST /initiate — Start account recovery
publicRoutes.post('/initiate',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Initiate account recovery (unauthenticated)',
    description: 'Starts recovery process. Sends Signal verification code. Rate limited: 10 req / 5 min per IP. Response shape identical whether user exists or not (anti-enumeration).',
    responses: {
      200: {
        description: 'Recovery initiation response',
        content: {
          'application/json': {
            schema: resolver(recoveryInitiateResponseSchema),
          },
        },
      },
      429: { description: 'Rate limited' },
      ...publicErrors,
    },
  }),
  validator('json', recoveryInitiateSchema),
  async (c) => {
    // Rate limit: 10 req / 5 min per client
    const services = c.get('services')

    const limited = await checkRateLimit(
      services.rateLimits,
      `recovery-initiate:${routeRateLimitClient(c)}`,
      2, // 2 per minute = 10 per 5 min
    )
    if (limited) {
      return c.json({ error: 'Too many requests. Please wait a few minutes.' }, 429)
    }

    const body = c.req.valid('json')

    const askSidecar = (path: string, payload: unknown) =>
      safeFetch(`${(c.env.SIGNAL_NOTIFIER_URL || 'http://localhost:3100').replace(/\/+$/, '')}/api${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${c.env.SIGNAL_NOTIFIER_BEARER_TOKEN || ''}`,
        },
        body: JSON.stringify(payload),
        timeoutMs: 10_000,
        ssrfGuard: false,
      })

    const signalMatcherFn: SignalMatcherFn = async (identifier, candidates) => {
      const res = await askSidecar('/match', { identifier, candidates })
      if (!res.ok) throw new Error(`Signal notifier could not match a contact (${res.status})`)
      return sidecarMatchSchema.parse(await res.json()).identifierHash
    }

    // Signal notifier function — sends verification code via sidecar
    const signalNotifierFn: SignalNotifierFn = async ({ userPubkey, identifierHash }, code) => {
      try {
        // The code disappears like every other Signal message this person gets:
        // the sidecar sends nothing if it cannot set the timer.
        const { disappearingTimerDays } = await services.securityPrefs.get(userPubkey)
        const res = await askSidecar('/notify', {
          identifierHash,
          message: `Your Llamenos recovery verification code is: ${code}\n\nIf you did not request account recovery, please contact your administrator immediately.`,
          disappearingTimerSeconds: formatDisappearingTimerSeconds(disappearingTimerDays),
        })
        return res.ok
      } catch {
        return false
      }
    }

    try {
      const result = await services.recoveryGroup.initiateRecovery({
        hubId: body.hubId,
        userIdentifier: body.userIdentifier,
        newDevicePubkey: body.newDevicePubkey,
        signalMatcherFn,
        signalNotifierFn,
        hmacSecret: c.env.HMAC_SECRET || '',
      })
      return c.json(result)
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /initiate/verify — Confirm Signal verification code
publicRoutes.post('/initiate/verify',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Verify Signal verification code',
    description: 'Confirms the verification code sent via Signal. On success, session advances to verified and delay timer starts. 5 attempts max per session.',
    responses: {
      200: {
        description: 'Verification result',
        content: {
          'application/json': {
            schema: resolver(recoveryInitiateVerifyResponseSchema),
          },
        },
      },
      ...publicErrors,
    },
  }),
  validator('json', recoveryInitiateVerifySchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')

    try {
      const result = await services.recoveryGroup.verifyInitiation({
        sessionId: body.sessionId,
        verificationCode: body.verificationCode,
        hmacSecret: c.env.HMAC_SECRET || '',
      })
      return c.json(result)
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// POST /session/:id/complete — Complete recovery, authorize the new device
publicRoutes.post('/session/:id/complete',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Complete a recovery session by appending a self-authorizing sigchain link',
    description: 'Unauthenticated: the recovering device has no prior session, so it cannot use the authenticated sigchain-append route. The link is signed by the new device\'s own key (not the account\'s lost identity key) and is only accepted once the session has reached `active` (>= threshold contributions) and its post-verification delay has elapsed. The payload must reference this session and list the verified contributing share holders as evidence.',
    responses: {
      200: {
        description: 'Recovery completed — device authorized',
        content: {
          'application/json': {
            schema: resolver(recoveryCompleteResponseSchema),
          },
        },
      },
      ...publicErrors,
      ...notFoundError,
    },
  }),
  validator('json', recoveryCompleteSchema),
  async (c) => {
    const sessionId = c.req.param('id')
    const body = c.req.valid('json')
    const services = c.get('services')

    try {
      const result = await services.recoveryGroup.completeRecovery({
        sessionId,
        sigchainSeqNo: body.sigchainSeqNo,
        sigchainPayload: body.sigchainPayload,
        signature: body.signature,
        prevHash: body.prevHash,
        hash: body.hash,
        signerDeviceId: body.signerDeviceId,
        timestamp: body.timestamp,
      })
      return c.json({ ok: true, sigchainLink: result.sigchainLink })
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// GET /user-envelope/:hubId — Retrieve the wrapped PUK seed envelope
publicRoutes.get('/user-envelope/:hubId',
  describeRoute({
    tags: ['Recovery Group'],
    summary: 'Retrieve the recovering user\'s wrapped PUK seed envelope',
    description: 'Unauthenticated (session-scoped): the recovering device fetches the HPKE-encrypted PUK seed envelope so it can reconstruct the recovery group private key and decrypt it. Released once the session\'s delay has elapsed and threshold contributions have been received — matching the same gate that releases contribution ciphertext on GET /session/:id.',
    responses: {
      200: {
        description: 'Recovery envelope (null if none stored for this user/hub)',
        content: {
          'application/json': {
            schema: resolver(recoveryUserEnvelopeResponseSchema),
          },
        },
      },
      ...publicErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const hubId = c.req.param('hubId')
    const sessionId = c.req.query('sessionId')
    if (!sessionId) return c.json({ error: 'Missing sessionId query parameter' }, 400)

    const services = c.get('services')

    try {
      const envelope = await services.recoveryGroup.getUserEnvelope(sessionId, hubId)
      return c.json({ envelope })
    } catch (err) {
      if (err instanceof RecoveryGroupError) {
        return c.json({ error: err.message }, err.status)
      }
      throw err
    }
  },
)

// ---------------------------------------------------------------------------
// Export both route groups
// ---------------------------------------------------------------------------

export default {
  authenticated: authenticatedRoutes,
  public: publicRoutes,
}
