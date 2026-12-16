import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpCircle } from 'lucide-react'
import { useAuth } from '@/lib/auth'
import { getActiveHub } from '@/lib/api'
import { catalogUpgradeAwaitsAdmin } from '@/lib/admin-jobs'
import { confirmCatalogUpgrade, loadHubChain, reviewCatalogUpgrade, type CatalogUpgradePlan } from '@/lib/hub-chain'
import { loadReadableRoles, type ReadableRole } from '@/lib/role-vocabulary'
import { useToast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'

/** How often the card looks again: the same cadence as the pending-members review. */
const RECHECK_MS = 30_000

/**
 * A catalogue upgrade the admin job will not sign on its own (#3648): one that
 * re-signs a custom role (whose new permissions only the server can name), a
 * role conferring role management or a reader purpose, or a shipped role whose
 * own definition changed. Each role is listed
 * with exactly the permissions re-signing adds and removes, and the roles the
 * upgrade leaves at their current permissions are named; "Upgrade" signs that upgrade —
 * and nothing else: if what is left to sign changed since it was shown, it is
 * refused (`confirmCatalogUpgrade`).
 *
 * Decided from this device's verified chain (`catalogUpgradeAwaitsAdmin`);
 * upgrades the job signs unattended never appear here.
 */
export function CatalogUpgradeReview() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const { isKeyUnlocked, publicKey } = useAuth()
  const [plan, setPlan] = useState<CatalogUpgradePlan | null>(null)
  const [roles, setRoles] = useState<ReadableRole[]>([])
  const [busy, setBusy] = useState(false)
  const hubId = getActiveHub()

  const refresh = useCallback(async () => {
    if (!hubId || !publicKey || !isKeyUnlocked) return
    try {
      const status = await loadHubChain(hubId)
      if (status.kind !== 'verified' || !catalogUpgradeAwaitsAdmin(status.verified.state, publicKey)) {
        setPlan(null)
        return
      }
      setPlan(await reviewCatalogUpgrade(status.verified.state, publicKey))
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

  async function confirm(seen: CatalogUpgradePlan) {
    if (!hubId || !publicKey) return
    setBusy(true)
    try {
      await confirmCatalogUpgrade(hubId, publicKey, seen)
      toast(t('hubChain.catalogUpgrade.done'), 'success')
    } catch {
      toast(t('hubChain.catalogUpgrade.failed'), 'error')
    } finally {
      setBusy(false)
      await refresh()
    }
  }

  if (!hubId || !publicKey || !plan) return null
  return (
    <Card data-testid="catalog-upgrade-review">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ArrowUpCircle className="h-4 w-4 text-muted-foreground" />
          {t('hubChain.catalogUpgrade.title')}
        </CardTitle>
        <p className="text-sm text-muted-foreground">{t('hubChain.catalogUpgrade.description')}</p>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="divide-y rounded-md border">
          {plan.bundles.map(step => (
            <div key={step.bundle} data-testid="catalog-upgrade-bundle" data-bundle={step.bundle} className="space-y-0.5 px-4 py-3 text-sm">
              <p className="font-medium">{roleName(step.bundle)}</p>
              {step.added.length > 0 && (
                <p className="text-muted-foreground" data-testid="catalog-upgrade-added">
                  {t('hubChain.catalogUpgrade.adds', { permissions: step.added.join(', ') })}
                </p>
              )}
              {step.removed.length > 0 && (
                <p className="text-muted-foreground" data-testid="catalog-upgrade-removed">
                  {t('hubChain.catalogUpgrade.removes', { permissions: step.removed.join(', ') })}
                </p>
              )}
              {step.added.length === 0 && step.removed.length === 0 && (
                <p className="text-muted-foreground">{t('hubChain.catalogUpgrade.addsNothing')}</p>
              )}
            </div>
          ))}
        </div>
        {plan.left.length > 0 && (
          <p className="text-sm text-muted-foreground" data-testid="catalog-upgrade-left">
            {t('hubChain.catalogUpgrade.left', { roles: plan.left.map(roleName).join(', ') })}
          </p>
        )}
        <Button size="sm" data-testid="catalog-upgrade-confirm" disabled={busy} onClick={() => void confirm(plan)}>
          {t('hubChain.catalogUpgrade.confirm')}
        </Button>
      </CardContent>
    </Card>
  )
}
