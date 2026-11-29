import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '@/lib/toast'
import { getIvrLanguages } from '@/lib/api'
import { useActiveHubId } from '@/lib/hub-owned'
import { NoActiveHubNotice } from '@/components/no-active-hub-notice'
import type { IvrLanguageSettings } from '@protocol/schemas'
import { IvrLanguagesSection as IvrLanguagesSectionInner } from '@/components/admin-settings/ivr-languages-section'
import { IVR_LANGUAGES } from '@shared/languages'

const defaultSettings = (): IvrLanguageSettings => ({ enabledLanguages: [...IVR_LANGUAGES], uncoveredLanguageCount: 0 })

export function IvrLanguagesSection() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const [settings, setSettings] = useState<IvrLanguageSettings>(defaultSettings)
  const [loading, setLoading] = useState(true)
  const hubId = useActiveHubId()

  useEffect(() => {
    // Hub-owned (#1137, #3182): with no active hub there is nothing to ask for —
    // the unscoped route reads the platform default, not this hub's languages.
    if (!hubId) {
      setSettings(defaultSettings())
      setLoading(false)
      return
    }
    setLoading(true)
    getIvrLanguages(hubId)
      .then(setSettings)
      .catch(() => toast(t('common.error'), 'error'))
      .finally(() => setLoading(false))
  }, [hubId])

  if (!hubId) return <NoActiveHubNotice />
  if (loading) return <div className="text-muted-foreground">{t('common.loading')}</div>

  const statusSummary = `${settings.enabledLanguages.length} ${t('settings.languages', { defaultValue: 'languages' })}`

  return (
    <IvrLanguagesSectionInner
      settings={settings}
      onChange={setSettings}
      expanded={true}
      onToggle={() => {}}
      statusSummary={statusSummary}
      hubId={hubId}
    />
  )
}
