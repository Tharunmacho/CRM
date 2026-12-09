import { useRef, useState } from 'react'
import { jobTitleUpdate, REVIEW_JOB_TITLE } from '@/features/candidates/job-title'
import { useJobTitleOptions } from '@/features/candidates/use-job-title-options'
import { Button } from '@/shared/ui/primitives'
import { SuggestInput } from '@/shared/ui/suggest-input'
import '@/styles/job-title.css'
import type { ApplicationFormData } from '../types'

type Candidate = Pick<ApplicationFormData['candidate'], 'jobTitle' | 'jobTitleSource' | 'canEdit'>
type SaveTitle = (title: string | null) => Promise<void>

export function CandidateJobTitleField({ candidate, onSave }: { candidate: Candidate; onSave: SaveTitle }) {
  const { jobTitle, jobTitleSource, canEdit } = candidate
  return (
    <div className="af-assign-field" data-assign="job-title">
      <div className="af-assign-label"><label htmlFor="af-candidate-job-title">Job</label></div>
      {canEdit
        ? <TitleEditor title={jobTitle} source={jobTitleSource} onSave={onSave} />
        : <p className="af-assign-value" id="af-candidate-job-title">{jobTitle || REVIEW_JOB_TITLE}</p>}
    </div>
  )
}

function TitleEditor({ title, source, onSave }: { title: string; source: string; onSave: SaveTitle }) {
  const options = useJobTitleOptions()
  // null follows the latest server value, including a new resume reading. An empty string is an explicit clear.
  const [pending, setPending] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<{ typed: string; message: string } | null>(null)
  const error = failure && failure.typed === pending ? failure.message : ''
  const changed = pending !== null && jobTitleUpdate(title, pending) !== undefined
  const inFlight = useRef(false)
  async function commit(typed: string) {
    if (inFlight.current) return
    const change = jobTitleUpdate(title, typed)
    if (change === undefined) { setPending(null); return }
    inFlight.current = true
    setSaving(true)
    setFailure(null)
    try {
      await onSave(change)
      setPending(current => current === typed ? null : current)
    } catch (cause) {
      setFailure({ typed, message: cause instanceof Error ? cause.message : 'Could not save the job title.' })
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  function pickTitle(value: string) {
    setPending(value)
    void commit(value)
  }

  return <>
    <div className="flex min-w-0 items-center gap-2">
      <SuggestInput id="af-candidate-job-title" value={pending ?? title} options={options} maxLength={120} wrapperClassName="min-w-0"
        placeholder={REVIEW_JOB_TITLE} aria-invalid={Boolean(error)} aria-describedby={error ? 'af-candidate-title-error' : undefined}
        onChange={value => { setPending(value); setFailure(null) }}
        onPick={pickTitle}
        onCreate={changed ? pickTitle : undefined}
        createLabel={value => `Add “${value}”`}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.defaultPrevented) {
            event.preventDefault()
            if (pending !== null) void commit(pending)
            event.currentTarget.blur()
          }
        }} />
      {changed && <Button disabled={saving} onClick={() => { if (pending !== null) void commit(pending) }}>Save job</Button>}
    </div>
    {saving && <span className="af-assign-saving" role="status">Saving</span>}
    {source === 'manual' && <button type="button" className="jt-auto" disabled={saving} onClick={() => pickTitle('')}>Use automatic</button>}
    {error && <p className="af-note is-error" id="af-candidate-title-error" role="alert">{error} <button type="button" onClick={() => { if (pending !== null) void commit(pending) }}>Retry</button></p>}
  </>
}
