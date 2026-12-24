import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldAlert } from 'lucide-react'
import { useConfig } from '@/lib/config'
import { useAuth } from '@/lib/auth'
import { isDeferredRequest } from '@/lib/api/client'
import { Button } from '@/components/ui/button'
import { HubChainResubmitStalledError, hubChainStatus, hubRestoreHeld, liftRestoreHold, loadHubChain, managesRoles, onHubChainStatus, resubmitHeldLinks, type HubChainStatus } from '@/lib/hub-chain'

/** A failed check is retried after this many ms times the attempt number, up to the cap. */
export const UNCHECKED_RETRY_BASE_MS = 3_000
const UNCHECKED_RETRY_MAX_MS = 30_000

/**
 * Verifies the active hub's authority chain in the crate on every hub switch
 * and unlock (#2963), and raises the chain's alerts:
 *
 * - **fork** — the server served a chain that does not contain the head this
 *   device verified: sealing in the hub stops;
 * - **refused** — an unauthorised or otherwise invalid link: sealing stops;
 * - **behind** — the server serves a strict prefix of the chain this device
 *   verified, as after a restore from a backup (#3717): sealing waits, and
 *   the banner offers to re-submit the links this device holds;
 * - **restore hold** — the server was restored from a backup and holds the
 *   hub (#3729 rule 7): it takes only replays, and this device signs no job in
 *   it. A role manager whose device verifies the hub current may lift it;
 * - **stale signer** (advisory, D13) — a link signed by a device its user has
 *   since removed;
 * - **unchecked** — the chain could not be checked (a fetch or an IPC call
 *   failed). That is no verdict: it is never shown as a refusal, sealing waits
 *   for a verification (`assertHubSealable` refuses meanwhile), and the
 *   check is retried with a backoff until one succeeds.
 *
 * Browsing context only for the banner; the verdict itself is recorded per hub
 * in lib/hub-chain and enforced at sealing time for every hub, active or not.
 */
export function HubChainBanner() {
  const { t } = useTranslation()
  const { currentHubId } = useConfig()
  const { isKeyUnlocked, publicKey } = useAuth()
  const [status, setStatus] = useState<HubChainStatus | undefined>(currentHubId ? hubChainStatus(currentHubId) : undefined)
  // The last check of the active hub's chain could not be performed.
  const [unchecked, setUnchecked] = useState(false)
  // Re-submitting held links after a restore: running, the last attempt
  // failed, or the server accepted them round after round without keeping
  // them — a server problem its operator has to look at, not a retry.
  const [resubmit, setResubmit] = useState<'idle' | 'running' | 'failed' | 'stalled'>('idle')

  // Lifting the restore hold: running, or the last attempt was refused.
  const [lift, setLift] = useState<'idle' | 'running' | 'failed'>('idle')

  useEffect(() => { setResubmit('idle'); setLift('idle') }, [currentHubId])

  const onLift = () => {
    if (!currentHubId) return
    setLift('running')
    liftRestoreHold(currentHubId).then(
      () => setLift('idle'),
      (err: unknown) => {
        console.error(`[hub-chain] hub ${currentHubId}: lifting the restore hold failed`, err)
        setLift('failed')
      },
    )
  }

  const onResubmit = () => {
    if (!currentHubId) return
    setResubmit('running')
    resubmitHeldLinks(currentHubId).then(
      () => setResubmit('idle'),
      (err: unknown) => {
        console.error(`[hub-chain] hub ${currentHubId}: re-submitting the held links failed`, err)
        setResubmit(err instanceof HubChainResubmitStalledError ? 'stalled' : 'failed')
      },
    )
  }

  useEffect(() => {
    if (!currentHubId) return
    setStatus(hubChainStatus(currentHubId))
    return onHubChainStatus((hubId, s) => {
      if (hubId !== currentHubId) return
      setStatus(s)
      // A verdict from any caller (the sealing gate, a role write) is a check.
      setUnchecked(false)
    })
  }, [currentHubId])

  useEffect(() => {
    setUnchecked(false)
    if (!currentHubId || !isKeyUnlocked) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = (attempt: number) => {
      loadHubChain(currentHubId).then(
        () => { if (!cancelled) setUnchecked(false) },
        (err: unknown) => {
          if (cancelled) return
          // Says nothing about the chain: a recorded verdict stays as it was,
          // and this is shown as "could not check", never as a refusal. A
          // request the server never answered (offline, the session ended) is
          // the retry working, not an error; anything else is.
          const message = `[hub-chain] hub ${currentHubId}: could not check its chain (attempt ${attempt + 1})`
          if (isDeferredRequest(err)) console.debug(`${message}: the server was not reached`, err)
          else console.error(message, err)
          setUnchecked(true)
          timer = setTimeout(() => check(attempt + 1), Math.min(UNCHECKED_RETRY_BASE_MS * (attempt + 1), UNCHECKED_RETRY_MAX_MS))
        },
      )
    }
    check(0)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [currentHubId, isKeyUnlocked])

  if (status?.kind !== 'fork' && status?.kind !== 'refused' && status?.kind !== 'behind' && unchecked) {
    return (
      <div
        role="status"
        data-testid="hub-chain-alert"
        data-alert-kind="unchecked"
        className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm"
      >
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div>
          <p className="font-medium">{t('hubChain.alert.uncheckedTitle')}</p>
          <p>{t('hubChain.alert.uncheckedBody')}</p>
        </div>
      </div>
    )
  }
  if (!status) return null
  if (status.kind === 'fork' || status.kind === 'refused') {
    return (
      <div
        role="alert"
        data-testid="hub-chain-alert"
        data-alert-kind={status.kind === 'fork' ? 'fork' : status.code === 'chain_unauthorised_signer' ? 'unauthorised' : 'invalid'}
        className="flex items-start gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive"
      >
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div>
          <p className="font-medium">
            {status.kind === 'fork' ? t('hubChain.alert.forkTitle') : t('hubChain.alert.refusedTitle')}
          </p>
          <p>{t('hubChain.alert.sealingStopped')}</p>
        </div>
      </div>
    )
  }
  if (status.kind === 'behind') {
    return (
      <div
        role="alert"
        data-testid="hub-chain-alert"
        data-alert-kind="behind"
        className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm"
      >
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="space-y-1">
          <p className="font-medium">{t('hubChain.alert.behindTitle')}</p>
          <p>{t('hubChain.alert.behindBody', { count: status.behind.resubmit.length })}</p>
          {resubmit === 'failed' && <p className="text-destructive">{t('hubChain.alert.behindResubmitFailed')}</p>}
          {resubmit === 'stalled' && <p className="text-destructive" data-testid="hub-chain-resubmit-stalled">{t('hubChain.alert.behindResubmitStalled')}</p>}
          <Button size="sm" variant="outline" data-testid="hub-chain-resubmit" disabled={resubmit === 'running'} onClick={onResubmit}>
            {resubmit === 'running' ? t('hubChain.alert.behindResubmitting') : t('hubChain.alert.behindResubmit')}
          </Button>
        </div>
      </div>
    )
  }
  if (currentHubId && hubRestoreHeld(currentHubId)) {
    const canLift = status.kind === 'verified' && publicKey !== null && managesRoles(status.verified.state, publicKey)
    return (
      <div
        role="status"
        data-testid="hub-chain-alert"
        data-alert-kind="restore_hold"
        className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm"
      >
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="space-y-1">
          <p className="font-medium">{t('hubChain.alert.restoreHoldTitle')}</p>
          <p>{t('hubChain.alert.restoreHoldBody')}</p>
          {canLift && <p>{t('hubChain.alert.restoreHoldLiftHint')}</p>}
          {lift === 'failed' && <p className="text-destructive">{t('hubChain.alert.restoreHoldLiftFailed')}</p>}
          {canLift && (
            <Button size="sm" variant="outline" data-testid="hub-chain-lift-hold" disabled={lift === 'running'} onClick={onLift}>
              {t('hubChain.alert.restoreHoldLift')}
            </Button>
          )}
        </div>
      </div>
    )
  }
  if (status.kind === 'verified' && status.alerts.length > 0) {
    return (
      <div
        role="status"
        data-testid="hub-chain-alert"
        data-alert-kind="stale_signer"
        className="flex items-start gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm"
      >
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <p>{t('hubChain.alert.staleSigner', { count: status.alerts.length })}</p>
      </div>
    )
  }
  return null
}
