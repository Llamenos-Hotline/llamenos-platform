import { safeFetch } from '../lib/safe-fetch'
import { Hono } from 'hono'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import type { MessagingConfig } from '@shared/types'
import type { Services } from '../services'
import type { SetupQuickSettings } from '@protocol/schemas/settings'
import { requirePermission } from '../middleware/permission-guard'
import { audit } from '../services/audit'
import { redactMessagingConfig } from '../services/messaging-secrets'
import { validateExternalUrlWithDns } from '../lib/ssrf-guard'
import { setupProgressBodySchema, setupCompleteBodySchema, SETUP_STEP_IDS } from '@protocol/schemas/settings'
import type { SetupStateResponse } from '@protocol/schemas/setup'
import { deriveSetupProgress } from '../services/setup-state'
import {
  setupStateResponseSchema,
  connectionTestResponseSchema,
  testSignalBodySchema,
  testWhatsAppBodySchema,
  signalRegisterBodySchema,
  signalVerifyBodySchema,
  signalUnregisterBodySchema,
  signalRegistrationResponseSchema,
  signalAccountInfoResponseSchema,
} from '@protocol/schemas/setup'
import { authErrors } from '../openapi/helpers'
import {
  startRegistration,
  verifyRegistration,
  unregisterNumber,
  getAccountInfo,
} from '../messaging/signal/registration'
import { normalizeE164 } from '../lib/phone-number'
import { createLogger } from '../lib/logger'

const logger = createLogger('routes.setup')

const setup = new Hono<AppEnv>()

/** URL slug for a hub named `name`; a name with no latin letters or digits still gets one. */
function slugFromName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'hotline'
}

/**
 * Put the wizard's quick settings in force. Call-handling values belong to the
 * hub the wizard founded; conversation limits, the first-contact reply and the
 * report categories are instance-wide. A group the admin was never asked for
 * (its channel was not selected) is absent and left as it is.
 *
 * Each group put in force is audited as the route that normally writes it audits
 * it (`callSettingsUpdated` on the hub, `messagingConfigUpdated` through
 * `redactMessagingConfig`), so the trail shows what setup changed.
 */
async function applyQuickSettings(
  services: Services,
  quick: SetupQuickSettings,
  hubId: string | undefined,
  pubkey: string,
): Promise<void> {
  const { queueTimeoutSeconds, voicemailMaxSeconds, inactivityTimeout, maxConcurrentPerUser, autoResponse, reportCategories } = quick

  if (hubId && (queueTimeoutSeconds !== undefined || voicemailMaxSeconds !== undefined)) {
    const callPatch = {
      ...(queueTimeoutSeconds !== undefined ? { queueTimeoutSeconds } : {}),
      ...(voicemailMaxSeconds !== undefined ? { voicemailMaxSeconds } : {}),
    }
    await services.callSettings.updateCallSettings(callPatch, hubId)
    await audit(services.audit, 'callSettingsUpdated', pubkey, callPatch, undefined, hubId)
  }

  if (inactivityTimeout !== undefined || maxConcurrentPerUser !== undefined || autoResponse !== undefined) {
    const current = await services.messagingConfig.getMessagingConfig()
    const patch: Partial<MessagingConfig> = {}
    if (inactivityTimeout !== undefined) patch.inactivityTimeout = inactivityTimeout
    if (maxConcurrentPerUser !== undefined) patch.maxConcurrentPerUser = maxConcurrentPerUser
    if (autoResponse !== undefined) {
      // Every channel already set up answers a first contact with this reply.
      if (current.sms) patch.sms = { ...current.sms, autoResponse }
      if (current.whatsapp) patch.whatsapp = { ...current.whatsapp, autoResponse }
      if (current.signal) patch.signal = { ...current.signal, autoResponse }
      if (current.rcs) patch.rcs = { ...current.rcs, autoResponse }
      if (current.telegram) patch.telegram = { ...current.telegram, autoResponse }
    }
    await services.messagingConfig.updateMessagingConfig(patch)
    await audit(
      services.audit,
      'messagingConfigUpdated',
      pubkey,
      redactMessagingConfig(patch as Record<string, unknown>),
      undefined,
      null,
    )
  }

  if (reportCategories !== undefined) {
    await services.reportTypes.updateReportCategories({ categories: reportCategories })
  }
}

/**
 * Setup holds authority only while it is in progress: until it is complete AND
 * has founded a hub (a development deployment starts out marked complete with no
 * hub yet, and its wizard must still run). After that the wizard has nothing to
 * keep and nothing to resume.
 */
/** What an admin is told once setup is over: every step is behind them. */
const SETUP_OVER: SetupStateResponse = {
  setupCompleted: true,
  completedSteps: [...SETUP_STEP_IDS],
  nextStep: SETUP_STEP_IDS[SETUP_STEP_IDS.length - 1],
}

async function setupIsOver(services: Services): Promise<boolean> {
  const { setupCompleted } = await services.setupState.getDeployment()
  if (!setupCompleted) return false
  const { hubs } = await services.hubs.getHubs()
  return hubs.length > 0
}

/**
 * Where `pubkey`'s admin is in the wizard: their own saved answers, and the
 * steps those answers and the deployment's settings put in place. Derived on
 * every read, never stored.
 */
async function progressOf(services: Services, pubkey: string): Promise<SetupStateResponse> {
  if (await setupIsOver(services)) return SETUP_OVER
  const { setupCompleted } = await services.setupState.getDeployment()
  const [draft, telephony, messaging] = await Promise.all([
    services.setupState.getDraft(pubkey),
    services.providerConfig.getTelephonyProvider(),
    services.messagingConfig.getMessagingConfig(),
  ])
  const progress = deriveSetupProgress(draft, {
    telephony: telephony !== null,
    whatsapp: !!messaging.whatsapp,
    signal: !!messaging.signal,
  })
  return { setupCompleted, ...(draft ? { draft } : {}), ...progress }
}

// Get the calling admin's own setup progress (admin only — gated for defense-in-depth)
setup.get('/state', requirePermission('settings:manage-setup'),
  describeRoute({
    tags: ['Setup'],
    summary: 'Get the calling admin\'s setup wizard progress',
    description: 'Progress is per admin: it holds the answers THIS admin saved and where they are, derived from those answers and the settings the deployment holds. Another admin\'s progress is never visible here.',
    responses: {
      200: {
        description: 'The calling admin\'s setup progress',
        content: {
          'application/json': {
            schema: resolver(setupStateResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    return c.json(await progressOf(c.get('services'), c.get('pubkey')))
  })

// Save the calling admin's own wizard answers (admin only)
setup.put('/state', requirePermission('settings:manage-setup'),
  describeRoute({
    tags: ['Setup'],
    summary: 'Save the calling admin\'s setup wizard answers',
    description: 'Replaces the answers THIS admin has saved; no other admin\'s are touched. Refused once setup is complete.',
    responses: {
      200: {
        description: 'The calling admin\'s setup progress after the save',
        content: {
          'application/json': {
            schema: resolver(setupStateResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', setupProgressBodySchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const { draft } = c.req.valid('json')
    const services = c.get('services')
    if (await setupIsOver(services)) {
      return c.json({ error: 'Setup is already complete: there is no wizard progress to save' }, 409)
    }
    await services.setupState.saveDraft(pubkey, draft)
    await audit(services.audit, 'setupStateUpdated', pubkey, {}, undefined, null)
    return c.json(await progressOf(services, pubkey))
  })

// Complete setup (admin only) — also creates default hub if none exists
setup.post('/complete', requirePermission('settings:manage-setup'),
  describeRoute({
    tags: ['Setup'],
    summary: 'Complete setup wizard',
    responses: {
      200: {
        description: 'Setup completed',
        content: {
          'application/json': {
            schema: resolver(setupStateResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', setupCompleteBodySchema),
  async (c) => {
    const pubkey = c.get('pubkey')
    const services = c.get('services')
    const { timezone, hub: founded, hotlineName: named, settings: quick, channels } = c.req.valid('json')

    // Create default hub if none exists. Deliberately NOT caught here: if hub
    // creation or admin-role assignment fails, the request must fail too —
    // `setupCompleted` is never written, so the operator lands back on the
    // wizard instead of an empty dashboard with zero hubs and no error.
    // (Issue #1150: this used to swallow the error and mark setup complete
    // anyway.)
    const { hubs } = await services.hubs.getHubs()
    const state = await services.setupState.getDeployment()
    // The answers below name the instance and change settings that other
    // permissions guard (calls, messaging, reports, which channels exist). Setup holds that authority
    // only while it is in progress, i.e. until it is complete AND has founded a
    // hub (a development deployment starts out marked complete with no hub yet,
    // and its wizard must still be able to name it). After that the name and
    // settings change where they live, by whoever holds that setting's
    // permission. A bare re-completion stays harmless and idempotent.
    if (
      (named !== undefined || quick !== undefined || channels !== undefined) &&
      hubs.length > 0 &&
      state.setupCompleted
    ) {
      return c.json({
        error: 'Setup is already complete: rename the hotline and change its settings where they live, not by completing setup again',
      }, 409)
    }

    // The hub the call settings belong to is the one setup founds. An attempt
    // can found it and then fail (a setting that cannot be stored), and the
    // retry carries a hub id of its own: a client that reloaded mints a fresh
    // one. So that hub is the one the server recorded when founding it — never
    // the id the request names, and never "the only hub", since a user may sit
    // in several. A retry puts the settings in force there instead of losing
    // them with the failed attempt. Hubs that predate setup (it founded none)
    // have no founded hub: their call settings are each hub's own to change.
    let quickSettingsHubId = state.foundingHubId && hubs.some((h) => h.id === state.foundingHubId)
      ? state.foundingHubId
      : undefined
    if (hubs.length === 0) {
      // The setup admin founds the hub as its admin, and must be a READER of it
      // from the first message (#1034, operator ruling 2026-11-05): their own
      // registered device key is what inbound messages, notes and reports are
      // sealed to (`readersFor(hub, 'admin')`). A founder with no registered
      // device would leave the hub with an empty admin reader set, and every
      // inbound message to it refused. Refused here instead, where the person
      // who can fix it is looking: the desktop wizard registers this device
      // before it calls this route, so only a client that skipped that lands here.
      const founderReaders = await services.identity.getHpkeRecipients(pubkey)
      if (founderReaders.length === 0) {
        return c.json({
          error: 'Register this device (POST /api/devices/register with its X25519 encryption key) before completing setup: ' +
            "the hub's first admin must be able to read what the hub receives",
        }, 409)
      }
      if (!founded) {
        return c.json({
          error: "Completing setup founds the first hub: send its id and the setup admin's signed genesis for it (`hub`)",
          code: 'chain_genesis',
        }, 400)
      }
      // What the admin typed names the hub; the deployment's HOTLINE_NAME is
      // only the default for a client that named nothing.
      const hotlineName = named ?? (c.env.HOTLINE_NAME || 'Hotline')
      // The default hub answers the hotline number — the one routing matches an
      // incoming call against (`hub_numbers`). It is the number of the
      // provider the platform's calls actually go through, in the precedence
      // `getTelephonyFromService` builds that provider from: the configuration
      // the wizard's provider step saved, else the TWILIO_* env vars. Reading
      // only the env var left a wizard-configured deployment's hub with no
      // number, and every call to it routed to no hub (#2460).
      const platformProvider = await services.providerConfig.getTelephonyProvider()
      const configuredNumber = (platformProvider ? platformProvider.phoneNumber : c.env.TWILIO_PHONE_NUMBER) || ''
      // A number that cannot be read as one would fail the whole hub creation;
      // the hub is created without it and the admin declares it (PUT
      // /provider-setup/numbers). Say so — a hub with no number answers no calls.
      const hotlineNumber = configuredNumber ? normalizeE164(configuredNumber) ?? '' : ''
      if (configuredNumber && !hotlineNumber) {
        logger.error('The configured hotline number cannot be read as a telephone number — the default hub has none and answers no calls until one is declared')
      }
      const defaultHub = {
        // Minted by the client: the founder's genesis names it (#2963).
        id: founded.id,
        name: hotlineName,
        slug: slugFromName(hotlineName),
        status: 'active' as const,
        phoneNumber: hotlineNumber,
        description: '',
        timezone,
        createdBy: pubkey,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      // The setup admin founds the default hub as a genuine HUB admin,
      // atomically (#2126): the role the catalog designates for a founder by
      // permission (`hubFounderRoleIds`), never a role id. Their instance-wide
      // authority is their global role; inside the hub they hold exactly what
      // any hub admin holds, which is what makes them its reader (D1).
      // Recorded before the hub is created, so a hub this founds never exists
      // without the record a retry finds it by. A record whose hub was never
      // created names no hub and is replaced by the next founding.
      await services.setupState.recordFoundingHub(defaultHub.id)
      // The setup admin is the instance's authority: the configured number is the platform's.
      await services.hubs.createHub(defaultHub, { pubkey, genesis: founded.genesis, numberScope: 'platform' })
      quickSettingsHubId = defaultHub.id
    }

    if (quick) await applyQuickSettings(services, quick, quickSettingsHubId, pubkey)

    // The wizard is done: every admin's answers are spent with it.
    await services.setupState.completeSetup({
      hotlineName: named,
      ...(channels ? { reportsEnabled: channels.includes('reports') } : {}),
    })
    await audit(services.audit, 'setupCompleted', pubkey, {}, undefined, null)
    return c.json(SETUP_OVER)
  })

// Test Signal bridge connection
setup.post('/test/signal', requirePermission('settings:manage-messaging'),
  describeRoute({
    tags: ['Setup'],
    summary: 'Test Signal bridge connection',
    responses: {
      200: {
        description: 'Connection test result',
        content: {
          'application/json': {
            schema: resolver(connectionTestResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', testSignalBodySchema),
  async (c) => {
    const body = c.req.valid('json')

    const bridgeError = await validateExternalUrlWithDns(body.bridgeUrl, 'Bridge URL')
    if (bridgeError) {
      return c.json({ ok: false, error: bridgeError }, 400)
    }

    try {
      const headers: Record<string, string> = {}
      if (body.bridgeApiKey) headers['Authorization'] = `Bearer ${body.bridgeApiKey}`

      const res = await safeFetch(`${body.bridgeUrl}/v1/about`, {
        headers,
        timeoutMs: 10_000,
      })

      if (res.ok) {
        return c.json({ ok: true })
      }
      return c.json({ ok: false, error: `Bridge returned ${res.status}` }, 400)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection failed'
      return c.json({ ok: false, error: message }, 400)
    }
  })

// Test WhatsApp connection (direct Meta API)
setup.post('/test/whatsapp', requirePermission('settings:manage-messaging'),
  describeRoute({
    tags: ['Setup'],
    summary: 'Test WhatsApp API connection',
    responses: {
      200: {
        description: 'Connection test result',
        content: {
          'application/json': {
            schema: resolver(connectionTestResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', testWhatsAppBodySchema),
  async (c) => {
    const body = c.req.valid('json')

    try {
      const res = await safeFetch(
        `https://graph.facebook.com/v18.0/${encodeURIComponent(body.phoneNumberId)}`,
        {
          headers: { 'Authorization': `Bearer ${body.accessToken}` },
        }
      )

      if (res.ok) {
        return c.json({ ok: true })
      }
      return c.json({ ok: false, error: `WhatsApp API returned ${res.status}` }, 400)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection failed'
      return c.json({ ok: false, error: message }, 400)
    }
  })

// --- Signal Registration ---

// Start Signal registration (request verification code)
setup.post('/signal/register', requirePermission('settings:manage-messaging'),
  describeRoute({
    tags: ['Setup', 'Signal'],
    summary: 'Start Signal number registration',
    description: 'Initiates Signal registration via the bridge. Signal will send a verification code via SMS or voice call.',
    responses: {
      200: {
        description: 'Registration state',
        content: {
          'application/json': {
            schema: resolver(signalRegistrationResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', signalRegisterBodySchema),
  async (c) => {
    const body = c.req.valid('json')

    const bridgeError = await validateExternalUrlWithDns(body.bridgeUrl, 'Bridge URL')
    if (bridgeError) {
      return c.json({ step: 'failed' as const, error: bridgeError }, 400)
    }

    const result = await startRegistration({
      bridgeUrl: body.bridgeUrl,
      bridgeApiKey: body.bridgeApiKey,
      phoneNumber: body.phoneNumber,
      useVoice: body.useVoice,
      captcha: body.captcha,
    })

    const services = c.get('services')
    await audit(services.audit, 'signalRegistrationStarted', c.get('user').pubkey, {
      numberLast4: body.phoneNumber.slice(-4),
      step: result.step,
    }, undefined, null)

    return c.json(result)
  })

// Verify Signal registration code
setup.post('/signal/verify', requirePermission('settings:manage-messaging'),
  describeRoute({
    tags: ['Setup', 'Signal'],
    summary: 'Verify Signal registration code',
    description: 'Completes Signal registration by verifying the code received via SMS or voice call.',
    responses: {
      200: {
        description: 'Verification result',
        content: {
          'application/json': {
            schema: resolver(signalRegistrationResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', signalVerifyBodySchema),
  async (c) => {
    const body = c.req.valid('json')

    const bridgeError = await validateExternalUrlWithDns(body.bridgeUrl, 'Bridge URL')
    if (bridgeError) {
      return c.json({ step: 'failed' as const, error: bridgeError }, 400)
    }

    const result = await verifyRegistration({
      bridgeUrl: body.bridgeUrl,
      bridgeApiKey: body.bridgeApiKey,
      phoneNumber: body.phoneNumber,
      verificationCode: body.verificationCode,
    })

    const services = c.get('services')
    await audit(services.audit, 'signalRegistrationVerified', c.get('user').pubkey, {
      numberLast4: body.phoneNumber.slice(-4),
      step: result.step,
    }, undefined, null)

    return c.json(result)
  })

// Unregister Signal number
setup.post('/signal/unregister', requirePermission('settings:manage-messaging'),
  describeRoute({
    tags: ['Setup', 'Signal'],
    summary: 'Unregister Signal number',
    description: 'Unregisters the phone number from Signal. Use when decommissioning a number.',
    responses: {
      200: {
        description: 'Unregistration result',
        content: {
          'application/json': {
            schema: resolver(connectionTestResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  validator('json', signalUnregisterBodySchema),
  async (c) => {
    const body = c.req.valid('json')

    const bridgeError = await validateExternalUrlWithDns(body.bridgeUrl, 'Bridge URL')
    if (bridgeError) {
      return c.json({ ok: false, error: bridgeError }, 400)
    }

    const result = await unregisterNumber({
      bridgeUrl: body.bridgeUrl,
      bridgeApiKey: body.bridgeApiKey,
      webhookSecret: '',
      registeredNumber: body.registeredNumber,
    })

    const services = c.get('services')
    await audit(services.audit, 'signalNumberUnregistered', c.get('user').pubkey, {
      numberLast4: body.registeredNumber.slice(-4),
      success: result.success,
    }, undefined, null)

    return c.json({ ok: result.success, error: result.error })
  })

// Get Signal account info
setup.get('/signal/account', requirePermission('settings:manage-messaging'),
  describeRoute({
    tags: ['Setup', 'Signal'],
    summary: 'Get Signal account information',
    description: 'Returns registration status, UUID, and linked devices for the configured Signal number.',
    responses: {
      200: {
        description: 'Account information',
        content: {
          'application/json': {
            schema: resolver(signalAccountInfoResponseSchema),
          },
        },
      },
      ...authErrors,
    },
  }),
  async (c) => {
    const services = c.get('services')
    const config = await services.messagingConfig.getMessagingConfig()

    if (!config?.signal) {
      return c.json({
        registered: false,
        number: '',
        error: 'Signal is not configured',
      })
    }

    const info = await getAccountInfo(config.signal)
    return c.json(info)
  })

export default setup
