import { useState, useCallback, useRef, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from '@tanstack/react-router'
import { useAuth } from '@/lib/auth'
import { useConfig } from '@/lib/config'
import { completeFounding, signGenesis } from '@/lib/hub-chain'
import { useToast } from '@/lib/toast'
import {
  getSetupState,
  saveSetupDraft,
  completeSetup,
  listHubs,
  setActiveHub,
} from '@/lib/api'
import * as keyManager from '@/lib/key-manager'
import { KeyWipeFailedError } from '@/lib/platform'
import { ensureDeviceRegistered } from '@/lib/device-registration'
import type { ChannelType } from '@shared/types'
import { SETUP_STEP_IDS, type SetupDraft } from '@protocol/schemas/settings'
import type { TelephonyProviderConfig, WhatsAppConfig, SignalConfig } from '@shared/types'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { ArrowLeft, ArrowRight, SkipForward, KeyRound } from 'lucide-react'
import { LogoMark } from '@/components/logo-mark'
import { PinInput } from '@/components/pin-input'
import { AdminBootstrap } from './AdminBootstrap'
import { StepIdentity } from './StepIdentity'
import { StepChannels } from './StepChannels'
import { StepProviders } from './StepProviders'
import { StepSettings } from './StepSettings'
import { StepInvite } from './StepInvite'
import { StepSummary } from './StepSummary'

const TOTAL_STEPS = 6
/**
 * The summary completes setup — `POST /api/setup/complete` creates the hub —
 * and inviting comes after it. An invite admits someone into a hub, so the
 * wizard never offers one before the hub exists (#2194).
 */
const SUMMARY_STEP = 4
const INVITE_STEP = 5

export interface SetupData {
  hotlineName: string
  hubUrl: string
  organization: string
  language: string
  selectedChannels: ChannelType[]
  telephonyProvider: Partial<TelephonyProviderConfig> | null
  whatsappConfig: Partial<WhatsAppConfig> | null
  signalConfig: Partial<SignalConfig> | null
  voiceSettings: { queueTimeout: number; voicemailMaxDuration: number }
  messagingSettings: { autoResponse: string; inactivityTimeout: number; maxConcurrent: number }
  reportCategories: string[]
  providerValidated: boolean
  whatsappValidated: boolean
  signalValidated: boolean
}

const DEFAULT_SETUP_DATA: SetupData = {
  hotlineName: '',
  hubUrl: '',
  organization: '',
  language: 'en',
  selectedChannels: [],
  telephonyProvider: null,
  whatsappConfig: null,
  signalConfig: null,
  voiceSettings: { queueTimeout: 60, voicemailMaxDuration: 120 },
  messagingSettings: { autoResponse: '', inactivityTimeout: 60, maxConcurrent: 3 },
  reportCategories: [],
  providerValidated: false,
  whatsappValidated: false,
  signalValidated: false,
}

/** Returns true if the URL is valid HTTPS (or empty — hub URL is optional). */
function isValidHubUrl(url: string): boolean {
  if (!url.trim()) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** Returns a validation error key if the URL is invalid, or null if OK. */
export function validateHubUrl(url: string): string | null {
  if (!url.trim()) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:') return 'errors.hubUrlInsecure'
    if (parsed.protocol !== 'https:') return 'errors.hubUrlInsecure'
    return null
  } catch {
    return 'errors.hubUrlRequired'
  }
}

/**
 * The ranges the server accepts for the quick settings (the same bounds as
 * `setupQuickSettingsSchema`). The wizard holds the admin to them before it
 * completes, so what the summary shows is exactly what comes into force.
 */
export const QUICK_SETTING_RANGES = {
  queueTimeout: { min: 30, max: 300 },
  voicemailMaxDuration: { min: 30, max: 300 },
  inactivityTimeout: { min: 5, max: 1440 },
  maxConcurrent: { min: 1, max: 20 },
} as const

export function inRange(value: number, range: { min: number; max: number }): boolean {
  return Number.isInteger(value) && value >= range.min && value <= range.max
}

/** The channel groups a selection turns on, i.e. which quick settings apply. */
function channelGroups(channels: ChannelType[]) {
  return {
    voice: channels.includes('voice'),
    messaging: channels.includes('sms') || channels.includes('whatsapp') || channels.includes('signal'),
    reports: channels.includes('reports'),
  }
}

/** Whether every quick setting the selected channels ask for is inside its range. */
export function quickSettingsValid(data: SetupData): boolean {
  const groups = channelGroups(data.selectedChannels)
  const r = QUICK_SETTING_RANGES
  if (groups.voice && !(inRange(data.voiceSettings.queueTimeout, r.queueTimeout) && inRange(data.voiceSettings.voicemailMaxDuration, r.voicemailMaxDuration))) return false
  if (groups.messaging && !(inRange(data.messagingSettings.inactivityTimeout, r.inactivityTimeout) && inRange(data.messagingSettings.maxConcurrent, r.maxConcurrent))) return false
  return true
}

/** The quick settings the server puts in force on completion: only the groups the admin was asked about. */
function quickSettingsOf(data: SetupData) {
  const groups = channelGroups(data.selectedChannels)
  const autoResponse = data.messagingSettings.autoResponse.trim()
  return {
    ...(groups.voice ? {
      queueTimeoutSeconds: data.voiceSettings.queueTimeout,
      voicemailMaxSeconds: data.voiceSettings.voicemailMaxDuration,
    } : {}),
    ...(groups.messaging ? {
      inactivityTimeout: data.messagingSettings.inactivityTimeout,
      maxConcurrentPerUser: data.messagingSettings.maxConcurrent,
      ...(autoResponse ? { autoResponse } : {}),
    } : {}),
    ...(groups.reports && data.reportCategories.length > 0 ? { reportCategories: data.reportCategories } : {}),
  }
}

/**
 * The answers worth keeping if the admin leaves and comes back: everything but
 * what a step saves itself. Answers only — where the admin resumes is derived by
 * the server from these and from the settings the deployment holds.
 */
function draftOf(data: SetupData): SetupDraft {
  return {
    hotlineName: data.hotlineName,
    organization: data.organization,
    hubUrl: data.hubUrl,
    language: data.language,
    voiceSettings: data.voiceSettings,
    messagingSettings: data.messagingSettings,
    reportCategories: data.reportCategories,
    selectedChannels: data.selectedChannels,
  }
}

export function SetupWizard({ needsBootstrap = false }: { needsBootstrap?: boolean }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { unlockWithPin, isKeyUnlocked, publicKey } = useAuth()
  const { toast } = useToast()
  const { refreshConfig } = useConfig()
  const [bootstrapComplete, setBootstrapComplete] = useState(
    !needsBootstrap || sessionStorage.getItem('bootstrapComplete') === '1'
  )
  const [step, setStep] = useState(0)
  const [data, setData] = useState<SetupData>(DEFAULT_SETUP_DATA)
  const [saving, setSaving] = useState(false)
  const [pinValue, setPinValue] = useState('')
  const [pinError, setPinError] = useState('')
  const [pinLoading, setPinLoading] = useState(false)
  // null until the async check below has answered: "no key" and "not checked yet"
  // must not look alike, or the progress gate cannot tell when to stop waiting.
  const [hasStoredKey, setHasStoredKey] = useState<boolean | null>(null)
  const [hubId, setHubId] = useState<string | null>(null)
  // Progress is read back from the server once this admin's key is unlocked, so
  // the wizard resumes where it was left (#2195) instead of at an empty step 1.
  const [progressLoaded, setProgressLoaded] = useState(false)
  const stepHeadingRef = useRef<HTMLHeadingElement>(null)
  // The default hub's founding, signed once and kept for every completion
  // attempt. An attempt can found the hub on the server and then fail; its
  // retry must name that same hub, so that the founding policies this device
  // commits (`completeFounding`) are that hub's and this device anchors it.
  const foundingRef = useRef<{ founder: string; hubId: string; founding: Awaited<ReturnType<typeof signGenesis>> } | null>(null)

  // Check for stored keys asynchronously (hasStoredKey is async)
  useEffect(() => {
    if (bootstrapComplete && !isKeyUnlocked) {
      keyManager.hasStoredKey().then(setHasStoredKey)
    }
  }, [bootstrapComplete, isKeyUnlocked])

  useEffect(() => {
    if (!bootstrapComplete || progressLoaded) return
    if (!isKeyUnlocked) {
      // No device key on this device at all: there is nothing to unlock, so no
      // saved progress can be read. Start at the first step, as when the server
      // cannot be reached, instead of waiting on an unlock that cannot happen.
      // With a stored key (or before the check has answered) wait for the PIN.
      if (hasStoredKey === false) setProgressLoaded(true)
      return
    }
    let cancelled = false
    getSetupState()
      .then(state => {
        if (cancelled) return
        const { draft, nextStep } = state
        if (draft) {
          setData(prev => ({
            ...prev,
            hotlineName: draft.hotlineName,
            organization: draft.organization,
            hubUrl: draft.hubUrl,
            language: draft.language,
            voiceSettings: draft.voiceSettings,
            messagingSettings: draft.messagingSettings,
            reportCategories: draft.reportCategories,
            selectedChannels: draft.selectedChannels,
          }))
          // Where THIS admin is, as the server derived it from their answers and
          // the deployment's settings — never a step someone saved.
          setStep(SETUP_STEP_IDS.indexOf(nextStep))
        }
      })
      // No saved progress to read (or the server could not be reached): start at the first step.
      .catch(() => {})
      .finally(() => { if (!cancelled) setProgressLoaded(true) })
    return () => { cancelled = true }
  }, [bootstrapComplete, isKeyUnlocked, hasStoredKey, progressLoaded])

  // Focus step heading on step change
  useEffect(() => {
    // Short delay to let the new step render before focusing
    const timer = setTimeout(() => stepHeadingRef.current?.focus(), 50)
    return () => clearTimeout(timer)
  }, [step])

  // Escape key goes back one step
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // Setup is complete from the invite step on: there is nothing to go back to.
      if (e.key === 'Escape' && step > 0 && step < INVITE_STEP) {
        e.preventDefault()
        setStep(s => s - 1)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [step])

  // After hard refresh, key is locked but stored — need PIN to re-authenticate
  const needsPinUnlock = bootstrapComplete && !isKeyUnlocked && hasStoredKey === true

  async function handlePinUnlock(pin: string) {
    setPinLoading(true)
    setPinError('')
    try {
      const ok = await unlockWithPin(pin)
      if (!ok) {
        setPinError(t('lock.wrongPin', { defaultValue: 'Wrong PIN' }))
        setPinValue('')
      }
    } catch (err) {
      setPinError(
        err instanceof KeyWipeFailedError ? t('lock.wipeFailed')
          : err instanceof Error ? err.message : String(err),
      )
      setPinValue('')
    } finally {
      setPinLoading(false)
    }
  }

  const updateData = useCallback((patch: Partial<SetupData>) => {
    setData(prev => ({ ...prev, ...patch }))
  }, [])

  const canProceed = useCallback(() => {
    switch (step) {
      case 0: return data.hotlineName.trim().length > 0 && (!data.hubUrl || isValidHubUrl(data.hubUrl))
      case 1: return data.selectedChannels.length > 0
      case 3: return quickSettingsValid(data)
      default: return true
    }
  }, [step, data])

  async function handleNext() {
    if (step >= SUMMARY_STEP) return
    setSaving(true)
    try {
      await saveSetupDraft(draftOf(data))
      setStep(s => s + 1)
    } catch {
      toast(t('setup.saveFailed'), 'error')
    } finally {
      setSaving(false)
    }
  }

  function handleBack() {
    if (step > 0 && step <= SUMMARY_STEP) setStep(s => s - 1)
  }

  function handleSkip() {
    if (step < SUMMARY_STEP) setStep(s => s + 1)
  }

  async function handleComplete() {
    // Never found a hub with settings the server would refuse: send the admin
    // back to the step that holds them (it names the values out of range).
    if (!quickSettingsValid(data)) {
      setStep(3)
      toast(t('setup.settingsOutOfRange'), 'error')
      return
    }
    setSaving(true)
    try {
      // The hub this creates is founded by this admin, and they are its READER
      // only through this device's registered encryption key (#1034): inbound
      // messages, notes and reports are sealed to the hub admins' devices. The
      // server refuses to found the hub without one, so register it first —
      // explicitly, not on the unlock effect's schedule. `false` means the key
      // is locked: there is nothing to register, and completing would fail.
      if (!(await ensureDeviceRegistered())) throw new Error('device key locked')
      // This device signs the default hub's genesis (#2963); the server founds
      // the hub with it only if setup creates one. Signed on the first attempt
      // and reused by every retry, so a retry after an attempt that founded the
      // hub and failed names the hub that exists.
      if (!publicKey) throw new Error('device key locked')
      if (foundingRef.current?.founder !== publicKey) {
        const id = crypto.randomUUID()
        foundingRef.current = { founder: publicKey, hubId: id, founding: await signGenesis(id, publicKey) }
      }
      const { hubId, founding } = foundingRef.current
      await completeSetup({
        hub: { id: hubId, genesis: founding.genesis },
        hotlineName: data.hotlineName.trim(),
        settings: quickSettingsOf(data),
        channels: data.selectedChannels,
      })
      sessionStorage.removeItem('bootstrapComplete')
      // The hotline is named and setup is done: the dashboard's checklist and the
      // sign-in screen read both from the config this client fetched at launch.
      await refreshConfig()
      // Activate the hub `POST /api/setup/complete` just created. Read from the
      // AUTHENTICATED hub list, which the server filters to this admin's
      // memberships — `/api/config` no longer publishes a hub roster (#1710),
      // and choosing from an instance-wide list is the defect in #1708. Non-fatal.
      // The invite step names this hub explicitly rather than relying on it.
      try {
        const { hubs } = await listHubs()
        if (hubs.length > 0) {
          setActiveHub(hubs[0].id)
          setHubId(hubs[0].id)
        }
      } catch { /* ignore — hub switching is best-effort */ }
      // The server founded the hub with this device's genesis: commit its bundle
      // policies and take the genesis as this device's anchor. Not when setup
      // found an existing hub (it then ignored the genesis).
      const founded = await listHubs().then(r => r.hubs.some(h => h.id === hubId), () => false)
      if (founded) await completeFounding(hubId, founding.genesis, founding.policies)
      toast(t('setup.complete'), 'success')
      setStep(INVITE_STEP)
    } catch {
      toast(t('setup.completeFailed'), 'error')
    } finally {
      setSaving(false)
    }
  }

  const stepLabels = [
    t('setup.stepIdentity'),
    t('setup.stepChannels'),
    t('setup.stepProviders'),
    t('setup.stepSettings'),
    t('setup.stepSummary'),
    t('setup.stepInvite'),
  ]

  // Show bootstrap step if no admin exists
  if (!bootstrapComplete) {
    return (
      <Card className="w-full max-w-2xl">
        <div className="px-6 pt-6">
          <div className="flex items-center gap-2 mb-4">
            <LogoMark size="sm" />
            <h1 data-testid="page-title" className="text-xl font-bold">{t('setup.bootstrap.title', { defaultValue: 'Create Admin Account' })}</h1>
          </div>
        </div>
        <div className="px-6 py-6">
          <AdminBootstrap onComplete={() => setBootstrapComplete(true)} />
        </div>
      </Card>
    )
  }

  // After hard refresh: key is stored but locked — prompt for PIN
  if (needsPinUnlock) {
    return (
      <Card className="w-full max-w-2xl">
        <div className="px-6 pt-6">
          <div className="flex items-center gap-2 mb-4">
            <LogoMark size="sm" />
            <h1 data-testid="page-title" className="text-xl font-bold">{t('setup.title')}</h1>
          </div>
        </div>
        <div className="px-6 py-6">
          <div className="space-y-6">
            <div className="text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
                <KeyRound className="h-6 w-6 text-primary" />
              </div>
              <h2 className="text-xl font-bold">{t('pin.unlockTitle', { defaultValue: 'Enter your PIN' })}</h2>
              <p className="text-sm text-muted-foreground mt-1">
                {t('setup.pinRequired', { defaultValue: 'Enter your PIN to continue setup.' })}
              </p>
            </div>
            <PinInput
              value={pinValue}
              onChange={setPinValue}
              onComplete={handlePinUnlock}
              error={!!pinError}
              autoFocus
            />
            {pinError && <p role="alert" className="text-center text-sm text-destructive">{pinError}</p>}
            {pinLoading && <p role="status" className="text-center text-sm text-muted-foreground">{t('common.loading')}</p>}
          </div>
        </div>
      </Card>
    )
  }

  if (!progressLoaded) {
    return (
      <Card className="w-full max-w-2xl" data-testid="setup-wizard-loading">
        <div className="px-6 py-6 text-sm text-muted-foreground" role="status">{t('common.loading')}</div>
      </Card>
    )
  }

  return (
    <Card className="w-full max-w-2xl" data-testid="setup-wizard">
      {/* Header */}
      <div className="px-6 pt-6">
        <div className="flex items-center gap-2 mb-4">
          <LogoMark size="sm" />
          <h1 data-testid="page-title" className="text-xl font-bold">{t('setup.title')}</h1>
        </div>
        {/* Progress */}
        <div className="space-y-2">
          <div className="flex justify-between text-xs text-muted-foreground">
            <span>{stepLabels[step]}</span>
            <span>{t('setup.stepOf', { current: step + 1, total: TOTAL_STEPS })}</span>
          </div>
          <div
            className="flex gap-1"
            role="progressbar"
            aria-valuenow={step + 1}
            aria-valuemin={1}
            aria-valuemax={TOTAL_STEPS}
            aria-label={t('setup.stepOf', { current: step + 1, total: TOTAL_STEPS })}
          >
            {Array.from({ length: TOTAL_STEPS }, (_, i) => (
              <div
                key={i}
                className={`h-1.5 flex-1 rounded-full transition-colors ${
                  i <= step ? 'bg-primary' : 'bg-muted'
                }`}
              />
            ))}
          </div>
          {/* Screen reader step announcement */}
          <div className="sr-only" aria-live="polite">
            {t('setup.stepOf', { current: step + 1, total: TOTAL_STEPS })}: {stepLabels[step]}
          </div>
        </div>
      </div>

      {/* Step content */}
      <div className="px-6 py-6" data-testid="setup-step">
        {step === 0 && <StepIdentity data={data} onChange={updateData} headingRef={stepHeadingRef} />}
        {step === 1 && <StepChannels data={data} onChange={updateData} headingRef={stepHeadingRef} />}
        {step === 2 && <StepProviders data={data} onChange={updateData} headingRef={stepHeadingRef} />}
        {step === 3 && <StepSettings data={data} onChange={updateData} headingRef={stepHeadingRef} />}
        {step === SUMMARY_STEP && <StepSummary data={data} onComplete={handleComplete} saving={saving} headingRef={stepHeadingRef} />}
        {step === INVITE_STEP && <StepInvite hubId={hubId} onFinish={() => navigate({ to: '/' })} headingRef={stepHeadingRef} />}
      </div>

      {/* Navigation — the summary and invite steps carry their own buttons */}
      {step < SUMMARY_STEP && (
        <div className="flex items-center justify-between border-t px-6 py-4">
          <Button variant="ghost" onClick={handleBack} disabled={step === 0} data-testid="setup-back-btn">
            <ArrowLeft className="h-4 w-4" />
            {t('common.back')}
          </Button>
          <div className="flex gap-2">
            {step >= 2 && (
              <Button variant="ghost" size="sm" onClick={handleSkip} data-testid="setup-skip-btn">
                <SkipForward className="h-4 w-4" />
                {t('setup.skip')}
              </Button>
            )}
            <Button onClick={handleNext} disabled={!canProceed() || saving} data-testid="setup-next-btn">
              {saving ? t('common.loading') : t('common.next')}
              <ArrowRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </Card>
  )
}
