import { Button } from '@/shared/ui/primitives'
import { Dialog } from '@/shared/ui/overlay'
import { DialogMark } from '@/features/master-data/components/dialog-mark'
import { JobDetailsPanel } from '@/features/jobs/components/job-details-panel'
import '@/styles/jobs-simple.css'
import '@/styles/touch-targets.css'

/** Removing a candidate from a job closes their application there; the candidate is not deleted. */
export function UnmapCandidateDialog({ name, saving, error, onClose, onConfirm }: { name: string; saving: boolean; error: string; onClose: () => void; onConfirm: () => void }) {
  return <Dialog open onClose={() => { if (!saving) onClose() }} title="Remove this candidate from the job?"
    description="This closes their application on this job and cancels its open tasks. The candidate is back on the Tasks list and can be matched to another job."
    footer={<><Button variant="ghost" disabled={saving} onClick={onClose}>Keep on job</Button><Button variant="danger" disabled={saving} onClick={onConfirm}>{saving ? 'Removing…' : 'Remove from job'}</Button></>}>
    <DialogMark />
    <p className="text-sm text-ink-600">Stages {name} has already done stay on record. If you match them again later, they start again at Stage 1.</p>
    {error && <p role="alert" className="mt-3 text-sm text-stamp-700">{error}</p>}
  </Dialog>
}

/**
 * New job: a popup in two steps, the job title and then every detail of the job (the client or clients, the requirements, the place and
 * the interview), all in the Job details form's create mode, so the fields are the job page's own. Nothing is saved before Create job.
 * `companyId` (New job on a client's page) has that client ticked from the start; `designationId` (New job inside a job title's list
 * on Jobs) has that title chosen, so the popup opens on the details.
 */
export function NewJobDialog({ companyId, designationId, onClose }: { companyId?: string; designationId?: string; onClose: () => void }) {
  return <JobDetailsPanel create={{ companyId, designationId }} editing onDone={onClose} />
}
