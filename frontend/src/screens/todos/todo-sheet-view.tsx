import { useCallback, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { AlertCircle, ArrowLeft, Columns3, Loader2, Plus, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { useStore } from '@/shared/state/crm-store'
import { Button, IconButton } from '@/shared/ui/primitives'
import {
  SECTIONS, dayText, earlierOf, enterAction, isEmptyRow, rowsOf, stampText,
  type DraftRow, type SectionKey, type SheetColumn, type SheetLine, type SheetStatus,
} from './sheet-model'
import { ColumnsManager } from './todo-columns'
import type { CellKeyEvent } from './todo-cell'
import { StatusToggle } from './status-toggle'
import { TodoRow } from './todo-row'
import { useSheet } from './use-sheet'

interface Props {
  box: SectionKey
  date: string
  /** Whose sheet (empty = the signed-in person's own). */
  person: string
  timeZone: string
  onBox: (box: SectionKey) => void
  onBack: () => void
  /** The day and employee controls, drawn under the header. */
  toolbar: ReactNode
}

/** How much of the width a column asks for, relative to the others (long text needs the most room, a number the least). */
const WEIGHT: Record<SheetColumn['kind'], number> = { text: 1, longtext: 1.8, dropdown: 0.9, date: 0.85, number: 0.75 }
const FIXED = 290 // the S.No, Status and Actions columns, px
const MIN_COLUMN = 130 // below this a column would be unreadable: the grid then scrolls sideways inside its frame

/** One box opened as an Excel-like sheet: header (back, title, the six hop pills), the day controls, then ONE table to write in. */
export function TodoSheetView({ box, date, person, timeZone, onBox, onBack, toolbar }: Props) {
  const store = useStore()
  const management = store.can('all_reports') // only Admin and MD shape the columns
  const sheet = useSheet(date, person || undefined)
  const info = SECTIONS.find(section => section.key === box) ?? SECTIONS[0]
  const columns = sheet.columns[info.key]
  const rows = rowsOf(sheet.rows, info.key)
  const earlier = earlierOf(sheet.earlier, info.key)
  const failed = Object.keys(sheet.errors).length
  const idle = useRef(new Map<string, number>())
  const [customising, setCustomising] = useState(false)

  /* Enter moves to the cell below, a new row takes the cursor; a row is saved when its cell loses focus or the typing pauses. */
  const focus = useCallback((selector: string) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus()))
  }, [])
  const add = useCallback((column = 0) => {
    focus(`[data-row="${sheet.addRow(info.key)}"] [data-col="${column}"]`)
  }, [focus, info.key, sheet])

  function typed(key: string, columnId: string, value: string) {
    sheet.setCell(key, columnId, value)
    window.clearTimeout(idle.current.get(key))
    idle.current.set(key, window.setTimeout(() => void sheet.save(key), 1800))
  }

  function keys(event: CellKeyEvent, rowIndex: number, column: number, row: DraftRow) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return
    if (event.currentTarget instanceof HTMLInputElement && event.currentTarget.type === 'date') return
    event.preventDefault() // Enter goes down a line like a spreadsheet; Shift+Enter writes a new line inside the cell
    const action = enterAction({ row: rowIndex, column }, rows.length, !isEmptyRow(row, columns))
    if (action?.kind === 'add') add(action.column)
    else if (action?.kind === 'move') focus(`[data-cell="${action.target.row}:${action.target.column}"]`)
    else event.currentTarget.blur()
  }

  const minWidth = FIXED + columns.length * MIN_COLUMN
  const total = columns.reduce((sum, column) => sum + WEIGHT[column.kind], 0) || 1
  return <div className="td-sheet" aria-busy={sheet.loading}>
    <header className="td-head">
      <button type="button" className="td-back" onClick={onBack} aria-label="Back to the six boxes" title="Back (Esc)"><ArrowLeft size={20} aria-hidden="true" /></button>
      <h2>{info.label}</h2>
      <div className={cn('td-save', failed && 'is-error')} role="status" aria-live="polite">
        {failed ? <><AlertCircle size={14} aria-hidden="true" />{failed} {failed === 1 ? 'row' : 'rows'} not saved
          <button type="button" onClick={() => void sheet.saveAll()}>Try again</button></>
          : sheet.saving || sheet.dirty ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />Saving…</>
          : <span className="td-sr">Saved</span>}
      </div>
      {management && <Button size="sm" className="td-customise" icon={<Columns3 />} onClick={() => setCustomising(true)}>Customise columns</Button>}
      <nav className="td-hop" aria-label="Go to another box">
        {SECTIONS.map((section, index) => <button key={section.key} type="button" aria-label={section.label} title={section.label}
          aria-current={section.key === info.key ? 'page' : undefined} onClick={() => section.key !== info.key && onBox(section.key)}>{index + 1}</button>)}
      </nav>
    </header>

    {toolbar}

    {sheet.loadError && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{sheet.loadError} <button type="button" onClick={() => void sheet.reload()}>Try again</button></p>}

    {columns.length === 0 && !sheet.loading && (management
      ? <div className="td-empty"><Button className="td-add" icon={<Plus />} onClick={() => setCustomising(true)}>Customise columns</Button></div>
      : <p className="td-empty is-note">No columns yet</p>)}

    {columns.length > 0 && <>
      <div className={cn('td-gridwrap', sheet.loading && 'is-loading')}>
        <table className="td-grid" aria-label={`${info.label}, ${dayText(date)}`} style={{ '--td-min': `${minWidth}px` } as CSSProperties}>
          <colgroup>
            <col className="td-c-no" />
            {columns.map(column => <col key={column.id} style={{ width: `calc((100% - ${FIXED}px) * ${(WEIGHT[column.kind] / total).toFixed(4)})` }} />)}
            <col className="td-c-status" /><col className="td-c-do" />
          </colgroup>
          <thead><tr>
            <th scope="col">S.No</th>
            {columns.map(column => <th scope="col" key={column.id} className="td-colhead">
              <span className="td-colname">{column.name}</span>
            </th>)}
            <th scope="col">Status</th><th scope="col">Actions</th>
          </tr></thead>
          <tbody>
            {rows.map((row, rowIndex) => <TodoRow key={row.key} info={info} columns={columns} row={row} number={rowIndex + 1} timeZone={timeZone} error={sheet.errors[row.key]}
              onKeyDown={(event, column) => keys(event, rowIndex, column, row)} onCell={typed} onStatus={sheet.setStatus}
              onSave={key => void sheet.save(key)} onRemove={key => void sheet.removeRow(key)} />)}
          </tbody>
        </table>
      </div>
      <div className="td-addbar">
        <Button className="td-add" icon={<Plus />} onClick={() => add()}>Add entry</Button>
      </div>
    </>}

    {earlier.length > 0 && <EarlierEntries lines={earlier} timeZone={timeZone} onStatus={sheet.setEarlierStatus} onRemove={sheet.removeEarlier} />}

    {customising && <ColumnsManager info={info} columns={columns} catalog={sheet.catalog} onClose={() => setCustomising(false)}
      onSave={(items, removed) => sheet.applyColumns(info.key, items, removed)} />}
  </div>
}

/** Lines written before columns existed: read-only here (their words are kept), but they can still be completed or deleted. */
function EarlierEntries({ lines, timeZone, onStatus, onRemove }: {
  lines: SheetLine[]; timeZone: string; onStatus: (id: string, status: SheetStatus) => Promise<void>; onRemove: (id: string) => Promise<void>
}) {
  const [asking, setAsking] = useState('')
  return <details className="td-earlier">
    <summary>Earlier entries ({lines.length})</summary>
    <ul>
      {lines.map(line => {
        const words = Object.values(line.legacy ?? {}).filter(Boolean).join(' · ')
        return <li key={line.id} className={cn(line.status === 'completed' && 'is-done')}>
          <span className="td-earlier-text"><b>{dayText(line.workDate, false)}</b> {words}<small>{stampText({ status: line.status, line }, timeZone)}</small></span>
          <StatusToggle status={line.status} subject={words} onChange={status => void onStatus(line.id, status)} />
          {asking === line.id
            ? <span className="td-confirm" role="alertdialog" aria-label="Confirm delete of this earlier entry"><span>Delete this entry?</span>
              <Button size="sm" variant="danger" autoFocus onClick={() => void onRemove(line.id)}>Yes, delete</Button><Button size="sm" onClick={() => setAsking('')}>Keep it</Button></span>
            : <IconButton label={`Delete earlier entry of ${dayText(line.workDate, false)}`} className="td-delete" onClick={() => setAsking(line.id)}><Trash2 className="h-4 w-4" aria-hidden="true" /></IconButton>}
        </li>
      })}
    </ul>
  </details>
}

