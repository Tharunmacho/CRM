import { useEffect, useMemo, useRef } from 'react'
import { Button, Field } from '@/shared/ui/primitives'
import { Dialog } from '@/shared/ui/overlay'
import { ComboInput } from '@/features/jobs/components/search-select'
import { clientsLabel, titleHint, type TitleChoice } from '@/features/jobs/new-job'
import '@/styles/jobs-simple.css'

/**
 * The New job popup's first, small dialog: only the job title, a saved one (each shows how many clients already have a job with it) or a
 * new one typed. Continue closes it and opens the details popup; the title lives with the caller, so Change there brings it back here.
 */
export function JobTitleDialog({ value, error, choices, onChange, onCancel, onContinue }: {
  value: string
  error?: string
  choices: readonly TitleChoice[]
  onChange: (value: string) => void
  onCancel: () => void
  onContinue: () => void
}) {
  const titles = useMemo(() => choices.map((choice) => choice.title), [choices])
  const clientsOf = useMemo(() => new Map(choices.map((choice) => [choice.title, choice.clients])), [choices])
  const box = useRef<HTMLInputElement>(null)
  // It opens on the title box, also when Change in the details popup brings it back.
  useEffect(() => { box.current?.focus() }, [])
  return <Dialog open onClose={onCancel} width="md" title="New job" description="Start with the job title. The client and the requirements come next."
    footer={<><Button variant="ghost" onClick={onCancel}>Cancel</Button><Button variant="primary" type="submit" form="new-job-title">Continue</Button></>}>
    <form id="new-job-title" className="form-stack jv-form jobs-simple" noValidate autoComplete="off" onSubmit={(event) => { event.preventDefault(); onContinue() }}>
      <fieldset className="js-fields">
        <Field label="Job title" required error={error} hint={titleHint(value, choices) || 'Choose a saved job title or type a new one.'}>
          <ComboInput inputRef={box} maxLength={160} value={value} onChange={onChange} options={titles} invalid={!!error}
            noteOf={(item) => clientsLabel(clientsOf.get(item) ?? 0)} placeholder="Type or choose a job title" ariaLabel="Job title"
            noMatchNote={(typed) => `“${typed}” will be added as a new job title.`} />
        </Field>
      </fieldset>
    </form>
  </Dialog>
}
