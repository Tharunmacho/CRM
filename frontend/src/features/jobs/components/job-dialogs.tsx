import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus, Search } from 'lucide-react'
import { api, ApiError } from '@/shared/api/client'
import type { Client, Company, Designation, Order } from '@/shared/model/types'
import { useStore } from '@/shared/state/crm-store'
import { activeCurrencies } from '@/shared/lib/agency'
import { cn } from '@/shared/lib/cn'
import { Button, Field } from '@/shared/ui/primitives'
import { COUNTRY_NAMES, countryCode } from '@/shared/lib/country-flag'
import { Dialog } from '@/shared/ui/overlay'
import { DialogMark } from '@/features/master-data/components/dialog-mark'
import { ClientDialog } from '@/features/clients/components/client-dialog'
import { ComboInput } from '@/features/jobs/components/search-select'
import { canonicalCountry } from '@/features/jobs/country-options'
import { buildClientOptions, decideTitle, designationBody, filterClientOptions, jobErrorsFromApi, requirementsOf, titleKey } from '@/features/jobs/job-form'
import {
  afterCreate, clientChoices, clientSubline, clientsLabel, createdMessage, newJobBody, partialMessage, pendingClients, sameTitleIds, settleLimited,
  titleChoices, titleHint, titleProblem,
} from '@/features/jobs/new-job'
import '@/styles/clients-simple.css'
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

const properCountry = (typed: string) => canonicalCountry(typed, COUNTRY_NAMES, countryCode)

/** The server's reason as one sentence, whichever box it would belong to. */
function reasonOf(cause: unknown, fallback: string): string {
  const mapped = jobErrorsFromApi(cause instanceof ApiError ? cause.detail : undefined, cause instanceof Error ? cause.message : '')
  return mapped.general || Object.values(mapped.fields)[0] || fallback
}

/** How many jobs are created at once: enough to be quick, few enough to stay kind to a distant database. */
const AT_ONCE = 3

/**
 * New job, in two short steps. First the job title only: a saved one (each shows how many clients have a job with it) or a new one typed.
 * Then the clients who need it, ticked from the active clients: each gets its own job with plain defaults (one opening, the client's
 * country and city, that country's currency) and the requirements are filled in on the job's own page. A client that already has an
 * open or on-hold job with this title is listed but cannot be ticked. `companyId` ticks that client from the start (the client's own
 * page). Trying again after a failure never adds the title or a client's job twice. The server still calls a job an order.
 */
export function NewJobDialog({ companyId, onClose }: { companyId?: string; onClose: () => void }) {
  const store = useStore()
  const navigate = useNavigate()
  const [step, setStep] = useState<'title' | 'clients'>('title')
  const [title, setTitle] = useState('')
  const [titleError, setTitleError] = useState('')
  const [selected, setSelected] = useState<string[]>(() => companyId ? [companyId] : [])
  const [query, setQuery] = useState('')
  const [listError, setListError] = useState('')
  const [general, setGeneral] = useState('')
  const [saving, setSaving] = useState(false)
  const [addingClient, setAddingClient] = useState(false)
  // A client added here stays listed even if the background workspace refresh is slow.
  const [createdClients, setCreatedClients] = useState<(Client & { company: Company })[]>([])
  // The jobs this dialog made (company id -> job id) and why the others failed, so Try again only retries the failed ones.
  const [made, setMade] = useState<Record<string, string>>({})
  const [failed, setFailed] = useState<Record<string, string>>({})
  // Titles this dialog already added (title key -> id), so a second try never adds a copy.
  const createdTitles = useRef(new Map<string, string>())
  const titleBox = useRef<HTMLInputElement>(null)
  const pickBox = useRef<HTMLDivElement>(null)

  const savedTitles = useMemo(() => titleChoices(store.designations, store.orders), [store.designations, store.orders])
  const clientsOfTitle = useMemo(() => new Map(savedTitles.map((choice) => [choice.title, choice.clients])), [savedTitles])
  const titles = useMemo(() => savedTitles.map((choice) => choice.title), [savedTitles])
  const options = useMemo(() => buildClientOptions({
    clients: [...store.clients, ...createdClients.filter((record) => !store.clients.some((row) => row.id === record.id))],
    companies: [...store.companies, ...createdClients.map((record) => record.company).filter((record) => !store.companies.some((row) => row.id === record.id))],
    orders: store.orders,
  }), [store.clients, store.companies, store.orders, createdClients])
  const titleIds = useMemo(() => sameTitleIds(title, store.designations, createdTitles.current), [title, store.designations])
  const choices = useMemo(() => clientChoices(options, store.orders, titleIds, new Set(Object.keys(made))), [options, store.orders, titleIds, made])
  const shown = useMemo(() => {
    const matching = new Set(filterClientOptions(options, query).map((option) => option.companyId))
    return choices.filter((choice) => matching.has(choice.option.companyId))
  }, [choices, options, query])
  const decision = decideTitle(title, store.designations, createdTitles.current)
  const chosenTitle = decision.kind === 'empty' ? '' : decision.title
  const ticked = pendingClients(selected, choices)
  const madeIds = [...selected.filter((id) => made[id]), ...Object.keys(made).filter((id) => !selected.includes(id))].map((id) => made[id])

  useEffect(() => { if (step === 'title' && !addingClient) titleBox.current?.focus() }, [step, addingClient])
  // The title box is gone once the clients show, so focus goes to the client search (or the first client that can be ticked), not the close button.
  useEffect(() => {
    if (step === 'clients') pickBox.current?.querySelector<HTMLInputElement>('input[type="text"], input[type="checkbox"]:not(:disabled)')?.focus()
  }, [step])

  // Once jobs exist the person is taken to them: one opens on its own page ready to fill in, several are listed together. The message
  // is two sentences, so a failed refresh adds its own sentence here (refreshMasterData appends to a one-phrase message).
  const finish = async (ids: string[]) => {
    setSaving(true)
    if (!store.isCurrentSession()) return
    const message = createdMessage(ids.length)
    try { await store.refresh({ keepCurrent: true }); store.notify(message) }
    catch { store.notify(`${message} Reload the page if ${ids.length === 1 ? 'it does' : 'they do'} not show.`, 'warn') }
    if (!store.isCurrentSession()) return
    const next = afterCreate(chosenTitle, ids)
    onClose()
    navigate(next.to, { state: next.state })
  }
  const close = () => {
    if (saving) return
    if (madeIds.length > 0) void finish(madeIds)
    else onClose()
  }

  const toClients = () => {
    const problem = titleProblem(title)
    setTitleError(problem)
    if (problem) { titleBox.current?.focus(); return }
    setGeneral(''); setStep('clients')
  }
  const toggle = (id: string) => {
    setListError('')
    setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  }

  const create = async () => {
    if (saving) return
    const pending = ticked
    if (pending.length === 0) { setListError('Tick at least one client.'); return }
    setSaving(true); setGeneral(''); setListError(''); setFailed({})
    let designationId = decision.kind === 'existing' ? decision.id : ''
    if (decision.kind === 'new') {
      try {
        const record = await api.post<Designation>('/designations', designationBody(decision.title, null, requirementsOf(null)))
        createdTitles.current.set(titleKey(decision.title), record.id)
        designationId = record.id
      } catch (cause) {
        setGeneral(reasonOf(cause, 'We could not add this job title. Please try again.'))
        // A title saved before its answer was lost is then found and used, never added twice.
        await store.refresh({ keepCurrent: true }).catch(() => undefined)
        setSaving(false)
        return
      }
    }
    if (!designationId) { setSaving(false); setStep('title'); setTitleError('Enter or choose the job title.'); return }
    const optionOf = new Map(options.map((option) => [option.companyId, option]))
    const defaults = { offered: activeCurrencies(store.settings.currencies).map((item) => item.code), fallback: store.settings.defaultOrderCurrency, codeOf: countryCode, properCountry }
    const results = await settleLimited(pending, AT_ONCE, (id) => api.post<Order>('/orders', newJobBody(optionOf.get(id)!, designationId, defaults)))
    const nextMade = { ...made }
    const nextFailed: Record<string, string> = {}
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') nextMade[pending[index]] = result.value.id
      else nextFailed[pending[index]] = reasonOf(result.reason, 'This job could not be created. Please try again.')
    })
    setMade(nextMade); setFailed(nextFailed)
    const ids = [...selected.filter((id) => nextMade[id]), ...Object.keys(nextMade).filter((id) => !selected.includes(id))].map((id) => nextMade[id])
    if (Object.keys(nextFailed).length === 0) { await finish(ids); return }
    setGeneral(partialMessage(ids.length, Object.keys(nextFailed).map((id) => optionOf.get(id)?.company ?? 'a client')))
    // A job saved before its answer was lost then shows as "Already has this job", so trying again never makes it twice.
    await store.refresh({ keepCurrent: true }).catch(() => undefined)
    setSaving(false)
  }

  const count = ticked.length
  const createLabel = saving ? 'Creating…' : madeIds.length > 0 ? 'Try again' : count > 1 ? `Create ${count} jobs` : 'Create job'
  const footer = step === 'title'
    ? <>
      <Button variant="ghost" onClick={close}>Cancel</Button>
      <Button variant="primary" type="submit" form="new-job-title">Continue</Button>
    </>
    : <>
      {madeIds.length > 0
        ? <Button variant="ghost" disabled={saving} onClick={close}>Close</Button>
        : <Button variant="ghost" disabled={saving} onClick={() => { setGeneral(''); setStep('title') }}>Back</Button>}
      <Button variant="primary" type="submit" form="new-job-clients" disabled={saving}>{createLabel}</Button>
    </>

  return <>
    <Dialog open={!addingClient} onClose={close} width="md" scroll="inside" title="New job" footer={footer}
      description={step === 'title' ? 'Start with the job title. Next, choose the clients who need it.' : 'Tick the clients who need this job. Each gets its own job, and you fill in its requirements on the job’s page.'}>
      <DialogMark />
      {general && <p role="alert" className="client-form-error">{general}</p>}
      {step === 'title'
        ? <form id="new-job-title" className="form-stack jv-form jobs-simple" noValidate autoComplete="off" onSubmit={(event) => { event.preventDefault(); toClients() }}>
          <fieldset className="js-fields">
            <Field label="Job title" required error={titleError} hint={titleHint(title, savedTitles) || 'Choose a saved job title or type a new one.'}>
              <ComboInput inputRef={titleBox} maxLength={160} value={title} onChange={(value) => { setTitle(value); setTitleError('') }} options={titles} invalid={!!titleError}
                noteOf={(item) => clientsLabel(clientsOfTitle.get(item) ?? 0)} placeholder="Type or choose a job title" ariaLabel="Job title"
                noMatchNote={(typed) => `“${typed}” will be added as a new job title.`} />
            </Field>
          </fieldset>
        </form>
        : <form id="new-job-clients" className="form-stack jv-form jobs-simple clients-simple" noValidate autoComplete="off" onSubmit={(event) => { event.preventDefault(); void create() }}>
          <fieldset disabled={saving} className="js-fields js-new-job">
            <div className="js-chosen">
              <span className="js-chosen-text"><small>Job title</small><b title={chosenTitle}>{chosenTitle}</b></span>
              {decision.kind === 'new' && <span className="js-chosen-tag">New title</span>}
              {madeIds.length === 0 && <button type="button" className="cs-textbtn" onClick={() => { setGeneral(''); setStep('title') }}>Change</button>}
            </div>
            <div className="js-pick-head">
              <span className="ui-field-label" id="new-job-clients-label">Clients<span className="ui-field-req" aria-hidden="true">*</span></span>
              <Button size="sm" variant="ghost" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setAddingClient(true)}>New client</Button>
            </div>
            <div className="cs-picker" ref={pickBox}>
              {options.length > 6 && <label className="cs-picker-search"><Search size={14} aria-hidden="true" />
                <input type="text" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search company, contact or country" aria-label="Search clients" autoComplete="off" spellCheck={false} />
              </label>}
              <ul className="cs-rec-list js-client-list" aria-labelledby="new-job-clients-label" aria-invalid={!!listError || undefined}>
                {shown.length === 0 && <li className="cs-picker-none">{options.length === 0 ? 'No active clients yet. Add one with New client.' : 'No client matches that search.'}</li>}
                {shown.map(({ option, state }) => {
                  const id = option.companyId
                  const on = state === 'created' || (state === 'free' && selected.includes(id))
                  const sub = clientSubline(option)
                  return <li key={id}>
                    <label className={cn('cs-rec', on && 'is-on', state !== 'free' && 'is-off')}>
                      <input type="checkbox" checked={on} disabled={state !== 'free'} onChange={() => toggle(id)} />
                      <span className="js-opt-text">
                        <b title={option.company}>{option.company}</b>
                        {sub && <small title={sub}>{sub}</small>}
                        {failed[id] && <em role="alert">{failed[id]}</em>}
                      </span>
                      {state === 'taken' && <span className="js-opt-jobs">Already has this job</span>}
                      {state === 'created' && <span className="js-opt-jobs is-done">Job created</span>}
                    </label>
                  </li>
                })}
              </ul>
              {options.length > 0 && <p className="cs-rec-foot">{count ? `${count} selected` : madeIds.length ? 'Tick a client to try again' : 'Tick one or more clients'}</p>}
              {listError && <span className="ui-field-error" role="alert">{listError}</span>}
            </div>
          </fieldset>
        </form>}
    </Dialog>
    {addingClient && <ClientDialog onClose={() => setAddingClient(false)} onSaved={(record) => {
      setCreatedClients((previous) => [...previous.filter((row) => row.id !== record.id), record])
      setSelected((current) => current.includes(record.company.id) ? current : [...current, record.company.id])
      setListError('')
    }} />}
  </>
}
