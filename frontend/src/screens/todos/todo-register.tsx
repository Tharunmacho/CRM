import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertCircle, Check, FileSpreadsheet, Loader2, Plus, RefreshCw, Trash2, Upload, UserRound } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { downloadApiFile } from '@/shared/api/download'
import { useStore } from '@/shared/state/crm-store'
import { DatePicker } from '@/shared/ui/date-picker'
import { Button, AutoTextarea, Select } from '@/shared/ui/primitives'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { sheetApi, type ReportPerson } from './sheet-api'
import {
  COLUMNS, REPORT_PRESETS, SECTIONS, WORDS, carriedText, dayText, isBlank, periodText, presetRange, stampText,
  type CellKey, type DraftRow, type ReportPreset, type SectionKey, type SheetStatus,
} from './sheet-model'
import { ActivitySelect } from './sheet-section'
import { TodoImportDialog } from './todo-import'
import { useRegister } from './use-register'

const FALLBACK_ZONE = 'Asia/Kolkata'

/** The Register: one Excel-like table of every line (Module, Activity, Client / Vendor, Purpose / Task, To Whom to Contact, Remarks, Status). */
export function TodoRegister() {
  const store = useStore()
  const timeZone = store.agencyTimezone || FALLBACK_ZONE
  const today = useAgencyToday(timeZone)
  const management = store.can('all_reports')
  const [preset, setPreset] = useState<ReportPreset>('today')
  const [custom, setCustom] = useState({ from: today, to: today })
  const [person, setPerson] = useState(store.me.id)
  const [module, setModule] = useState<'all' | SectionKey>('all')
  const [status, setStatus] = useState<'all' | SheetStatus>('all')
  const [team, setTeam] = useState<ReportPerson[]>([])
  const [importing, setImporting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const range = preset === 'custom' ? custom : presetRange(preset, today)
  const who = management ? person : store.me.id
  const register = useRegister({ from: range.from, to: range.to, person: who })
  const scopeTeam = who === 'all'
  const multiDay = range.from !== range.to

  useEffect(() => {
    if (!management) return undefined
    const controller = new AbortController()
    sheetApi.report(range.from, range.to, 'all', false, controller.signal).then(report => setTeam(report.summary.byEmployee)).catch(() => undefined)
    return () => controller.abort()
  }, [management, range.from, range.to])

  const focusCell = useCallback((selector: string) => { window.requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(selector)?.focus()) }, [])
  const visible = useMemo(() => register.rows.filter(row => row.id === null || ((module === 'all' || row.section === module) && (status === 'all' || row.status === status))), [register.rows, module, status])
  const saved = register.rows.filter(row => row.id !== null)
  const pending = saved.filter(row => row.status === 'pending').length
  const failed = Object.keys(register.errors).length
  const people = team.length ? team : [{ id: store.me.id, name: store.me.name } as ReportPerson]
  const personName = scopeTeam ? store.me.name : people.find(item => item.id === who)?.name ?? store.me.name
  const importDate = range.to

  async function exportFile() {
    setExporting(true)
    setExportError('')
    try { await downloadApiFile(sheetApi.registerPath(range.from, range.to, who), `daily-task-register-${range.from}${multiDay ? '-to-' + range.to : ''}.xlsx`) }
    catch (failure) { setExportError(failure instanceof Error ? failure.message : 'The file could not be created.') }
    finally { setExporting(false) }
  }

  function enter(event: React.KeyboardEvent<HTMLTextAreaElement>, index: number, column: number) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (index + 1 < visible.length) focusCell(`[data-reg="${index + 1}:${column}"]`)
    else event.currentTarget.blur()
  }

  return <div className="td-register">
    <section className="td-report-bar" aria-label="Register period, person and filters">
      <div className="td-seg2" role="group" aria-label="Period">
        {REPORT_PRESETS.map(item => <button key={item.key} type="button" aria-pressed={preset === item.key} className={cn(preset === item.key && 'is-on')} onClick={() => setPreset(item.key)}>{item.label}</button>)}
        <button type="button" aria-pressed={preset === 'custom'} className={cn(preset === 'custom' && 'is-on')} onClick={() => { setCustom(range); setPreset('custom') }}>Custom range</button>
      </div>
      {preset === 'custom' && <div className="td-dates" role="group" aria-label="Custom range">
        <DatePicker compact aria-label="From" value={custom.from} max={custom.to} onChange={value => value && setCustom(previous => ({ ...previous, from: value }))} />
        <span aria-hidden="true">to</span>
        <DatePicker compact aria-label="To" value={custom.to} min={custom.from} onChange={value => value && setCustom(previous => ({ ...previous, to: value }))} />
      </div>}
      <div className="td-reg-filters">
        {management && <label className="td-person" title="Whose lines to show"><UserRound size={16} aria-hidden="true" />
          <Select compact aria-label="Employee" value={person} onChange={event => setPerson(event.target.value)}>
            <option value="all">Whole team</option>
            {people.map(item => <option key={item.id} value={item.id}>{item.name}{item.id === store.me.id ? ' (you)' : ''}</option>)}
          </Select></label>}
        <Select compact aria-label="Module" value={module} onChange={event => setModule(event.target.value as 'all' | SectionKey)}>
          <option value="all">All modules</option>
          {SECTIONS.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
        </Select>
        <Select compact aria-label="Status" value={status} onChange={event => setStatus(event.target.value as 'all' | SheetStatus)}>
          <option value="all">Pending and completed</option><option value="pending">Pending only</option><option value="completed">Completed only</option>
        </Select>
      </div>
      <div className="td-report-end">
        <div className={'td-save' + (failed ? ' is-error' : register.dirty || register.saving ? ' is-busy' : '')} role="status" aria-live="polite">
          {failed ? <><AlertCircle size={14} aria-hidden="true" />{failed} not saved<button type="button" onClick={() => void register.saveAll()}>Try again</button></>
            : register.saving || register.dirty ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />Saving…</> : <><Check size={14} aria-hidden="true" />All changes saved</>}
        </div>
        <Button size="sm" icon={<Upload />} onClick={() => setImporting(true)} disabled={!register.canAdd && !management}>Import from Excel</Button>
        <Button size="sm" onClick={() => void exportFile()} disabled={exporting}>{exporting ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <FileSpreadsheet size={15} aria-hidden="true" />}{exporting ? 'Preparing…' : 'Download Excel (client format)'}</Button>
        <Button size="sm" icon={<RefreshCw />} onClick={() => void register.reload()} disabled={register.loading}>Refresh</Button>
      </div>
    </section>

    {(register.loadError || exportError) && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{register.loadError || exportError}
      <button type="button" onClick={() => (register.loadError ? void register.reload() : void exportFile())}>Try again</button></p>}
    {scopeTeam && <p className="td-viewing" role="status">Showing the whole team. Pick one employee to add new lines to their sheet.</p>}

    <section className={cn('td-sec td-reg-sec', register.loading && 'is-loading')} aria-label="Daily Task Register" aria-busy={register.loading}>
      <div className="td-section-band">
        <h3>Daily Task Register</h3>
        <span className="td-section-count">{saved.length} {saved.length === 1 ? 'line' : 'lines'} · {pending} pending</span>
      </div>
      <p className="td-topics">{periodText(range.from, range.to)} · {scopeTeam ? 'Whole team' : personName}{module !== 'all' ? ` · ${SECTIONS.find(item => item.key === module)?.label}` : ''}</p>
      <div className="td-table-wrap">
        <table className="td-table td-reg-table">
          <colgroup><col className="td-rg-module" /><col className="td-rg-activity" /><col className="td-rg-client" /><col className="td-rg-purpose" /><col className="td-rg-contact" /><col className="td-rg-remarks" /><col className="td-rg-status" /><col className="td-rg-act" /></colgroup>
          <thead><tr>
            <th scope="col">Module</th><th scope="col">Activity</th>
            {COLUMNS.map(column => <th key={column.key} scope="col">{column.label}</th>)}
            <th scope="col">Status</th><th scope="col"><span className="td-sr">Delete</span></th>
          </tr></thead>
          <tbody>
            {visible.length === 0 && <tr className="td-reg-none"><td colSpan={8}>{register.loading ? 'Loading…' : 'No lines match. Change the period or the filters, or add a line below.'}</td></tr>}
            {visible.map((row, index) => <RegisterRow key={row.key} row={row} index={index} scopeTeam={scopeTeam} multiDay={multiDay} timeZone={timeZone} error={register.errors[row.key]}
              onCell={register.setCell} onModule={register.setModule} onActivity={register.setActivity} onStatus={register.setStatus} onSave={key => void register.save(key)}
              onRemove={key => void register.removeRow(key)} onEnter={enter} />)}
          </tbody>
          <tfoot><tr><td colSpan={8}>
            {register.canAdd ? <button type="button" className="td-add-row" onClick={() => {
              const blank = visible.findIndex(row => row.id === null && isBlank(row.values))
              if (blank >= 0) focusCell(`[data-reg="${blank}:0"]`)
            }}><Plus size={15} aria-hidden="true" />Add row — type in the empty line above</button> : <span className="td-add-row is-note">Pick one employee to add lines.</span>}
          </td></tr></tfoot>
        </table>
      </div>
    </section>
    {importing && <TodoImportDialog date={importDate} userId={who === store.me.id || who === 'all' ? undefined : who} personName={personName} onClose={() => setImporting(false)} onImported={() => void register.reload()} />}
  </div>
}

interface RowProps {
  row: DraftRow
  index: number
  scopeTeam: boolean
  multiDay: boolean
  timeZone: string
  error?: string
  onCell: (key: string, cell: CellKey, value: string) => void
  onModule: (key: string, section: SectionKey) => void
  onActivity: (key: string, activity: string) => void
  onStatus: (key: string, status: SheetStatus) => void
  onSave: (key: string) => void
  onRemove: (key: string) => void
  onEnter: (event: React.KeyboardEvent<HTMLTextAreaElement>, index: number, column: number) => void
}

function RegisterRow({ row, index, scopeTeam, multiDay, timeZone, error, ...on }: RowProps) {
  const saved = row.id !== null
  const carried = carriedText(row.line)
  const late = !!row.line?.overdue && row.status === 'pending'
  const words = WORDS[row.section]
  const meta = [multiDay && row.line ? dayText(row.line.workDate, false) : '', carried ?? ''].filter(Boolean).join(' · ')
  const hints: Record<CellKey, string> = { client: words.clientHint, purpose: words.purposeHint, contact: words.contactHint, remarks: words.remarksHint }
  return <tr data-row={row.key} className={cn(row.status === 'completed' && 'is-done', late && 'is-overdue', error && 'has-error')}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) on.onSave(row.key) }}>
    <td className="td-activity-cell" data-label="Module">
      <select className="td-activity td-module" aria-label={`Row ${index + 1}, module`} value={row.section} onChange={event => on.onModule(row.key, event.target.value as SectionKey)}>
        {SECTIONS.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
      </select>
      {scopeTeam && row.line && <span className="td-owner">{row.line.ownerName}</span>}
    </td>
    <td className="td-activity-cell" data-label="Activity">
      <ActivitySelect section={row.section} value={row.activity} label={`Row ${index + 1}, activity`} onChange={value => on.onActivity(row.key, value)} />
    </td>
    {COLUMNS.map((column, columnIndex) => <td key={column.key} data-label={column.key === 'client' ? words.client : column.label} onClick={event => { if (event.target === event.currentTarget) event.currentTarget.querySelector('textarea')?.focus() }}>
      {columnIndex === 0 && meta && <span className={cn('td-carried', !carried && 'is-plain', late && 'is-late')}>{meta}</span>}
      <AutoTextarea className="td-cell" rows={1} minRows={1} maxRows={8} maxLength={column.limit} spellCheck={false} aria-label={`Row ${index + 1}, ${column.label}`}
        data-reg={`${index}:${columnIndex}`} value={row.values[column.key]} placeholder={saved ? undefined : hints[column.key]}
        onChange={event => on.onCell(row.key, column.key, event.target.value)} onKeyDown={event => on.onEnter(event, index, columnIndex)} />
    </td>)}
    <td className="td-status-cell" data-label="Status">
      <div className="td-status" role="group" aria-label={`Status of row ${index + 1}`}>
        <button type="button" aria-pressed={row.status === 'pending'} className={cn('is-pending', row.status === 'pending' && 'is-on')} onClick={() => on.onStatus(row.key, 'pending')}>Pending</button>
        <button type="button" aria-pressed={row.status === 'completed'} className={cn('is-completed', row.status === 'completed' && 'is-on')} onClick={() => on.onStatus(row.key, 'completed')}>Completed</button>
      </div>
      {saved && <small className="td-stamp">{stampText(row, timeZone)}</small>}
      {error && <small className="td-row-error" role="alert"><AlertCircle size={12} aria-hidden="true" />{error}</small>}
    </td>
    <td className="td-act-cell" data-label="Delete">
      <button type="button" className="td-del" aria-label={`Delete row ${index + 1}`} title="Delete row" onClick={() => on.onRemove(row.key)}>
        <Trash2 size={16} aria-hidden="true" /><span className="td-del-text">Delete row</span>
      </button>
    </td>
  </tr>
}
