import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useStore } from '@/shared/state/crm-store'
import { Button, Field } from '@/shared/ui/primitives'
import { Dialog } from '@/shared/ui/overlay'
import { DialogMark } from '@/features/master-data/components/dialog-mark'
import { ComboInput } from '@/features/jobs/components/search-select'
import { clientsLabel, newJobPath, titleChoices, titleHint, titleProblem } from '@/features/jobs/new-job'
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
 * New job asks only the job title: a saved one (each shows how many clients have a job with it) or a new one typed. Continue opens the
 * Job details card in create mode with that title, where the client (one or several) and the requirements are chosen; nothing is saved
 * before that card's Create job, because a job cannot exist without its client. `companyId` (New job on a client's page) has that client
 * ticked there.
 */
export function NewJobDialog({ companyId, onClose }: { companyId?: string; onClose: () => void }) {
  const store = useStore()
  const navigate = useNavigate()
  const [title, setTitle] = useState('')
  const [error, setError] = useState('')
  const titleBox = useRef<HTMLInputElement>(null)
  const savedTitles = useMemo(() => titleChoices(store.designations, store.orders), [store.designations, store.orders])
  const clientsOfTitle = useMemo(() => new Map(savedTitles.map((choice) => [choice.title, choice.clients])), [savedTitles])
  const titles = useMemo(() => savedTitles.map((choice) => choice.title), [savedTitles])

  useEffect(() => { titleBox.current?.focus() }, [])

  const next = () => {
    const problem = titleProblem(title)
    setError(problem)
    if (problem) { titleBox.current?.focus(); return }
    onClose()
    navigate(newJobPath(title, companyId))
  }

  return <Dialog open onClose={onClose} width="md" title="New job" description="Start with the job title. Next, choose the client and fill in the requirements on the job’s card."
    footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="new-job-title">Continue</Button></>}>
    <DialogMark />
    <form id="new-job-title" className="form-stack jv-form jobs-simple" noValidate autoComplete="off" onSubmit={(event) => { event.preventDefault(); next() }}>
      <fieldset className="js-fields">
        <Field label="Job title" required error={error} hint={titleHint(title, savedTitles) || 'Choose a saved job title or type a new one.'}>
          <ComboInput inputRef={titleBox} maxLength={160} value={title} onChange={(value) => { setTitle(value); setError('') }} options={titles} invalid={!!error}
            noteOf={(item) => clientsLabel(clientsOfTitle.get(item) ?? 0)} placeholder="Type or choose a job title" ariaLabel="Job title"
            noMatchNote={(typed) => `“${typed}” will be added as a new job title.`} />
        </Field>
      </fieldset>
    </form>
  </Dialog>
}
