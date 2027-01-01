import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { WifiOff, CloudOff, RefreshCw, Loader2 } from 'lucide-react'
import { offlineQueue, type OfflineQueueStorageError, type QueuedOperation, type QueuedOperationType } from '@/lib/offline-queue'
import { getAuthHeadersForReplay } from '@/lib/api'

/** The part of the app a refused write belonged to, so its author knows where to look; none for a write with no name. */
const OPERATION_LABELS: Partial<Record<QueuedOperationType, string>> = {
  'note:create': 'notes.title',
  'note:update': 'notes.title',
  'message:send': 'conversations.title',
  'conversation:claim': 'conversations.title',
  'conversation:update': 'conversations.title',
  'report:create': 'reports.title',
  'report:message': 'reports.title',
  'shift:toggle': 'shifts.title',
  'availability:update': 'shifts.title',
  'ban:add': 'nav.banList',
  'ban:remove': 'nav.banList',
}

/**
 * Shows a prominent banner when the browser goes offline.
 * Also displays pending operation count when there are queued operations, and
 * each write the server refused until its author retries or dismisses it.
 * Critical for crisis hotline volunteers who need instant awareness
 * of connectivity loss to avoid missing calls.
 */
export function OfflineBanner() {
  const [isOffline, setIsOffline] = useState(!navigator.onLine)
  const [queue, setQueue] = useState<QueuedOperation[]>([])
  const [isReplaying, setIsReplaying] = useState(false)
  const [unreadable, setUnreadable] = useState<OfflineQueueStorageError | null>(null)
  const { t } = useTranslation()

  useEffect(() => {
    const goOffline = () => setIsOffline(true)
    const goOnline = () => setIsOffline(false)
    window.addEventListener('offline', goOffline)
    window.addEventListener('online', goOnline)
    return () => {
      window.removeEventListener('offline', goOffline)
      window.removeEventListener('online', goOnline)
    }
  }, [])

  useEffect(() => {
    return offlineQueue.subscribe(setQueue)
  }, [])

  useEffect(() => offlineQueue.subscribeUnreadable(setUnreadable), [])

  const refused = queue.filter(op => op.refusal)
  const pendingCount = queue.length - refused.length

  // Auto-replay when coming back online
  useEffect(() => {
    if (!isOffline && pendingCount > 0 && !isReplaying) {
      handleReplay()
    }
    // Only trigger on isOffline change to avoid infinite loops
  }, [isOffline])

  const handleReplay = useCallback(async () => {
    if (isReplaying) return
    setIsReplaying(true)
    try {
      await offlineQueue.replay(getAuthHeadersForReplay)
    } catch (err) {
      console.error('[offline-queue] replay could not persist the queue', err)
    } finally {
      setIsReplaying(false)
    }
  }, [isReplaying])

  const retry = async (id: string) => {
    await offlineQueue.retryRefused(id)
    await handleReplay()
  }

  const reportFailure = (action: Promise<void>) => {
    action.catch((err: unknown) => {
      console.error('[offline-queue] a refused write could not be updated', err)
    })
  }

  // The device's saved offline actions cannot be opened: say so, and let the
  // user discard them — the queue accepts nothing new until they do.
  if (unreadable) {
    return (
      <div
        role="alert"
        data-testid="offline-queue-unreadable"
        className="flex items-center justify-center gap-2 bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground"
      >
        <CloudOff className="h-4 w-4 shrink-0" />
        <span>{t('offline.queueUnreadable')}</span>
        <button
          data-testid="offline-queue-discard"
          onClick={() => {
            offlineQueue.clear().catch((err: unknown) => {
              console.error('[offline-queue] the unreadable queue could not be discarded', err)
            })
          }}
          className="ml-2 inline-flex items-center gap-1 rounded bg-white/20 px-2 py-0.5 text-xs hover:bg-white/30"
        >
          {t('offline.discardQueue')}
        </button>
      </div>
    )
  }

  // Nothing to show
  if (!isOffline && queue.length === 0) return null

  const connectivity = (isOffline || pendingCount > 0) && (
    <div
      role="alert"
      data-testid="offline-banner"
      className="flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium"
      style={{
        backgroundColor: isOffline ? 'hsl(var(--destructive))' : 'hsl(var(--warning, 38 92% 50%))',
        color: isOffline ? 'hsl(var(--destructive-foreground))' : 'hsl(var(--warning-foreground, 0 0% 100%))',
      }}
    >
      {isOffline ? (
        <>
          <WifiOff className="h-4 w-4 shrink-0" />
          <span>{t('offline.banner')}</span>
          {pendingCount > 0 && (
            <span data-testid="offline-pending-count" className="ml-1 rounded-full bg-white/20 px-2 py-0.5 text-xs">
              {t('offline.pendingCount', { count: pendingCount })}
            </span>
          )}
        </>
      ) : (
        <>
          <CloudOff className="h-4 w-4 shrink-0" />
          <span>{t('offline.pendingSyncMessage', { count: pendingCount })}</span>
          <button
            onClick={handleReplay}
            disabled={isReplaying}
            className="ml-2 inline-flex items-center gap-1 rounded bg-white/20 px-2 py-0.5 text-xs hover:bg-white/30 disabled:opacity-50"
          >
            {isReplaying ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="h-3 w-3" />
            )}
            {isReplaying ? t('offline.syncing') : t('offline.syncNow')}
          </button>
        </>
      )}
    </div>
  )

  return (
    <>
      {connectivity}
      {refused.length > 0 && (
        <ul
          role="alert"
          data-testid="offline-refused-list"
          className="max-h-48 space-y-2 overflow-y-auto bg-destructive px-4 py-2 text-sm text-destructive-foreground"
        >
          {refused.map((op) => {
            const label = OPERATION_LABELS[op.type]
            return (
              <li key={op.id} data-testid="offline-refused" className="flex items-center gap-2">
                <CloudOff className="h-4 w-4 shrink-0" />
                <span className="flex-1">
                  {label && <strong className="mr-1">{t(label)}</strong>}
                  {t('offline.rejected')}{' '}
                  <span data-testid="offline-refused-reason">
                    {t('offline.refusedCode', { code: op.refusal?.code ?? `HTTP ${op.refusal?.status}` })}
                  </span>
                </span>
                <button
                  data-testid="offline-refused-retry"
                  onClick={() => reportFailure(retry(op.id))}
                  className="rounded bg-white/20 px-2 py-0.5 text-xs hover:bg-white/30"
                >
                  {t('common.retry')}
                </button>
                <button
                  data-testid="offline-refused-dismiss"
                  onClick={() => reportFailure(offlineQueue.remove(op.id))}
                  className="rounded bg-white/20 px-2 py-0.5 text-xs hover:bg-white/30"
                >
                  {t('offline.dismissRefused')}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </>
  )
}
