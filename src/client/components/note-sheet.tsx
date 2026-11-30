import { useEffect, useReducer, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '@/lib/auth'
import { useNoteSheet } from '@/lib/note-sheet-context'
import { useCalls } from '@/lib/calls-context'
import { getCallNoteDraft, setCallNoteDraft } from '@/lib/call-note-drafts'
import { useDraft } from '@/lib/use-draft'
import { encryptNote } from '@/lib/platform'
import { hubAdminReaders, NoAdminReaderError } from '@/lib/admin-recipient'
import { resolveCallHubId } from '@/lib/call-hubs'

import { createNote, updateNote, getCallHistory, getCustomFields, getActiveHub, type CallRecord } from '@/lib/api'
import type { CustomFieldDefinition } from '@shared/types'
import { fieldMatchesContext } from '@shared/types'
import { useToast } from '@/lib/toast'
import type { NotePayload } from '@shared/types'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetFooter,
} from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Lock, Save, Clock, MessageSquare } from 'lucide-react'
import { CustomFieldInputs, validateCustomFields } from '@/components/notes/custom-field-inputs'
import { TEXT_INPUT_PRIVACY_PROPS } from '@/lib/text-input-privacy'

export function NoteSheet() {
  const { t } = useTranslation()
  const { hasDeviceKey, publicKey, isAdmin } = useAuth()
  const { isOpen, mode, editNoteId, initialCallId, initialConversationId, initialHubId, initialText, initialFields, close, onSaved } = useNoteSheet()
  const { toast } = useToast()
  const { dismissEndedCall } = useCalls()
  const [saving, setSaving] = useState(false)
  const [recentCalls, setRecentCalls] = useState<CallRecord[]>([])
  const [customFields, setCustomFields] = useState<CustomFieldDefinition[]>([])
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({})

  const isConversationNote = !!initialConversationId
  const draftKey = mode === 'edit' && editNoteId ? `edit:${editNoteId}` : isConversationNote ? `conv:${initialConversationId}` : 'new'
  const draft = useDraft(draftKey)

  // A note opened on a call the app holds (the "Call Ended" prompt) belongs to that call's
  // own hub, and its text IS the in-call note draft — the same in-memory entry the call
  // panel was writing, not a copy. Neither the call id nor the text is persisted: the
  // persisted `useDraft` below is bypassed for both.
  const heldCallId = mode === 'new' && !isConversationNote && initialCallId && initialHubId ? initialCallId : ''
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  const text = heldCallId ? getCallNoteDraft(heldCallId) : draft.text
  const callId = heldCallId || draft.callId
  const setText = (value: string) => {
    if (heldCallId) {
      setCallNoteDraft(heldCallId, value)
      rerender()
    } else {
      draft.setText(value)
    }
  }

  // Seed draft from initial values when sheet opens
  useEffect(() => {
    if (!isOpen) return
    if (mode === 'edit' && initialText && !draft.text) {
      draft.setText(initialText)
    }
    if (initialCallId && !heldCallId && !draft.callId) {
      draft.setCallId(initialCallId)
    }
    // Seed custom field values from initial (edit mode)
    if (mode === 'edit' && initialFields) {
      for (const [key, val] of Object.entries(initialFields)) {
        if (draft.fields[key] === undefined) {
          draft.setFieldValue(key, val)
        }
      }
    }
  }, [isOpen, mode, initialText, initialCallId, heldCallId])

  // Load custom fields and recent calls
  useEffect(() => {
    if (!isOpen) return
    getCustomFields().then(r => setCustomFields(r.fields)).catch(() => toast(t('common.error'), 'error'))
    if (isAdmin && !isConversationNote) {
      getCallHistory({ limit: 20 }).then(r => setRecentCalls(r.calls)).catch(() => toast(t('common.error'), 'error'))
    }
  }, [isAdmin, isOpen, isConversationNote])

  async function handleSave() {
    if (!hasDeviceKey || !publicKey || !text.trim()) return
    // For new notes: require either callId or conversationId
    if (mode === 'new' && !isConversationNote && !callId.trim()) return

    // Validate custom fields
    const errors = validateCustomFields(visibleFields, draft.fields, t, { isAdmin })
    setValidationErrors(errors)
    if (Object.keys(errors).length > 0) return

    setSaving(true)
    try {
      // Build NotePayload with custom field values
      const payload: NotePayload = { text }
      const fieldValues = Object.entries(draft.fields).filter(([, v]) => v !== '' && v !== undefined)
      if (fieldValues.length > 0) {
        payload.fields = Object.fromEntries(fieldValues)
      }
      // V2 per-note ephemeral key encryption (forward secrecy)
      const authorPub = publicKey
      // The note's hub: a conversation note and a held call's note belong to
      // that conversation's / call's hub, which may not be the active one. An
      // edit is written through the active hub.
      const noteHubId = mode === 'edit' && editNoteId
        ? getActiveHub()
        : isConversationNote || heldCallId
          ? initialHubId
          : resolveCallHubId(callId, getActiveHub())
      // Sealed to EVERY admin of that hub — the hub's admin reader set — so a
      // second admin reads it too (#1035). No reader means no admin could ever
      // open it: refuse, keep the text in the editor, and say why. The old
      // `adminDecryptionPubkey || authorPub` wrapped it twice to the author
      // instead, which saved, showed as saved, and left admins locked out with
      // no error at either end (#1468).
      let admins
      try {
        admins = await hubAdminReaders(noteHubId)
      } catch (err) {
        if (err instanceof NoAdminReaderError) {
          toast(t('notes.noAdminRecipient'), 'error')
          return
        }
        throw err
      }
      const { encryptedContent, authorEnvelope, adminEnvelopes } = await encryptNote(JSON.stringify(payload), authorPub, admins)

      if (mode === 'edit' && editNoteId) {
        await updateNote(editNoteId, { encryptedContent, authorEnvelope, adminEnvelopes })
      } else if (isConversationNote) {
        await createNote({ conversationId: initialConversationId, encryptedContent, authorEnvelope, adminEnvelopes }, noteHubId)
      } else {
        await createNote({ callId, encryptedContent, authorEnvelope, adminEnvelopes }, noteHubId)
      }
      if (heldCallId) {
        // Written up: no longer an unsaved draft, and the call stops asking for a note.
        setCallNoteDraft(heldCallId, '')
        dismissEndedCall(heldCallId)
      }
      draft.clearDraft()
      close()
      onSaved?.()
    } catch {
      toast(t('common.error'), 'error')
    } finally {
      setSaving(false)
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      handleSave()
    }
  }

  const isMac = typeof navigator !== 'undefined' && navigator.platform?.includes('Mac')
  const modKey = isMac ? '\u2318' : 'Ctrl'

  // Filter fields: context match + role visibility
  const fieldContext = isConversationNote ? 'conversation-notes' as const : 'call-notes' as const
  const visibleFields = customFields
    .filter(f => fieldMatchesContext(f, fieldContext))
    .filter(f => isAdmin || f.visibleToUsers)

  const canSave = saving || !text.trim() || (mode === 'new' && !isConversationNote && !callId.trim())

  return (
    <Sheet open={isOpen} onOpenChange={open => { if (!open) close() }}>
      <SheetContent side="right" className="sm:max-w-[480px] flex flex-col" onKeyDown={handleKeyDown} data-testid="note-sheet">
        <SheetHeader>
          <SheetTitle>
            {mode === 'edit'
              ? t('notes.editNote')
              : isConversationNote
                ? t('notes.newConversationNote', { defaultValue: 'New Conversation Note' })
                : t('notes.newNote')}
          </SheetTitle>
          <SheetDescription className="flex items-center gap-1">
            <Lock className="h-3 w-3" />
            {t('notes.encryptionNote')}
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 space-y-4 px-4 overflow-y-auto">
          {/* Conversation note indicator */}
          {isConversationNote ? (
            <div className="space-y-2">
              <Label>{t('notes.linkedTo', { defaultValue: 'Linked to' })}</Label>
              <Badge variant="secondary" className="text-sm">
                <MessageSquare className="h-3 w-3" />
                {t('notes.conversationNote', { defaultValue: 'Conversation' })} {initialConversationId.slice(0, 12)}...
              </Badge>
            </div>
          ) : (
            /* Call ID field */
            <div className="space-y-2">
              <Label htmlFor="sheet-call-id">{t('notes.callId')}</Label>
              {initialCallId && mode === 'new' ? (
                <Badge variant="secondary" className="text-sm">{initialCallId.slice(0, 24)}</Badge>
              ) : recentCalls.length > 0 ? (
                <Select
                  value={callId || undefined}
                  onValueChange={(v) => {
                    if (v === '__manual') {
                      draft.setCallId('')
                    } else {
                      draft.setCallId(v)
                    }
                  }}
                >
                  <SelectTrigger id="sheet-call-id">
                    <SelectValue placeholder={t('notes.selectCall')} />
                  </SelectTrigger>
                  <SelectContent>
                    {recentCalls.map(call => (
                      <SelectItem key={call.id} value={call.id}>
                        {call.callerNumber} — {new Date(call.startedAt).toLocaleString()}
                      </SelectItem>
                    ))}
                    <SelectItem value="__manual" data-testid="call-id-manual-option">{t('notes.enterManually')}</SelectItem>
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  id="sheet-call-id"
                  data-testid="sheet-call-id-input"
                  value={callId}
                  onChange={e => draft.setCallId(e.target.value)}
                  placeholder={t('notes.callIdPlaceholder')}
                  disabled={mode === 'edit'}
                />
              )}
            </div>
          )}

          {/* Custom fields */}
          <CustomFieldInputs
            fields={visibleFields}
            values={draft.fields}
            onChange={vals => {
              for (const [k, v] of Object.entries(vals)) {
                draft.setFieldValue(k, v)
              }
            }}
            errors={validationErrors}
            disabled={false}
            idPrefix="sheet"
          />

          {/* Note textarea */}
          <div className="space-y-2">
            <Label htmlFor="sheet-note-text">{mode === 'edit' ? t('notes.editNote') : t('notes.newNote')}</Label>
            <textarea
              id="sheet-note-text"
              data-testid="sheet-note-text"
              value={text}
              onChange={e => setText(e.target.value)}
              placeholder={t('notes.notePlaceholder')}
              rows={8}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring resize-y min-h-[120px]"
              autoFocus
              {...TEXT_INPUT_PRIVACY_PROPS}
            />
          </div>

          {/* Draft indicator */}
          {draft.savedAt && (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Clock className="h-3 w-3" />
              {t('notes.draftSaved')} — {new Date(draft.savedAt).toLocaleTimeString()}
            </p>
          )}
        </div>

        <SheetFooter className="border-t border-border">
          <div className="flex items-center gap-2 w-full">
            <Button data-testid="sheet-save-btn" onClick={handleSave} disabled={canSave}>
              <Save className="h-4 w-4" />
              {saving ? t('common.loading') : t('common.save')}
            </Button>
            <Button variant="outline" onClick={close}>
              {t('common.cancel')}
            </Button>
            <span className="ml-auto text-xs text-muted-foreground">
              {modKey}+Enter
            </span>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
