/**
 * #3167: where the OS cannot block screen capture (Linux) the app says so,
 * permanently. Where it can, there is nothing to say.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const status = vi.hoisted(() => ({ impl: async (): Promise<{ enforced: boolean }> => ({ enforced: true }) }))

vi.mock('@/lib/platform', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/platform')>()),
  getCaptureProtectionStatus: () => status.impl(),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { CapturePolicyNotice } from '../capture-policy-notice'

describe('CapturePolicyNotice', () => {
  beforeEach(() => {
    status.impl = async () => ({ enforced: true })
  })
  afterEach(cleanup)

  it('shows the notice when capture cannot be blocked', async () => {
    status.impl = async () => ({ enforced: false })
    render(<CapturePolicyNotice />)
    const notice = await screen.findByTestId('capture-policy-notice')
    expect(notice.textContent).toContain('capturePolicy.linuxNotice')
    expect(notice.getAttribute('role')).toBe('alert')
  })

  it('has nothing dismissable: no button, no link', async () => {
    status.impl = async () => ({ enforced: false })
    render(<CapturePolicyNotice />)
    const notice = await screen.findByTestId('capture-policy-notice')
    expect(notice.querySelectorAll('button, a, [role="button"]')).toHaveLength(0)
  })

  it('shows nothing where the OS enforces content protection', async () => {
    const seen = vi.fn(status.impl)
    status.impl = seen
    render(<CapturePolicyNotice />)
    await waitFor(() => expect(seen).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByTestId('capture-policy-notice')).toBeNull()
  })

  it('treats an unreadable status as unprotected, not protected', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    status.impl = async () => {
      throw new Error('ipc down')
    }
    render(<CapturePolicyNotice />)
    await screen.findByTestId('capture-policy-notice')
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()
  })
})

describe('capture protection wiring (static)', () => {
  const ROOT = path.resolve(__dirname, '../../../..')

  it('every window in tauri.conf.json is content-protected', () => {
    const conf = JSON.parse(readFileSync(path.join(ROOT, 'apps/desktop/tauri.conf.json'), 'utf8')) as {
      app: { windows: Array<{ label?: string; contentProtected?: boolean }> }
    }
    expect(conf.app.windows.length).toBeGreaterThan(0)
    for (const w of conf.app.windows) {
      expect(w.contentProtected, `window ${w.label ?? 'main'}`).toBe(true)
    }
  })

  it('the root route mounts the notice ahead of every screen', () => {
    const root = readFileSync(path.join(ROOT, 'src/client/routes/__root.tsx'), 'utf8')
    expect(root).toContain('<CapturePolicyNotice />')
  })
})
