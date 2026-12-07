/**
 * The admin telephony settings offer no provider-WebRTC controls (#3441).
 * In-app audio runs over our own SIP edge (#1147), so no provider is asked for a
 * WebRTC switch, an API key SID, an API key secret or a TwiML App SID — the
 * secret was stored at rest for nothing, and the switch told admins volunteers
 * could answer in the browser through the provider.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { TELEPHONY_PROVIDER_LABELS } from '@shared/types'
import type { TelephonyProviderType } from '@shared/types'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))
vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: React.ReactNode }) => children }))

import { TelephonyProviderSection } from '../telephony-provider-section'

const PROVIDERS = Object.keys(TELEPHONY_PROVIDER_LABELS) as TelephonyProviderType[]

function renderSection(type: TelephonyProviderType) {
  // The Asterisk section holds the SIP trunk form, which queries the server. With
  // `config={null}` no provider is saved, so its status query stays disabled.
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TelephonyProviderSection
        config={null}
        draft={{ type }}
        onConfigChange={vi.fn()}
        onDraftChange={vi.fn()}
        expanded
        onToggle={vi.fn()}
      />
    </QueryClientProvider>,
  )
}

describe('TelephonyProviderSection', () => {
  afterEach(cleanup)

  for (const type of PROVIDERS) {
    it(`${type}: no WebRTC switch, API key SID, API key secret or TwiML App SID`, () => {
      renderSection(type)
      expect(screen.queryByTestId('webrtc-enabled-switch')).toBeNull()
      expect(screen.queryByTestId('api-key-sid')).toBeNull()
      expect(screen.queryByTestId('twiml-app-sid')).toBeNull()
      expect(screen.queryByText('telephonyProvider.webrtcConfig')).toBeNull()
      expect(screen.queryByText('telephonyProvider.apiKeySecret')).toBeNull()
    })
  }

  it('only Asterisk is marked as carrying in-app audio (the SIP edge)', () => {
    renderSection('twilio')
    for (const type of PROVIDERS) {
      expect(screen.getByTestId(`provider-option-${type}`).getAttribute('data-in-app-audio'))
        .toBe(type === 'asterisk' ? 'supported' : 'unsupported')
    }
  })
})
