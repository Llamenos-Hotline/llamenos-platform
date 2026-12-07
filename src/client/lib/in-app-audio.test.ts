/**
 * The notice shown for a phones-only provider tells the operator which provider
 * to use for in-app audio. That advice has to agree with `supportsInAppAudio` in
 * every locale: it sat on "Use Twilio or SignalWire" while both were marked
 * phones-only (#3441).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { TELEPHONY_PROVIDER_LABELS } from '@shared/types'
import type { TelephonyProviderType } from '@shared/types'
import { LANGUAGE_CODES } from '../../../packages/i18n/languages'
import { supportsInAppAudio } from './in-app-audio'

/** The product name as prose writes it: the label without its "(Self-Hosted)" qualifier. */
const productName = (type: TelephonyProviderType) => TELEPHONY_PROVIDER_LABELS[type].replace(/ \(.*\)$/, '')

const PROVIDERS = Object.keys(TELEPHONY_PROVIDER_LABELS) as TelephonyProviderType[]

// Read, not imported: 22 large catalogs through the bundler's transform costs
// enough CPU to starve the other test files running beside this one.
const locales = join(__dirname, '../../../packages/i18n/locales')
const notice = (code: string): string =>
  JSON.parse(readFileSync(join(locales, `${code}.json`), 'utf8')).telephonyProvider.inAppAudioUnsupportedWhy

describe('the phones-only notice recommends only providers that carry in-app audio', () => {
  it.each(LANGUAGE_CODES)('%s', (code) => {
    const why = notice(code)
    for (const type of PROVIDERS) {
      expect(why.includes(productName(type)), `${code}: ${type}`).toBe(supportsInAppAudio(type))
    }
  })
})
