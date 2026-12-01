import { useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, FileSpreadsheet, Loader2, Upload } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { Button } from '@/shared/ui/primitives'
import { Dialog } from '@/shared/ui/overlay'
import { sheetApi, type ImportResult } from './sheet-api'
import { dayText } from './sheet-model'

interface Props {
  /** The day the lines are added to, and whose sheet (empty = the signed-in person's own). */
  date: string
  userId?: string
  personName: string
  onClose: () => void
  onImported: () => void
}

/** Reads a workbook in the client's format (sheet "Daily Task Register"), shows what it found per module and what it cannot place, then adds the lines. */
export function TodoImportDialog({ date, userId, personName, onClose, onImported }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<ImportResult | null>(null)
  const [busy, setBusy] = useState<'reading' | 'adding' | null>(null)
  const [error, setError] = useState('')
  const [done, setDone] = useState<ImportResult | null>(null)

  async function choose(picked: File | null) {
    setFile(picked)
    setPreview(null)
    setDone(null)
    setError('')
    if (!picked) return
    if (!/\.xlsx$/i.test(picked.name)) { setError('Choose an Excel workbook (.xlsx).'); return }
    setBusy('reading')
    try { setPreview(await sheetApi.importFile(picked, date, userId, true)) }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'The workbook could not be read.') }
    finally { setBusy(null) }
  }

  async function add() {
    if (!file || !preview) return
    setBusy('adding')
    setError('')
    try {
      setDone(await sheetApi.importFile(file, date, userId, false))
      onImported()
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The lines could not be added.') }
    finally { setBusy(null) }
  }

  const shown = done ?? preview
  return <Dialog open onClose={onClose} width="lg" title="Import from Excel"
    description={`Lines from the Care India Daily Organizer workbook are added to ${personName}'s sheet for ${dayText(date)}.`}
    footer={<>
      <Button onClick={onClose}>{done ? 'Close' : 'Cancel'}</Button>
      {!done && <Button variant="primary" onClick={() => void add()} disabled={!preview || preview.importable === 0 || busy !== null}>
        {busy === 'adding' ? <><Loader2 size={15} className="animate-spin" aria-hidden="true" />Adding…</> : `Add ${preview?.importable ?? 0} ${preview?.importable === 1 ? 'line' : 'lines'}`}
      </Button>}
    </>}>
    <div className="td-import">
      <div className="td-import-pick">
        <input ref={input} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="td-sr" aria-label="Excel workbook"
          onChange={event => { void choose(event.target.files?.[0] ?? null); event.target.value = '' }} />
        <Button onClick={() => input.current?.click()} disabled={busy !== null || !!done} icon={<Upload />}>{file ? 'Choose another file' : 'Choose the Excel file'}</Button>
        <span className="td-import-file">{file ? <><FileSpreadsheet size={16} aria-hidden="true" />{file.name}</> : 'The sheet named "Daily Task Register" is read: Module, Client / Vendor, Purpose / Task, To Whom to Contact, Remarks, Status.'}</span>
      </div>
      {busy === 'reading' && <p className="td-import-note" role="status"><Loader2 size={15} className="animate-spin" aria-hidden="true" />Reading the workbook…</p>}
      {error && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{error}</p>}
      {done && <p className="td-import-ok" role="status"><CheckCircle2 size={16} aria-hidden="true" />{done.imported} {done.imported === 1 ? 'line was' : 'lines were'} added to {done.userName}'s sheet for {dayText(done.date)}{done.skipped ? `; ${done.skipped} already there` : ''}.</p>}
      {shown && <>
        <div className="td-import-modules" role="list" aria-label="Lines per module">
          {shown.byModule.map(item => <div role="listitem" key={item.key} className={cn('td-import-module', item.count === 0 && 'is-empty')}><span>{item.label}</span><strong>{item.count}</strong></div>)}
        </div>
        <p className="td-import-sum"><span>{shown.total} {shown.total === 1 ? 'row' : 'rows'} read: <b>{shown.importable}</b> to add{shown.skipped > 0 && <>, {shown.skipped} already on this day</>}{shown.unplaced > 0 && <>, <b className="is-late">{shown.unplaced} cannot be placed</b></>}.</span></p>
        {shown.notes.length > 0 && <ul className="td-import-notes">{shown.notes.map(note => <li key={note}>{note}</li>)}</ul>}
        {shown.unplacedRows.length > 0 && <div className="td-import-list">
          <h4>Rows that cannot be placed</h4>
          <table><thead><tr><th>Row</th><th>Module</th><th>Client / Vendor</th><th>Why</th></tr></thead>
            <tbody>{shown.unplacedRows.slice(0, 50).map(row => <tr key={row.row}><td>{row.row}</td><td>{row.module || '—'}</td><td>{row.client || row.purpose || '—'}</td><td>{row.reason}</td></tr>)}</tbody></table>
          {shown.unplacedRows.length > 50 && <small>And {shown.unplacedRows.length - 50} more.</small>}
        </div>}
        {!done && shown.rows.length > 0 && <div className="td-import-list">
          <h4>Lines to add</h4>
          <table><thead><tr><th>Module</th><th>Client / Vendor</th><th>Purpose / Task</th><th>Status</th></tr></thead>
            <tbody>{shown.rows.slice(0, 50).map(row => <tr key={row.row}><td>{row.module}</td><td>{row.client || '—'}</td><td>{row.purpose || '—'}</td><td>{row.status === 'completed' ? 'Completed' : 'Pending'}</td></tr>)}</tbody></table>
          {shown.rows.length > 50 && <small>And {shown.rows.length - 50} more.</small>}
        </div>}
      </>}
    </div>
  </Dialog>
}
