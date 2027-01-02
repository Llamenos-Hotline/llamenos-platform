import { skipToken, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { FileText, Link2, Loader2 } from 'lucide-react'
import { getRecord, listChildRecords, type CaseRecord } from '@/lib/api'
import { formatRelativeTime } from '@/lib/format'
import { useTriage } from '@/lib/case-triage'
import { Badge } from '@/components/ui/badge'
import { LoadFailed } from './load-failed'

/** The record's parent and children, each read from the record's own hub. */
export function RelatedTab({ record }: { record: CaseRecord }) {
  const { t } = useTranslation()
  const { parentRecordId } = record
  const parent = useQuery({
    queryKey: ['record-parent', record.hubId, parentRecordId],
    queryFn: parentRecordId ? () => getRecord(parentRecordId, record.hubId) : skipToken,
    gcTime: 0,
  })
  const children = useQuery({
    queryKey: ['record-children', record.hubId, record.id],
    queryFn: () => listChildRecords(record.id, record.hubId),
    gcTime: 0,
  })

  if (children.isPending || (parentRecordId && parent.isPending)) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    )
  }

  const failed = !children.data || (!!parentRecordId && !parent.data)
  const childRecords = children.data?.records ?? []
  const parentRecord = parentRecordId ? parent.data : undefined

  if (!failed && !parentRecord && childRecords.length === 0) {
    return (
      <div data-testid="case-related-tab">
        <div data-testid="case-related-empty" className="flex flex-col items-center justify-center py-12 text-muted-foreground">
          <Link2 className="h-8 w-8 mb-2 text-muted-foreground/40" />
          <p className="text-sm font-medium">{t('cases.noRelated', { defaultValue: 'No related records' })}</p>
          <p className="text-xs mt-1">{t('cases.noRelatedHint', { defaultValue: 'Child and parent records will appear here.' })}</p>
        </div>
      </div>
    )
  }

  return (
    <div data-testid="case-related-tab" className="space-y-4">
      {/* Whatever was read is shown; what was not is said, never left out silently. */}
      {failed && (
        <LoadFailed
          message={t('cases.loadError', { defaultValue: 'Failed to load cases' })}
          onRetry={() => {
            void children.refetch()
            if (parentRecordId) void parent.refetch()
          }}
        />
      )}

      {parentRecord && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
            {t('cases.parentRecord', { defaultValue: 'Parent Record' })}
          </h4>
          <RelatedRecordCard record={parentRecord} />
        </div>
      )}

      {childRecords.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
            {t('cases.childRecords', { defaultValue: 'Child Records' })} ({childRecords.length})
          </h4>
          {childRecords.map(child => (
            <RelatedRecordCard key={child.id} record={child} />
          ))}
        </div>
      )}
    </div>
  )
}

function RelatedRecordCard({ record }: { record: CaseRecord }) {
  const { t } = useTranslation()
  const triage = useTriage(record)
  return (
    <div
      data-testid="related-record-card"
      className="flex items-center gap-3 rounded-md border border-border px-3 py-2 hover:bg-accent/30 transition-colors"
    >
      <div className="flex h-8 w-8 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground">
        <FileText className="h-4 w-4" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate">
          {record.caseNumber || record.id.slice(0, 8)}
        </p>
        <p className="text-xs text-muted-foreground">
          {t('cases.createdAt', {
            defaultValue: 'Created {{time}}',
            time: formatRelativeTime(record.createdAt, t),
          })}
        </p>
      </div>
      {triage?.status && (
        <Badge variant="secondary" className="text-[10px]">
          {triage.status}
        </Badge>
      )}
    </div>
  )
}
