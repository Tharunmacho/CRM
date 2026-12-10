import { useMemo, useState, type ReactNode } from 'react'
import { Search } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { filterClientOptions } from '@/features/jobs/job-form'
import { clientSubline, type ClientChoice } from '@/features/jobs/new-job'
import '@/styles/clients-simple.css'

/**
 * The clients a new job can be given to, ticked one or several (each gets its own job). A client that already has an open or on-hold job
 * with this title is listed with the reason and cannot be ticked; one whose job was just made says so. The head row holds the field's
 * `label` on the left and, on the right, a search box when there are more than 6 clients and the caller's `action` (New client).
 * Each client is one line that never scrolls sideways: the name, then the contact and country, which give way first.
 */
export function ClientChecklist({ choices, selected, failed, invalid, label, action, labelledBy, onToggle }: {
  choices: readonly ClientChoice[]
  selected: readonly string[]
  failed: Readonly<Record<string, string>>
  invalid?: boolean
  label: ReactNode
  action?: ReactNode
  labelledBy: string
  onToggle: (companyId: string) => void
}) {
  const [query, setQuery] = useState('')
  const options = useMemo(() => choices.map((choice) => choice.option), [choices])
  const shown = useMemo(() => {
    const matching = new Set(filterClientOptions(options, query).map((option) => option.companyId))
    return choices.filter((choice) => matching.has(choice.option.companyId))
  }, [choices, options, query])
  const count = choices.filter((choice) => choice.state === 'free' && selected.includes(choice.option.companyId)).length

  return <div className="cs-picker clients-simple">
    <div className="js-client-head">
      {label}
      <div className="js-client-tools">
        {choices.length > 6 && <label className="cs-picker-search"><Search size={14} aria-hidden="true" />
          <input type="text" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search company, contact or country" aria-label="Search clients" autoComplete="off" spellCheck={false} />
        </label>}
        {action}
      </div>
    </div>
    <ul className="cs-rec-list js-client-list" aria-labelledby={labelledBy} aria-invalid={invalid || undefined}>
      {shown.length === 0 && <li className="cs-picker-none">{choices.length === 0 ? 'No active clients yet. Add one with New client.' : 'No client matches that search.'}</li>}
      {shown.map(({ option, state }) => {
        const id = option.companyId
        const on = state === 'created' || (state === 'free' && selected.includes(id))
        const sub = clientSubline(option)
        return <li key={id}>
          <label className={cn('cs-rec', on && 'is-on', state !== 'free' && 'is-off')}>
            <input type="checkbox" checked={on} disabled={state !== 'free'} onChange={() => onToggle(id)} />
            <span className="js-opt-text" title={sub ? `${option.company} · ${sub}` : option.company}>
              <span className="js-opt-line">
                <b>{option.company}</b>
                {sub && <small>{sub}</small>}
              </span>
              {failed[id] && <em role="alert">{failed[id]}</em>}
            </span>
            {state === 'taken' && <span className="js-opt-jobs">Already has this job</span>}
            {state === 'created' && <span className="js-opt-jobs is-done">Job created</span>}
          </label>
        </li>
      })}
    </ul>
    {choices.length > 0 && <p className="cs-rec-foot">{count ? `${count} selected: each gets its own job` : 'Tick one or more clients'}</p>}
  </div>
}
