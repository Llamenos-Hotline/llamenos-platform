import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Hourglass, ShieldAlert } from 'lucide-react'
import { useAuth } from '@/lib/auth'
import { getActiveHub, rejectPendingMember } from '@/lib/api'
import { approvePendingMember, reviewPendingMembers, type PendingReview } from '@/lib/admin-jobs'
import { loadHubChain, managesRoles } from '@/lib/hub-chain'
import { loadReadableRoles, type ReadableRole } from '@/lib/role-vocabulary'
import { useToast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { FingerprintDisplay, useMemberFingerprints } from '@/components/member-fingerprint'

/** How often the list looks again: the same cadence as the waiting view's own check. */
const RECHECK_MS = 30_000

const short = (pubkey: string) => `${pubkey.slice(0, 8)}…${pubkey.slice(-4)}`

/**
 * The people who redeemed an invite and wait for an admin (#3142, #3247). No
 * device signs one in on its own: a hub member reads the content sealed to its
 * members, and which key redeemed an invite is the server's answer. A member
 * whose invite an inviter signed can be approved — this device then signs the
 * grants — and one with no valid inviter signature can only be rejected.
 *
 * The list is decided from inviter signatures this device verified in the
 * crate, never from the server's answer alone (`reviewPendingMembers`).
 * `onApproved` runs once a member's grants are signed: they are listed by the
 * hub from then on.
 */
export function PendingMembersReview({ onApproved }: { onApproved: () => void }) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const { isKeyUnlocked, publicKey } = useAuth()
  const [reviews, setReviews] = useState<PendingReview[]>([])
  const [roles, setRoles] = useState<ReadableRole[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const hubId = getActiveHub()
  const fingerprintOf = useMemberFingerprints(reviews.map(r => r.member.pubkey))

  const refresh = useCallback(async () => {
    if (!hubId || !publicKey || !isKeyUnlocked) return
    try {
      const status = await loadHubChain(hubId)
      if (status.kind !== 'verified' || !managesRoles(status.verified.state, publicKey)) {
        setReviews([])
        return
      }
      setReviews(await reviewPendingMembers(hubId))
    } catch {
      // Could not ask or check: keep what was shown.
    }
  }, [hubId, publicKey, isKeyUnlocked])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => { void refresh() }, RECHECK_MS)
    return () => clearInterval(timer)
  }, [refresh])

  useEffect(() => {
    if (hubId) loadReadableRoles(hubId).then(setRoles).catch(() => setRoles([]))
  }, [hubId])

  const roleName = (id: string) => roles.find(r => r.id === id)?.displayName ?? id

  async function act(pubkey: string, run: () => Promise<void>, done: string) {
    setBusy(pubkey)
    try {
      await run()
      toast(t(done), 'success')
      await refresh()
    } catch {
      toast(t('hubChain.pendingMembers.failed'), 'error')
    } finally {
      setBusy(null)
    }
  }

  if (!hubId || !publicKey || reviews.length === 0) return null
  return (
    <Card data-testid="pending-members-review">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Hourglass className="h-4 w-4 text-muted-foreground" />
          {t('hubChain.pendingMembers.title')}
        </CardTitle>
        <p className="text-sm text-muted-foreground">{t('hubChain.pendingMembers.description')}</p>
      </CardHeader>
      <CardContent className="p-0">
        <div className="divide-y">
          {reviews.map(({ member, decision, inviters }) => (
            <div key={member.pubkey} data-testid="pending-member-row" data-pubkey={member.pubkey} data-decision={decision.kind} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 space-y-0.5 text-sm">
                <p className="font-mono">{short(member.pubkey)}</p>
                <FingerprintDisplay
                  state={fingerprintOf(member.pubkey)}
                  hint={decision.kind === 'approval' ? t('hubChain.fingerprint.compare') : undefined}
                />
                {decision.kind === 'approval' && (
                  <>
                    <p>{t('hubChain.pendingMembers.roles', { roles: decision.bundles.map(roleName).join(', ') })}</p>
                    <p className="text-muted-foreground">{t('hubChain.pendingMembers.invitedBy', { inviter: inviters.map(short).join(', ') })}</p>
                  </>
                )}
                <p className={decision.kind === 'unverified' ? 'flex items-center gap-1 text-destructive' : 'text-muted-foreground'}>
                  {decision.kind === 'unverified' && <ShieldAlert className="h-3.5 w-3.5" />}
                  {t(decision.kind === 'approval' ? 'hubChain.pendingMembers.needsApproval' : 'hubChain.pendingMembers.unverified')}
                </p>
              </div>
              <div className="flex gap-2">
                {decision.kind === 'approval' && (
                  <Button
                    size="sm"
                    data-testid="pending-member-approve"
                    // Approving signs grants for this key: only once its fingerprint is on
                    // screen to compare, never while it loads or for a key the crate refuses.
                    disabled={busy === member.pubkey || fingerprintOf(member.pubkey).kind !== 'ok'}
                    onClick={() => void act(member.pubkey, async () => {
                      await approvePendingMember(hubId, publicKey, member.pubkey, decision.bundles)
                      onApproved()
                    }, 'hubChain.pendingMembers.approved')}
                  >
                    {t('hubChain.pendingMembers.approve')}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="pending-member-reject"
                  disabled={busy === member.pubkey}
                  onClick={() => void act(member.pubkey, async () => { await rejectPendingMember(hubId, member.pubkey) }, 'hubChain.pendingMembers.rejected')}
                >
                  {t('hubChain.pendingMembers.reject')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}
