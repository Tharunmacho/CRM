import { useMemo, useState } from 'react'
import { CalendarX2, ChevronLeft, ChevronRight, ClipboardList, Clock3, FileSpreadsheet, Loader2, RefreshCw, TriangleAlert, Users, Workflow } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { cn } from '@/shared/lib/cn'
import { downloadApiFile } from '@/shared/api/download'
import { Button, IconButton } from '@/shared/ui/primitives'
import { SerialCell, SerialCol, SerialHead } from '@/shared/ui/table-serial'
import { SummaryCards } from '@/shared/ui/workspace'
import { monthTitle } from '../attendance/format'
import { useAgencyToday } from '../daily-report/use-agency-today'
import { useReportData } from './report-api'
import {
  STATEMENT_VIEWS, columnsFor, daysText, defaultStatementMonth, isStatementMonth, shiftMonth, statementExportPath, statementFileName, statementPath, statementTotals,
  type StatementResult, type StatementView,
} from './monthly-statement-model'
import '@/styles/report-mgmt-tabs.css'
import '@/styles/monthly-statement.css'

const NO_PEOPLE: StatementResult['people'] = []

/**
 * Reports > Monthly statement, for the Admin and the MD: one line per employee for a calendar month, the sheet the salary is based on. Two views of the
 * same people: "Attendance and pay" (days present, late, absent, leave, hours, then the days to deduct and the payable days) and "Work done" (what each
 * person did in the month). "Export Excel" downloads the workbook with a Summary sheet (where the salary is typed and the amounts are worked out by
 * formulas) and one sheet per person. The month opens on the previous month during the first five days of a month, the current month after that.
 */
export function MonthlyStatementReport() {
  const store = useStore()
  const notify = store.notify
  const zone = store.agencyTimezone || 'Asia/Kolkata'
  const today = useAgencyToday(zone)
  const [month, setMonth] = useState(() => defaultStatementMonth(today))
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [range, setRange] = useState<{ from: string; to: string } | null>(null)
  const dates = range ? `&from_date=${range.from}&to_date=${range.to}` : ''
  const [view, setView] = useState<StatementView>('pay')
  const [exporting, setExporting] = useState(false)
  const { data, error, refresh, refreshing } = useReportData<StatementResult>(statementPath(month) + dates, store.me.id, '', ['reports', 'attendance', 'tasks'])

  const people = data?.people ?? NO_PEOPLE
  const columns = columnsFor(view)
  const totals = useMemo(() => statementTotals(people), [people])
  const title = range ? `${range.from} to ${range.to}` : monthTitle(month)
  const change = (value: string) => { if (isStatementMonth(value)) { setMonth(value); setRange(null); setFrom(''); setTo('') } }
  const loading = !data && !error

  const cards = [
    { label: 'Employees', value: data ? totals.people : '–', icon: Users, tone: 'blue' as const },
    { label: 'Days to deduct', value: data ? daysText(totals.daysToDeduct) : '–', icon: CalendarX2, tone: data && totals.daysToDeduct ? 'amber' as const : 'green' as const },
    { label: 'Late days', value: data ? totals.lateDays : '–', icon: Clock3, tone: data && totals.lateDays ? 'amber' as const : 'blue' as const },
    { label: 'Stages completed', value: data ? totals.stagesCompleted : '–', icon: Workflow, tone: 'violet' as const },
  ]

  const exportFile = async () => {
    setExporting(true)
    try { await downloadApiFile(statementExportPath(month) + dates, range ? `statement-${range.from}-to-${range.to}.xlsx` : statementFileName(month)) }
    catch (failure) { notify(failure instanceof Error ? failure.message : 'The file could not be created. Please try again.', 'warn') }
    finally { setExporting(false) }
  }

  const switcher = <div className="rm-tabs" role="tablist" aria-label="View">
    {STATEMENT_VIEWS.map((entry) => <button key={entry.key} type="button" role="tab" aria-selected={view === entry.key} className={cn('rm-tab', view === entry.key && 'is-on')} onClick={() => setView(entry.key)}>{entry.label}</button>)}
  </div>

  return <div className="rm ms">
    <div className="rm-cards"><SummaryCards items={cards} /></div>

    <section className="rm-panel" aria-label="Monthly statement" aria-busy={loading || refreshing || undefined}>
      <div className="rm-head">
        <div>
          <h2><ClipboardList size={16} aria-hidden="true" /> Monthly statement, {title}{data && !data.monthComplete && ' (provisional)'}</h2>
        </div>
        {switcher}
      </div>
      <div className="rm-filters" role="group" aria-label="Statement month">
        <div className="rm-filter" role="group" aria-labelledby="ms-month-label"><span id="ms-month-label">Month</span>
          <div className="rm-stepper">
            <IconButton label="Previous month" onClick={() => change(shiftMonth(month, -1))}><ChevronLeft size={16} /></IconButton>
            <input type="month" className="rm-month" aria-labelledby="ms-month-label" value={month} min="2000-01" max="2100-12" required onChange={(event) => change(event.target.value)} />
            <IconButton label="Next month" onClick={() => change(shiftMonth(month, 1))}><ChevronRight size={16} /></IconButton>
          </div>
        </div>
        <form className="rm-stepper" onSubmit={(event) => { event.preventDefault(); setRange({ from, to }) }}>
          <label>From date<input type="date" required min="2000-01-01" max={to || '2100-12-31'} value={from} onChange={event => setFrom(event.target.value)} /></label>
          <label>To date<input type="date" required min={from || '2000-01-01'} max="2100-12-31" value={to} onChange={event => setTo(event.target.value)} /></label>
          <Button type="submit">Apply</Button>
          {range && <Button type="button" onClick={() => change(month)}>Reset</Button>}
        </form>
        <div className="rm-filters-end">
          <Button disabled={refreshing} icon={<RefreshCw size={16} className={refreshing ? 'rm-spin' : ''} />} onClick={refresh}>{refreshing ? 'Refreshing' : 'Refresh'}</Button>
          <Button variant="secondary" disabled={exporting || loading || !people.length} icon={exporting ? <Loader2 size={16} className="rm-spin" /> : <FileSpreadsheet size={16} />} onClick={() => void exportFile()}
            title={`Download ${title} as an Excel file: a summary with the salary and payable columns, and a sheet for every person`}>{exporting ? 'Preparing Excel…' : 'Export Excel'}</Button>
        </div>
      </div>

      {loading ? <div className="rm-state"><p role="status">Loading the statement…</p></div>
        : error && !data ? <div className="rm-state"><TriangleAlert size={22} aria-hidden="true" /><p role="alert" className="rm-state-title">{error}</p><p>It will try again by itself, or press Refresh.</p></div>
          : !people.length ? <div className="rm-state" role="status"><p className="rm-state-title">No employees to list</p></div>
            : <div className="rm-scroll is-cards" role="region" aria-label="Monthly statement table" tabIndex={0}>
              <table className={cn('rm-table is-cards ms-table', view === 'work' && 'ms-work-table')} aria-label={`Monthly statement, ${title}, ${view === 'pay' ? 'attendance and pay' : 'work done'}`}>
                <colgroup><SerialCol /><col className="ms-col-name" />{columns.map((column) => <col key={column.key} style={view === 'pay' ? { width: `${column.width}px` } : undefined} />)}</colgroup>
                <thead><tr>
                  <SerialHead />
                  <th scope="col" className="is-left">Employee</th>
                  {columns.map((column) => <th key={column.key} scope="col" title={column.title}>{column.label}</th>)}
                </tr></thead>
                <tbody>
                  {people.map((person, index) => <tr key={person.userId} className={cn(index % 2 === 1 && 'is-alt')}>
                    <SerialCell n={index + 1} />
                    <th scope="row" className="is-left">
                      <span className="rm-who">{person.name}</span>
                    </th>
                    {columns.map((column) => <td key={column.key} data-label={column.label} className={cn('tnum', column.strong && 'ms-strong', column.warn?.(person) && 'rm-warn')} title={column.title}>{column.text(person)}</td>)}
                  </tr>)}
                </tbody>
              </table>
            </div>}

    </section>
  </div>
}
