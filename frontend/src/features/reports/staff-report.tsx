import { useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { BadgeCheck, ChevronLeft, ChevronRight, Download, FileCheck2, Plane, RefreshCw, TriangleAlert, UserSearch, Users, X } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { isAdminLevel } from '@/shared/model/role-labels'
import { downloadApiFile } from '@/shared/api/download'
import { Button, IconButton, Input, Select } from '@/shared/ui/primitives'
import { EmptyState } from '@/shared/ui/display'
import { SummaryCards } from '@/shared/ui/workspace'
import { DataTable, useTableView, type Column } from '@/shared/ui/table'
import { useReportData } from './report-api'
import { dateText, defaultWorkRange, isWorkRange, monthWorkRange, rangeText, shiftWorkMonth, type WorkRange } from './daily-work-model'
import {
  STAFF_EXPORT_PATH, figureOf, pickTitle, pickedRows, staffExportBody, staffFileName, staffReportPath,
  type StaffPerson, type StaffPick, type StaffReportResult, type StaffRow, type StaffStage,
} from './staff-report-model'
import '@/styles/report-mgmt-tabs.css'
import '@/styles/client-status.css'
import '@/styles/monthly-statement.css'

/** The stage headings with break points (soft hyphens) inside the long words, so 13 stage columns fit a laptop screen on two lines. */
const SHY = '\u00ad'
const HEADINGS: Record<number, string> = {
  1: `Pre${SHY}screened`, 2: `For${SHY}warded`, 3: `Inter${SHY}view sched${SHY}uled`, 4: `Inter${SHY}view result`, 5: `Offer letter re${SHY}ceived`,
  6: `Ad${SHY}vance`, 7: `Pass${SHY}port`, 8: `Med${SHY}ical`, 9: 'PCC', 10: `Visa re${SHY}ceived`, 11: `Google re${SHY}view`, 12: `Visa stamp${SHY}ing`, 13: `Trav${SHY}elled`,
}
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
  { key: 'date', header: 'Date', sortable: true, filterable: true, width: '9%', value: row => row.at, exportValue: row => dateText(row.date),
    render: row => <span className="wr-date">{dateText(row.date)}</span> },
  { key: 'employee', header: 'Employee', sortable: true, filterable: true, width: '10%', value: row => row.employee },
  { key: 'stageLabel', header: 'Stage', sortable: true, filterable: true, width: '12%', value: row => row.stageLabel },
  { key: 'outcome', header: 'Outcome', sortable: true, filterable: true, width: '11%', value: row => row.outcome },
  { key: 'candidate', header: 'Candidate', sortable: true, width: '15%', value: row => row.candidate,
    render: row => <Link to={`/candidates/${encodeURIComponent(row.candidateId)}`} className="cs-name">{row.candidate || 'No name'}</Link> },
  { key: 'passport', header: 'Passport', sortable: true, width: '10%', value: row => row.passport },
  { key: 'client', header: 'Client', sortable: true, filterable: true, width: '15%', value: row => row.client },
  { key: 'jobTitle', header: 'Job title', sortable: true, filterable: true, width: '13%', value: row => row.jobTitle },
]

interface Props {
  /** The agency's day: the default period ends here and no later day can be chosen. */
  today: string
  /** The statement's view switcher. */
  switcher: ReactNode
}

/**
 * Monthly statement > Staff report: per employee, the clients and the candidates taken through each stage in the dates, Prescreened up to
 * Travelled (the Task report's counting). Every employee: one row each (the owner's sheet: Employee, Clients, a column per stage, Total);
 * one employee (a recruiter, or one picked): the stages down the page ("Monthly report"). Each number opens its candidates below; Excel
 * downloads the table and the candidates open (all of them when none is).
 */
export function StaffReport({ today, switcher }: Props) {
  const store = useStore()
  const admin = isAdminLevel(store.me.role)
  const [range, setRange] = useState<WorkRange>(() => defaultWorkRange(today))
  const [draft, setDraft] = useState<WorkRange>(range)
  const [userId, setUserId] = useState('')
  const [pick, setPick] = useState<StaffPick | null>(null)
  const [exporting, setExporting] = useState(false)
  const { data, error, refresh, refreshing } = useReportData<StaffReportResult>(isWorkRange(range) ? staffReportPath(range) : null, store.me.id, '', TOPICS)

  const everyone = data?.people ?? NO_PEOPLE
  const stages = data?.stages ?? NO_STAGES
  const allRows = data?.rows ?? NO_ROWS
  const people = useMemo(() => userId ? everyone.filter(person => person.userId === userId) : everyone, [everyone, userId])
  const one = people.length === 1 && (!admin || !!userId)
  const listed = useMemo(() => pickedRows(allRows, pick, people), [allRows, pick, people])
  const listedView = useTableView(listed)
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
  const open = (next: StaffPick) => setPick(previous => previous && previous.userId === next.userId && previous.figure === next.figure ? null : next)
  const isOpen = (who: string | null, figure: StaffPick['figure']) => !!pick && pick.userId === who && pick.figure === figure

  const total = (no: number) => figureOf({ userId: null, figure: no }, people, allRows)
  const cards = [
    { label: 'Prescreened', value: data ? total(1) : '–', icon: UserSearch, tone: 'blue' as const },
    { label: 'Offer letter received', value: data ? total(5) : '–', icon: FileCheck2, tone: 'violet' as const },
    { label: 'Visa received', value: data ? total(10) : '–', icon: BadgeCheck, tone: 'amber' as const },
    { label: 'Travelled', value: data ? total(13) : '–', icon: Plane, tone: 'green' as const },
  ]

  // Every employee: a row each, a column per stage.
  const columns = useMemo<Column<StaffPerson>[]>(() => [
    { key: 'name', header: 'Employee', sortable: true, width: '8.5%', value: row => row.name, render: row => <strong>{row.name}</strong> },
    { key: 'clients', header: `Cli${SHY}ents`, sortable: true, width: '5%', value: row => row.clients,
      render: row => <Figure value={row.clients} label={`${row.name} · Clients`} active={isOpen(row.userId, 'clients')} onOpen={() => open({ userId: row.userId, figure: 'clients' })} /> },
    ...stages.map((stage): Column<StaffPerson> => ({
      key: `s${stage.no}`, header: HEADINGS[stage.no] ?? stage.label, sortable: true, width: stage.no === 1 ? '7%' : '5.9%', value: row => row.counts[String(stage.no)] ?? 0,
      render: row => <Figure value={row.counts[String(stage.no)] ?? 0} label={`${row.name} · ${stage.label}`} active={isOpen(row.userId, stage.no)}
        onOpen={() => open({ userId: row.userId, figure: stage.no })} />,
    })),
    { key: 'total', header: 'Total', sortable: true, width: '4.5%', value: row => row.total,
      render: row => <Figure value={row.total} label={`${row.name} · All stages`} active={isOpen(row.userId, 'total')} onOpen={() => open({ userId: row.userId, figure: 'total' })} /> },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [stages, pick])

  // One employee: the stages down the page, as the owner's "Monthly report".
  type Line = { key: string; label: string; figure: StaffPick['figure'] }
  const lines = useMemo<Line[]>(() => [{ key: 'clients', label: 'No of clients', figure: 'clients' },
    ...stages.map(stage => ({ key: `s${stage.no}`, label: `No of ${/^[A-Z]{2}/.test(stage.label) ? stage.label : stage.label.toLowerCase()}`, figure: stage.no as StaffPick['figure'] })),
    { key: 'total', label: 'Total', figure: 'total' }], [stages])
  const person = one ? people[0] : null
  const lineColumns = useMemo<Column<Line>[]>(() => person ? [
    { key: 'label', header: 'Monthly report', width: '70%', value: line => line.label },
    { key: 'count', header: person.name, width: '30%', value: line => figureOf({ userId: person.userId, figure: line.figure }, people, allRows),
      render: line => <Figure value={figureOf({ userId: person.userId, figure: line.figure }, people, allRows)} label={`${person.name} · ${line.label}`}
        active={isOpen(person.userId, line.figure)} onOpen={() => open({ userId: person.userId, figure: line.figure })} /> },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ] : [], [person, people, allRows, pick])

  const exportFile = async () => {
    setExporting(true)
    try { await downloadApiFile(STAFF_EXPORT_PATH, staffFileName(range), 90_000, staffExportBody(range, userId, pick ? listedView.rows() : null)) }
    catch (failure) { store.notify(failure instanceof Error && failure.message ? failure.message : 'The Excel file could not be created. Please try again.', 'warn') }
    finally { setExporting(false) }
  }

  return <div className="rm cs wr stf" lang="en">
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

      <section className="wr-section" aria-label={one ? 'Monthly report' : 'Employees'}>
        <div className="cs-table">
          {one && person
            ? <DataTable compact gridLines loading={loading} rows={lines} columns={lineColumns} rowKey={line => line.key} pageSize={50} />
            : <DataTable compact gridLines sticky maxHeight="60vh" loading={loading} rows={people} columns={columns} rowKey={row => row.userId} pageSize={100}
                empty={<EmptyState icon={<Users size={20} strokeWidth={1.6} />} title="No employees in these dates" description="The employees on the attendance roster appear here." />} />}
        </div>
      </section>

      {pick && <section className="wr-section" aria-label="Candidates">
        <h3 className="wr-section-head"><UserSearch size={15} aria-hidden="true" /> {pickTitle(pick, everyone, stages)} ({pick.figure === 'clients' && `${new Set(listed.map(row => row.clientId)).size} ${new Set(listed.map(row => row.clientId)).size === 1 ? 'client' : 'clients'}, `}{listed.length.toLocaleString('en-IN')} {listed.length === 1 ? 'candidate' : 'candidates'})
          <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => setPick(null)}>Close</Button>
        </h3>
        <div className="cs-table">
          <DataTable compact gridLines sticky maxHeight="72vh" pageSize={100} paginationPosition="top" rows={listed} columns={ROW_COLUMNS}
            rowKey={row => row.id} onView={listedView.onView} resetPageKey={`${range.from}:${range.to}:${pick.userId}:${pick.figure}`}
            empty={<EmptyState icon={<UserSearch size={20} strokeWidth={1.6} />} title="No candidates" description="Nothing was counted here in these dates." />} />
        </div>
      </section>}
    </section>
  </div>
}
