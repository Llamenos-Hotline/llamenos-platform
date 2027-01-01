/**
 * #4281 — every field where someone gives a Signal contact takes a username and never a phone
 * number, and says how to get one. Asserted on what each form sends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import en from '../../../../packages/i18n/locales/en.json'

const api = vi.hoisted(() => ({
  importSubscribers: vi.fn(async () => ({ imported: 1, skipped: 0, total: 1 })),
  initiateRecovery: vi.fn(async () => ({ sessionId: 's1', verificationSent: true })),
  registerSignalContactEverywhere: vi.fn(async () => {}),
}))
const toast = vi.hoisted(() => vi.fn())

vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast }) }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ adminDecryptionPubkey: null, publicKey: 'aa' }) }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api')>()),
  listSubscribers: vi.fn(async () => ({ subscribers: [], total: 0 })),
  getSubscriberStats: vi.fn(async () => ({ total: 0, byStatus: {}, byChannel: {} })),
  importSubscribers: api.importSubscribers,
}))
vi.mock('@/lib/api/recovery', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api/recovery')>()),
  initiateRecovery: api.initiateRecovery,
}))
vi.mock('@/lib/api/signal', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api/signal')>()),
  getSignalContact: vi.fn(async () => null),
  getSecurityPrefs: vi.fn(async () => null),
  registerSignalContactEverywhere: api.registerSignalContactEverywhere,
}))
vi.mock('@/lib/platform', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/platform')>()),
  deviceGenerateEphemeral: vi.fn(async () => ({ encryptionPubkeyHex: 'bb' })),
  aesGcmEncrypt: vi.fn(async () => 'ciphertext'),
  shapeContentAadHex: vi.fn(async () => 'aad'),
  shapeSeal: vi.fn(async () => ({ enc: 'e', ct: 'c' })),
}))

import { AccountRecoveryFlow } from '../account-recovery-flow'
import { SignalNotificationSection } from '../signal-notification-section'
import { SubscriberManager } from '../SubscriberManager'
import { NotifierUnavailableError } from '@/lib/api/signal'

const NUMBER = '+15551234567'
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } })

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('account recovery', () => {
  it('starts with the username in its one spelling, and not with a phone number', async () => {
    render(<AccountRecoveryFlow onBack={() => {}} />)
    const submit = screen.getByTestId('recovery-submit') as HTMLButtonElement
    type(screen.getByTestId('recovery-hub'), 'hub-1')

    type(screen.getByTestId('recovery-identifier'), NUMBER)
    expect(submit.disabled).toBe(true)
    expect(screen.getByText(en.signalUsername.invalid)).toBeTruthy()

    type(screen.getByTestId('recovery-identifier'), ' @Maria.42')
    fireEvent.click(submit)
    await waitFor(() => expect(api.initiateRecovery).toHaveBeenCalledWith('hub-1', 'maria.42', 'bb'))
  })
})

describe('Signal alerts', () => {
  it('registers the username, not a phone number, and explains how to keep the number hidden', async () => {
    render(<SignalNotificationSection />)
    const input = await screen.findByTestId('signal-identifier-input')
    const register = screen.getByTestId('register-signal-contact') as HTMLButtonElement
    expect(screen.getByText(en.signalUsername.howToSet)).toBeTruthy()
    expect(screen.getByText(en.signalUsername.keepNumberHidden)).toBeTruthy()

    type(input, NUMBER)
    expect(register.disabled).toBe(true)

    type(input, '@Maria.42')
    fireEvent.click(register)
    await waitFor(() => expect(api.registerSignalContactEverywhere).toHaveBeenCalledTimes(1))
    const [contact, username] = api.registerSignalContactEverywhere.mock.calls[0] as unknown as [object, string]
    expect(username).toBe('maria.42')
    expect(contact).not.toHaveProperty('identifierType')
  })
})

describe('Signal alerts on a server with no notifier', () => {
  it('says Signal is not configured', async () => {
    api.registerSignalContactEverywhere.mockRejectedValueOnce(new NotifierUnavailableError())
    render(<SignalNotificationSection />)
    type(await screen.findByTestId('signal-identifier-input'), 'maria.42')
    fireEvent.click(screen.getByTestId('register-signal-contact'))
    await waitFor(() => expect(toast).toHaveBeenCalledWith(en.signalNotifications.notConfigured, 'error'))
  })
})

describe('subscriber import', () => {
  it('sends nothing when a Signal line holds a phone number, and says why', async () => {
    render(<SubscriberManager />)
    await screen.findByText((text) => text.includes(en.blasts.importSignalHelp))
    const csv = document.querySelector('textarea') as HTMLTextAreaElement
    const submit = screen.getByRole('button', { name: en.blasts.import })

    type(csv, `${NUMBER},sms\n${NUMBER},signal`)
    fireEvent.click(submit)
    await waitFor(() => expect(toast).toHaveBeenCalledWith(en.signalUsername.invalid, 'error'))
    expect(api.importSubscribers).not.toHaveBeenCalled()

    type(csv, `${NUMBER},sms\nmaria.42,signal`)
    fireEvent.click(submit)
    await waitFor(() => expect(api.importSubscribers).toHaveBeenCalledWith({
      subscribers: [{ identifier: NUMBER, channel: 'sms' }, { identifier: 'maria.42', channel: 'signal' }],
    }))
  })
})
