import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ShieldAlert } from 'lucide-react'
import { performPanicWipe } from '@/lib/panic-wipe'
import { SettingsSection } from '@/components/settings-section'
import { SectionBanner } from '@/components/admin-shell/section-layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

/** What the volunteer types to arm the wipe — the same word iOS and Android ask for. */
const CONFIRM_WORD = 'WIPE'

interface EmergencyWipeSectionProps {
  expanded: boolean
  onToggle: (open: boolean) => void
}

/**
 * Settings → Emergency wipe (#2199). The deliberate, visible way to destroy the
 * identity on this device, matching the Settings control on iOS and Android: a
 * dialog that names what is lost and asks for the word WIPE. It also tells the
 * volunteer about the fast shortcut, which is otherwise not discoverable.
 */
export function EmergencyWipeSection({ expanded, onToggle }: EmergencyWipeSectionProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const armed = typed.trim().toUpperCase() === CONFIRM_WORD

  function handleOpenChange(next: boolean) {
    setOpen(next)
    if (!next) setTyped('')
  }

  return (
    <>
      <SettingsSection
        id="emergency-wipe"
        title={t('settings.panicWipe')}
        description={t('settings.emergencyFooter')}
        icon={<ShieldAlert className="h-5 w-5 text-destructive" />}
        expanded={expanded}
        onToggle={onToggle}
      >
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground" data-testid="emergency-wipe-shortcut-hint">
            {t('panicWipe.shortcutHint')}
          </p>
          <Button
            variant="destructive"
            data-testid="emergency-wipe-btn"
            onClick={() => setOpen(true)}
          >
            {t('panicWipe.title')}
          </Button>
        </div>
      </SettingsSection>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent data-testid="emergency-wipe-dialog" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t('panicWipe.title')}</DialogTitle>
            <DialogDescription>{t('panicWipe.description')}</DialogDescription>
          </DialogHeader>
          <SectionBanner tone="danger">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{t('panicWipe.forgetsServer')}</span>
            </div>
          </SectionBanner>
          <div className="space-y-2">
            <label htmlFor="emergency-wipe-input" className="text-sm font-medium">
              {t('panicWipe.confirmInputHint')}
            </label>
            <Input
              id="emergency-wipe-input"
              data-testid="emergency-wipe-input"
              value={typed}
              onChange={e => setTyped(e.target.value)}
              placeholder={t('panicWipe.confirmInputPlaceholder')}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              data-testid="emergency-wipe-cancel"
              onClick={() => handleOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              data-testid="emergency-wipe-confirm"
              disabled={!armed}
              onClick={() => {
                handleOpenChange(false)
                performPanicWipe()
              }}
            >
              {t('panicWipe.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
