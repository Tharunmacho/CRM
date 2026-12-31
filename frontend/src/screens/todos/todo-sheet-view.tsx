import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { AlertCircle, ArrowDown, ArrowLeft, ArrowUp, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { Button, IconButton, SearchInput, Select } from '@/shared/ui/primitives'
import { fitTextarea } from '@/shared/ui/use-auto-grow'
import {
  protectsPendingPassport,  dayText, earlierOf, enterAction, isEmptyRow, isSerialColumn, passesShow, passportOrder, rowsOf, shiftDay, stampText,
  type DraftRow, type SectionInfo, type SectionKey, type ShowFilter, type SheetColumn, type SheetLine, type SheetStatus,
} from './sheet-model'
import { ColumnActions, ColumnsManager, DeleteColumnsDialog, toItems } from './todo-columns'
import { nativeCellSizing, type CellKeyEvent } from './todo-cell'
import { StatusToggle } from './status-toggle'
import { moveLimits } from '@/features/reports/custom-report-model'
import { TodoRow } from './todo-row'
import { useSheet } from './use-sheet'

interface Props {
  box: SectionKey
  sections: SectionInfo[]
  show: ShowFilter
  date: string
  today: string
  onDate: (date: string) => void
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
const ACTIONS_WIDTH = 156 // Move up, Move down, Edit, Delete (and an Admin/MD's three column icons in the heading), as on the custom report
const FIXED = 206 + ACTIONS_WIDTH // the S.No, Status and Actions columns, px
const FIXED_ADMIN = FIXED
const MIN_COLUMN = 120 // below this a column would be unreadable: the grid then scrolls sideways inside its frame

/** One box opened as an Excel-like sheet: header (back, title, the hop pills), the day controls, then ONE table to write in. */
export function TodoSheetView({ box, sections, show, date, today, onDate, person, timeZone, onBox, onBack, toolbar }: Props) {
  // Everybody shapes the columns of the shared boxes (the owner asked that recruiters can add, rename and delete them too); Priority only opens in the MD's own organizer.
  const management = true
  const sheet = useSheet(date, person || undefined)
  const info = sections.find(section => section.key === box) ?? sections[0]
  const columns = sheet.columns[info.key]
  const passportSerialIndex = box === 'passport' ? columns.findIndex(isSerialColumn) : -1
  const editablePassportSerial = passportSerialIndex >= 0
  const passportSerialId = editablePassportSerial ? columns[passportSerialIndex].id : ''
  // the Show filter hides lines by status; a row nobody has saved yet is always visible, so typing never loses its place
  const [followUp, setFollowUp] = useState<'current' | 'unprocessed'>('current')
  const recruitment = box === 'recruitment'
  const isFollowUp = recruitment || box === 'admin'
  const tomorrow = shiftDay(today, 1)
  const showingTomorrow = recruitment && date === tomorrow
  const pendingBefore = recruitment && date > today ? today : date
  async function openTasks(taskDate: string) {
    if (taskDate !== date && !await sheet.saveAll()) return
    setFollowUp('current')
    if (taskDate !== date) onDate(taskDate)
  }
  const unprocessed = isFollowUp && followUp === 'unprocessed'
  const [passportSearch, setPassportSearch] = useState('')
  const [passportRef, setPassportRef] = useState('')
  const [passportCompany, setPassportCompany] = useState('')
  const passport = box === 'passport'
  const clearPassportFilters = () => {
    setPassportSearch('')
    setPassportRef('')
    setPassportCompany('')
  }
  const searchTerms = passportSearch.toLowerCase().trim().split(/[\s,]+/).filter(Boolean)
  const filteringPassport = passport && (searchTerms.length > 0 || !!passportRef || !!passportCompany)
  const findColumn = (...headings: string[]) => columns.find(column => headings.includes(column.name.toLowerCase().replace(/[^a-z0-9]/g, '')))?.id ?? ''
  const nameColumn = passport ? findColumn('name', 'candidatename', 'candidate', 'nameofthecandidate') : ''
  const passportColumn = passport ? findColumn('ppno', 'passportno', 'passportnumber', 'passport') : ''
  const refColumn = passport ? findColumn('ref', 'reference', 'agency') : ''
  const companyColumn = passport ? findColumn('companyname', 'company', 'client') : ''
  // the Passport register reads newest first: the highest S.No on top (the stored numbers are untouched)
  const allRows = passportSerialId ? passportOrder(rowsOf(sheet.rows, info.key), passportSerialId) : rowsOf(sheet.rows, info.key)
  const cell = (row: DraftRow, id: string) => (row.cells[id] ?? '').trim()
  const filterValue = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()
  const choices = (id: string) => Array.from(new Map(allRows.map(row => {
    const label = cell(row, id)
    return [filterValue(label), label] as const
  })).values()).filter(Boolean).sort((a, b) => a.localeCompare(b))
  const matchesPassport = (row: DraftRow) => {
    const text = [nameColumn, passportColumn, refColumn, companyColumn].map(id => cell(row, id)).join(' ').toLowerCase()
    return searchTerms.every(term => text.includes(term))
      && (!passportRef || filterValue(cell(row, refColumn)) === passportRef)
      && (!passportCompany || filterValue(cell(row, companyColumn)) === passportCompany)
  }
  const matchesFollowUp = (line: SheetLine | null) => {
    if (!isFollowUp) return true
    if (unprocessed) return !!line && line.workDate < pendingBefore && line.status === 'pending'
    return !line || line.workDate === date
  }
  const rows = allRows.filter(row => matchesFollowUp(row.line) &&
    (row.id === null || (passesShow(row.status, show) && (!filteringPassport || matchesPassport(row)))))
  const earlier = earlierOf(sheet.earlier, info.key).filter(line => matchesFollowUp(line) && passesShow(line.status, show))
  const failed = Object.keys(sheet.errors).length
  const idle = useRef(new Map<string, number>())
  const [dialog, setDialog] = useState<'add' | 'edit' | 'delete' | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [renameError, setRenameError] = useState('')
  const cancelled = useRef(false)

  /* Enter moves to the cell below, a new row takes the cursor; a row is saved when its cell loses focus or the typing pauses. */
  const focus = useCallback((selector: string) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus()))
  }, [])
  const add = useCallback((column = 0) => {
    const target = column === passportSerialIndex ? (column === 0 ? 1 : 0) : column
    focus(`[data-row="${sheet.addRow(info.key)}"] [data-col="${target}"]`)
  }, [focus, info.key, passportSerialIndex, sheet])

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
    if (action?.kind === 'add' && !unprocessed) add(action.column)
    else if (action?.kind === 'move') {
      focus(`[data-cell="${action.target.row}:${action.target.column}"]`)
    }
    else event.currentTarget.blur()
  }

  const fixed = (management ? FIXED_ADMIN : FIXED) - (editablePassportSerial ? 56 : 0)
  const columnWidths = columns.map(column => {
    if (!passport) return MIN_COLUMN
    if (isSerialColumn(column)) return 72
    if (column.kind === 'date') return 122
    const compact = column.id === passportColumn || column.id === refColumn
    const roomy = [nameColumn, companyColumn].includes(column.id) || column.kind === 'longtext'
    const minimum = compact ? 112 : roomy ? 124 : 104
    const longestValue = rows.reduce((longest, row) => {
      const savedValue = row.line?.cells[column.id] ?? ''
      for (const line of savedValue.split(/\r?\n/)) {
        const longestWord = line.split(/\s+/).reduce((width, word) => Math.max(width, word.length), 0)
        // Allow prose to wrap at spaces while reserving room for identifiers and individual words.
        const preferredLength = roomy ? Math.max(longestWord, Math.min(line.length, 24)) : line.length
        longest = Math.max(longest, preferredLength)
      }
      return longest
    }, column.name.length)
    const controls = column.kind === 'dropdown' ? 28 : 16
    return Math.max(minimum, Math.min(compact ? 190 : 200, longestValue * 8 + controls))
  })
  const passportStatusWidth = 112
  const passportActionsWidth = 132
  const passportSerialWidth = editablePassportSerial ? 0 : 48
  const dataWidth = columnWidths.reduce((sum, width) => sum + width, 0)
  const passportWidth = dataWidth + passportSerialWidth + passportStatusWidth + passportActionsWidth
  const passportPercent = (width: number) => `${100 * width / passportWidth}%`
  const minWidth = passport ? 0 : fixed + dataWidth
  const total = columns.reduce((sum, column) => sum + WEIGHT[column.kind], 0) || 1
  /** Quick rename straight from the heading (Admin/MD): double-click, F2 or Enter; Enter saves, Esc cancels. */
  async function rename() {
    if (cancelled.current) { cancelled.current = false; return }
    if (!renaming) return
    const name = renaming.value.trim()
    const column = columns.find(item => item.id === renaming.id)
    setRenaming(null)
    if (!column || !name || name === column.name) return
    try { setRenameError(''); await sheet.applyColumns(info.key, toItems(columns).map(item => (item.uid === column.id ? { ...item, name } : item)), []) }
    catch (failure) { setRenameError(failure instanceof Error ? failure.message : 'The column could not be renamed.') }
  }
  const tools = <ColumnActions onAdd={() => setDialog('add')} onEdit={() => setDialog('edit')} onDelete={() => setDialog('delete')} />

  /* a long text is re-fitted whenever the grid changes width (the page scrollbar appearing, the menu opening), so no line is ever cut off */
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap || (passport && nativeCellSizing) || typeof ResizeObserver === 'undefined') return undefined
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
  }, [columns.length, sheet.loading, passport, passport ? columnWidths.join() : ''])

  return <div className="td-sheet" data-box={info.key} aria-busy={sheet.loading}>
    <header className="td-head">
      <button type="button" className="td-back" onClick={onBack} aria-label="Back to To Do boxes" title="Back (Esc)"><ArrowLeft size={20} aria-hidden="true" /></button>
      <h2>{info.label}</h2>
      <div className={cn('td-save', failed && 'is-error')} role="status" aria-live="polite">
        {failed ? <><AlertCircle size={14} aria-hidden="true" />{failed} {failed === 1 ? 'row' : 'rows'} not saved
          <button type="button" onClick={() => void sheet.saveAll()}>Try again</button></>
          : sheet.saving || sheet.dirty ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />Saving…</>
          : <span className="td-sr">Saved</span>}
      </div>
      <nav className="td-hop" aria-label="Go to another box">
        {sections.map((section, index) => <button key={section.key} type="button" data-box={section.key} aria-label={section.label} title={section.label}
          aria-current={section.key === info.key ? 'page' : undefined} onClick={() => section.key !== info.key && onBox(section.key)}>{index + 1}</button>)}
      </nav>
    </header>

    {toolbar}
    {isFollowUp && <div className="td-follow-up-bar">
      <div className="td-follow-up-filter" role="group" aria-label="To Do sheet filter">
        {recruitment ? <>
          <Button size="sm" variant={unprocessed ? 'primary' : 'secondary'} aria-pressed={unprocessed} onClick={() => setFollowUp('unprocessed')}>Underprocess</Button>
          <Button size="sm" variant={!unprocessed && !showingTomorrow ? 'primary' : 'secondary'} aria-pressed={!unprocessed && !showingTomorrow}
            onClick={() => void openTasks(today)}>Today&rsquo;s Task</Button>
          <Button size="sm" variant={!unprocessed && showingTomorrow ? 'primary' : 'secondary'} aria-pressed={!unprocessed && showingTomorrow}
            onClick={() => void openTasks(tomorrow)}>Tomorrow Task</Button>
        </> : <>
          <Button size="sm" variant={unprocessed ? 'secondary' : 'primary'} aria-pressed={!unprocessed} onClick={() => setFollowUp('current')}>Current</Button>
          <Button size="sm" variant={unprocessed ? 'primary' : 'secondary'} aria-pressed={unprocessed} onClick={() => setFollowUp('unprocessed')}>Unprocessed</Button>
        </>}
      </div>
      {!unprocessed && columns.length > 0 && <Button size="sm" icon={<Plus />} onClick={() => add()} disabled={sheet.loading}>Add entry</Button>}
    </div>}

    {renameError && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{renameError}</p>}
    {sheet.loadError && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{sheet.loadError} <button type="button" onClick={() => void sheet.reload()}>Try again</button></p>}

    {columns.length === 0 && sheet.loading && <p className="td-empty is-note" role="status">Loading {info.label}</p>}
    {columns.length === 0 && !sheet.loading && !sheet.loadError && (management
      ? <div className="td-empty"><Button className="td-add" icon={<Plus />} onClick={() => setDialog('add')}>Add your first column</Button></div>
      : <p className="td-empty is-note">No columns yet</p>)}

    {columns.length > 0 && <>
      {management && <div className="td-cardtools" role="group" aria-label="Columns of this box">
        <Button size="sm" icon={<Plus />} onClick={() => setDialog('add')}>Add column</Button>
        <Button size="sm" icon={<Pencil />} onClick={() => setDialog('edit')}>Edit columns</Button>
        <Button size="sm" icon={<Trash2 />} onClick={() => setDialog('delete')}>Delete column</Button>
      </div>}
      {passport && <div className="td-passport-tools" role="group" aria-label="Passport register controls">
        <label className="td-field td-passport-search"><span className="td-field-label">Search</span>
          <SearchInput value={passportSearch} onChange={setPassportSearch} placeholder="Candidate, passport, reference, company" />
        </label>
        <label className="td-field"><span className="td-field-label">Reference</span>
          <Select compact aria-label="Filter by reference" value={passportRef} onChange={event => setPassportRef(event.target.value)}>
            <option value="">All references</option>
            {choices(refColumn).map(value => <option key={value} value={filterValue(value)}>{value}</option>)}
          </Select>
        </label>
        <label className="td-field"><span className="td-field-label">Company</span>
          <Select compact aria-label="Filter by company" value={passportCompany} onChange={event => setPassportCompany(event.target.value)}>
            <option value="">All companies</option>
            {choices(companyColumn).map(value => <option key={value} value={filterValue(value)}>{value}</option>)}
          </Select>
        </label>
        {filteringPassport && <Button size="sm" onClick={clearPassportFilters}>Clear filters</Button>}
        <Button size="sm" className="td-add" icon={<Plus />} onClick={() => { clearPassportFilters(); add() }}>Add entry</Button>
      </div>}
      <div ref={wrapRef} className={cn('td-gridwrap', sheet.loading && 'is-loading')} role="region" aria-label={info.label} tabIndex={0}>
        <table className="td-grid" aria-label={`${info.label}, ${dayText(date)}`} style={{ '--td-min': `${minWidth}px` } as CSSProperties}>
          <colgroup>
            {!editablePassportSerial && <col className="td-c-no" style={{ width: passport ? passportPercent(passportSerialWidth) : undefined }} />}
            {columns.map((column, index) => <col key={column.id} style={{ width: passport ? passportPercent(columnWidths[index]) : `calc((100% - ${fixed}px) * ${(WEIGHT[column.kind] / total).toFixed(4)})` }} />)}
            <col className="td-c-status" style={{ width: passport ? passportPercent(passportStatusWidth) : undefined }} /><col className="td-c-do" style={{ width: passport ? passportPercent(passportActionsWidth) : ACTIONS_WIDTH }} />
          </colgroup>
          <thead><tr>
            {!editablePassportSerial && <th scope="col">{box === 'priority' ? 'SL.No' : 'S.No'}</th>}
            {columns.map(column => <th scope="col" key={column.id} className="td-colhead" tabIndex={management ? 0 : undefined}
              title={management ? 'Double-click (or press F2) to rename' : undefined}
              onDoubleClick={management ? () => setRenaming({ id: column.id, value: column.name }) : undefined}
              onKeyDown={management ? event => { if ((event.key === 'F2' || event.key === 'Enter') && event.target === event.currentTarget) { event.preventDefault(); setRenaming({ id: column.id, value: column.name }) } } : undefined}>
              {renaming?.id === column.id
                ? <input className="td-colrename" data-own-escape="true" aria-label={`Rename column ${column.name}`} autoFocus maxLength={80} value={renaming.value}
                  onChange={event => setRenaming({ id: column.id, value: event.target.value })} onBlur={() => void rename()}
                  onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void rename() } else if (event.key === 'Escape') { event.stopPropagation(); cancelled.current = true; setRenaming(null); window.setTimeout(() => { cancelled.current = false }, 0) } }} />
                : <span className="td-colname">{column.name}</span>}
            </th>)}
            <th scope="col">Status</th><th scope="col" className={management ? 'td-toolhead' : undefined}>{management ? <><span className="td-sr">Actions</span>{tools}</> : 'Actions'}</th>
          </tr></thead>
          <tbody>
            {filteringPassport && !rows.length && <tr><td colSpan={columns.length + (editablePassportSerial ? 2 : 3)}>No entries match these filters.</td></tr>}
            {isFollowUp && !sheet.loading && !rows.length && !earlier.length && <tr>
              <td className="td-follow-up-empty" colSpan={columns.length + 3}>{unprocessed ? 'No unprocessed follow-ups match these filters.' : showingTomorrow ? 'No tasks scheduled for tomorrow.' : 'No follow-ups match these filters.'}</td>
            </tr>}
            {rows.map((row, rowIndex) => <TodoRow key={row.key} info={info} columns={columns} row={row} number={rowIndex + 1} serial={passport && !editablePassportSerial ? rows.length - rowIndex : undefined} hideSerial={editablePassportSerial} compactValueColumns={passport ? [passportColumn, refColumn] : undefined} draftSerial={passportSerialIndex < 0 ? undefined : { index: passportSerialIndex, value: sheet.nextPassportSerial }} error={sheet.errors[row.key]}
              onKeyDown={(event, column) => keys(event, rowIndex, column, row)} onCell={typed} onStatus={sheet.setStatus}
              onSave={key => void sheet.save(key)} onRemove={key => void sheet.removeRow(key)}
              // the Passport register is ordered by its S.No, so moving a row up or down would not change what is shown: no move buttons there
              moves={editablePassportSerial ? undefined : (() => {
                const limits = moveLimits(rows, rowIndex, 0, 0, show !== 'all' || filteringPassport || unprocessed)
                return <>
                  <IconButton label={`Move entry ${rowIndex + 1} up`} className="td-colmove-btn td-rowmove" disabled={!limits.up || sheet.loading || sheet.moving} onClick={() => void sheet.move(row.key, 'up')}><ArrowUp className="h-4 w-4" aria-hidden="true" /></IconButton>
                  <IconButton label={`Move entry ${rowIndex + 1} down`} className="td-colmove-btn td-rowmove" disabled={!limits.down || sheet.loading || sheet.moving} onClick={() => void sheet.move(row.key, 'down')}><ArrowDown className="h-4 w-4" aria-hidden="true" /></IconButton>
                </>
              })()} />)}
          </tbody>
        </table>
      </div>
      {box !== 'passport' && !isFollowUp && <div className="td-addbar">
        <Button className="td-add" icon={<Plus />} onClick={() => add()}>Add entry</Button>
      </div>}
    </>}

    {earlier.length > 0 && <EarlierEntries lines={earlier} timeZone={timeZone} onStatus={sheet.setEarlierStatus} onRemove={sheet.removeEarlier} />}

    {(dialog === 'add' || dialog === 'edit') && <ColumnsManager info={info} columns={columns} mode={dialog} catalog={sheet.catalog} deleted={sheet.deleted} onClose={() => setDialog(null)}
      onSave={(items, removed) => sheet.applyColumns(info.key, dialog === 'add' ? [...toItems(columns), ...items] : items, removed)} />}
    {dialog === 'delete' && <DeleteColumnsDialog info={info} columns={columns} onClose={() => setDialog(null)}
      onDelete={column => sheet.applyColumns(info.key, toItems(columns.filter(item => item.id !== column.id)), [column])} />}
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
          {!protectsPendingPassport(line) && (asking === line.id
            ? <span className="td-confirm" role="alertdialog" aria-label="Confirm delete of this earlier entry"><span>Delete this entry?</span>
              <Button size="sm" variant="danger" autoFocus onClick={() => void onRemove(line.id)}>Yes, delete</Button><Button size="sm" onClick={() => setAsking('')}>Keep it</Button></span>
            : <IconButton label={`Delete earlier entry of ${dayText(line.workDate, false)}`} className="td-delete" onClick={() => setAsking(line.id)}><Trash2 className="h-4 w-4" aria-hidden="true" /></IconButton>)}
        </li>
      })}
    </ul>
  </details>
}

