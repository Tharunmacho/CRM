import { lazy } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useStore } from '@/shared/state/crm-store'
import { Tabs } from '@/shared/ui/overlay'
import DailyReportPage, { type ReportView } from '@/features/daily-report/daily-report-page'
import { ReportsHeader } from '@/features/daily-report/reports-header'
import { AttendanceReportTab } from '@/features/daily-report/report-attendance-tab'
import { pageTabFromParams, pageTabs, paramsForPageTab, withStatementTab, type PageTab } from '@/features/reports/report-tabs'
import { isAdminLevel } from '@/shared/model/role-labels'
import { ClientTrackerReport } from '@/features/reports/client-tracker'
import { MonthlyStatementReport } from '@/features/reports/monthly-statement'
import { ClientStatusReport } from '@/features/reports/client-status'
import '@/styles/tasks-page.css'
import '@/styles/daily-work.css'
import '@/styles/daily-report.css'

const CustomReports = lazy(() => import('@/features/reports/custom-reports'))
const OtherReports = lazy(() => import('./other-reports'))

/**
 * Reports: Task report (the 13 stages, recruiter by recruiter), Lead sheet report, Attendance and the Client tracker (the running sheet of
 * placements by client, with its Excel file; ?tab=tracker), Client status (the candidates each client approved and where each one is with
 * passport, offer and visa; ?tab=client-status), for the Admin and the MD the Monthly statement (?tab=statement: the month-end sheet
 * per employee that salaries are based on, with its Excel file), and for the admin a quiet Accounts tab with the fee and advance collections.
 * The earlier reports are not shown (SHOW_LEGACY_REPORTS in report-tabs.ts brings them back). The tab is in the address
 * (?tab=lead|attendance|tracker|accounts); no tab is the Task report (an old ?tab=stages link too), and an older link that names a person
 * (/staff-report, "View staff report") opens the Task report filtered to that person.
 */
export default function ReportsPage() {
  const { me } = useStore()
  return <ReportsWorkspace key={`${me.id}:${me.role}`} />
}

function ReportsWorkspace() {
  const store = useStore()
  const [params, setParams] = useSearchParams()
  const accounts = store.can('view_invoices')
  const statement = isAdminLevel(store.me.role)   // the Monthly statement (what salaries are based on) is the Admin's and the MD's alone
  const tab = pageTabFromParams(params, accounts, undefined, statement)
  const choose = (key: string) => setParams(paramsForPageTab(params, key as PageTab))
  const tabs = <Tabs className="dw-tabs" tabs={withStatementTab(pageTabs(accounts), statement)} active={tab} onChange={choose} />
  // One DailyReportPage element for the period views: its period, staff and client choices survive moving between them.
  const view: ReportView | null = tab === 'daily' || tab === 'lead' || tab === 'todo' ? tab : null
  if (view) return <DailyReportPage view={view} tabs={tabs} />
  return <div className="tk dw">
    <ReportsHeader />
    {tabs}
    {tab === 'custom' ? <CustomReports /> : tab === 'attendance' ? <AttendanceReportTab /> : tab === 'tracker' ? <ClientTrackerReport /> : tab === 'client-status' ? <ClientStatusReport /> : tab === 'statement' ? <MonthlyStatementReport /> : <OtherReports embedded />}
  </div>
}
