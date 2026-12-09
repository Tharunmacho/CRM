import { useEffect, useMemo, useState } from 'react'
import { canWorkCandidate } from '@/features/candidates/candidate-access'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ApplicationFormButton } from '@/features/application-form/components/application-form-button'
import { AlertTriangle, ArrowLeft, ArrowRight, ClipboardCopy, History, Link2, Pause, Play, Target, Trash2, Unlink, UserCheck, Users } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { browserTimeZone } from '@/shared/lib/task-time'
import { dateOnlyLabel, dateTimeLabel } from '@/shared/lib/format'
import { excelFileName, excelTable } from '@/shared/lib/excel-table'
import { useStore } from '@/shared/state/crm-store'
import { closureLabels, stageByNo } from '@/shared/workflow/stages'
import type { ClosureReason } from '@/shared/model/types'
import type { Application } from '@/shared/model/types'
import { EmptyState, PageHeader, Panel, PanelHeader } from '@/shared/ui/display'
import { Button, SearchInput } from '@/shared/ui/primitives'
import { SummaryCards } from '@/shared/ui/workspace'
import { DataTable, useTableView, type Column } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import '@/styles/table-theme.css'
import { StageModal } from '@/features/workflow/components/stage-modal'
import { DeleteJobDialog } from '@/features/jobs/components/delete-job-dialog'
import { canDeleteOrder } from '@/features/jobs/order-delete'
import { CandidateMatchDrawer } from '@/features/jobs/components/candidate-match-drawer'
import { UnmapCandidateDialog } from '@/features/jobs/components/job-dialogs'
import { JobDetailsPanel } from '@/features/jobs/components/job-details-panel'
import { Avatar, StageMini } from '@/features/jobs/components/identity'
import { ActionMenu, DueChip, MenuButton, OrderStatusText } from '@/features/jobs/components/order-parts'
import { daysToDeadline, isOverdue } from '@/features/jobs/order-meta'
import { useOrderActions } from '@/features/jobs/use-order-actions'
import { isMatched, isSelected, orderCounts } from '@/features/jobs/order-counts'
import { RecordAudit } from '@/features/master-data/components/record-audit'
import { useWorkspaceReady } from '@/features/master-data/use-workspace-ready'
import { SnapshotState } from '@/shared/ui/page-loading'
import '@/styles/jobs.css'
import '@/styles/ops-tables.css'

type AppFilter = 'all' | 'active' | 'selected' | 'deployed' | 'closed'
const FILTERS: [AppFilter, string][] = [['all', 'All'], ['active', 'Active'], ['selected', 'Selected'], ['deployed', 'Deployed'], ['closed', 'Closed']]
/** Plain wording for why a candidate's application closed. */
const closureText = (reason: ClosureReason) => (reason === 'unmapped' ? 'Removed from this job' : closureLabels[reason])
const APP_STATUS: Record<Application['status'], { text: string; tone: string }> = {
  active: { text: 'Active', tone: 's-open' },
  deployed: { text: 'Deployed', tone: 's-filled' },
  closed: { text: 'Closed', tone: 's-closed' },
}

/** One job's page. Keyed by the job, so moving from one job to another starts clean (no half-made edit carries over). */
export default function OrderDetailPage() {
  const { id } = useParams()
  return <OrderDetail key={id} id={id} />
}

/**
 * The job: its progress, its details (shown, and edited in place: Edit, or ?edit=1 when the New job dialog has just made it) and the
 * candidates matched to it, as a table with an Excel download.
 */
function OrderDetail({ id }: { id?: string }) {
  const store = useStore()
  const today = useAgencyToday(store.agencyTimezone || browserTimeZone())
  const snapshot = useWorkspaceReady(id ? `order:${id}` : null)
  const navigate = useNavigate()
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const actions = useOrderActions(today)
  const order = store.orders.find((o) => o.id === id)

  const [matching, setMatching] = useState(false)
  const [openApp, setOpenApp] = useState<string | null>(null)
  const [unmapping, setUnmapping] = useState<string | null>(null)
  const [unmapSaving, setUnmapSaving] = useState(false)
  const [unmapError, setUnmapError] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [editing, setEditing] = useState(() => params.get('edit') === '1' && store.can('manage_records'))
  // Just made by the New job dialog: the details form says what to fill in, and its currency follows the country until one is picked.
  const [fresh, setFresh] = useState(() => !!(location.state as { newJob?: unknown } | null)?.newJob)
  const [history, setHistory] = useState(false)
  const [filter, setFilter] = useState<AppFilter>('all')
  const [query, setQuery] = useState('')

  // ?edit=1 opens the details form once (for someone who may edit jobs); it is then taken off the address, so a reload or Back shows
  // the saved job.
  useEffect(() => {
    if (params.get('edit') !== '1') return
    if (store.can('manage_records')) setEditing(true)
    const next = new URLSearchParams(params)
    next.delete('edit')
    setParams(next, { replace: true })
  }, [params, setParams])

  const orderId = order?.id
  const apps = useMemo(() => store.applications.filter((a) => a.orderId === orderId), [store.applications, orderId])
  const visibleApps = useMemo(() => {
    const q = query.trim().toLowerCase()
    return apps.filter((a) => {
      if (filter === 'active' && !isMatched(a)) return false
      if (filter === 'selected' && !isSelected(a)) return false
      if (filter === 'deployed' && a.status !== 'deployed') return false
      if (filter === 'closed' && a.status !== 'closed') return false
      if (!q) return true
      const candidate = store.candidate(a.candidateId)
      return [candidate?.name, candidate?.phone, store.user(candidate?.ownerId ?? '')?.name].some((value) => (value ?? '').toLowerCase().includes(q))
    })
  }, [apps, filter, query, store.candidates, store.users])
  const matchedView = useTableView(visibleApps)

  if (!snapshot.ready) return <SnapshotState variant="detail" error={snapshot.error} onRetry={snapshot.retry} retryLabel="Try again" label="Loading job" />
  if (!order) {
    return (
      <EmptyState
        title="We could not find this job"
        description="It may have been deleted."
        action={<Button onClick={() => navigate('/jobs')}>Back to Jobs</Button>}
      />
    )
  }

  const client = store.company(order.companyId)
  const designation = store.designation(order.designationId)
  if (!client || !designation) return <EmptyState title="This job's company or job title is missing" description="Refresh the page to load the latest records." action={<Button onClick={snapshot.retry}>Refresh</Button>} />
  const canMatch = order.status === 'open'
  const counts = orderCounts(apps)
  const deployedCount = counts.deployed
  const unmapApp = apps.find((a) => a.id === unmapping)
  const place = [order.city, order.country].filter(Boolean).join(', ')
  const overdue = isOverdue(order, today)
  const late = daysToDeadline(order.deadline, today)
  const busy = actions.busyId === order.id
  const startEdit = () => {
    setEditing(true)
    window.requestAnimationFrame(() => document.getElementById('job-details')?.scrollIntoView({ block: 'start', behavior: 'smooth' }))
  }
  const doneEditing = () => { setEditing(false); setFresh(false) }

  const copyShortlist = async () => {
    const lines = apps.filter((a) => a.status !== 'closed').map((a, index) => {
      const candidate = store.candidate(a.candidateId)
      const stage = a.status === 'deployed' ? 'Deployed' : `Stage ${a.currentStage}, ${stageByNo(a.currentStage).title}`
      return `${index + 1}. ${candidate?.name ?? 'Candidate'}${candidate?.phone ? ` (${candidate.phone})` : ''} · ${stage} · Recruiter ${store.user(candidate?.ownerId ?? '')?.name ?? 'unassigned'}`
    })
    const text = [
      `Shortlist for ${designation.title}, ${client.name}`,
      `Openings: ${order.openings} · Deployed: ${deployedCount} · Matched: ${counts.matched} · Selected: ${counts.selected}`,
      '',
      ...(lines.length ? lines : ['No candidates are matched to this job yet.']),
    ].join('\n')
    try { await navigator.clipboard.writeText(text); store.notify('Shortlist copied') }
    catch { store.notify('The shortlist could not be copied. Copy it from the table instead.', 'warn') }
  }

  // Column shares include space for all three row actions.
  const matchedColumns: Column<Application>[] = [
    {
      key: 'candidate',
      pin: 'none',
      header: 'Candidate',
      sortable: true,
      align: 'center',
      width: '22%',
      value: (a) => store.candidate(a.candidateId)?.name ?? '',
      render: (a) => {
        const c = store.candidate(a.candidateId)
        return (
          <div className="jv-person">
            <Avatar name={c?.name ?? '?'} />
            <div className="min-w-0">
              <p className="jv-cell-title truncate">{c?.name ?? 'Candidate not found'}</p>
              <p className="jv-cell-sub ident">{c?.phone ?? a.candidateId}</p>
            </div>
          </div>
        )
      },
    },
    {
      key: 'stage',
      header: 'Stage',
      width: '22%',
      sortable: true,
      filterable: true,
      value: (a) =>
        a.status === 'closed' && a.closureReason
          ? closureText(a.closureReason)
          : `${a.currentStage}. ${stageByNo(a.currentStage).title}`,
      render: (a) => (
        <div className="jv-stage-cell">
          <StageMini no={a.currentStage} closed={a.status === 'closed'} />
          {a.status === 'closed' && a.closureReason && <span className="jv-stage-note">{closureText(a.closureReason)}</span>}
        </div>
      ),
    },
    {
      key: 'owner',
      header: 'Recruiter',
      width: '14%',
      sortable: true,
      filterable: true,
      value: (a) => store.user(store.candidate(a.candidateId)?.ownerId ?? '')?.name ?? '',
      render: (a) => {
        const owner = store.user(store.candidate(a.candidateId)?.ownerId ?? '')?.name
        return owner ? <span className="jv-owner" title={owner}><Avatar name={owner} size="sm" />{owner.split(' ')[0]}</span> : <span className="text-ink-400">Not assigned</span>
      },
    },
    {
      key: 'updated',
      header: 'Updated',
      width: '12%',
      sortable: true,
      value: (a) => a.updatedAt,
      render: (a) => <span className="jv-updated">{dateTimeLabel(a.updatedAt)}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      width: '14%',
      filterable: true,
      value: (a) => a.status,
      render: (a) => <span className={cn('jv-status', APP_STATUS[a.status].tone)}><i aria-hidden="true" />{APP_STATUS[a.status].text}</span>,
    },
    {
      key: 'actions',
      header: 'Actions',
      actions: true,
      width: '16%',
      pin: 'none',
      render: (a) => (
        <div className="jv-row-actions" onClick={(e) => e.stopPropagation()}>
          {a.status === 'active' && store.can('map_candidates') && canWorkCandidate(store.me, store.candidate(a.candidateId)) && (
            <button
              type="button"
              onClick={() => { setUnmapping(a.id); setUnmapError('') }}
              aria-label={`Remove ${store.candidate(a.candidateId)?.name ?? 'candidate'} from this job`}
              title="Remove from job"
              className="jv-icon-btn"
            >
              <Unlink size={15} aria-hidden="true" />
            </button>
          )}
          <ApplicationFormButton size="sm" iconOnly candidateId={a.candidateId} orderId={a.orderId} />
          <button type="button" className="jv-open-btn is-icon" aria-label={`Open stages for ${store.candidate(a.candidateId)?.name ?? 'candidate'}`} title="Open stages" onClick={() => setOpenApp(a.id)}>
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        </div>
      ),
    },
  ]

  // The Excel download holds the candidates as the table lists them (the status chips, the search, its sort and column filters applied),
  // with the phone in its own column.
  const matchedExcel = () => excelTable(excelFileName(`${designation.title} ${client.name} candidates`), [
    { header: 'Candidate', value: (a: Application) => store.candidate(a.candidateId)?.name ?? 'Candidate not found' },
    { header: 'Phone', value: (a: Application) => store.candidate(a.candidateId)?.phone ?? '' },
    { header: 'Stage', value: (a: Application) => a.status === 'closed' && a.closureReason ? closureText(a.closureReason) : `${a.currentStage}. ${stageByNo(a.currentStage).title}` },
    { header: 'Recruiter', value: (a: Application) => store.user(store.candidate(a.candidateId)?.ownerId ?? '')?.name ?? 'Not assigned' },
    { header: 'Updated', value: (a: Application) => dateTimeLabel(a.updatedAt) },
    { header: 'Status', value: (a: Application) => APP_STATUS[a.status].text },
  ], matchedView.rows(), 'Candidates')

  return (
    <div className="jv">
      <Link to="/jobs" className="jv-back">
        <ArrowLeft className="h-3.5 w-3.5" />
        Jobs
      </Link>

      <PageHeader
        title={designation.title}
        description={[client.name, place].filter(Boolean).join(' · ')}
        actions={
          <>
            <Button variant="primary" icon={<Link2 className="h-4 w-4" />} disabled={!canMatch} title={canMatch ? undefined : 'Matching is off while the job is not open'} onClick={() => setMatching(true)}>Match candidates</Button>
            <Button icon={<History className="h-4 w-4" />} onClick={() => setHistory(true)}>History</Button>
            <ActionMenu label="More actions for this job" text="More">
              {(close) => (
                <>
                  {order.status === 'open' && <MenuButton icon={<Pause size={15} />} onClick={() => { close(); void actions.setStatus(order, 'on_hold') }}>Put on hold</MenuButton>}
                  {order.status === 'on_hold' && <MenuButton icon={<Play size={15} />} onClick={() => { close(); void actions.setStatus(order, 'open') }}>Start matching again</MenuButton>}
                  <MenuButton icon={<ClipboardCopy size={15} />} onClick={() => { close(); void copyShortlist() }}>Copy shortlist</MenuButton>
                  {canDeleteOrder(store.me?.role) && <MenuButton danger icon={<Trash2 size={15} />} onClick={() => { close(); setDeleting(true) }}>Delete job</MenuButton>}
                </>
              )}
            </ActionMenu>
          </>
        }
      >
        <div className="jv-meta">
          <OrderStatusText order={order} today={today} />
          <DueChip order={order} today={today} />
          <span className="jv-meta-progress" title={`${deployedCount} of ${order.openings} openings deployed`}>
            <span className="jv-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, order.openings ? (deployedCount / order.openings) * 100 : 0)}%` }} /></span>
            {deployedCount} of {order.openings} deployed
          </span>
        </div>
      </PageHeader>

      {overdue && (
        <div className="jv-alert" role="alert">
          <div className="jv-alert-copy">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>{late === 0 ? 'This job is due today' : `The deadline passed ${Math.abs(late ?? 0)} ${Math.abs(late ?? 0) === 1 ? 'day' : 'days'} ago`}</strong>
              <span>The deadline was {dateOnlyLabel(order.deadline)}. Extend it, or edit the job to put it on hold or close it.</span>
            </div>
          </div>
          <div className="jv-alert-actions">
            <span>Extend by</span>
            {[7, 15, 30].map((days) => <Button key={days} size="sm" disabled={busy} onClick={() => void actions.extend(order, days)}>+{days} days</Button>)}
            <Button size="sm" disabled={busy} onClick={startEdit}>Choose date</Button>
          </div>
        </div>
      )}

      <SummaryCards
        items={[
          { label: 'Openings', value: order.openings, detail: 'People needed', icon: Users },
          { label: 'Matched', value: counts.matched, detail: 'Active applications', icon: Link2, onSelect: () => setFilter(filter === 'active' ? 'all' : 'active'), active: filter === 'active' },
          { label: 'Selected', value: counts.selected, detail: 'Past the interview stage', icon: Target, onSelect: () => setFilter(filter === 'selected' ? 'all' : 'selected'), active: filter === 'selected' },
          { label: 'Deployed', value: deployedCount, detail: `${counts.closed} closed`, icon: UserCheck, onSelect: () => setFilter(filter === 'deployed' ? 'all' : 'deployed'), active: filter === 'deployed' },
        ]}
      />

      <JobDetailsPanel order={order} stats={counts} today={today} editing={editing} fresh={fresh} onEdit={startEdit} onDone={doneEditing} />

      <Panel flush className="jv-matched tb-blue ops-fit ops-matched">
        <PanelHeader
          title="Matched candidates"
          meta={`${counts.profiles} ${counts.profiles === 1 ? 'profile' : 'profiles'} on this job · ${apps.length} ${apps.length === 1 ? 'application' : 'applications'} including history`}
          action={<>
            <ExcelButton table={matchedExcel} disabled={visibleApps.length === 0} />
            <Button variant="primary" icon={<Link2 className="h-4 w-4" />} disabled={!canMatch} onClick={() => setMatching(true)}>Match candidates</Button>
          </>}
        />
        {!canMatch && <div role="status" className="jv-notice"><p>You cannot match new candidates because this job is {order.status === 'on_hold' ? 'on hold' : order.status}. Candidates already matched stay on the job.</p></div>}
        {apps.length > 0 && (
          <div className="jv-matched-tools">
            <span className="jv-filters-label">Filters</span>
            <div className="jv-chips-row" role="group" aria-label="Show candidates by status">
              {FILTERS.map(([key, label]) => <button key={key} type="button" className={cn('jv-chip', filter === key && 'is-on')} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}
            </div>
            <SearchInput value={query} onChange={setQuery} placeholder="Search candidate or recruiter" className="jv-search" />
          </div>
        )}
        {apps.length === 0 ? (
          <EmptyState
            icon={<Users size={30} strokeWidth={1.4} />}
            title="No candidates matched yet"
            action={<Button variant="primary" icon={<Link2 className="h-4 w-4" />} disabled={!canMatch} onClick={() => setMatching(true)}>Match candidates</Button>}
          />
        ) : visibleApps.length === 0 ? (
          <EmptyState
            icon={<Users size={30} strokeWidth={1.4} />}
            title="No candidates in this view"
            description="Try a different status or search. Or show everyone on this job."
            action={<Button onClick={() => { setFilter('all'); setQuery('') }}>Show all candidates</Button>}
          />
        ) : (
          <DataTable
            stackBelow={false}
            rows={visibleApps}
            columns={matchedColumns}
            rowKey={(a) => a.id}
            onRowClick={(a) => setOpenApp(a.id)}
            pageSize={15}
            resetPageKey={`${filter}:${query}`}
            onView={matchedView.onView}
          />
        )}
      </Panel>

      {matching && <CandidateMatchDrawer key={order.id} onClose={() => setMatching(false)} orderId={order.id} />}

      {unmapping && (
        <UnmapCandidateDialog
          name={store.candidate(unmapApp?.candidateId ?? '')?.name ?? 'This candidate'}
          saving={unmapSaving}
          error={unmapError}
          onClose={() => setUnmapping(null)}
          onConfirm={async () => {
            if (!unmapping || unmapSaving) return
            setUnmapSaving(true); setUnmapError('')
            try { await store.unmap(unmapping); setUnmapping(null) }
            catch (error) { setUnmapError(error instanceof Error ? error.message : 'We could not remove the candidate. Please try again.') }
            finally { setUnmapSaving(false) }
          }}
        />
      )}

      <StageModal applicationId={openApp} open={!!openApp} onClose={() => setOpenApp(null)} />
      {history && <RecordAudit kind="order" id={order.id} onClose={() => setHistory(false)} />}
      <DeleteJobDialog
        orderId={order.id}
        open={deleting}
        onClose={() => setDeleting(false)}
        onDeleted={() => navigate('/jobs')}
        onEdit={startEdit}
      />
    </div>
  )
}
