import { useMemo, useState, type ReactNode } from 'react'
import { CalendarCheck2, ChevronLeft, ChevronRight, ClipboardList, Download, ListChecks, NotebookPen, RefreshCw, TriangleAlert, UserX } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { cn } from '@/shared/lib/cn'
import { isAdminLevel } from '@/shared/model/role-labels'
import { downloadApiFile } from '@/shared/api/download'
import { Button, IconButton, Input, SearchInput, Select } from '@/shared/ui/primitives'
import { EmptyState } from '@/shared/ui/display'
import { SummaryCards } from '@/shared/ui/workspace'
import { DataTable, useTableView, type Column } from '@/shared/ui/table'
import { useReportData } from './report-api'
import {
  customColumnNames,
  NO_WORK_FILTERS, WORK_COLUMNS, WORK_EXPORT_PATH, WORK_STATUSES, WORK_TYPES, addTotals, countLine, dateText, defaultWorkRange, filterWorkRows,
  isWorkRange, monthWorkRange, rangeText, shiftWorkMonth, workExportBody, workFileName, workReportPath,
  type WorkFilters, type WorkPerson, type WorkRange, type WorkRow,
} from './daily-work-model'
import '@/styles/report-mgmt-tabs.css'
import '@/styles/client-status.css'
import '@/styles/monthly-statement.css'

const NO_ROWS: WorkRow[] = []
const NO_PEOPLE: WorkPerson[] = []
const TOPICS = ['reports', 'tasks', 'remarks', 'candidates', 'applications'] as const

/** Columns with few distinct values get the table's own header filter; the long ones keep their room. */
const FILTERED = new Set<keyof WorkRow>(['date', 'employee', 'work', 'client', 'stage', 'status', 'jobTitle'])
// Shares of the table's width (fixed layout): every column fits the screen and words wrap only between words; the time sits under the date.
const WIDTHS: Partial<Record<keyof WorkRow, string>> = {
  date: '9%', employee: '8.5%', work: '10%', candidate: '11%', passport: '8.5%', jobTitle: '10%', client: '10%', stage: '10.5%', status: '8.5%', remarks: '14%',
}

const COLUMNS: Column<WorkRow>[] = WORK_COLUMNS.filter(({ key }) => key !== 'time').map(({ key, label }) => ({
  key, header: label, sortable: true, filterable: FILTERED.has(key),
  // Date sorts by the day and time (the cell shows "01 Dec 2026"); every other column by its words.
  value: key === 'date' ? (row: WorkRow) => `${row.date} ${row.time}` : (row: WorkRow) => String(row[key] ?? ''),
  ...(key === 'date' ? { exportValue: (row: WorkRow) => dateText(row.date), render: (row: WorkRow) => <span className="wr-date">{dateText(row.date)}</span> } : {}),
  ...(key === 'time' ? { render: (row: WorkRow) => <span className="tnum">{row.time}</span> } : {}),
  ...(key === 'work' ? { render: (row: WorkRow) => <span className={cn('wr-kind', row.group === 'custom' ? 'is-custom' : 'is-tasks')}>{row.work}</span> } : {}),
  ...(key === 'candidate' ? { render: (row: WorkRow) => row.candidate ? <strong className="cs-name">{row.candidate}</strong> : '—' } : {}),
  ...(key === 'status' ? { render: (row: WorkRow) => row.status
    ? <span className={cn('wr-status', row.group === 'custom' && (row.status === 'Completed' ? 'is-done' : 'is-pending'))}>{row.status}</span> : '—' } : {}),
  ...(key === 'remarks' ? { align: 'text' as const } : {}),
  ...(WIDTHS[key] ? { width: WIDTHS[key] } : {}),
}))

interface Props {
  /** The agency's day: the default period ends here and no later day can be chosen. */
  today: string
  /** The statement's view switcher (Attendance and pay | Work report). */
  switcher: ReactNode
}

/**
 * Monthly statement > Work report: every item of work of the chosen dates, Tasks (stages completed, remarks, candidates added) and the
 * Custom report merged in one list like the Task report table: S.No, sortable headings with their own filters, 100 rows a page, the
 * filters above it (From / To dates with month arrows, Employee, Work type, Status, Search), a count line, and the same rows in Excel.
 */
export function DailyWorkReport({ today, switcher }: Props) {
  const store = useStore()
  const admin = isAdminLevel(store.me.role)
  const [range, setRange] = useState<WorkRange>(() => defaultWorkRange(today))
  const [draft, setDraft] = useState<WorkRange>(range)
  const [filters, setFilters] = useState<WorkFilters>(NO_WORK_FILTERS)
  const [exporting, setExporting] = useState(false)
  const { data, error, refresh, refreshing } = useReportData<{ people: WorkPerson[]; rows: WorkRow[]; asOf: string; monthComplete: boolean }>(
    isWorkRange(range) ? workReportPath(range) : null, store.me.id, '', TOPICS)

  const people = data?.people ?? NO_PEOPLE
  const all = data?.rows ?? NO_ROWS
  const shown = useMemo(() => filterWorkRows(all, filters), [all, filters])
  const view = useTableView(shown)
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
  // A list of Custom report entries only shows their own columns (S.No, Date, Employee, Status, then each page's columns).
  const customOnly = shown.length > 0 && shown.every(row => row.group === 'custom')
  const columns = useMemo(() => {
    const oneName = !(admin && !filters.userId)
    if (!customOnly) return oneName ? COLUMNS.filter(column => column.key !== 'employee') : COLUMNS
    const base = COLUMNS.filter(column => ['date', 'status'].includes(column.key) || (column.key === 'employee' && !oneName))
    const own: Column<WorkRow>[] = customColumnNames(shown).map(name => ({
      key: `field:${name}`, header: name, sortable: true, filterable: true,
      value: (row: WorkRow) => row.fields?.[name] ?? '',
      render: (row: WorkRow) => row.fields?.[name] || '—',
    }))
    return [...base, ...own]
  }, [admin, filters.userId, customOnly, shown])
  const narrowed = !!(filters.userId || filters.kind || filters.status || filters.q.trim())
  const exportFile = async () => {
    setExporting(true)
    try { await downloadApiFile(WORK_EXPORT_PATH, workFileName(range), 90_000, workExportBody(range, filters, view.rows())) }
    catch (failure) { store.notify(failure instanceof Error && failure.message ? failure.message : 'The Excel file could not be created. Please try again.', 'warn') }
    finally { setExporting(false) }
  }
  const title = `Work report, ${rangeText(range)}`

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
          <span>Work type</span>
          <Select compact aria-label="Work type" value={filters.kind} onChange={event => choose({ kind: event.target.value })}>
            {WORK_TYPES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </label>
        <label className="rm-filter">
          <span>Status</span>
          <Select compact aria-label="Custom report status" value={filters.status} onChange={event => choose({ status: event.target.value })}
            title="Completed or pending Custom report entries">
            {WORK_STATUSES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </label>
        <label className="rm-filter rm-filter-wide">
          <span>Search</span>
          <SearchInput value={filters.q} onChange={q => choose({ q })} placeholder="Candidate, passport, client, remarks" />
        </label>
        <div className="rm-filters-end">
          {narrowed && <Button size="sm" variant="ghost" onClick={() => setFilters(NO_WORK_FILTERS)}>Clear filters</Button>}
          <Button size="sm" icon={<RefreshCw size={14} className={refreshing ? 'rm-spin' : undefined} />} disabled={refreshing} onClick={refresh}>{refreshing ? 'Refreshing' : 'Refresh'}</Button>
          <Button size="sm" variant="secondary" icon={<Download aria-hidden="true" />} disabled={exporting || !data || !shown.length} aria-busy={exporting || undefined}
            onClick={() => void exportFile()} title="Download the rows listed (these filters, this order) as an Excel file">{exporting ? 'Preparing Excel…' : 'Excel'}</Button>
        </div>
      </div>

      {error && <div role="alert" className="rm-alert cs-alert"><span><TriangleAlert size={15} aria-hidden="true" />{error}</span><button type="button" onClick={refresh}>Try again</button></div>}
      {data && <div className="rm-foot" aria-live="polite"><span>{countLine(shown)}{shown.length !== all.length && ` (of ${all.length.toLocaleString('en-IN')})`}</span></div>}
      <div className="cs-table">
        <DataTable compact gridLines sticky maxHeight="72vh" pageSize={100} paginationPosition="top" loading={loading} rows={shown} columns={columns}
          rowKey={row => row.id} onView={view.onView} resetPageKey={`${range.from}:${range.to}:${filters.userId}:${filters.kind}:${filters.status}:${filters.q}`}
          empty={<EmptyState icon={<ClipboardList size={20} strokeWidth={1.6} />} title={narrowed ? 'No work matches these filters' : 'No work in these dates'}
            description={narrowed ? 'Clear a filter to see more.' : 'Stages completed, remarks, candidates added and Custom report entries appear here.'}
            action={narrowed ? <Button size="sm" onClick={() => setFilters(NO_WORK_FILTERS)}>Clear filters</Button> : undefined} />} />
      </div>
    </section>
  </div>
}
