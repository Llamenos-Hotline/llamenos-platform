import type { RelayEventKey } from '@protocol/schemas'
import { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo, type ReactNode } from 'react'
import { ensureDeviceRegistered, resetDeviceRegistrationCache } from '@/lib/device-registration'
import { driveDeviceIdentity } from '@/lib/user-identity'
import { useTranslation } from 'react-i18next'
import {
  deviceImportAndLoad,
  isValidSeedHex,
  persistAndUnlockDeviceKeys,
  createAuthToken,
} from './platform'
import * as keyManager from './key-manager'
import { clearCallNoteDrafts } from './call-note-drafts'
import { ApiError, getApiErrorCode, isDeferredRequest, getMe, login, logout as apiLogout, updateMyAvailability, setOnAuthExpired, setOnApiActivity } from './api'
import { RESTORE_HOLD_CODE } from '@protocol/schemas/common'
import { instancePermissions, permissionGranted } from '@shared/permissions'
import { loginWithPasskey as webauthnLogin } from './webauthn'
import { useConfig, forgetHubPreference } from './config'
import { setErrorToastsSuppressed } from './toast'
import { useHubPermissions } from './hub-permissions'

/** Hub membership changes rarely; a slow refresh avoids needing a relaunch. */
const HUB_MEMBERSHIP_REFRESH_MS = 5 * 60_000

interface AuthState {
  isKeyUnlocked: boolean
  publicKey: string | null
  /**
   * `/auth/me` has answered for this session. Not "holds a role": a pending
   * member (#3133) is signed in with none until an admin device signs them
   * into a hub, and must reach the waiting view, not the login screen.
   */
  profileLoaded: boolean
  roles: string[]
  /** The account-wide union from `/auth/me` — across every hub. Never hub-resolved. */
  accountPermissions: string[]
  primaryRoleName: string | null
  name: string | null
  isLoading: boolean
  error: string | null
  transcriptionEnabled: boolean
  spokenLanguages: string[]
  uiLanguage: string
  profileCompleted: boolean
  onBreak: boolean
  callPreference: 'phone' | 'browser' | 'both'
  /** The E.164 number the organisation rings for this user; empty when none is held (#2192). */
  phone: string
  sessionExpiring: boolean
  sessionExpired: boolean
  adminPubkey: string
  adminDecryptionPubkey: string
  /** Relay-event keys per (hub, epoch), for the hubs this user belongs to (#2999). */
  serverEventKeys: RelayEventKey[]
  eventKeyEpoch: number | undefined
  eventKeyEpochDuration: number | undefined
  webauthnRequired: boolean
  webauthnRegistered: boolean
}

interface AuthContextValue extends AuthState {
  /**
   * What the user may do in the hub being browsed (#1101), as the server resolves
   * it for that hub. Empty until that answer arrives — never the account-wide
   * union, which would offer actions this hub refuses. With no active hub there is
   * nothing hub-specific to resolve, so it is the account-wide set.
   */
  permissions: string[]
  signIn: (seedHex: string, pin: string) => Promise<void>
  loginAfterKeyLoaded: (pubkeyHex: string) => Promise<void>
  signInWithPasskey: () => Promise<void>
  signOut: () => void
  refreshProfile: () => Promise<void>
  toggleBreak: () => Promise<void>
  /**
   * Re-check the session with the server. `'refused'` means the server no longer
   * accepts these credentials at all (a 401 — e.g. this device was revoked, #3945),
   * so renewing again cannot help and the caller should send the user to sign in.
   * `'failed'` is anything else (offline, a 5xx): the session may still be good.
   */
  renewSession: () => Promise<'renewed' | 'refused' | 'failed'>
  unlockWithPin: (pin: string) => Promise<boolean>
  lockKey: () => void
  /** Gates on `permissions` — what the UI may offer in the active hub. */
  hasPermission: (permission: string) => boolean
  /**
   * Gates on the account-wide union. Only for work that acts on ALL member hubs at
   * once (e.g. the assignee re-wrap relay listener): the multi-hub axiom forbids
   * gating that on the hub being browsed. UI gating uses `hasPermission`.
   */
  hasAccountPermission: (permission: string) => boolean
  isAdmin: boolean
  isAuthenticated: boolean
  hasDeviceKey: boolean
  adminPubkey: string
  adminDecryptionPubkey: string
  webauthnEnrollmentRequired: boolean
}

const AuthContext = createContext<AuthContextValue | null>(null)


/**
 * What a failed sign-in tells the user. A sign-in refused by a restore hold
 * (#3729 rule 7) says so by its code: retrying will not help until a hub admin
 * lifts the hold or it lapses.
 */
function signInFailure(err: unknown, t: (key: string) => string): string {
  if (getApiErrorCode(err) === RESTORE_HOLD_CODE) return t('auth.restoreHold')
  return err instanceof Error ? err.message : t('auth.loginFailed')
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const [state, setState] = useState<AuthState>({
    isKeyUnlocked: false,
    publicKey: null,
    profileLoaded: false,
    roles: [],
    accountPermissions: [],
    primaryRoleName: null,
    name: null,
    isLoading: true,
    error: null,
    transcriptionEnabled: true,
    spokenLanguages: ['en'],
    uiLanguage: 'en',
    profileCompleted: true,
    onBreak: false,
    callPreference: 'phone',
    phone: '',
    sessionExpiring: false,
    sessionExpired: false,
    adminPubkey: '',
    adminDecryptionPubkey: '',
    serverEventKeys: [],
    eventKeyEpoch: undefined,
    eventKeyEpochDuration: undefined,
    webauthnRequired: false,
    webauthnRegistered: false,
  })

  const lastApiActivity = useRef(Date.now())

  // Read on every render (not state): a passkey login writes the token to
  // sessionStorage directly, and `isAuthenticated` has always been derived
  // from it this way.
  const hasSessionToken = typeof window !== 'undefined' && !!sessionStorage.getItem('llamenos-session-token')

  // Track API activity — called after each successful request
  const markActivity = useCallback(() => {
    lastApiActivity.current = Date.now()
    setState(s => s.sessionExpiring ? { ...s, sessionExpiring: false } : s)
  }, [])

  // --- Hub memberships ---------------------------------------------------
  // The active hub is BROWSING CONTEXT, and it has to come from the signed-in
  // user's own memberships. Before #1708 `ConfigProvider` chose it on mount
  // from the public `/api/config` hub list — before login, with no reference to
  // the user — so on a multi-hub deployment it was an arbitrary hub the user
  // was usually not in, and the note write, the notes list and the shift poll
  // all 403'd into empty states that looked like "no notes" and "Off Shift".
  //
  // AuthProvider owns the trigger because it is the only place that knows when
  // a session exists; ConfigProvider sits above it and cannot read auth state.
  const { refreshMemberHubs, clearMemberHubs, currentHubId } = useConfig()

  // Per-hub UI permissions (#1101). Authority is per hub (#1064), so the set the UI
  // gates on is the active hub's — not the account-wide union /auth/me returns.
  // `accountPermissions` is the revision: re-reading /auth/me revalidates the hub.
  const hubPermissions = useHubPermissions(state.publicKey, currentHubId, state.accountPermissions)
  // Inside a hub, authority is what the hub's chain grants (#3133) PLUS what the
  // account holds across the deployment, which no chain can grant: a chain bundle
  // never carries an instance-level permission, so without it a super-admin lost
  // `system:manage-hubs` — the Hubs page — in every hub. The server resolves hub
  // context the same way (resolveHubPermissions: super-admin globals + the hub's).
  // Memoised: consumers key effects on this array.
  const permissions = useMemo(
    () => (currentHubId ? [...(hubPermissions ?? []), ...instancePermissions(state.accountPermissions)] : state.accountPermissions),
    [currentHubId, hubPermissions, state.accountPermissions],
  )

  // Listen for key manager lock/unlock events
  useEffect(() => {
    const unsubLock = keyManager.onLock(() => {
      setState(s => ({ ...s, isKeyUnlocked: false }))
    })
    const unsubUnlock = keyManager.onUnlock(() => {
      setState(s => ({
        ...s,
        isKeyUnlocked: true,
        publicKey: keyManager.getPublicKeyHex(),
      }))
    })
    return () => { unsubLock(); unsubUnlock() }
  }, [])

  // Register auth expiry callback — called by api.ts when a 401 is received
  useEffect(() => {
    setOnAuthExpired(() => {
      setState(s => ({
        ...s,
        sessionExpired: true,
        sessionExpiring: false,
        ...(s.isKeyUnlocked ? {} : { profileLoaded: false, roles: [], accountPermissions: [], primaryRoleName: null, name: null }),
      }))
    })
    return () => setOnAuthExpired(null)
  }, [])

  // A fresh unlock starts a new session: error toasts matter again.
  useEffect(() => {
    if (state.isKeyUnlocked) setErrorToastsSuppressed(false)
  }, [state.isKeyUnlocked])

  // Register API activity callback
  useEffect(() => {
    setOnApiActivity(markActivity)
    return () => setOnApiActivity(null)
  }, [markActivity])

  // Register this device's X25519 encryption key with the server.
  //
  // Nothing can HPKE-wrap a message, transcription or call record to a user
  // whose devices carry no X25519 key, and before this the desktop registered
  // no device at all — so every server-written envelope reached the client with
  // no envelope addressed to it and rendered as `[Encrypted]`.
  //
  // Runs once authenticated AND unlocked, because the key lives in Rust
  // CryptoState and `getDevicePubkeys()` returns null while locked.
  useEffect(() => {
    if (!state.publicKey || !state.isKeyUnlocked) return
    let cancelled = false
    ensureDeviceRegistered().catch((err) => {
      if (cancelled) return
      // Loud, not fatal: the session is usable, but E2EE content written while
      // this is failing will not be readable on this device.
      console.error('[auth] device encryption key registration failed', err)
    })
    // Verify this device's identity in the user's chain, finishing a setup that
    // stopped part-way (genesis with no PUK) from the server's head, and keep
    // retrying while it is unfinished (#4083) — IdentitySetupBanner shows the
    // user where it stands. Loud, not fatal: a chain that does not authorise
    // this device under the X-Wing key it holds is reported, never re-keyed (#2496).
    const stopIdentity = driveDeviceIdentity(state.publicKey, (err) => {
      if (isDeferredRequest(err)) console.debug('[auth] device identity: the server was not reached; retrying', err)
      else console.error('[auth] device identity verification failed', err)
    })
    return () => {
      cancelled = true
      stopIdentity()
    }
  }, [state.publicKey, state.isKeyUnlocked])

  // Session expiry warning — check every 60s if idle > 30 min.
  // Server uses sliding expiry (extends 8h on each validated request), so only truly
  // idle sessions expire. The 30-min client threshold gives ample warning.
  useEffect(() => {
    if (!state.isKeyUnlocked && !sessionStorage.getItem('llamenos-session-token')) return
    const interval = setInterval(() => {
      const elapsed = Date.now() - lastApiActivity.current
      const WARN_THRESHOLD = 30 * 60 * 1000 // 30 minutes
      if (elapsed >= WARN_THRESHOLD && !state.sessionExpired) {
        setState(s => ({ ...s, sessionExpiring: true }))
      }
    }, 60_000)
    return () => clearInterval(interval)
  }, [state.isKeyUnlocked, state.sessionExpired])

  // Membership is keyed on "a usable session exists", the same predicate
  // `isAuthenticated` exposes, so it reloads after a sign-in, a session
  // restore and a PIN unlock alike. The slow refresh picks up a hub the user
  // was added to or removed from without a relaunch.
  const sessionUsable = (state.isKeyUnlocked || hasSessionToken) && state.profileLoaded
  useEffect(() => {
    if (!sessionUsable) {
      clearMemberHubs()
      return
    }
    void refreshMemberHubs()
    const interval = setInterval(() => { void refreshMemberHubs() }, HUB_MEMBERSHIP_REFRESH_MS)
    return () => clearInterval(interval)
  }, [sessionUsable, refreshMemberHubs, clearMemberHubs])

  // Restore session on mount
  useEffect(() => {
    let mounted = true
    // Try session token (WebAuthn session) — always try this first
    const sessionToken = sessionStorage.getItem('llamenos-session-token')
    if (sessionToken) {
      getMe()
        .then((me) => {
          if (!mounted) return
          lastApiActivity.current = Date.now()
          setState({
            isKeyUnlocked: keyManager.isUnlocked(),
            publicKey: me.pubkey,
            roles: me.roles || [],
            profileLoaded: true,
            accountPermissions: me.permissions || [],
            primaryRoleName: me.primaryRole?.name || null,
            name: me.name,
            isLoading: false,
            error: null,
            transcriptionEnabled: me.transcriptionEnabled,
            spokenLanguages: me.spokenLanguages || ['en'],
            uiLanguage: me.uiLanguage || 'en',
            profileCompleted: me.profileCompleted ?? true,
            onBreak: me.onBreak ?? false,
            callPreference: me.callPreference ?? 'phone',
            phone: me.phone ?? '',
            adminPubkey: me.adminDecryptionPubkey || '',
            adminDecryptionPubkey: me.adminDecryptionPubkey || '',
            serverEventKeys: me.serverEventKeys,
        eventKeyEpoch: me.eventKeyEpoch,
        eventKeyEpochDuration: me.eventKeyEpochDuration,
            webauthnRequired: me.webauthnRequired ?? false,
            webauthnRegistered: me.webauthnRegistered ?? false,
            sessionExpiring: false,
            sessionExpired: false,
          })
        })
        .catch(() => {
          if (!mounted) return
          sessionStorage.removeItem('llamenos-session-token')
          setState(s => ({ ...s, isLoading: false }))
        })
      return () => { mounted = false }
    }
    // If key manager is already unlocked (e.g., still in memory from tab switch),
    // try to authenticate with Schnorr token
    if (keyManager.isUnlocked()) {
      getMe()
        .then((me) => {
          if (!mounted) return
          lastApiActivity.current = Date.now()
          setState({
            isKeyUnlocked: true,
            publicKey: me.pubkey,
            roles: me.roles || [],
            profileLoaded: true,
            accountPermissions: me.permissions || [],
            primaryRoleName: me.primaryRole?.name || null,
            name: me.name,
            isLoading: false,
            error: null,
            transcriptionEnabled: me.transcriptionEnabled,
            spokenLanguages: me.spokenLanguages || ['en'],
            uiLanguage: me.uiLanguage || 'en',
            profileCompleted: me.profileCompleted ?? true,
            onBreak: me.onBreak ?? false,
            callPreference: me.callPreference ?? 'phone',
            phone: me.phone ?? '',
            adminPubkey: me.adminDecryptionPubkey || '',
            adminDecryptionPubkey: me.adminDecryptionPubkey || '',
            serverEventKeys: me.serverEventKeys,
        eventKeyEpoch: me.eventKeyEpoch,
        eventKeyEpochDuration: me.eventKeyEpochDuration,
            webauthnRequired: me.webauthnRequired ?? false,
            webauthnRegistered: me.webauthnRegistered ?? false,
            sessionExpiring: false,
            sessionExpired: false,
          })
        })
        .catch(() => {
          if (!mounted) return
          keyManager.lock()
          setState(s => ({ ...s, isLoading: false }))
        })
      return () => { mounted = false }
    }
    setState(s => ({ ...s, isLoading: false }))
    return () => { mounted = false }
  }, [])

  // Sign in with Ed25519 seed hex + PIN
  const signIn = useCallback(async (seedHex: string, pin: string) => {
    setState(s => ({ ...s, isLoading: true, error: null }))
    if (!isValidSeedHex(seedHex)) {
      setState(s => ({ ...s, isLoading: false, error: t('auth.invalidKey') }))
      return
    }
    try {
      // Import Ed25519 seed, encrypt with PIN, persist to store
      const encrypted = await deviceImportAndLoad(seedHex, pin, crypto.randomUUID())
      await persistAndUnlockDeviceKeys(encrypted, pin)
      const pubkeyHex = encrypted.state.signingPubkeyHex
      keyManager.markUnlocked(pubkeyHex)
      // Create auth token using CryptoState (device key never leaves Rust)
      const tokenJson = await createAuthToken(Date.now(), 'POST', '/api/auth/login')
      const parsed = JSON.parse(tokenJson) as { timestamp: number; token: string; nonce?: string }
      // Forward the nonce Rust generated and signed — dropping it means the
      // server verifies a message that was never signed (#1389).
      await login(pubkeyHex, parsed.timestamp, parsed.token, parsed.nonce)
      const me = await getMe()
      lastApiActivity.current = Date.now()
      setState({
        isKeyUnlocked: true,
        publicKey: pubkeyHex,
        roles: me.roles || [],
        profileLoaded: true,
        accountPermissions: me.permissions || [],
        primaryRoleName: me.primaryRole?.name || null,
        name: me.name,
        isLoading: false,
        error: null,
        transcriptionEnabled: me.transcriptionEnabled,
        spokenLanguages: me.spokenLanguages || ['en'],
        uiLanguage: me.uiLanguage || 'en',
        profileCompleted: me.profileCompleted ?? true,
        onBreak: me.onBreak ?? false,
        callPreference: me.callPreference ?? 'phone',
        phone: me.phone ?? '',
        adminPubkey: me.adminDecryptionPubkey || '',
        adminDecryptionPubkey: me.adminDecryptionPubkey || '',
        serverEventKeys: me.serverEventKeys,
        eventKeyEpoch: me.eventKeyEpoch,
        eventKeyEpochDuration: me.eventKeyEpochDuration,
        webauthnRequired: me.webauthnRequired ?? false,
        webauthnRegistered: me.webauthnRegistered ?? false,
        sessionExpiring: false,
        sessionExpired: false,
      })
    } catch (err) {
      setState(s => ({
        ...s,
        isLoading: false,
        error: signInFailure(err, t),
      }))
    }
  }, [])

  // Log in after key is already loaded into CryptoState (post-onboarding / post-bootstrap).
  // Do NOT call signIn() in this case — it would try to import the key again (double-encrypt).
  const loginAfterKeyLoaded = useCallback(async (pubkeyHex: string) => {
    setState(s => ({ ...s, isLoading: true, error: null }))
    try {
      // Sync key-manager state so getAuthHeaders() can produce auth tokens
      keyManager.markUnlocked(pubkeyHex)
      const tokenJson = await createAuthToken(Date.now(), 'POST', '/api/auth/login')
      const parsed = JSON.parse(tokenJson) as { timestamp: number; token: string; nonce?: string }
      // Forward the nonce Rust generated and signed — dropping it means the
      // server verifies a message that was never signed (#1389).
      await login(pubkeyHex, parsed.timestamp, parsed.token, parsed.nonce)
      const me = await getMe()
      lastApiActivity.current = Date.now()
      setState({
        isKeyUnlocked: true,
        publicKey: pubkeyHex,
        roles: me.roles || [],
        profileLoaded: true,
        accountPermissions: me.permissions || [],
        primaryRoleName: me.primaryRole?.name || null,
        name: me.name,
        isLoading: false,
        error: null,
        transcriptionEnabled: me.transcriptionEnabled,
        spokenLanguages: me.spokenLanguages || ['en'],
        uiLanguage: me.uiLanguage || 'en',
        profileCompleted: me.profileCompleted ?? true,
        onBreak: me.onBreak ?? false,
        callPreference: me.callPreference ?? 'phone',
        phone: me.phone ?? '',
        adminPubkey: me.adminDecryptionPubkey || '',
        adminDecryptionPubkey: me.adminDecryptionPubkey || '',
        serverEventKeys: me.serverEventKeys,
        eventKeyEpoch: me.eventKeyEpoch,
        eventKeyEpochDuration: me.eventKeyEpochDuration,
        webauthnRequired: me.webauthnRequired ?? false,
        webauthnRegistered: me.webauthnRegistered ?? false,
        sessionExpiring: false,
        sessionExpired: false,
      })
    } catch (err) {
      setState(s => ({
        ...s,
        isLoading: false,
        error: signInFailure(err, t),
      }))
    }
  }, [])

  // Unlock with PIN (primary day-to-day auth)
  const unlockWithPin = useCallback(async (pin: string): Promise<boolean> => {
    const pubkey = await keyManager.unlock(pin)
    if (!pubkey) return false

    try {
      const me = await getMe()
      lastApiActivity.current = Date.now()
      setState({
        isKeyUnlocked: true,
        publicKey: pubkey,
        roles: me.roles || [],
        profileLoaded: true,
        accountPermissions: me.permissions || [],
        primaryRoleName: me.primaryRole?.name || null,
        name: me.name,
        isLoading: false,
        error: null,
        transcriptionEnabled: me.transcriptionEnabled,
        spokenLanguages: me.spokenLanguages || ['en'],
        uiLanguage: me.uiLanguage || 'en',
        profileCompleted: me.profileCompleted ?? true,
        onBreak: me.onBreak ?? false,
        callPreference: me.callPreference ?? 'phone',
        phone: me.phone ?? '',
        adminPubkey: me.adminDecryptionPubkey || '',
        adminDecryptionPubkey: me.adminDecryptionPubkey || '',
        serverEventKeys: me.serverEventKeys,
        eventKeyEpoch: me.eventKeyEpoch,
        eventKeyEpochDuration: me.eventKeyEpochDuration,
        webauthnRequired: me.webauthnRequired ?? false,
        webauthnRegistered: me.webauthnRegistered ?? false,
        sessionExpiring: false,
        sessionExpired: false,
      })
      return true
    } catch (err) {
      keyManager.lock()
      // A sign-in a restore hold refuses is no wrong PIN: say why (#3729 rule 7).
      if (getApiErrorCode(err) === RESTORE_HOLD_CODE) throw new Error(t('auth.restoreHold'))
      return false
    }
  }, [])

  const lockKey = useCallback(() => {
    keyManager.lock()
  }, [])

  const signInWithPasskey = useCallback(async () => {
    setState(s => ({ ...s, isLoading: true, error: null }))
    try {
      const { token, pubkey } = await webauthnLogin()
      // Store session token (not device key — user doesn't have it)
      sessionStorage.setItem('llamenos-session-token', token)
      const me = await getMe()
      lastApiActivity.current = Date.now()
      setState({
        isKeyUnlocked: false, // No device key available — crypto locked
        publicKey: pubkey,
        roles: me.roles || [],
        profileLoaded: true,
        accountPermissions: me.permissions || [],
        primaryRoleName: me.primaryRole?.name || null,
        name: me.name,
        isLoading: false,
        error: null,
        transcriptionEnabled: me.transcriptionEnabled,
        spokenLanguages: me.spokenLanguages || ['en'],
        uiLanguage: me.uiLanguage || 'en',
        profileCompleted: me.profileCompleted ?? true,
        onBreak: me.onBreak ?? false,
        callPreference: me.callPreference ?? 'phone',
        phone: me.phone ?? '',
        adminPubkey: me.adminDecryptionPubkey || '',
        adminDecryptionPubkey: me.adminDecryptionPubkey || '',
        serverEventKeys: me.serverEventKeys,
        eventKeyEpoch: me.eventKeyEpoch,
        eventKeyEpochDuration: me.eventKeyEpochDuration,
        webauthnRequired: me.webauthnRequired ?? false,
        webauthnRegistered: me.webauthnRegistered ?? false,
        sessionExpiring: false,
        sessionExpired: false,
      })
    } catch (err) {
      setState(s => ({
        ...s,
        isLoading: false,
        error: getApiErrorCode(err) === RESTORE_HOLD_CODE ? t('auth.restoreHold') : err instanceof Error ? err.message : t('auth.passkeyLoginFailed'),
      }))
    }
  }, [])

  const refreshProfile = useCallback(async () => {
    try {
      const me = await getMe()
      lastApiActivity.current = Date.now()
      setState(s => ({
        ...s,
        name: me.name,
        roles: me.roles || [],
        profileLoaded: true,
        accountPermissions: me.permissions || [],
        primaryRoleName: me.primaryRole?.name || null,
        publicKey: me.pubkey,
        transcriptionEnabled: me.transcriptionEnabled,
        spokenLanguages: me.spokenLanguages || ['en'],
        uiLanguage: me.uiLanguage || 'en',
        profileCompleted: me.profileCompleted ?? true,
        onBreak: me.onBreak ?? false,
        callPreference: me.callPreference ?? 'phone',
        phone: me.phone ?? '',
        adminPubkey: me.adminDecryptionPubkey || '',
        adminDecryptionPubkey: me.adminDecryptionPubkey || '',
        serverEventKeys: me.serverEventKeys,
        eventKeyEpoch: me.eventKeyEpoch,
        eventKeyEpochDuration: me.eventKeyEpochDuration,
        webauthnRequired: me.webauthnRequired ?? false,
        webauthnRegistered: me.webauthnRegistered ?? false,
        sessionExpiring: false,
        sessionExpired: false,
      }))
    } catch {
      // ignore — if the refresh fails the user stays on the current page
    }
  }, [])

  const renewSession = useCallback(async (): Promise<'renewed' | 'refused' | 'failed'> => {
    try {
      const me = await getMe()
      lastApiActivity.current = Date.now()
      setState(s => ({
        ...s,
        name: me.name,
        roles: me.roles || [],
        profileLoaded: true,
        accountPermissions: me.permissions || [],
        primaryRoleName: me.primaryRole?.name || null,
        publicKey: me.pubkey,
        transcriptionEnabled: me.transcriptionEnabled,
        spokenLanguages: me.spokenLanguages || ['en'],
        uiLanguage: me.uiLanguage || 'en',
        profileCompleted: me.profileCompleted ?? true,
        onBreak: me.onBreak ?? false,
        callPreference: me.callPreference ?? 'phone',
        phone: me.phone ?? '',
        adminPubkey: me.adminDecryptionPubkey || '',
        adminDecryptionPubkey: me.adminDecryptionPubkey || '',
        serverEventKeys: me.serverEventKeys,
        eventKeyEpoch: me.eventKeyEpoch,
        eventKeyEpochDuration: me.eventKeyEpochDuration,
        webauthnRequired: me.webauthnRequired ?? false,
        webauthnRegistered: me.webauthnRegistered ?? false,
        sessionExpiring: false,
        sessionExpired: false,
      }))
      return 'renewed'
    } catch (err) {
      // Renewal failed — session truly expired
      setState(s => ({ ...s, sessionExpired: true, sessionExpiring: false }))
      return err instanceof ApiError && err.status === 401 ? 'refused' : 'failed'
    }
  }, [])

  const toggleBreak = useCallback(async () => {
    const newValue = !state.onBreak
    try {
      await updateMyAvailability(newValue)
      setState(s => ({ ...s, onBreak: newValue }))
    } catch {
      // ignore — toast handled by caller
      throw new Error(t('auth.failedUpdateAvailability'))
    }
  }, [state.onBreak])

  const signOut = useCallback(() => {
    // Polls still in flight are answered 401 once the session is revoked; their
    // error toasts would pile up on the login screen (#2115).
    setErrorToastsSuppressed(true)
    // Revoke server-side session token before clearing local state
    apiLogout()
    keyManager.lock()
    // The next user of this device must not see this volunteer's unsaved call note.
    clearCallNoteDrafts()
    resetDeviceRegistrationCache()
    sessionStorage.removeItem('llamenos-session-token')
    // The next user of this device must not inherit this volunteer's hub.
    forgetHubPreference()
    // Clean up encrypted drafts from localStorage
    const draftKeys = Object.keys(localStorage).filter(k => k.startsWith('llamenos-draft:'))
    draftKeys.forEach(k => localStorage.removeItem(k))
    setState({
      isKeyUnlocked: false,
      publicKey: null,
      profileLoaded: false,
      roles: [],
      accountPermissions: [],
      primaryRoleName: null,
      name: null,
      isLoading: false,
      error: null,
      transcriptionEnabled: true,
      spokenLanguages: ['en'],
      uiLanguage: 'en',
      profileCompleted: true,
      onBreak: false,
      callPreference: 'phone',
      phone: '',
      adminPubkey: '',
      adminDecryptionPubkey: '',
      serverEventKeys: [],
      eventKeyEpoch: undefined,
      eventKeyEpochDuration: undefined,
      webauthnRequired: false,
      webauthnRegistered: false,
      sessionExpiring: false,
      sessionExpired: false,
    })
  }, [])

  const value: AuthContextValue = {
    ...state,
    permissions,
    signIn,
    loginAfterKeyLoaded,
    signInWithPasskey,
    signOut,
    refreshProfile,
    toggleBreak,
    renewSession,
    unlockWithPin,
    lockKey,
    hasPermission: (permission: string) => permissionGranted(permissions, permission),
    hasAccountPermission: (permission: string) => permissionGranted(state.accountPermissions, permission),
    isAdmin: permissionGranted(permissions, 'settings:manage'),
    isAuthenticated: sessionUsable,
    hasDeviceKey: state.isKeyUnlocked,
    webauthnEnrollmentRequired: state.webauthnRequired && !state.webauthnRegistered,
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
