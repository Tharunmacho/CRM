import { useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ApplicationFormButton } from '@/features/application-form/components/application-form-button'
import { ArrowLeft, ArrowRight, History, Pencil, Plus, Trash2, UserRound } from 'lucide-react'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { browserTimeZone } from '@/shared/lib/task-time'
import { ago, dateOnlyLabel, dateTimeLabel, money } from '@/shared/lib/format'
import { excelFileName, excelTable } from '@/shared/lib/excel-table'
import type { Application, Candidate, Order } from '@/shared/model/types'
import { useStore } from '@/shared/state/crm-store'
import { closureLabels, stageByNo } from '@/shared/workflow/stages'
import { EmptyState, Panel, PanelHeader, StatusPill } from '@/shared/ui/display'
import { Button, Select } from '@/shared/ui/primitives'
import { DataTable, useTableView, type Column } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { SnapshotState } from '@/shared/ui/page-loading'
import { StageModal } from '@/features/workflow/components/stage-modal'
import { DeleteRecordDialog } from '@/shared/components/delete-dialog'
import { ClientDialog } from '@/features/clients/components/client-dialog'
import { CompanyDialog } from '@/features/companies/components/company-dialog'
import { NewJobDialog } from '@/features/jobs/components/job-dialogs'
import { OrderStatusText } from '@/features/jobs/components/order-parts'
import { RecordAudit } from '@/features/master-data/components/record-audit'
import { useWorkspaceReady } from '@/features/master-data/use-workspace-ready'
import { orderCounts } from '@/features/jobs/order-counts'
import { ORDER_STATUS_TEXT, orderStatusKey } from '@/features/jobs/order-meta'
import { openingsText } from '@/features/jobs/job-search'
import { AgreementPill, Avatar, Progress, StageMini } from '@/features/clients/components/parts'
import '@/styles/clients.css'
import '@/styles/table-theme.css'
import '@/styles/ops-tables.css'

interface JobRow { order: Order; title: string; company: string; profiles: number; matched: number; selected: number; deployed: number }
interface CandidateRow { app: Application; candidate: Candidate; title: string; company: string; owner: string }

const APP_STATUS_TEXT: Record<Application['status'], string> = { active: 'Active', deployed: 'Travelled', closed: 'Closed' }
const STATUS_RANK: Record<Application['status'], number> = { active: 0, deployed: 1, closed: 2 }
/** Where a candidate's application stands, in words: the stage, or why it closed. */
const stageText = (app: Application) => app.status === 'closed' && app.closureReason
  ? (app.closureReason === 'unmapped' ? 'Removed from this job' : closureLabels[app.closureReason])
  : `${app.currentStage}. ${stageByNo(app.currentStage).title}`

export default function ClientDetailPage() {
  const { id } = useParams()
  const store = useStore()
  const today = useAgencyToday(store.agencyTimezone || browserTimeZone())
  const snapshot = useWorkspaceReady(id ? `client:${id}` : null)
  const navigate = useNavigate()
  const client = store.clients.find((c) => c.id === id)
  const [openApp, setOpenApp] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [editing, setEditing] = useState(false)
  const [history, setHistory] = useState(false)
  const [addingCompany, setAddingCompany] = useState(false)
  const [addingJob, setAddingJob] = useState(false)
  const [employer, setEmployer] = useState('')
  // The rows each table lists (its sort and column filters applied), which it reports each time it draws: an Excel button only shows with
  // its table, so the download always has them.
  const jobView = useTableView<JobRow>([])
  const candidateView = useTableView<CandidateRow>([])

  const companies = useMemo(() => store.companies.filter((co) => co.clientId === id), [store.companies, id])
  const orders = useMemo(() => {
    const ids = new Set(companies.map((co) => co.id))
    const rank = (status: string) => (status === 'open' ? 0 : status === 'on_hold' ? 1 : 2)
    return store.orders
      .filter((order) => ids.has(order.companyId))
      .sort((a, b) => rank(a.status) - rank(b.status) || b.createdAt.localeCompare(a.createdAt))
  }, [store.orders, companies])
  const appsByOrder = useMemo(() => {
    const grouped = new Map<string, Application[]>()
    for (const application of store.applications) {
      const list = grouped.get(application.orderId)
      if (list) list.push(application)
      else grouped.set(application.orderId, [application])
    }
    return grouped
  }, [store.applications])

  if (!snapshot.ready) return <SnapshotState variant="detail" error={snapshot.error} onRetry={snapshot.retry} retryLabel="Try again" label="Loading client" />
  if (!client) {
    return (
      <EmptyState
        title="We could not find this client"
        action={<Button onClick={() => navigate('/clients')}>Back to Clients</Button>}
      />
    )
  }

  const shownOrders = employer ? orders.filter((order) => order.companyId === employer) : orders
  const primary = companies[0]
  const title = primary ? (companies.length > 1 ? `${primary.name} +${companies.length - 1}` : primary.name) : client.name
  const location = [client.city, client.country].filter(Boolean).join(', ')
  const canWork = client.status === 'active'
  const canAddJob = store.can('manage_records') && companies.length > 0
  const filedCount = companies.filter((company) => company.agreement).length
  const manyCompanies = companies.length > 1
  // New job starts with this client's company ticked: the one filtered to when it is active, else the first active one. Only active
  // companies can be given a job, so with none the button says why it is off.
  const activeCompanies = companies.filter((company) => company.status === 'active')
  const jobFor = (activeCompanies.find((company) => company.id === employer) ?? activeCompanies[0])?.id
  const jobOff = !canWork ? 'Make this client active to add a job' : !jobFor ? 'This client has no active company' : undefined

  const jobRows: JobRow[] = shownOrders.map((order) => {
    const counts = orderCounts(appsByOrder.get(order.id) ?? [])
    return {
      order, title: store.designation(order.designationId)?.title ?? 'Job', company: store.company(order.companyId)?.name ?? '',
      profiles: counts.profiles, matched: counts.matched, selected: counts.selected, deployed: counts.deployed,
    }
  })
  const candidateRows: CandidateRow[] = jobRows.flatMap((job) => (appsByOrder.get(job.order.id) ?? []).flatMap((app) => {
    const candidate = store.candidate(app.candidateId)
    if (!candidate) return []
    return [{ app, candidate, title: job.title, company: job.company, owner: store.user(candidate.ownerId ?? app.ownerId)?.name ?? '' }]
  })).sort((a, b) => STATUS_RANK[a.app.status] - STATUS_RANK[b.app.status] || b.app.updatedAt.localeCompare(a.app.updatedAt))

  // Column shares include Actions. The panel scrolls on narrow screens.
  const jobColumns: Column<JobRow>[] = [
    {
      key: 'job', header: 'Job', width: '16%', pin: 'none', sortable: true, value: (row) => row.title,
      render: (row) => <div className="cl-cell"><b title={row.title}>{row.title}</b>{manyCompanies && row.company && <span title={row.company}>{row.company}</span>}</div>,
    },
    {
      key: 'location', header: 'Location', width: '11%', sortable: true, value: (row) => [row.order.country, row.order.city].filter(Boolean).join(', '),
      render: (row) => row.order.country || row.order.city
        ? <div className="cl-cell"><b>{row.order.country || row.order.city}</b>{row.order.country && row.order.city && <span>{row.order.city}</span>}</div>
        : <span className="cl-quiet" aria-label="Location not set">—</span>,
    },
    {
      key: 'salary', header: 'Salary', width: '10%', sortable: true, value: (row) => row.order.salary ?? null,
      render: (row) => row.order.salary === null || row.order.salary === undefined
        ? <span className="cl-quiet" aria-label="Salary not set">—</span>
        : <span className="tnum" title="per month">{money(row.order.salary, row.order.currency)}</span>,
    },
    {
      key: 'openings', header: 'Openings', width: '10%', sortable: true, value: (row) => row.order.openings,
      render: (row) => <span className="cd-openings"><span className="tnum">{openingsText(row.deployed, row.order.openings)}</span><Progress done={row.deployed} total={row.order.openings} /></span>,
    },
    { key: 'profiles', header: 'Number of profiles', width: '9%', sortable: true, value: (row) => row.profiles, render: (row) => <span className="tnum">{row.profiles}</span> },
    { key: 'matched', header: 'Matched', width: '8%', sortable: true, value: (row) => row.matched, render: (row) => <span className="tnum">{row.matched}</span> },
    { key: 'selected', header: 'Selected', width: '8%', sortable: true, value: (row) => row.selected, render: (row) => <span className="tnum">{row.selected}</span> },
    {
      key: 'deadline', header: 'Deadline', width: '10%', sortable: true, value: (row) => row.order.deadline ?? '',
      render: (row) => row.order.deadline ? <span className="tnum">{dateOnlyLabel(row.order.deadline)}</span> : <span className="cl-quiet" aria-label="No deadline">—</span>,
    },
    { key: 'status', header: 'Status', width: '9%', filterable: true, value: (row) => ORDER_STATUS_TEXT[orderStatusKey(row.order, today)], render: (row) => <OrderStatusText order={row.order} today={today} /> },
    {
      key: 'actions', header: 'Actions', actions: true, pin: 'none', width: '9%',
      render: (row) => <button type="button" className="cl-open" onClick={(event) => { event.stopPropagation(); navigate(`/orders/${row.order.id}`) }} aria-label={`Open ${row.title}`}>Open<ArrowRight size={14} aria-hidden="true" /></button>,
    },
  ]

  const candidateColumns: Column<CandidateRow>[] = [
    {
      key: 'candidate', header: 'Candidate', width: '15%', pin: 'none', sortable: true, value: (row) => row.candidate.name,
      render: (row) => <span className="cd-cand">
        <Avatar name={row.candidate.name} size="sm" />
        <span className="cd-cand-text"><b title={row.candidate.name}>{row.candidate.name}</b><small title={row.candidate.phone || row.candidate.email || undefined}>{row.candidate.phone || row.candidate.email}</small></span>
      </span>,
    },
    {
      key: 'job', header: 'Job', width: '13%', sortable: true, filterable: true, value: (row) => manyCompanies ? `${row.title} · ${row.company}` : row.title,
      render: (row) => <div className="cl-cell"><b title={row.title}>{row.title}</b>{manyCompanies && row.company && <span title={row.company}>{row.company}</span>}</div>,
    },
    {
      key: 'stage', header: 'Stage', width: '17%', sortable: true, filterable: true, value: (row) => stageText(row.app),
      render: (row) => <StageMini no={row.app.currentStage} state={row.app.status === 'closed' ? 'closed' : row.app.status === 'deployed' ? 'deployed' : 'live'} />,
    },
    {
      key: 'owner', header: 'Recruiter', width: '14%', sortable: true, filterable: true, value: (row) => row.owner,
      render: (row) => row.owner ? <span className="cd-owner"><Avatar name={row.owner} size="sm" /><span title={row.owner}>{row.owner.split(' ')[0]}</span></span> : <span className="cl-quiet" aria-label="Not assigned">—</span>,
    },
    { key: 'updated', header: 'Updated', width: '12%', sortable: true, value: (row) => row.app.updatedAt, render: (row) => <span className="cl-quiet" title={dateTimeLabel(row.app.updatedAt)}>{ago(row.app.updatedAt)}</span> },
    { key: 'status', header: 'Status', width: '14%', filterable: true, value: (row) => APP_STATUS_TEXT[row.app.status], render: (row) => <StatusPill status={row.app.status} /> },
    {
      key: 'actions', header: 'Actions', actions: true, pin: 'none', width: '15%',
      render: (row) => <span className="cd-profile-actions" onClick={(event) => event.stopPropagation()}>
        <ApplicationFormButton size="sm" iconOnly candidateId={row.candidate.id} orderId={row.app.orderId} />
        <Link to={`/candidates/${row.candidate.id}`} className="cd-profile" aria-label={`Open profile of ${row.candidate.name}`}>Profile</Link>
      </span>,
    },
  ]

  // Each Excel file holds what its table lists (the company filter, the table's sort and column filters applied), numbers as numbers and
  // dates as plain dates.
  const jobsExcel = () => excelTable(excelFileName(`${title} jobs`), [
    { header: 'Job', value: (row: JobRow) => row.title },
    { header: 'Company', value: (row: JobRow) => row.company },
    { header: 'Location', value: (row: JobRow) => [row.order.country, row.order.city].filter(Boolean).join(', ') },
    { header: 'Salary (per month)', value: (row: JobRow) => row.order.salary ?? '' },
    { header: 'Currency', value: (row: JobRow) => row.order.currency },
    { header: 'Openings', value: (row: JobRow) => row.order.openings },
    { header: 'Filled', value: (row: JobRow) => row.deployed },
    { header: 'Number of profiles', value: (row: JobRow) => row.profiles },
    { header: 'Matched', value: (row: JobRow) => row.matched },
    { header: 'Selected', value: (row: JobRow) => row.selected },
    { header: 'Deadline', value: (row: JobRow) => row.order.deadline ? dateOnlyLabel(row.order.deadline) : '' },
    { header: 'Status', value: (row: JobRow) => ORDER_STATUS_TEXT[orderStatusKey(row.order, today)] },
  ], jobView.rows(), 'Jobs')
  const candidatesExcel = () => excelTable(excelFileName(`${title} candidates`), [
    { header: 'Candidate', value: (row: CandidateRow) => row.candidate.name },
    { header: 'Phone', value: (row: CandidateRow) => row.candidate.phone ?? '' },
    { header: 'Email (when no phone)', value: (row: CandidateRow) => row.candidate.phone ? '' : row.candidate.email ?? '' },
    { header: 'Job', value: (row: CandidateRow) => row.title },
    { header: 'Company', value: (row: CandidateRow) => row.company },
    { header: 'Stage', value: (row: CandidateRow) => stageText(row.app) },
    { header: 'Recruiter', value: (row: CandidateRow) => row.owner || 'Not assigned' },
    { header: 'Updated', value: (row: CandidateRow) => dateTimeLabel(row.app.updatedAt) },
    { header: 'Status', value: (row: CandidateRow) => APP_STATUS_TEXT[row.app.status] },
  ], candidateView.rows(), 'Candidates')

  return (
    <div className="cd-page">
      <Link to="/clients" className="cd-back">
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        Clients
      </Link>

      <header className="cd-head">
        <Avatar name={title} size="xl" />
        <div className="cd-head-copy">
          <h1>{title}<StatusPill status={client.status} /></h1>
          <p className="cd-sub">
            <span><UserRound size={14} aria-hidden="true" />{client.name}</span>
            {location && <span>{location}</span>}
            {companies.length > 0 && <span><AgreementPill filed={filedCount} total={companies.length} short /></span>}
          </p>
        </div>
        <div className="cd-head-actions">
          <Button icon={<History className="h-4 w-4" />} onClick={() => setHistory(true)}>History</Button>
          <Button icon={<Pencil className="h-4 w-4" />} onClick={() => setEditing(true)}>Edit client</Button>
          {store.can('delete_records') && (
            <Button variant="dangerGhost" icon={<Trash2 className="h-4 w-4" />} onClick={() => setDeleting(true)}>
              Delete
            </Button>
          )}
        </div>
      </header>

      <section aria-labelledby="cd-orders-title">
        <div className="cd-orders-head">
          <div><h2 id="cd-orders-title">Jobs &amp; candidates</h2></div>
          {(manyCompanies || canAddJob) && <div className="cd-orders-tools">
            {manyCompanies && (
              <Select aria-label="Filter jobs by company" value={employer} onChange={(event) => setEmployer(event.target.value)}>
                <option value="">All companies</option>
                {companies.map((company) => <option key={company.id} value={company.id}>{company.name}</option>)}
              </Select>
            )}
            {canAddJob && <Button variant="primary" icon={<Plus className="h-4 w-4" />} disabled={!!jobOff} title={jobOff} onClick={() => setAddingJob(true)}>New job</Button>}
          </div>}
        </div>

        {shownOrders.length === 0 ? (
          <Panel>
            <EmptyState
              title={companies.length ? `No jobs for this ${employer ? 'company' : 'client'} yet` : 'Add a company first'}
              description={companies.length ? 'Create a job: choose the job title, then fill in its requirements on the job’s page.' : 'Jobs are created for a company. Add a company first.'}
              action={companies.length
                ? (canAddJob ? <Button variant="primary" disabled={!!jobOff} title={jobOff} onClick={() => setAddingJob(true)}>New job</Button> : undefined)
                : <Button variant="primary" disabled={!canWork} onClick={() => setAddingCompany(true)}>Add company</Button>}
            />
          </Panel>
        ) : (
          <div className="cd-tables">
            <Panel flush className="cd-jobs tb-blue ops-fit">
              <PanelHeader title="Jobs" meta={`${jobRows.length} ${jobRows.length === 1 ? 'job' : 'jobs'} for this ${employer ? 'company' : 'client'}`} action={<ExcelButton table={jobsExcel} />} />
              <DataTable compact stackBelow={false} rows={jobRows} columns={jobColumns} rowKey={(row) => row.order.id} onRowClick={(row) => navigate(`/orders/${row.order.id}`)} pageSize={10} resetPageKey={employer} onView={jobView.onView} />
            </Panel>
            <Panel flush className="cd-candidates tb-blue ops-fit">
              <PanelHeader title="Candidates" meta={`${candidateRows.length} ${candidateRows.length === 1 ? 'application' : 'applications'} on these jobs, including history`}
                action={<ExcelButton table={candidatesExcel} disabled={candidateRows.length === 0} />} />
              {candidateRows.length === 0
                ? <EmptyState title="No candidates matched yet" description="Open a job and use Match candidates to add people to it." />
                : <DataTable compact stackBelow={false} rows={candidateRows} columns={candidateColumns} rowKey={(row) => row.app.id} onRowClick={(row) => setOpenApp(row.app.id)}
                  rowClassName={(row) => row.app.status === 'closed' ? 'is-closed' : undefined} pageSize={15} resetPageKey={employer} onView={candidateView.onView} />}
            </Panel>
          </div>
        )}
      </section>

      <StageModal applicationId={openApp} open={!!openApp} onClose={() => setOpenApp(null)} />
      {editing && <ClientDialog client={client} onClose={() => setEditing(false)} />}
      {addingCompany && <CompanyDialog clientId={client.id} onClose={() => setAddingCompany(false)} />}
      {addingJob && <NewJobDialog companyId={jobFor} onClose={() => setAddingJob(false)} />}
      {history && <RecordAudit kind="client" id={client.id} onClose={() => setHistory(false)} />}
      <DeleteRecordDialog
        kind="client"
        id={client.id}
        open={deleting}
        onClose={() => setDeleting(false)}
        onDeleted={() => navigate('/clients')}
        onEdit={() => setEditing(true)}
      />
    </div>
  )
}
