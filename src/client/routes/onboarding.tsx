import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState, useEffect, useRef, useCallback, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useAuth } from '@/lib/auth'
import { useConfig } from '@/lib/config'
import { validateInvite } from '@/lib/api'
import { getApiBase, getHubOrigin, isAbsoluteUrl, isPackagedTauri } from '@/lib/api-config'
import { leaveServer } from '@/lib/server-switch'
import { INVITE_CODE_LENGTH, normalizeInviteCode, parseInvite } from '@/lib/invite-code'
import { InviteHubMismatchError, inviteAnchorMatchesHub, redeemAnchoredInvite } from '@/lib/hub-chain'
import type { InviteAnchor } from '@protocol/schemas/invites'
import { generateKeypairAndLoad, generateRecoveryKey, createNoncelessAuthToken, type GenerateAndLoadResult } from '@/lib/platform'
import { isValidPin, markUnlocked } from '@/lib/key-manager'
import { initializeUserIdentity } from '@/lib/user-identity'
import { useBackupSave } from '@/lib/use-backup-save'
import { useToast } from '@/lib/toast'
import { useSensitiveCopy } from '@/lib/use-sensitive-copy'
import { setLanguage } from '@/lib/i18n'
import { LANGUAGES } from '@shared/languages'
import { PinInput } from '@/components/pin-input'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Globe, KeyRound, ShieldCheck, ArrowRight, ArrowLeft, Check, Copy, Download, AlertTriangle, Loader2, Server, Ticket } from 'lucide-react'
import { LogoMark } from '@/components/logo-mark'

export const Route = createFileRoute('/onboarding')({
  component: OnboardingRoute,
  // `?code=` comes from an invite link opened in the app — a `llamenos://hub-invite`
  // deep link (__root.tsx) or a link pasted straight into the address. Typed, so a
  // second link arriving while this screen is open re-runs validation.
  validateSearch: (search: Record<string, unknown>): { code?: string; anchor?: string } => ({
    ...(typeof search.code === 'string' && search.code ? { code: search.code } : {}),
    // The inviter's hub-chain anchor the link carries (#3133), read by parseInvite.
    // Present means present: an empty, numeric or repeated `anchor` is kept (as
    // a string that does not parse) so it is refused as malformed, never
    // dropped into a bare code (#3975).
    ...(search.anchor !== undefined ? { anchor: typeof search.anchor === 'string' ? search.anchor : '' } : {}),
  }),
})

/**
 * Onboarding is for a device no one is signed in on (#1166): redeeming an invite
 * mints a brand-new device key and stores it over whatever key this device
 * holds, and the code screen can forget the server. __root.tsx sends a signed-in
 * user on; until that navigation lands nothing here mounts — which matters when
 * the app loads straight onto /onboarding already signed in (a passkey session
 * survives a reload), because a child's mount effects run before the root's
 * redirect does.
 */
function OnboardingRoute() {
  const { isAuthenticated } = useAuth()
  return isAuthenticated ? null : <OnboardingPage />
}

type Step = 'code' | 'loading' | 'error' | 'welcome' | 'pin' | 'keypair' | 'backup' | 'done'

/**
 * Why the server did not accept a code. `retryable`: no verdict about the code
 * arrived at all — rate limiting, a server or proxy error, a refused connection,
 * a TLS pin mismatch or allowlist refusal in the Rust proxy, or a timeout
 * (#1712). The code may be fine, so it is never reported as invalid.
 */
type InviteRefusal =
  | { reason: 'expired' | 'already_used' | 'invalid' }
  | { reason: 'retryable'; retryAfterSeconds?: number }

type InviteCheck =
  | { ok: true; name: string; hubId?: string }
  | ({ ok: false } & InviteRefusal)

/**
 * Why the entry screen is not moving on: a refusal, or one of the two outcomes
 * that are never sent anywhere — `malformed`, or a link naming `otherServer`
 * (the code is a bearer token for that hub, not for the one configured here).
 */
type CodeIssue = InviteRefusal | { reason: 'malformed' } | { reason: 'otherServer'; server: string } | { reason: 'hubMismatch' }

/** Ask the configured server about an already-normalized code. */
async function checkInvite(code: string): Promise<InviteCheck> {
  // validateInvite never throws: every failure to get a verdict is `retryable`.
  const result = await validateInvite(code)
  if (result.outcome === 'valid') {
    return { ok: true, name: result.name, ...(result.hubId ? { hubId: result.hubId } : {}) }
  }
  if (result.outcome === 'invalid') {
    const reason = result.error === 'expired' || result.error === 'already_used' ? result.error : 'invalid'
    return { ok: false, reason }
  }
  return { ok: false, reason: 'retryable', retryAfterSeconds: result.retryAfterSeconds }
}

function inviteErrorMessage(t: TFunction, issue: CodeIssue): string {
  switch (issue.reason) {
    case 'expired': return t('onboarding.expired')
    case 'already_used': return t('onboarding.alreadyUsed')
    case 'invalid': return t('onboarding.invalidCode')
    case 'malformed': return t('onboarding.malformedCode')
    case 'otherServer': return t('onboarding.otherServer', { server: issue.server })
    case 'hubMismatch': return t('onboarding.inviteHubMismatch')
    case 'retryable':
      return issue.retryAfterSeconds
        ? t('onboarding.rateLimitedRetry', { seconds: issue.retryAfterSeconds })
        : t('onboarding.validationUnavailable')
  }
}

function OnboardingPage() {
  const { t, i18n } = useTranslation()
  const { loginAfterKeyLoaded } = useAuth()
  const { hotlineName } = useConfig()
  const { toast } = useToast()
  const copy = useSensitiveCopy()
  const navigate = useNavigate()

  // Opened from an invite link there is a `?code=`; reached from the login
  // screen there is none, and the volunteer pastes the link or code instead.
  const { code: urlCode, anchor: urlAnchor } = Route.useSearch()
  const [inviteCode, setInviteCode] = useState('')
  // The anchor the invite link carried — from the inviter, out of band, so the
  // trusted anchor this device verifies the hub's chain against (§5.7). Set
  // with the code it came with, so a second link never redeems with the first's.
  const [inviteAnchor, setInviteAnchor] = useState<InviteAnchor | null>(null)
  // The hub the server's validation says the code admits into (#3975): the
  // anchor is pinned only for this hub.
  const [inviteHubId, setInviteHubId] = useState<string | undefined>(undefined)
  const [codeInput, setCodeInput] = useState('')
  const [codeIssue, setCodeIssue] = useState<CodeIssue | null>(null)
  const [checkingCode, setCheckingCode] = useState(false)

  const [step, setStep] = useState<Step>(() => (urlCode ? 'loading' : 'code'))
  const [inviteData, setInviteData] = useState<{ name: string } | null>(null)
  const [errorMsg, setErrorMsg] = useState('')
  const [uiLang, setUiLang] = useState(i18n.language || 'en')

  // PIN state
  const [pin1, setPin1] = useState('')
  const [pin2, setPin2] = useState('')
  const [pinStep, setPinStep] = useState<'create' | 'confirm'>('create')
  const [pinError, setPinError] = useState('')

  // Keypair result (no device key in JS state — it lives in Rust/WASM CryptoState)
  const [genResult, setGenResult] = useState<GenerateAndLoadResult | null>(null)

  // Recovery key & backup
  const [recoveryKeyStr, setRecoveryKeyStr] = useState('')
  const [backupAcknowledged, setBackupAcknowledged] = useState(false)
  const { savedPath: backupSavedPath, error: backupError, save: saveBackup } = useBackupSave()

  const langGroupRef = useRef<HTMLDivElement>(null)

  // Language radiogroup keyboard handler
  const handleLangKeyDown = useCallback((e: React.KeyboardEvent, currentIndex: number) => {
    let nextIndex: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault()
      nextIndex = (currentIndex + 1) % LANGUAGES.length
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault()
      nextIndex = (currentIndex - 1 + LANGUAGES.length) % LANGUAGES.length
    }
    if (nextIndex !== null) {
      const lang = LANGUAGES[nextIndex]
      setUiLang(lang.code)
      setLanguage(lang.code)
      const buttons = langGroupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
      buttons?.[nextIndex]?.focus()
    }
  }, [])

  // Validate a `?code=` link on mount (ref survives re-renders but not re-mounts).
  // A transient failure (#1712) offers a retry, which re-runs this.
  const [errorRetryable, setErrorRetryable] = useState(false)
  const validatingRef = useRef(false)

  // A new link (a deep link opened while this screen is up) starts over — but
  // only before this device has minted a key and redeemed an invite. From
  // 'keypair' on, the account exists and the recovery key on screen is the only
  // copy, so a link arriving then is ignored rather than allowed to discard it.
  //
  // Keyed on the anchor as well as the code (#3975): the same code arriving
  // again with a different anchor — or with one where it first had none — is a
  // different link, and redeeming it with the first link's anchor would pin the
  // wrong one or none at all. What the first link validated is cleared, and a
  // validation still in flight for it is discarded when it answers.
  const stepRef = useRef(step)
  stepRef.current = step
  const validationSeq = useRef(0)
  useEffect(() => {
    if (!urlCode) return
    if (stepRef.current === 'keypair' || stepRef.current === 'backup' || stepRef.current === 'done') return
    validationSeq.current++
    validatingRef.current = false
    setInviteCode('')
    setInviteAnchor(null)
    setInviteHubId(undefined)
    setInviteData(null)
    setStep('loading')
  }, [urlCode, urlAnchor])

  const runValidation = useCallback(() => {
    const seq = ++validationSeq.current
    const code = urlCode ? normalizeInviteCode(urlCode) : null
    if (!code) {
      setErrorRetryable(false)
      setStep('error')
      setErrorMsg(t('onboarding.invalidCode'))
      return
    }
    // A link whose anchor does not parse is refused, never redeemed as a bare
    // code (#3975).
    const anchor = urlAnchor !== undefined
      ? parseInvite(`llamenos://hub-invite?code=${encodeURIComponent(code)}&anchor=${encodeURIComponent(urlAnchor)}`)?.anchor
      : null
    if (anchor === undefined) {
      setErrorRetryable(false)
      setStep('error')
      setErrorMsg(inviteErrorMessage(t, { reason: 'malformed' }))
      return
    }
    void checkInvite(code).then(result => {
      // A newer link superseded this one while it was being checked.
      if (seq !== validationSeq.current) return
      if (result.ok && !inviteAnchorMatchesHub(anchor, result.hubId)) {
        // The link pairs this code with another hub's anchor: refused before
        // anything is pinned (#3975, wire spec §5.7).
        setErrorRetryable(false)
        setStep('error')
        setErrorMsg(inviteErrorMessage(t, { reason: 'hubMismatch' }))
        return
      }
      if (result.ok) {
        setInviteCode(code)
        setInviteAnchor(anchor)
        setInviteHubId(result.hubId)
        setInviteData({ name: result.name })
        setStep('welcome')
        return
      }
      setErrorRetryable(result.reason === 'retryable')
      setStep('error')
      setErrorMsg(inviteErrorMessage(t, result))
    })
  }, [urlCode, urlAnchor, t])

  useEffect(() => {
    // Skip if there is no link, or it is already validated / being validated
    if (!urlCode || validatingRef.current || step !== 'loading') return
    validatingRef.current = true
    runValidation()
  }, [urlCode, step, runValidation])

  function handleRetryValidation() {
    validatingRef.current = false
    setStep('loading')
  }

  async function handleCodeSubmit(e: FormEvent) {
    e.preventDefault()
    if (checkingCode) return
    setCodeIssue(null)
    // Trimmed and lowercased before anything else: a trailing newline from a
    // Signal copy must never surface as "invalid code". A pasted invite link
    // gives up its code, and the hub it names must be the one configured here.
    const invite = parseInvite(codeInput)
    if (!invite) {
      setCodeIssue({ reason: 'malformed' })
      return
    }
    if (invite.hubOrigin && invite.hubOrigin !== getHubOrigin()) {
      setCodeIssue({ reason: 'otherServer', server: invite.hubOrigin })
      return
    }
    const { code } = invite
    setCheckingCode(true)
    const result = await checkInvite(code)
    setCheckingCode(false)
    if (result.ok && !inviteAnchorMatchesHub(invite.anchor, result.hubId)) {
      setCodeIssue({ reason: 'hubMismatch' })
      return
    }
    if (result.ok) {
      setInviteCode(code)
      setInviteAnchor(invite.anchor)
      setInviteHubId(result.hubId)
      setInviteData({ name: result.name })
      setStep('welcome')
    } else {
      setCodeIssue(result)
    }
  }

  async function handleChangeServer() {
    try {
      // The same teardown as Settings → server connection. The volunteer types
      // the new address on the first-run screen, so none is handed over.
      await leaveServer(null)
    } catch (err) {
      toast(err instanceof Error ? err.message : t('common.error'), 'error')
    }
  }

  function handlePinComplete(enteredPin: string) {
    if (pinStep === 'create') {
      if (!isValidPin(enteredPin)) {
        setPinError(t('pin.tooShort'))
        return
      }
      setPin1(enteredPin)
      setPinStep('confirm')
      setPin2('')
      setPinError('')
    } else {
      if (enteredPin !== pin1) {
        setPinError(t('pin.mismatch'))
        setPin2('')
        return
      }
      // PIN confirmed, generate keypair
      generateKeypairAndRedeem(enteredPin)
    }
  }

  // Store confirmed PIN for use during completion
  const [confirmedPin, setConfirmedPin] = useState('')

  async function generateKeypairAndRedeem(pin: string) {
    setStep('keypair')
    try {
      // Generate keypair atomically — device key goes directly into Rust/WASM CryptoState, never into JS
      const result = await generateKeypairAndLoad(pin)
      setGenResult(result)
      setConfirmedPin(pin)

      // Prove key ownership: sign the redeem request using CryptoState (device
      // key stays in Rust). `/api/invites/redeem` has no `nonce` field in its
      // body schema, so the nonce-less signer is the one that matches what the
      // server can rebuild — signing a nonce here and dropping it in transit is
      // a hard 401 (#1389).
      const tokenJson = await createNoncelessAuthToken(Date.now(), 'POST', '/api/invites/redeem')
      const parsed = JSON.parse(tokenJson) as { timestamp: number; token: string }
      // A pending member after this (#3133), with the link's anchor pinned
      // whatever the server answers.
      await redeemAnchoredInvite(inviteCode, { pubkey: result.publicKey, ...parsed }, inviteAnchor, inviteHubId)

      // Generate recovery key (shown to user instead of device key)
      const rk = await generateRecoveryKey()
      setRecoveryKeyStr(rk)

      setStep('backup')
    } catch (err) {
      setStep('error')
      setErrorMsg(err instanceof InviteHubMismatchError ? t('hubChain.alert.forkTitle')
        : err instanceof Error ? err.message : t('onboarding.redeemFailed'))
    }
  }

  async function downloadBackup() {
    if (!genResult) return
    await saveBackup(confirmedPin, recoveryKeyStr)
  }

  async function handleComplete() {
    if (!genResult) return
    try {
      // Sigchain genesis + first PUK for this device, created BEFORE the session
      // is committed: loginAfterKeyLoaded flips the app into its logged-in
      // routes (unmounting this page), so a logged-in user always already has
      // an identity. The device key is already in CryptoState — markUnlocked
      // only syncs the key manager so API requests are signed with it.
      // Idempotent, so pressing Continue again after a failure resumes (#1050).
      markUnlocked(genResult.publicKey)
      await initializeUserIdentity(genResult.publicKey)
    } catch {
      toast(t('onboarding.identityInitFailed'), 'error')
      return
    }
    try {
      // Key is already in CryptoState (loaded by generateKeypairAndLoad).
      // Use loginAfterKeyLoaded — do NOT call signIn() which would double-import the key.
      await loginAfterKeyLoaded(genResult.publicKey)
    } catch {
      toast(t('common.error'), 'error')
      return
    }
    navigate({ to: '/profile-setup' })
  }

  if (step === 'code') {
    const apiBase = getApiBase()
    // Where the code is about to be sent. Shown so the volunteer can check it
    // against what the person who invited them said — the code is a bearer
    // token, and nothing in it can choose or override the server.
    const serverOrigin = isAbsoluteUrl(apiBase) ? apiBase : null
    return (
      <div className="relative flex min-h-screen items-center justify-center bg-background p-4 overflow-hidden">
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute left-1/2 top-1/3 h-[600px] w-[600px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/5 blur-3xl" />
        </div>
        <Card className="relative z-10 w-full max-w-lg">
          <CardHeader className="text-center">
            <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
              <Ticket className="h-6 w-6 text-primary" />
            </div>
            <CardTitle>{t('onboarding.enterCodeTitle')}</CardTitle>
            <CardDescription>{t('onboarding.enterCodeDescription')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {serverOrigin && (
              <div className="space-y-2 rounded-lg border bg-muted/50 p-3">
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Server className="h-3.5 w-3.5" />
                  {t('onboarding.codeSentTo')}
                </p>
                <p data-testid="invite-code-server" className="break-all font-mono text-sm">{serverOrigin}</p>
                {isPackagedTauri() && (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0 text-xs"
                    data-testid="invite-code-change-server"
                    onClick={() => void handleChangeServer()}
                    disabled={checkingCode}
                  >
                    {t('onboarding.useDifferentServer')}
                  </Button>
                )}
              </div>
            )}

            <form onSubmit={handleCodeSubmit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="invite-code-input">{t('onboarding.codeLabel')}</Label>
                {/* One field sized for the whole 36-character code: it is pasted,
                    never retyped. No maxLength — a paste with surrounding
                    whitespace would be cut off mid-code before it is trimmed. */}
                <Input
                  id="invite-code-input"
                  data-testid="invite-code-input"
                  value={codeInput}
                  onChange={e => { setCodeInput(e.target.value); setCodeIssue(null) }}
                  placeholder={t('onboarding.codePlaceholder')}
                  size={INVITE_CODE_LENGTH}
                  className="font-mono"
                  autoFocus
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={checkingCode}
                  aria-invalid={!!codeIssue}
                  aria-describedby={codeIssue ? 'invite-code-error' : undefined}
                />
              </div>
              {codeIssue && (
                <p id="invite-code-error" role="alert" data-testid="invite-code-error" data-reason={codeIssue.reason} className="text-sm text-destructive">
                  {inviteErrorMessage(t, codeIssue)}
                </p>
              )}
              <Button
                type="submit"
                data-testid="invite-code-submit"
                className="w-full"
                size="lg"
                disabled={checkingCode || !codeInput.trim()}
              >
                {checkingCode
                  ? <><Loader2 className="h-4 w-4 animate-spin" />{t('common.loading')}</>
                  : <>{t('onboarding.continue')}<ArrowRight className="h-4 w-4" /></>}
              </Button>
            </form>

            <Button variant="ghost" size="sm" className="w-full" onClick={() => navigate({ to: '/login' })}>
              <ArrowLeft className="h-4 w-4" />
              {t('common.back')}
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }

  if (step === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="flex items-center gap-2 text-muted-foreground">
          <LogoMark size="sm" className="animate-pulse" />
          {t('common.loading')}
        </div>
      </div>
    )
  }

  if (step === 'error') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Card data-testid="onboarding-error" className="w-full max-w-md border-amber-500/30">
          <CardHeader className="text-center">
            <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-amber-500/10">
              <AlertTriangle className="h-6 w-6 text-amber-600 dark:text-amber-400" />
            </div>
            <CardTitle>{t('onboarding.errorTitle')}</CardTitle>
            <CardDescription data-testid="onboarding-error-message">{errorMsg}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-center">
            {errorRetryable && (
              <Button data-testid="onboarding-retry" onClick={handleRetryValidation}>
                {t('common.retry')}
              </Button>
            )}
            <Button variant="outline" data-testid="onboarding-go-to-login" onClick={() => navigate({ to: '/login' })}>
              {t('onboarding.goToLogin')}
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background p-4 overflow-hidden">
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute left-1/2 top-1/3 h-[600px] w-[600px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/5 blur-3xl" />
      </div>
      <Card className="relative z-10 w-full max-w-lg">
        {step === 'welcome' && (
          <>
            <CardHeader className="text-center">
              <div className="mx-auto mb-3">
                <LogoMark size="xl" />
              </div>
              <CardTitle className="text-2xl" data-testid="onboarding-welcome-title">
                {t('onboarding.welcomeTitle', { name: hotlineName })}
              </CardTitle>
              <CardDescription data-testid="onboarding-welcome">
                {t('onboarding.welcomeDescription', { volunteerName: inviteData?.name })}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              {/* Language selection */}
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <Globe className="h-4 w-4 text-muted-foreground" />
                  {t('profile.uiLanguage')}
                </div>
                <div
                  ref={langGroupRef}
                  role="radiogroup"
                  aria-label={t('profile.uiLanguage')}
                  className="flex flex-wrap gap-2"
                >
                  {LANGUAGES.map((lang, index) => (
                    <button
                      key={lang.code}
                      role="radio"
                      aria-checked={uiLang === lang.code}
                      tabIndex={uiLang === lang.code ? 0 : -1}
                      onClick={() => { setUiLang(lang.code); setLanguage(lang.code) }}
                      onKeyDown={e => handleLangKeyDown(e, index)}
                      className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors ${
                        uiLang === lang.code
                          ? 'border-primary bg-primary/10 text-primary font-medium'
                          : 'border-border hover:border-primary/50'
                      }`}
                    >
                      <span>{lang.flag}</span>
                      {lang.label}
                      {uiLang === lang.code && <Check className="h-3 w-3" />}
                    </button>
                  ))}
                </div>
              </div>

              <Button data-testid="onboarding-get-started" onClick={() => setStep('pin')} className="w-full" size="lg">
                {t('onboarding.getStarted')}
                <ArrowRight className="h-4 w-4" />
              </Button>
            </CardContent>
          </>
        )}

        {step === 'pin' && (
          <>
            <CardHeader className="text-center">
              <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
                <KeyRound className="h-6 w-6 text-primary" />
              </div>
              <CardTitle data-testid={pinStep === 'create' ? 'onboarding-pin-create' : 'onboarding-pin-confirm'}>
                {pinStep === 'create' ? t('pin.createTitle') : t('pin.confirmTitle')}
              </CardTitle>
              <CardDescription>
                {pinStep === 'create' ? t('pin.createDescription') : t('pin.confirmDescription')}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <PinInput
                value={pinStep === 'create' ? pin1 : pin2}
                onChange={pinStep === 'create' ? setPin1 : setPin2}
                onComplete={handlePinComplete}
                error={!!pinError}
                autoFocus
              />
              {pinError && (
                <p role="alert" className="text-center text-sm text-destructive">{pinError}</p>
              )}
              {pinStep === 'confirm' && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => { setPinStep('create'); setPin1(''); setPin2(''); setPinError('') }}
                  className="w-full"
                >
                  <ArrowLeft className="h-4 w-4" />
                  {t('common.back')}
                </Button>
              )}
            </CardContent>
          </>
        )}

        {step === 'keypair' && (
          <CardContent className="flex items-center justify-center py-12">
            <div className="flex items-center gap-2 text-muted-foreground">
              <LogoMark size="sm" className="animate-pulse" />
              {t('onboarding.generatingKeys')}
            </div>
          </CardContent>
        )}

        {step === 'backup' && (
          <>
            <CardHeader className="text-center">
              <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
                <ShieldCheck className="h-6 w-6 text-primary" />
              </div>
              <CardTitle>{t('onboarding.backupTitle')}</CardTitle>
              <CardDescription>{t('onboarding.backupDescription')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              {/* Show recovery key */}
              <div className="space-y-2">
                <p className="text-sm font-medium">{t('onboarding.recoveryKey')}</p>
                <div className="flex items-center gap-2">
                  <code data-testid="recovery-key" className="flex-1 break-all rounded-md bg-muted px-3 py-2 text-sm font-mono tracking-wider">
                    {recoveryKeyStr}
                  </code>
                  <Button
                    variant="outline"
                    size="icon"
                    onClick={() => { void copy(recoveryKeyStr) }}
                    aria-label={t('a11y.copyToClipboard')}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <div className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950/20 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{t('onboarding.recoveryKeyWarning')}</span>
                </div>
              </div>

              {/* Storage tips */}
              <div className="space-y-2 rounded-lg border bg-muted/50 p-3">
                <p className="text-sm font-medium">{t('onboarding.storageTipsTitle')}</p>
                <ul className="space-y-1 text-xs text-muted-foreground">
                  <li>• {t('onboarding.storageTip1')}</li>
                  <li>• {t('onboarding.storageTip2')}</li>
                  <li>• {t('onboarding.storageTip3')}</li>
                </ul>
              </div>

              {/* Download backup */}
              <Button data-testid="onboarding-download-backup" variant="outline" onClick={downloadBackup} className="w-full">
                <Download className="h-4 w-4" />
                {t('onboarding.downloadBackup')}
              </Button>

              {backupSavedPath && (
                <div
                  data-testid="backup-saved-path"
                  role="status"
                  className="flex items-start gap-2 rounded-lg border border-green-600/40 bg-green-50 p-3 text-xs text-green-800 dark:bg-green-950/20 dark:text-green-300"
                >
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="break-all">{t('onboarding.backupSavedTo', { path: backupSavedPath })}</span>
                </div>
              )}

              {backupError && (
                <div
                  data-testid="backup-error"
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{backupError}</span>
                </div>
              )}

              {/* Acknowledgment checkbox + continue */}
              <label className="flex items-start gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  data-testid="onboarding-backup-acknowledge"
                  checked={backupAcknowledged}
                  onChange={e => setBackupAcknowledged(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-input accent-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                />
                <span className="text-sm">{t('onboarding.backupAcknowledge')}</span>
              </label>

              <Button
                data-testid="onboarding-continue"
                onClick={handleComplete}
                className="w-full"
                size="lg"
                disabled={!backupSavedPath || !backupAcknowledged}
              >
                {t('onboarding.continue')}
                <ArrowRight className="h-4 w-4" />
              </Button>
            </CardContent>
          </>
        )}
      </Card>
    </div>
  )
}
