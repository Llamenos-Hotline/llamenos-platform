import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '@/lib/toast'
import {
  getRecoverySessions,
  getMyShareEnvelope,
} from '@/lib/api'
import { useActiveHubId } from '@/lib/hub-owned'
import { NoActiveHubNotice } from '@/components/no-active-hub-notice'
import type { RecoverySessionStatusResponse } from '@protocol/schemas'
import { RecoveryRequestsSection } from '@/components/admin-settings/recovery-requests-section'

export function RecoveryRequestsAdminSection() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const hubId = useActiveHubId()
  const [sessions, setSessions] = useState<RecoverySessionStatusResponse[]>([])
  const [myShareEnvelope, setMyShareEnvelope] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  async function loadSessions() {
    // Hub-owned: with no active hub (e.g. `dropMemberHub` after HUB_NOT_FOUND
    // remounted the page) there is nothing to ask — clear what was loaded and
    // leave the loading state, or the section shows "Loading..." forever (#3182).
    if (!hubId) {
      setSessions([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const data = await getRecoverySessions(hubId)
      setSessions(data)
    } catch {
      toast(t('common.error'), 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!hubId) {
      setMyShareEnvelope(null)
      return
    }
    // null = this user holds no share in the hub (the server's single 403).
    getMyShareEnvelope(hubId)
      .then((mine) => setMyShareEnvelope(mine?.shareEnvelope ?? null))
      .catch(() => toast(t('common.error'), 'error'))
  }, [hubId])

  useEffect(() => {
    loadSessions()
    if (!hubId) return
    const interval = setInterval(loadSessions, 30_000)
    return () => clearInterval(interval)
  }, [hubId])

  if (!hubId) return <NoActiveHubNotice />

  if (loading) {
    return <div className="p-4 text-sm text-muted-foreground">{t('common.loading')}</div>
  }

  return (
    <RecoveryRequestsSection
      hubId={hubId}
      sessions={sessions}
      onSessionsChanged={loadSessions}
      myShareEnvelope={myShareEnvelope}
      myShareCommitment={null}
    />
  )
}
