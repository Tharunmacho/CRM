import { useMemo, useState, type ComponentProps } from 'react'
import { useNavigate } from 'react-router-dom'
import { Building2, BriefcaseBusiness, ClipboardPenLine, Database, ListChecks, Mail, Plane, UserCheck, Users } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { WorkspaceLoading } from '@/shared/ui/page-loading'
import { SummaryCards } from '@/shared/ui/workspace'
import { cardSpeech } from '@/features/dashboard/card-text'
import { ReminderBanner } from '@/features/daily-report/reminder-banner'
import { useReportData } from '@/features/reports/report-api'
import { useCurrentProcessCount } from '@/features/daily-work/use-daily-work'
import type { LeadSummaryResponse } from '@/features/leads/lead-api'
import { DashboardGraphs } from '@/features/dashboard/components/source-graph'
import { inView, mappedApplications } from '@/features/dashboard/summary'
import { poolCountsPath, type PoolCounts } from '@/features/candidates/data-bank-pools'
import { bankChartCounts, bankDateRange, bankOverviewRows, type Period } from '@/features/dashboard/metrics'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { jobRequirementsCard, type JobRequirementsCardData } from '@/features/dashboard/job-requirements-card'
import { useTravelled } from '@/features/travelled/travelled-api'
import { EMPTY_FILTERS } from '@/features/travelled/travelled-model'
import '@/styles/dashboard-simple.css'
import '@/styles/touch-targets.css'
import { isAdminLevel } from '@/shared/model/role-labels'

type Tone = 'blue' | 'green' | 'amber' | 'violet' | 'red'
interface Card { key: string; label: string; value?: number | null; note?: string; detail?: string; icon: typeof Users; tone: Tone; to: string; danger?: boolean }

const count = (value: number | null) => value === null ? '–' : value.toLocaleString('en-IN')
const noun = (value: number | null, one: string, many: string) => value === 1 ? one : many

export default function DashboardPage() {
  const store = useStore()
  const navigate = useNavigate()
  const isTeam = isAdminLevel(store.me.role)
  const [period, setPeriod] = useState<Period>('year')
  const zone = store.agencyTimezone || 'Asia/Kolkata'
  const today = useAgencyToday(zone)
  const requirements = jobRequirementsCard(useReportData<JobRequirementsCardData>('/job-requirements?status=active&limit=1', store.me.id, '', ['job_requirements']).data)
  const leads = useReportData<LeadSummaryResponse>(`/leads/summary?scope=${isTeam ? 'all' : 'mine'}`, store.me.id, '', ['leads'])

  // Admin and MD see the whole team; staff see their own candidates.
  const candidates = useMemo(() => inView(store.candidates, { id: store.me.id, isTeam }), [store.candidates, isTeam, store.me.id])
  const inProgress = useMemo(() => mappedApplications(candidates.map(candidate => candidate.id), store.applications)
    .filter(application => application.status === 'active').length, [candidates, store.applications])
  const bankStaff = isTeam ? undefined : store.me.id
  const bankPath = bankStaff ? `/data-bank?${new URLSearchParams({ staff: bankStaff })}` : '/data-bank'
  const bankCandidates = useMemo(() => bankOverviewRows(candidates, store.applicationsFor), [candidates, store.applicationsFor])
  const range = useMemo(() => bankDateRange(period, today), [period, today])
  const counts = useMemo(() => bankChartCounts(bankCandidates, range, zone), [bankCandidates, range, zone])
  const emailFilters = new URLSearchParams({ source: 'email', added_to: range.added_to })
  if (range.added_from) emailFilters.set('added_from', range.added_from)
  if (bankStaff) emailFilters.set('staff', bankStaff)
  const emailBankPath = '/data-bank?' + emailFilters.toString()
  const bankTotal = useReportData<PoolCounts>(poolCountsPath(bankStaff), store.me.id, '', ['candidates', 'applications', 'users']).data?.all ?? null
  const leadTotal = leads.data ? leads.data.total : null
  // Travelled: everyone who has been deployed. Same number as its screen (Follow-up has no card: it is part of Tasks).
  const travelled = useTravelled(EMPTY_FILTERS, store.me.id)
  const travelledTotal = travelled.data ? travelled.data.total : null

  const currentProcess = useCurrentProcessCount({ staff: store.can('all_reports') ? 'all' : undefined }).data?.total ?? null
  const cards: Card[] = [
    { key: 'inbox', label: 'Email in Data Bank', value: counts.sources.email, icon: Mail, tone: 'blue', to: emailBankPath },
    { key: 'requirements', label: 'Job requirements', value: requirements.value, note: requirements.note, danger: requirements.danger, icon: ClipboardPenLine, tone: 'blue', to: '/job-requirements?view=active' },
    { key: 'clients', label: 'Clients', value: store.clients.length, note: `${noun(store.clients.length, 'client', 'clients')} created`, icon: Building2, tone: 'green', to: '/clients?all=1' },
    { key: 'jobs', label: 'Jobs', value: store.orders.length, note: `${noun(store.orders.length, 'job', 'jobs')} created`, icon: BriefcaseBusiness, tone: 'amber', to: '/jobs?all=1' },
    { key: 'candidates', label: 'Matched candidates', value: inProgress, note: 'in progress', icon: UserCheck, tone: 'violet', to: '/mapped' },
    { key: 'leads', label: 'Lead sheet', value: leadTotal, note: `${noun(leadTotal, 'lead', 'leads')} on the sheet`, icon: Users, tone: 'blue', to: '/leads' },
    { key: 'databank', label: 'Data Bank', value: bankTotal, note: `${noun(bankTotal, 'resume', 'resumes')} stored`, icon: Database, tone: 'blue', to: bankPath },
    { key: 'tasks', label: 'Tasks', value: currentProcess, note: 'candidates in current process', icon: ListChecks, tone: 'blue', to: '/tasks' },
    { key: 'travelled', label: 'Travelled', value: travelledTotal, note: travelledTotal === null ? 'loading' : `${noun(travelledTotal, 'candidate', 'candidates')} deployed`, icon: Plane, tone: 'green', to: '/travelled' },
  ]

  // Navigation-only cards use their label for both the tooltip and the spoken name.
  const items: ComponentProps<typeof SummaryCards>['items'] = cards.map(card => {
    const value = card.value === undefined ? null : count(card.value)
    const text = value === null ? card.label : cardSpeech(card.label, value, card.note ?? '', card.detail)
    return { label: card.label, value, icon: card.icon, tone: card.danger ? 'red' : card.tone, danger: card.danger, href: card.to, onOpen: () => navigate(card.to), title: text, ariaLabel: text }
  })

  if (!store.workspaceLoaded) return <WorkspaceLoading error={store.workspaceError} onRetry={store.retryWorkspace} />

  return <div className="dashref dashsimple">
    <ReminderBanner />
    <header className="ds-head">
      <h1>Dashboard</h1>
    </header>
    {leads.error && <div role="alert" className="ds-error">{leads.error}<button type="button" onClick={leads.refresh}>Try again</button></div>}
    <div className="ds-summary"><SummaryCards items={items} /></div>
    <DashboardGraphs counts={counts} bankPath={bankPath} period={period} setPeriod={setPeriod} />
  </div>
}
