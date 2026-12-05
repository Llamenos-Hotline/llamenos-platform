/**
 * The document a provider plays a caller while the app cannot answer (#2170).
 *
 * Every hosted provider can be given a second URL to ask when the first one is
 * down or answers with an error. That URL is served by a host that holds no
 * secret and no caller data, so what it serves has to be a STATIC document:
 * the same bytes for every caller of a hub, built before the outage from
 * nothing but the hub's enabled IVR languages and the shipped prompt text. This
 * module builds it. It is pure — no database, no credentials, no request — so
 * the exporter that writes it and the tests that read it cannot disagree about
 * what a caller hears.
 *
 * What the caller hears is the "unavailable" prompt, once per enabled language
 * the provider can speak, then a hang-up. There is deliberately no forward to a
 * number, no gather, no record and no callback URL in it: a document that asked
 * the provider to call back would need the origin that is down.
 */
import { DEFAULT_LANGUAGE } from '@shared/languages'
import { getPrompt } from '@shared/voice-prompts'
import type { TelephonyProviderType } from '@protocol/schemas/settings'
import { BANDWIDTH_VOICES } from './bandwidth'
import type { IvrVoiceCatalog } from './ivr-menu'
import { PLIVO_VOICES } from './plivo'
import { TELNYX_VOICES } from './telnyx'
import { TWILIO_VOICES } from './twilio'
import { VONAGE_VOICES } from './vonage'

/** The prompt a caller hears. A hub's own outage prompt is a separate, later change. */
const OUTAGE_PROMPT_KEY = 'unavailableMessage'

export interface OutageDocument {
  /** The file the exporter writes and the fallback URL names. */
  fileName: 'answer.xml' | 'answer.json'
  /** What the fallback host must serve it as. */
  contentType: 'application/xml' | 'application/json'
  body: string
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * The languages the caller is told the message in: the hub's enabled languages
 * the provider has a voice for, in the hub's order. A provider that speaks none
 * of them still says it, in the default language when it can, else in the first
 * voice it has — silence is never an acceptable outage message.
 */
export function outageLanguages(hubLanguages: readonly string[], catalog: IvrVoiceCatalog<unknown>): string[] {
  const spoken = hubLanguages.filter((lang) => catalog.speaks(lang) && getPrompt(OUTAGE_PROMPT_KEY, lang) !== '')
  if (spoken.length > 0) return spoken
  return [catalog.speaks(DEFAULT_LANGUAGE) ? DEFAULT_LANGUAGE : (catalog.languages[0] ?? DEFAULT_LANGUAGE)]
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>'

/** One spoken line: the text, and the voice the provider speaks that language with. */
type Line<Voice> = { text: string; voice: Voice }

/** How one provider writes its document, closed over its own voice type. */
interface Renderer {
  fileName: OutageDocument['fileName']
  catalog: IvrVoiceCatalog<unknown>
  /** The document for these languages (already limited to ones the catalog speaks). */
  render(languages: readonly string[]): string
}

function renderer<Voice>(
  catalog: IvrVoiceCatalog<Voice>,
  fileName: OutageDocument['fileName'],
  write: (lines: Line<Voice>[]) => string,
): Renderer {
  return {
    fileName,
    catalog,
    render: (languages) =>
      write(languages.map((lang) => ({ text: getPrompt(OUTAGE_PROMPT_KEY, lang), voice: catalog.voiceForPrompt(lang) }))),
  }
}

/** A TwiML-family document: every line, then a hang-up. */
function xmlRenderer<Voice>(catalog: IvrVoiceCatalog<Voice>, say: (line: Line<Voice>) => string): Renderer {
  return renderer(catalog, 'answer.xml', (lines) => `${XML_HEADER}<Response>${lines.map(say).join('')}<Hangup/></Response>`)
}

const twiml = ({ voice, text }: Line<string>) => `<Say language="${voice}">${escapeXml(text)}</Say>`

const RENDERERS: Partial<Record<TelephonyProviderType, Renderer>> = {
  // SignalWire's LaML is TwiML, and its adapter shares Twilio's voices.
  twilio: xmlRenderer(TWILIO_VOICES, twiml),
  signalwire: xmlRenderer(TWILIO_VOICES, twiml),
  telnyx: xmlRenderer(
    TELNYX_VOICES,
    ({ voice, text }) => `<Say voice="${voice.voice}" language="${voice.language}">${escapeXml(text)}</Say>`,
  ),
  plivo: xmlRenderer(PLIVO_VOICES, ({ voice, text }) => `<Speak language="${voice}">${escapeXml(text)}</Speak>`),
  bandwidth: xmlRenderer(
    BANDWIDTH_VOICES,
    ({ voice, text }) => `<SpeakSentence locale="${voice.locale}" gender="${voice.gender}">${escapeXml(text)}</SpeakSentence>`,
  ),
  // An NCCO ends the call when its last action finishes.
  vonage: renderer(VONAGE_VOICES, 'answer.json', (lines) =>
    JSON.stringify(lines.map(({ text, voice }) => ({ action: 'talk', text, language: voice.language }))),
  ),
}

/**
 * The providers that can be handed a fallback URL. The SIP-bridge PBXs
 * (Asterisk, FreeSWITCH) have no webhook to fall back from: they answer a call
 * in their own dialplan, on the host that is already running.
 */
export const OUTAGE_DOCUMENT_PROVIDERS = Object.keys(RENDERERS) as TelephonyProviderType[]

/** The file name a provider's outage document is stored under, or null when it has none. */
export function outageDocumentFileName(provider: string): OutageDocument['fileName'] | null {
  return RENDERERS[provider as TelephonyProviderType]?.fileName ?? null
}

/**
 * Build a provider's outage document for a hub's enabled IVR languages.
 * Returns null for a provider that has no hosted-document fallback.
 */
export function buildOutageDocument(provider: string, hubLanguages: readonly string[]): OutageDocument | null {
  const found = RENDERERS[provider as TelephonyProviderType]
  if (!found) return null
  return {
    fileName: found.fileName,
    contentType: found.fileName === 'answer.json' ? 'application/json' : 'application/xml',
    body: found.render(outageLanguages(hubLanguages, found.catalog)),
  }
}
