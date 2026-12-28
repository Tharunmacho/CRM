import { useState, type FocusEvent, type MouseEvent, type ReactNode } from 'react'
import { AlertCircle, Pencil, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { Dialog } from '@/shared/ui/overlay'
import { Button, IconButton } from '@/shared/ui/primitives'
import { carriedText, isEmptyRow, protectsPendingPassport, shownValue, subjectOf, type Cells, type DraftRow, type SectionInfo, type SheetColumn, type SheetStatus } from './sheet-model'
import { CellEditor, type CellKeyEvent } from './todo-cell'
import { StatusToggle } from './status-toggle'

export interface RowHandlers {
  onCell: (key: string, columnId: string, value: string) => void
  onStatus: (key: string, status: SheetStatus) => void
  /** The focus left the row (or the person paused typing, or the editor was saved): save it. */
  onSave: (key: string) => void
  onRemove: (key: string) => void
}

interface Props extends RowHandlers {
  info: SectionInfo
  /** The box's live columns, in order. */
  columns: SheetColumn[]
  row: DraftRow
  /** The S.No: the row's place in the box's sheet. */
  number: number
  /** The S.No shown when it is not the row's place (the Passport register counts down, newest first); defaults to `number`. */
  serial?: number
  error?: string
  onKeyDown: (event: CellKeyEvent, column: number) => void
  /* Optional extras for sheets built on this row (custom report pages); the To Do boxes pass none of them. */
  /** Cells drawn right after the S.No (e.g. "Date & time"). */
  lead?: ReactNode
  /** Cells drawn right after the Status cell (e.g. "Updated"). */
  trail?: ReactNode
  /** Buttons drawn before Edit and Delete (e.g. Move up / Move down). */
  moves?: ReactNode
  /** Someone else's sheet: the values as text, the switch disabled, no Actions cell. */
  readOnly?: boolean
  /** How many cells the row has, for the confirm / error line under it (default: S.No, the columns, Status, Actions). */
  span?: number
  hideSerial?: boolean
  compactValueColumns?: string[]
  draftSerial?: { index: number; value?: number }
}

/** On a phone the on-screen keyboard covers the lower half of the screen: bring the cell being typed in into the middle. */
export function keepVisible(event: FocusEvent<HTMLTextAreaElement | HTMLInputElement>) {
  if (typeof window === 'undefined' || !window.matchMedia('(max-width: 900px)').matches) return
  const box = event.currentTarget
  window.setTimeout(() => { if (document.activeElement === box) box.scrollIntoView({ block: 'center', behavior: 'smooth' }) }, 300)
}

/** Clicking the empty part of a cell puts the cursor in it, like a spreadsheet cell. */
const focusInside = (event: MouseEvent<HTMLTableCellElement>) => {
  if (event.target === event.currentTarget) event.currentTarget.querySelector<HTMLElement>('textarea, input, button')?.focus()
}

/** One entry of the sheet: S.No | the box's own columns | Status | Edit and Delete. */
export function TodoRow({ info, columns, row, number, serial, error, onKeyDown, lead, trail, moves, readOnly = false, span, hideSerial = false, compactValueColumns, draftSerial, ...on }: Props) {
  const [confirming, setConfirming] = useState(false)
  const [editing, setEditing] = useState(false)
  const saved = row.id !== null
  const canDelete = !protectsPendingPassport(row.line)
  const carried = info.key === 'passport' ? null : carriedText(row.line)
  const late = info.key !== 'passport' && !!row.line?.overdue && row.status === 'pending'
  const subject = subjectOf(row, columns)
  const label = (action: string) => `${action} entry ${number} in ${info.label}`

  function remove() {
    if (!saved && isEmptyRow(row, columns)) { on.onRemove(row.key); return } // nothing typed yet: nothing to confirm
    setConfirming(true)
  }

  return <>
    <tr data-row={row.key} aria-label={`Entry ${number} in ${info.label}`}
      className={cn(row.status === 'completed' && 'is-done', carried && 'is-carried', late && 'is-overdue', error && 'has-error')}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) on.onSave(row.key) }}>
      {!hideSerial && <th scope="row" className="td-no" data-label="S.No">
        <span className="td-no-word">Entry </span>{serial ?? number}
      </th>}

      {lead}

      {columns.map((column, index) => <td key={column.id} className={cn('td-cell', `is-${column.kind}`, readOnly && 'is-readonly')} data-label={column.name} data-compact-value={compactValueColumns?.includes(column.id) || undefined} onClick={readOnly ? undefined : focusInside}>
        {!saved && draftSerial?.index === index
          ? <span className="td-cell-text" title="Final serial number is assigned when saved">{draftSerial.value ?? 'Auto'}</span>
          : readOnly ? <span className="td-cell-text">{shownValue(column, row.cells[column.id] ?? '')}</span> : <CellEditor column={column} passport={info.key === 'passport'} value={row.cells[column.id] ?? ''} label={`${info.label}, entry ${number}, ${column.name}`} at={`${number - 1}:${index}`}
          onChange={value => on.onCell(row.key, column.id, value)} onFocus={keepVisible} onKeyDown={event => onKeyDown(event, index)} />}
      </td>)}

      <td className="td-status-cell" data-label="Status">
        {carried && <span className="td-carried">{carried}</span>}
        <StatusToggle status={row.status} subject={subject} disabled={readOnly} onChange={status => on.onStatus(row.key, status)} />
      </td>

      {trail}

      {!readOnly && <td className="td-row-actions" data-label="Actions">
        {moves}
        <IconButton label={label('Edit')} className="td-edit" onClick={() => setEditing(true)}><Pencil className="h-4 w-4" aria-hidden="true" /><span className="td-act-word">Edit</span></IconButton>
        {canDelete && <IconButton label={label('Delete')} className="td-delete" onClick={remove}><Trash2 className="h-4 w-4" aria-hidden="true" /><span className="td-act-word">Delete</span></IconButton>}
      </td>}
    </tr>

    {((confirming && canDelete) || error) && <tr className="td-aux"><td colSpan={span ?? columns.length + (hideSerial ? 2 : 3)}>
      {confirming && canDelete && <div className="td-confirm" role="alertdialog" aria-label={label('Confirm delete of')}>
        <span>Delete this entry?</span>
        <Button size="sm" variant="danger" autoFocus onClick={() => { setConfirming(false); on.onRemove(row.key) }}>Yes, delete</Button>
        <Button size="sm" onClick={() => setConfirming(false)}>Keep it</Button>
      </div>}
      {error && <p className="td-row-error" role="alert"><AlertCircle size={13} aria-hidden="true" />{error}</p>}
    </td></tr>}

    {editing && <EntryEditor info={info} columns={columns} row={row} number={number} {...on} onClose={() => setEditing(false)} />}
  </>
}

/** The roomy editor of one entry: the box's own columns in a dialog, Save keeps the changes and Cancel drops them. */
function EntryEditor({ info, columns, row, number, onClose, ...on }: RowHandlers & { info: SectionInfo; columns: SheetColumn[]; row: DraftRow; number: number; onClose: () => void }) {
  const [draft, setDraft] = useState<{ cells: Cells; status: SheetStatus }>(() => ({ cells: { ...row.cells }, status: row.status }))

  function save() {
    for (const column of columns) if ((draft.cells[column.id] ?? '') !== (row.cells[column.id] ?? '')) on.onCell(row.key, column.id, draft.cells[column.id] ?? '')
    if (draft.status !== row.status) on.onStatus(row.key, draft.status)
    window.setTimeout(() => on.onSave(row.key), 0)
    onClose()
  }

  return <Dialog open onClose={onClose} width="lg" title={`Edit entry ${number} in ${info.label}`}
    footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" onClick={save}>Save</Button></>}>
    <div className="td-editor">
      {columns.map((column, index) => <label key={column.id} className={cn('td-editor-field', (column.kind === 'longtext' || column.kind === 'text') && 'is-wide')}>
        <span>{column.name}</span>
        <CellEditor boxed column={column} rows={column.kind === 'longtext' ? 4 : 2} label={column.name} at={`e:${index}`} value={draft.cells[column.id] ?? ''}
          onChange={value => setDraft(previous => ({ ...previous, cells: { ...previous.cells, [column.id]: value } }))} />
      </label>)}
      <div className="td-editor-field"><span>Status</span>
        <StatusToggle status={draft.status} subject={subjectOf({ ...row, cells: draft.cells }, columns)} onChange={status => setDraft(previous => ({ ...previous, status }))} />
      </div>
    </div>
  </Dialog>
}
