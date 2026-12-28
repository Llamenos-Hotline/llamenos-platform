import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Loader2 } from 'lucide-react'
import type { ChannelAssignmentStatus, ChannelAssignmentsResponse, ChannelIdentity } from '@protocol/schemas/provider-setup'
import { listHubs, ApiError, type Hub } from '@/lib/api'
import { assignChannel, assignNumber, getChannelAssignments } from '@/lib/api/provider-setup'
import { useToast } from '@/lib/toast'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SectionBody, SectionDescription } from '@/components/admin-shell/section-layout'

/** The label of each channel, shared with every other place a channel is named. */
export const CHANNEL_LABEL = {
  sms: 'userProfile.channelSms',
  whatsapp: 'userProfile.channelWhatsapp',
  signal: 'userProfile.channelSignal',
  rcs: 'userProfile.channelRcs',
  telegram: 'userProfile.channelTelegram',
} as const satisfies Record<ChannelIdentity['channel'], string>

/** What each status is called; `assigned` is named by the hub in the select beside it. */
const STATUS_LABEL = {
  assigned: 'channelAssignments.hub',
  'only-hub': 'channelAssignments.onlyHub',
  'archived-hub': 'channelAssignments.archivedHub',
  unassigned: 'channelAssignments.unassigned',
  'switched-off': 'channelAssignments.switchedOff',
  'hub-account': 'channelAssignments.hubAccount',
} as const satisfies Record<ChannelAssignmentStatus, string>

/** Why deliveries do not reach the hub shown, for each status under which they do not. */
const REFUSED_WARNING: Partial<Record<ChannelAssignmentStatus, string>> = {
  'archived-hub': 'channelAssignments.archivedHubWarning',
  unassigned: 'channelAssignments.unassignedWarning',
  'switched-off': 'channelAssignments.switchedOffWarning',
  'hub-account': 'channelAssignments.hubAccountWarning',
}

const SELECT_CLASS =
  'h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50'

/** The instance administrator's one place to give each messaging channel and receiving number to its hub (#3954). */
export function ChannelAssignmentsSection() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const [data, setData] = useState<ChannelAssignmentsResponse | null>(null)
  const [hubs, setHubs] = useState<Hub[]>([])
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [newNumber, setNewNumber] = useState('')
  const [newNumberHub, setNewNumberHub] = useState('')

  const load = useCallback(async () => {
    try {
      const [assignments, hubList] = await Promise.all([getChannelAssignments(), listHubs()])
      setData(assignments)
      setHubs(hubList.hubs)
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const active = hubs.filter((h) => data?.activeHubIds.includes(h.id))
  const hubName = (id: string) => hubs.find((h) => h.id === id)?.name ?? id

  async function change(key: string, run: () => Promise<ChannelAssignmentsResponse>): Promise<boolean> {
    setBusy(key)
    try {
      setData(await run())
      toast(t('channelAssignments.saved'), 'success')
      return true
    } catch (err) {
      toast(t('channelAssignments.failed', { reason: err instanceof ApiError ? refusalOf(err) : t('common.error') }), 'error')
      return false
    } finally {
      setBusy(null)
    }
  }

  if (loadFailed) return <div className="text-destructive" data-testid="channel-assignments-error">{t('common.error')}</div>
  if (!data) return <div className="text-muted-foreground">{t('common.loading')}</div>

  return (
    <SectionBody>
      <SectionDescription>{t('channelAssignments.description')}</SectionDescription>

      <div className="space-y-3" data-testid="channel-assignments-channels">
        <h2 className="text-sm font-semibold">{t('channelAssignments.channelsHeading')}</h2>
        {data.channels.length === 0 && <p className="text-sm text-muted-foreground">{t('channelAssignments.noChannels')}</p>}
        {data.channels.map((entry) => (
          <div
            key={entry.channel}
            className="flex flex-wrap items-center gap-3 rounded-md border p-3"
            data-testid={`channel-assignment-row-${entry.channel}`}
            data-status={entry.status}
          >
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{t(CHANNEL_LABEL[entry.channel])}</p>
              {entry.identity && <p className="truncate font-mono text-xs text-muted-foreground">{entry.identity}</p>}
              <RefusedWarning status={entry.status} testId={`channel-assignment-warning-${entry.channel}`} />
            </div>
            <StatusBadge status={entry.status} testId={`channel-assignment-status-${entry.channel}`} />
            <select
              className={SELECT_CLASS}
              aria-label={`${t(CHANNEL_LABEL[entry.channel])}: ${t('channelAssignments.hub')}`}
              data-testid={`channel-assignment-select-${entry.channel}`}
              value={entry.hubId ?? ''}
              disabled={busy !== null}
              onChange={(e) => void change(entry.channel, () => assignChannel({ channel: entry.channel, hubId: e.target.value || null }))}
            >
              <option value="">{t('channelAssignments.unassigned')}</option>
              {entry.status === 'archived-hub' && entry.hubId && <option value={entry.hubId}>{hubName(entry.hubId)}</option>}
              {active.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
            {busy === entry.channel && <Loader2 className="h-4 w-4 animate-spin" />}
          </div>
        ))}
      </div>

      <div className="space-y-3" data-testid="channel-assignments-numbers">
        <h2 className="text-sm font-semibold">{t('channelAssignments.numbersHeading')}</h2>
        {data.numbers.length === 0 && <p className="text-sm text-muted-foreground">{t('channelAssignments.noNumbers')}</p>}
        {data.numbers.map((entry) => (
          <div
            key={entry.number}
            className="flex flex-wrap items-center gap-3 rounded-md border p-3"
            data-testid={`number-assignment-row-${entry.number}`}
            data-status={entry.status}
          >
            <div className="min-w-0 flex-1">
              <span className="font-mono text-sm">{entry.number}</span>
              <RefusedWarning status={entry.status} testId={`number-assignment-warning-${entry.number}`} />
            </div>
            {entry.status !== 'assigned' && <StatusBadge status={entry.status} testId={`number-assignment-status-${entry.number}`} />}
            {entry.status === 'hub-account' && (
              <Button
                variant="outline"
                size="sm"
                data-testid={`number-assignment-confirm-${entry.number}`}
                disabled={busy !== null}
                onClick={() => void change(entry.number, () => assignNumber({ number: entry.number, hubId: entry.hubId }))}
              >
                {t('channelAssignments.confirmNumber')}
              </Button>
            )}
            <select
              className={SELECT_CLASS}
              aria-label={`${entry.number}: ${t('channelAssignments.hub')}`}
              data-testid={`number-assignment-select-${entry.number}`}
              value={entry.hubId ?? ''}
              disabled={busy !== null}
              onChange={(e) => void change(entry.number, () => assignNumber({ number: entry.number, hubId: e.target.value || null }))}
            >
              <option value="">{t('channelAssignments.unassigned')}</option>
              {entry.status === 'archived-hub' && entry.hubId && <option value={entry.hubId}>{hubName(entry.hubId)}</option>}
              {active.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </div>
        ))}
        <form
          className="flex flex-wrap items-center gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (!newNumber.trim() || !newNumberHub) return
            void change('new-number', () => assignNumber({ number: newNumber.trim(), hubId: newNumberHub })).then((ok) => {
              if (ok) setNewNumber('')
            })
          }}
        >
          <Input
            className="w-64"
            value={newNumber}
            onChange={(e) => setNewNumber(e.target.value)}
            placeholder={t('channelAssignments.numberPlaceholder')}
            aria-label={t('channelAssignments.numbersHeading')}
            data-testid="number-assignment-input"
          />
          <select
            className={SELECT_CLASS}
            aria-label={t('channelAssignments.hub')}
            data-testid="number-assignment-hub"
            value={newNumberHub}
            onChange={(e) => setNewNumberHub(e.target.value)}
          >
            <option value="">{t('channelAssignments.hub')}</option>
            {active.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
          </select>
          <Button type="submit" disabled={busy !== null || !newNumber.trim() || !newNumberHub} data-testid="number-assignment-add">
            {t('channelAssignments.giveNumber')}
          </Button>
        </form>
      </div>
    </SectionBody>
  )
}

/** A status, marked as a warning when deliveries under it do not reach the hub shown. */
function StatusBadge({ status, testId }: { status: ChannelAssignmentStatus; testId: string }) {
  const { t } = useTranslation()
  return (
    <Badge variant="outline" className={REFUSED_WARNING[status] ? 'border-destructive/50 text-destructive' : undefined} data-testid={testId}>
      {t(STATUS_LABEL[status])}
    </Badge>
  )
}

/** Why deliveries do not reach the hub shown, when they do not: the screen never shows a working state while they do not. */
function RefusedWarning({ status, testId }: { status: ChannelAssignmentStatus; testId: string }) {
  const { t } = useTranslation()
  const warning = REFUSED_WARNING[status]
  if (!warning) return null
  return (
    <p className="mt-1 flex items-center gap-1 text-xs text-destructive" data-testid={testId}>
      <AlertTriangle className="h-3 w-3" />
      {t(warning)}
    </p>
  )
}

/** What the server said, when it said something readable; its body is `{ error }`. */
function refusalOf(err: ApiError): string {
  try {
    const parsed: unknown = JSON.parse(err.body)
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string') return parsed.error
  } catch { /* not JSON */ }
  return String(err.status)
}
