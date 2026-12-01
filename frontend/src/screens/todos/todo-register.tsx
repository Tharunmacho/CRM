import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertCircle, Check, FileSpreadsheet, Loader2, Plus, RefreshCw, Upload, UserRound } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { downloadApiFile } from '@/shared/api/download'
import { useStore } from '@/shared/state/crm-store'
import { DatePicker } from '@/shared/ui/date-picker'
import { Button, Select } from '@/shared/ui/primitives'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { sheetApi, type ReportPerson } from './sheet-api'
import {
  REPORT_PRESETS, SECTIONS, dayText, isBlank, periodText, presetRange,
  type ReportPreset, type SectionKey, type SheetStatus,
} from './sheet-model'
import { EntryHead, keepVisible } from './sheet-section'
import { EntryRow } from './entry-row'
import { StatusFilter } from './status-toggle'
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

  return <div className="td-register jrf">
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
        <StatusFilter value={status} onChange={setStatus} />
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

    <section className={cn('jrf-section td-section td-reg-sec', register.loading && 'is-loading')} aria-label="Daily Task Register" aria-busy={register.loading}>
      <header className="jrf-band">
        <span className="jrf-band-no" aria-hidden="true">1</span>
        <h3>Daily Task Register<span className="td-band-sub">{periodText(range.from, range.to)} · {scopeTeam ? 'Whole team' : personName}{module !== 'all' ? ` · ${SECTIONS.find(item => item.key === module)?.label}` : ''}</span></h3>
        <span className="td-section-count">{saved.length} {saved.length === 1 ? 'line' : 'lines'} · {pending} pending</span>
      </header>
      <div className="jrf-box">
        <EntryHead withModule />
        {visible.length === 0 && <p className="jrf-empty">{register.loading ? 'Loading…' : 'No entries match. Change the period or the filters, or add an entry below.'}</p>}
        {visible.map((row, index) => <EntryRow key={row.key} row={row} number={index + 1} where="Register" timeZone={timeZone} error={register.errors[row.key]} withModule
          owner={scopeTeam ? row.line?.ownerName : undefined} meta={multiDay && row.line ? dayText(row.line.workDate, false) : undefined} placeholders={row.id === null} onFocusBox={keepVisible}
          cellProps={column => ({ 'data-reg': `${index}:${column}`, 'data-col': String(column) })} onKeyDown={(event, column) => enter(event, index, column)}
          onCell={register.setCell} onModule={register.setModule} onActivity={register.setActivity} onStatus={register.setStatus}
          onSave={key => void register.save(key)} onRemove={key => void register.removeRow(key)} />)}
        <div className="jrf-actions">
          {register.canAdd
            ? <Button size="sm" className="jrf-add" icon={<Plus />} onClick={() => {
              const blank = visible.findIndex(row => row.id === null && isBlank(row.values))
              if (blank >= 0) focusCell(`[data-reg="${blank}:0"]`)
            }}>Add entry</Button>
            : <span className="td-add-note">Pick one employee to add entries.</span>}
        </div>
      </div>
    </section>
    {importing && <TodoImportDialog date={importDate} userId={who === store.me.id || who === 'all' ? undefined : who} personName={personName} onClose={() => setImporting(false)} onImported={() => void register.reload()} />}
  </div>
}
