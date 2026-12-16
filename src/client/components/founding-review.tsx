import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldCheck } from 'lucide-react'
import { useAuth } from '@/lib/auth'
import { getActiveHub } from '@/lib/api'
import { confirmFounding, foundingIsShippedWork, loadHubChain, reviewUnfinishedFounding, type FoundingPlan } from '@/lib/hub-chain'
import { loadReadableRoles, type ReadableRole } from '@/lib/role-vocabulary'
import { useToast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

/** How often the card looks again: the same cadence as the pending-members review. */
const RECHECK_MS = 30_000

/**
 * An interrupted founding the admin job will not finish on its own (#3648):
 * the founder role is a custom one, so only the server can name its
 * permissions, and the bootstrap founder holds everything, so nothing bounds
 * them. The founder is shown exactly what would be signed; "Approve" signs
 * that and nothing else (`confirmFounding`). A founding of shipped roles is
 * finished unattended and never appears here.
 */
export function FoundingReview() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const { isKeyUnlocked, publicKey } = useAuth()
  const [plan, setPlan] = useState<FoundingPlan | null>(null)
  const [roles, setRoles] = useState<ReadableRole[]>([])
  const [busy, setBusy] = useState(false)
  const hubId = getActiveHub()

  const refresh = useCallback(async () => {
    if (!hubId || !publicKey || !isKeyUnlocked) return
    try {
      const status = await loadHubChain(hubId)
      if (status.kind !== 'verified' || foundingIsShippedWork(status.verified.state)) {
        setPlan(null)
        return
      }
      setPlan(await reviewUnfinishedFounding(status.verified.state, publicKey))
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

  async function confirm(seen: FoundingPlan) {
    if (!hubId || !publicKey) return
    setBusy(true)
    try {
      await confirmFounding(hubId, publicKey, seen)
      toast(t('hubChain.pendingMembers.approved'), 'success')
    } catch {
      toast(t('hubChain.pendingMembers.failed'), 'error')
    } finally {
      setBusy(false)
      await refresh()
    }
  }

  // A plan belongs to the hub it was read from: never shown over another one.
  if (!publicKey || !plan || plan.hubId !== hubId) return null
  return (
    <Card data-testid="founding-review">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className="h-4 w-4 text-muted-foreground" />
          {t('hubChain.foundingReview.title')}
        </CardTitle>
        <p className="text-sm text-muted-foreground">{t('hubChain.foundingReview.description')}</p>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="divide-y rounded-md border">
          {plan.bundles.map(b => (
            <div key={b.bundle} data-testid="founding-bundle" data-bundle={b.bundle} className="space-y-0.5 px-4 py-3 text-sm">
              <p className="font-medium">{roles.find(r => r.id === b.bundle)?.displayName ?? b.bundle}</p>
              <p className="break-words text-muted-foreground">
                {t('hubChain.foundingReview.permissions', { permissions: b.permissions.join(', ') })}
              </p>
            </div>
          ))}
        </div>
        <Button size="sm" data-testid="founding-confirm" disabled={busy} onClick={() => void confirm(plan)}>
          {t('hubChain.pendingMembers.approve')}
        </Button>
      </CardContent>
    </Card>
  )
}
