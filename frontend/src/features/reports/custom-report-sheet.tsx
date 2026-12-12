import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { AlertCircle, ArrowDown, ArrowUp, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { collectPages, excelFileName, SERIAL_HEADER } from '@/shared/lib/excel-table'
import { DatePicker } from '@/shared/ui/date-picker'
import { ExcelButton } from '@/shared/ui/excel-button'
import { Button, Field, IconButton, Input, Select } from '@/shared/ui/primitives'
import type { Column } from '@/shared/ui/table'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { fitTextarea } from '@/shared/ui/use-auto-grow'
import { ColumnActions } from '@/screens/todos/todo-columns'
import { enterAction, isEmptyRow, shownValue, type DraftRow, type SectionInfo, type SheetColumn } from '@/screens/todos/sheet-model'
import type { CellKeyEvent } from '@/screens/todos/todo-cell'
import { TodoRow } from '@/screens/todos/todo-row'
import { ReportColumnsDialog, type ColumnEditorMode, asSheetColumn } from './custom-report-dialogs'
import { entryStamp, entryTime, isoFromZonedInput, moveLimits, sheetLayout, zonedInputValue } from './custom-report-model'
import type { CustomColumn, CustomEntry, CustomPage, EntryFilters, EntryStore, SheetPerson } from './custom-reports-api'
import { useReportSheet } from './use-report-sheet'

const PAGE_SIZE = 50
const EXPORT_PAGE_SIZE = 100
const noop = () => {}
const EMPTY_FILTERS: EntryFilters = { q: '', status: '', from: '', to: '' }
/** As in the To Do sheet: how much width a column asks for, relative to the others. */
const WEIGHT: Record<SheetColumn['kind'], number> = { text: 1, longtext: 1.8, dropdown: 0.9, date: 0.85, number: 0.75 }
/* The sheet has the page's full width: at 1366 px four columns fit with no sideways scroll (S.No, Date & time, 4 x 120, Status, Actions = 936 px). */
const MIN_COLUMN = 120
const NO_WIDTH = 56
const STAMP_WIDTH = 124 // the date and time wrap onto two lines
const STATUS_WIDTH = 120
const ACTIONS_WIDTH = 156 // Move up, Move down, Edit, Delete (and the three column icons in the heading)

/** The Person select of an Admin/MD: whose custom report the sheet shows (their own by default). */
export interface PersonPicker { options: SheetPerson[]; value: string; onChange: (id: string) => void }

/**
 * A custom report as the To Do sheet: S.No | Date & time | the owner's columns | Status | (Updated) | Actions. The owner (`design`) makes,
 * edits, reorders and deletes the columns with the To Do column dialogs and types straight into the cells (saved when the cell loses focus
 * or the typing pauses); Enter goes to the cell below or a new row, and rows move up and down. Anyone else's sheet (an Admin/MD monitoring
 * with the Person select) and the earlier pages are read-only, with Excel.
 */
export function CustomReportSheet({ title, subtitle, columns: own, showUpdated, timeZone, store, design, people, emptyNote, actions, onEntrySaved }: {
  title: string
  subtitle?: string
  columns: CustomColumn[]
  showUpdated: boolean
  timeZone: string
  /** Where the rows are read and written; keep its identity for as long as the same rows are shown. */
  store: EntryStore
  /** The viewer's own sheet: the column tools, typing, Add row and moves. Without it the sheet is read-only. */
  design?: { page: Pick<CustomPage, 'id' | 'title' | 'columns' | 'displayFields' | 'deletedColumns'>; onSaved: (page: CustomPage) => void }
  people?: PersonPicker
  /** Shown instead of the table when there are no columns and the sheet is not the viewer's own. */
  emptyNote: string
  /** More buttons in the heading, after Excel. */
  actions?: ReactNode
  onEntrySaved?: () => void
}) {
  const [filters, setFilters] = useState<EntryFilters>(EMPTY_FILTERS)
  const [index, setIndex] = useState(0)
  const [columnEditor, setColumnEditor] = useState<ColumnEditorMode | null>(null)
  const editable = !!design
  /** A row to add at the end of the report once the right page is on screen: `seen` turns true when the re-read after clearing the filters starts. */
  const [pendingAdd, setPendingAdd] = useState<{ column: number; seen: boolean } | null>(null)
  const columns = own.map(asSheetColumn)
  const sheet = useReportSheet(store, columns, filters, index, PAGE_SIZE, editable, onEntrySaved ?? noop)
  const info: SectionInfo = { key: 'recruitment', label: title }
  const filtered = Object.values(filters).some(Boolean)
  const offset = sheet.page * PAGE_SIZE
  const idle = useRef(new Map<string, number>())
  const wrapRef = useRef<HTMLDivElement>(null)
  const failed = Object.keys(sheet.errors).length
  const stamp = (iso?: string | null) => entryStamp(iso, timeZone)

  // a page emptied by a delete goes back to the last page that still has entries
  useEffect(() => {
    if (!sheet.loading && !sheet.rows.length && sheet.total && index > sheet.lastPage) setIndex(sheet.lastPage)
  }, [index, sheet.lastPage, sheet.loading, sheet.rows.length, sheet.total])

  function filter(patch: Partial<EntryFilters>) {
    setFilters(current => ({ ...current, ...patch }))
    setIndex(0)
  }

  /* Enter moves to the cell below, a new row takes the cursor; a row is saved when its cell loses focus or the typing pauses. */
  const focus = useCallback((selector: string) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus()))
  }, [])
  const { addRow } = sheet
  const add = useCallback((column = 0) => {
    focus(`[data-row="${addRow()}"] [data-col="${column}"]`)
  }, [addRow, focus])

  /** New rows are always saved last in the report (the server appends them), so a row is only ever added on the last page of the
   * unfiltered list: from an earlier page that page opens first, and with filters on they are cleared first (a new Pending row could
   * otherwise vanish from a "Completed" view and look lost). */
  function addAtEnd(column = 0) {
    if (filtered) { setPendingAdd({ column, seen: false }); filter(EMPTY_FILTERS); return }
    if (sheet.page < sheet.lastPage) { setPendingAdd({ column, seen: false }); setIndex(sheet.lastPage); return }
    add(column)
  }
  useEffect(() => {
    if (!pendingAdd) return
    if (sheet.loading) { if (!pendingAdd.seen) setPendingAdd({ ...pendingAdd, seen: true }); return }
    if (!pendingAdd.seen || filtered) return
    if (sheet.page < sheet.lastPage) { setPendingAdd({ ...pendingAdd, seen: false }); setIndex(sheet.lastPage); return }
    setPendingAdd(null)
    add(pendingAdd.column)
  }, [add, filtered, pendingAdd, sheet.lastPage, sheet.loading, sheet.page])

  function typed(key: string, columnId: string, value: string) {
    sheet.setCell(key, columnId, value)
    window.clearTimeout(idle.current.get(key))
    idle.current.set(key, window.setTimeout(() => void sheet.save(key), 1800))
  }

  function keys(event: CellKeyEvent, rowIndex: number, column: number, row: DraftRow) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return
    if (event.currentTarget instanceof HTMLInputElement && event.currentTarget.type === 'date') return
    event.preventDefault() // Enter goes down a line like a spreadsheet; Shift+Enter writes a new line inside the cell
    const action = enterAction({ row: rowIndex, column }, sheet.rows.length, !isEmptyRow(row, columns))
    if (action?.kind === 'add') addAtEnd(action.column)
    else if (action?.kind === 'move') focus(`[data-cell="${offset + action.target.row}:${action.target.column}"]`)
    else event.currentTarget.blur()
  }

  /* a long text is re-fitted whenever the grid changes width, so no line is ever cut off (as in the To Do sheet) */
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap || typeof ResizeObserver === 'undefined') return undefined
    let frame = 0
    const refit = () => wrap.querySelectorAll<HTMLTextAreaElement>('textarea.td-cell-input').forEach(box => fitTextarea(box, 1, 0))
    let width = 0
    const observer = new ResizeObserver(() => {
      if (wrap.clientWidth === width) return
      width = wrap.clientWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(refit)
    })
    observer.observe(wrap)
    void document.fonts?.ready.then(refit)
    return () => { cancelAnimationFrame(frame); observer.disconnect() }
  }, [columns.length, sheet.loading])

  const fixed = NO_WIDTH + STAMP_WIDTH + STATUS_WIDTH + (showUpdated ? STAMP_WIDTH : 0) + (editable ? ACTIONS_WIDTH : 0)
  const minWidth = fixed + columns.length * MIN_COLUMN
  const weights = columns.reduce((sum, column) => sum + WEIGHT[column.kind], 0) || 1
  const span = 3 + columns.length + (showUpdated ? 1 : 0) + (editable ? 1 : 0)
  const tools = design && <ColumnActions onAdd={() => setColumnEditor('add')} onEdit={() => setColumnEditor('edit')} onDelete={() => setColumnEditor('delete')} />

  /** Whose sheet: what was typed is saved first, then the other person's sheet opens. */
  async function pick(id: string) {
    if (!people || id === people.value) return
    await sheet.saveAll()
    people.onChange(id)
  }

  async function excel() {
    await sheet.saveAll() // the file is read from the server: what was just typed must be saved first
    const byKey = new Map<string, Column<CustomEntry>>([
      ['createdAt', { key: 'createdAt', header: 'Date & time', value: row => stamp(row.entryAt || row.createdAt) }],
      ...columns.map((column): [string, Column<CustomEntry>] => [column.id, {
        key: column.id, header: column.name,
        value: row => shownValue(column, row.cells[column.id] ?? ''),
        exportValue: row => column.kind === 'number' && row.cells[column.id] ? Number(row.cells[column.id]) : row.cells[column.id] ?? '',
      }]),
      ['status', { key: 'status', header: 'Status', value: row => row.status === 'completed' ? 'Completed' : 'Pending' }],
      ['updatedAt', { key: 'updatedAt', header: 'Updated', value: row => stamp(row.updatedAt) }],
    ])
    // the same columns as the screen, in the same order (custom-report-model.ts)
    const exported = sheetLayout(columns.map(column => column.id), showUpdated).map(key => byKey.get(key)!)
    const rows = await collectPages(async page => {
      const result = await store.rows(filters, page, EXPORT_PAGE_SIZE)
      return { rows: result.items, total: result.total }
    }, { cap: Math.floor(1_000_000 / (1 + exported.length)) - 1, keyOf: row => row.id })
    const fileTitle = subtitle ? `${title} - ${subtitle}` : title
    const table = dataTableExcel(excelFileName(fileTitle), exported, rows, title)
    return { ...table, columns: [SERIAL_HEADER, ...table.columns], rows: table.rows.map((cells, rowIndex) => [rowIndex + 1, ...cells]) }
  }

  return <div className="td min-w-0 self-start"><div className="td-card"><div className="td-sheet" aria-busy={sheet.loading}>
    <header className="td-head flex-wrap">
      <div className="min-w-0">
        <h2 className="break-words">{title}</h2>
        {subtitle && <p className="mt-1 text-sm text-ink-500">{subtitle}</p>}
      </div>
      <div className={cn('td-save', failed && 'is-error')} role="status" aria-live="polite">
        {failed ? <><AlertCircle size={14} aria-hidden="true" />{failed} {failed === 1 ? 'row' : 'rows'} not saved
          <button type="button" onClick={() => void sheet.saveAll()}>Try again</button></>
          : sheet.saving || sheet.dirty ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />Saving…</>
          : <span className="td-sr">Saved</span>}
      </div>
      <div className="ml-auto flex flex-wrap gap-2">
        <ExcelButton size="sm" label="Excel" disabled={!sheet.total || !columns.length} table={excel} />
        {actions}
      </div>
    </header>

    <div className="td-filterbar">
      {people && <Field label="Person" className="min-w-[10rem]">
        <Select value={people.value} onChange={event => void pick(event.target.value)}>
          {people.options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </Select>
      </Field>}
      <Field label="Search entries" className="min-w-[10rem] flex-1">
        <Input type="search" value={filters.q} onChange={event => filter({ q: event.target.value })} maxLength={200} />
      </Field>
      <Field label="Status" className="min-w-[8rem]">
        <Select value={filters.status} onChange={event => filter({ status: event.target.value as EntryFilters['status'] })}>
          <option value="">All statuses</option><option value="pending">Pending</option><option value="completed">Completed</option>
        </Select>
      </Field>
      <Field label="Updated from"><DatePicker value={filters.from} max={filters.to} onChange={from => filter({ from })} /></Field>
      <Field label="Updated to"><DatePicker value={filters.to} min={filters.from} onChange={to => filter({ to })} /></Field>
      <Button onClick={() => filter(EMPTY_FILTERS)} disabled={!filtered}>Clear filters</Button>
    </div>

    {sheet.loadError && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{sheet.loadError} <button type="button" onClick={() => void sheet.reload()}>Try again</button></p>}

    {columns.length === 0 && (design
      ? <div className="td-empty"><Button className="td-add" icon={<Plus />} onClick={() => setColumnEditor('add')}>Add your first column</Button></div>
      : <p className="td-empty is-note">{emptyNote}</p>)}

    {columns.length > 0 && <>
      {design && <div className="td-cardtools" role="group" aria-label={`Columns of the ${title}`}>
        <Button size="sm" icon={<Plus />} onClick={() => setColumnEditor('add')}>Add column</Button>
        <Button size="sm" icon={<Pencil />} onClick={() => setColumnEditor('edit')}>Edit columns</Button>
        <Button size="sm" icon={<Trash2 />} onClick={() => setColumnEditor('delete')}>Delete column</Button>
      </div>}
      <div ref={wrapRef} className={cn('td-gridwrap', sheet.loading && 'is-loading')} role="region" aria-label={title} tabIndex={0}>
        <table className="td-grid" aria-label={title} style={{ '--td-min': `${minWidth}px` } as CSSProperties}>
          <colgroup>
            <col className="td-c-no" />
            <col style={{ width: STAMP_WIDTH }} />
            {columns.map(column => <col key={column.id} style={{ width: `calc((100% - ${fixed}px) * ${(WEIGHT[column.kind] / weights).toFixed(4)})` }} />)}
            <col style={{ width: STATUS_WIDTH }} />
            {showUpdated && <col style={{ width: STAMP_WIDTH }} />}
            {editable && <col style={{ width: ACTIONS_WIDTH }} />}
          </colgroup>
          <thead><tr>
            <th scope="col">S.No</th>
            <th scope="col">Date &amp; time</th>
            {columns.map(column => <th scope="col" key={column.id} className="td-colhead"><span className="td-colname">{column.name}</span></th>)}
            <th scope="col">Status</th>
            {showUpdated && <th scope="col">Updated</th>}
            {editable && <th scope="col" className="td-toolhead"><span className="td-sr">Actions</span>{tools}</th>}
          </tr></thead>
          <tbody>
            {sheet.rows.map((row, rowIndex) => {
              const number = offset + rowIndex + 1
              const limits = moveLimits(sheet.rows, rowIndex, sheet.page, sheet.lastPage, filtered)
              return <TodoRow key={row.key} info={info} columns={columns} row={row} number={number} error={sheet.errors[row.key]} readOnly={!editable} span={span}
                onKeyDown={(event, column) => keys(event, rowIndex, column, row)} onCell={typed} onStatus={sheet.setStatus}
                onSave={key => void sheet.save(key)} onRemove={key => void sheet.removeRow(key)}
                lead={<td className="td-stamp" data-label="Date & time">{row.line
                  ? <EntryTime iso={entryTime(row.line)} timeZone={timeZone} label={`Date and time of entry ${number}`}
                      onSave={editable ? iso => sheet.setEntryAt(row.key, iso) : undefined} />
                  : <span className="td-sr">Not saved yet</span>}</td>}
                trail={showUpdated ? <td className="td-stamp" data-label="Updated">{row.line && <time dateTime={row.line.updatedAt}>{stamp(row.line.updatedAt)}</time>}</td> : undefined}
                moves={<>
                  <IconButton label={`Move entry ${number} up`} className="td-colmove-btn td-rowmove" disabled={!limits.up || sheet.loading || sheet.moving} onClick={() => void sheet.move(row.key, 'up')}><ArrowUp className="h-4 w-4" aria-hidden="true" /></IconButton>
                  <IconButton label={`Move entry ${number} down`} className="td-colmove-btn td-rowmove" disabled={!limits.down || sheet.loading || sheet.moving} onClick={() => void sheet.move(row.key, 'down')}><ArrowDown className="h-4 w-4" aria-hidden="true" /></IconButton>
                </>} />
            })}
            {!sheet.rows.length && !sheet.loading && <tr className="td-aux"><td colSpan={span}>
              <p className="td-colnote td-colnone">{filtered ? 'No entries match your filters' : 'No entries yet'}</p>
            </td></tr>}
          </tbody>
        </table>
      </div>
      {sheet.lastPage > 0 && <nav className="flex flex-wrap items-center justify-end gap-2 text-sm text-ink-500" aria-label="Pages of entries">
        <span>Page {sheet.page + 1} of {sheet.lastPage + 1} · {sheet.total} entries</span>
        <Button size="sm" disabled={sheet.page === 0 || sheet.loading} onClick={() => setIndex(sheet.page - 1)}>Previous</Button>
        <Button size="sm" disabled={sheet.page >= sheet.lastPage || sheet.loading} onClick={() => setIndex(sheet.page + 1)}>Next</Button>
      </nav>}
      {editable && <div className="td-addbar">
        <Button className="td-add" icon={<Plus />} onClick={() => addAtEnd()}>Add row</Button>
      </div>}
    </>}

    {design && columnEditor && <ReportColumnsDialog key={columnEditor} page={design.page} mode={columnEditor}
      onSaved={saved => { design.onSaved(saved); void sheet.refresh() }} onClose={() => setColumnEditor(null)} />}
  </div></div></div>
}

/**
 * A row's "Date & time". Read-only it is the stamp; for the owner the stamp is a button that opens a date and a time input (stacked, so they
 * fit the column) in the agency time zone. Leaving both inputs or Enter saves, Esc cancels; the new time shows while it is being saved.
 */
function EntryTime({ iso, timeZone, label, onSave }: { iso: string; timeZone: string; label: string; onSave?: (iso: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState({ date: '', time: '' })
  const [pending, setPending] = useState<string | null>(null)
  const done = useRef(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const shown = pending ?? iso
  const text = <time dateTime={shown}>{entryStamp(shown, timeZone)}</time>
  if (!onSave) return text

  function open() {
    const [date = '', time = ''] = zonedInputValue(iso, timeZone).split('T')
    setDraft({ date, time })
    done.current = false
    setEditing(true)
  }
  function close(save: boolean, refocus = false) {
    if (done.current) return
    done.current = true
    setEditing(false)
    if (refocus) window.requestAnimationFrame(() => buttonRef.current?.focus())
    if (!save || !onSave) return
    const next = isoFromZonedInput(`${draft.date}T${draft.time}`, timeZone)
    if (!next || new Date(next).getTime() === new Date(iso).getTime()) return
    setPending(next)
    void onSave(next).finally(() => setPending(null))
  }

  if (!editing) return <button ref={buttonRef} type="button" className="td-stamp-btn" aria-label={`${label}: ${entryStamp(shown, timeZone)}. Change`} onClick={open}>{text}</button>
  return <div ref={boxRef} className="td-stamp-edit" role="group" aria-label={label}
    onBlur={event => { if (!boxRef.current?.contains(event.relatedTarget as Node | null)) close(true) }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(false, true) }
      else if (event.key === 'Enter') { event.preventDefault(); close(true, true) }
    }}>
    <input type="date" className="td-stamp-input" aria-label="Date" autoFocus required min="2000-01-01" max="2100-12-31"
      value={draft.date} onChange={event => setDraft(current => ({ ...current, date: event.target.value }))} />
    <input type="time" className="td-stamp-input" aria-label="Time" required
      value={draft.time} onChange={event => setDraft(current => ({ ...current, time: event.target.value }))} />
  </div>
}
