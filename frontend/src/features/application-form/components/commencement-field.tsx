import { useEffect, useRef, useState } from 'react'
import { cn } from '@/shared/lib/cn'
import { isoToText, shapeDateText, textToIso } from '@/features/job-requirements/job-requirements-model'
import { COMMENCEMENT_PATH, formatFormDate } from '../form-model'
import type { FormContext } from './sections'

/**
 * The date of commencement (DOC) of the selected placement, in the Overview strip next to Job, Stage and Recruiter. It is typed into the
 * draft like every other field and goes out with "Save changes" (path `application.commencementDate`). Whoever can edit the form TYPES it as
 * dd/mm/yyyy (the slashes are added for them, the number keypad opens on a phone), the same way the Tasks DOC box works; everybody else sees the date as text. Without a placement there is nothing to date, so the
 * field gives way to a one-line hint. Optional: it is never in "Still missing".
 */
export function CommencementField({ ctx, canWork }: { ctx: FormContext; canWork: boolean }) {
  const value = ctx.draft.extras[COMMENCEMENT_PATH] ?? ''
  const label = 'Date of commencement (DOC)'
  const saved = isoToText(value)
  const [text, setText] = useState(saved)
  const [error, setError] = useState('')
  // A refresh or another edit never throws away what is being typed: the box follows the draft only while it is not focused.
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) { setText(saved); setError('') } }, [saved])
  const put = (next: string) => ctx.setDraft((current) => ({ ...current, extras: { ...current.extras, [COMMENCEMENT_PATH]: next } }))
  const settle = (typed: string) => {
    if (typed.trim() === '') { setError(''); put(''); return }
    const iso = textToIso(typed)
    if (iso) { setError(''); put(iso); return }
    setError('Type the date as dd/mm/yyyy')
  }
  if (!ctx.form.application) {
    return (
      <div className="af-assign-field af-doc-field" data-assign="doc">
        <div className="af-assign-label"><span>{label}</span></div>
        <p className="af-note">Choose a job first</p>
      </div>
    )
  }
  return (
    <div className={cn('af-assign-field af-doc-field', ctx.updated.includes(COMMENCEMENT_PATH) && 'is-updated')} data-assign="doc" data-field={COMMENCEMENT_PATH}>
      <div className="af-assign-label"><label htmlFor="af-assign-doc">{label}</label></div>
      {canWork
        ? <>
          <input id="af-assign-doc" className={cn('ui-input af-doc-input', error && 'is-error')} type="text" inputMode="numeric" autoComplete="off" maxLength={10}
            placeholder="dd/mm/yyyy" value={text} aria-label={label} aria-invalid={error ? true : undefined} aria-describedby={error ? 'af-assign-doc-error' : undefined}
            onChange={(event) => { const shaped = shapeDateText(event.target.value); setText(shaped); if (shaped.length === 10) settle(shaped); else if (error) setError('') }}
            onFocus={() => { focused.current = true }}
            onBlur={() => { focused.current = false; if (text !== saved) settle(text); if (textToIso(text) === null && text.trim() !== '') setText(saved) }}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); settle(text); event.currentTarget.blur() } }} />
          {error && <p className="af-note is-error" id="af-assign-doc-error" role="alert">{error}</p>}
        </>
        : <p className="af-assign-value" id="af-assign-doc">{value ? formatFormDate(value) : <span className="af-assign-empty">Not set</span>}</p>}
    </div>
  )
}
