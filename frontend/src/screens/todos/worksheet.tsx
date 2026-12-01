import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, Check, ChevronLeft, ChevronRight, Loader2, RefreshCw, Upload, UserRound } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { DatePicker } from '@/shared/ui/date-picker'
import { Button, Select } from '@/shared/ui/primitives'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { agencyDay } from '@/shared/lib/task-time'
import { sections as legacySections, sectionKey as legacyKey } from './organiser'
import { sheetApi, type ReportPerson } from './sheet-api'
import { SECTIONS, dayText, rowsOf, shiftDay, tally, type CellPosition, type SectionKey, type SheetStatus } from './sheet-model'
import { SectionTable, sectionDomId } from './sheet-section'
import { EmployeeChips, SheetSummary, TeamOverview } from './sheet-summary'
import { StatusFilter } from './status-toggle'
import { TodoImportDialog } from './todo-import'
import { useSheet } from './use-sheet'

const FALLBACK_ZONE = 'Asia/Kolkata'

export function DailyWorksheet() {
  const store = useStore()
  const timeZone = store.agencyTimezone || FALLBACK_ZONE
  const today = useAgencyToday(timeZone)
  const management = store.can('all_reports') // Admin and MD open anybody's sheet; everybody else has their own
  const [chosenDate, setChosenDate] = useState<string | null>(null)
  const [person, setPerson] = useState('')
  const date = chosenDate ?? today
  const sheet = useSheet(date, person || undefined)
  const viewingOther = !!person && person !== store.me.id
  const [importing, setImporting] = useState(false)
  const [show, setShow] = useState<'all' | SheetStatus>('all')

  /* ---- the team for the day (management) */
  const [team, setTeam] = useState<ReportPerson[]>([])
  const [teamBusy, setTeamBusy] = useState(false)
  const [teamTick, setTeamTick] = useState(0)
  useEffect(() => {
    if (!management) return undefined
    const controller = new AbortController()
    setTeamBusy(true)
    sheetApi.report(date, date, 'all', false, controller.signal)
      .then(report => setTeam(report.summary.byEmployee))
      .catch(() => undefined)
      .finally(() => { if (!controller.signal.aborted) setTeamBusy(false) })
    return () => controller.abort()
  }, [date, management, teamTick])
  const wasSaving = useRef(false)
  useEffect(() => {
    if (wasSaving.current && !sheet.saving) setTeamTick(tick => tick + 1) // the day's numbers changed: refresh the team table
    wasSaving.current = sheet.saving
  }, [sheet.saving])

  /* ---- focus handling: Enter moves to the next line, a new row takes the cursor */
  const focusCell = useCallback((selector: string) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(selector)?.focus()))
  }, [])
  const jump = useCallback((target: CellPosition) => focusCell(`[data-cell="${target.section}:${target.row}:${target.column}"]`), [focusCell])
  const addRow = useCallback((section: SectionKey, column = 0) => {
    const key = sheet.addRow(section)
    focusCell(`[data-row="${key}"] [data-col="${column}"]`)
  }, [focusCell, sheet])
  const goTo = useCallback((section: SectionKey) => {
    const target = document.getElementById(sectionDomId(section))
    target?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
  }, [])

  // The filter hides finished (or open) lines; an empty row to type in is always there.
  const shown = sheet.rows.filter(row => row.id === null || show === 'all' || row.status === show)
  const counts = Object.fromEntries(SECTIONS.map(section => [section.key, rowsOf(shown, section.key).length])) as Record<SectionKey, number>
  const failed = Object.keys(sheet.errors).length
  const total = tally(sheet.rows)
  const legacy = viewingOther ? [] : store.todos.filter(item => item.section)
  const owner = sheet.owner?.name || store.me.name
  const options = team.length ? team : [{ id: store.me.id, name: store.me.name } as ReportPerson]
  const pick = (id: string) => setPerson(id === store.me.id ? '' : id)

  return <div className="td-sheet" aria-busy={sheet.loading}>
    <header className="td-sheet-head">
      <h2>Daily Management Organizer</h2>
      <p className="td-sheet-sub">{dayText(date)}{date === today ? ' · Today' : ''} · {owner}{date !== today && date > today ? ' · Planning ahead' : ''}</p>
    </header>

    <div className="td-toolbar" role="toolbar" aria-label="Day, employee and totals">
      <div className="td-daynav" role="group" aria-label="Choose the day">
        <button type="button" aria-label="Previous day" onClick={() => setChosenDate(shiftDay(date, -1))}><ChevronLeft size={16} aria-hidden="true" /></button>
        <DatePicker compact aria-label="Date" value={date} onChange={value => value && setChosenDate(value)} />
        <button type="button" aria-label="Next day" onClick={() => setChosenDate(shiftDay(date, 1))}><ChevronRight size={16} aria-hidden="true" /></button>
        <Button size="sm" onClick={() => setChosenDate(null)} disabled={date === today}>Today</Button>
      </div>
      {management && <label className="td-person" title="Whose sheet to open">
        <UserRound size={16} aria-hidden="true" />
        <Select compact aria-label="Employee" value={person || store.me.id} onChange={event => pick(event.target.value)}>
          {options.map(item => <option key={item.id} value={item.id}>{item.name}{item.id === store.me.id ? ' (you)' : ''}</option>)}
        </Select>
      </label>}
      <div className="td-totals" role="group" aria-label="Totals for this sheet">
        <span className="td-total is-pending"><b>{total.pending}</b> pending</span>
        <span className="td-total is-done"><b>{total.completed}</b> done</span>
        <span className={'td-total is-overdue' + (total.overdue ? ' is-on' : '')}><b>{total.overdue}</b> overdue</span>
      </div>
      <div className={'td-save' + (failed ? ' is-error' : sheet.dirty || sheet.saving ? ' is-busy' : '')} role="status" aria-live="polite">
        {failed ? <><AlertCircle size={14} aria-hidden="true" />{failed} {failed === 1 ? 'row' : 'rows'} not saved
          <button type="button" onClick={() => void sheet.saveAll()}>Try again</button></>
          : sheet.saving || sheet.dirty ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />Saving…</>
          : <><Check size={14} aria-hidden="true" />Saved</>}
      </div>
      <Button size="sm" className="td-import-btn" icon={<Upload />} onClick={() => setImporting(true)} title="Import from Excel">Import</Button>
      <Button size="sm" className="td-refresh-btn" icon={<RefreshCw />} onClick={() => void sheet.reload()} disabled={sheet.loading} aria-label="Refresh" title="Refresh"><span className="td-sr">Refresh</span></Button>
    </div>

    <div className="td-subbar">
      {management && team.length > 0 && <EmployeeChips people={team} selected={person || store.me.id} onPick={pick} />}
      <StatusFilter value={show} onChange={setShow} />
    </div>
    {viewingOther && <p className="td-viewing" role="status"><span>Viewing <b>{owner}</b>&rsquo;s sheet. Changes are saved on it and stamped with your name.</span></p>}
    {sheet.loadError && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{sheet.loadError} <button type="button" onClick={() => void sheet.reload()}>Try again</button></p>}

    <SheetSummary rows={sheet.rows} onGo={goTo} />
    {management && team.length > 0 && <TeamOverview people={team} loading={teamBusy} timeZone={timeZone} selected={person || store.me.id} onPick={pick} />}

    <div className={'jrf td-stack' + (sheet.loading ? ' is-loading' : '')}>
      {SECTIONS.map((section, index) => <SectionTable key={section.key} info={section} index={index} rows={rowsOf(shown, section.key)} counts={counts}
        errors={sheet.errors} timeZone={timeZone} onCell={sheet.setCell} onActivity={sheet.setActivity} onStatus={sheet.setStatus} onSave={key => void sheet.save(key)}
        onRemove={key => void sheet.removeRow(key)} onJump={jump} onAdd={addRow} />)}
    </div>

    {importing && <TodoImportDialog date={date} userId={person || undefined} personName={owner} onClose={() => setImporting(false)} onImported={() => void sheet.reload()} />}

    {legacy.length > 0 && <details className="td-legacy">
      <summary>Earlier entries from the previous organiser ({legacy.length})</summary>
      <ul>
        {legacy.map(item => {
          const key = legacyKey(item.section)
          return <li key={item.id}>
            <b>{item.title}</b><span>{legacySections[key].label} · {agencyDay(item.dueAt, timeZone)}{item.done ? ' · Done' : ''}</span>
            {item.details && <small>{Object.entries(item.details).map(([name, value]) => `${name}: ${value}`).join(' · ')}</small>}
          </li>
        })}
      </ul>
    </details>}
  </div>
}
