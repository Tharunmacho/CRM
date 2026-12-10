import { useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { browserTimeZone } from '@/shared/lib/task-time'
import { EmptyState, PageHeader } from '@/shared/ui/display'
import { Button } from '@/shared/ui/primitives'
import { SnapshotState } from '@/shared/ui/page-loading'
import { JobDetailsPanel } from '@/features/jobs/components/job-details-panel'
import { orderCounts } from '@/features/jobs/order-counts'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { useWorkspaceReady } from '@/features/master-data/use-workspace-ready'
import { newJobDraft, titleProblem } from '@/features/jobs/new-job'
import '@/styles/jobs.css'

/** A job not made yet has no candidates. */
const NO_CANDIDATES = orderCounts([])

/**
 * A job not made yet (/orders/new?title=…&client=…, opened by the New job dialog): the Job details card in create mode, with the title
 * chosen there. The client and the requirements are chosen here and nothing is saved before Create job; Cancel goes back to Jobs.
 */
export function NewJobPage() {
  const store = useStore()
  const navigate = useNavigate()
  const location = useLocation()
  const today = useAgencyToday(store.agencyTimezone || browserTimeZone())
  const snapshot = useWorkspaceReady('order:new')
  const [section, setSection] = useState('job')
  const draft = newJobDraft(location.search)

  if (!snapshot.ready) return <SnapshotState variant="detail" error={snapshot.error} onRetry={snapshot.retry} retryLabel="Try again" label="Loading" />
  if (!store.can('manage_records') || titleProblem(draft.title)) {
    return <EmptyState title="Start a new job from Jobs" description="Choose New job on the Jobs page and pick the job title first."
      action={<Button onClick={() => navigate('/jobs')}>Back to Jobs</Button>} />
  }
  return (
    <div className="jv">
      <Link to="/jobs" className="jv-back">
        <ArrowLeft className="h-3.5 w-3.5" />
        Jobs
      </Link>
      <PageHeader title={draft.title} />
      <JobDetailsPanel draft={draft} stats={NO_CANDIDATES} today={today} editing section={section} onSectionChange={setSection} onDone={() => navigate('/jobs')} />
    </div>
  )
}
