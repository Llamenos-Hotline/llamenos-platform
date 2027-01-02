import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Loader2, Users } from 'lucide-react'
import { listRecordContacts, type CaseRecord, type EntityTypeDefinition } from '@/lib/api'
import { formatRelativeTime } from '@/lib/format'
import { Badge } from '@/components/ui/badge'
import { LoadFailed } from './load-failed'

export function ContactsTab({ record, entityType }: { record: CaseRecord; entityType: EntityTypeDefinition }) {
  const { t } = useTranslation()
  const query = useQuery({
    queryKey: ['record-contacts', record.hubId, record.id],
    queryFn: () => listRecordContacts(record.id, record.hubId),
    // Nothing outlives the tab: the next one shows what the server says now.
    gcTime: 0,
  })

  if (query.isPending) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    )
  }

  if (!query.data) {
    return (
      <LoadFailed
        message={t('contactDirectory.loadError', { defaultValue: 'Failed to load contacts' })}
        onRetry={() => void query.refetch()}
      />
    )
  }

  const { contacts } = query.data

  if (contacts.length === 0) {
    return (
      <div data-testid="case-contacts-empty" className="flex flex-col items-center justify-center py-12 text-muted-foreground">
        <Users className="h-8 w-8 mb-2 text-muted-foreground/40" />
        <p className="text-sm">{t('cases.noContacts', { defaultValue: 'No contacts linked to this case.' })}</p>
      </div>
    )
  }

  return (
    <div data-testid="case-contacts-tab" className="space-y-2">
      {contacts.map(contact => {
        const roleDef = entityType.contactRoles?.find(r => r.value === contact.role)
        return (
          <div
            key={`${contact.recordId}-${contact.contactId}`}
            data-testid="case-contact-card"
            className="flex items-center gap-3 rounded-md border border-border px-3 py-2"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground">
              <Users className="h-4 w-4" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium truncate">{contact.contactId.slice(0, 12)}...</p>
              <p className="text-xs text-muted-foreground">
                {t('cases.addedAt', {
                  defaultValue: 'Added {{time}}',
                  time: formatRelativeTime(contact.addedAt, t),
                })}
              </p>
            </div>
            {roleDef && (
              <Badge
                variant="secondary"
                className="text-[10px]"
                style={{
                  borderColor: roleDef.color ?? undefined,
                  color: roleDef.color ?? undefined,
                }}
              >
                {roleDef.label}
              </Badge>
            )}
          </div>
        )
      })}
    </div>
  )
}
