import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ConversationMessage } from '@/lib/api'

const mocks = vi.hoisted(() => ({
  decrypt: vi.fn(),
  open: vi.fn(),
  adopt: vi.fn(),
}))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }) }))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ hasDeviceKey: true, publicKey: 'a'.repeat(64) }) }))
vi.mock('@/lib/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform')>()),
  decryptMessage: mocks.decrypt,
}))
vi.mock('@/lib/thread-keys', () => ({ adoptThread: mocks.adopt, openThreadMessage: mocks.open }))
vi.mock('@/lib/hub-owned', () => ({ useActiveHubId: () => 'hub-1' }))
vi.mock('@/lib/key-manager', () => ({ isUnlocked: () => true }))
vi.mock('@/components/FilePreview', () => ({ FilePreview: () => null }))

const { ConversationThread } = await import('../ConversationThread')

function message(cryptoFormat: number): ConversationMessage {
  return {
    id: `m-${cryptoFormat}`, conversationId: 'c', cryptoFormat,
    encryptedContent: '00', readerEnvelopes: [{ pubkey: 'a'.repeat(64), enc: '00', ct: '00' }],
    headers: [], createdAt: new Date().toISOString(),
  } as ConversationMessage
}

beforeEach(() => {
  mocks.decrypt.mockReset().mockResolvedValue('format one')
  mocks.open.mockReset().mockResolvedValue('format two')
  mocks.adopt.mockReset().mockResolvedValue({ generations: [], alerts: [] })
})
afterEach(() => cleanup())

describe('ConversationThread crypto format dispatch', () => {
  it.each([[1, 'format one'], [2, 'format two']])('opens format %i through its own reader', async (format, text) => {
    render(<ConversationThread conversationId="c" messages={[message(format)]} isLoading={false} />)
    await screen.findByText(text)
  })

  it('surfaces unknown_format and never calls either decryptor', async () => {
    render(<ConversationThread conversationId="c" messages={[message(3)]} isLoading={false} />)
    await screen.findByText('unknown_format')
    await waitFor(() => {
      expect(mocks.decrypt).not.toHaveBeenCalled()
      expect(mocks.open).not.toHaveBeenCalled()
      expect(mocks.adopt).not.toHaveBeenCalled()
    })
  })
})
