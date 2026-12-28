import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { CalendarCheck2, ClipboardList, FileSpreadsheet, ListChecks, Loader2, NotebookPen, RefreshCw, TriangleAlert, UserX, X } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { cn } from '@/shared/lib/cn'
import { downloadApiFile } from '@/shared/api/download'
import { Button, Select } from '@/shared/ui/primitives'
import { SerialCell, SerialCol, SerialHead } from '@/shared/ui/table-serial'
import { SummaryCards } from '@/shared/ui/workspace'
import { useReportData } from './report-api'
import {
  ALL_PEOPLE, FIGURE_COLUMNS, GROUP_SPAN, WORKED_ON_LABEL, addCounts, dailyWorkExportPath, dailyWorkFileName, dailyWorkPath, dateText, dayCounts, dayLabel,
  daysByDate, everyoneTotals, figure, figureItems, figureTooltip, moreText, personCounts, pickedPerson, timeText, weekdayText, workedOn,
  type DailyWorkCounts, type DailyWorkDay, type DailyWorkPerson, type DailyWorkResult, type FigureColumn, type WorkedOn,
} from './daily-work-model'
import '@/styles/report-mgmt-tabs.css'
import '@/styles/monthly-statement.css'

const NO_PEOPLE: DailyWorkPerson[] = []

interface Props {
  month: string
  range: { from: string; to: string } | null
  /** The period in words ("December 2026", or "2026-12-01 to 2026-12-10"). */
  title: string
  /** The agency's day: later days are not judged. */
  today: string
  /** The statement's view switcher and its month / date-range controls, shared with Attendance and pay. */
  switcher: ReactNode
  period: ReactNode
}

/** Monthly statement > Daily work: what each person worked on, day by day (Tasks, Custom report, both or nothing), apart from attendance. */
export function DailyWorkReport({ month, range, title, today, switcher, period }: Props) {
  const store = useStore()
  const notify = store.notify
  const { data, error, refresh, refreshing } = useReportData<DailyWorkResult>(dailyWorkPath(month, range), store.me.id, '', ['reports', 'tasks'])
  const [pick, setPick] = useState('')
  const [exporting, setExporting] = useState(false)

  const people = data?.people ?? NO_PEOPLE
  const person = pickedPerson(people, pick)
  const overview = pick === ALL_PEOPLE
  const judgeDay = data?.asOf && /^\d{4}-\d{2}-\d{2}/.test(data.asOf) ? data.asOf.slice(0, 10) : today
  const zone = data?.timezone || store.agencyTimezone || 'Asia/Kolkata'
  const loading = !data && !error

  const totals = person?.totals
  const cards = [
    { label: 'Days on Tasks', value: totals ? totals.taskDays : '–', icon: ListChecks, tone: 'blue' as const, title: 'Days with Tasks work (alone or with the Custom report)' },
    { label: 'Days on Custom report', value: totals ? totals.customDays : '–', icon: NotebookPen, tone: 'violet' as const, title: 'Days with Custom report entries (alone or with Tasks)' },
    { label: 'Both', value: totals ? totals.bothDays : '–', icon: CalendarCheck2, tone: 'green' as const, title: 'Days with both Tasks and Custom report work' },
    { label: 'No work days', value: totals ? totals.noWorkDays : '–', icon: UserX, tone: totals && totals.noWorkDays > 0 ? 'amber' as const : 'green' as const, title: 'Working days (not off) with neither Tasks nor Custom report work' },
  ]

  const exportFile = async () => {
    setExporting(true)
    try { await downloadApiFile(dailyWorkExportPath(month, range), dailyWorkFileName(month, range)) }
    catch (failure) { notify(failure instanceof Error ? failure.message : 'The file could not be created. Please try again.', 'warn') }
    finally { setExporting(false) }
  }

  const heading = overview ? 'All employees' : person?.name ?? ''

  return <div className="rm ms dwk">
    {!overview && <div className="rm-cards"><SummaryCards items={cards} /></div>}

    <section className="rm-panel" aria-label="Daily work" aria-busy={loading || refreshing || undefined}>
      <div className="rm-head">
        <div>
          <h2><ClipboardList size={16} aria-hidden="true" /> Daily work, {title}{heading && `, ${heading}`}{data && !data.monthComplete && ' (provisional)'}</h2>
        </div>
        {switcher}
      </div>
      <div className="rm-filters" role="group" aria-label="Daily work period and employee">
        {period}
        <div className="rm-filter rm-filter-wide"><span id="dwk-person-label">Employee</span>
          <Select compact aria-labelledby="dwk-person-label" value={overview ? ALL_PEOPLE : person?.userId ?? ''} disabled={!people.length} onChange={event => setPick(event.target.value)}>
            {people.map(entry => <option key={entry.userId} value={entry.userId}>{entry.name}</option>)}
            {people.length > 0 && <option value={ALL_PEOPLE}>All employees</option>}
          </Select>
        </div>
        <div className="rm-filters-end">
          <Button disabled={refreshing} icon={<RefreshCw size={16} className={refreshing ? 'rm-spin' : ''} />} onClick={refresh}>{refreshing ? 'Refreshing' : 'Refresh'}</Button>
          <Button variant="secondary" disabled={exporting || loading || !people.length} icon={exporting ? <Loader2 size={16} className="rm-spin" /> : <FileSpreadsheet size={16} />} onClick={() => void exportFile()}
            title={`Download what everyone worked on, day by day, for ${title} as an Excel file`}>{exporting ? 'Preparing Excel…' : 'Export Excel'}</Button>
        </div>
      </div>

      {loading ? <div className="rm-state"><p role="status">Loading the daily work…</p></div>
        : error && !data ? <div className="rm-state"><TriangleAlert size={22} aria-hidden="true" /><p role="alert" className="rm-state-title">{error}</p><p>It will try again by itself, or press Refresh.</p></div>
          : !people.length || !data ? <div className="rm-state" role="status"><p className="rm-state-title">No employees to list</p></div>
            : overview ? <Overview data={data} onPick={setPick} />
              : person && <PersonDays person={person} dates={data.days} today={judgeDay} zone={zone} />}
    </section>
  </div>
}

function WorkedBadge({ kind }: { kind: WorkedOn }) {
  return <span className={cn('dwk-badge', `is-${kind}`)}>{WORKED_ON_LABEL[kind]}</span>
}

/** The two heading rows every Daily work table shares: the group headings ("Tasks", "Custom report") over their figure columns. */
function FigureHeads({ lead, groupFirst, subFirst }: { lead: ReactNode; groupFirst?: ReactNode; subFirst?: ReactNode }) {
  return <thead>
    <tr className="dwk-head-groups">
      {lead}
      {groupFirst}
      <th scope="colgroup" colSpan={GROUP_SPAN.tasks} className="dwk-group dwk-group-start">Tasks</th>
      <th scope="colgroup" colSpan={GROUP_SPAN.custom} className="dwk-group dwk-group-start">Custom report</th>
    </tr>
    <tr className="dwk-head-cols">
      {subFirst}
      {FIGURE_COLUMNS.map((column) => <th key={column.key} scope="col" title={column.title} className={cn(column.key === 'taskTotal' && 'dwk-total-col', (column.key === 'custom' || column.key === 'calls') && 'dwk-group-start')}>{column.label}</th>)}
    </tr>
  </thead>
}

const figureClass = (column: FigureColumn) => cn('tnum dwk-fig-cell', column.key === 'taskTotal' && 'dwk-total-col', (column.key === 'custom' || column.key === 'calls') && 'dwk-group-start')

/** A plain figure (totals): zero muted. */
function Figure({ value }: { value: number }) {
  return <span className={cn('dwk-num', !value && 'is-zero')}>{value}</span>
}

interface Open { date: string; key: FigureColumn['key'] }

/** One person, a row per day like a spreadsheet: the date, the day, what it went on, one figure per column; a figure opens its list. */
function PersonDays({ person, dates, today, zone }: { person: DailyWorkPerson; dates: string[]; today: string; zone: string }) {
  const byDate = useMemo(() => daysByDate(person), [person])
  const list = dates.length ? dates : person.days.map(day => day.date)
  const [open, setOpen] = useState<Open | null>(null)
  const sum: DailyWorkCounts = person.counts ? personCounts(person) : addCounts(list.map((date) => dayCounts(byDate.get(date))))
  const worked = list.filter((date) => ['tasks', 'custom', 'both'].includes(workedOn(byDate.get(date), today))).length
  const span = 4 + FIGURE_COLUMNS.length
  return <div className="rm-scroll dwk-scroll" role="region" aria-label={`Daily work of ${person.name}, day by day`} tabIndex={0}>
    <table className="rm-table dwk-sheet dwk-days" aria-label={`Daily work of ${person.name}`}>
      <colgroup><SerialCol /><col className="dwk-col-date" /><col className="dwk-col-day" /><col className="dwk-col-kind" />{FIGURE_COLUMNS.map(column => <col key={column.key} className="dwk-col-fig" />)}</colgroup>
      <FigureHeads lead={<>
        <SerialHead rowSpan={2} />
        <th scope="col" rowSpan={2} className="is-left dwk-pin-2">Date</th>
        <th scope="col" rowSpan={2} className="dwk-day-head">Day</th>
        <th scope="col" rowSpan={2}>Worked on</th>
      </>} />
      <tbody>
        {list.map((date, index) => {
          const day = byDate.get(date)
          const kind = workedOn(day, today)
          const counts = dayCounts(day)
          const shown = open?.date === date ? FIGURE_COLUMNS.find((column) => column.key === open.key) : undefined
          return <Fragment key={date}>
            <tr className={cn(index % 2 === 1 && 'is-alt', (kind === 'off' || kind === 'future') && 'is-quiet', kind === 'none' && 'is-nowork', shown && 'is-picked')}>
              <SerialCell n={index + 1} />
              <th scope="row" className="is-left dwk-date dwk-pin-2">{dateText(date)}</th>
              <td data-label="Day" className="dwk-day">{weekdayText(date)}</td>
              <td data-label="Worked on"><WorkedBadge kind={kind} /></td>
              {FIGURE_COLUMNS.map((column) => {
                const value = figure(counts, column.key)
                const picked = shown?.key === column.key
                return <td key={column.key} className={figureClass(column)} data-label={column.label}>
                  {!value && today && date > today ? '' : value > 0
                    ? <button type="button" className={cn('dwk-fig', picked && 'is-open')} aria-expanded={picked} title={figureTooltip(day, column, zone)}
                      aria-label={`${column.label} on ${dayLabel(date)}: ${value}. Show the list`} onClick={() => setOpen(picked ? null : { date, key: column.key })}>{value}</button>
                    : <span className="dwk-num is-zero">0</span>}
                </td>
              })}
            </tr>
            {shown && <tr className="dwk-detail-row"><td colSpan={span}><FigureDetail day={day} column={shown} zone={zone} onClose={() => setOpen(null)} /></td></tr>}
          </Fragment>
        })}
      </tbody>
      <tfoot>
        <tr>
          <SerialCell />
          <th scope="row" className="is-left dwk-pin-2" colSpan={2}>Total</th>
          <td title="Days with Tasks or Custom report work">{worked} {worked === 1 ? 'day' : 'days'}</td>
          {FIGURE_COLUMNS.map((column) => <td key={column.key} className={figureClass(column)}><Figure value={figure(sum, column.key)} /></td>)}
        </tr>
      </tfoot>
    </table>
  </div>
}

/** The list behind one figure of a day, under its row: time, kind or status, text; and how many the list leaves out. */
function FigureDetail({ day, column, zone, onClose }: { day: DailyWorkDay | undefined; column: FigureColumn; zone: string; onClose: () => void }) {
  const { items, more } = figureItems(day, column.key)
  const count = figure(dayCounts(day), column.key)
  const tagged = column.key === 'taskTotal' || column.key === 'custom'
  return <div className="dwk-detail" role="group" aria-label={`${column.label}, ${day ? dayLabel(day.date) : ''}`}>
    <div className="dwk-detail-head">
      <strong>{day ? dayLabel(day.date) : ''} · {column.group === 'custom' ? 'Custom report' : 'Tasks'}: {column.label} <span className="tnum">({count})</span></strong>
      <button type="button" className="dwk-detail-close" onClick={onClose} aria-label="Close the list"><X size={14} aria-hidden="true" /></button>
    </div>
    <ol className="dwk-items">
      {items.map((item, at) => <li key={at}>
        <span className="dwk-time">{timeText(item.at, zone) || '–'}</span>
        {tagged && <span className={cn('dwk-tag', `is-${item.tone}`)}>{item.tag}</span>}
        <span className="dwk-text">{item.text}</span>
      </li>)}
      {more > 0 && <li className="dwk-more">{moreText(more)} (not listed here; every item is in the Excel file's Details column)</li>}
    </ol>
  </div>
}

/** Everyone at once, like the Attendance and pay table: a row per person with the period's days and figures; a name opens that person. */
function Overview({ data, onPick }: { data: DailyWorkResult; onPick: (userId: string) => void }) {
  const total = useMemo(() => everyoneTotals(data.people), [data.people])
  const dayColumns: Array<{ key: keyof DailyWorkPerson['totals']; label: string; title: string }> = [
    { key: 'taskDays', label: 'Tasks', title: 'Days with Tasks work (alone or with the Custom report)' },
    { key: 'customDays', label: 'Custom report', title: 'Days with Custom report entries (alone or with Tasks)' },
    { key: 'bothDays', label: 'Both', title: 'Days with both Tasks and Custom report work' },
    { key: 'noWorkDays', label: 'No work', title: 'Working days (not off) with neither Tasks nor Custom report work' },
  ]
  return <div className="rm-scroll dwk-scroll" role="region" aria-label="Daily work of all employees" tabIndex={0}>
    <table className="rm-table dwk-sheet dwk-all" aria-label={`Daily work of all employees, ${data.label}`}>
      <colgroup><SerialCol /><col className="dwk-col-who" /><col className="dwk-col-role" />{dayColumns.map(column => <col key={column.key} className="dwk-col-fig" />)}{FIGURE_COLUMNS.map(column => <col key={column.key} className="dwk-col-fig" />)}</colgroup>
      <FigureHeads lead={<>
        <SerialHead rowSpan={2} />
        <th scope="col" rowSpan={2} className="is-left dwk-pin-2">Employee</th>
        <th scope="col" rowSpan={2}>Role</th>
      </>} groupFirst={<th scope="colgroup" colSpan={dayColumns.length} className="dwk-group dwk-group-start">Days on</th>}
        subFirst={dayColumns.map(column => <th key={column.key} scope="col" title={column.title} className={cn(column.key === 'taskDays' && 'dwk-group-start')}>{column.label}</th>)} />
      <tbody>
        {data.people.map((person, index) => {
          const counts = personCounts(person)
          return <tr key={person.userId} className={cn(index % 2 === 1 && 'is-alt')}>
            <SerialCell n={index + 1} />
            <th scope="row" className="is-left dwk-pin-2"><button type="button" className="rm-who" onClick={() => onPick(person.userId)} title={`Show ${person.name} day by day`}>{person.name}</button></th>
            <td data-label="Role" className="dwk-role">{person.role}</td>
            {dayColumns.map(column => <td key={column.key} className={cn('tnum dwk-fig-cell', column.key === 'taskDays' && 'dwk-group-start', column.key === 'noWorkDays' && person.totals.noWorkDays > 0 && 'rm-warn')} data-label={column.label} title={column.title}>
              <Figure value={person.totals[column.key]} />
            </td>)}
            {FIGURE_COLUMNS.map(column => <td key={column.key} className={figureClass(column)} data-label={column.label}><Figure value={figure(counts, column.key)} /></td>)}
          </tr>
        })}
      </tbody>
      <tfoot>
        <tr>
          <SerialCell />
          <th scope="row" className="is-left dwk-pin-2" colSpan={2}>Total</th>
          {dayColumns.map(column => <td key={column.key} className={cn('tnum dwk-fig-cell', column.key === 'taskDays' && 'dwk-group-start')}><Figure value={total.days[column.key]} /></td>)}
          {FIGURE_COLUMNS.map(column => <td key={column.key} className={figureClass(column)}><Figure value={figure(total.counts, column.key)} /></td>)}
        </tr>
      </tfoot>
    </table>
  </div>
}
