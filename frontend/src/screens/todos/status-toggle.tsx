import { Check } from 'lucide-react'
import { Switch } from '@/shared/ui/primitives'
import type { SheetStatus } from './sheet-model'

/**
 * Pending / Completed as the app's toggle switch with its word beside it: "Pending" (amber) when off, "Completed" (green, with a check) when on.
 * `subject` is what the line is about (its client or task); it names the switch for screen readers ("Al Ghurair, Dubai: mark completed").
 */
export function StatusToggle({ status, subject, onChange }: { status: SheetStatus; subject: string; onChange: (status: SheetStatus) => void }) {
  const done = status === 'completed'
  return <div className={'td-toggle ' + (done ? 'is-done' : 'is-pending')}>
    <Switch compact checked={done} label={`${subject || 'This line'}: mark completed`} onChange={on => onChange(on ? 'completed' : 'pending')} />
    <span className="td-toggle-word">{done ? <><Check size={13} aria-hidden="true" />Completed</> : 'Pending'}</span>
  </div>
}

/** "Show: All / Pending / Completed" as toggle buttons. */
export function StatusFilter({ value, onChange }: { value: 'all' | SheetStatus; onChange: (value: 'all' | SheetStatus) => void }) {
  return <div className="td-filter" role="group" aria-label="Show">
    <span className="td-filter-label">Show</span>
    {([['all', 'All'], ['pending', 'Pending'], ['completed', 'Completed']] as const).map(([key, label]) =>
      <button key={key} type="button" aria-pressed={value === key} className={value === key ? 'is-on' : undefined} onClick={() => onChange(key)}>{label}</button>)}
  </div>
}
