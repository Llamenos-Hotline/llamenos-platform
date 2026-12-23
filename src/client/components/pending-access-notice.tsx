import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Hourglass, ShieldAlert } from 'lucide-react'
import { useAuth } from '@/lib/auth'
import { useConfig } from '@/lib/config'
import { getMyPendingHubs } from '@/lib/api'
import type { PendingHub } from '@protocol/schemas/invites'
import { loadPendingHubChain, type HubChainStatus } from '@/lib/hub-chain'
import { MemberFingerprint } from '@/components/member-fingerprint'

/** How often the waiting view checks whether an admin device has signed this user in. */
export const PENDING_RECHECK_MS = 30_000

/**
 * The pending member's view (#3133): for each hub this user redeemed an invite
 * into and no admin device has signed them into yet, "waiting for an admin to
 * confirm your access" — the waiting state, not a stripped UI. The hub's chain
 * is verified against the anchor the invite link carried; one that does not
 * verify says so instead.
 */
export function PendingAccessNotice() {
  const { t } = useTranslation()
  const { isKeyUnlocked, publicKey, refreshProfile } = useAuth()
  const { refreshMemberHubs } = useConfig()
  const [pending, setPending] = useState<Array<{ hub: PendingHub; status?: HubChainStatus }>>([])
  // The hubs the last check found this user waiting in.
  const waitingIn = useRef<ReadonlySet<string>>(new Set())

  useEffect(() => {
    if (!isKeyUnlocked) return
    let cancelled = false
    const check = async () => {
      try {
        const { pending: hubs } = await getMyPendingHubs()
        const checked = await Promise.all(hubs.map(async hub => ({
          hub,
          status: await loadPendingHubChain(hub.hubId).catch(() => undefined),
        })))
        if (cancelled) return
        setPending(checked)
        // A hub that left the list was signed in by an admin device: re-read
        // the session's roles and the member hubs now, not at the slow
        // membership refresh in lib/auth.tsx (five minutes).
        const now = new Set(hubs.map(h => h.hubId))
        const admitted = [...waitingIn.current].some(id => !now.has(id))
        waitingIn.current = now
        if (admitted) await Promise.all([refreshProfile(), refreshMemberHubs()])
      } catch {
        // Could not ask: keep what was shown.
      }
    }
    void check()
    const timer = setInterval(() => { void check() }, PENDING_RECHECK_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [isKeyUnlocked, refreshProfile, refreshMemberHubs])

  if (pending.length === 0) return null
  return (
    <div data-testid="pending-access-notice" className="space-y-1 border-b border-border bg-muted/50 px-4 py-2 text-sm">
      {pending.map(({ hub, status }) => {
        const broken = status?.kind === 'fork' || status?.kind === 'refused'
        return (
          <div key={hub.hubId} data-testid="pending-access-hub" data-hub-id={hub.hubId} className="flex items-start gap-2">
            {broken
              ? <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              : <Hourglass className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />}
            <div>
              <p className="font-medium">{broken ? t('hubChain.alert.forkTitle') : t('hubChain.pending.title')}</p>
              <p className="text-muted-foreground">{t('hubChain.pending.body', { hub: hub.hubName })}</p>
            </div>
          </div>
        )
      })}
      {/* The admin approving this user compares this number with theirs (#3971). */}
      {publicKey && <MemberFingerprint pubkey={publicKey} hint={t('hubChain.fingerprint.own')} />}
    </div>
  )
}
