import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowRight, BriefcaseBusiness, Download, Pencil, Plus, Search, Trash2, X } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import type { Order } from '@/shared/model/types'
import { downloadApiFile } from '@/shared/api/download'
import { excelFileName } from '@/shared/lib/excel-table'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { browserTimeZone } from '@/shared/lib/task-time'
import { dateOnlyLabel, money } from '@/shared/lib/format'
import { Button } from '@/shared/ui/primitives'
import { Panel } from '@/shared/ui/display'
import { DataTable, type Column } from '@/shared/ui/table'
import { Progress } from '@/features/clients/components/parts'
import { highlightPieces } from '@/features/clients/client-search'
import { NewJobDialog } from '@/features/jobs/components/job-dialogs'
import { DeleteJobDialog } from '@/features/jobs/components/delete-job-dialog'
import { canDeleteOrder } from '@/features/jobs/order-delete'
import { OrderStatusText } from '@/features/jobs/components/order-parts'
import { orderStatusKey } from '@/features/jobs/order-meta'
import { SearchSelect } from '@/features/jobs/components/search-select'
import { clientItem } from '@/features/jobs/components/client-picker'
import { clientFilterOptions } from '@/features/jobs/job-form'
import { STATUS_FILTERS, hasJobFilters, legacyJobsQuery, matchesJob, openingsText, parseStatusFilter, passesFilters, statusWords, type JobSearchRecord } from '@/features/jobs/job-search'
import { useOrderStats } from '@/features/jobs/use-order-stats'
import { useWorkspaceReady } from '@/features/master-data/use-workspace-ready'
import '@/styles/clients-simple.css'
import '@/styles/jobs-simple.css'
import '@/styles/ops-tables.css'
import '@/styles/touch-targets.css'

const SEARCH_DELAY_MS = 150
const NEW_MARK_MS = 6000

interface JobRow {
  order: Order
  title: string
  company: string
  contact: string
  country: string
  city: string
  deployed: number
  profiles: number
  /** Raw status and company, for the filters. */
  status: string
  companyId: string
  search: JobSearchRecord
}

/** Text with the matched part of the search lit up. */
function Hi({ text, query }: { text?: string | null; query: string }) {
  if (!text) return null
  return <>{highlightPieces(text, query).map((piece, index) => piece.hit ? <mark key={index} className="cs-mark">{piece.text}</mark> : piece.text)}</>
}

/** The country in bold and the city under it (no flag). */
function Location({ country, city, query }: { country: string; city: string; query: string }) {
  if (!country && !city) return <span className="cl-quiet" aria-label="Location not set">—</span>
  const primary = country || city
  return <span className="cl-place is-stacked">
    <span className="cl-place-text">
      <b title={primary}><Hi text={primary} query={query} /></b>
      {country && city && <small title={city}><Hi text={city} query={query} /></small>}
    </span>
  </span>
}

/** "3 of 5 filled" over a slim bar. */
function Openings({ row }: { row: JobRow }) {
  return <span className="js-openings" title={`${row.deployed} deployed, ${row.order.openings} openings`}>
    <span className="cs-tnum">{openingsText(row.deployed, row.order.openings)}</span>
    <Progress done={row.deployed} total={row.order.openings} />
  </span>
}

function Salary({ order }: { order: Order }) {
  return order.salary === null || order.salary === undefined
    ? <span className="cl-quiet" aria-label="Salary not set">—</span>
    : <span className="cl-cell js-salary" title="per month"><b>{money(order.salary, order.currency)}</b></span>
}

function JobTable({ rows, today, query, loading, newIds, onOpen, onEdit, onDelete }: { rows: JobRow[]; today?: string; query: string; loading: boolean; newIds: readonly string[]; onOpen: (o: Order) => void; onEdit?: (o: Order) => void; onDelete?: (o: Order) => void }) {
  const columns: Column<JobRow>[] = [
    {
      key: 'job', header: 'Job', width: '15%', pin: 'none', align: 'center',
      render: (row) => <div className="cl-cell"><b title={row.title}><Link to={`/orders/${row.order.id}`} className="js-title-link" onClick={(event) => event.stopPropagation()}><Hi text={row.title} query={query} /></Link></b></div>,
    },
    {
      key: 'client', header: 'Client', width: '14%', align: 'center',
      render: (row) => <div className="cl-cell"><b title={row.company}><Hi text={row.company} query={query} /></b></div>,
    },
    { key: 'location', header: 'Location', width: '10%', align: 'center', render: (row) => <Location country={row.country} city={row.city} query={query} /> },
    { key: 'salary', header: 'Salary', width: '9%', align: 'center', render: (row) => <Salary order={row.order} /> },
    { key: 'openings', header: 'Openings', width: '9%', align: 'center', render: (row) => <Openings row={row} /> },
    { key: 'profiles', header: 'Number of profiles', width: '8%', align: 'center', render: (row) => <span className="tnum">{row.profiles}</span> },
    { key: 'deadline', header: 'Deadline', width: '9%', align: 'center', render: (row) => row.order.deadline
      ? <time dateTime={row.order.deadline}>{dateOnlyLabel(row.order.deadline)}</time>
      : <span className="cl-quiet" aria-label="No deadline">—</span> },
    { key: 'status', header: 'Status', width: '9%', align: 'center', render: (row) => <OrderStatusText order={row.order} today={today} /> },
    {
      key: 'actions', header: 'Actions', actions: true, width: '17%', pin: 'none',
      render: (row) => <span className="cs-row-actions">
        {onEdit && <button type="button" className="cs-icon-act" onClick={(event) => { event.stopPropagation(); onEdit(row.order) }} aria-label={`Edit ${row.title} at ${row.company}`} title="Edit"><Pencil size={14} aria-hidden="true" /></button>}
        {onDelete && <button type="button" className="cs-icon-act is-danger" onClick={(event) => { event.stopPropagation(); onDelete(row.order) }} aria-label={`Delete ${row.title} at ${row.company}`} title="Delete"><Trash2 size={14} aria-hidden="true" /></button>}
        <button type="button" className="cl-open" onClick={(event) => { event.stopPropagation(); onOpen(row.order) }} aria-label={`Open ${row.title} at ${row.company}`}>Open<ArrowRight size={14} aria-hidden="true" /></button>
      </span>,
    },
  ]
  return <Panel flush className="js-jobs-table tb-blue ops-fit ops-jobs"><DataTable compact stackBelow={false} loading={loading} resetPageKey={query} rows={rows} columns={columns} rowKey={(row) => row.order.id} rowClassName={(row) => newIds.includes(row.order.id) ? 'js-new' : undefined} onRowClick={(row) => onOpen(row.order)} /></Panel>
}

function Skeleton() {
  return <JobTable rows={[]} query="" loading newIds={[]} onOpen={() => undefined} />
}

/**
 * Jobs. Search first: nothing is listed until the person types or presses "Show all". The search text and "show all" live in the
 * address (?q=, ?all=1) so Back from a job returns to the same results. A job is one client's opening for a job title. New job asks
 * for the title, then the clients who need it; the jobs it makes are lit up here (several) or opened (one).
 */
export default function JobsPage() {
  const store = useStore()
  const snapshot = useWorkspaceReady('jobs')
  const navigate = useNavigate()
  const location = useLocation()
  const stats = useOrderStats()
  const today = useAgencyToday(store.agencyTimezone || browserTimeZone())
  const [params, setParams] = useSearchParams()
  const query = params.get('q') ?? ''
  const showAll = params.get('all') === '1'
  const filters = { status: parseStatusFilter(params.get('status')), client: params.get('client') ?? '' }
  const filtered = hasJobFilters(filters)
  const [text, setText] = useState(query)
  const [exporting, setExporting] = useState(false)
  const [adding, setAdding] = useState(false)
  const [deleting, setDeleting] = useState<Order | null>(null)
  const [newIds, setNewIds] = useState<string[]>([])
  const searchBox = useRef<HTMLInputElement>(null)
  const canEdit = store.can('manage_records')
  const canDelete = canDeleteOrder(store.me?.role)

  const patch = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params)
    for (const [key, value] of Object.entries(changes)) { if (value) next.set(key, value); else next.delete(key) }
    setParams(next, { replace: true })
  }

  // The box follows the address (Back, a link with ?q=), and the address follows the box after a short pause in typing.
  useEffect(() => { setText((current) => current === query ? current : query) }, [query])
  useEffect(() => {
    if (text === query) return undefined
    const timer = window.setTimeout(() => patch({ q: text.trim() ? text : null }), SEARCH_DELAY_MS)
    return () => window.clearTimeout(timer)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text])

  // Old links (?designation=, ?company=, ?view=orders, ?tab=) came from screens that are gone; they become a plain search.
  useEffect(() => {
    if (!snapshot.ready) return
    if (!['designation', 'company', 'view', 'tab'].some((key) => params.has(key))) return
    const legacy = legacyJobsQuery({ designation: params.get('designation'), company: params.get('company') }, {
      designationTitle: (id) => store.designation(id)?.title,
      companyName: (id) => store.company(id)?.name,
    })
    const keepAll = !params.get('q') && !legacy && params.get('view') === 'orders'
    patch({ designation: null, company: null, view: null, tab: null, ...(!params.get('q') && legacy ? { q: legacy } : {}), ...(keepAll ? { all: '1' } : {}) })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.ready])

  // "/" jumps to the search box, as on most search-first pages (ignored while typing in another field).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
      event.preventDefault(); searchBox.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Newest jobs first.
  const rows = useMemo<JobRow[]>(() => [...store.orders].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')).map((order) => {
    const designation = store.designation(order.designationId)
    const company = store.company(order.companyId)
    const client = company ? store.client(company.clientId) : undefined
    const { deployed, profiles } = stats.of(order.id)
    const row = {
      order, title: designation?.title ?? 'Unknown job', company: company?.name ?? '', contact: client?.name ?? '',
      country: order.country ?? '', city: order.city ?? '', deployed, profiles, status: order.status, companyId: order.companyId,
    }
    return {
      ...row,
      search: {
        title: row.title, contact: row.contact, company: row.company, country: row.country, city: row.city,
        statuses: statusWords(order.status, orderStatusKey(order, today) === 'overdue'), skills: designation?.requiredSkills ?? [],
      },
    }
  // the store's lookups are rebuilt with its lists
  }), [store.orders, store.designations, store.companies, store.clients, stats, today]) // eslint-disable-line react-hooks/exhaustive-deps

  const searching = query.trim().length > 0
  // A filter is an alternative to typing: with one set the list shows, even without search text.
  const listing = searching || showAll || filtered
  const matched = useMemo(
    () => listing ? rows.filter((row) => passesFilters(row, filters) && matchesJob(row.search, query)) : [],
    [rows, listing, filters.status, filters.client, query], // eslint-disable-line react-hooks/exhaustive-deps
  )
  // Only clients that already have jobs can be filtered by (inactive ones too: their jobs are still in the list).
  const clientOptions = useMemo(() => clientFilterOptions({ clients: store.clients, companies: store.companies, orders: store.orders }), [store.clients, store.companies, store.orders])
  const clientItems = useMemo(() => clientOptions.map(clientItem), [clientOptions])
  const total = rows.length
  const loading = !snapshot.ready && !snapshot.error
  const loadError = !snapshot.ready ? snapshot.error : ''
  const count = matched.length

  // Jobs the New job dialog just made arrive with the address (searched for their title): they are lit for a moment and the first is
  // scrolled into view. The note is taken off the history entry, so Back or a reload does not light them again.
  useEffect(() => {
    const ids = (location.state as { newJobIds?: unknown } | null)?.newJobIds
    if (!Array.isArray(ids) || ids.length === 0) return
    setNewIds(ids.filter((id): id is string => typeof id === 'string'))
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null })
  }, [location.state]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (newIds.length === 0) return undefined
    const scroll = window.setTimeout(() => document.querySelector('.jobs-simple .js-new')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 120)
    const done = window.setTimeout(() => setNewIds([]), NEW_MARK_MS)
    return () => { window.clearTimeout(scroll); window.clearTimeout(done) }
  }, [newIds])

  const clearText = () => { setText(''); patch({ q: null }); searchBox.current?.focus() }
  const clear = () => { setText(''); patch({ q: null, all: null, status: null, client: null }); searchBox.current?.focus() }
  const open = (order: Order) => navigate(`/orders/${order.id}`)
  const edit = (order: Order) => navigate(`/orders/${order.id}?edit=1`)

  const exportJobs = async () => {
    setExporting(true)
    try {
      await downloadApiFile('/orders/export', excelFileName('Jobs'), undefined, matched.map(row => row.order.id))
    } catch (error) {
      store.notify(error instanceof Error ? error.message : 'Could not export jobs.', 'warn')
    } finally {
      setExporting(false)
    }
  }

  const body = () => {
    if (loadError) {
      return <div role="alert" className="cs-state">
        <span className="cs-badge" aria-hidden="true"><BriefcaseBusiness size={24} strokeWidth={1.7} /></span>
        <h2>We could not load the jobs</h2>
        <p>{loadError}</p>
        <Button onClick={snapshot.retry}>Try again</Button>
      </div>
    }
    if (loading) return <Skeleton />
    if (!listing) {
      return <div className="cs-state cs-hero">
        <span className="cs-badge" aria-hidden="true"><Search size={26} strokeWidth={1.7} /></span>
        <h2>Search to find a job</h2>
        {total > 0
          ? <button type="button" className="cs-pillbtn" onClick={() => patch({ all: '1' })}>Show all {total} {total === 1 ? 'job' : 'jobs'}<ArrowRight size={15} aria-hidden="true" /></button>
          : <p>No jobs saved yet.</p>}
      </div>
    }
    if (count === 0) {
      return <div className="cs-state" role="status">
        <span className="cs-badge" aria-hidden="true"><Search size={24} strokeWidth={1.7} /></span>
        {searching
          ? <><h2>No job matches “{query.trim()}”</h2><p>Check the spelling, try fewer words{filtered ? ' or change the filters' : ''}.</p></>
          : filtered ? <h2>No jobs match these filters</h2> : <h2>No jobs yet</h2>}
        <div className="cs-state-actions">
          {(searching || filtered) && <button type="button" className="cs-pillbtn" onClick={clear}>Clear</button>}
          {canEdit && !searching && !filtered && <button type="button" className="cs-btn-primary" onClick={() => setAdding(true)}>New job</button>}
        </div>
      </div>
    }
    return <JobTable rows={matched} today={today} query={query} loading={false} newIds={newIds} onOpen={open} onEdit={canEdit ? edit : undefined} onDelete={canDelete ? setDeleting : undefined} />
  }

  return (
    <div className="clients-simple jobs-simple cs-page">
      <header className="cs-head">
        <h1>Jobs</h1>
        <div className="cs-actions">
          <button type="button" className="cs-pillbtn" disabled={!snapshot.ready || !count || exporting || text.trim() !== query.trim()} onClick={exportJobs}><Download size={16} />{exporting ? 'Exporting...' : 'Excel'}</button>
          {canEdit &&
          <button type="button" className="cs-btn-primary" onClick={() => setAdding(true)}><Plus size={16} />New job</button>}
        </div>
      </header>

      <div className="cs-panel">
        <div className="cs-seg" role="group" aria-label="Status">
          {STATUS_FILTERS.map((item) => <button key={item.value || 'all'} type="button" className={filters.status === item.value ? 'is-active' : ''} aria-pressed={filters.status === item.value} onClick={() => patch({ status: item.value || null })}>{item.label}</button>)}
        </div>
        <label className="cs-search">
          <Search size={18} aria-hidden="true" />
          <input ref={searchBox} autoFocus type="search" value={text} onChange={(event) => setText(event.target.value)} maxLength={120} autoComplete="off" spellCheck={false} aria-keyshortcuts="/"
            placeholder="Search job, client or country" aria-label="Search jobs" />
          {text && <button type="button" className="cs-search-clear" aria-label="Clear search" onClick={clearText}><X size={15} /></button>}
        </label>
        <div className="js-filter">
          <SearchSelect popover compact items={clientItems} value={filters.client} ariaLabel="Client" placeholder="All clients" searchPlaceholder="Type a company or contact name"
            allItem={{ key: '', label: 'All clients', search: ['all clients'] }} emptyText="No client has a job yet." onChange={(item) => patch({ client: item.key || null })} />
        </div>
      </div>

      {listing && !loading && !loadError && count > 0 && (
        <div className="cs-resultbar">
          <span role="status" className="cs-count">{count} {count === 1 ? 'job' : 'jobs'}</span>
          <button type="button" className="cs-textbtn" onClick={clear}>Clear</button>
        </div>
      )}

      {body()}

      {adding && <NewJobDialog onClose={() => setAdding(false)} />}
      {deleting && <DeleteJobDialog orderId={deleting.id} open onClose={() => setDeleting(null)} onEdit={() => edit(deleting)} />}
    </div>
  )
}
