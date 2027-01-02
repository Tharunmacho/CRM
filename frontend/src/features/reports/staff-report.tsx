import { useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { BadgeCheck, ChevronLeft, ChevronRight, Download, FileCheck2, Plane, RefreshCw, TriangleAlert, UserSearch, Users } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { isAdminLevel } from '@/shared/model/role-labels'
import { downloadApiFile } from '@/shared/api/download'
import { Button, IconButton, Input, Select } from '@/shared/ui/primitives'
import { EmptyState } from '@/shared/ui/display'
import { Sheet } from '@/shared/ui/overlay'
import { SummaryCards } from '@/shared/ui/workspace'
import { DataTable, useTableView, type Column } from '@/shared/ui/table'
import { useReportData } from './report-api'
import { defaultStatementMonth } from './monthly-statement-model'
import { dateText, isWorkRange, monthWorkRange, rangeText, shiftWorkMonth, type WorkRange } from './daily-work-model'
import {
  STAFF_EXPORT_PATH, figureOf, pickTitle, pickedRows, staffExportBody, staffFileName, staffReportPath,
  type StaffPerson, type StaffPick, type StaffReportResult, type StaffRow, type StaffStage,
} from './staff-report-model'
import '@/styles/report-mgmt-tabs.css'
import '@/styles/client-status.css'
import '@/styles/monthly-statement.css'

/** A heading of the Employees table: whole words, wrapping only between words, every one centred the same way (no sort arrows). */
const Heading = ({ children }: { children: string }) => <span className="stf-th">{children}</span>

const NO_PEOPLE: StaffPerson[] = []
const NO_ROWS: StaffRow[] = []
const NO_STAGES: StaffStage[] = []
const TOPICS = ['reports', 'tasks', 'candidates', 'applications', 'orders', 'companies', 'users'] as const

/** A figure as a button that opens its candidates (a zero is plain). */
function Figure({ value, label, onOpen, active }: { value: number; label: string; onOpen: () => void; active: boolean }) {
  if (!value) return <span className="stf-zero">0</span>
  return <button type="button" className={active ? 'stf-num is-on' : 'stf-num'} onClick={onOpen} title={`Show the candidates: ${label}`}
    aria-pressed={active}>{value.toLocaleString('en-IN')}</button>
}

/** The candidates behind a number, with the Task report's cells; the name opens the candidate. */
const ROW_COLUMNS: Column<StaffRow>[] = [
  { key: 'date', header: 'Date', sortable: true, filterable: true, minWidth: '96px', width: '9%', value: row => row.at, exportValue: row => dateText(row.date),
    render: row => <span className="wr-date">{dateText(row.date)}</span> },
  { key: 'employee', header: 'Employee', sortable: true, filterable: true, minWidth: '88px', width: '10%', value: row => row.employee },
  { key: 'stageLabel', header: 'Stage', sortable: true, filterable: true, minWidth: '104px', width: '12%', value: row => row.stageLabel },
  { key: 'outcome', header: 'Outcome', sortable: true, filterable: true, minWidth: '96px', width: '11%', value: row => row.outcome },
  { key: 'candidate', header: 'Candidate', sortable: true, minWidth: '130px', width: '15%', value: row => row.candidate,
    render: row => <Link to={`/candidates/${encodeURIComponent(row.candidateId)}`} className="cs-name">{row.candidate || 'No name'}</Link> },
  { key: 'passport', header: 'Passport', sortable: true, minWidth: '90px', width: '10%', value: row => row.passport },
  { key: 'client', header: 'Client', sortable: true, filterable: true, minWidth: '130px', width: '15%', value: row => row.client },
  { key: 'jobTitle', header: 'Job title', sortable: true, filterable: true, minWidth: '120px', width: '13%', value: row => row.jobTitle },
]

/** One employee's number: their name is the panel's title, so the list leaves the Employee column out. */
const ONE_EMPLOYEE_COLUMNS = ROW_COLUMNS.filter(column => column.key !== 'employee')

interface Props {
  /** The agency's day: the default period ends here and no later day can be chosen. */
  today: string
  /** The statement's view switcher. */
  switcher: ReactNode
}

/**
 * Monthly statement > Staff report: per employee, the clients and the candidates taken through each stage in the dates, Prescreened up to
 * Travelled (the Task report's counting): the stages down the page, an employee per column and their Total (a recruiter: themself only).
 * Each number opens its candidates below; Excel
 * downloads the table and the candidates open (all of them when none is).
 */
export function StaffReport({ today, switcher }: Props) {
  const store = useStore()
  const admin = isAdminLevel(store.me.role)
  const [range, setRange] = useState<WorkRange>(() => monthWorkRange(defaultStatementMonth(today), today))
  const [draft, setDraft] = useState<WorkRange>(range)
  const [userId, setUserId] = useState('')
  const [pick, setPick] = useState<StaffPick | null>(null)
  const [exporting, setExporting] = useState(false)
  const { data, error, refresh, refreshing } = useReportData<StaffReportResult>(isWorkRange(range) ? staffReportPath(range) : null, store.me.id, '', TOPICS)

  const everyone = data?.people ?? NO_PEOPLE
  const stages = data?.stages ?? NO_STAGES
  const allRows = data?.rows ?? NO_ROWS
  const people = useMemo(() => userId ? everyone.filter(person => person.userId === userId) : everyone, [everyone, userId])
  const listed = useMemo(() => pickedRows(allRows, pick, people), [allRows, pick, people])
  const listedView = useTableView(listed)
  const clientCount = useMemo(() => new Set(listed.map(row => row.clientId)).size, [listed])
  const loading = !data && !error

  const apply = (next: WorkRange) => {
    const capped = { from: next.from, to: today && next.to > today ? today : next.to }
    if (!isWorkRange(capped)) return
    setDraft(capped)
    setRange(capped)
    setPick(null)
  }
  const month = (delta: number) => {
    const next = shiftWorkMonth(range, delta)
    if (today && `${next}-01` > today) return
    apply(monthWorkRange(next, today))
  }
  const atThisMonth = !!today && shiftWorkMonth(range, 1) > today.slice(0, 7)
  const open = (next: StaffPick) => setPick(next)
  const isOpen = (who: string | null, figure: StaffPick['figure']) => !!pick && pick.userId === who && pick.figure === figure

  const total = (no: number) => figureOf({ userId: null, figure: no }, people, allRows)
  const cards = [
    { label: 'Prescreened', value: data ? total(1) : '–', icon: UserSearch, tone: 'blue' as const },
    { label: 'Offer letter received', value: data ? total(5) : '–', icon: FileCheck2, tone: 'violet' as const },
    { label: 'Visa received', value: data ? total(10) : '–', icon: BadgeCheck, tone: 'amber' as const },
    { label: 'Travelled', value: data ? total(13) : '–', icon: Plane, tone: 'green' as const },
  ]

  // The stages down the page (the owner's "Monthly report": No of clients, No of prescreened ... No of travelled), an employee per column
  // and, with more than one, their Total: short headings, so the table fits any screen with every word whole and the figures in line.
  type Line = { key: string; label: string; figure: StaffPick['figure'] }
  const lines = useMemo<Line[]>(() => [{ key: 'clients', label: 'No of clients', figure: 'clients' },
    ...stages.map(stage => ({ key: `s${stage.no}`, label: `No of ${/^(PCC|Google)/.test(stage.label) ? stage.label : stage.label.charAt(0).toLowerCase() + stage.label.slice(1)}`, figure: stage.no as StaffPick['figure'] })),
    { key: 'total', label: 'Total', figure: 'total' }], [stages])
  const cell = (who: string | null, name: string, line: Line) => {
    const value = figureOf({ userId: who, figure: line.figure }, people, allRows)
    return <Figure value={value} label={`${name} · ${line.label}`} active={isOpen(who, line.figure)} onOpen={() => open({ userId: who, figure: line.figure })} />
  }
  const columns = useMemo<Column<Line>[]>(() => [
    { key: 'label', header: 'Monthly report', headerContent: <Heading>Monthly report</Heading>, align: 'text', minWidth: '150px', value: line => line.label,
      render: line => line.figure === 'total' ? <strong>Total</strong> : line.label },
    ...people.map((person): Column<Line> => ({
      key: `u:${person.userId}`, header: person.name, headerContent: <Heading>{person.name}</Heading>, minWidth: '84px',
      value: line => figureOf({ userId: person.userId, figure: line.figure }, people, allRows), render: line => cell(person.userId, person.name, line),
    })),
    ...(people.length > 1 ? [{ key: 'all', header: 'Total', headerContent: <Heading>Total</Heading>, minWidth: '72px',
      value: (line: Line) => figureOf({ userId: null, figure: line.figure }, people, allRows), render: (line: Line) => cell(null, 'All employees', line) }] : []),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [people, allRows, pick])

  const exportFile = async () => {
    setExporting(true)
    try { await downloadApiFile(STAFF_EXPORT_PATH, staffFileName(range), 90_000, staffExportBody(range, userId, pick ? listedView.rows() : null)) }
    catch (failure) { store.notify(failure instanceof Error && failure.message ? failure.message : 'The Excel file could not be created. Please try again.', 'warn') }
    finally { setExporting(false) }
  }

  return <div className="rm cs wr stf">
    <div className="rm-cards"><SummaryCards items={cards} /></div>

    <section className="rm-panel cs-panel" aria-label="Staff report" aria-busy={loading || refreshing || undefined}>
      <div className="rm-head">
        <div><h2><Users size={16} aria-hidden="true" /> Staff report, {rangeText(range)}{data && !data.monthComplete && ' (provisional)'}</h2></div>
        {switcher}
      </div>
      <div className="rm-filters cs-filters wr-filters" role="group" aria-label="Staff report filters">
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
        </form>
        {admin && <label className="rm-filter">
          <span>Employee</span>
          <Select compact aria-label="Employee" value={userId} onChange={event => { setUserId(event.target.value); setPick(null) }}>
            <option value="">All employees</option>
            {everyone.map(entry => <option key={entry.userId} value={entry.userId}>{entry.name}</option>)}
          </Select>
        </label>}
        <div className="rm-filters-end">
          <Button size="sm" icon={<RefreshCw size={14} className={refreshing ? 'rm-spin' : undefined} />} disabled={refreshing} onClick={refresh}>{refreshing ? 'Refreshing' : 'Refresh'}</Button>
          <Button size="sm" variant="secondary" icon={<Download aria-hidden="true" />} disabled={exporting || !data || !people.length} aria-busy={exporting || undefined}
            onClick={() => void exportFile()} title="Download the table and the candidates listed as an Excel file">{exporting ? 'Preparing Excel…' : 'Excel'}</Button>
        </div>
      </div>

      {error && <div role="alert" className="rm-alert cs-alert"><span><TriangleAlert size={15} aria-hidden="true" />{error}</span><button type="button" onClick={refresh}>Try again</button></div>}
      {data && <div className="rm-foot"><span>Click a number to see its candidates. Stages are counted when completed in these dates, credited to whoever completed them.</span></div>}

      <section className="wr-section stf-matrix" aria-label="Monthly report">
        <div className="cs-table">
          <DataTable compact gridLines loading={loading} rows={people.length ? lines : []} columns={columns} rowKey={line => line.key} pageSize={50}
            empty={<EmptyState icon={<Users size={20} strokeWidth={1.6} />} title="No employees in these dates" description="The employees on the attendance roster appear here." />} />
        </div>
      </section>

    </section>

    {/* A number's candidates, in the side panel the Lead sheet and Task reports open (their period, the count and the Excel file). */}
    <Sheet open={!!pick} onClose={() => setPick(null)} width="xl" title={pick ? pickTitle(pick, everyone, stages) : 'Candidates'}
      description={pick ? `${rangeText(range)} · ${pick.figure === 'clients' ? `${clientCount} ${clientCount === 1 ? 'client' : 'clients'}, ` : ''}${listed.length.toLocaleString('en-IN')} ${listed.length === 1 ? 'candidate' : 'candidates'}` : undefined}
      footer={pick ? <div className="stf-sheet-foot">
        <Button size="sm" variant="secondary" icon={<Download aria-hidden="true" />} disabled={exporting || !listed.length} aria-busy={exporting || undefined}
          onClick={() => void exportFile()}>{exporting ? 'Preparing Excel…' : 'Excel'}</Button>
      </div> : undefined}>
      {pick && <div className="stf stf-sheet" aria-label="Candidates">
        <DataTable compact gridLines pageSize={100} rows={listed} columns={pick.userId ? ONE_EMPLOYEE_COLUMNS : ROW_COLUMNS} rowKey={row => row.id} onView={listedView.onView}
          resetPageKey={`${range.from}:${range.to}:${pick.userId}:${pick.figure}`}
          empty={<EmptyState icon={<UserSearch size={20} strokeWidth={1.6} />} title="No candidates" description="Nothing was counted here in these dates." />} />
      </div>}
    </Sheet>
  </div>
}
