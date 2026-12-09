import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Loader2, Lock, Unlink } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { roleWord } from '@/shared/model/role-labels'
import { Button, Select } from '@/shared/ui/primitives'
import { SuggestInput } from '@/shared/ui/suggest-input'
import { FORM_OPTION_CATEGORIES, labelFor } from '@/features/form-options/form-options-model'
import { useFormOptions } from '@/features/form-options/use-form-options'
import { fromResumeIntake } from '@/features/candidates/job-title'
import { assignmentClientLabel } from '@/features/clients/client-label'
import { FormOptionSelect } from './form-option-select'
import { PICKERS_LOCKED_TEXT, cleanAgencyName, jobOptionText, jobUnavailableReason } from '../form-model'
import { applicationOptions, applicationOptionText } from '../paper-model'
import type { ApplicationRef, AssignmentChange, AssignmentData } from '../types'
import type { AssignmentField } from '../use-application-form'

const NOT_SET = <span className="af-assign-empty">Not set</span>
const NOT_ASSIGNED_TEXT = <span className="af-assign-empty">Not assigned</span>

/** One labelled slot of the block: the label with its saving mark, the control, then the inline error. */
function Field({ id, label, saving, error, hint, children }: { id: string; label: string; saving?: boolean; error?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className={cn('af-assign-field', error && 'has-error')} data-assign={id}>
      <div className="af-assign-label">
        <label htmlFor={`af-assign-${id}`}>{label}</label>
        {saving && <span className="af-assign-saving" role="status"><Loader2 aria-hidden="true" />Saving</span>}
      </div>
      {children}
      {error ? <p className="af-note is-error" role="alert">{error}</p> : hint ? <p className="af-note">{hint}</p> : null}
    </div>
  )
}

/**
 * What this candidate is for: Client, Job, Source, Agency and Recruiter, always at the top of the form. Each pick is saved at once;
 * the value shows immediately and goes back to the old one, with the server's sentence under the field, when the server refuses.
 * Picking a client only narrows the Job list: the change is saved when a job is chosen, because the job is what implies the client.
 */
export function AssignmentBar({
  assignment,
  saving,
  errors,
  onChange,
  applications = [],
  activeApplicationId = '',
  onSwitchApplication,
  stageControl,
  jobTitleControl,
  sourceDetail,
  canManageJobs = false,
  pickersLocked = false,
  onUnmap,
}: {
  assignment: AssignmentData
  saving: Partial<Record<AssignmentField, boolean>>
  errors: Partial<Record<AssignmentField, string>>
  onChange: (field: AssignmentField, change: AssignmentChange) => void
  /** The candidate's applications, when there are several: the Job list shows them first, and picking one switches the view to it. */
  applications?: ApplicationRef[]
  activeApplicationId?: string
  onSwitchApplication?: (applicationId: string) => void
  sourceDetail?: string
  jobTitleControl?: ReactNode
  stageControl?: ReactNode
  canManageJobs?: boolean
  /** The placement is past prescreening: Client and Job show as locked values (the server would refuse a change) and Unmap is offered. */
  pickersLocked?: boolean
  /** Opens the existing "remove from this job" confirmation; only for people who can work the candidate. */
  onUnmap?: () => void
}) {
  const { options, can } = assignment
  const [clientId, setClientId] = useState(assignment.client?.id ?? '')
  // The client follows the server (a colleague changed the job, or the save was answered); a pick that is not saved yet is kept.
  const serverClientId = assignment.client?.id ?? ''
  useEffect(() => setClientId(serverClientId), [serverClientId])

  const client = options.clients.find((item) => item.id === clientId)
  const editJob = can.job
  const locked = editJob && pickersLocked
  const jobs = useMemo(() => {
    const list = [...(client?.jobs ?? [])]
    // The job the candidate is on stays in its list even when it is closed or filled now.
    if (assignment.job?.orderId && client && client.id === serverClientId && !list.some((job) => job.orderId === assignment.job?.orderId)) {
      list.unshift({ orderId: assignment.job.orderId, title: assignment.job.title, openings: null, status: '' })
    }
    return list
  }, [client, assignment.job, serverClientId])
  const jobValue = assignment.job && client && client.id === serverClientId ? assignment.job.orderId : ''
  const noAvailableJobs = Boolean(clientId) && !jobs.some((job) => job.orderId === jobValue || !jobUnavailableReason(job))

  const [agencyText, setAgencyText] = useState(cleanAgencyName(assignment.agency?.name))
  const serverAgency = cleanAgencyName(assignment.agency?.name)
  useEffect(() => setAgencyText(serverAgency), [serverAgency])
  const commitAgency = () => {
    const name = agencyText.trim()
    if (name === serverAgency) return
    const known = options.agencies.find((item) => item.name.toLowerCase() === name.toLowerCase())
    if (known) onChange('agency', { agencyId: known.id })
    else if (name) onChange('agency', { agencyId: null, agencyName: name })
    else onChange('agency', { agencyId: null, agencyName: null })
  }

  // Choosing a known agency from the list saves at once; a name that is typed is saved when the box is left or Enter is pressed.
  const typedKnown = options.agencies.some((item) => item.name.toLowerCase() === agencyText.trim().toLowerCase())
  useEffect(() => { if (typedKnown && agencyText.trim() !== serverAgency) commitAgency() }, [agencyText]) // eslint-disable-line react-hooks/exhaustive-deps

  // The source list is the admin-managed `candidate_source` list (the one Add candidate uses), so renamed, hidden and reordered
  // sources follow here too. "Select a source" clears the value.
  const { options: formOptions } = useFormOptions()
  const sourceKey = assignment.source.key
  const hasPlacement = assignment.job || applications.some(({ status }) => status === 'active' || status === 'deployed')
  const clientOptional = !hasPlacement && fromResumeIntake({ source: sourceKey, sourceDetail })
  const clientLabel = clientOptional ? 'Client (optional)' : 'Client'
  const sourceText = (sourceKey && labelFor(formOptions, FORM_OPTION_CATEGORIES.source, sourceKey) !== sourceKey ? labelFor(formOptions, FORM_OPTION_CATEGORIES.source, sourceKey) : assignment.source.label) || ''

  // With several applications the Job list starts with them (current ones first, the one on screen marked).
  const several = applications.length > 1 && Boolean(onSwitchApplication)
  const owned = several ? applicationOptions(applications, activeApplicationId) : []
  const ownedOrders = new Set(owned.map((item) => item.orderId))
  const shownApplication = owned.find((item) => item.id === activeApplicationId) ?? owned.find((item) => item.orderId === jobValue)
  const jobSelectValue = several && shownApplication ? `app:${shownApplication.id}` : jobValue

  // The jobs a candidate can be put on come first; filled, closed and on-hold jobs follow (greyed out), so the list opens on what is available.
  const pickableJobs = useMemo(() => {
    const rows = jobs.filter((job) => !ownedOrders.has(job.orderId)).map((job, index) => ({
      job, index, reason: job.orderId === jobValue ? '' : jobUnavailableReason(job),
    }))
    return rows.sort((a, b) => Number(Boolean(a.reason)) - Number(Boolean(b.reason)) || a.index - b.index)
  }, [jobs, ownedOrders, jobValue])

  const pickJob = (value: string) => {
    if (value.startsWith('app:')) {
      const id = value.slice(4)
      if (id !== activeApplicationId) onSwitchApplication?.(id)
      return
    }
    const orderId = value
    if (orderId === jobValue) return
    if (!orderId) {
      if (!window.confirm('Remove this candidate from the job? Their progress on it stays in the history.')) return
      onChange('job', { orderId: null })
      return
    }
    onChange('job', { orderId })
  }

  return (
    <section className="af-assign" aria-labelledby="af-assignment-title">
      {jobTitleControl}
      <Field id="client" label={clientLabel} error={errors.client}
        hint={editJob && clientId && clientId !== serverClientId ? 'Now choose a job for this client.' : undefined}>
        {locked ? (
          <p className="af-assign-locked" id="af-assign-client" aria-disabled="true"><Lock aria-hidden="true" /><span>{assignmentClientLabel(assignment.client) || NOT_SET}</span></p>
        ) : editJob ? (
          <Select id="af-assign-client" searchable value={clientId} aria-label={clientLabel} onChange={(event) => setClientId(event.target.value)}>
            <option value="">{assignment.client && !client ? assignmentClientLabel(assignment.client) : 'Select a client'}</option>
            {options.clients.map((item) => <option key={item.id} value={item.id}>{assignmentClientLabel(item)}</option>)}
          </Select>
        ) : (
          <p className="af-assign-value" id="af-assign-client">{assignmentClientLabel(assignment.client) || NOT_SET}</p>
        )}
      </Field>

      <Field id="job" label="Job" saving={saving.job} error={errors.job}
        hint={editJob && noAvailableJobs ? <>{jobs.length ? 'These jobs are filled, closed or on hold. A job must be reopened before assigning another candidate.' : 'No jobs have been added for this client.'}{canManageJobs && <> <Link to="/jobs">Manage jobs</Link></>}</> : (!editJob || locked) && assignment.job && assignment.job.country ? assignment.job.country : undefined}>
        {locked && !several ? (
          <p className="af-assign-locked" id="af-assign-job" aria-disabled="true"><Lock aria-hidden="true" /><span>{assignment.job ? (assignment.job.title || 'Job') : NOT_SET}</span></p>
        ) : editJob && !locked ? (
          <Select id="af-assign-job" searchable value={jobSelectValue} aria-label="Job" disabled={!clientId && !several} onChange={(event) => pickJob(event.target.value)}>
            <option value="">{clientId ? jobs.length ? 'No job chosen' : 'No open jobs available' : 'Choose a client first'}</option>
            {owned.map((item) => <option key={item.id} value={`app:${item.id}`}>{applicationOptionText(item, item.id === activeApplicationId)}</option>)}
            {pickableJobs.map(({ job, reason }) => (
              <option key={job.orderId} value={job.orderId} disabled={Boolean(reason)}>{jobOptionText(job)}{reason ? ` (${reason})` : ''}</option>
            ))}
          </Select>
        ) : several ? (
          // Locked or read only with several placements: the list only switches between them.
          <Select id="af-assign-job" value={jobSelectValue} aria-label="Job" onChange={(event) => pickJob(event.target.value)}>
            {owned.map((item) => <option key={item.id} value={`app:${item.id}`}>{applicationOptionText(item, item.id === activeApplicationId)}</option>)}
          </Select>
        ) : (
          <p className="af-assign-value" id="af-assign-job" title={assignment.job?.title}>{assignment.job ? (assignment.job.title || 'Job') : NOT_SET}</p>
        )}
      </Field>

      <Field id="source" label="Source" saving={saving.source} error={errors.source}>
        {can.source ? (
          <FormOptionSelect id="af-assign-source" category={FORM_OPTION_CATEGORIES.source} value={sourceKey} label="Source" allowClear clearLabel="Select a source" allowAdd
            onChange={(next) => { if (next !== sourceKey) onChange('source', { source: next || null }) }} />
        ) : (
          <p className="af-assign-value" id="af-assign-source">{sourceText || NOT_SET}</p>
        )}
      </Field>

      {locked && (
        <div className="af-assign-lock" role="note">
          <Lock aria-hidden="true" />
          <p>{PICKERS_LOCKED_TEXT}</p>
          {onUnmap && <Button size="sm" icon={<Unlink />} onClick={onUnmap}>Unmap candidate</Button>}
        </div>
      )}

      <Field id="agency" label="Agency" saving={saving.agency} error={errors.agency}>
        {can.agency ? (
          <SuggestInput
            id="af-assign-agency"
            value={agencyText}
            options={options.agencies.map((item) => item.name)}
            placeholder="Choose or type a name"
            aria-label="Agency"
            autoComplete="off"
            onChange={setAgencyText}
            onBlur={commitAgency}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.defaultPrevented) { event.preventDefault(); commitAgency() } }}
          />
        ) : (
          <p className="af-assign-value" id="af-assign-agency">{cleanAgencyName(assignment.agency?.name) || NOT_SET}</p>
        )}
      </Field>

      <Field id="recruiter" label="Recruiter" saving={saving.recruiter} error={errors.recruiter}>
        {can.recruiter ? (
          <Select id="af-assign-recruiter" searchable value={assignment.recruiter?.id ?? ''} aria-label="Recruiter" onChange={(event) => { if (event.target.value && event.target.value !== assignment.recruiter?.id) onChange('recruiter', { recruiterId: event.target.value }) }}>
            {!assignment.recruiter && <option value="">Not assigned</option>}
            {assignment.recruiter && !options.recruiters.some((item) => item.id === assignment.recruiter?.id) && (
              <option value={assignment.recruiter.id} disabled>{assignment.recruiter.name}</option>
            )}
            {options.recruiters.map((item) => <option key={item.id} value={item.id}>{item.name}{item.role ? ` (${roleWord(item.role)})` : ''}</option>)}
          </Select>
        ) : (
          <p className="af-assign-value" id="af-assign-recruiter">{assignment.recruiter?.name || NOT_ASSIGNED_TEXT}</p>
        )}
      </Field>
      {stageControl}
    </section>
  )
}
