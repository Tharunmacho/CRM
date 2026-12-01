import { useRef, type KeyboardEvent } from 'react'
import { AlertCircle, Plus, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { AutoTextarea } from '@/shared/ui/primitives'
import {
  COLUMNS, carriedText, cellId, countText, enterTarget, isBlank, stampText, tally,
  type CellKey, type CellPosition, type DraftRow, type SectionInfo, type SectionKey, type SheetStatus,
} from './sheet-model'

export interface SectionHandlers {
  onCell: (key: string, cell: CellKey, value: string) => void
  onStatus: (key: string, status: SheetStatus) => void
  /** The focus left the row (or the person paused typing): save it. */
  onSave: (key: string) => void
  onRemove: (key: string) => void
  onAdd: (section: SectionKey) => void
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
    <col className="td-col-client" /><col className="td-col-purpose" /><col className="td-col-contact" />
    <col className="td-col-remarks" /><col className="td-col-status" /><col className="td-col-act" />
  </colgroup>
}

export function SectionTable({ info, index, rows, counts, errors, timeZone, ...on }: Props) {
  const idle = useRef(new Map<string, number>())
  const sums = tally(rows)

  function typed(key: string, cell: CellKey, value: string) {
    on.onCell(key, cell, value)
    window.clearTimeout(idle.current.get(key))
    idle.current.set(key, window.setTimeout(() => on.onSave(key), 1800))
  }

  function keys(event: KeyboardEvent<HTMLTextAreaElement>, position: CellPosition) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return
    event.preventDefault() // Enter goes down a line like a spreadsheet; Shift+Enter writes a new line inside the cell
    const target = enterTarget(position, counts)
    if (target) on.onJump(target)
    else event.currentTarget.blur()
  }

  return <section className="td-sec" aria-labelledby={`td-sec-${info.key}`}>
    <div className="td-section-band">
      <h3 id={`td-sec-${info.key}`}><span className="td-section-number">{index + 1}</span>{info.label}</h3>
      <span className="td-section-count" aria-label={`${info.label}: ${countText(sums)}`}>{countText(sums)}</span>
    </div>
    <p className="td-topics">{info.topics.join(' • ')}</p>
    <div className="td-table-wrap">
      <table className="td-table">
        <SheetColgroup />
        <thead>
          <tr>
            {COLUMNS.map(column => <th key={column.key} scope="col">{column.label}</th>)}
            <th scope="col">Status</th>
            <th scope="col"><span className="td-sr">Delete</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => {
            const saved = row.id !== null
            const blank = isBlank(row.values)
            const carried = carriedText(row.line)
            const error = errors[row.key]
            return <tr key={row.key} data-row={row.key}
              className={cn(row.status === 'completed' && saved && 'is-done', carried && 'is-carried', row.line?.overdue && row.status === 'pending' && 'is-overdue', error && 'has-error')}
              onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) on.onSave(row.key) }}>
              {COLUMNS.map((column, columnIndex) => {
                const position: CellPosition = { section: info.key, row: rowIndex, column: columnIndex }
                return <td key={column.key} data-label={column.label}>
                  {columnIndex === 0 && carried && <span className={cn('td-carried', row.line?.overdue && row.status === 'pending' && 'is-late')}>{carried}</span>}
                  <AutoTextarea className="td-cell" rows={1} minRows={1} maxRows={8} maxLength={column.limit} spellCheck={false}
                    aria-label={`${info.label}, row ${rowIndex + 1}, ${column.label}`}
                    data-cell={cellId(position)} value={row.values[column.key]}
                    onChange={event => typed(row.key, column.key, event.target.value)}
                    onKeyDown={event => keys(event, position)} />
                </td>
              })}
              <td className="td-status-cell" data-label="Status">
                <div className="td-status" role="group" aria-label={`Status of ${info.label} row ${rowIndex + 1}`}>
                  <button type="button" disabled={blank} aria-pressed={row.status === 'pending'} className={cn(row.status === 'pending' && 'is-on is-pending')}
                    onClick={() => on.onStatus(row.key, 'pending')}>Pending</button>
                  <button type="button" disabled={blank} aria-pressed={row.status === 'completed'} className={cn(row.status === 'completed' && 'is-on is-completed')}
                    onClick={() => on.onStatus(row.key, 'completed')}>Completed</button>
                </div>
                {saved && <small className="td-stamp">{stampText(row, timeZone)}</small>}
                {error && <small className="td-row-error" role="alert"><AlertCircle size={12} aria-hidden="true" />{error}</small>}
              </td>
              <td className="td-act-cell" data-label="Delete">
                <button type="button" className="td-del" disabled={!saved && blank} aria-label={`Delete ${info.label} row ${rowIndex + 1}`}
                  title="Delete row" onClick={() => on.onRemove(row.key)}>
                  <Trash2 size={16} aria-hidden="true" /><span className="td-del-text">Delete row</span>
                </button>
              </td>
            </tr>
          })}
        </tbody>
      </table>
    </div>
    <div className="td-add">
      <button type="button" onClick={() => on.onAdd(info.key)}><Plus size={15} aria-hidden="true" />Add row</button>
    </div>
  </section>
}
