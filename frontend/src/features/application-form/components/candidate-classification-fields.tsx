import { useId } from 'react'
import { activeOptions, FORM_OPTION_CATEGORIES, labelFor } from '@/features/form-options/form-options-model'
import { useFormOptions } from '@/features/form-options/use-form-options'
import { cn } from '@/shared/lib/cn'
import { Input } from '@/shared/ui/primitives'
import { SuggestInput } from '@/shared/ui/suggest-input'
import { CLASSIFICATION_MAX_LENGTH, INDUSTRY_PATH, SECTOR_PATH } from '../form-model'
import type { FormContext } from './sections'

export function CandidateClassificationFields({ ctx, saving }: { ctx: FormContext; saving: boolean }) {
  const id = useId()
  const { options } = useFormOptions()
  const category = FORM_OPTION_CATEGORIES.industry
  const suggestions = activeOptions(options, category).map(option => option.value)

  return (
    <div className="mt-4 grid gap-3 sm:grid-cols-2">
      {([['Industry', INDUSTRY_PATH], ['Sector', SECTOR_PATH]] as const).map(([label, path]) => {
        const inputId = id + '-' + label
        const value = ctx.draft.extras[path] ?? ''
        const industry = path === INDUSTRY_PATH
        const change = (next: string) => ctx.setDraft(current => ({
          ...current,
          extras: { ...current.extras, [path]: next },
        }))
        const inputProps = {
          id: inputId,
          value,
          disabled: saving,
          maxLength: CLASSIFICATION_MAX_LENGTH,
          onBlur: () => {
            if (value !== value.trim()) change(value.trim())
          },
        }
        return (
          <div className={cn('af-assign-field', ctx.updated.includes(path) && 'is-updated')} data-field={path} key={path}>
            <div className="af-assign-label">{ctx.editing ? <label htmlFor={inputId}>{label}</label> : label}</div>
            {ctx.editing
              ? industry
                ? <SuggestInput {...inputProps} options={suggestions} onChange={change} />
                : <Input {...inputProps} onChange={event => change(event.target.value)} />
              : <p className="af-assign-value">{value ? (industry ? labelFor(options, category, value) : value) : <span className="af-assign-empty">Not set</span>}</p>}
          </div>
        )
      })}
    </div>
  )
}
