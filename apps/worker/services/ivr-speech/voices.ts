/**
 * Which locales generated IVR speech can speak, and what a caller whose
 * locale it cannot speak hears instead.
 *
 * The self-hosted PBXs (Asterisk, FreeSWITCH) have no speech engine the app
 * can rely on, so their prompts are synthesised by the worker (IvrSpeechService)
 * with espeak-ng — offline, in the app image. A voice is listed only if it
 * exists in the espeak-ng the image installs (see the Dockerfile), reads the
 * locale's own script, and is intelligible over a phone line.
 *
 * Intelligibility was measured (#1347) by ASR over the 8 kHz G.711 channel
 * (Whisper large-v3, calibrated against human speech through the same
 * channel): es, en, ko, pt near-perfect; fr, de, ru, tr, vi, zh, uk, fa, hi
 * robotic but understood. ht was measured without a human baseline.
 *
 * A language is spoken only once it is known to be understood: a caller in
 * crisis who picks their language and hears noise shaped like speech takes it
 * as "this line is not for me". Unmeasured and failed languages (tl, so, mix,
 * ar, am, my, ku, quc) have no entry here until measured (#1355), so
 * ASTERISK_VOICES / FREESWITCH_VOICES never offer them: the call path resolves
 * a caller's language against that catalog (resolveCallerLanguage, #679), so
 * the language a self-hosted call proceeds in always has a voice. Reading a
 * locale's text with another language's voice produces sounds, not words, so
 * there is deliberately no per-locale substitute table.
 */
import { DEFAULT_LANGUAGE } from '@shared/languages'

/** Shipped locale code → espeak-ng voice. Absent locales have no voice. */
export const ESPEAK_NG_VOICES: ReadonlyArray<readonly [locale: string, voice: string]> = [
  ['en', 'en-us'],
  // Latin American Spanish: the hotline's Spanish-speaking callers are overwhelmingly from the Americas
  ['es', 'es-419'],
  // Reads Han characters as Mandarin
  ['zh', 'cmn'],
  ['vi', 'vi'],
  ['fr', 'fr-fr'],
  ['ht', 'ht'],
  ['ko', 'ko'],
  ['ru', 'ru'],
  ['hi', 'hi'],
  ['pt', 'pt-br'],
  ['de', 'de'],
  ['uk', 'uk'],
  ['fa', 'fa'],
  ['tr', 'tr'],
]

const VOICES: ReadonlyMap<string, string> = new Map(ESPEAK_NG_VOICES)

/** The espeak-ng voice for a locale, or undefined when there is none */
export function espeakVoiceFor(locale: string): string | undefined {
  return VOICES.get(locale)
}

/** Locales generated speech can speak, in declared order */
export const GENERATED_SPEECH_LOCALES: readonly string[] = ESPEAK_NG_VOICES.map(([locale]) => locale)

/**
 * The language a prompt is generated in: the locale's own when it has a voice,
 * else the default language (which always has one). The call path never hands
 * this a voiceless locale (see the header); this is the last line of defence
 * that keeps a caller from hearing silence if one ever arrives.
 */
export function speechLanguageFor(locale: string): string {
  return VOICES.has(locale) ? locale : DEFAULT_LANGUAGE
}
