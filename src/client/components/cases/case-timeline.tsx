import { useState, useEffect, useCallback, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useAuth } from '@/lib/auth'
import { useToast } from '@/lib/toast'
import {
  listInteractions,
  type CaseInteraction,
  type InteractionType,
} from '@/lib/api'
import { openCase } from '@/lib/platform'
import { postCaseComment } from '@/lib/case-writes'
import * as keyManager from '@/lib/key-manager'
import { TimelineItem } from './timeline-item'
import { LoadFailed } from './load-failed'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  ArrowUpDown,
  Loader2,
  Send,
  History,
} from 'lucide-react'
import { HelpTooltip } from '@/components/ui/help-tooltip'

// --- Filter types for dropdown ---

const FILTER_TYPES: ReadonlyArray<{ value: InteractionType | 'all'; labelKey: string }> = [
  { value: 'all', labelKey: 'cases.timeline.filter.all' },
  { value: 'note', labelKey: 'cases.timeline.filter.note' },
  { value: 'call', labelKey: 'cases.timeline.filter.call' },
  { value: 'status_change', labelKey: 'cases.timeline.filter.statusChange' },
  { value: 'comment', labelKey: 'cases.timeline.filter.comment' },
  { value: 'file_upload', labelKey: 'cases.timeline.filter.fileUpload' },
  { value: 'message', labelKey: 'cases.timeline.filter.message' },
  { value: 'referral', labelKey: 'cases.timeline.filter.referral' },
  { value: 'assessment', labelKey: 'cases.timeline.filter.assessment' },
  { value: 'report_conversion', labelKey: 'cases.interactionReportConversion' },
]

const NO_INTERACTIONS: CaseInteraction[] = []

export interface CaseTimelineProps {
  /** Record ID to load interactions for */
  recordId: string
  /** The record's own hub (`record.hubId`): comments are sealed to its admins and filed in it. */
  hubId: string
  /** Map of pubkey -> display name for resolving author names */
  volunteerNames: Record<string, string>
  /** Reader pubkeys for encrypting new comments */
  readerPubkeys: string[]
  /** Status hash -> label/color mapping for status_change rendering */
  statusLabels?: Record<string, { label: string; color: string }>
  /** Hash function for blind index (interactionTypeHash) */
  computeTypeHash?: (type: InteractionType) => string
}

export function CaseTimeline({
  recordId,
  hubId,
  volunteerNames,
  readerPubkeys,
  statusLabels,
  computeTypeHash,
}: CaseTimelineProps) {
  const { t } = useTranslation()
  const { hasDeviceKey, publicKey } = useAuth()
  const { toast } = useToast()

  // --- State ---
  const [newestFirst, setNewestFirst] = useState(true)
  const [typeFilter, setTypeFilter] = useState<string>('all')
  const [decryptedMap, setDecryptedMap] = useState<Map<string, string>>(new Map())
  const [commentText, setCommentText] = useState('')
  const [sending, setSending] = useState(false)

  // --- Load interactions ---
  // Keyed by record, so one record's timeline is never shown under another's,
  // and polled: a failed poll leaves what is on screen.
  const queryClient = useQueryClient()
  const queryKey = useMemo(() => ['record-timeline', hubId, recordId], [hubId, recordId])
  const query = useQuery({
    queryKey,
    queryFn: () => listInteractions(recordId, { limit: 200 }, hubId),
    refetchInterval: 15_000,
    gcTime: 0,
  })
  const interactions = query.data?.interactions ?? NO_INTERACTIONS

  // --- Decrypt interaction content ---
  useEffect(() => {
    if (interactions.length === 0 || !publicKey) return
    if (!hasDeviceKey || !keyManager.isUnlocked()) return

    ;(async () => {
      const newMap = new Map<string, string>()
      for (const interaction of interactions) {
        if (interaction.encryptedContent && interaction.contentEnvelopes?.length) {
          const plaintext = await openCase(
            'comment',
            interaction.encryptedContent,
            interaction.contentEnvelopes,
          )
          if (plaintext !== null) {
            newMap.set(interaction.id, plaintext)
          }
        }
      }
      setDecryptedMap(newMap)
    })()
  }, [interactions, hasDeviceKey, publicKey])

  // --- Filter and sort ---
  const filteredInteractions = interactions.filter(i => {
    if (typeFilter === 'all') return true
    return i.interactionType === typeFilter
  })

  const sortedInteractions = [...filteredInteractions].sort((a, b) => {
    const diff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    return newestFirst ? -diff : diff
  })

  // --- Post comment ---
  const handlePostComment = useCallback(async () => {
    if (!commentText.trim() || !hasDeviceKey || !publicKey) return
    setSending(true)
    try {
      // Sealed to the case's readers and every admin of the RECORD's hub
      // (#1035) — not the hub being browsed — and filed in that hub.
      const newInteraction = await postCaseComment(
        { id: recordId, hubId },
        commentText.trim(),
        publicKey,
        readerPubkeys,
        computeTypeHash?.('comment') ?? '',
      )

      queryClient.setQueryData<typeof query.data>(queryKey, prev =>
        prev && { ...prev, interactions: [newInteraction, ...prev.interactions] })
      // Posted onto a timeline that never loaded: ask for it again.
      if (!query.data) void query.refetch()
      setDecryptedMap(prev => {
        const next = new Map(prev)
        next.set(newInteraction.id, commentText.trim())
        return next
      })
      setCommentText('')
    } catch {
      toast(t('cases.timeline.commentError', { defaultValue: 'Failed to post comment' }), 'error')
    } finally {
      setSending(false)
    }
  }, [commentText, hasDeviceKey, publicKey, readerPubkeys, recordId, hubId, computeTypeHash, t, toast, queryClient, queryKey, query])

  // --- Render ---

  if (query.isPending) {
    return (
      <div data-testid="timeline-loading" className="flex items-center justify-center py-12">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    )
  }

  return (
    <div data-testid="case-timeline" className="flex flex-col h-full">
      {/* Toolbar: sort toggle + type filter */}
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border">
        <div className="flex items-center gap-2">
          <HelpTooltip helpKey="caseTimeline" side="bottom" />
          <Button
            variant="ghost"
            size="sm"
            data-testid="timeline-sort-toggle"
            onClick={() => setNewestFirst(prev => !prev)}
            className="gap-1.5"
          >
            <ArrowUpDown className="h-3.5 w-3.5" />
            {newestFirst
              ? t('cases.timeline.newestFirst', { defaultValue: 'Newest first' })
              : t('cases.timeline.oldestFirst', { defaultValue: 'Oldest first' })
            }
          </Button>
        </div>

        <Select value={typeFilter} onValueChange={setTypeFilter}>
          <SelectTrigger size="sm" data-testid="timeline-type-filter" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {FILTER_TYPES.map(ft => (
              <SelectItem key={ft.value} value={ft.value}>
                {t(ft.labelKey)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Timeline items */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        {!query.data ? (
          <LoadFailed
            message={t('cases.timeline.loadError', { defaultValue: 'Failed to load timeline' })}
            onRetry={() => void query.refetch()}
          />
        ) : sortedInteractions.length === 0 ? (
          <div data-testid="timeline-empty" className="flex flex-col items-center justify-center py-12 text-muted-foreground">
            <History className="h-8 w-8 mb-2" />
            <p className="text-sm">
              {typeFilter !== 'all'
                ? t('cases.timeline.noFilteredItems', { defaultValue: 'No items match this filter' })
                : t('cases.timeline.noItems', { defaultValue: 'No timeline activity yet' })
              }
            </p>
          </div>
        ) : (
          <div data-testid="timeline-items">
            {sortedInteractions.map((interaction, index) => (
              <TimelineItem
                key={interaction.id}
                interaction={interaction}
                decryptedText={decryptedMap.get(interaction.id) ?? null}
                authorName={
                  volunteerNames[interaction.authorPubkey]
                  ?? interaction.authorPubkey.slice(0, 8) + '...'
                }
                isLast={index === sortedInteractions.length - 1}
                statusLabels={statusLabels}
              />
            ))}
          </div>
        )}
      </div>

      {/* Inline comment composer */}
      {hasDeviceKey && (
        <div data-testid="timeline-comment-composer" className="border-t border-border px-4 py-3">
          <div className="flex items-end gap-2">
            <Textarea
              data-testid="timeline-comment-input"
              value={commentText}
              onChange={e => setCommentText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  handlePostComment()
                }
              }}
              placeholder={t('cases.timeline.commentPlaceholder', { defaultValue: 'Add a comment...' })}
              rows={2}
              className="flex-1 resize-none"
            />
            <Button
              size="icon-sm"
              data-testid="timeline-comment-submit"
              disabled={!commentText.trim() || sending}
              onClick={handlePostComment}
              aria-label={t('cases.timeline.postComment', { defaultValue: 'Post comment' })}
              className="shrink-0"
            >
              {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
