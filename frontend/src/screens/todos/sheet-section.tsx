import { useRef, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { AlertCircle, Plus, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { AutoTextarea } from '@/shared/ui/primitives'
import {
  COLUMNS, SECTIONS, WORDS, carriedText, cellId, countText, enterAction, isBlank, stampText, tally,
  type CellKey, type CellPosition, type DraftRow, type SectionInfo, type SectionKey, type SheetStatus,
} from './sheet-model'

export interface SectionHandlers {
  onCell: (key: string, cell: CellKey, value: string) => void
  onActivity: (key: string, activity: string) => void
  onStatus: (key: string, status: SheetStatus) => void
  /** The focus left the row (or the person paused typing): save it. */
  onSave: (key: string) => void
  onRemove: (key: string) => void
  /** One more row at the end of the section, the cursor goes into `column` of it. */
  onAdd: (section: SectionKey, column?: number) => void
  onJump: (target: CellPosition) => void
}

interface Props extends SectionHandlers {
  info: SectionInfo
  index: number
  rows: DraftRow[]
  counts: Record<SectionKey, number>
  errors: Record<string, string>
  timeZone: string
}

/** The one column grid every section shares, so Client / Vendor, Purpose / Task and the rest line up from the first section to the last. */
export function SheetColgroup() {
  return <colgroup>
    <col className="td-col-activity" /><col className="td-col-client" /><col className="td-col-purpose" /><col className="td-col-contact" />
    <col className="td-col-remarks" /><col className="td-col-status" /><col className="td-col-act" />
  </colgroup>
}

/** The module's own specific activities as a small dropdown (empty = none chosen). */
export function ActivitySelect({ section, value, onChange, label }: { section: SectionKey; value: string; onChange: (value: string) => void; label: string }) {
  const options = SECTIONS.find(item => item.key === section)?.activities ?? []
  return <select className={cn('td-activity', !value && 'is-empty')} aria-label={label} title={value || 'Choose the activity'} value={value} onChange={event => onChange(event.target.value)}>
    <option value="">Activity</option>
    {options.map(option => <option key={option} value={option}>{option}</option>)}
    {value && !options.includes(value) && <option value={value}>{value}</option>}
  </select>
}

export const sectionDomId = (key: SectionKey) => `td-section-${key}`

/** On a phone the on-screen keyboard covers the lower half of the screen: bring the cell being typed into the middle. */
function keepVisible(event: FocusEvent<HTMLTextAreaElement>) {
  if (typeof window === 'undefined' || !window.matchMedia('(max-width: 900px)').matches) return
  const cell = event.currentTarget
  window.setTimeout(() => { if (document.activeElement === cell) cell.scrollIntoView({ block: 'center', behavior: 'smooth' }) }, 300)
}

export function SectionTable({ info, index, rows, counts, errors, timeZone, ...on }: Props) {
  const idle = useRef(new Map<string, number>())
  const sums = tally(rows)
  const words = WORDS[info.key]
  const hints: Record<CellKey, string> = { client: words.clientHint, purpose: words.purposeHint, contact: words.contactHint, remarks: words.remarksHint }

  function typed(key: string, cell: CellKey, value: string) {
    on.onCell(key, cell, value)
    window.clearTimeout(idle.current.get(key))
    idle.current.set(key, window.setTimeout(() => on.onSave(key), 1800))
  }

  function keys(event: KeyboardEvent<HTMLTextAreaElement>, position: CellPosition, row: DraftRow) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return
    event.preventDefault() // Enter goes down a line like a spreadsheet; Shift+Enter writes a new line inside the cell
    const action = enterAction(position, counts, !isBlank(row.values))
    if (action?.kind === 'add') on.onAdd(action.section, action.column)
    else if (action?.kind === 'move') on.onJump(action.target)
    else event.currentTarget.blur()
  }

  /** A click anywhere in the cell, also the free space under a short text, puts the cursor in it. */
  function pick(event: MouseEvent<HTMLTableCellElement>) {
    if (event.target === event.currentTarget) event.currentTarget.querySelector('textarea')?.focus()
  }

  return <section className="td-sec" id={sectionDomId(info.key)} aria-labelledby={`td-sec-${info.key}`}>
    <div className="td-section-band">
      <h3 id={`td-sec-${info.key}`}><span className="td-section-number">{index + 1}</span>{info.label}</h3>
      {sums.total > 0 && <span className="td-section-count">{countText(sums)}</span>}
    </div>
    <p className="td-topics">{info.activities.join(' • ')}</p>
    <div className="td-table-wrap">
      <table className="td-table">
        <SheetColgroup />
        <thead>
          <tr>
            <th scope="col">Activity</th>
            {COLUMNS.map(column => <th key={column.key} scope="col">{column.key === 'client' ? words.client : column.label}</th>)}
            <th scope="col">Status</th>
            <th scope="col"><span className="td-sr">Delete</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => {
            const saved = row.id !== null
            const carried = carriedText(row.line)
            const late = !!row.line?.overdue && row.status === 'pending'
            const error = errors[row.key]
            return <tr key={row.key} data-row={row.key}
              className={cn(row.status === 'completed' && 'is-done', carried && 'is-carried', late && 'is-overdue', error && 'has-error')}
              onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) on.onSave(row.key) }}>
              <td className="td-activity-cell" data-label="Activity">
                <ActivitySelect section={info.key} value={row.activity} label={`${info.label}, row ${rowIndex + 1}, activity`} onChange={value => on.onActivity(row.key, value)} />
              </td>
              {COLUMNS.map((column, columnIndex) => {
                const position: CellPosition = { section: info.key, row: rowIndex, column: columnIndex }
                return <td key={column.key} data-label={column.key === 'client' ? words.client : column.label} onClick={pick}>
                  {columnIndex === 0 && carried && <span className={cn('td-carried', late && 'is-late')}>{carried}</span>}
                  <AutoTextarea className="td-cell" rows={1} minRows={1} maxRows={8} maxLength={column.limit} spellCheck={false}
                    aria-label={`${info.label}, row ${rowIndex + 1}, ${column.label}`}
                    data-cell={cellId(position)} value={row.values[column.key]} placeholder={rowIndex === 0 || row.id === null ? hints[column.key] : undefined}
                    onChange={event => typed(row.key, column.key, event.target.value)}
                    onFocus={keepVisible} onKeyDown={event => keys(event, position, row)} />
                </td>
              })}
              <td className="td-status-cell" data-label="Status">
                <div className="td-status" role="group" aria-label={`Status of ${info.label} row ${rowIndex + 1}`}>
                  <button type="button" aria-pressed={row.status === 'pending'} className={cn('is-pending', row.status === 'pending' && 'is-on')}
                    onClick={() => on.onStatus(row.key, 'pending')}>Pending</button>
                  <button type="button" aria-pressed={row.status === 'completed'} className={cn('is-completed', row.status === 'completed' && 'is-on')}
                    onClick={() => on.onStatus(row.key, 'completed')}>Completed</button>
                </div>
                {saved && <small className="td-stamp">{stampText(row, timeZone)}</small>}
                {error && <small className="td-row-error" role="alert"><AlertCircle size={12} aria-hidden="true" />{error}</small>}
              </td>
              <td className="td-act-cell" data-label="Delete">
                <button type="button" className="td-del" aria-label={`Delete ${info.label} row ${rowIndex + 1}`}
                  title="Delete row" onClick={() => on.onRemove(row.key)}>
                  <Trash2 size={16} aria-hidden="true" /><span className="td-del-text">Delete row</span>
                </button>
              </td>
            </tr>
          })}
        </tbody>
        <tfoot>
          <tr><td colSpan={7}>
            <button type="button" className="td-add-row" onClick={() => on.onAdd(info.key)}><Plus size={15} aria-hidden="true" />Add row</button>
          </td></tr>
        </tfoot>
      </table>
    </div>
  </section>
}
