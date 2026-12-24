/**
 * Whatever the server answers to a redemption, the hub an invite link names is
 * never left to trust on first use (wire spec §5.7, #3133). The device key is
 * stored before the redemption is sent and the error screen offers "Go to
 * login", so an anchor pinned only after a clean success would leave the next
 * login unpinned.
 *
 * The real onboarding page, API client and hub-chain module run here; the
 * network is stubbed, and the anchors are read back from the IPC mock's vault.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.hoisted(() => { vi.stubEnv('PLAYWRIGHT_TEST', 'true') })
vi.mock('@tauri-apps/api/core', async () => await import('../../../tests/mocks/tauri-core'))

const CODE = '3f6f1c2a-9b7d-4e1f-8a55-0c2d9e4b7a10'
const HASH = 'c'.repeat(64)
const PINNED = { seq: 7, hash: HASH }
const page = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  /** The hub the server's validation names (#3975); `undefined` names none. */
  validatedHub: 'hub-1' as string | undefined,
  validated: 0,
  redeemed: 0,
  redeem: (): Promise<Response> => Promise.reject(new Error('unset')),
}))

vi.mock('@tanstack/react-router', () => ({
  // The route's own validateSearch runs over the raw search, as the router does.
  createFileRoute: () => (options: { component: unknown; validateSearch: (search: Record<string, unknown>) => unknown }) =>
    ({ ...options, useSearch: () => options.validateSearch(page.search) }),
  useNavigate: () => vi.fn(),
}))
vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: translate, i18n: { language: 'en' } }),
}))
const translate = (key: string) => key
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ isAuthenticated: false, loginAfterKeyLoaded: vi.fn() }) }))
vi.mock('@/lib/config', () => ({ useConfig: () => ({ hotlineName: 'Test' }) }))
vi.mock('@/lib/toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))
vi.mock('@/lib/net', () => ({
  netFetch: async (url: string) => {
    if (url.includes('/invites/validate/')) {
      page.validated++
      return Response.json({ valid: true, name: 'Ana', roleIds: ['role-volunteer'], ...(page.validatedHub ? { hubId: page.validatedHub } : {}) })
    }
    page.redeemed++
    return page.redeem()
  },
}))

await import('@tauri-apps/api/core')
const { Route } = await import('@/routes/onboarding')
const { getHubChainAnchor, setHubChainAnchor, wipeVaultFile } = await import('./platform')
const { getHubOrigin } = await import('./api-config')
const Onboarding = (Route as unknown as { component: () => React.ReactNode }).component

const admittedTo = (hubId: string) => async () => Response.json({ ok: true, hubId, pending: true })

/** Open the invite link, create a PIN, and wait for the redemption's outcome. */
async function redeemThroughThePage(outcome: 'onboarding-error' | 'onboarding-download-backup') {
  render(<Onboarding />)
  await createPinAndRedeem(outcome)
}

async function createPinAndRedeem(outcome: 'onboarding-error' | 'onboarding-download-backup') {
  fireEvent.click(await screen.findByTestId('onboarding-get-started'))
  for (let i = 0; i < 2; i++) {
    const input = (await screen.findByTestId('pin-input')).querySelector('input') as HTMLInputElement
    fireEvent.change(input, { target: { value: '12345678' } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }
  await screen.findByTestId(outcome, undefined, { timeout: 10_000 })
}

beforeEach(async () => {
  await wipeVaultFile()
  page.search = { code: CODE, anchor: `hub-1.7.${HASH}` }
  page.validatedHub = 'hub-1'
  page.validated = 0
  page.redeemed = 0
})
afterEach(() => cleanup())

describe('the invite link\'s anchor at onboarding', () => {
  it('is pinned when the redemption succeeds', async () => {
    page.redeem = admittedTo('hub-1')
    await redeemThroughThePage('onboarding-download-backup')
    expect(await getHubChainAnchor('hub-1')).toEqual(PINNED)
  })

  it.each([
    ['a 5xx', async () => new Response('bad gateway', { status: 502 })],
    ['no answer', async () => { throw new TypeError('connection lost') }],
    ['an unreadable success', async () => new Response('<html>', { status: 200 })],
    ['a refusal', async () => Response.json({ error: 'Invalid, expired, or already-used invite code' }, { status: 400 })],
  ])('is pinned when the redemption fails: %s', async (_name, redeem) => {
    page.redeem = redeem
    await redeemThroughThePage('onboarding-error')
    expect(await getHubChainAnchor('hub-1')).toEqual(PINNED)
  })

  it('is pinned before the redemption is sent, so closing the app while it is unanswered leaves it pinned', async () => {
    let whenSent: unknown
    page.redeem = async () => {
      whenSent = await getHubChainAnchor('hub-1')
      return admittedTo('hub-1')()
    }
    await redeemThroughThePage('onboarding-download-backup')
    expect(whenSent).toEqual(PINNED)
  })

  it('is pinned for both hubs when the server admits the device to another one, and the admission is refused', async () => {
    page.redeem = admittedTo('hub-2')
    await redeemThroughThePage('onboarding-error')
    expect(screen.getByTestId('onboarding-error-message').textContent).toBe('hubChain.alert.forkTitle')
    expect(await getHubChainAnchor('hub-1')).toEqual(PINNED)
    // The other hub's chain cannot contain this link: a fork, never first use.
    expect(await getHubChainAnchor('hub-2')).toEqual(PINNED)
  })

  it('never moves an anchor this device already holds', async () => {
    const held = { seq: 9, hash: 'd'.repeat(64) }
    await setHubChainAnchor('hub-2', held)
    page.redeem = admittedTo('hub-2')
    await redeemThroughThePage('onboarding-error')
    expect(await getHubChainAnchor('hub-2')).toEqual(held)
  })

  it('is the one of the link being redeemed when a second link arrives while the first is on screen', async () => {
    page.search = { code: '11111111-9b7d-4e1f-8a55-0c2d9e4b7a10', anchor: `hub-0.3.${'a'.repeat(64)}` }
    page.validatedHub = 'hub-0'
    const { rerender } = render(<Onboarding />)
    await screen.findByTestId('onboarding-get-started')
    page.search = { code: CODE, anchor: `hub-1.7.${HASH}` }
    page.validatedHub = 'hub-1'
    page.redeem = admittedTo('hub-1')
    rerender(<Onboarding />)
    await createPinAndRedeem('onboarding-download-backup')
    expect(await getHubChainAnchor('hub-1')).toEqual(PINNED)
    expect(await getHubChainAnchor('hub-0')).toBeNull()
  })

  it('is the second link\'s when the same code arrives again, now with an anchor', async () => {
    page.search = { code: CODE }
    const { rerender } = render(<Onboarding />)
    await screen.findByTestId('onboarding-get-started')
    expect(page.validated).toBe(1)
    page.search = { code: CODE, anchor: `hub-1.7.${HASH}` }
    page.redeem = admittedTo('hub-1')
    rerender(<Onboarding />)
    await createPinAndRedeem('onboarding-download-backup')
    // Re-validated, so the anchor was checked against the hub before pinning.
    expect(page.validated).toBe(2)
    expect(await getHubChainAnchor('hub-1')).toEqual(PINNED)
  })

  it('is re-checked when the same code arrives again with another hub\'s anchor', async () => {
    const { rerender } = render(<Onboarding />)
    await screen.findByTestId('onboarding-get-started')
    page.search = { code: CODE, anchor: `hub-2.7.${HASH}` }
    rerender(<Onboarding />)
    await screen.findByTestId('onboarding-error')
    expect(screen.getByTestId('onboarding-error-message').textContent).toBe('onboarding.inviteHubMismatch')
    expect(await getHubChainAnchor('hub-1')).toBeNull()
    expect(await getHubChainAnchor('hub-2')).toBeNull()
    expect(page.redeemed).toBe(0)
  })

  // #3975: a link pairing a valid code with another hub's anchor would pin a
  // wrong anchor for that other hub on a fresh device, which would then see
  // that hub as forked until it is wiped.
  it.each([
    ['names another hub', 'hub-2'],
    ['names no hub', undefined],
  ])('is refused before anything is pinned or sent when the code\'s validation %s', async (_name, validatedHub) => {
    page.validatedHub = validatedHub
    page.redeem = admittedTo('hub-1')
    render(<Onboarding />)
    await screen.findByTestId('onboarding-error')
    expect(screen.getByTestId('onboarding-error-message').textContent).toBe('onboarding.inviteHubMismatch')
    expect(screen.queryByTestId('onboarding-get-started')).toBeNull()
    expect(await getHubChainAnchor('hub-1')).toBeNull()
    expect(await getHubChainAnchor('hub-2')).toBeNull()
    expect(page.redeemed).toBe(0)
  })

  it.each([
    ['a short hash', `hub-1.7.${'c'.repeat(63)}`],
    ['an empty anchor', ''],
    ['a numeric anchor', 17],
    ['a repeated anchor', [`hub-1.7.${HASH}`, `hub-1.7.${HASH}`]],
  ])('refuses a link whose anchor does not parse, rather than redeeming it as a bare code: %s', async (_name, anchor) => {
    page.search = { code: CODE, anchor }
    page.redeem = admittedTo('hub-1')
    render(<Onboarding />)
    await screen.findByTestId('onboarding-error')
    expect(screen.getByTestId('onboarding-error-message').textContent).toBe('onboarding.malformedCode')
    expect(await getHubChainAnchor('hub-1')).toBeNull()
    expect(page.redeemed).toBe(0)
  })

  it('a bare code pins nothing', async () => {
    page.search = { code: CODE }
    page.redeem = admittedTo('hub-1')
    await redeemThroughThePage('onboarding-download-backup')
    expect(await getHubChainAnchor('hub-1')).toBeNull()
  })
})

/**
 * The path a volunteer actually takes (#3975): the invite link is pasted into
 * the code screen, not opened as a route, so it goes through handleCodeSubmit
 * rather than the `?code=` validation above.
 */
describe('a pasted invite link\'s anchor', () => {
  const link = (...anchors: string[]) =>
    `${getHubOrigin()}/onboarding?code=${CODE}${anchors.map(a => `&anchor=${a}`).join('')}`

  async function paste(text: string) {
    page.search = {}
    render(<Onboarding />)
    fireEvent.change(await screen.findByTestId('invite-code-input'), { target: { value: text } })
    fireEvent.click(screen.getByTestId('invite-code-submit'))
  }

  it('is pinned when the code\'s validation names the anchor\'s hub', async () => {
    page.redeem = admittedTo('hub-1')
    await paste(link(`hub-1.7.${HASH}`))
    await createPinAndRedeem('onboarding-download-backup')
    expect(await getHubChainAnchor('hub-1')).toEqual(PINNED)
  })

  it.each([
    ['names another hub', 'hub-2'],
    ['names no hub', undefined],
  ])('is refused before anything is pinned or sent when the code\'s validation %s', async (_name, validatedHub) => {
    page.validatedHub = validatedHub
    page.redeem = admittedTo('hub-1')
    await paste(link(`hub-1.7.${HASH}`))
    const issue = await screen.findByTestId('invite-code-error')
    expect(issue.dataset.reason).toBe('hubMismatch')
    expect(page.validated).toBe(1)
    expect(screen.queryByTestId('onboarding-get-started')).toBeNull()
    expect(await getHubChainAnchor('hub-1')).toBeNull()
    expect(await getHubChainAnchor('hub-2')).toBeNull()
    expect(page.redeemed).toBe(0)
  })

  it.each([
    ['a short hash', [`hub-1.7.${'c'.repeat(63)}`]],
    ['an empty anchor', ['']],
    ['a repeated anchor', [`hub-1.7.${HASH}`, `hub-1.7.${HASH}`]],
    ['two different anchors', [`hub-1.7.${HASH}`, `hub-2.9.${'d'.repeat(64)}`]],
  ])('is refused as malformed, never redeemed as a bare code: %s', async (_name, anchors) => {
    page.redeem = admittedTo('hub-1')
    await paste(link(...anchors))
    const issue = await screen.findByTestId('invite-code-error')
    expect(issue.dataset.reason).toBe('malformed')
    expect(page.validated).toBe(0)
    expect(screen.queryByTestId('onboarding-get-started')).toBeNull()
    expect(await getHubChainAnchor('hub-1')).toBeNull()
    expect(await getHubChainAnchor('hub-2')).toBeNull()
    expect(page.redeemed).toBe(0)
  })
})
