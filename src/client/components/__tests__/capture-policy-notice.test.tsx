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

  // The notice is only a warning if it can be read: its text must meet WCAG AA (4.5:1)
  // against its background in both themes. The banner once rendered at 1.25:1.
  it('the notice text meets WCAG AA contrast in light and dark themes', () => {
    const css = readFileSync(path.join(ROOT, 'src/client/app.css'), 'utf8')
    const notice = readFileSync(path.join(ROOT, 'src/client/components/capture-policy-notice.tsx'), 'utf8')
    expect(notice).toContain('bg-destructive ')
    expect(notice).toContain('text-destructive-foreground')
    expect(css).toMatch(/--color-destructive:\s*var\(--destructive\);/)
    expect(css).toMatch(/--color-destructive-foreground:\s*var\(--destructive-foreground\);/)

    const block = (selector: string): string => {
      const m = new RegExp(`(?:^|\\n)${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css)
      expect(m, `${selector} block in app.css`).not.toBeNull()
      return (m as RegExpExecArray)[1]
    }
    const oklch = (decls: string, name: string): [number, number, number] => {
      const m = new RegExp(`--${name}:\\s*oklch\\(([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)\\)`).exec(decls)
      expect(m, `--${name}`).not.toBeNull()
      const [, l, c, h] = m as RegExpExecArray
      return [Number(l), Number(c), Number(h)]
    }
    // OKLCH -> linear sRGB (Ottosson), clipped to gamut as the browser renders it.
    const luminance = ([L, C, h]: [number, number, number]): number => {
      const a = C * Math.cos((h * Math.PI) / 180)
      const b = C * Math.sin((h * Math.PI) / 180)
      const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
      const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
      const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
      const clip = (v: number) => Math.min(1, Math.max(0, v))
      const r = clip(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)
      const g = clip(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)
      const bl = clip(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
      return 0.2126 * r + 0.7152 * g + 0.0722 * bl
    }
    for (const selector of [':root', '.dark']) {
      const decls = block(selector)
      const [hi, lo] = [luminance(oklch(decls, 'destructive')), luminance(oklch(decls, 'destructive-foreground'))].sort((x, y) => y - x)
      const ratio = (hi + 0.05) / (lo + 0.05)
      expect(ratio, `${selector}: notice text contrast`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('the root route mounts the notice ahead of every screen', () => {
    const root = readFileSync(path.join(ROOT, 'src/client/routes/__root.tsx'), 'utf8')
    expect(root).toContain('<CapturePolicyNotice />')
  })
})
