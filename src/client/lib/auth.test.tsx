import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor, cleanup } from '@testing-library/react'
import { AuthProvider, useAuth } from './auth'
import * as keyManager from './key-manager'

const { loadHubChainMock, chainListeners, ensureDeviceIdentityMock, MockApiError, configState } = vi.hoisted(() => {
  class MockApiError extends Error {
    constructor(public status: number, public body: string) {
      super(`API error ${status}: ${body}`)
      this.name = 'ApiError'
    }
  }
  return {
    loadHubChainMock: vi.fn(),
    chainListeners: new Set<(hubId: string, status: unknown) => void>(),
    ensureDeviceIdentityMock: vi.fn(),
    MockApiError,
    configState: { currentHubId: undefined as string | undefined },
  }
})

vi.mock('./platform', async importOriginal => ({
  ...(await importOriginal<typeof import('./platform')>()),
  deviceImportAndLoad: vi.fn(async () => ({
    state: {
      signingPubkeyHex: 'mock-pubkey',
      encryptionPubkeyHex: 'mock-enc-pubkey',
      deviceId: 'mock-device',
    }
  })),
  isValidSeedHex: vi.fn((hex: string) => /^[0-9a-f]{64}$/i.test(hex)),
  persistAndUnlockDeviceKeys: vi.fn(),
  lockCrypto: vi.fn(async () => {}),
  createAuthToken: vi.fn(async () => JSON.stringify({ timestamp: Date.now(), token: 'mock-token' })),
  hasStoredKey: vi.fn(() => false),
}))

vi.mock('./api', () => ({
  getMe: vi.fn(async () => ({
    pubkey: 'mock-pubkey',
    roles: ['volunteer'],
    permissions: ['notes:read', 'notes:write'],
    primaryRole: { name: 'Volunteer' },
    name: 'Test User',
    transcriptionEnabled: true,
    spokenLanguages: ['en'],
    uiLanguage: 'en',
    profileCompleted: true,
    onBreak: false,
    callPreference: 'phone',
    adminDecryptionPubkey: 'admin-pubkey',
    serverEventKeys: [],
    eventKeyEpoch: undefined,
    eventKeyEpochDuration: undefined,
    webauthnRequired: false,
    webauthnRegistered: false,
  })),
  ApiError: MockApiError,
  login: vi.fn(),
  logout: vi.fn(),
  updateMyAvailability: vi.fn(),
  setOnAuthExpired: vi.fn(),
  setOnApiActivity: vi.fn(),
}))

// AuthProvider reads the active hub from ConfigContext; drive it directly.
vi.mock('./config', () => ({
  useConfig: () => ({
    currentHubId: configState.currentHubId,
    refreshMemberHubs: vi.fn(async () => {}),
    clearMemberHubs: vi.fn(),
  }),
  forgetHubPreference: vi.fn(),
}))

// Unlocking runs the sign-in identity check, which reads the user's sigchain
// from the server; its behaviour is covered by user-identity.test.ts. Here only
// the hand-off is asserted, so no request leaves the test.
vi.mock('./user-identity', () => ({
  // The unlock hands the user to the identity driver (#4083), which runs the check
  // and keeps retrying an unfinished setup; here it runs the check once.
  driveDeviceIdentity: (userPubkey: string, onError: (err: unknown) => void) => {
    Promise.resolve(ensureDeviceIdentityMock(userPubkey)).catch(onError)
    return () => {}
  },
}))

// Hub permissions are the verified CHAIN's (#3133): the crate's verdict is
// stood in for here; chainPermissionsFor is the real one.
vi.mock('./hub-chain', async importOriginal => ({
  ...(await importOriginal<typeof import('./hub-chain')>()),
  loadHubChain: loadHubChainMock,
  hubChainStatus: () => undefined,
  onHubChainStatus: (l: (hubId: string, status: unknown) => void) => {
    chainListeners.add(l)
    return () => chainListeners.delete(l)
  },
}))

vi.mock('./webauthn', () => ({
  loginWithPasskey: vi.fn(async () => ({ token: 'passkey-token', pubkey: 'passkey-pubkey' })),
}))

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <AuthProvider>{children}</AuthProvider>
)

beforeEach(() => {
  keyManager.lock()
  sessionStorage.clear()
  localStorage.clear()
  configState.currentHubId = undefined
  loadHubChainMock.mockReset()
  chainListeners.clear()
  ensureDeviceIdentityMock.mockReset()
  ensureDeviceIdentityMock.mockResolvedValue(undefined)
})

// No vitest globals, so Testing Library does not unmount on its own: without
// this every earlier test's provider stays mounted and reacts to the next
// test's unlock.
afterEach(() => cleanup())

describe('useAuth initial state', () => {
  it('starts with loading state', () => {
    const { result } = renderHook(() => useAuth(), { wrapper })
    expect(result.current.isAuthenticated).toBe(false)
    expect(result.current.isKeyUnlocked).toBe(false)
  })

  it('has empty roles and permissions initially', () => {
    const { result } = renderHook(() => useAuth(), { wrapper })
    expect(result.current.roles).toEqual([])
    expect(result.current.permissions).toEqual([])
  })

  it('has default preferences', () => {
    const { result } = renderHook(() => useAuth(), { wrapper })
    expect(result.current.callPreference).toBe('phone')
    expect(result.current.onBreak).toBe(false)
    expect(result.current.transcriptionEnabled).toBe(true)
  })
})

describe('useAuth hasPermission', () => {
  it('returns false for unknown permission', () => {
    const { result } = renderHook(() => useAuth(), { wrapper })
    expect(result.current.hasPermission('admin:all')).toBe(false)
  })

  it('returns true for matching permission', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })

    await act(async () => {
      await result.current.signIn('a'.repeat(64), '12345678')
    })

    await act(async () => {})
    await act(async () => {})
    expect(result.current.hasPermission('notes:read')).toBe(true)
    // The unlock hands the signed-in user to the identity check, exactly once.
    expect(ensureDeviceIdentityMock).toHaveBeenCalledTimes(1)
    expect(ensureDeviceIdentityMock).toHaveBeenCalledWith('mock-pubkey')
  })
})

describe('useAuth isAdmin', () => {
  it('returns false for non-admin', () => {
    const { result } = renderHook(() => useAuth(), { wrapper })
    expect(result.current.isAdmin).toBe(false)
  })
})

describe('useAuth signOut', () => {
  it('clears all state on signOut', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })

    await act(async () => {
      await result.current.signIn('a'.repeat(64), '12345678')
    })

    await act(async () => {})

    act(() => {
      result.current.signOut()
    })

    expect(result.current.isAuthenticated).toBe(false)
    expect(result.current.isKeyUnlocked).toBe(false)
    expect(result.current.publicKey).toBeNull()
    expect(result.current.roles).toEqual([])
    expect(result.current.permissions).toEqual([])
    expect(result.current.sessionExpired).toBe(false)
    expect(result.current.sessionExpiring).toBe(false)
  })

  it('removes session token on signOut', async () => {
    sessionStorage.setItem('llamenos-session-token', 'test-token')

    const { result } = renderHook(() => useAuth(), { wrapper })

    act(() => {
      result.current.signOut()
    })

    expect(sessionStorage.getItem('llamenos-session-token')).toBeNull()
  })

  it('removes draft keys on signOut', async () => {
    localStorage.setItem('llamenos-draft:1', 'draft1')
    localStorage.setItem('llamenos-draft:2', 'draft2')
    localStorage.setItem('llamenos-other', 'other')

    const { result } = renderHook(() => useAuth(), { wrapper })

    act(() => {
      result.current.signOut()
    })

    expect(localStorage.getItem('llamenos-draft:1')).toBeNull()
    expect(localStorage.getItem('llamenos-draft:2')).toBeNull()
    expect(localStorage.getItem('llamenos-other')).toBe('other')
  })
})

describe('useAuth lockKey', () => {
  it('locks key but keeps session', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })

    await act(async () => {
      await result.current.signIn('a'.repeat(64), '12345678')
    })

    await act(async () => {})

    act(() => {
      result.current.lockKey()
    })

    expect(result.current.isKeyUnlocked).toBe(false)
    expect(result.current.hasDeviceKey).toBe(false)
  })
})

describe('useAuth session expiry', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('tracks session expiry state', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })

    await act(async () => {
      await result.current.signIn('a'.repeat(64), '12345678')
    })

    expect(result.current.sessionExpired).toBe(false)
    expect(result.current.sessionExpiring).toBe(false)
  })
})

describe('useAuth toggleBreak', () => {
  it('toggles break state', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })

    await act(async () => {
      await result.current.signIn('a'.repeat(64), '12345678')
    })

    expect(result.current.onBreak).toBe(false)

    await act(async () => {
      await result.current.toggleBreak()
    })

    expect(result.current.onBreak).toBe(true)
  })
})

describe('useAuth error handling', () => {
  it('sets error on invalid seed', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })

    await act(async () => {
      await result.current.signIn('invalid', '12345678')
    })

    await waitFor(() => {
      expect(result.current.error).toBe('Invalid secret key')
    })
    expect(result.current.isLoading).toBe(false)
  })

  it('clears error on successful signIn after failure', async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })

    await act(async () => {
      await result.current.signIn('invalid', '12345678')
    })

    await waitFor(() => {
      expect(result.current.error).toBe('Invalid secret key')
    })

    await act(async () => {
      await result.current.signIn('a'.repeat(64), '12345678')
    })

    await waitFor(() => {
      expect(result.current.error).toBeNull()
    })
  })
})

describe('per-hub UI permissions come from the verified hub chain (#1101, #3133)', () => {
  const seed = 'a'.repeat(64)
  // The account holds BOTH hubs' authority in /auth/me's union: notes:read, notes:write.
  const perHub: Record<string, string[]> = {
    'hub-A': ['notes:read', 'settings:manage'],
    'hub-B': ['calls:answer'],
  }
  /** A verified chain of `hubId` that lists `mock-pubkey` with `permissions`. */
  const verifiedWith = (hubId: string, permissions: string[]) => ({
    kind: 'verified' as const,
    at: Date.now(),
    alerts: [],
    verified: {
      hub: hubId,
      head: { seq: 3, hash: 'c'.repeat(64) },
      stateHash: 'd'.repeat(64),
      alerts: [],
      state: { bootstrap: 0, founder: 'e'.repeat(64), members: permissions.length > 0 ? [{ user: 'mock-pubkey', bundles: ['b'], permissions }] : [], bundles: [] },
    },
  })
  /** The chain's verdict on `hubId` arrives (as the one entry point announces it). */
  const announce = (hubId: string, status: unknown) => { for (const l of chainListeners) l(hubId, status) }
  const answerPerHub = () =>
    loadHubChainMock.mockImplementation(async (hubId: string) => {
      const status = verifiedWith(hubId, perHub[hubId] ?? [])
      announce(hubId, status)
      return status
    })

  async function signedIn() {
    const view = renderHook(() => useAuth(), { wrapper })
    await act(async () => {
      await view.result.current.signIn(seed, '12345678')
    })
    return view
  }

  it('two hubs give two different answers for the same account', async () => {
    answerPerHub()
    configState.currentHubId = 'hub-A'
    const { result, rerender } = await signedIn()

    await waitFor(() => expect(result.current.hasPermission('settings:manage')).toBe(true))
    expect(result.current.isAdmin).toBe(true)
    expect(result.current.hasPermission('calls:answer')).toBe(false)
    expect(loadHubChainMock).toHaveBeenCalledWith('hub-A')

    configState.currentHubId = 'hub-B'
    rerender()
    await waitFor(() => expect(result.current.hasPermission('calls:answer')).toBe(true))
    expect(result.current.isAdmin).toBe(false)
    expect(result.current.hasPermission('settings:manage')).toBe(false)
    // notes:read is in the account-wide union but not granted in hub-B's chain.
    expect(result.current.hasPermission('notes:read')).toBe(false)
  })

  it('never leaks the account-wide union into a hub', async () => {
    answerPerHub()
    configState.currentHubId = 'hub-B'
    const { result } = await signedIn()
    await waitFor(() => expect(result.current.hasPermission('calls:answer')).toBe(true))

    expect(result.current.permissions).toEqual(['calls:answer'])
    expect(result.current.accountPermissions).toEqual(['notes:read', 'notes:write'])
    // The account-wide gate (relay re-wrap and other all-hubs work) still sees the union.
    expect(result.current.hasAccountPermission('notes:write')).toBe(true)
    expect(result.current.hasPermission('notes:write')).toBe(false)
  })

  it("keeps the account's instance-level authority in a hub, which no chain can grant, and nothing hub-level beyond the chain", async () => {
    // A super-admin: '*' across the deployment. The hub's chain grants them the hub-admin
    // bundle — and could never grant `system:manage-hubs`, since no bundle carries an
    // instance-level permission. The Hubs page is gated on it.
    const { getMe } = await import('./api')
    const me = await vi.mocked(getMe).getMockImplementation()!()
    vi.mocked(getMe).mockResolvedValue({ ...me, permissions: ['*'] })
    try {
      answerPerHub()
      configState.currentHubId = 'hub-A'
      const { result } = await signedIn()
      await waitFor(() => expect(result.current.hasPermission('settings:manage')).toBe(true))
      expect(result.current.hasPermission('system:manage-hubs')).toBe(true)
      // Instance-level only: hub-level authority is still the chain's alone.
      expect(result.current.hasPermission('calls:answer')).toBe(false)
      expect(result.current.permissions).not.toContain('*')
    } finally {
      vi.mocked(getMe).mockImplementation(async () => me)
    }
  })

  it('offers nothing in a hub until its chain is verified', async () => {
    loadHubChainMock.mockImplementation(() => new Promise(() => {}))
    configState.currentHubId = 'hub-A'
    const { result } = await signedIn()

    await waitFor(() => expect(loadHubChainMock).toHaveBeenCalled())
    // Fail closed: the union would offer notes:read here before the chain said so.
    expect(result.current.permissions).toEqual([])
    expect(result.current.isAdmin).toBe(false)

    await act(async () => { announce('hub-A', verifiedWith('hub-A', ['notes:read'])) })
    await waitFor(() => expect(result.current.permissions).toEqual(['notes:read']))
  })

  it('grants nothing for a forked or refused chain, nor to a user the chain does not list (a pending member)', async () => {
    configState.currentHubId = 'hub-A'
    loadHubChainMock.mockImplementation(async () => ({ kind: 'fork', detail: 'x' }))
    const { result } = await signedIn()
    await waitFor(() => expect(loadHubChainMock).toHaveBeenCalled())
    await act(async () => { announce('hub-A', { kind: 'fork', detail: 'x' }) })
    expect(result.current.permissions).toEqual([])
    await act(async () => { announce('hub-A', verifiedWith('hub-A', [])) })
    expect(result.current.permissions).toEqual([])
    expect(result.current.hasAccountPermission('notes:read')).toBe(true)
  })

  it('a later verdict — a role link appended, a re-check — updates the hub at once', async () => {
    answerPerHub()
    configState.currentHubId = 'hub-A'
    const { result } = await signedIn()
    await waitFor(() => expect(result.current.permissions).toEqual(perHub['hub-A']))
    await act(async () => { announce('hub-A', verifiedWith('hub-A', ['notes:read'])) })
    await waitFor(() => expect(result.current.permissions).toEqual(['notes:read']))
    expect(result.current.isAdmin).toBe(false)
  })

  it('uses the account-wide set when no hub is active', async () => {
    const { result } = await signedIn()
    await waitFor(() => expect(result.current.permissions).toEqual(['notes:read', 'notes:write']))
    expect(loadHubChainMock).not.toHaveBeenCalled()
  })

  it('signOut drops every hub\'s answers', async () => {
    answerPerHub()
    configState.currentHubId = 'hub-A'
    const { result } = await signedIn()
    await waitFor(() => expect(result.current.isAdmin).toBe(true))

    act(() => { result.current.signOut() })
    await waitFor(() => expect(result.current.permissions).toEqual([]))
    expect(result.current.isAdmin).toBe(false)
    expect(result.current.accountPermissions).toEqual([])
  })
})
