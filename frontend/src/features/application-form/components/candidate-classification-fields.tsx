import { useId } from 'react'
import { activeOptions, FORM_OPTION_CATEGORIES, labelFor } from '@/features/form-options/form-options-model'
import { useFormOptions } from '@/features/form-options/use-form-options'
import { cn } from '@/shared/lib/cn'
import { SuggestInput } from '@/shared/ui/suggest-input'
import { CLASSIFICATION_MAX_LENGTH, INDUSTRY_PATH } from '../form-model'
import type { FormContext } from './sections'

export function CandidateClassificationFields({ ctx, saving }: { ctx: FormContext; saving: boolean }) {
  const id = useId()
  const { options } = useFormOptions()
  const category = FORM_OPTION_CATEGORIES.industry
  const suggestions = activeOptions(options, category).map(option => option.value)
  const value = ctx.draft.extras[INDUSTRY_PATH] ?? ''
  const change = (next: string) => ctx.setDraft(current => ({
    ...current,
    extras: { ...current.extras, [INDUSTRY_PATH]: next },
  }))

  return (
    <div className={cn('af-assign-field', ctx.updated.includes(INDUSTRY_PATH) && 'is-updated')} data-field={INDUSTRY_PATH}>
      <div className="af-assign-label">{ctx.editing ? <label htmlFor={id}>Industry / Sector</label> : 'Industry / Sector'}</div>
      {ctx.editing
        ? <SuggestInput id={id} value={value} disabled={saving} maxLength={CLASSIFICATION_MAX_LENGTH}
            options={suggestions} onChange={change} onBlur={() => {
              if (value !== value.trim()) change(value.trim())
            }} />
        : <p className="af-assign-value">{value ? labelFor(options, category, value) : <span className="af-assign-empty">Not set</span>}</p>}
    </div>
  )
}
