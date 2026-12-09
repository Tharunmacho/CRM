import { useCallback, useEffect, useRef, useState } from 'react'
import { jobTitleNote, jobTitleUpdate, REVIEW_JOB_TITLE } from '@/features/candidates/job-title'
import { useJobTitleOptions } from '@/features/candidates/use-job-title-options'
import { SuggestInput } from '@/shared/ui/suggest-input'
import '@/styles/job-title.css'
import type { ApplicationFormData } from '../types'

type Candidate = Pick<ApplicationFormData['candidate'], 'jobTitle' | 'jobTitleSource' | 'canEdit'>
type SaveTitle = (title: string | null) => Promise<void>

export function CandidateJobTitleField({ candidate, onSave }: { candidate: Candidate; onSave: SaveTitle }) {
  const { jobTitle, jobTitleSource, canEdit } = candidate
  const note = jobTitleNote(jobTitleSource)
  return (
    <div className="af-assign-field" data-assign="job-title">
      <div className="af-assign-label"><label htmlFor="af-candidate-job-title">Job title</label></div>
      {canEdit
        ? <TitleEditor title={jobTitle} source={jobTitleSource} onSave={onSave} />
        : <p className="af-assign-value" id="af-candidate-job-title">{jobTitle || REVIEW_JOB_TITLE}</p>}
      {note && <p className="af-note" id="af-candidate-title-source">{note}</p>}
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
  const inFlight = useRef(false)
  const commit = useCallback(async (typed: string) => {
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
  }, [onSave, title])

  useEffect(() => {
    if (pending === null || saving || error) return
    const timer = window.setTimeout(() => void commit(pending), 800)
    return () => window.clearTimeout(timer)
  }, [pending, saving, error, commit])

  function pickTitle(value: string) {
    setPending(value)
    void commit(value)
  }

  return <>
    <SuggestInput id="af-candidate-job-title" value={pending ?? title} options={options} maxLength={120}
      placeholder={REVIEW_JOB_TITLE} aria-invalid={Boolean(error)} aria-describedby={error ? 'af-candidate-title-error' : jobTitleNote(source) ? 'af-candidate-title-source' : undefined}
      onChange={value => { setPending(value); setFailure(null) }}
      onPick={pickTitle}
      onCreate={pending !== null && jobTitleUpdate(title, pending) !== undefined ? pickTitle : undefined}
      createLabel={value => `Add “${value}”`}
      onBlur={() => { if (pending !== null) void commit(pending) }}
      onKeyDown={event => { if (event.key === 'Enter' && !event.defaultPrevented) { event.preventDefault(); event.currentTarget.blur() } }} />
    {saving && <span className="af-assign-saving" role="status">Saving</span>}
    {source === 'manual' && <button type="button" className="jt-auto" onClick={() => { setPending(''); void commit('') }}>Use automatic</button>}
    {error && <p className="af-note is-error" id="af-candidate-title-error" role="alert">{error} <button type="button" onClick={() => { if (pending !== null) void commit(pending) }}>Retry</button></p>}
  </>
}
