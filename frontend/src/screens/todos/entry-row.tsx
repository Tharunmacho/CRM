import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { AlertCircle, Pencil, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { Dialog } from '@/shared/ui/overlay'
import { Button, IconButton, Select, Textarea } from '@/shared/ui/primitives'
import { COLUMNS, SECTIONS, WORDS, carriedText, isBlank, stampText, type CellKey, type DraftRow, type SectionKey, type SheetStatus } from './sheet-model'
import { StatusToggle } from './status-toggle'

export interface EntryHandlers {
  onCell: (key: string, cell: CellKey, value: string) => void
  onActivity: (key: string, activity: string) => void
  onModule?: (key: string, section: SectionKey) => void
  onStatus: (key: string, status: SheetStatus) => void
  /** The focus left the row (or the person paused typing, or the editor was saved): save it. */
  onSave: (key: string) => void
  onRemove: (key: string) => void
}

interface Props extends EntryHandlers {
  row: DraftRow
  /** The number shown in the S.No column (restarts in every section; in the Register it runs through the whole list). */
  number: number
  /** "Interviews" or "Register": what screen readers hear in "Edit entry 3 in Interviews". */
  where: string
  timeZone: string
  error?: string
  /** The Register also shows the module (a dropdown) and the employee under it. */
  withModule?: boolean
  owner?: string
  /** A small note above the Activity box: the day, for a range. */
  meta?: string
  /** data-* attributes that name a text box by its column (for the Enter key to find the next one). */
  cellProps: (column: number) => Record<string, string>
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>, column: number) => void
  onFocusBox?: (event: React.FocusEvent<HTMLTextAreaElement>) => void
  placeholders: boolean
}

const LONG = { client: 70, purpose: 100, contact: 60, remarks: 110 }
/** A line that does not read well in a narrow box opens in the roomy editor when Edit is pressed. */
export const isLongEntry = (row: DraftRow) => (Object.keys(LONG) as CellKey[]).some(key => row.values[key].length > LONG[key])

/** One entry of the To Do as a form line in the Job requirements form's grid: S.No, the boxes, the Pending/Completed toggle and the Edit and Delete buttons. */
export function EntryRow({ row, number, where, timeZone, error, withModule, owner, meta, cellProps, onKeyDown, onFocusBox, placeholders, ...on }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const [confirming, setConfirming] = useState(false)
  const [flash, setFlash] = useState(false)
  const [editing, setEditing] = useState(false)
  const saved = row.id !== null
  const carried = carriedText(row.line)
  const late = !!row.line?.overdue && row.status === 'pending'
  const words = WORDS[row.section]
  const hints: Record<CellKey, string> = { client: words.clientHint, purpose: words.purposeHint, contact: words.contactHint, remarks: words.remarksHint }
  const subject = row.values.client || row.values.purpose
  const label = (action: string) => `${action} entry ${number} in ${where}`
  const activities = SECTIONS.find(item => item.key === row.section)?.activities ?? []

  useEffect(() => {
    if (!flash) return undefined
    const timer = window.setTimeout(() => setFlash(false), 1400)
    return () => window.clearTimeout(timer)
  }, [flash])

  function edit() {
    if (isLongEntry(row)) { setEditing(true); return }
    ref.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus()
    setFlash(true)
  }
  function remove() {
    if (!saved && isBlank(row.values)) { on.onRemove(row.key); return } // nothing typed yet: nothing to confirm
    setConfirming(true)
  }

  const activitySelect = <Select value={row.activity} aria-label={`${where}, entry ${number}, activity`} onChange={event => on.onActivity(row.key, event.target.value)}>
    <option value="">Select activity</option>
    {activities.map(option => <option key={option} value={option}>{option}</option>)}
    {row.activity && !activities.includes(row.activity) && <option value={row.activity}>{row.activity}</option>}
  </Select>

  return <div ref={ref} data-row={row.key} role="group" aria-label={`Entry ${number} in ${where}`}
    className={cn('jrf-row jrf-todo', withModule && 'has-module', row.status === 'completed' && 'is-done', late && 'is-overdue', error && 'has-error', flash && 'is-flash')}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) on.onSave(row.key) }}>
    <span className="jrf-no"><span className="jrf-no-word">Entry </span>{number}</span>

    {withModule && <div className="jrf-cell" data-area="mod">
      <span className="jrf-m" aria-hidden="true">Module</span>
      <Select value={row.section} aria-label={`${where}, entry ${number}, module`} onChange={event => on.onModule?.(row.key, event.target.value as SectionKey)}>
        {SECTIONS.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
      </Select>
      {owner && <span className="td-owner">{owner}</span>}
    </div>}

    <div className="jrf-cell" data-area="act">
      <span className="jrf-m" aria-hidden="true">Activity</span>
      {activitySelect}
      {(carried || meta) && <span className={cn('td-carried', !carried && 'is-plain', late && 'is-late')}>{[meta, carried].filter(Boolean).join(' · ')}</span>}
    </div>

    {COLUMNS.map((column, columnIndex) => <div className="jrf-cell" data-area={column.key} key={column.key}>
      <span className="jrf-m" aria-hidden="true">{column.key === 'client' ? words.client : column.label}</span>
      <Textarea rows={1} minRows={1} maxRows={8} maxLength={column.limit} spellCheck={false} aria-label={`${where}, entry ${number}, ${column.label}`}
        {...cellProps(columnIndex)} value={row.values[column.key]} placeholder={placeholders ? hints[column.key] : undefined}
        onChange={event => on.onCell(row.key, column.key, event.target.value)} onFocus={onFocusBox} onKeyDown={event => onKeyDown(event, columnIndex)} />
    </div>)}

    <div className="jrf-cell td-status-cell" data-area="sta">
      <span className="jrf-m" aria-hidden="true">Status</span>
      <StatusToggle status={row.status} subject={subject} onChange={status => on.onStatus(row.key, status)} />
      {saved && <small className="td-stamp">{stampText(row, timeZone)}</small>}
    </div>

    <div className="td-row-actions" data-area="rm">
      <IconButton label={label('Edit')} className="jrf-ed" onClick={edit}><Pencil className="h-4 w-4" aria-hidden="true" /><span className="td-act-word">Edit</span></IconButton>
      <IconButton label={label('Delete')} className="jrf-rm" onClick={remove}><Trash2 className="h-4 w-4" aria-hidden="true" /><span className="td-act-word">Delete</span></IconButton>
    </div>

    {confirming && <div className="td-confirm" role="alertdialog" aria-label={label('Confirm delete of')}>
      <span>Delete this entry?</span>
      <Button size="sm" variant="danger" autoFocus onClick={() => { setConfirming(false); on.onRemove(row.key) }}>Yes, delete</Button>
      <Button size="sm" onClick={() => setConfirming(false)}>Keep it</Button>
    </div>}
    {error && <p className="jrf-error" role="alert"><AlertCircle size={13} aria-hidden="true" />{error}</p>}

    {editing && <EntryEditor row={row} number={number} where={where} withModule={withModule} {...on} onClose={() => setEditing(false)} />}
  </div>
}

/** The roomy editor of one entry: the same fields in a dialog, Save keeps the changes and Cancel drops them. */
function EntryEditor({ row, number, where, withModule, onClose, ...on }: EntryHandlers & { row: DraftRow; number: number; where: string; withModule?: boolean; onClose: () => void }) {
  const [draft, setDraft] = useState(() => ({ ...row.values, activity: row.activity, section: row.section, status: row.status }))
  const activities = SECTIONS.find(item => item.key === draft.section)?.activities ?? []
  const words = WORDS[draft.section]
  const set = (patch: Partial<typeof draft>) => setDraft(previous => ({ ...previous, ...patch }))

  function save() {
    if (draft.section !== row.section) on.onModule?.(row.key, draft.section)
    for (const column of COLUMNS) if (draft[column.key] !== row.values[column.key]) on.onCell(row.key, column.key, draft[column.key])
    const keep = draft.section === row.section ? draft.activity : (SECTIONS.find(item => item.key === draft.section)?.activities.includes(draft.activity) ? draft.activity : '')
    if (keep !== row.activity) on.onActivity(row.key, keep)
    if (draft.status !== row.status) on.onStatus(row.key, draft.status)
    window.setTimeout(() => on.onSave(row.key), 0)
    onClose()
  }

  return <Dialog open onClose={onClose} width="lg" title={`Edit entry ${number} in ${where}`}
    footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" onClick={save}>Save</Button></>}>
    <div className="td-editor jrf">
      {withModule && <label className="td-editor-field"><span>Module</span>
        <Select value={draft.section} aria-label="Module" onChange={event => set({ section: event.target.value as SectionKey })}>
          {SECTIONS.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
        </Select></label>}
      <label className="td-editor-field"><span>Activity</span>
        <Select value={draft.activity} aria-label="Activity" onChange={event => set({ activity: event.target.value })}>
          <option value="">Select activity</option>
          {activities.map(option => <option key={option} value={option}>{option}</option>)}
        </Select></label>
      <label className="td-editor-field"><span>{words.client}</span>
        <Textarea rows={1} minRows={1} maxRows={6} maxLength={300} value={draft.client} placeholder={words.clientHint} onChange={event => set({ client: event.target.value })} /></label>
      <label className="td-editor-field is-wide"><span>Purpose / Task</span>
        <Textarea rows={2} minRows={2} maxRows={8} maxLength={1000} value={draft.purpose} placeholder={words.purposeHint} onChange={event => set({ purpose: event.target.value })} /></label>
      <label className="td-editor-field"><span>To Whom to Contact</span>
        <Textarea rows={1} minRows={1} maxRows={6} maxLength={300} value={draft.contact} placeholder={words.contactHint} onChange={event => set({ contact: event.target.value })} /></label>
      <label className="td-editor-field is-wide"><span>Remarks</span>
        <Textarea rows={3} minRows={3} maxRows={10} maxLength={4000} value={draft.remarks} placeholder={words.remarksHint} onChange={event => set({ remarks: event.target.value })} /></label>
      <div className="td-editor-field"><span>Status</span>
        <StatusToggle status={draft.status} subject={draft.client || draft.purpose} onChange={status => set({ status })} /></div>
    </div>
  </Dialog>
}
