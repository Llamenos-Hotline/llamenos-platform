/**
 * #2829: bans that stopped enforcing are shown to the admin until they ban the number again,
 * so a defence that went quiet is never invisible. The list renders each retired ban's
 * non-identifying context, dismisses one only when the server confirms, and says nothing
 * when every ban enforces.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'

const toasts: string[] = []
const t = (key: string) => key
const toast = (message: string) => { toasts.push(message) }
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast }) }))
// The note is sealed to the hub's admins (#2191); the crate opens it on this device. Here the
// device is a reader of every note unless the test says otherwise.
const openBanReason = vi.fn()
vi.mock('@/lib/ban-reason', () => ({ openBanReason: (sealed: unknown) => openBanReason(sealed) }))

import { BanReentryList } from '../ban-reentry-list'
import type { BanReentry } from '@protocol/schemas'

const sealedNote = (note: string) => ({
  encryptedContent: Buffer.from(note).toString('hex').padEnd(56, '0'),
  envelopes: [{ pubkey: 'ad'.repeat(32), enc: 'e1'.repeat(32), ct: 'c7'.repeat(48) }],
})

const reentry = (id: string, reason: string | null): BanReentry => ({
  id,
  encryptedReason: reason === null ? null : sealedNote(reason),
  bannedBy: 'admin-pubkey',
  bannedAt: '2026-10-01T12:00:00.000Z',
  cause: 'digest-scheme',
  retiredAt: '2026-11-17T12:00:00.000Z',
})

beforeEach(() => {
  toasts.length = 0
  openBanReason.mockReset()
  openBanReason.mockImplementation(async (sealed: { encryptedContent: string } | null) =>
    sealed ? Buffer.from(sealed.encryptedContent.replace(/0+$/, ''), 'hex').toString() : null)
})
afterEach(cleanup)

describe('BanReentryList', () => {
  it('renders nothing when every ban enforces', () => {
    const { container } = render(<BanReentryList reentries={[]} onDismiss={vi.fn()} onDismissed={vi.fn()} />)
    expect(container.innerHTML).toBe('')
  })

  it('announces the retired bans with the admin\'s opened note for each, as an alert', async () => {
    render(<BanReentryList reentries={[reentry('a', 'threats'), reentry('b', 'coordinated spam')]} onDismiss={vi.fn()} onDismissed={vi.fn()} />)
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText('banList.reentryTitle')).toBeTruthy()
    expect(screen.getByText('banList.reentryDescription')).toBeTruthy()
    await waitFor(() => expect(screen.getAllByTestId('ban-reentry-reason')).toHaveLength(2))
    expect(screen.getAllByTestId('ban-reentry-row').map((row) => row.textContent)).toEqual([
      expect.stringContaining('threats'),
      expect.stringContaining('coordinated spam'),
    ])
  })

  it('shows a note this device cannot open as encrypted, and a ban with no note as nothing', async () => {
    openBanReason.mockImplementation(async () => null)
    render(<BanReentryList reentries={[reentry('a', 'threats'), reentry('b', null)]} onDismiss={vi.fn()} onDismissed={vi.fn()} />)
    await waitFor(() => expect(screen.getAllByTestId('ban-reentry-reason')).toHaveLength(1))
    expect(screen.getByTestId('ban-reentry-reason').textContent).toBe('cases.encryptedContent')
    expect(screen.getAllByTestId('ban-reentry-row')[1]!.textContent).not.toContain('cases.encryptedContent')
  })

  it('dismisses one entry through the server, then reports it dismissed', async () => {
    const onDismiss = vi.fn().mockResolvedValue({ ok: true })
    const onDismissed = vi.fn()
    render(<BanReentryList reentries={[reentry('a', 'threats'), reentry('b', 'spam')]} onDismiss={onDismiss} onDismissed={onDismissed} />)
    fireEvent.click(screen.getAllByTestId('ban-reentry-dismiss-btn')[1]!)
    await waitFor(() => expect(onDismissed).toHaveBeenCalledWith('b'))
    expect(onDismiss).toHaveBeenCalledWith('b')
  })

  it('keeps the entry and says so when the server refuses to dismiss it', async () => {
    const onDismissed = vi.fn()
    render(<BanReentryList reentries={[reentry('a', 'threats')]} onDismiss={vi.fn().mockRejectedValue(new Error('500'))} onDismissed={onDismissed} />)
    fireEvent.click(screen.getByTestId('ban-reentry-dismiss-btn'))
    await waitFor(() => expect(toasts).toEqual(['common.error']))
    expect(onDismissed).not.toHaveBeenCalled()
    expect(screen.getAllByTestId('ban-reentry-row')).toHaveLength(1)
  })
})
