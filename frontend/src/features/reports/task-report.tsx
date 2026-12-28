import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useStore } from '@/shared/state/crm-store'
import { MyDayCard } from '@/features/daily-report/my-day-card'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { AGENCY_TIMEZONE } from '@/features/daily-report/daily-report-view'
import { ClientStatusReport } from './client-status'
import '@/styles/daily-work.css'
import '@/styles/daily-report.css'

/**
 * The Reports screen's Task report: the client's row-by-row candidate sheet (the former Client status: Client / Job / Recruiter / Stage
 * filters, its own Excel file), not the number matrices. A recruiter (no `all_reports`: their own report, scope 'self') still closes the day
 * here with the "My day" card under the sheet; the end-of-day reminder's link (?focus=myday) brings it into view.
 */
export function TaskReport() {
  const store = useStore()
  const [params] = useSearchParams()
  const timeZone = store.agencyTimezone || AGENCY_TIMEZONE
  const today = useAgencyToday(timeZone)
  const self = !store.can('all_reports')
  const [submissions, setSubmissions] = useState(0)
  return <>
    <ClientStatusReport title="Task report" taskReport />
    {self && <div className="dwr-body">
      <MyDayCard today={today} timeZone={timeZone} refreshKey={submissions} onSubmitted={() => setSubmissions(count => count + 1)} focus={params.get('focus') === 'myday'} />
    </div>}
  </>
}
