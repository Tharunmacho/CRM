import { useId } from 'react'
import { cn } from '@/shared/lib/cn'
import { SuggestInput } from '@/shared/ui/suggest-input'
import { jobTitleFieldNote } from '../job-title'
import { useJobTitleOptions } from '../use-job-title-options'
import '@/styles/job-title.css'

interface Props {
  /** The candidate's title and its source when the dialog opened: the box starts with them, and a change is measured from them. */
  original: string | null | undefined
  source: string | null | undefined
  value: string
  /** "Use automatic" was chosen: the title goes back to the server's on saving. */
  useAutomatic: boolean
  onChange: (value: string, useAutomatic: boolean) => void
  className?: string
}

/**
 * The Job title box of the candidate edit dialog: the shared suggestion box (any title may be typed), where the title came from
 * under it, and "Use automatic" while the title is staff's own. A div rather than Field's <label>: the note holds a button, and a
 * label may hold one control only.
 */
export function JobTitleField({ original, source, value, useAutomatic, onChange, className }: Props) {
  const id = useId()
  const options = useJobTitleOptions()
  const { note, offerAutomatic } = jobTitleFieldNote(original, source, value, useAutomatic)
  // A title staff set goes back to the server's own; a title typed over an automatic one simply returns to that one.
  const automatic = () => (source === 'manual' ? onChange('', true) : onChange(original ?? '', false))
  return (
    <div className={cn('ui-field', className)}>
      <label className="ui-field-label" htmlFor={id}>Job title</label>
      <SuggestInput id={id} value={value} options={options} maxLength={100} aria-describedby={note ? `${id}-note` : undefined}
        placeholder={useAutomatic ? 'Automatic job title' : 'Type a job title'} onChange={(next) => onChange(next, false)} />
      {note && (
        <span id={`${id}-note`} className="ui-field-hint jt-note">
          <span>{note}</span>
          {offerAutomatic && <button type="button" className="jt-auto" onClick={automatic}>Use automatic</button>}
        </span>
      )}
    </div>
  )
}
