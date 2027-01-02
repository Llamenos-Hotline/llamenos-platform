import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'

/**
 * A read that failed. Drawn instead of a view's empty state, which would claim
 * there is nothing when nothing is known (#4310).
 */
export function LoadFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="load-failed"
      role="alert"
      className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center text-muted-foreground"
    >
      <AlertTriangle className="h-8 w-8 text-muted-foreground/40" />
      <p className="text-sm">{message}</p>
      <Button size="sm" variant="outline" data-testid="load-retry" onClick={onRetry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}
