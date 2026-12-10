import { Switch } from '@/shared/ui/primitives'
import type { SheetStatus } from './sheet-model'

/**
 * Pending / Completed as the app's toggle switch and nothing else on screen: off = Pending, on (green) = Completed. The word is for screen readers only.
 * `subject` is what the line is about (its client or task); it names the switch for screen readers ("Al Ghurair, Dubai: mark completed").
 */
export function StatusToggle({ status, subject, onChange, disabled }: { status: SheetStatus; subject: string; onChange: (status: SheetStatus) => void; disabled?: boolean }) {
  const done = status === 'completed'
  return <div className={'td-toggle ' + (done ? 'is-done' : 'is-pending')}>
    <Switch compact checked={done} disabled={disabled} label={`${subject || 'This line'}: mark completed`} onChange={on => onChange(on ? 'completed' : 'pending')} />
    <span className="td-sr">{done ? 'Completed' : 'Pending'}</span>
  </div>
}
