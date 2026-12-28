import { useMemo, useState, type ReactNode } from 'react'
import { CalendarCheck2, ClipboardList, FileSpreadsheet, ListChecks, Loader2, NotebookPen, RefreshCw, TriangleAlert, UserX } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { cn } from '@/shared/lib/cn'
import { downloadApiFile } from '@/shared/api/download'
import { Button, Select } from '@/shared/ui/primitives'
import { SERIAL_WIDTH, SerialCell, SerialCol, SerialHead } from '@/shared/ui/table-serial'
import { SummaryCards } from '@/shared/ui/workspace'
import { useReportData } from './report-api'
import {
  ALL_PEOPLE, CUSTOM_STATUS_LABEL, WORKED_ON_LABEL, WORKED_ON_LETTER, dailyWorkExportPath, dailyWorkFileName, dailyWorkPath, dayLabel, dayNumber,
  dayTooltip, daysByDate, moreText, pickedPerson, timeText, workedOn,
  type DailyWorkDay, type DailyWorkPerson, type DailyWorkResult,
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
            : overview ? <Overview data={data} today={judgeDay} onPick={setPick} />
              : person && <PersonDays person={person} dates={data.days} today={judgeDay} zone={zone} />}
    </section>
  </div>
}

function WorkedBadge({ day, today }: { day: DailyWorkDay | undefined; today: string }) {
  const kind = workedOn(day, today)
  return <span className={cn('dwk-badge', `is-${kind}`)}>{WORKED_ON_LABEL[kind]}</span>
}

/** One person, a row per day: the date, what the day went on, and the items themselves. */
function PersonDays({ person, dates, today, zone }: { person: DailyWorkPerson; dates: string[]; today: string; zone: string }) {
  const byDate = useMemo(() => daysByDate(person), [person])
  const list = dates.length ? dates : person.days.map(day => day.date)
  return <table className="rm-table dwk-days" aria-label={`Daily work of ${person.name}`}>
    <colgroup><SerialCol /><col className="dwk-col-date" /><col className="dwk-col-kind" /><col /><col /></colgroup>
    <thead><tr>
      <SerialHead />
      <th scope="col" className="is-left">Date</th>
      <th scope="col">Worked on</th>
      <th scope="col" className="is-left">Tasks</th>
      <th scope="col" className="is-left">Custom report</th>
    </tr></thead>
    <tbody>
      {list.map((date, index) => {
        const day = byDate.get(date)
        const kind = workedOn(day, today)
        return <tr key={date} className={cn(index % 2 === 1 && 'is-alt', (kind === 'off' || kind === 'future') && 'is-quiet')}>
          <SerialCell n={index + 1} />
          <th scope="row" className="is-left dwk-date">{dayLabel(date)}</th>
          <td data-label="Worked on"><WorkedBadge day={day} today={today} /></td>
          <td data-label="Tasks" className="is-left">
            {day && (day.tasks.length > 0 || day.tasksMore > 0) ? <ul className="dwk-items">
              {day.tasks.map((task, at) => <li key={at}>
                {timeText(task.at, zone) && <span className="dwk-time">{timeText(task.at, zone)}</span>}
                {task.kind && <span className="dwk-kind">{task.kind}</span>}
                <span className="dwk-text">{task.text}</span>
              </li>)}
              {day.tasksMore > 0 && <li className="dwk-more">{moreText(day.tasksMore)}</li>}
            </ul> : <span className="dwk-none">—</span>}
          </td>
          <td data-label="Custom report" className="is-left">
            {day && (day.custom.length > 0 || day.customMore > 0) ? <ul className="dwk-items">
              {day.custom.map((entry, at) => <li key={at}>
                {timeText(entry.at, zone) && <span className="dwk-time">{timeText(entry.at, zone)}</span>}
                <span className={cn('dwk-status', `is-${entry.status}`)}>{CUSTOM_STATUS_LABEL[entry.status] ?? entry.status}</span>
                <span className="dwk-text">{entry.text}</span>
              </li>)}
              {day.customMore > 0 && <li className="dwk-more">{moreText(day.customMore)}</li>}
            </ul> : <span className="dwk-none">—</span>}
          </td>
        </tr>
      })}
    </tbody>
  </table>
}

/** Everyone at once: a row per person, a small letter per day (T, C, T+C, –, off) with the items in its tooltip, and the four totals. */
function Overview({ data, today, onPick }: { data: DailyWorkResult; today: string; onPick: (userId: string) => void }) {
  const days = data.days
  return <div className="rm-scroll dwk-scroll" role="region" aria-label="Daily work of all employees" tabIndex={0}>
    <table className="rm-table dwk-grid" aria-label={`Daily work of all employees, ${data.label}`} style={{ minWidth: `${SERIAL_WIDTH + 160 + days.length * 34 + 4 * 58}px` }}>
      <colgroup><SerialCol /><col className="dwk-col-who" />{days.map(date => <col key={date} className="dwk-col-day" />)}{[0, 1, 2, 3].map(n => <col key={n} className="dwk-col-total" />)}</colgroup>
      <thead><tr>
        <SerialHead />
        <th scope="col" className="is-left">Employee</th>
        {days.map(date => <th key={date} scope="col" title={dayLabel(date)}>{dayNumber(date)}</th>)}
        <th scope="col" title="Days with Tasks work">Tasks</th>
        <th scope="col" title="Days with Custom report entries">Custom</th>
        <th scope="col" title="Days with both">Both</th>
        <th scope="col" title="Working days with no work">No work</th>
      </tr></thead>
      <tbody>
        {data.people.map((person, index) => {
          const byDate = daysByDate(person)
          return <tr key={person.userId} className={cn(index % 2 === 1 && 'is-alt')}>
            <SerialCell n={index + 1} />
            <th scope="row" className="is-left"><button type="button" className="rm-who" onClick={() => onPick(person.userId)} title={`Show ${person.name} day by day`}>{person.name}</button></th>
            {days.map(date => {
              const day = byDate.get(date)
              const kind = workedOn(day, today)
              const tip = dayTooltip(day, date, today)
              return <td key={date} title={tip} aria-label={tip}><span className={cn('dwk-letter', `is-${kind}`)}>{WORKED_ON_LETTER[kind]}</span></td>
            })}
            <td className="tnum">{person.totals.taskDays}</td>
            <td className="tnum">{person.totals.customDays}</td>
            <td className="tnum">{person.totals.bothDays}</td>
            <td className={cn('tnum', person.totals.noWorkDays > 0 && 'rm-warn')}>{person.totals.noWorkDays}</td>
          </tr>
        })}
      </tbody>
    </table>
  </div>
}
