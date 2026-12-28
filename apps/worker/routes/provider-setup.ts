import { safeFetch } from '../lib/safe-fetch'
import { isAllowedOAuthRedirectUrl } from '../lib/redirect-guard'
import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import { z } from 'zod'
import type { AppEnv } from '../types'
import { resolveTargetHub } from '../lib/hub-scope'
import { requirePermission, requireAnyPermission } from '../middleware/permission-guard'
import { checkRateLimit } from '../lib/helpers'
import { authErrors, notFoundError } from '../openapi/helpers'
import {
  startOAuthRequestSchema,
  startOAuthResponseSchema,
  configureProviderRequestSchema,
  providerStatusResponseSchema,
  numberSearchQuerySchema,
  numberProvisionRequestSchema,
  oauthFlowStateSchema,
  ownedNumberSchema,
  ownedNumberListSchema,
  availableNumberListSchema,
  signalRegisterRequestSchema,
  signalVerifyRequestSchema,
  signalRegistrationStateSchema,
  a2pRegistrationStateSchema,
  webhookUrlsResponseSchema,
  hubNumberListSchema,
  declareHubNumbersRequestSchema,
  channelAssignmentsResponseSchema,
  assignChannelRequestSchema,
  assignNumberRequestSchema,
  createSipTrunkRequestSchema,
  sipTrunkConfigResponseSchema,
  sipTrunkStatusQuerySchema,
  sipTrunkStatusSchema,
} from '@protocol/schemas/provider-setup'
import { okResponseSchema } from '@protocol/schemas/common'
import { telephonyProviderTypeSchema } from '@protocol/schemas/settings'
import { getProviderCapability } from '../services/provider-setup/registry'
import { ProviderApiError } from '../services/provider-setup/types'
import { SignalRegistrationError } from '../services/provider-setup/signal-registration'
import { A2pRegistrationError } from '../services/provider-setup/a2p-registration'
import { removeAllVolunteerEndpoints } from '../telephony/registrar'
import { audit } from '../services/audit'
import { permissionGranted } from '@shared/permissions'
import type { HubNumberScope } from '../db/schema'

/**
 * The one mapping from a provider-setup failure to this API's answer. The status
 * is the error's own (`ProviderApiError.statusCode`: what THIS API answers) — an
 * upstream's status is never relayed, and its body is never echoed, so a PBX or
 * carrier rejecting our credentials cannot read to a client as the admin's own
 * session ending (401). Every catch below goes through here.
 */
function providerErrorResponse(c: Context<AppEnv>, err: ProviderApiError): Response {
  return c.json(err.toResponseBody(), err.statusCode as ContentfulStatusCode)
}

/**
 * Resolve the hub a provider-setup request acts on: the path hub, or a hub
 * named in the body/query — honoured only when the caller holds
 * `requiredPermission` in that hub (see resolveTargetHub). Returns undefined
 * when neither names a hub. Throws ProviderApiError(403) otherwise.
 */
function validateBodyHubAccess(c: Context<AppEnv>, bodyHubId: string | undefined, requiredPermission: string): string | undefined {
  const target = resolveTargetHub(c, bodyHubId, requiredPermission)
  if (!target.ok) throw new ProviderApiError('Access denied', 403, target.error)
  return target.hubId
}

/**
 * Refuses a record the caller may not act on. An ID in the request says nothing
 * about whose record it is, so the hub checked is the record's own (#3614). A
 * record of no hub is the platform's, and a hub's path does not reach it.
 * Returns the refusal, or null when the caller may proceed.
 */
function refuseForeignRecord(c: Context<AppEnv>, recordHubId: string | null, permission: string): Response | null {
  if (recordHubId === null) {
    return c.get('hubId') ? c.json({ error: 'This record does not belong to the hub in the path' }, 403) : null
  }
  const target = resolveTargetHub(c, recordHubId, permission)
  return target.ok ? null : c.json({ error: target.error }, target.status)
}

/**
 * The authority a caller's number declarations carry (`hub_numbers.scope`).
 * Instance authority (`system:manage-hubs`, the permission that sets a hub's
 * number on `PATCH /hubs/:id`) vouches for a number on every path a call can
 * arrive by. A hub's own provider administrator can say which numbers their
 * hub's account delivers, and no more: their declaration routes only calls
 * delivered through that account, never one the platform account carried, so it
 * cannot capture another hub's callers.
 */
function numberScope(c: Context<AppEnv>): HubNumberScope {
  return permissionGranted(c.get('permissions'), 'system:manage-hubs') ? 'platform' : 'hub'
}

/** Read OAuth client_id from environment for a provider. */
function getOAuthClientId(provider: string): string {
  const envKey = `${provider.toUpperCase()}_CLIENT_ID`
  return process.env[envKey] ?? ''
}

/** Read OAuth client_secret from environment for a provider. */
function getOAuthClientSecret(provider: string): string {
  const envKey = `${provider.toUpperCase()}_CLIENT_SECRET`
  return process.env[envKey] ?? ''
}

// Per-provider OAuth metadata — authorization URLs, token URLs, and default scopes.
const PROVIDER_OAUTH_CONFIG: Record<string, {
  authorizationUrl: string
  tokenUrl: string
  defaultScopes: string[]
}> = {
  twilio: {
    authorizationUrl: 'https://login.twilio.com/authorize',
    tokenUrl: 'https://login.twilio.com/oauth2/token',
    defaultScopes: ['voice_data', 'messaging_data'],
  },
  signalwire: {
    authorizationUrl: 'https://oauth.signalwire.com/authorize',
    tokenUrl: 'https://oauth.signalwire.com/token',
    defaultScopes: ['full'],
  },
  telnyx: {
    authorizationUrl: 'https://api.telnyx.com/oauth2/authorize',
    tokenUrl: 'https://api.telnyx.com/oauth2/token',
    defaultScopes: ['phone_numbers:read', 'phone_numbers:write'],
  },
  vonage: {
    authorizationUrl: 'https://api.nexmo.com/oauth2/authorize',
    tokenUrl: 'https://api.nexmo.com/oauth2/token',
    defaultScopes: ['default'],
  },
  bandwidth: {
    authorizationUrl: 'https://accounts.bandwidth.com/oauth2/authorize',
    tokenUrl: 'https://accounts.bandwidth.com/oauth2/token',
    defaultScopes: ['phone_numbers:read', 'phone_numbers:write'],
  },
}

const OAuthCallbackBodySchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
})

const ConfigureWebhooksRequestSchema = z.object({
  provider: z.string(),
  numberId: z.string(),
  enableSms: z.boolean().optional().default(false),
  hubId: z.string().optional(),
})

/**
 * What may provision or read the self-hosted PBX's SIP trunk. The trunk is ONE object
 * for the whole PBX — fixed ids, one carrier for every hub — and it routes
 * volunteer ringing (`PJSIP/<volunteer phone>@trunk`), so whoever sets its
 * carrier host decides where every volunteer's number is sent (#1332). That is
 * a platform control, held by the instance's operator and by no hub role:
 * `telephony:manage-providers` / `telephony:view-providers` are a hub's and stay
 * the gates for a hosted provider's trunk, which is that hub's own account.
 * Reading it back names the operator's carrier and account (#3580).
 */
const PLATFORM_TRUNK_PERMISSION = 'system:manage-instance'

/**
 * The one gate on the PBX's trunk, for writing and for reading it. The trunk
 * belongs to the PBX, not to a hub: a platform permission, held globally (under
 * a hub path the permission set is the hub's, and a hub names no part of this),
 * and no hub — neither in the path nor named by the request. Returns the
 * refusal, or null when the caller may proceed.
 */
function refusePlatformTrunk(c: Context<AppEnv>, requestedHubId: string | undefined): Response | null {
  if (!permissionGranted(c.get('permissions'), PLATFORM_TRUNK_PERMISSION)) {
    return c.json({ error: 'Forbidden', required: PLATFORM_TRUNK_PERMISSION }, 403)
  }
  if (requestedHubId || c.get('hubId')) {
    return c.json({ error: 'The self-hosted PBX has one SIP trunk for every hub; it does not belong to a hub' }, 400)
  }
  return null
}

const TestConnectionRequestSchema = z.object({
  provider: z.string(),
  hubId: z.string().optional(),
})

const providerSetup = new Hono<AppEnv>()

// ── OAuth Start ────────────────────────────────────────────────────────────
providerSetup.post('/oauth/start',
  requirePermission('telephony:manage-providers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Start OAuth flow for a telephony provider',
    responses: {
      200: {
        description: 'OAuth redirect URL and state token',
        content: { 'application/json': { schema: resolver(startOAuthResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('json', startOAuthRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')

    if (!isAllowedOAuthRedirectUrl(body.redirectUrl, c.env)) {
      return c.json({ error: 'Invalid redirect URL: must be the app deep link or a configured origin' }, 400)
    }

    const oauthConfig = PROVIDER_OAUTH_CONFIG[body.provider]
    if (!oauthConfig) {
      return c.json({ error: `Provider ${body.provider} does not support OAuth` }, 400)
    }

    const hubId = c.get('hubId')
    const { stateId, expiresAt } = await services.providerSetup.createOAuthState({
      provider: body.provider,
      redirectUrl: body.redirectUrl,
      callbackScheme: body.redirectUrl,
      hubId,
    })

    const clientId = getOAuthClientId(body.provider)
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      state: stateId,
      scope: oauthConfig.defaultScopes.join(' '),
      redirect_uri: body.redirectUrl,
    })
    const authUrl = `${oauthConfig.authorizationUrl}?${params.toString()}`

    return c.json({
      authUrl,
      stateId,
      expiresAt: expiresAt.toISOString(),
    })
  },
)

// ── OAuth Callback ─────────────────────────────────────────────────────────
// No auth check — the state token IS proof of authorization
providerSetup.post('/oauth/callback',
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Handle OAuth callback (no auth — state token is proof)',
    responses: {
      302: { description: 'Redirect to client callback URL' },
      400: { description: 'Invalid state token' },
    },
  }),
  validator('json', OAuthCallbackBodySchema),
  async (c) => {
    const body = c.req.valid('json')
    const { code, state, error: oauthError } = body

    if (!state) {
      return c.json({ error: 'Missing state parameter' }, 400)
    }

    const services = c.get('services')
    const stateRow = await services.providerSetup.getOAuthState(state)

    if (!stateRow) {
      return c.json({ error: 'Unknown or expired state token' }, 400)
    }

    if (stateRow.status !== 'pending') {
      return c.json({ error: 'State token already used' }, 400)
    }

    if (new Date() > stateRow.expiresAt) {
      await services.providerSetup.failOAuthState(state)
      return c.json({ error: 'State token expired' }, 400)
    }

    // Defense-in-depth: re-validate the stored redirectUrl before using it.
    // The /oauth/start handler validates on write, but an older state row may
    // predate that check. Reject any URL that doesn't match the allowlist.
    if (!isAllowedOAuthRedirectUrl(stateRow.redirectUrl, c.env)) {
      await services.providerSetup.failOAuthState(state)
      return c.json({ error: 'Stored redirect URL is not allowed' }, 400)
    }

    // For non-HTTP redirect URLs (e.g. app:// deep links), return JSON instead of HTTP redirect.
    // Native clients read the redirectUrl field and open it via the OS deep link handler.
    const isHttpRedirect = stateRow.redirectUrl.startsWith('http://') || stateRow.redirectUrl.startsWith('https://')
    const oauthRedirect = (urlWithParams: string) =>
      isHttpRedirect ? c.redirect(urlWithParams) : c.json({ redirectUrl: urlWithParams }, 200)

    if (oauthError || !code) {
      await services.providerSetup.failOAuthState(state)
      const redirectUrl = `${stateRow.redirectUrl}?status=error&message=${encodeURIComponent(oauthError ?? 'Authorization denied')}`
      return oauthRedirect(redirectUrl)
    }

    const oauthConfig = PROVIDER_OAUTH_CONFIG[stateRow.provider]
    if (!oauthConfig) {
      await services.providerSetup.failOAuthState(state)
      const redirectUrl = `${stateRow.redirectUrl}?status=error&message=Provider+not+configured`
      return oauthRedirect(redirectUrl)
    }

    try {
      const clientId = getOAuthClientId(stateRow.provider)
      const clientSecret = getOAuthClientSecret(stateRow.provider)
      const tokenRes = await safeFetch(oauthConfig.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: stateRow.redirectUrl,
          client_id: clientId,
          client_secret: clientSecret,
        }),
      })

      if (!tokenRes.ok) {
        await services.providerSetup.failOAuthState(state)
        const redirectUrl = `${stateRow.redirectUrl}?status=error&message=${encodeURIComponent(`Token exchange failed: ${tokenRes.status}`)}`
        return oauthRedirect(redirectUrl)
      }

      const tokenData = await tokenRes.json() as Record<string, unknown>
      const credentials = {
        accessToken: String(tokenData.access_token ?? ''),
        refreshToken: String(tokenData.refresh_token ?? ''),
        tokenType: String(tokenData.token_type ?? ''),
        scope: String(tokenData.scope ?? ''),
      }

      const impl = getProviderCapability(stateRow.provider as Parameters<typeof getProviderCapability>[0])
      const capabilities = (impl?.capabilities ?? []) as string[]

      await services.providerSetup.completeOAuthState(state, credentials, capabilities, stateRow.hubId ?? null)

      return oauthRedirect(`${stateRow.redirectUrl}?status=success`)
    } catch (err) {
      await services.providerSetup.failOAuthState(state)
      const message = err instanceof Error ? err.message : 'OAuth flow failed'
      return oauthRedirect(`${stateRow.redirectUrl}?status=error&message=${encodeURIComponent(message)}`)
    }
  },
)

// ── OAuth Callback (GET) — most OAuth providers redirect via GET with query params
providerSetup.get('/oauth/callback',
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Handle OAuth callback via GET redirect (no auth — state token is proof)',
    responses: {
      302: { description: 'Redirect to client callback URL' },
      400: { description: 'Invalid state token' },
    },
  }),
  async (c) => {
    const code = c.req.query('code')
    const state = c.req.query('state')
    const oauthError = c.req.query('error')

    if (!state) {
      return c.json({ error: 'Missing state parameter' }, 400)
    }

    const services = c.get('services')
    const stateRow = await services.providerSetup.getOAuthState(state)

    if (!stateRow) {
      return c.json({ error: 'Unknown or expired state token' }, 400)
    }

    if (stateRow.status !== 'pending') {
      return c.json({ error: 'State token already used' }, 400)
    }

    if (new Date() > stateRow.expiresAt) {
      await services.providerSetup.failOAuthState(state)
      return c.json({ error: 'State token expired' }, 400)
    }

    // Defense-in-depth: re-validate the stored redirectUrl before using it.
    if (!isAllowedOAuthRedirectUrl(stateRow.redirectUrl, c.env)) {
      await services.providerSetup.failOAuthState(state)
      return c.json({ error: 'Stored redirect URL is not allowed' }, 400)
    }

    const isHttpRedirect = stateRow.redirectUrl.startsWith('http://') || stateRow.redirectUrl.startsWith('https://')
    const oauthRedirect = (urlWithParams: string) =>
      isHttpRedirect ? c.redirect(urlWithParams) : c.json({ redirectUrl: urlWithParams }, 200)

    if (oauthError || !code) {
      await services.providerSetup.failOAuthState(state)
      const redirectUrl = `${stateRow.redirectUrl}?status=error&message=${encodeURIComponent(oauthError ?? 'Authorization denied')}`
      return oauthRedirect(redirectUrl)
    }

    const oauthConfig = PROVIDER_OAUTH_CONFIG[stateRow.provider]
    if (!oauthConfig) {
      await services.providerSetup.failOAuthState(state)
      const redirectUrl = `${stateRow.redirectUrl}?status=error&message=Provider+not+configured`
      return oauthRedirect(redirectUrl)
    }

    try {
      const clientId = getOAuthClientId(stateRow.provider)
      const clientSecret = getOAuthClientSecret(stateRow.provider)
      const tokenRes = await safeFetch(oauthConfig.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: stateRow.redirectUrl,
          client_id: clientId,
          client_secret: clientSecret,
        }),
      })

      if (!tokenRes.ok) {
        await services.providerSetup.failOAuthState(state)
        const redirectUrl = `${stateRow.redirectUrl}?status=error&message=${encodeURIComponent(`Token exchange failed: ${tokenRes.status}`)}`
        return oauthRedirect(redirectUrl)
      }

      const tokenData = await tokenRes.json() as Record<string, unknown>
      const credentials = {
        accessToken: String(tokenData.access_token ?? ''),
        refreshToken: String(tokenData.refresh_token ?? ''),
        tokenType: String(tokenData.token_type ?? ''),
        scope: String(tokenData.scope ?? ''),
      }

      const impl = getProviderCapability(stateRow.provider as Parameters<typeof getProviderCapability>[0])
      const capabilities = (impl?.capabilities ?? []) as string[]

      await services.providerSetup.completeOAuthState(state, credentials, capabilities, stateRow.hubId ?? null)

      return oauthRedirect(`${stateRow.redirectUrl}?status=success`)
    } catch (err) {
      await services.providerSetup.failOAuthState(state)
      const message = err instanceof Error ? err.message : 'OAuth flow failed'
      return oauthRedirect(`${stateRow.redirectUrl}?status=error&message=${encodeURIComponent(message)}`)
    }
  },
)

// ── OAuth Status ───────────────────────────────────────────────────────────
providerSetup.get('/oauth/status/:state',
  requirePermission('telephony:manage-providers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Get OAuth flow state',
    responses: {
      200: {
        description: 'OAuth flow state',
        content: { 'application/json': { schema: resolver(oauthFlowStateSchema) } },
      },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const stateId = c.req.param('state')
    const services = c.get('services')

    const stateRow = await services.providerSetup.getOAuthState(stateId)
    if (!stateRow) {
      return c.json({ error: 'State not found' }, 404)
    }
    const refusal = refuseForeignRecord(c, stateRow.hubId, 'telephony:manage-providers')
    if (refusal) return refusal

    return c.json({
      id: stateRow.id,
      provider: stateRow.provider,
      status: stateRow.status,
      redirectUrl: stateRow.redirectUrl,
      callbackScheme: stateRow.callbackScheme ?? undefined,
      error: stateRow.error ?? undefined,
      expiresAt: stateRow.expiresAt.toISOString(),
      createdAt: stateRow.createdAt.toISOString(),
    })
  },
)

// ── Configure Provider ─────────────────────────────────────────────────────
providerSetup.post('/configure',
  requirePermission('telephony:manage-providers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Configure a telephony provider with credentials',
    responses: {
      200: {
        description: 'Provider configured',
        content: { 'application/json': { schema: resolver(okResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('json', configureProviderRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')

    try {
      const hubId = validateBodyHubAccess(c, body.hubId, 'telephony:manage-providers')
      // Endpoint cleanup when the GLOBAL provider moves away from Asterisk:
      // the gate stops issuing, but provisioned PJSIP objects on the PBX
      // would keep accepting registrations from old credentials — tear them
      // down with the config that can still reach the PBX. Best-effort per
      // endpoint; the outcome is logged by removeAllVolunteerEndpoints.
      const previous = hubId
        ? null
        : await services.providerConfig.getTelephonyProvider(c.env.SERVER_KEK)
      await services.providerSetup.configure(
        body.provider,
        body.credentials ?? {},
        hubId,
        body.phoneNumber,
        body.phoneNumbers,
        numberScope(c),
      )
      if (previous?.type === 'asterisk' && body.provider !== 'asterisk') {
        const { users } = await services.identity.listUserFacts()
        await removeAllVolunteerEndpoints(
          previous,
          users.map((u) => u.pubkey),
        )
      }
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof ProviderApiError) {
        return providerErrorResponse(c, err)
      }
      throw err
    }
  },
)

// ── Test Connection ────────────────────────────────────────────────────────
providerSetup.post('/test',
  requirePermission('telephony:manage-providers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Test a stored provider connection',
    responses: {
      200: {
        description: 'Connection test result',
        content: {
          'application/json': {
            schema: resolver(z.object({
              connected: z.boolean(),
              latencyMs: z.number(),
              accountName: z.string().optional(),
              error: z.string().optional(),
              errorType: z.string().optional(),
            })),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', TestConnectionRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')
    const target = resolveTargetHub(c, body.hubId, 'telephony:manage-providers')
    if (!target.ok) return c.json({ error: target.error }, target.status)

    const result = await services.providerSetup.testConnection(
      body.provider as Parameters<typeof services.providerSetup.testConnection>[0],
      target.hubId,
    )
    return c.json(result)
  },
)

// ── Provider Status ────────────────────────────────────────────────────────
providerSetup.get('/status/:provider',
  requirePermission('telephony:view-providers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Get provider configuration status',
    responses: {
      200: {
        description: 'Provider status',
        content: { 'application/json': { schema: resolver(providerStatusResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  // The path names the provider the answer is about, and the answer says it back as
  // `provider`: an unknown name is a bad request, not a status whose `provider` is
  // not one (#2710).
  validator('param', z.object({ provider: telephonyProviderTypeSchema })),
  async (c) => {
    const { provider } = c.req.valid('param')
    const services = c.get('services')
    const hubId = c.get('hubId')

    const result = await services.providerSetup.getProviderStatus(provider, hubId)
    return c.json(result)
  },
)

// ── Webhook URLs ───────────────────────────────────────────────────────────
// What a provider must be configured to call. Admin screens show these for
// manual setup; configureWebhooks registers the same ones (#2068). Hub-scoped
// when mounted under /hubs/:hubId, so messaging URLs carry that hub.
providerSetup.get('/webhook-urls',
  requirePermission('telephony:view-providers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Get the webhook URLs to configure on a telephony or messaging provider',
    responses: {
      200: {
        description: 'Webhook URLs',
        content: { 'application/json': { schema: resolver(webhookUrlsResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  (c) => c.json(c.get('services').providerSetup.webhookUrls(c.get('hubId'))),
)

// ── List Phone Numbers ─────────────────────────────────────────────────────
providerSetup.get('/phone-numbers',
  requirePermission('telephony:view-numbers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'List owned phone numbers for a provider',
    responses: {
      200: {
        description: 'Owned phone numbers',
        content: { 'application/json': { schema: resolver(ownedNumberListSchema) } },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const provider = c.req.query('provider')
    const services = c.get('services')
    const target = resolveTargetHub(c, c.req.query('hubId'), 'telephony:view-numbers')
    if (!target.ok) return c.json({ error: target.error }, target.status)
    const hubId = target.hubId

    if (!provider) {
      return c.json({ error: 'provider query param required' }, 400)
    }

    try {
      const numbers = await services.providerSetup.listNumbers(
        provider as Parameters<typeof services.providerSetup.listNumbers>[0],
        hubId,
      )
      return c.json({ numbers })
    } catch (err) {
      if (err instanceof ProviderApiError) {
        return providerErrorResponse(c, err)
      }
      throw err
    }
  },
)

// ── Hub Numbers (the numbers a hub answers on) ─────────────────────────────
providerSetup.get('/numbers',
  requirePermission('telephony:view-numbers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'List the numbers a hub answers on (declared and provisioned) and its assigned messaging channels',
    responses: {
      200: {
        description: 'The hub\'s numbers, primary first, and its channels',
        content: { 'application/json': { schema: resolver(hubNumberListSchema) } },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const target = resolveTargetHub(c, c.req.query('hubId'), 'telephony:view-numbers')
    if (!target.ok) return c.json({ error: target.error }, target.status)
    if (!target.hubId) return c.json({ error: 'hubId is required' }, 400)
    const { providerSetup } = c.get('services')
    return c.json({ numbers: await providerSetup.hubNumbers(target.hubId), channels: await providerSetup.hubChannels(target.hubId) })
  },
)

providerSetup.put('/numbers',
  requirePermission('telephony:manage-providers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Declare the numbers a hub answers on and assign it messaging channels',
    description:
      'For a self-hosted PBX, where the carrier delivers the DIDs and there is no number API to list or buy them: ' +
      'tell the server which numbers are this hub\'s. An instance administrator (system:manage-hubs) also assigns ' +
      'here the messaging channels whose inbound messages are this hub\'s. Send either numbers or channels; it ' +
      'replaces that set, and numbers bought through a provider are untouched. 409 when one belongs to another hub.',
    responses: {
      200: {
        description: 'The hub\'s numbers and channels after the change',
        content: { 'application/json': { schema: resolver(hubNumberListSchema) } },
      },
      409: { description: 'A number or channel already belongs to another hub, or a channel was given to an archived hub' },
      ...authErrors,
    },
  }),
  validator('json', declareHubNumbersRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    try {
      const hubId = validateBodyHubAccess(c, body.hubId, 'telephony:manage-providers')
      if (!hubId) return c.json({ error: 'hubId is required' }, 400)
      const { providerSetup } = c.get('services')
      const scope = numberScope(c)
      // Whose a channel is decides which hub reads its messages, so no hub's own administrator says.
      if (body.channels && scope !== 'platform') {
        return c.json({ error: 'Only an instance administrator can assign a messaging channel to a hub' }, 403)
      }
      if (body.channels) await providerSetup.assignChannels(hubId, body.channels)
      if (body.numbers) await providerSetup.declareNumbers(hubId, body.numbers, scope)
      const numbers = await providerSetup.hubNumbers(hubId)
      const channels = await providerSetup.hubChannels(hubId)
      await audit(c.get('services').audit, 'hubNumbersDeclared', c.get('pubkey'), { count: numbers.length, channels }, undefined, hubId)
      return c.json({ numbers, channels })
    } catch (err) {
      if (err instanceof ProviderApiError) {
        return providerErrorResponse(c, err)
      }
      throw err
    }
  },
)

// ── Instance-wide channel and number assignment (#3954) ─────────────────────
// Which hub a messaging channel or a receiving number belongs to is the instance
// administrator's decision alone (#3943), and it is one decision across hubs, so
// these routes name no hub in their path and refuse a hub's own mount.

/** The one gate on the instance-wide assignments: instance authority, outside any hub. */
function refuseUnlessInstanceAdmin(c: Context<AppEnv>): Response | null {
  if (!permissionGranted(c.get('permissions'), 'system:manage-hubs')) {
    return c.json({ error: 'Forbidden', required: 'system:manage-hubs' }, 403)
  }
  if (c.get('hubId')) {
    return c.json({ error: 'Channels and numbers are assigned to hubs for the whole instance, not from inside a hub' }, 400)
  }
  return null
}

providerSetup.get('/channel-assignments',
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Every configured messaging channel and held number, with the hub each belongs to',
    description:
      'Instance administrators only (system:manage-hubs). The status is how deliveries are decided: "assigned" and ' +
      '"only-hub" (nothing assigned, one active hub) reach that hub; "archived-hub" (held by an archived hub) and ' +
      '"unassigned" (nothing assigned and several active hubs, or released by a deleted hub) are refused with a 503 ' +
      'until an active hub is given them.',
    responses: {
      200: {
        description: 'Channels, numbers and the active hubs',
        content: { 'application/json': { schema: resolver(channelAssignmentsResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const refused = refuseUnlessInstanceAdmin(c)
    if (refused) return refused
    return c.json(await c.get('services').providerSetup.channelAssignments())
  },
)

providerSetup.put('/channel-assignments',
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Give a messaging channel to a hub, or release it',
    description: 'Instance administrators only (system:manage-hubs). The hub that held the channel, active or archived, loses it. Returns the assignments after the change.',
    responses: {
      200: {
        description: 'Channels, numbers and the active hubs after the change',
        content: { 'application/json': { schema: resolver(channelAssignmentsResponseSchema) } },
      },
      404: { description: 'No such hub' },
      409: { description: 'The hub is archived' },
      ...authErrors,
    },
  }),
  validator('json', assignChannelRequestSchema),
  async (c) => {
    const refused = refuseUnlessInstanceAdmin(c)
    if (refused) return refused
    const { channel, hubId = null } = c.req.valid('json')
    const { providerSetup, audit: auditService } = c.get('services')
    await providerSetup.setChannelHub(channel, hubId)
    await audit(auditService, 'channelAssigned', c.get('pubkey'), { channel, hubId }, undefined, null)
    return c.json(await providerSetup.channelAssignments())
  },
)

providerSetup.put('/number-assignments',
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Give a receiving number to a hub, or release it',
    description:
      'Instance administrators only (system:manage-hubs). A hub that only declared the number loses it; a number bought through ' +
      'a provider stays with the hub that bought it (409). Returns the assignments after the change.',
    responses: {
      200: {
        description: 'Channels, numbers and the active hubs after the change',
        content: { 'application/json': { schema: resolver(channelAssignmentsResponseSchema) } },
      },
      404: { description: 'No such hub' },
      409: { description: 'The number was bought for another hub, or the hub is archived' },
      ...authErrors,
    },
  }),
  validator('json', assignNumberRequestSchema),
  async (c) => {
    const refused = refuseUnlessInstanceAdmin(c)
    if (refused) return refused
    const { number, hubId = null } = c.req.valid('json')
    const { providerSetup, audit: auditService } = c.get('services')
    await providerSetup.setNumberHub(number, hubId)
    await audit(auditService, 'numberAssigned', c.get('pubkey'), { number, hubId }, undefined, null)
    return c.json(await providerSetup.channelAssignments())
  },
)

// ── Search Available Numbers ───────────────────────────────────────────────
providerSetup.post('/phone-numbers/search',
  requirePermission('telephony:manage-numbers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Search available phone numbers (rate limit: 5/min)',
    responses: {
      200: {
        description: 'Available phone numbers',
        content: { 'application/json': { schema: resolver(availableNumberListSchema) } },
      },
      429: { description: 'Rate limit exceeded' },
      ...authErrors,
    },
  }),
  validator('json', numberSearchQuerySchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const hubId = c.get('hubId')
    const body = c.req.valid('json')

    const limited = await checkRateLimit(services.rateLimits, `provider-search:${hubId ?? 'global'}:${pubkey}`, 5)
    if (limited) {
      return c.json({ error: 'Rate limit exceeded' }, 429)
    }

    try {
      const numbers = await services.providerSetup.searchNumbers(
        body.providerType,
        body,
        hubId,
      )
      return c.json({ numbers })
    } catch (err) {
      if (err instanceof ProviderApiError) {
        return providerErrorResponse(c, err)
      }
      throw err
    }
  },
)

// ── Provision Phone Number ─────────────────────────────────────────────────
providerSetup.post('/phone-numbers/provision',
  requirePermission('telephony:manage-numbers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Provision a phone number (rate limit: 1/min)',
    responses: {
      200: {
        description: 'Provisioned number',
        content: { 'application/json': { schema: resolver(ownedNumberSchema) } },
      },
      429: { description: 'Rate limit exceeded' },
      ...authErrors,
    },
  }),
  validator('json', numberProvisionRequestSchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const hubId = c.get('hubId')
    const body = c.req.valid('json')
    const target = resolveTargetHub(c, body.hubId, 'telephony:manage-numbers')
    if (!target.ok) return c.json({ error: target.error }, target.status)

    const limited = await checkRateLimit(services.rateLimits, `provider-provision:${hubId ?? 'global'}:${pubkey}`, 1)
    if (limited) {
      return c.json({ error: 'Rate limit exceeded' }, 429)
    }

    try {
      const number = await services.providerSetup.provisionNumber(
        body.providerType,
        body,
        target.hubId,
      )

      let webhookWarning: string | undefined
      if (body.autoConfigureWebhooks) {
        try {
          await services.providerSetup.configureWebhooks(
            body.providerType,
            number.id,
            { hubId: target.hubId ?? '' },
          )
        } catch (webhookErr) {
          webhookWarning = webhookErr instanceof Error ? webhookErr.message : 'Webhook configuration failed'
        }
      }

      return c.json({ ...number, webhookWarning })
    } catch (err) {
      if (err instanceof ProviderApiError) {
        return providerErrorResponse(c, err)
      }
      throw err
    }
  },
)

// ── Configure Webhooks ─────────────────────────────────────────────────────
providerSetup.post('/configure-webhooks',
  requirePermission('telephony:manage-providers'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Configure webhooks for a phone number',
    responses: {
      200: {
        description: 'Webhooks configured',
        content: { 'application/json': { schema: resolver(okResponseSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('json', ConfigureWebhooksRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')
    const target = resolveTargetHub(c, body.hubId, 'telephony:manage-providers')
    if (!target.ok) return c.json({ error: target.error }, target.status)

    try {
      await services.providerSetup.configureWebhooks(
        body.provider as Parameters<typeof services.providerSetup.configureWebhooks>[0],
        body.numberId,
        { enableSms: body.enableSms, hubId: target.hubId ?? '' },
      )
      return c.json({ ok: true })
    } catch (err) {
      if (err instanceof ProviderApiError) {
        return providerErrorResponse(c, err)
      }
      throw err
    }
  },
)

// ── Create SIP Trunk ───────────────────────────────────────────────────────
providerSetup.post('/create-sip-trunk',
  // Coarse gate only; which of the two applies depends on the provider, so the
  // handler holds the caller to the right one.
  requireAnyPermission('telephony:manage-providers', PLATFORM_TRUNK_PERMISSION),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Create a SIP trunk for a provider (the self-hosted PBX\'s needs system:manage-instance and no hub)',
    responses: {
      200: {
        description: 'SIP trunk configuration',
        content: {
          'application/json': {
            schema: resolver(sipTrunkConfigResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', createSipTrunkRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')

    try {
      if (body.provider === 'asterisk') {
        // Written to the PBX the deployment declared — so there is no hub and
        // no endpoint to supply.
        const refusal = refusePlatformTrunk(c, body.hubId)
        if (refusal) return refusal
      } else if (!permissionGranted(c.get('permissions'), 'telephony:manage-providers')) {
        return c.json({ error: 'Forbidden', required: 'telephony:manage-providers' }, 403)
      }
      const hubId = body.provider === 'asterisk'
        ? undefined
        : validateBodyHubAccess(c, body.hubId, 'telephony:manage-providers')
      const trunk = await services.providerSetup.createSipTrunk(
        body.provider as Parameters<typeof services.providerSetup.createSipTrunk>[0],
        {
          domain: body.domain,
          username: body.username,
          password: body.password,
          inboundMatch: body.inboundMatch,
        },
        hubId,
      )
      if (body.provider === 'asterisk') {
        // Who pointed every volunteer's ringing at which carrier. The carrier's
        // host is operational, not caller-identifying; its credentials never are.
        await audit(services.audit, 'sipTrunkProvisioned', c.get('pubkey'), {
          provider: body.provider,
          carrierHost: body.domain,
          registration: Boolean(body.username),
        }, { request: c.req.raw, hmacSecret: c.env.HMAC_SECRET }, null)
      }
      // Field by field: a carrier-issued password lives only on the PBX
      return c.json({
        sipProvider: trunk.sipProvider,
        sipUsername: trunk.sipUsername,
        trunkSid: trunk.trunkSid,
        connectionId: trunk.connectionId,
      })
    } catch (err) {
      if (err instanceof ProviderApiError) {
        return providerErrorResponse(c, err)
      }
      throw err
    }
  },
)

// ── Read SIP Trunk ─────────────────────────────────────────────────────────
// What the PBX holds, read back: so an operator can see the trunk they provisioned
// took, and whether the PBX can reach the carrier. Never carries the password.
providerSetup.get('/sip-trunk',
  // Coarse gate only, as for create-sip-trunk: the provider decides which applies.
  requireAnyPermission('telephony:view-providers', PLATFORM_TRUNK_PERMISSION),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Get the SIP trunk a provider holds, and whether the carrier is reachable (the self-hosted PBX\'s needs system:manage-instance and no hub)',
    responses: {
      200: {
        description: 'SIP trunk status',
        content: { 'application/json': { schema: resolver(sipTrunkStatusSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('query', sipTrunkStatusQuerySchema),
  async (c) => {
    const query = c.req.valid('query')
    const services = c.get('services')

    try {
      if (query.provider === 'asterisk') {
        const refusal = refusePlatformTrunk(c, query.hubId)
        if (refusal) return refusal
      } else if (!permissionGranted(c.get('permissions'), 'telephony:view-providers')) {
        return c.json({ error: 'Forbidden', required: 'telephony:view-providers' }, 403)
      }
      const hubId = query.provider === 'asterisk'
        ? undefined
        : validateBodyHubAccess(c, query.hubId, 'telephony:view-providers')
      return c.json(await services.providerSetup.getSipTrunkStatus(query.provider, hubId))
    } catch (err) {
      if (err instanceof ProviderApiError) {
        return providerErrorResponse(c, err)
      }
      throw err
    }
  },
)

// ── Signal Registration ────────────────────────────────────────────────────

function handleSignalError(err: unknown, c: Context<AppEnv>): Response {
  if (err instanceof SignalRegistrationError) {
    return c.json({ error: err.message }, err.statusCode as 400 | 404 | 409 | 410 | 502)
  }
  throw err
}

providerSetup.post('/signal/register',
  requirePermission('messaging:manage-signal'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Start Signal bridge registration (SMS or voice)',
    responses: {
      200: {
        description: 'Registration started',
        content: { 'application/json': { schema: resolver(signalRegistrationStateSchema) } },
      },
      502: { description: 'Bridge unreachable' },
      ...authErrors,
    },
  }),
  validator('json', signalRegisterRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')
    const target = resolveTargetHub(c, body.hubId, 'messaging:manage-signal')
    if (!target.ok) return c.json({ error: target.error }, target.status)
    const hubId = target.hubId

    if (!hubId) {
      return c.json({ error: 'hubId is required' }, 400)
    }

    try {
      const registration = await services.signalRegistration.startRegistration({
        bridgeUrl: body.bridgeUrl,
        phoneNumber: body.phoneNumber,
        method: body.method ?? 'sms',
        hubId,
        // Forward the dev-surface secret as presented, never a decision. The
        // service checks it against the host's own (lib/dev-surfaces.ts), which
        // refuses `production` before reading any secret at all — see
        // SignalRegistrationService.syntheticBridge (#1623).
        harnessSecret: c.req.header('X-Test-Secret'),
      })
      await audit(services.audit, 'signalRegistrationStarted', c.get('pubkey'), {
        numberLast4: body.phoneNumber.slice(-4),
        status: registration.status,
      }, undefined, hubId)
      return c.json(registration)
    } catch (err) {
      return handleSignalError(err, c)
    }
  },
)

providerSetup.get('/signal/status',
  requirePermission('messaging:manage-signal'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Get Signal registration status (optionally polls bridge)',
    responses: {
      200: {
        description: 'Registration status',
        content: { 'application/json': { schema: resolver(signalRegistrationStateSchema) } },
      },
      404: { description: 'No registration found' },
      ...authErrors,
    },
  }),
  async (c) => {
    const target = resolveTargetHub(c, c.req.query('hubId'), 'messaging:manage-signal')
    if (!target.ok) return c.json({ error: target.error }, target.status)
    const hubId = target.hubId
    const registrationId = c.req.query('registrationId')
    const services = c.get('services')

    try {
      if (registrationId) {
        const refusal = refuseForeignRecord(c, await services.signalRegistration.getRegistrationHubId(registrationId), 'messaging:manage-signal')
        if (refusal) return refusal
        const registration = await services.signalRegistration.checkStatus(
          registrationId,
          c.req.header('X-Test-Secret'),
        )
        return c.json(registration)
      }

      if (!hubId) {
        return c.json({ error: 'hubId or registrationId is required' }, 400)
      }

      const registration = await services.signalRegistration.getRegistrationForHub(hubId)
      if (!registration) {
        return c.json({ error: 'No registration found for this hub' }, 404)
      }
      return c.json(registration)
    } catch (err) {
      return handleSignalError(err, c)
    }
  },
)

providerSetup.post('/signal/verify',
  requirePermission('messaging:manage-signal'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Verify Signal registration code (voice flow)',
    responses: {
      200: {
        description: 'Verification result',
        content: { 'application/json': { schema: resolver(signalRegistrationStateSchema) } },
      },
      409: { description: 'Invalid state for verification' },
      ...authErrors,
    },
  }),
  validator('json', signalVerifyRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')
    const pubkey = c.get('pubkey')

    const limited = await checkRateLimit(services.rateLimits, `signal-verify:${pubkey}`, 5)
    if (limited) {
      return c.json({ error: 'Rate limit exceeded — max 5 verification attempts per minute' }, 429)
    }

    try {
      const refusal = refuseForeignRecord(c, await services.signalRegistration.getRegistrationHubId(body.registrationId), 'messaging:manage-signal')
      if (refusal) return refusal
      const registration = await services.signalRegistration.verifyCode({
        registrationId: body.registrationId,
        code: body.code,
        harnessSecret: c.req.header('X-Test-Secret'),
      })
      await audit(services.audit, 'signalRegistrationVerified', pubkey, {
        registrationId: body.registrationId,
        status: registration.status,
      }, undefined, registration.hubId)
      return c.json(registration)
    } catch (err) {
      return handleSignalError(err, c)
    }
  },
)

providerSetup.delete('/signal/unregister',
  requirePermission('messaging:manage-signal'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Unregister a Signal number (calls bridge + deletes DB record)',
    responses: {
      200: {
        description: 'Unregistered',
        content: { 'application/json': { schema: resolver(okResponseSchema) } },
      },
      404: { description: 'Registration not found' },
      ...authErrors,
    },
  }),
  async (c) => {
    // Accept registrationId from JSON body OR query param (DELETE may not carry a body)
    const registrationId = c.req.query('registrationId')
      ?? (await c.req.json().then((b: Record<string, unknown>) => b.registrationId as string | undefined).catch(() => undefined))

    const services = c.get('services')

    if (!registrationId) {
      return c.json({ error: 'registrationId is required' }, 400)
    }

    try {
      const refusal = refuseForeignRecord(c, await services.signalRegistration.getRegistrationHubId(registrationId), 'messaging:manage-signal')
      if (refusal) return refusal
      await services.signalRegistration.unregister(registrationId, c.req.header('X-Test-Secret'))
      return c.json({ ok: true })
    } catch (err) {
      return handleSignalError(err, c)
    }
  },
)

providerSetup.get('/signal/account',
  requirePermission('messaging:manage-signal'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Get Signal account info from bridge',
    responses: {
      200: {
        description: 'Account info',
        content: { 'application/json': { schema: resolver(z.record(z.string(), z.unknown())) } },
      },
      404: { description: 'Registration not found' },
      ...authErrors,
    },
  }),
  async (c) => {
    const registrationId = c.req.query('registrationId')
    const services = c.get('services')

    if (!registrationId) {
      return c.json({ error: 'registrationId query param required' }, 400)
    }

    try {
      const refusal = refuseForeignRecord(c, await services.signalRegistration.getRegistrationHubId(registrationId), 'messaging:manage-signal')
      if (refusal) return refusal
      const info = await services.signalRegistration.getAccountInfo(registrationId, c.req.header('X-Test-Secret'))
      return c.json(info)
    } catch (err) {
      return handleSignalError(err, c)
    }
  },
)

// ── A2P Registration ───────────────────────────────────────────────────────

const A2pBrandRequestSchema = z.object({
  providerType: z.string().optional().default('twilio'),
  brandInfo: z.object({
    entityType: z.string(),
    companyName: z.string(),
    ein: z.string(),
    phone: z.string(),
    street: z.string(),
    city: z.string(),
    state: z.string(),
    postalCode: z.string(),
    country: z.string(),
    email: z.string(),
    website: z.string().optional(),
    vertical: z.string().optional(),
  }),
  hubId: z.string().optional(),
})

const A2pCampaignRequestSchema = z.object({
  registrationId: z.string(),
  campaignInfo: z.object({
    useCase: z.string(),
    description: z.string(),
    helpMessage: z.string(),
    optinMessage: z.string(),
    optoutMessage: z.string(),
    sampleMessages: z.array(z.string()),
    embeddedLink: z.boolean().optional(),
    embeddedPhone: z.boolean().optional(),
    subscriberOptin: z.boolean().optional(),
    subscriberOptout: z.boolean().optional(),
    subscriberHelp: z.boolean().optional(),
  }),
  hubId: z.string().optional(),
})

const A2pSkipRequestSchema = z.object({
  providerType: z.string().optional().default('twilio'),
  hubId: z.string().optional(),
})

function handleA2pError(err: unknown, c: Context<AppEnv>): Response {
  if (err instanceof A2pRegistrationError) {
    return c.json({ error: err.message }, err.statusCode as 400 | 404 | 409)
  }
  throw err
}

providerSetup.post('/a2p/brand',
  requirePermission('telephony:manage-a2p'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Submit A2P brand registration',
    responses: {
      200: {
        description: 'Brand submitted',
        content: { 'application/json': { schema: resolver(a2pRegistrationStateSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('json', A2pBrandRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')
    const target = resolveTargetHub(c, body.hubId, 'telephony:manage-a2p')
    if (!target.ok) return c.json({ error: target.error }, target.status)
    const hubId = target.hubId

    if (!hubId) {
      return c.json({ error: 'hubId is required' }, 400)
    }

    try {
      const registration = await services.a2pRegistration.submitBrand(
        body.providerType ?? 'twilio',
        body.brandInfo as Parameters<typeof services.a2pRegistration.submitBrand>[1],
        hubId,
      )
      return c.json(registration)
    } catch (err) {
      return handleA2pError(err, c)
    }
  },
)

providerSetup.post('/a2p/campaign',
  requirePermission('telephony:manage-a2p'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Submit A2P campaign registration (brand must be approved first)',
    responses: {
      200: {
        description: 'Campaign submitted',
        content: { 'application/json': { schema: resolver(a2pRegistrationStateSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('json', A2pCampaignRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')

    try {
      const refusal = refuseForeignRecord(c, await services.a2pRegistration.getRegistrationHubId(body.registrationId), 'telephony:manage-a2p')
      if (refusal) return refusal
      const registration = await services.a2pRegistration.submitCampaign(
        body.registrationId,
        body.campaignInfo as Parameters<typeof services.a2pRegistration.submitCampaign>[1],
      )
      return c.json(registration)
    } catch (err) {
      return handleA2pError(err, c)
    }
  },
)

providerSetup.get('/a2p/status',
  requirePermission('telephony:manage-a2p'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Get A2P registration status (optionally polls provider)',
    responses: {
      200: {
        description: 'A2P registration status',
        content: { 'application/json': { schema: resolver(a2pRegistrationStateSchema) } },
      },
      404: { description: 'No registration found' },
      ...authErrors,
    },
  }),
  async (c) => {
    const target = resolveTargetHub(c, c.req.query('hubId'), 'telephony:manage-a2p')
    if (!target.ok) return c.json({ error: target.error }, target.status)
    const hubId = target.hubId
    const registrationId = c.req.query('registrationId')
    const services = c.get('services')

    try {
      if (registrationId) {
        const refusal = refuseForeignRecord(c, await services.a2pRegistration.getRegistrationHubId(registrationId), 'telephony:manage-a2p')
        if (refusal) return refusal
        const registration = await services.a2pRegistration.checkStatus(registrationId)
        return c.json(registration)
      }

      if (!hubId) {
        return c.json({ error: 'hubId or registrationId is required' }, 400)
      }

      const row = await services.a2pRegistration.getRegistrationForHub(hubId)
      if (!row) {
        return c.json({ error: 'No A2P registration found for this hub' }, 404)
      }

      // Convert raw row to public format via checkStatus (no-op polling for non-pending)
      const registration = await services.a2pRegistration.checkStatus(row.id)
      return c.json(registration)
    } catch (err) {
      return handleA2pError(err, c)
    }
  },
)

providerSetup.post('/a2p/skip',
  requirePermission('telephony:manage-a2p'),
  describeRoute({
    tags: ['Provider Setup'],
    summary: 'Skip A2P registration (mark as not required for this hub)',
    responses: {
      200: {
        description: 'A2P marked as skipped',
        content: { 'application/json': { schema: resolver(a2pRegistrationStateSchema) } },
      },
      ...authErrors,
    },
  }),
  validator('json', A2pSkipRequestSchema),
  async (c) => {
    const body = c.req.valid('json')
    const services = c.get('services')
    const target = resolveTargetHub(c, body.hubId, 'telephony:manage-a2p')
    if (!target.ok) return c.json({ error: target.error }, target.status)
    const hubId = target.hubId

    if (!hubId) {
      return c.json({ error: 'hubId is required' }, 400)
    }

    try {
      const registration = await services.a2pRegistration.skip(hubId, body.providerType ?? 'twilio')
      return c.json(registration)
    } catch (err) {
      return handleA2pError(err, c)
    }
  },
)

export default providerSetup
