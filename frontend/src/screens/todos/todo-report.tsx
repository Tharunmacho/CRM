import { useEffect, useState, type CSSProperties } from 'react'
import { AlertCircle, ArrowLeft, FileSpreadsheet, Loader2, Printer, RefreshCw } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { downloadApiFile } from '@/shared/api/download'
import { useStore } from '@/shared/state/crm-store'
import { DatePicker } from '@/shared/ui/date-picker'
import { Button, Select } from '@/shared/ui/primitives'
import { SerialCell, SerialCol, SerialHead } from '@/shared/ui/table-serial'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { sheetApi, type Report } from './sheet-api'
import {
  REPORT_PRESETS, SECTIONS, SHOWS, dayText, periodText, presetRange, sectionLines, shownValue, stampTime, passesShow, type ReportPreset, type ShowFilter, type SheetColumn, type SheetLine, type Tally,
} from './sheet-model'

const FALLBACK_ZONE = 'Asia/Kolkata'
const rateBar = (value: number) => <span className="td-bar" role="img" aria-label={`${value}% completed`}><i style={{ width: `${value}%` }} /></span>

function Figures({ row, name, first, n }: { row: Tally; name: string; first: string; n: number }) {
  return <tr>
    <SerialCell n={n} />
    <th scope="row" data-label={first}>{name}{first === 'Employee' && row.total === 0 && <span className="td-noentries">No entries yet</span>}</th>
    <td className="is-num" data-label="Total">{row.total}</td>
    <td className="is-num" data-label="Completed">{row.completed}</td>
    <td className="is-num" data-label="Pending">{row.pending}</td>
    <td className="is-num" data-label="Carried over">{row.carried}</td>
    <td className={cn('is-num', row.overdue > 0 && 'is-late')} data-label="Overdue">{row.overdue}</td>
    <td data-label="Completion"><span className="td-team-rate">{rateBar(row.rate)}<b>{row.total ? `${row.rate}%` : '—'}</b></span></td>
  </tr>
}

const FigureHead = ({ first }: { first: string }) => <thead><tr>
  <SerialHead /><th scope="col">{first}</th><th scope="col" className="is-num">Total</th><th scope="col" className="is-num">Completed</th><th scope="col" className="is-num">Pending</th>
  <th scope="col" className="is-num">Carried over</th><th scope="col" className="is-num">Overdue</th><th scope="col">Completion</th>
</tr></thead>

function LineRow({ line, n, columns, timeZone, showPerson, showDate, earlier }: { line: SheetLine; n: number; columns: SheetColumn[]; timeZone: string; showPerson: boolean; showDate: boolean; earlier: boolean }) {
  const done = line.status === 'completed'
  const worked = line.completedAt && done
    ? `Completed by ${line.completedByName || 'someone'}, ${stampTime(line.completedAt, timeZone)}`
    : `${line.updatedByName || line.createdByName || 'Someone'}, ${stampTime(line.updatedAt, timeZone)}`
  return <tr className={cn(done && 'is-done', line.overdue && 'is-overdue')}>
    <SerialCell n={n} />
    {showPerson && <td data-label="Employee">{line.ownerName}</td>}
    {showDate && <td data-label="Date">{dayText(line.workDate, false)}{line.carried && <span className="td-carried is-inline">Carried</span>}</td>}
    {columns.map(column => <td key={column.id} className="is-text" data-label={column.name}>{shownValue(column, line.cells[column.id] ?? '') || '—'}</td>)}
    {earlier && <td className="is-text" data-label="Earlier entry">{Object.values(line.legacy ?? {}).filter(Boolean).join(' · ') || '—'}</td>}
    <td className="td-status-cell" data-label="Status">
      <span className={cn('td-pill', done ? 'is-completed' : line.overdue ? 'is-overdue' : 'is-pending')} title={line.overdue && !done ? 'Pending and overdue' : undefined}>{done ? 'Completed' : line.overdue ? 'Overdue' : 'Pending'}</span>
      <small className="td-worked">{worked}</small>
    </td>
  </tr>
}

/** The management report: pick a period and a person (or the whole team), read the figures, download the Excel file or print it. */
export function TodoReport({ onBack, show, onShow }: { onBack: () => void; show: ShowFilter; onShow: (show: ShowFilter) => void }) {
  const store = useStore()
  const timeZone = store.agencyTimezone || FALLBACK_ZONE
  const today = useAgencyToday(timeZone)
  const management = store.can('all_reports')
  const [preset, setPreset] = useState<ReportPreset>('today')
  const [custom, setCustom] = useState<{ from: string; to: string }>({ from: today, to: today })
  const [person, setPerson] = useState('all')
  const [data, setData] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [tick, setTick] = useState(0)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const range = preset === 'custom' ? custom : presetRange(preset, today)
  const who = management ? person : store.me.id

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    sheetApi.report(range.from, range.to, who, true, controller.signal)
      .then(report => { if (!controller.signal.aborted) setData(report) })
      .catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'The report could not be loaded.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [range.from, range.to, who, tick])

  useEffect(() => {
    document.body.classList.add('td-report-open')
    return () => document.body.classList.remove('td-report-open')
  }, [])

  async function exportFile() {
    setExporting(true)
    setExportError('')
    try {
      await downloadApiFile(sheetApi.exportPath(range.from, range.to, who),
        `daily-organizer-${range.from}${range.from === range.to ? '' : '-to-' + range.to}.xlsx`)
    } catch (failure) { setExportError(failure instanceof Error ? failure.message : 'The file could not be created.') }
    finally { setExporting(false) }
  }

  async function exportClient() {
    setExporting(true)
    setExportError('')
    try { await downloadApiFile(sheetApi.sheetsPath(range.from, range.to, who), `daily-organizer-sheets-${range.from}${range.from === range.to ? '' : '-to-' + range.to}.xlsx`) }
    catch (failure) { setExportError(failure instanceof Error ? failure.message : 'The file could not be created.') }
    finally { setExporting(false) }
  }

  const totals = data?.summary.totals
  const showPerson = !data || data.scope === 'team' || data.summary.byEmployee.length !== 1
  const showDate = range.from !== range.to
  const forText = data?.scope === 'person' && data.forName ? data.forName : 'Whole team'

  return <div className="td-report">
    <header className="td-head">
      <button type="button" className="td-back" onClick={onBack} aria-label="Back to the six boxes" title="Back (Esc)"><ArrowLeft size={20} aria-hidden="true" /></button>
      <h2>Report</h2>
    </header>
    <section className="td-report-bar" aria-label="Report period and person">
      <div className="td-seg2" role="group" aria-label="Report period">
        {REPORT_PRESETS.map(item => <button key={item.key} type="button" aria-pressed={preset === item.key} className={cn(preset === item.key && 'is-on')}
          onClick={() => setPreset(item.key)}>{item.label}</button>)}
        <button type="button" aria-pressed={preset === 'custom'} className={cn(preset === 'custom' && 'is-on')}
          onClick={() => { setCustom(range); setPreset('custom') }}>Custom range</button>
      </div>
      {preset === 'custom' && <div className="td-dates" role="group" aria-label="Custom range">
        <DatePicker compact aria-label="From" value={custom.from} max={custom.to} onChange={value => value && setCustom(previous => ({ ...previous, from: value }))} />
        <span aria-hidden="true">to</span>
        <DatePicker compact aria-label="To" value={custom.to} min={custom.from} onChange={value => value && setCustom(previous => ({ ...previous, to: value }))} />
      </div>}
      <div className="td-report-end">
        <label className="td-field"><span className="td-field-label">Status</span>
          <Select compact aria-label="Status" value={show} onChange={event => onShow(event.target.value as ShowFilter)}>
            {SHOWS.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </Select>
        </label>
        {management && data && <label className="td-field"><span className="td-field-label">Employee</span>
          <Select compact aria-label="Employee" value={person} onChange={event => setPerson(event.target.value)}>
            <option value="all">Whole team</option>
            {data.summary.byEmployee.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            {person !== 'all' && !data.summary.byEmployee.some(item => item.id === person) && <option value={person}>{data.forName ?? person}</option>}
          </Select>
        </label>}
        <Button size="sm" variant="primary" onClick={() => void exportClient()} disabled={exporting || !data}>
          <FileSpreadsheet size={15} aria-hidden="true" />Download Excel
        </Button>
        <Button size="sm" onClick={() => void exportFile()} disabled={exporting || !data}>
          {exporting ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <FileSpreadsheet size={15} aria-hidden="true" />}{exporting ? 'Preparing…' : 'Download report (Excel)'}
        </Button>
        <Button size="sm" onClick={() => window.print()} disabled={!data}><Printer size={15} aria-hidden="true" />Print / save as PDF</Button>
        <Button size="sm" onClick={() => setTick(value => value + 1)} disabled={loading}><RefreshCw size={15} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />Refresh</Button>
      </div>
    </section>

    {(error || exportError) && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{error || exportError}
      <button type="button" onClick={() => (error ? setTick(value => value + 1) : void exportFile())}>Try again</button></p>}

    <div className={cn('td-paper', loading && 'is-loading')} aria-busy={loading}>
      <header className="td-paper-head">
        <h2>Daily Management Organizer report</h2>
        <p>{periodText(range.from, range.to)} · {forText}</p>
        {data && <small className="td-print-only">Prepared {stampTime(data.generatedAt, timeZone)} · {data.period.days} {data.period.days === 1 ? 'day' : 'days'}</small>}
      </header>

      {totals && data && <>
        <section className="td-kpis td-kpis-report" aria-label="Report totals">
          {([['Total lines', totals.total], ['Completed', totals.completed], ['Pending', totals.pending], ['Carried over', totals.carried], ['Overdue', totals.overdue]] as const).map(([label, value]) =>
            <div key={label} className={cn('td-kpi', label === 'Overdue' && value > 0 && 'has-pending')}><span className="td-kpi-name">{label}</span><strong>{value}</strong></div>)}
          <div className="td-kpi is-total"><span className="td-kpi-name">Completion rate</span><strong>{totals.rate}%</strong>{rateBar(totals.rate)}</div>
        </section>

        <div className="td-report-grid">
          <section className="td-report-card" aria-label="By employee">
            <h3>By employee</h3>
            <div className="td-team-scroll" tabIndex={0}><table className="td-team-table td-fig"><FigureHead first="Employee" />
              <tbody>{[...data.summary.byEmployee].sort((a, b) => Number(b.total > 0) - Number(a.total > 0)).map((item, index) => <Figures key={item.id} row={item} name={item.name} first="Employee" n={index + 1} />)}</tbody></table></div>
          </section>
          <section className="td-report-card" aria-label="By section">
            <h3>By section</h3>
            <div className="td-team-scroll" tabIndex={0}><table className="td-team-table td-fig"><FigureHead first="Section" />
              <tbody>{data.summary.bySection.map((item, index) => <Figures key={item.key} row={item} name={item.label} first="Section" n={index + 1} />)}</tbody></table></div>
          </section>
        </div>

        <div className="td-stack td-report-stack">
          {SECTIONS.map((section, index) => {
            const lines = sectionLines(data.rows, section.key).filter(line => passesShow(line.status, show))
            const sums = data.summary.bySection.find(item => item.key === section.key)
            const mine = data.columns[section.key] ?? []
            const earlier = lines.some(line => !!line.legacy)
            const reportColumns = mine.length + Number(earlier) + Number(showPerson) + Number(showDate) + 2
            return <section className="td-sec" key={section.key} aria-labelledby={`tr-sec-${section.key}`}>
              <div className="td-section-band">
                <h3 id={`tr-sec-${section.key}`}><span className="td-section-number">{index + 1}</span>{section.label}</h3>
                <span className="td-section-count">{sums ? `${sums.pending} pending · ${sums.completed} completed` : ''}</span>
              </div>
              {lines.length === 0 ? <p className="td-none">{show === 'all' ? 'No entries in this period.' : `No ${show} entries in this period.`}</p> : <div className="td-table-wrap" tabIndex={0} role="region" aria-labelledby={`tr-sec-${section.key}`}>
                <table className="td-table td-report-table" style={{ '--td-report-min': `${reportColumns * 140}px` } as CSSProperties}>
                  <colgroup>
                    <SerialCol />{showPerson && <col className="td-rc-person" />}{showDate && <col className="td-rc-date" />}
                    {mine.map(column => <col key={column.id} className="td-rc-data" />)}{earlier && <col className="td-rc-data" />}<col className="td-rc-status" />
                  </colgroup>
                  <thead><tr>
                    <SerialHead />{showPerson && <th scope="col">Employee</th>}{showDate && <th scope="col">Date</th>}
                    {mine.map(column => <th scope="col" key={column.id}>{column.name}</th>)}{earlier && <th scope="col">Earlier entry</th>}
                    <th scope="col">Status</th>
                  </tr></thead>
                  <tbody>{lines.map((line, index) => <LineRow key={line.id} line={line} n={index + 1} columns={mine} timeZone={timeZone} showPerson={showPerson} showDate={showDate} earlier={earlier} />)}</tbody>
                </table>
              </div>}
            </section>
          })}
        </div>
      </>}
      {!data && loading && <p className="td-none" role="status">Loading the report…</p>}
    </div>
  </div>
}
