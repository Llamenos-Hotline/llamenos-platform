import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CustomFieldDefinition } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Save, X } from 'lucide-react'
import { CustomFieldInputs } from './custom-field-inputs'
import { TEXT_INPUT_PRIVACY_PROPS } from '@/lib/text-input-privacy'

interface Props {
  text: string
  fields: Record<string, string | number | boolean>
  customFieldDefs: CustomFieldDefinition[]
  saving: boolean
  onSave: (text: string, fields: Record<string, string | number | boolean>) => void
  onCancel: () => void
}

export function NoteEditForm({ text: initialText, fields: initialFields, customFieldDefs, saving, onSave, onCancel }: Props) {
  const { t } = useTranslation()
  const [text, setText] = useState(initialText)
  const [fields, setFields] = useState(initialFields)

  return (
    <div className="mt-2 space-y-3">
      <textarea
        data-testid="note-edit-input"
        value={text}
        onChange={e => setText(e.target.value)}
        rows={6}
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        {...TEXT_INPUT_PRIVACY_PROPS}
      />
      <CustomFieldInputs
        fields={customFieldDefs}
        values={fields}
        onChange={setFields}
        idPrefix="edit-field"
      />
      <div className="flex gap-2">
        <Button size="sm" data-testid="form-save-btn" onClick={() => onSave(text, fields)} disabled={saving}>
          <Save className="h-3.5 w-3.5" />
          {saving ? t('common.loading') : t('common.save')}
        </Button>
        <Button size="sm" variant="outline" data-testid="form-cancel-btn" onClick={onCancel}>
          <X className="h-3.5 w-3.5" />
          {t('common.cancel')}
        </Button>
      </div>
    </div>
  )
}
