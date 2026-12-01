import { useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { AlertCircle, Pencil, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { Dialog } from '@/shared/ui/overlay'
import { AutoTextarea, Button, IconButton, Select } from '@/shared/ui/primitives'
import { COLUMNS, carriedText, isBlank, stampText, type CellKey, type DraftRow, type SectionInfo, type SheetStatus } from './sheet-model'
import { StatusToggle } from './status-toggle'

export interface RowHandlers {
  onCell: (key: string, cell: CellKey, value: string) => void
  onActivity: (key: string, activity: string) => void
  onStatus: (key: string, status: SheetStatus) => void
  /** The focus left the row (or the person paused typing, or the editor was saved): save it. */
  onSave: (key: string) => void
  onRemove: (key: string) => void
}

interface Props extends RowHandlers {
  info: SectionInfo
  row: DraftRow
  /** The S.No: the row's place in the module's sheet. */
  number: number
  timeZone: string
  error?: string
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>, column: number) => void
}

/** On a phone the on-screen keyboard covers the lower half of the screen: bring the cell being typed in into the middle. */
export function keepVisible(event: FocusEvent<HTMLTextAreaElement>) {
  if (typeof window === 'undefined' || !window.matchMedia('(max-width: 900px)').matches) return
  const box = event.currentTarget
  window.setTimeout(() => { if (document.activeElement === box) box.scrollIntoView({ block: 'center', behavior: 'smooth' }) }, 300)
}

/** Clicking the empty part of a cell puts the cursor in it, like a spreadsheet cell. */
const focusInside = (event: MouseEvent<HTMLTableCellElement>) => {
  if (event.target === event.currentTarget) event.currentTarget.querySelector<HTMLTextAreaElement>('textarea')?.focus()
}

/** One entry of the sheet: a table row of S.No | Activity | Client / Vendor | Purpose / Task | To Whom to Contact | Remarks | Status | Edit and Delete. */
export function TodoRow({ info, row, number, timeZone, error, onKeyDown, ...on }: Props) {
  const [confirming, setConfirming] = useState(false)
  const [editing, setEditing] = useState(false)
  const saved = row.id !== null
  const carried = carriedText(row.line)
  const late = !!row.line?.overdue && row.status === 'pending'
  const subject = row.values.client || row.values.purpose
  const label = (action: string) => `${action} entry ${number} in ${info.label}`

  function remove() {
    if (!saved && isBlank(row.values)) { on.onRemove(row.key); return } // nothing typed yet: nothing to confirm
    setConfirming(true)
  }

  return <>
    <tr data-row={row.key} aria-label={`Entry ${number} in ${info.label}`}
      className={cn(row.status === 'completed' && 'is-done', carried && 'is-carried', late && 'is-overdue', error && 'has-error')}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) on.onSave(row.key) }}>
      <th scope="row" className="td-no" data-label="S.No"><span className="td-no-word">Entry </span>{number}</th>

      <td className="td-act" data-label="Activity">
        <Select value={row.activity} aria-label={`${info.label}, entry ${number}, activity`} onChange={event => on.onActivity(row.key, event.target.value)}>
          <option value="">Select activity</option>
          {info.activities.map(option => <option key={option} value={option}>{option}</option>)}
          {row.activity && !info.activities.includes(row.activity) && <option value={row.activity}>{row.activity}</option>}
        </Select>
        {carried && <span className="td-carried">{carried}</span>}
      </td>

      {COLUMNS.map((column, columnIndex) => <td key={column.key} className="td-text" data-label={column.label} onClick={focusInside}>
        <AutoTextarea rows={1} minRows={1} maxRows={0} maxLength={column.limit} spellCheck={false} className="td-cell-input"
          aria-label={`${info.label}, entry ${number}, ${column.label}`} data-cell={`${number - 1}:${columnIndex}`} data-col={String(columnIndex)}
          value={row.values[column.key]} onChange={event => on.onCell(row.key, column.key, event.target.value)}
          onFocus={keepVisible} onKeyDown={event => onKeyDown(event, columnIndex)} />
      </td>)}

      <td className="td-status-cell" data-label="Status">
        <StatusToggle status={row.status} subject={subject} onChange={status => on.onStatus(row.key, status)} />
        {saved && <small className="td-stamp">{stampText(row, timeZone)}</small>}
      </td>

      <td className="td-row-actions" data-label="Actions">
        <IconButton label={label('Edit')} className="td-edit" onClick={() => setEditing(true)}><Pencil className="h-4 w-4" aria-hidden="true" /><span className="td-act-word">Edit</span></IconButton>
        <IconButton label={label('Delete')} className="td-delete" onClick={remove}><Trash2 className="h-4 w-4" aria-hidden="true" /><span className="td-act-word">Delete</span></IconButton>
      </td>
    </tr>

    {(confirming || error) && <tr className="td-aux"><td colSpan={8}>
      {confirming && <div className="td-confirm" role="alertdialog" aria-label={label('Confirm delete of')}>
        <span>Delete this entry?</span>
        <Button size="sm" variant="danger" autoFocus onClick={() => { setConfirming(false); on.onRemove(row.key) }}>Yes, delete</Button>
        <Button size="sm" onClick={() => setConfirming(false)}>Keep it</Button>
      </div>}
      {error && <p className="td-row-error" role="alert"><AlertCircle size={13} aria-hidden="true" />{error}</p>}
    </td></tr>}

    {editing && <EntryEditor info={info} row={row} number={number} {...on} onClose={() => setEditing(false)} />}
  </>
}

const EDITOR_ORDER: CellKey[] = ['client', 'contact', 'purpose', 'remarks'] // Client and Contact share a line, Purpose and Remarks get a full one

/** The roomy editor of one entry: the same fields in a dialog, Save keeps the changes and Cancel drops them. */
function EntryEditor({ info, row, number, onClose, ...on }: RowHandlers & { info: SectionInfo; row: DraftRow; number: number; onClose: () => void }) {
  const [draft, setDraft] = useState(() => ({ ...row.values, activity: row.activity, status: row.status }))
  const set = (patch: Partial<typeof draft>) => setDraft(previous => ({ ...previous, ...patch }))
  const lines = { client: 2, purpose: 3, contact: 2, remarks: 4 } satisfies Record<CellKey, number>

  function save() {
    for (const column of COLUMNS) if (draft[column.key] !== row.values[column.key]) on.onCell(row.key, column.key, draft[column.key])
    if (draft.activity !== row.activity) on.onActivity(row.key, draft.activity)
    if (draft.status !== row.status) on.onStatus(row.key, draft.status)
    window.setTimeout(() => on.onSave(row.key), 0)
    onClose()
  }

  return <Dialog open onClose={onClose} width="lg" title={`Edit entry ${number} in ${info.label}`}
    footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" onClick={save}>Save</Button></>}>
    <div className="td-editor">
      <label className="td-editor-field"><span>Activity</span>
        <Select value={draft.activity} aria-label="Activity" onChange={event => set({ activity: event.target.value })}>
          <option value="">Select activity</option>
          {info.activities.map(option => <option key={option} value={option}>{option}</option>)}
          {draft.activity && !info.activities.includes(draft.activity) && <option value={draft.activity}>{draft.activity}</option>}
        </Select></label>
      <div className="td-editor-field"><span>Status</span>
        <StatusToggle status={draft.status} subject={draft.client || draft.purpose} onChange={status => set({ status })} /></div>
      {EDITOR_ORDER.map(key => COLUMNS.find(item => item.key === key)!).map(column => <label key={column.key} className={cn('td-editor-field', (column.key === 'purpose' || column.key === 'remarks') && 'is-wide')}><span>{column.label}</span>
        <AutoTextarea className="ui-input td-editor-input" rows={lines[column.key]} minRows={lines[column.key]} maxRows={12} maxLength={column.limit}
          value={draft[column.key]} onChange={event => set({ [column.key]: event.target.value })} /></label>)}
    </div>
  </Dialog>
}
