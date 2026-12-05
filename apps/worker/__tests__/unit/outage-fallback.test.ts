/**
 * #2170 — what a caller hears while the origin cannot answer.
 *
 * Nothing used to be registered on a number but `VoiceUrl` and its status
 * callback, so any outage of the single origin — a deploy restart, a database
 * outage, a flood — made the provider say its own generic error and hang up.
 *
 * Three things have to hold, and each is a different way for the fallback to be
 * worth nothing:
 *   1. every provisioned number carries a fallback URL, on a host other than the
 *      origin (a fallback on the host that is down answers nobody);
 *   2. the document that URL serves plays the hub's prompt in each enabled
 *      language it can speak;
 *   3. that document is static and secret-free — nothing in it leads back to the
 *      origin, and it holds nothing a caller or an operator needs kept.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getPrompt } from '@shared/voice-prompts'
import { LANGUAGE_CODES } from '@shared/languages'

vi.mock('@worker/lib/safe-fetch', () => ({ safeFetch: vi.fn() }))

import { safeFetch } from '@worker/lib/safe-fetch'
import { ProviderSetup, getProviderCapability, registerAllProviders } from '@worker/services/provider-setup'
import {
  buildOutageDocument,
  outageDocumentFileName,
  outageLanguages,
  OUTAGE_DOCUMENT_PROVIDERS,
} from '@worker/telephony/outage-document'
import { buildFallbackUrl, fallbackOrigin, isExportableScope } from '@worker/lib/outage-fallback'
import { getIvrVoiceCatalogForProvider } from '@worker/telephony/ivr-voice-catalogs'
import { telephonyProviderTypeSchema } from '@protocol/schemas/settings'
import { fixtureCredential } from '../helpers/fixture-credential'

const ORIGIN = 'https://hotline.example.org'
const FALLBACK = 'https://fallback.example.org'
const HUB = '9f2c1b64-0000-4000-8000-000000002170'

/** Credentials each provider's `configureWebhooks` reads — none of them the suites' "test credentials" shortcut. */
const CREDENTIALS = {
  twilio: { accountSid: fixtureCredential('ACreal'), authToken: fixtureCredential('twilio-token') },
  signalwire: { projectId: fixtureCredential('sw-project'), apiToken: fixtureCredential('sw-token'), spaceUrl: 'space2170.signalwire.com' },
  vonage: { apiKey: fixtureCredential('vonage-key'), apiSecret: fixtureCredential('vonage-secret') },
  plivo: { authId: fixtureCredential('MAREAL'), authToken: fixtureCredential('plivo-token') },
  telnyx: { apiKey: fixtureCredential('telnyx-key') },
  bandwidth: {
    accountId: fixtureCredential('bw-account'),
    username: fixtureCredential('bw-user'),
    password: fixtureCredential('bw-password'),
    applicationId: fixtureCredential('bw-app'),
  },
} as const

const HOSTED = Object.keys(CREDENTIALS) as (keyof typeof CREDENTIALS)[]

/** Provision a number through the real `ProviderSetup` + the real provider, and return what reached the provider's API. */
async function provision(provider: keyof typeof CREDENTIALS, fallbackBase: string | undefined): Promise<string> {
  const requests: string[] = []
  vi.mocked(safeFetch).mockReset()
  vi.mocked(safeFetch).mockImplementation(async (_url, init) => {
    requests.push(String((init as RequestInit | undefined)?.body ?? ''))
    return Response.json({ id: 'app-1', app_id: 'app-1', data: { id: 'app-1' } })
  })
  const setup = new ProviderSetup({} as never, 'secret', ORIGIN, fallbackBase)
  const impl = getProviderCapability(provider)!
  vi.spyOn(setup as unknown as { resolveProvider: () => Promise<unknown> }, 'resolveProvider').mockResolvedValue({
    impl,
    creds: CREDENTIALS[provider],
  })
  await setup.configureWebhooks(provider, '+15551112170', { hubId: HUB })
  return requests.join('\n')
}

beforeEach(() => registerAllProviders())

describe('every provisioned number has a fallback URL on a host other than the origin', () => {
  it.each(HOSTED)('%s', async (provider) => {
    const sent = await provision(provider, FALLBACK)
    const fileName = outageDocumentFileName(provider)!
    const expected = `${FALLBACK}/outage/${HUB}/${fileName}`

    // The provider is handed it — as the field it names for it.
    expect(decodeURIComponent(sent)).toContain(expected)
    expect(new URL(expected).hostname).not.toBe(new URL(ORIGIN).hostname)
  })

  it.each(HOSTED)('%s sends the fallback in its own field, beside the primary URL', async (provider) => {
    const sent = decodeURIComponent(await provision(provider, FALLBACK))
    const field = {
      twilio: 'VoiceFallbackUrl=',
      signalwire: '"call_fallback_url":"',
      vonage: '"fallback_answer_url":{"address":"',
      plivo: '"fallback_answer_url":"',
      telnyx: '"voice_fallback_url":"',
      bandwidth: '<CallInitiatedFallbackUrl>',
    }[provider]
    expect(sent).toContain(`${field}${FALLBACK}/outage/${HUB}/`)
    expect(sent).toContain(`${ORIGIN}/api/telephony/incoming`)
  })

  it.each(HOSTED)('%s is told to POST to it, so the caller\'s number never lands in a query string', async (provider) => {
    const sent = decodeURIComponent(await provision(provider, FALLBACK))
    expect(sent).not.toMatch(/fallback[a-z_]*method[^,<&]*get/i)
    const explicit = {
      twilio: 'VoiceFallbackMethod=POST',
      signalwire: undefined, // the provider's default is POST
      vonage: `"fallback_answer_url":{"address":"${FALLBACK}/outage/${HUB}/answer.json","http_method":"POST"}`,
      plivo: '"fallback_method":"POST"',
      telnyx: '"voice_method":"post"',
      bandwidth: '<CallInitiatedFallbackMethod>POST</CallInitiatedFallbackMethod>',
    }[provider]
    if (explicit) expect(sent).toContain(explicit)
  })

  it.each(HOSTED)('%s registers no fallback when none is configured', async (provider) => {
    expect(await provision(provider, undefined)).not.toMatch(/fallback/i)
  })

  it('knows a document for exactly the providers that have a webhook to fall back from', () => {
    expect([...OUTAGE_DOCUMENT_PROVIDERS].sort()).toEqual([...HOSTED].sort())
    for (const provider of telephonyProviderTypeSchema.options) {
      expect(buildFallbackUrl(FALLBACK, HUB, provider) === null, provider).toBe(!HOSTED.includes(provider as never))
    }
  })
})

describe('FALLBACK_BASE_URL', () => {
  it('is absent by default, an https origin when set, and never the webhook host', () => {
    expect(fallbackOrigin({ DOMAIN: 'hotline.example.org' })).toBeUndefined()
    expect(fallbackOrigin({ FALLBACK_BASE_URL: 'https://fallback.example.org/', DOMAIN: 'hotline.example.org' })).toBe(FALLBACK)
    expect(() => fallbackOrigin({ FALLBACK_BASE_URL: 'http://fallback.example.org', DOMAIN: 'hotline.example.org' })).toThrow(/https/)
    expect(() => fallbackOrigin({ FALLBACK_BASE_URL: 'fallback.example.org', DOMAIN: 'hotline.example.org' })).toThrow(/https/)
    expect(() => fallbackOrigin({ FALLBACK_BASE_URL: 'https://hotline.example.org', DOMAIN: 'hotline.example.org' })).toThrow(/different host/)
    expect(() => fallbackOrigin({ FALLBACK_BASE_URL: 'https://api.example.org', WEBHOOK_BASE_URL: 'https://api.example.org/x' })).toThrow(/different host/)
  })

  it('exports only ids that cannot climb out of the directory', () => {
    expect(isExportableScope(HUB)).toBe(true)
    expect(isExportableScope('_platform')).toBe(true)
    for (const bad of ['', '..', 'a/b', 'a\\b', '../x', 'a b', 'x\0y']) expect(isExportableScope(bad), bad).toBe(false)
    expect(buildFallbackUrl(FALLBACK, '../etc', 'twilio')).toBeNull()
  })
})

describe('the outage document', () => {
  it.each(HOSTED)('%s plays the unavailable prompt in each enabled language it can speak, then ends the call', (provider) => {
    const langs = ['en', 'es']
    const doc = buildOutageDocument(provider, langs)!
    for (const lang of langs) {
      const text = getPrompt('unavailableMessage', lang)
      expect(text.length).toBeGreaterThan(0)
      // XML escapes apostrophes; the NCCO is JSON.
      const rendered = doc.contentType === 'application/json' ? doc.body : doc.body.replace(/&apos;/g, "'").replace(/&amp;/g, '&')
      expect(rendered, `${provider}/${lang}`).toContain(
        doc.contentType === 'application/json' ? JSON.stringify(text).slice(1, -1) : text,
      )
    }
    if (doc.contentType === 'application/json') {
      const ncco = JSON.parse(doc.body) as Array<{ action: string }>
      expect(ncco.map((a) => a.action)).toEqual(['talk', 'talk'])
    } else {
      expect(doc.body).toMatch(/<Hangup\/><\/Response>$/)
    }
  })

  it.each(HOSTED)('%s holds nothing that leads back to the origin, and no caller or credential', (provider) => {
    const body = buildOutageDocument(provider, [...LANGUAGE_CODES])!.body
    // No URL at all: a callback would need the host that is down, and `Dial`/`Gather`/`Record` would need a number or a caller.
    expect(body).not.toMatch(/https?:|<Dial|<Gather|<Record|<Redirect|<Play|action":"(connect|input|record|stream)/i)
    for (const secret of Object.values(CREDENTIALS[provider])) expect(body).not.toContain(secret)
  })

  it('skips a language the provider has no voice for, and never falls silent when none is speakable', () => {
    const twilio = getIvrVoiceCatalogForProvider('twilio')!
    const unspeakable = LANGUAGE_CODES.find((code) => !twilio.speaks(code))
    expect(unspeakable, 'the shipped locales include one Twilio cannot speak').toBeDefined()
    expect(outageLanguages(['es', unspeakable!, 'en'], twilio)).toEqual(['es', 'en'])
    expect(outageLanguages([unspeakable!], twilio)).toEqual(['en'])
    expect(outageLanguages([], twilio)).toEqual(['en'])
  })

  it('is null for a PBX, which answers in its own dialplan', () => {
    expect(buildOutageDocument('asterisk', ['en'])).toBeNull()
    expect(buildOutageDocument('freeswitch', ['en'])).toBeNull()
  })
})
