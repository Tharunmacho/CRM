import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams, type To } from 'react-router-dom'
import { ArrowLeft, ArrowRight, BriefcaseBusiness, Download, Pencil, Plus, Search, Trash2, X } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import type { Order } from '@/shared/model/types'
import { downloadApiFile } from '@/shared/api/download'
import { excelFileName, excelTable, type ExcelColumn } from '@/shared/lib/excel-table'
import { useExcelDownload } from '@/shared/ui/excel-button'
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
import { cleanTitle, clientFilterOptions } from '@/features/jobs/job-form'
import { UNKNOWN_TITLE, clientsText, designationSummary, filterDesignations, ordersText, sameDesignationIds, type DesignationRow } from '@/features/jobs/designation-summary'
import { STATUS_FILTERS, hasJobFilters, matchesJob, openingsText, parseStatusFilter, passesFilters, statusWords, type JobSearchRecord } from '@/features/jobs/job-search'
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
  return <span className="js-openings" title={`${row.deployed} travelled, ${row.order.openings} openings`}>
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

/** The first view: one row per designation (job title) with a job, its open vacancies, its jobs and its clients. */
function DesignationTable({ rows, query, linkTo, onOpen }: { rows: DesignationRow[]; query: string; linkTo: (row: DesignationRow) => To; onOpen: (row: DesignationRow) => void }) {
  const columns: Column<DesignationRow>[] = [
    {
      key: 'designation', header: 'Designation', width: '30%', pin: 'none', align: 'center',
      render: (row) => <div className="cl-cell"><b title={row.title}><Link to={linkTo(row)} state={FROM_TITLES} className="js-title-link" onClick={(event) => event.stopPropagation()}><Hi text={row.title} query={query} /></Link></b></div>,
    },
    { key: 'vacancies', header: 'Open vacancies', width: '14%', align: 'center', render: (row) => <b className="tnum js-vacancies">{row.vacancies}</b> },
    { key: 'orders', header: 'Orders', width: '14%', align: 'center', render: (row) => <span className="tnum" title={`${row.openOrders} open, ${row.orders} in all`}>{ordersText(row.openOrders, row.orders)}</span> },
    { key: 'clients', header: 'Clients', width: '28%', align: 'center', render: (row) => <span className="cl-cell js-clients" title={row.clients.join(', ') || undefined}>{clientsText(row.clients)}</span> },
    {
      key: 'actions', header: 'Actions', actions: true, width: '14%', pin: 'none',
      render: (row) => <span className="cs-row-actions">
        <button type="button" className="cl-open" onClick={(event) => { event.stopPropagation(); onOpen(row) }} aria-label={`Show the jobs for ${row.title}`}>Open<ArrowRight size={14} aria-hidden="true" /></button>
      </span>,
    },
  ]
  return <Panel flush className="js-jobs-table js-titles tb-blue ops-fit"><DataTable compact stackBelow={false} resetPageKey={query} rows={rows} columns={columns} rowKey={(row) => row.id} onRowClick={onOpen} /></Panel>
}

/** The Excel download of the first view: the same columns, the clients in full. */
const DESIGNATION_EXCEL: ExcelColumn<DesignationRow>[] = [
  { header: 'Designation', value: (row) => row.title },
  { header: 'Open vacancies', value: (row) => row.vacancies },
  { header: 'Orders', value: (row) => ordersText(row.openOrders, row.orders) },
  { header: 'Clients', value: (row) => row.clients },
]

/** History note on a designation opened from the first view, so "All designations" goes Back to it (its search kept). */
const FROM_TITLES = { fromTitles: true }

/**
 * Jobs. The first view lists the designations (job titles) that have jobs: how many vacancies are open for each, its jobs and its
 * clients; the search finds a designation by name. Clicking one (?designation=<id> in the address, so Back, a reload and a link work)
 * lists that designation's jobs, with the status and client filters and a search for the client, country or status. New job inside a
 * designation starts with it chosen; the jobs it makes are listed under their designation, lit up.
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
  const selectedId = params.get('designation') ?? ''
  const inTitle = !!selectedId
  const filters = { status: inTitle ? parseStatusFilter(params.get('status')) : '', client: params.get('client') ?? '' }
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

  // Old links: ?company=<id> becomes the client filter; ?view=, ?tab= and ?all= (the old "Show all") are no longer needed.
  useEffect(() => {
    if (!['company', 'view', 'tab', 'all'].some((key) => params.has(key))) return
    const company = params.get('company')
    patch({ company: null, view: null, tab: null, all: null, ...(company && !params.get('client') ? { client: company } : {}) })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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

  // The designation's jobs, newest first.
  const selectedIds = useMemo(() => sameDesignationIds(selectedId, store.designations), [selectedId, store.designations])
  const rows = useMemo<JobRow[]>(() => !inTitle ? [] : store.orders.filter((order) => selectedIds.has(order.designationId))
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')).map((order) => {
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
    }), [inTitle, selectedIds, store.orders, store.designations, store.companies, store.clients, stats, today]) // eslint-disable-line react-hooks/exhaustive-deps

  const searching = query.trim().length > 0
  const matched = useMemo(
    () => rows.filter((row) => passesFilters(row, filters) && matchesJob(row.search, query)),
    [rows, filters.status, filters.client, query], // eslint-disable-line react-hooks/exhaustive-deps
  )
  // The first view: every designation with a job (only the chosen client's jobs when the client filter is set).
  const summary = useMemo(() => designationSummary(
    store.designations,
    filters.client ? store.orders.filter((order) => order.companyId === filters.client) : store.orders,
    (orderId) => stats.of(orderId).deployed,
    (companyId) => store.company(companyId)?.name,
  ), [store.designations, store.orders, store.companies, stats, filters.client]) // eslint-disable-line react-hooks/exhaustive-deps
  const titles = useMemo(() => filterDesignations(summary, query), [summary, query])
  // Only clients that already have jobs can be filtered by (inactive ones too: their jobs are still in the list).
  const clientOptions = useMemo(() => clientFilterOptions({ clients: store.clients, companies: store.companies, orders: store.orders }), [store.clients, store.companies, store.orders])
  const clientItems = useMemo(() => clientOptions.map(clientItem), [clientOptions])
  const loading = !snapshot.ready && !snapshot.error
  const loadError = !snapshot.ready ? snapshot.error : ''
  const count = inTitle ? matched.length : titles.length
  const savedTitle = inTitle ? store.designation(selectedId) : undefined
  const heading = inTitle ? cleanTitle(savedTitle?.title) || (rows.length ? UNKNOWN_TITLE : '') : 'Jobs'
  const titleGone = inTitle && snapshot.ready && !savedTitle && rows.length === 0

  // Jobs the New job dialog just made arrive with the address (their designation's list): they are lit for a moment and the first is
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
  const clear = () => { setText(''); patch({ q: null, status: null, client: null }); searchBox.current?.focus() }
  const open = (order: Order) => navigate(`/orders/${order.id}`)
  const edit = (order: Order) => navigate(`/orders/${order.id}?edit=1`)

  // A designation's list keeps the client filter; its search starts empty (the first view's search was for the designation).
  const titleLink = (row: DesignationRow): To => {
    const next = new URLSearchParams({ designation: row.id })
    if (filters.client) next.set('client', filters.client)
    return { pathname: location.pathname, search: `?${next}` }
  }
  const openTitle = (row: DesignationRow) => navigate(titleLink(row), { state: FROM_TITLES })
  const allTitles: To = { pathname: location.pathname, search: filters.client ? `?${new URLSearchParams({ client: filters.client })}` : '' }
  // Opened from the first view: Back returns to it as it was (its search kept). Opened from a link: the first view, fresh.
  const backToTitles = (event: React.MouseEvent) => {
    if ((location.state as { fromTitles?: boolean } | null)?.fromTitles) { event.preventDefault(); navigate(-1) }
  }

  const titlesExcel = useExcelDownload(() => excelTable(excelFileName('Jobs by designation'), DESIGNATION_EXCEL, titles, 'Designations'))
  const exportJobs = async () => {
    setExporting(true)
    try {
      await downloadApiFile('/orders/export', excelFileName(`Jobs ${heading}`), undefined, matched.map(row => row.order.id))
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
    if (titleGone) {
      return <div className="cs-state" role="status">
        <span className="cs-badge" aria-hidden="true"><BriefcaseBusiness size={24} strokeWidth={1.7} /></span>
        <h2>This designation was not found</h2>
        <p>It may have been renamed or removed.</p>
        <div className="cs-state-actions"><Link className="cs-pillbtn" to={allTitles}>All designations</Link></div>
      </div>
    }
    if (count === 0) {
      const what = inTitle ? 'job' : 'designation'
      return <div className="cs-state" role="status">
        <span className="cs-badge" aria-hidden="true"><Search size={24} strokeWidth={1.7} /></span>
        {searching
          ? <><h2>No {what} matches “{query.trim()}”</h2><p>Check the spelling, try fewer words{filtered ? ' or change the filters' : ''}.</p></>
          : filtered ? <h2>No jobs match these filters</h2> : <h2>{inTitle ? 'No jobs for this designation yet' : 'No jobs yet'}</h2>}
        <div className="cs-state-actions">
          {(searching || filtered) && <button type="button" className="cs-pillbtn" onClick={clear}>Clear</button>}
          {canEdit && !searching && !filtered && <button type="button" className="cs-btn-primary" onClick={() => setAdding(true)}>New job</button>}
        </div>
      </div>
    }
    if (!inTitle) return <DesignationTable rows={titles} query={query} linkTo={titleLink} onOpen={openTitle} />
    return <JobTable rows={matched} today={today} query={query} loading={false} newIds={newIds} onOpen={open} onEdit={canEdit ? edit : undefined} onDelete={canDelete ? setDeleting : undefined} />
  }

  const vacancies = titles.reduce((sum, row) => sum + row.vacancies, 0)

  return (
    <div className="clients-simple jobs-simple cs-page">
      {inTitle && <Link to={allTitles} state={null} className="js-back" onClick={backToTitles}><ArrowLeft size={15} aria-hidden="true" />All designations</Link>}
      <header className="cs-head">
        <h1>{loading && inTitle ? 'Jobs' : heading || 'Jobs'}</h1>
        <div className="cs-actions">
          {inTitle
            ? <button type="button" className="cs-pillbtn" disabled={!snapshot.ready || !count || exporting || text.trim() !== query.trim()} onClick={exportJobs}><Download size={16} />{exporting ? 'Exporting...' : 'Excel'}</button>
            : <button type="button" className="cs-pillbtn" disabled={!snapshot.ready || !count || titlesExcel.busy || text.trim() !== query.trim()} onClick={() => void titlesExcel.run()}><Download size={16} />{titlesExcel.busy ? 'Exporting...' : 'Excel'}</button>}
          {canEdit &&
          <button type="button" className="cs-btn-primary" onClick={() => setAdding(true)}><Plus size={16} />New job</button>}
        </div>
      </header>

      <div className="cs-panel">
        {inTitle && <div className="cs-seg" role="group" aria-label="Status">
          {STATUS_FILTERS.map((item) => <button key={item.value || 'all'} type="button" className={filters.status === item.value ? 'is-active' : ''} aria-pressed={filters.status === item.value} onClick={() => patch({ status: item.value || null })}>{item.label}</button>)}
        </div>}
        <label className="cs-search">
          <Search size={18} aria-hidden="true" />
          <input ref={searchBox} autoFocus type="search" value={text} onChange={(event) => setText(event.target.value)} maxLength={120} autoComplete="off" spellCheck={false} aria-keyshortcuts="/"
            placeholder={inTitle ? 'Search client, country or status' : 'Search designation'} aria-label={inTitle ? `Search the ${heading} jobs` : 'Search designations'} />
          {text && <button type="button" className="cs-search-clear" aria-label="Clear search" onClick={clearText}><X size={15} /></button>}
        </label>
        <div className="js-filter">
          <SearchSelect popover compact items={clientItems} value={filters.client} ariaLabel="Client" placeholder="All clients" searchPlaceholder="Type a company or contact name"
            allItem={{ key: '', label: 'All clients', search: ['all clients'] }} emptyText="No client has a job yet." onChange={(item) => patch({ client: item.key || null })} />
        </div>
      </div>

      {!loading && !loadError && !titleGone && count > 0 && (
        <div className="cs-resultbar">
          <span role="status" className="cs-count">{inTitle
            ? `${count} ${count === 1 ? 'job' : 'jobs'}`
            : `${count} ${count === 1 ? 'designation' : 'designations'} · ${vacancies} open ${vacancies === 1 ? 'vacancy' : 'vacancies'}`}</span>
          {(searching || filtered) && <button type="button" className="cs-textbtn" onClick={clear}>Clear</button>}
        </div>
      )}

      {body()}

      {adding && <NewJobDialog designationId={savedTitle?.id} onClose={() => setAdding(false)} />}
      {deleting && <DeleteJobDialog orderId={deleting.id} open onClose={() => setDeleting(null)} onEdit={() => edit(deleting)} />}
    </div>
  )
}
