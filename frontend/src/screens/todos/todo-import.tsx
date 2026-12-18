import { useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, FileSpreadsheet, Loader2, Upload } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { useStore } from '@/shared/state/crm-store'
import { Button, Checkbox } from '@/shared/ui/primitives'
import { Dialog } from '@/shared/ui/overlay'
import { SerialCell, SerialHead } from '@/shared/ui/table-serial'
import { excelFileName, excelTable } from '@/shared/lib/excel-table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { sheetApi, type ImportResult } from './sheet-api'
import { dayText } from './sheet-model'

interface Props {
  /** The day the lines are added to, and whose sheet (empty = the signed-in person's own). */
  date: string
  userId?: string
  priority: boolean
  personName: string
  onClose: () => void
  onImported: () => void
}

/**
 * Reads a workbook whose sheets are named like the boxes (or that has a Module column) and whose headings match the box's columns, shows what it found
 * per box, which headings have no column yet (an Admin/MD may let the import create them: this is how a client's own workbook starts a box), and what it
 * cannot place; then adds the lines.
 */
export function TodoImportDialog({ date, userId, priority, personName, onClose, onImported }: Props) {
  const store = useStore()
  const management = store.can('all_reports')
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<ImportResult | null>(null)
  const [create, setCreate] = useState(management)
  const [busy, setBusy] = useState<'reading' | 'adding' | null>(null)
  const [error, setError] = useState('')
  const [done, setDone] = useState<ImportResult | null>(null)

  async function read(picked: File, createColumns: boolean) {
    setBusy('reading')
    setError('')
    try { setPreview(await sheetApi.importFile(picked, date, userId, true, createColumns, priority)) }
    catch (failure) { setPreview(null); setError(failure instanceof Error ? failure.message : 'The workbook could not be read.') }
    finally { setBusy(null) }
  }

  async function choose(picked: File | null) {
    setFile(picked)
    setPreview(null)
    setDone(null)
    setError('')
    if (!picked) return
    if (!/\.xlsx$/i.test(picked.name)) { setError('Choose an Excel workbook (.xlsx).'); return }
    await read(picked, create)
  }

  async function toggle(next: boolean) {
    setCreate(next)
    if (file) await read(file, next)
  }

  async function add() {
    if (!file || !preview) return
    setBusy('adding')
    setError('')
    try {
      setDone(await sheetApi.importFile(file, date, userId, false, create, priority))
      onImported()
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The lines could not be added.') }
    finally { setBusy(null) }
  }

  const shown = done ?? preview
  const missing = shown?.missingColumns ?? []
  const noChanges = !!preview && !preview.importable && !preview.remarksRestored
  const passportDuplicates = noChanges && preview.skippedRows.some(row => row.module === 'Passport')
  return <Dialog open onClose={onClose} width="lg" title="Import from Excel"
    description={priority
      ? `Lines are added to your Priority box for ${dayText(date)}. Headings are matched to the box's columns.`
      : `Lines from an Excel workbook are added to ${personName}'s boxes for ${dayText(date)}. Sheets are matched to the boxes by name, headings to the box's columns.`}
    footer={<>
      <Button onClick={onClose}>{done || noChanges ? 'Close' : 'Cancel'}</Button>
      {!done && !noChanges && <Button variant="primary" onClick={() => void add()} disabled={!preview || (preview.importable === 0 && !preview.remarksRestored) || busy !== null}>
        {busy === 'adding' ? <><Loader2 size={15} className="animate-spin" aria-hidden="true" />Adding…</> : preview?.importable ? `Add ${preview.importable} ${preview.importable === 1 ? 'line' : 'lines'}` : 'Restore remarks'}
      </Button>}
    </>}>
    <div className="td-import">
      <div className="td-import-pick">
        <input ref={input} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="td-sr" aria-label="Excel workbook"
          onChange={event => { void choose(event.target.files?.[0] ?? null); event.target.value = '' }} />
        <Button onClick={() => input.current?.click()} disabled={busy !== null || !!done} icon={<Upload />}>{file ? 'Choose another file' : 'Choose the Excel file'}</Button>
        <span className="td-import-file">{file ? <><FileSpreadsheet size={16} aria-hidden="true" />{file.name}</> : priority ? 'Choose a workbook with the Priority sheet.' : 'One sheet per box, or one sheet with a Module column.'}</span>
      </div>
      {busy === 'reading' && <p className="td-import-note" role="status"><Loader2 size={15} className="animate-spin" aria-hidden="true" />Reading the workbook…</p>}
      {error && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{error}</p>}
      {done && <p className="td-import-ok" role="status"><CheckCircle2 size={16} aria-hidden="true" />{done.imported} {done.imported === 1 ? 'line was' : 'lines were'} added to {priority ? 'your Priority box' : `${done.userName}'s boxes`} for {dayText(done.date)}
        {done.remarksRestored ? `, ${done.remarksRestored} remarks restored` : ''}{done.createdColumns ? `; ${done.createdColumns} ${done.createdColumns === 1 ? 'column was' : 'columns were'} created` : ''}{done.skipped ? `; ${done.skipped} already there` : ''}.</p>}
      {shown && <>
        <div className="td-import-modules" role="list" aria-label="Lines per box">
          {shown.byModule.map(item => <div role="listitem" key={item.key} className={cn('td-import-module', item.count === 0 && 'is-empty')}><span>{item.label}</span><strong>{item.count}</strong></div>)}
        </div>
        {!done && missing.length > 0 && <div className="td-import-missing">
          <h4>Headings with no column yet</h4>
          <ul>{missing.map(item => <li key={`${item.section}-${item.name}`}><b>{item.name}</b> in {item.label}</li>)}</ul>
          {shown.canCreateColumns
            ? <Checkbox checked={create} onChange={value => void toggle(value)} label="Create these columns (text) from the file's headings" disabled={busy !== null} />
            : <p className="td-import-note">Only an Admin or MD can create columns, so these headings are left out.</p>}
        </div>}
        {passportDuplicates && !done && <p className="td-import-note" role="status">No blank Passport remarks are eligible to restore from this file.</p>}
        <p className="td-import-sum"><span>{shown.total} {shown.total === 1 ? 'row' : 'rows'} read: <b>{shown.importable}</b> to add{shown.skipped > 0 && <>, {shown.skipped} duplicates skipped</>}{!done && !!shown.remarksRestored && <>, {shown.remarksRestored} remarks to restore</>}{shown.unplaced > 0 && <>, <b className="is-late">{shown.unplaced} cannot be placed</b></>}.</span></p>
        {shown.notes.length > 0 && <ul className="td-import-notes">{shown.notes.map(note => <li key={note}>{note}</li>)}</ul>}
        {shown.unplacedRows.length > 0 && <div className="td-import-list">
          <h4>Rows that cannot be placed</h4>
          <ExcelButton size="sm" disabled={busy !== null} label="Download unplaced rows" table={() => excelTable(excelFileName('Unplaced rows'), [
            { header: 'Row', value: r => r.row }, { header: 'Sheet', value: r => r.sheet },
            { header: 'Contents', value: r => r.summary }, { header: 'Why', value: r => r.reason },
          ], shown.unplacedRows)} />
          <table><thead><tr><th>Row</th><th>Sheet</th><th>Contents</th><th>Why</th></tr></thead>
            <tbody>{shown.unplacedRows.slice(0, 50).map(row => <tr key={`${row.sheet}-${row.row}`}><td>{row.row}</td><td>{row.sheet}</td><td>{row.summary || '—'}</td><td>{row.reason}</td></tr>)}</tbody></table>
          {shown.unplacedRows.length > 50 && <small>And {shown.unplacedRows.length - 50} more.</small>}
        </div>}
        {!done && shown.rows.length > 0 && <div className="td-import-list">
          <h4>Lines to add</h4>
          <ExcelButton size="sm" disabled={busy !== null} label="Download lines to add" table={() => excelTable(excelFileName('Lines to add'), [
            { header: 'Box', value: r => r.module }, { header: 'Contents', value: r => r.summary },
            { header: 'Status', value: r => r.status === 'completed' ? 'Completed' : 'Pending' },
          ], shown.rows)} />
          <table><thead><tr><SerialHead /><th>Box</th><th>Contents</th><th>Status</th></tr></thead>
            <tbody>{shown.rows.slice(0, 50).map((row, index) => <tr key={`${row.section}-${row.row}`}><SerialCell n={index + 1} /><td>{row.module}</td><td>{row.summary || '—'}</td><td>{row.status === 'completed' ? 'Completed' : 'Pending'}</td></tr>)}</tbody></table>
          {shown.rows.length > 50 && <small>And {shown.rows.length - 50} more.</small>}
        </div>}
      </>}
    </div>
  </Dialog>
}
