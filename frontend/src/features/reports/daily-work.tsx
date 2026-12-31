import { useMemo, useState, type ReactNode } from 'react'
import { CalendarCheck2, CalendarDays, ChevronLeft, ChevronRight, ClipboardList, Download, ListChecks, NotebookPen, RefreshCw, TriangleAlert, UserCheck, UserX } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { cn } from '@/shared/lib/cn'
import { isAdminLevel } from '@/shared/model/role-labels'
import { downloadApiFile } from '@/shared/api/download'
import { Button, IconButton, Input, SearchInput, Select } from '@/shared/ui/primitives'
import { EmptyState } from '@/shared/ui/display'
import { SummaryCards } from '@/shared/ui/workspace'
import { DataTable, useTableView, type Column } from '@/shared/ui/table'
import { useReportData } from './report-api'
import { CLIENT_STATUS_COLUMNS } from './client-status-model'
import {
  CURRENT_LEAD_COLUMNS, CUSTOM_STATUSES, DAY_STATUSES, NO_WORK, NO_WORK_FILTERS, WORK_EXPORT_PATH, WORK_VIEWS, addTotals, countLine, currentStatuses, customColumnNames,
  dateText, defaultWorkRange, filterCurrent, filterCustom, filterDays, isWorkRange, monthWorkRange, noWorkDates, rangeText, shiftWorkMonth, shows,
  weekday, workExportBody, workFileName, workReportPath, type CurrentRow, type CustomRow, type DayRow, type WorkFilters, type WorkPerson, type WorkRange,
  type WorkReportResult, type WorkView,
} from './daily-work-model'
import '@/styles/report-mgmt-tabs.css'
import '@/styles/client-status.css'
import '@/styles/monthly-statement.css'

const NO_CURRENT: CurrentRow[] = []
const NO_CUSTOM: CustomRow[] = []
const NO_PEOPLE: WorkPerson[] = []
const NO_DAYS: DayRow[] = []
const TOPICS = ['reports', 'tasks', 'remarks', 'candidates', 'applications', 'orders', 'companies', 'designations', 'reference_agencies', 'users'] as const

/**
 * The Current process table: Employee and Last work, then the Task report's own columns (client-status-model CLIENT_STATUS_COLUMNS: DOC,
 * Client, Candidate, Passport, Job title, Agency, Status, Remarks), the candidate's name in bold like there. Columns with few distinct values
 * get the table's header filter; shares of the table's width (fixed layout) keep every column on the screen with whole words.
 */
const CURRENT_FILTERED = new Set<string>(['employee', 'lastWork', 'doc', 'client', 'position', 'ref', 'status'])
const CURRENT_WIDTHS: Record<string, string> = {
  employee: '9%', lastWork: '8.5%', doc: '8%', client: '11%', name: '12%', passportNo: '9%', position: '10%', ref: '9.5%', status: '11%', remarks: '12%',
}
const CURRENT_COLUMNS: Column<CurrentRow>[] = [...CURRENT_LEAD_COLUMNS, ...CLIENT_STATUS_COLUMNS].map(({ key, label }) => {
  const field = key as keyof CurrentRow
  return {
    key: field, header: label, sortable: true, filterable: CURRENT_FILTERED.has(field), width: CURRENT_WIDTHS[field],
    // Last work sorts by the day (the cell shows "01 Dec 2026"); every other column by its words.
    value: field === 'lastWork' ? (row: CurrentRow) => row.lastAt : (row: CurrentRow) => String(row[field] ?? ''),
    ...(field === 'lastWork' ? { exportValue: (row: CurrentRow) => dateText(row.lastWork), render: (row: CurrentRow) => <span className="wr-date">{dateText(row.lastWork)}</span> } : {}),
    ...(field === 'name' ? { render: (row: CurrentRow) => <strong className="cs-name">{row.name}</strong> } : {}),
    ...(field === 'remarks' ? { align: 'text' as const } : {}),
  }
})

/** Day by day: a row per employee and day, in date order; "No work" in amber so the dates someone did not work stand out. */
const DAY_COLUMNS: Column<DayRow>[] = [
  { key: 'date', header: 'Date', sortable: true, filterable: true, width: '15%', value: row => row.date, exportValue: row => dateText(row.date),
    render: row => <span className="wr-date">{dateText(row.date)}</span> },
  { key: 'day', header: 'Day', sortable: true, filterable: true, width: '9%', value: row => weekday(row.date) },
  { key: 'employee', header: 'Employee', sortable: true, filterable: true, width: '21%', value: row => row.employee },
  { key: 'workedOn', header: 'Worked on', sortable: true, filterable: true, width: '24%', value: row => row.workedOn,
    render: row => <span className={cn('wr-status', row.workedOn === NO_WORK ? 'is-pending' : row.workedOn === 'Off' ? undefined : 'is-done')}>{row.workedOn}</span> },
  { key: 'tasks', header: 'Current process', sortable: true, width: '11%', value: row => row.tasks, render: row => row.tasks || '—' },
  { key: 'custom', header: 'Custom report', sortable: true, width: '14%', value: row => row.custom, render: row => row.custom || '—' },
]

const ONE_DAY_WIDTHS: Record<string, string> = { date: '21%', day: '13%', workedOn: '29%', tasks: '15%', custom: '16%' }

/** The Custom report table's first columns; each page's own columns follow. */
const CUSTOM_LEAD: Column<CustomRow>[] = [
  { key: 'date', header: 'Date', sortable: true, filterable: true, width: '9%', value: row => row.at, exportValue: row => dateText(row.date),
    render: row => <span className="wr-date">{dateText(row.date)}</span> },
  { key: 'employee', header: 'Employee', sortable: true, filterable: true, width: '10%', value: row => row.employee },
  { key: 'status', header: 'Status', sortable: true, filterable: true, width: '9%', value: row => row.status,
    render: row => <span className={cn('wr-status', row.status === 'Completed' ? 'is-done' : 'is-pending')}>{row.status}</span> },
]

interface Props {
  /** The agency's day: the default period ends here and no later day can be chosen. */
  today: string
  /** The statement's view switcher (Attendance and pay | Work report). */
  switcher: ReactNode
}

/**
 * Monthly statement > Work report, two tables read like the Task report (S.No, sortable headings with their own filters, 100 rows a page):
 * "Current process", the candidates each employee worked on in the dates that are in Current process now (one row per employee and
 * candidate, the Task report's columns; declined, rejected and stopped candidates never show), and "Custom report", the entries of the
 * dates with their own columns, then "Day by day", a row per employee and day in date order with what the day was (the dates someone
 * did not work are its "No work" rows). Above them the filters (From / To dates with month arrows, Employee, Show, Status, Search), a count line,
 * and one Excel file with a sheet per table listed.
 */
export function DailyWorkReport({ today, switcher }: Props) {
  const store = useStore()
  const admin = isAdminLevel(store.me.role)
  const [range, setRange] = useState<WorkRange>(() => defaultWorkRange(today))
  const [draft, setDraft] = useState<WorkRange>(range)
  const [filters, setFilters] = useState<WorkFilters>(NO_WORK_FILTERS)
  const [exporting, setExporting] = useState(false)
  const { data, error, refresh, refreshing } = useReportData<WorkReportResult>(
    isWorkRange(range) ? workReportPath(range) : null, store.me.id, '', TOPICS)

  const people = data?.people ?? NO_PEOPLE
  const allCurrent = data?.current ?? NO_CURRENT
  const allCustom = data?.custom ?? NO_CUSTOM
  const allDays = data?.daily ?? NO_DAYS
  const showDays = shows(filters, 'days')
  const days = useMemo(() => showDays ? filterDays(allDays, filters) : NO_DAYS, [allDays, filters, showDays])
  const daysView = useTableView(days)
  const showCurrent = shows(filters, 'current')
  const showCustom = shows(filters, 'custom')
  const current = useMemo(() => showCurrent ? filterCurrent(allCurrent, filters) : NO_CURRENT, [allCurrent, filters, showCurrent])
  const custom = useMemo(() => showCustom ? filterCustom(allCustom, filters) : NO_CUSTOM, [allCustom, filters, showCustom])
  const currentView = useTableView(current)
  const customView = useTableView(custom)
  const statuses = useMemo(() => currentStatuses(allCurrent), [allCurrent])
  const loading = !data && !error
  const choose = (patch: Partial<WorkFilters>) => setFilters(previous => ({ ...previous, ...patch }))

  const apply = (next: WorkRange) => {
    const capped = { from: next.from, to: today && next.to > today ? today : next.to }
    if (!isWorkRange(capped)) return
    setDraft(capped)
    setRange(capped)
  }
  const month = (delta: number) => {
    const next = shiftWorkMonth(range, delta)
    if (today && `${next}-01` > today) return
    apply(monthWorkRange(next, today))
  }
  const draftOk = isWorkRange(draft)
  const atThisMonth = !!today && shiftWorkMonth(range, 1) > today.slice(0, 7)

  const picked = filters.userId ? people.filter(person => person.userId === filters.userId) : people
  const totals = data ? addTotals(picked) : null
  const many = !filters.userId && people.length > 1
  const cards = [
    { label: 'Days on Tasks', value: totals ? totals.taskDays : '–', icon: ListChecks, tone: 'blue' as const, title: many ? 'Days with Tasks work, added up over the employees listed' : 'Days with Tasks work (alone or with the Custom report)' },
    { label: 'Days on Custom report', value: totals ? totals.customDays : '–', icon: NotebookPen, tone: 'violet' as const, title: 'Days with Custom report entries (alone or with Tasks)' },
    { label: 'Both', value: totals ? totals.bothDays : '–', icon: CalendarCheck2, tone: 'green' as const, title: 'Days with both Tasks and Custom report work' },
    { label: 'No work days', value: totals ? totals.noWorkDays : '–', icon: UserX, tone: totals && totals.noWorkDays > 0 ? 'amber' as const : 'green' as const, title: 'Working days (not off) with neither Tasks nor Custom report work' },
  ]

  // One person's list needs no Employee column (a recruiter, or one employee picked).
  const oneName = !(admin && !filters.userId)
  const currentColumns = useMemo(() => oneName ? CURRENT_COLUMNS.filter(column => column.key !== 'employee') : CURRENT_COLUMNS, [oneName])
  // One person's days have no Employee column: the other columns share its room, so S.No stays narrow.
  const dayColumns = useMemo(() => oneName
    ? DAY_COLUMNS.filter(column => column.key !== 'employee').map(column => ({ ...column, width: ONE_DAY_WIDTHS[column.key] ?? column.width }))
    : DAY_COLUMNS, [oneName])
  const missed = useMemo(() => noWorkDates(days), [days])
  const customColumns = useMemo(() => {
    const own: Column<CustomRow>[] = customColumnNames(custom).map(name => ({
      key: `field:${name}`, header: name, sortable: true, filterable: true,
      value: (row: CustomRow) => row.fields?.[name] ?? '',
      render: (row: CustomRow) => row.fields?.[name] || '—',
    }))
    return [...(oneName ? CUSTOM_LEAD.filter(column => column.key !== 'employee') : CUSTOM_LEAD), ...own]
  }, [oneName, custom])
  const narrowed = !!(filters.userId || filters.view || filters.status || filters.q.trim())
  const exportFile = async () => {
    setExporting(true)
    try { await downloadApiFile(WORK_EXPORT_PATH, workFileName(range), 90_000, workExportBody(range, filters, currentView.rows(), customView.rows(), daysView.rows())) }
    catch (failure) { store.notify(failure instanceof Error && failure.message ? failure.message : 'The Excel file could not be created. Please try again.', 'warn') }
    finally { setExporting(false) }
  }
  const title = `Work report, ${rangeText(range)}`
  const pageKey = `${range.from}:${range.to}:${filters.userId}:${filters.view}:${filters.status}:${filters.q}`
  const clear = narrowed ? <Button size="sm" onClick={() => setFilters(NO_WORK_FILTERS)}>Clear filters</Button> : undefined
  const noun = (count: number) => count === 1 ? 'candidate' : 'candidates'

  return <div className="rm cs wr">
    <div className="rm-cards"><SummaryCards items={cards} /></div>

    <section className="rm-panel cs-panel" aria-label="Work report" aria-busy={loading || refreshing || undefined}>
      <div className="rm-head">
        <div><h2><ClipboardList size={16} aria-hidden="true" /> {title}{data && !data.monthComplete && ' (provisional)'}</h2></div>
        {switcher}
      </div>
      <div className="rm-filters cs-filters wr-filters" role="group" aria-label="Work report filters">
        <form className="wr-period" aria-label="Period" onSubmit={(event) => { event.preventDefault(); apply(draft) }}>
          <IconButton label="Previous month" onClick={() => month(-1)}><ChevronLeft size={16} /></IconButton>
          <label className="rm-filter"><span>From date</span>
            <Input type="date" aria-label="From date" required min="2000-01-01" max={draft.to || today || undefined} value={draft.from}
              onChange={event => { const next = { ...draft, from: event.target.value }; setDraft(next); if (isWorkRange(next)) apply(next) }} />
          </label>
          <label className="rm-filter"><span>To date</span>
            <Input type="date" aria-label="To date" required min={draft.from || undefined} max={today || undefined} value={draft.to}
              onChange={event => { const next = { ...draft, to: event.target.value }; setDraft(next); if (isWorkRange(next)) apply(next) }} />
          </label>
          <IconButton label="Next month" disabled={atThisMonth} onClick={() => month(1)}><ChevronRight size={16} /></IconButton>
          {!draftOk && <span className="wr-range-note" role="alert">Choose a From date on or before the To date (up to a year).</span>}
        </form>
        {admin && <label className="rm-filter">
          <span>Employee</span>
          <Select compact aria-label="Employee" value={filters.userId} onChange={event => choose({ userId: event.target.value })}>
            <option value="">All employees</option>
            {people.map(person => <option key={person.userId} value={person.userId}>{person.name}</option>)}
          </Select>
        </label>}
        <label className="rm-filter">
          <span>Show</span>
          <Select compact aria-label="Show" value={filters.view} onChange={event => choose({ view: event.target.value as WorkView, status: '' })}>
            {WORK_VIEWS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </label>
        <label className="rm-filter">
          <span>Status</span>
          <Select compact aria-label="Status" value={filters.status} onChange={event => choose({ status: event.target.value })}
            title="A Current process candidate's status, a Custom report entry's Completed / Pending, or a kind of day">
            <option value="">All statuses</option>
            {filters.view !== 'custom' && filters.view !== 'days' && statuses.length > 0 && <optgroup label="Current process">
              {statuses.map(status => <option key={status} value={status}>{status}</option>)}
            </optgroup>}
            {filters.view !== 'current' && filters.view !== 'days' && <optgroup label="Custom report">
              {CUSTOM_STATUSES.map(status => <option key={status} value={status}>{status}</option>)}
            </optgroup>}
            {(!filters.view || filters.view === 'days') && <optgroup label="Day by day">
              {DAY_STATUSES.map(choice => <option key={choice.label} value={choice.label}>{choice.label}</option>)}
            </optgroup>}
          </Select>
        </label>
        <label className="rm-filter rm-filter-wide">
          <span>Search</span>
          <SearchInput value={filters.q} onChange={q => choose({ q })} placeholder="Candidate, passport, client, remarks" />
        </label>
        <div className="rm-filters-end">
          {narrowed && <Button size="sm" variant="ghost" onClick={() => setFilters(NO_WORK_FILTERS)}>Clear filters</Button>}
          <Button size="sm" icon={<RefreshCw size={14} className={refreshing ? 'rm-spin' : undefined} />} disabled={refreshing} onClick={refresh}>{refreshing ? 'Refreshing' : 'Refresh'}</Button>
          <Button size="sm" variant="secondary" icon={<Download aria-hidden="true" />} disabled={exporting || !data || !(current.length || custom.length || days.length)} aria-busy={exporting || undefined}
            onClick={() => void exportFile()} title="Download the tables listed (these filters, this order) as an Excel file">{exporting ? 'Preparing Excel…' : 'Excel'}</Button>
        </div>
      </div>

      {error && <div role="alert" className="rm-alert cs-alert"><span><TriangleAlert size={15} aria-hidden="true" />{error}</span><button type="button" onClick={refresh}>Try again</button></div>}
      {data && <div className="rm-foot" aria-live="polite"><span>{countLine(current, custom)}</span></div>}

      {showCurrent && <section className="wr-section" aria-label="Current process">
        <h3 className="wr-section-head"><UserCheck size={15} aria-hidden="true" /> Current process ({current.length.toLocaleString('en-IN')} {noun(current.length)})</h3>
        <div className="cs-table">
          <DataTable compact gridLines sticky maxHeight="72vh" pageSize={100} paginationPosition="top" loading={loading} rows={current} columns={currentColumns}
            rowKey={row => row.id} onView={currentView.onView} resetPageKey={pageKey}
            empty={<EmptyState icon={<UserCheck size={20} strokeWidth={1.6} />} title={narrowed ? 'No candidates match these filters' : 'No Current process candidates worked on in these dates'}
              description={narrowed ? 'Clear a filter to see more.' : 'Candidates in Tasks › Current process with a stage completed, a remark or added in these dates appear here.'}
              action={clear} />} />
        </div>
      </section>}

      {showCustom && <section className="wr-section" aria-label="Custom report">
        <h3 className="wr-section-head"><NotebookPen size={15} aria-hidden="true" /> Custom report ({custom.length.toLocaleString('en-IN')} {custom.length === 1 ? 'entry' : 'entries'})</h3>
        <div className="cs-table">
          <DataTable compact gridLines sticky maxHeight="72vh" pageSize={100} paginationPosition="top" loading={loading} rows={custom} columns={customColumns}
            rowKey={row => row.id} onView={customView.onView} resetPageKey={pageKey}
            empty={<EmptyState icon={<NotebookPen size={20} strokeWidth={1.6} />} title={narrowed ? 'No entries match these filters' : 'No Custom report entries in these dates'}
              description={narrowed ? 'Clear a filter to see more.' : 'Entries written in Custom Reports appear here.'}
              action={clear} />} />
        </div>
      </section>}

      {showDays && <section className="wr-section" aria-label="Day by day">
        <h3 className="wr-section-head"><CalendarDays size={15} aria-hidden="true" /> Day by day
          {oneName && data && <span className={cn('wr-status', missed.length ? 'is-pending' : 'is-done')}>
            {missed.length ? ` · No work on ${missed.join(', ')}` : ' · No missed working day'}</span>}
        </h3>
        <div className="cs-table">
          <DataTable compact gridLines sticky maxHeight="72vh" pageSize={100} paginationPosition="top" loading={loading} rows={days} columns={dayColumns}
            rowKey={row => row.id} onView={daysView.onView} resetPageKey={pageKey}
            empty={<EmptyState icon={<CalendarDays size={20} strokeWidth={1.6} />} title={narrowed ? 'No days match these filters' : 'No days in these dates'}
              description={narrowed ? 'Clear a filter to see more.' : 'Each working day of the dates appears here, with what was done.'} action={clear} />} />
        </div>
      </section>}
    </section>
  </div>
}
