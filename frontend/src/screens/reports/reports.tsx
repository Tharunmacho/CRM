import { lazy } from 'react'
import { Navigate, useSearchParams } from 'react-router-dom'
import { useStore } from '@/shared/state/crm-store'
import { Tabs } from '@/shared/ui/overlay'
import DailyReportPage, { type ReportView } from '@/features/daily-report/daily-report-page'
import { ReportsHeader } from '@/features/daily-report/reports-header'
import { AttendanceReportTab } from '@/features/daily-report/report-attendance-tab'
import { candidateActivityRedirect, pageTabFromParams, pageTabs, paramsForPageTab, withStatementTab, type PageTab } from '@/features/reports/report-tabs'
import { isAdminLevel } from '@/shared/model/role-labels'
import { ClientTrackerReport } from '@/features/reports/client-tracker'
import { MonthlyStatementReport } from '@/features/reports/monthly-statement'
import { TaskReport } from '@/features/reports/task-report'
import { ReportAsk } from '@/features/reports/report-ask'
import '@/styles/tasks-page.css'
import '@/styles/daily-work.css'
import '@/styles/daily-report.css'

const CustomReports = lazy(() => import('@/features/reports/custom-reports'))
const OtherReports = lazy(() => import('./other-reports'))

export default function ReportsPage() {
  const { me } = useStore()
  return <ReportsWorkspace key={`${me.id}:${me.role}`} />
}

function ReportsWorkspace() {
  const store = useStore()
  const [params, setParams] = useSearchParams()
  const accounts = store.can('view_invoices')
  const statement = isAdminLevel(store.me.role)   // the Monthly statement (what salaries are based on) is the Admin's and the MD's alone
  const redirect = candidateActivityRedirect(params)   // old Client status bookmarks now open the Task report
  if (redirect) return <Navigate to={{ search: redirect.toString() }} replace />
  const tab = pageTabFromParams(params, accounts, undefined, statement)
  const choose = (key: string) => setParams(paramsForPageTab(params, key as PageTab))
  // The search bar ("passport to be collected", "all client wise") sits above the tabs on every tab; its answer opens under it.
  const tabs = <><ReportAsk /><Tabs className="dw-tabs" tabs={withStatementTab(pageTabs(accounts), statement)} active={tab} onChange={choose} /></>
  // One DailyReportPage element for the period views: its period, staff and client choices survive moving between them. The Task report is the
  // client's candidate sheet (no number matrices), drawn below with the other tabs.
  const view: ReportView | null = tab === 'lead' || tab === 'todo' ? tab : null
  if (view) return <DailyReportPage view={view} tabs={tabs} />
  return <div className="tk dw">
    <ReportsHeader />
    {tabs}
    {tab === 'daily' ? <TaskReport /> : tab === 'custom' ? <CustomReports /> : tab === 'attendance' ? <AttendanceReportTab /> : tab === 'tracker' ? <ClientTrackerReport /> : tab === 'statement' ? <MonthlyStatementReport /> : <OtherReports embedded />}
  </div>
}
