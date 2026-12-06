import { createContext, useContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react'
import { getConfig, listHubs, setActiveHub, setOnHubGone } from './api'
import { isSupportedCountry, type Country } from 'react-phone-number-input'
import type { EnabledChannels, Hub } from '@shared/types'

interface ConfigContextValue {
  hotlineName: string
  hotlineNumber: string
  channels: EnabledChannels
  setupCompleted: boolean
  needsBootstrap: boolean
  /**
   * The country a national-format phone number is read in, as the deployment
   * configures it (`DEFAULT_PHONE_COUNTRY`, served by `GET /api/config`).
   * `undefined` when the deployment sets none: a phone field then refuses
   * national-format input and asks for the `+` country code. Never defaulted here — a guess
   * turns another country's national number into a valid but wrong one.
   */
  defaultPhoneCountry: Country | undefined
  isLoading: boolean
  /**
   * Hubs the SIGNED-IN user is a member of, name-sorted. Empty until
   * `refreshMemberHubs` has answered — never an instance-wide list.
   */
  hubs: Hub[]
  /** `true` once a membership fetch has succeeded; `false` while unknown. */
  hubsResolved: boolean
  /** Set when the membership fetch failed. Surfaced, never papered over. */
  hubsError: boolean
  currentHubId: string | undefined
  setCurrentHubId: (id: string) => void
  isMultiHub: boolean
  /** Load the authenticated user's hub memberships and resolve the active hub. */
  refreshMemberHubs: () => Promise<void>
  /** Drop membership state (sign-out, session loss). */
  clearMemberHubs: () => void
  /**
   * Remove one hub from the membership snapshot because it no longer exists
   * (the server answered with the HUB_NOT_FOUND code, or this client deleted it). Every
   * member-hub poll reads `hubs`, so this is what stops them asking about it.
   */
  dropMemberHub: (hubId: string) => void
  /**
   * Read the public config again. The values above come from one fetch at
   * launch, so anything that changes them (the setup wizard completing, which
   * names the hotline and flips `setupCompleted`) must ask for it.
   */
  refreshConfig: () => Promise<void>
  /** Server's Ed25519 pubkey for verifying event signatures */
  serverPubkey: string | undefined
  /** WebSocket relay URL */
  wsRelayUrl: string | undefined
}

const defaultChannels: EnabledChannels = {
  voice: true,
  sms: false,
  whatsapp: false,
  signal: false,
  rcs: false,
  telegram: false,
  reports: false,
}

/** Remembers the hub the user last chose, so a relaunch reopens where they were. */
const ACTIVE_HUB_STORAGE_KEY = 'llamenos-active-hub'

function readHubPreference(): string | undefined {
  try {
    return localStorage.getItem(ACTIVE_HUB_STORAGE_KEY) ?? undefined
  } catch {
    return undefined
  }
}

function writeHubPreference(id: string): void {
  try {
    localStorage.setItem(ACTIVE_HUB_STORAGE_KEY, id)
  } catch { /* private mode / blocked storage — the choice just won't persist */ }
}

/**
 * Forget the remembered hub. Called on explicit sign-out: the next user of this
 * device must not inherit a previous volunteer's browsing context.
 */
export function forgetHubPreference(): void {
  try {
    localStorage.removeItem(ACTIVE_HUB_STORAGE_KEY)
  } catch { /* nothing to forget if storage is unavailable */ }
}

/**
 * The Playwright harness pins each worker to its own isolated hub via
 * `addInitScript` (`tests/steps/fixtures.ts`), so parallel workers don't share
 * database state. It is a pin, not a hint: membership resolution never
 * overrides it.
 *
 * This is also why the desktop E2E tier cannot observe #1708 — it never
 * exercises the unpinned path. #1126 tracks closing that blind spot.
 */
function pinnedTestHub(): string | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as Record<string, unknown>).__TEST_WORKER_HUB as string | undefined
}

/**
 * Pick the active hub from the user's OWN memberships.
 *
 * Order: the harness pin, then a hub already active and still a member hub,
 * then the remembered preference if the user is still in it, then the first
 * member hub. `undefined` means the user is in no hub — an explicit state the
 * UI reports, never a hub picked on their behalf.
 *
 * Multi-hub axiom: this decides BROWSING CONTEXT only. Calls, relay events and
 * notifications are received for every hub in `memberHubs` regardless of which
 * one this returns (see `useMemberHubIds`).
 */
function chooseActiveHub(memberHubs: Hub[], current: string | undefined): string | undefined {
  const pinned = pinnedTestHub()
  if (pinned) return pinned
  const isMember = (id: string | undefined) => !!id && memberHubs.some(h => h.id === id)
  if (isMember(current)) return current
  const preferred = readHubPreference()
  if (isMember(preferred)) return preferred
  return memberHubs[0]?.id
}

const ConfigContext = createContext<ConfigContextValue>({
  hotlineName: 'Hotline',
  hotlineNumber: '',
  channels: defaultChannels,
  setupCompleted: true,
  needsBootstrap: false,
  defaultPhoneCountry: undefined,
  isLoading: true,
  hubs: [],
  hubsResolved: false,
  hubsError: false,
  currentHubId: undefined,
  setCurrentHubId: () => {},
  isMultiHub: false,
  refreshMemberHubs: async () => {},
  clearMemberHubs: () => {},
  dropMemberHub: () => {},
  refreshConfig: async () => {},
  serverPubkey: undefined,
  wsRelayUrl: undefined,
})

export function ConfigProvider({ children }: { children: ReactNode }) {
  const [hotlineName, setHotlineName] = useState('Hotline')
  const [hotlineNumber, setHotlineNumber] = useState('')
  const [channels, setChannels] = useState<EnabledChannels>(defaultChannels)
  const [setupCompleted, setSetupCompleted] = useState(true)
  const [needsBootstrap, setNeedsBootstrap] = useState(false)
  const [defaultPhoneCountry, setDefaultPhoneCountry] = useState<Country | undefined>()
  const [isLoading, setIsLoading] = useState(true)
  const [hubs, setHubs] = useState<Hub[]>([])
  const [hubsResolved, setHubsResolved] = useState(false)
  const [hubsError, setHubsError] = useState(false)
  const [currentHubId, setCurrentHubIdState] = useState<string | undefined>(pinnedTestHub)
  const [serverPubkey, setServerPubkey] = useState<string | undefined>()
  const [wsRelayUrl, setWsRelayUrl] = useState<string | undefined>()

  // Read without re-creating refreshMemberHubs on every hub change.
  const currentHubIdRef = useRef(currentHubId)
  currentHubIdRef.current = currentHubId
  // Same for the membership snapshot, which `dropMemberHub` edits.
  const hubsRef = useRef(hubs)
  hubsRef.current = hubs

  // Apply the harness pin to the API client before anything issues a
  // hub-scoped request. Outside tests this is a no-op.
  useEffect(() => {
    const pinned = pinnedTestHub()
    if (pinned) setActiveHub(pinned)
  }, [])

  function setCurrentHubId(id: string) {
    writeHubPreference(id)
    currentHubIdRef.current = id
    setCurrentHubIdState(id)
    setActiveHub(id)
  }

  /**
   * Resolve the active hub from `GET /api/hubs`, which the server filters to the
   * caller's hub roles. Before #1708 this came from the public `/api/config`
   * hub list, on mount, before login — so on any multi-hub deployment the
   * active hub was an arbitrary hub the user was usually not in, and every
   * hub-scoped request 403'd into a benign-looking empty state.
   */
  const refreshMemberHubs = useCallback(async () => {
    let memberHubs: Hub[]
    try {
      memberHubs = (await listHubs()).hubs
    } catch (err) {
      // Loud, not silent: with no membership answer there is no honest active
      // hub, and guessing one is the bug being fixed.
      console.error('[config] failed to load hub memberships', err)
      setHubsError(true)
      return
    }
    const sorted = [...memberHubs].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    const chosen = chooseActiveHub(sorted, currentHubIdRef.current)
    currentHubIdRef.current = chosen
    setHubs(sorted)
    setCurrentHubIdState(chosen)
    setActiveHub(chosen ?? null)
    setHubsError(false)
    setHubsResolved(true)
  }, [])

  const clearMemberHubs = useCallback(() => {
    const pinned = pinnedTestHub()
    setHubs([])
    setHubsResolved(false)
    setHubsError(false)
    currentHubIdRef.current = pinned
    setCurrentHubIdState(pinned)
    setActiveHub(pinned ?? null)
  }, [])

  const dropMemberHub = useCallback((hubId: string) => {
    const remaining = hubsRef.current.filter(h => h.id !== hubId)
    if (remaining.length === hubsRef.current.length) return
    hubsRef.current = remaining
    setHubs(remaining)
    // The active hub may have been the one that went; pick again from the hubs
    // that are left (a harness pin is never overridden).
    if (currentHubIdRef.current === hubId) {
      const chosen = chooseActiveHub(remaining, undefined)
      currentHubIdRef.current = chosen
      setCurrentHubIdState(chosen)
      setActiveHub(chosen ?? null)
    }
  }, [])

  // The API client reports a hub the server says does not exist. Without this a
  // hub deleted elsewhere stays in `hubs` until the next membership refresh, and
  // every poll that walks the member hubs keeps asking about it.
  useEffect(() => {
    setOnHubGone(dropMemberHub)
    return () => setOnHubGone(null)
  }, [dropMemberHub])

  const refreshConfig = useCallback(async () => {
    try {
      const config = await getConfig()
      setHotlineName(config.hotlineName)
      setHotlineNumber(config.hotlineNumber || '')
      if (config.channels) setChannels(config.channels)
      if (config.setupCompleted !== undefined) setSetupCompleted(config.setupCompleted)
      setNeedsBootstrap(!!config.needsBootstrap)
      const phoneCountry = config.defaultPhoneCountry
      setDefaultPhoneCountry(phoneCountry && isSupportedCountry(phoneCountry) ? phoneCountry : undefined)
      const pubkey = config.serverPubkey
      const relayUrl = config.wsRelayUrl
      if (pubkey) setServerPubkey(pubkey)
      if (relayUrl) setWsRelayUrl(relayUrl)
      // Wire Sentry/GlitchTip DSN for crash reporting (if configured server-side)
      if (config.sentryDsn) {
        import('@/lib/crash-reporting').then(({ setSentryDsn }) => {
          setSentryDsn(config.sentryDsn ?? null)
        })
      }
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    refreshConfig().catch(() => {})
  }, [refreshConfig])

  // Set document title
  useEffect(() => {
    if (!isLoading) document.title = hotlineName
  }, [hotlineName, isLoading])

  const isMultiHub = hubs.length > 1

  return (
    <ConfigContext.Provider value={{
      hotlineName, hotlineNumber, channels, setupCompleted,
      needsBootstrap, defaultPhoneCountry, isLoading,
      hubs, hubsResolved, hubsError, currentHubId,
      setCurrentHubId, isMultiHub, refreshMemberHubs, clearMemberHubs, dropMemberHub,
      refreshConfig, serverPubkey, wsRelayUrl,
    }}>
      {children}
    </ConfigContext.Provider>
  )
}

export function useConfig() {
  return useContext(ConfigContext)
}

/** Whether any messaging channel is enabled (SMS, WhatsApp, Signal, or web reports) */
export function useHasMessaging() {
  const { channels } = useConfig()
  return channels.sms || channels.whatsapp || channels.signal || channels.reports
}
