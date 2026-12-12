import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Briefcase, CalendarDays, ListChecks, MapPin, Pencil, Plus, UserCheck } from 'lucide-react'
import { api, ApiError } from '@/shared/api/client'
import type { Client, Company, Order } from '@/shared/model/types'
import { useStore } from '@/shared/state/crm-store'
import { activeCurrencies, currencyChoices, currencyLabel } from '@/shared/lib/agency'
import { cn } from '@/shared/lib/cn'
import { dateOnlyLabel, money } from '@/shared/lib/format'
import { COUNTRY_NAMES, countryCode } from '@/shared/lib/country-flag'
import { Button, Field, Input, Select, Textarea } from '@/shared/ui/primitives'
import { DatePicker } from '@/shared/ui/date-picker'
import { Panel, PanelHeader } from '@/shared/ui/display'
import { Dialog, Tabs } from '@/shared/ui/overlay'
import { FormSection } from '@/shared/ui/form-section'
import { refreshMasterData } from '@/features/master-data/components/record-audit'
import { DialogMark } from '@/features/master-data/components/dialog-mark'
import { Flag } from '@/features/clients/components/parts'
import { ClientDialog, useCountryOptions } from '@/features/clients/components/client-dialog'
import { ComboInput, TagInput } from '@/features/jobs/components/search-select'
import { ClientPicker } from '@/features/jobs/components/client-picker'
import { ClientChecklist } from '@/features/jobs/components/client-checklist'
import { OrderStatusText } from '@/features/jobs/components/order-parts'
import { canonicalCountry, countryOptions } from '@/features/jobs/country-options'
import { defaultCurrencyFor } from '@/features/jobs/country-currency'
import { orderCounts, type OrderCounts } from '@/features/jobs/order-counts'
import { isOverdue } from '@/features/jobs/order-meta'
import {
  buildClientOptions, cleanTitle, decideTitle, emptyJobForm, formOfJob, jobDetailsBody, jobErrorsFromApi, newJobRequest, sameJobForm, sharedTitleNote,
  skillSuggestions, statusBlocked, validateJob, withTitle, type JobFieldErrors, type JobForm,
} from '@/features/jobs/job-form'
import {
  afterCreate, clientChoices, createdMessage, newJobPayload, partialMessage, pendingClients, sameTitleIds, settleLimited, titleChoices, titleProblem,
} from '@/features/jobs/new-job'
import { JobTitleDialog } from '@/features/jobs/components/job-title-dialog'
import '@/styles/jobs-simple.css'
import '@/styles/job-details.css'
import '@/styles/touch-targets.css'

const properCountry = (typed: string) => canonicalCountry(typed, COUNTRY_NAMES, countryCode)

/** How many jobs are created at once: enough to be quick, few enough to stay kind to a distant database. */
const AT_ONCE = 3

/** The server's reason as one sentence, whichever box it would belong to. */
function reasonOf(cause: unknown, fallback: string): string {
  const mapped = jobErrorsFromApi(cause instanceof ApiError ? cause.detail : undefined, cause instanceof Error ? cause.message : '')
  return mapped.general || Object.values(mapped.fields)[0] || fallback
}

const DETAIL_TABS = [
  { key: 'job', label: 'Job', fields: ['title', 'companyId', 'status'] },
  { key: 'skills', label: 'Skills', fields: ['description', 'skills', 'minExperience'] },
  { key: 'requirements', label: 'Requirements', fields: ['ageRequirement', 'genderRequirement', 'educationRequirement', 'salary', 'currency'] },
  { key: 'location', label: 'Location', fields: ['country', 'city', 'openings', 'deadline', 'contractPeriod', 'benefits'] },
  { key: 'interview', label: 'Interview', fields: ['interviewDate'] },
]

/** The New job details popup: the same groups as tabs, the client first (the job cannot exist without one). No Job tab: the title is
 *  in the popup's header. */
const CREATE_TABS = [
  { key: 'requirements', label: 'Requirements', fields: ['companyId', 'ageRequirement', 'genderRequirement', 'educationRequirement', 'salary', 'currency'] },
  { key: 'skills', label: 'Skills', fields: ['description', 'skills', 'minExperience'] },
  { key: 'location', label: 'Location', fields: ['country', 'city', 'openings', 'deadline', 'contractPeriod', 'benefits'] },
  { key: 'interview', label: 'Interview', fields: ['interviewDate'] },
]

/** A job not made yet has no candidates. */
const NO_CANDIDATES = orderCounts([])

/** One saved value in view mode, laid out like the field that edits it: the label on top, the value where its box will be. */
function Fact({ label, children, className, empty = 'Not added' }: { label: string; children?: ReactNode; className?: string; empty?: string }) {
  const blank = children === undefined || children === null || children === '' || children === false
  return <div className={cn('ui-field jd-fact', className)}>
    <span className="ui-field-label">{label}</span>
    <div className={cn('jd-value', blank && 'is-empty')}>{blank ? empty : children}</div>
  </div>
}

/** A list as chips (skills, benefits); nothing when the list is empty, so the fact shows its empty text. */
const chips = (items: readonly string[]) => items.length > 0 && <span className="jv-chips">{items.map((item) => <span key={item}>{item}</span>)}</span>

/**
 * The job's details on its own page: the job title and client, the title's shared responsibilities and skills, the candidate
 * requirements and salary, the place and openings, and the interview date, in the order the agency fills them in. View mode shows the
 * saved values; Edit turns the same layout into the form (Save / Cancel stay in view at the bottom). The title and client can change only
 * while no candidate has been matched. Responsibilities, skills and minimum experience are shared by every job with the same title.
 * Unsaved changes are protected when leaving the page.
 *
 * Create mode (no `order`; `create` from New job) is the New job popup, as two separate dialogs. First the job title only
 * (JobTitleDialog). Then the details popup, in the New agency popup's look: "New job" with the job title, its tag and Change under it,
 * and the groups as tabs, one clean card each (no Job tab): Requirements first (the Client checklist, then the candidate requirements
 * and salary), Skills, Location, Interview. The body has a fixed height and scrolls inside, so switching tabs never moves the popup;
 * a tab holding a field to fix shows a dot, and Create job opens the first such tab. The Client field ticks one or several active clients (one with an open or on-hold job of this
 * title cannot be ticked) and Create job makes one job per client with what was typed; nothing is saved before, because a job cannot
 * exist without its client. The currency follows the country until one is picked by hand. The server adds or updates the title in each
 * job's own transaction, so trying again after a failure never adds the title or a client's job twice.
 */
export function JobDetailsPanel({ order, create, stats = NO_CANDIDATES, today = '', editing, section = 'job', onSectionChange = () => undefined, onEdit, onDone }: {
  order?: Order; create?: { companyId?: string; designationId?: string }; stats?: OrderCounts; today?: string; editing: boolean; section?: string
  onSectionChange?: (section: string) => void; onEdit?: () => void; onDone: () => void
}) {
  const store = useStore()
  const navigate = useNavigate()
  const creating = !order
  const designation = order ? store.designation(order.designationId) : undefined
  const company = order ? store.company(order.companyId) : undefined
  const contact = company ? store.client(company.clientId) : undefined
  const used = useCountryOptions()
  const countries = useMemo(() => countryOptions(used, COUNTRY_NAMES, countryCode), [used])
  // Create mode starts blank, in the agency's currency; the title step then fills in a saved title's requirements.
  const [blank] = useState(() => emptyJobForm('', store.settings.defaultOrderCurrency))
  const saved = useMemo(() => order ? formOfJob(order, designation, properCountry) : blank, [order, designation, blank])
  // New job inside a job title's list (Jobs ?designation=) starts with that title chosen, its saved requirements filled in.
  const [preset] = useState(() => {
    const title = !order && create?.designationId ? store.designation(create.designationId)?.title : undefined
    return title ? withTitle(blank, cleanTitle(title), store.designations, undefined, '') : null
  })
  const [form, setForm] = useState<JobForm>(preset?.form ?? saved)
  const [errors, setErrors] = useState<JobFieldErrors>({})
  const [general, setGeneral] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirm, setConfirm] = useState<{ leaveTo?: string } | null>(null)
  const [showErrors, setShowErrors] = useState(0)
  const [followedCountry, setFollowedCountry] = useState('')
  // Keep the values the editor actually opened, including during background workspace refreshes.
  const baseline = useRef({ order, form: saved, designations: store.designations })
  // The saved title whose requirements are showing, so choosing another title swaps them and typing a new one clears them.
  const shownFor = useRef(order ? order.designationId : preset?.shown ?? '')
  // The currency follows the country only while it is a default: on a new job, until a currency is picked by hand.
  const currencyTouched = useRef(!creating)
  const body = useRef<HTMLDivElement>(null)
  // Create mode: the ticked clients, the jobs made so far (company id -> job id) and why the others failed, so Try again only retries those.
  // With the title chosen already the popup opens on the details; Change still brings the title step back.
  const [step, setStep] = useState<'title' | 'details'>(preset ? 'details' : 'title')
  const [tab, setTab] = useState(CREATE_TABS[0].key)
  const [picked, setPicked] = useState<string[]>(() => create?.companyId ? [create.companyId] : [])
  const [made, setMade] = useState<Record<string, string>>({})
  // The job title the server saved the new jobs under, so the Jobs page opens on it afterwards.
  const madeTitleId = useRef('')
  const [failed, setFailed] = useState<Record<string, string>>({})
  // Clients added here with New client, listed (and ticked) before the background refresh brings them in.
  const [addingClient, setAddingClient] = useState(false)
  const [newClients, setNewClients] = useState<(Client & { company: Company })[]>([])

  // Out of edit mode the form mirrors what is saved (and follows changes saved elsewhere); the next edit starts from it.
  useEffect(() => {
    if (editing || !order) return
    baseline.current = { order, form: saved, designations: store.designations }
    setForm(saved); setErrors({}); setGeneral(''); setFollowedCountry('')
    shownFor.current = order.designationId
    currencyTouched.current = true
  }, [editing, saved, order, store.designations])

  const counts = { deployed: stats.deployed, active: stats.matched }
  const locked = stats.profiles > 0 || stats.closed > 0
  const madeIds = Object.values(made)
  const available = editing ? baseline.current.designations : store.designations
  // A new job counts as changed once anything beyond its title was typed or ticked (only a title typed closes without asking).
  const untouched = creating ? withTitle(blank, form.title, available, undefined, '').form : baseline.current.form
  const dirty = editing && (!sameJobForm(form, untouched) || (creating && (picked.join() !== (create?.companyId ?? '') || madeIds.length > 0)))
  const options = useMemo(() => buildClientOptions({
    clients: [...store.clients, ...newClients.filter((record) => !store.clients.some((row) => row.id === record.id))],
    companies: [...store.companies, ...newClients.map((record) => record.company).filter((record) => !store.companies.some((row) => row.id === record.id))],
    orders: store.orders,
    keepCompanyId: order?.companyId,
  }), [store.clients, store.companies, store.orders, newClients, order?.companyId])
  const titles = useMemo(() => available.map((item) => item.title), [available])
  const skillChoices = useMemo(() => skillSuggestions(store.designations), [store.designations])
  const offeredCurrencies = useMemo(() => activeCurrencies(store.settings.currencies).map((item) => item.code), [store.settings.currencies])
  const pick = decideTitle(form.title, available, baseline.current.order?.designationId)
  // Every job that would share the requirements once saved: the title's jobs, counting this one (or the new ones) once.
  const sharing = (pick.kind === 'existing' ? store.orders.filter((item) => item.designationId === pick.id && item.id !== order?.id).length : 0)
    + Math.max(1, creating ? picked.length : 1)
  // Which clients cannot be ticked is checked against the latest records, so a job made elsewhere meanwhile shows as taken.
  const titleIds = useMemo(() => sameTitleIds(form.title, store.designations), [form.title, store.designations])
  const choices = useMemo(() => creating ? clientChoices(options, store.orders, titleIds, new Set(Object.keys(made))) : [],
    [creating, options, store.orders, titleIds, made])
  const pending = pendingClients(picked, choices)
  // Once a job exists its title stays, so trying again adds the other clients' jobs under the same one.
  const titleLocked = locked || madeIds.length > 0

  // Unsaved changes are not lost by accident: closing or reloading the tab asks the browser's own question, and a link on the page
  // (the side menu, Back to Jobs, a candidate) asks first. The browser's Back button cannot be held this way.
  useEffect(() => {
    if (!dirty) return undefined
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null
      if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return
      const url = new URL(link.href, window.location.href)
      if (url.origin !== window.location.origin || (url.pathname === window.location.pathname && url.search === window.location.search)) return
      event.preventDefault(); event.stopPropagation()
      setConfirm({ leaveTo: url.pathname + url.search + url.hash })
    }
    window.addEventListener('beforeunload', beforeUnload)
    document.addEventListener('click', click, true)
    return () => { window.removeEventListener('beforeunload', beforeUnload); document.removeEventListener('click', click, true) }
  }, [dirty])

  // Show validation feedback inside the tab that contains the first invalid field (the job page's tab or the New job popup's).
  useEffect(() => {
    if (showErrors) body.current?.querySelector('.jd-pane:not([hidden]) .ui-field-error')?.closest('.ui-field')?.scrollIntoView({ block: 'nearest' })
  }, [showErrors])
  // The details popup opens on its first box (the title popup focuses its own).
  useEffect(() => {
    if (creating && step === 'details') body.current?.querySelector<HTMLElement>('.jd-pane:not([hidden]) :is(textarea, input)')?.focus()
  }, [creating, step])

  const revealErrors = (fields: JobFieldErrors) => {
    if (creating) {
      // The title is checked on its own popup; everything else opens the first tab that needs attention.
      if (fields.title) { setStep('title'); return }
      const first = CREATE_TABS.find((item) => item.fields.some((field) => fields[field]))
      if (!first) return
      setTab(first.key)
      setShowErrors((count) => count + 1)
      return
    }
    const first = DETAIL_TABS.find(item => item.fields.some(field => fields[field]))
    if (!first) return
    onSectionChange(first.key)
    setShowErrors(count => count + 1)
  }
  const clearError = (key: string) => { if (errors[key]) setErrors((previous) => { const next = { ...previous }; delete next[key]; return next }) }
  const set = (key: keyof JobForm, value: string) => {
    if (key === 'currency') { currencyTouched.current = true; setFollowedCountry('') }
    const follow = key === 'country' && !currencyTouched.current ? defaultCurrencyFor(value, countryCode, offeredCurrencies) : null
    if (key === 'country' && !currencyTouched.current) setFollowedCountry(follow ? properCountry(value) : '')
    setForm((previous) => ({ ...previous, [key]: value, ...(follow ? { currency: follow } : {}) }))
    clearError(key)
    if (follow) clearError('currency')
  }
  const setTitle = (value: string) => {
    const next = withTitle(form, value, available, baseline.current.order?.designationId, shownFor.current)
    shownFor.current = next.shown
    setForm(next.form)
    clearError('title')
  }

  // The title step's Continue: the details follow in the same popup.
  const next = () => {
    const problem = titleProblem(form.title)
    setErrors(problem ? { title: problem } : {})
    if (!problem) { setGeneral(''); setStep('details') }
  }
  // Leaving the New job popup after some jobs were made goes to them; otherwise unsaved work is asked about first.
  const cancel = () => { if (saving) return; if (madeIds.length > 0) void finish(madeIds); else if (dirty) setConfirm({}); else onDone() }
  const toggle = (id: string) => {
    clearError('companyId')
    setPicked((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  }

  // Once jobs exist they are listed on Jobs under their job title, lit up.
  const finish = async (ids: string[]) => {
    setSaving(true)
    await refreshMasterData(store, createdMessage(ids.length))
    if (!store.isCurrentSession()) return
    const to = afterCreate(form.title, ids, madeTitleId.current)
    onDone()
    navigate(to.to, { state: to.state })
  }

  // One job per ticked client, each in its own transaction with the title (POST /orders/new-job).
  const createJobs = async (typed: JobForm) => {
    if (pending.length === 0) { await finish(madeIds); return }
    const request = newJobRequest(typed, available)
    const optionOf = new Map(options.map((option) => [option.companyId, option]))
    const defaults = { currencyChosen: currencyTouched.current, offered: offeredCurrencies, codeOf: countryCode, properCountry }
    const results = await settleLimited(pending, AT_ONCE, (id) => api.post<Order>('/orders/new-job', { ...request, order: newJobPayload(request.order, optionOf.get(id)!, defaults) }))
    const nextMade = { ...made }
    const nextFailed: Record<string, string> = {}
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') { nextMade[pending[index]] = result.value.id; if (!madeTitleId.current) madeTitleId.current = result.value.designationId ?? '' }
      else nextFailed[pending[index]] = reasonOf(result.reason, 'This job could not be created. Please try again.')
    })
    setMade(nextMade); setFailed(nextFailed)
    const ids = [...picked.filter((id) => nextMade[id]), ...Object.keys(nextMade).filter((id) => !picked.includes(id))].map((id) => nextMade[id])
    if (Object.keys(nextFailed).length === 0) { await finish(ids); return }
    setGeneral(partialMessage(ids.length, Object.keys(nextFailed).map((id) => optionOf.get(id)?.company ?? 'a client')))
    setTab('requirements') // the reason each client failed is listed under the clients, on this tab
    // A job saved before its answer was lost then shows as "Already has this job", so trying again never makes it twice.
    await store.refresh({ keepCurrent: true }).catch(() => undefined)
  }
  const discard = () => {
    const to = confirm?.leaveTo
    setConfirm(null)
    onDone()
    if (to) navigate(to)
  }

  const save = async () => {
    if (saving) return
    const typed = { ...form, country: properCountry(form.country) }
    // In create mode the client is the ticked list (validated here as one of them); the form's own client stays empty.
    const found = validateJob(creating ? { ...typed, companyId: pending[0] ?? Object.keys(made)[0] ?? '' } : typed, counts)
    if (creating && found.companyId) found.companyId = 'Choose the client this job is for: tick one or more.'
    setErrors(found); setGeneral('')
    if (Object.keys(found).length > 0) { revealErrors(found); return }
    if (typed.country !== form.country) setForm(typed)
    setSaving(true)
    try {
      if (!order) { await createJobs(typed); return }
      const payload = jobDetailsBody(typed, available, baseline.current.order!)
      await api.put<Order>('/orders/' + order.id + '/job-details', payload)
      await refreshMasterData(store, 'Job saved')
      if (store.isCurrentSession()) onDone()
    } catch (err) {
      const mapped = jobErrorsFromApi(err instanceof ApiError ? err.detail : undefined, err instanceof Error ? err.message : '')
      setErrors(mapped.fields)
      setGeneral(mapped.general || (Object.keys(mapped.fields).length > 0 ? '' : 'We could not save the job. Please try again.'))
      revealErrors(mapped.fields)
    } finally { setSaving(false) }
  }

  const currency = order ? store.settings.currencies.find((item) => item.code === order.currency) : undefined
  const titleHint = locked ? 'The job title cannot change once candidates are matched.'
    : madeIds.length > 0 ? 'Jobs were created with this title, so it stays.'
      : pick.kind === 'new' ? `“${pick.title}” is new and will be added to your job titles.` : undefined
  const savedTitles = useMemo(() => titleChoices(available, store.orders), [available, store.orders])
  const createLabel = saving ? 'Creating…' : madeIds.length > 0 ? 'Try again' : pending.length > 1 ? `Create ${pending.length} jobs` : 'Create job'
  // Create job waits for a client: a job cannot exist without one.
  const waiting = creating && pending.length === 0 && madeIds.length === 0

  // The client is shown and picked on the Job tab and again on the Requirements tab: one value (form.companyId), two places. In the New job
  // popup (no Job tab) it is the checklist at the top of the Requirements tab.
  const clientField = (
    <>
              {creating
                ? <div className="ui-field jd-full jd-client-field">
                  <ClientChecklist choices={choices} selected={picked} failed={failed} invalid={!!errors.companyId} labelledBy="job-details-clients" onToggle={toggle}
                    label={<span className="ui-field-label" id="job-details-clients">Client<span className="ui-field-req" aria-hidden="true">*</span></span>}
                    action={<Button size="sm" variant="ghost" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setAddingClient(true)}>New client</Button>} />
                  {errors.companyId && <span className="ui-field-error" role="alert">{errors.companyId}</span>}
                </div>
                : editing
                ? <div className="ui-field">
                  <span className="ui-field-label">Client<span className="ui-field-req" aria-hidden="true">*</span></span>
                  <ClientPicker options={options} value={form.companyId} locked={locked} invalid={!!errors.companyId} emptyText="No active clients yet. Add a client first."
                    onChange={(option) => set('companyId', option.companyId)} />
                  {errors.companyId ? <span className="ui-field-error" role="alert">{errors.companyId}</span> : locked ? <span className="ui-field-hint">The client cannot change once candidates are matched.</span> : null}
                </div>
                : <Fact label="Client" empty="Not found">{company && <span className="jd-client"><Link to={`/clients/${company.clientId}`}>{company.name}</Link>{contact && <small>{contact.name}</small>}</span>}</Fact>}
    </>
  )

  // One group of fields: a tab on the job's page; in the New job popup a tab too, shown as one card.
  const pane = (key: string, label: string, content: ReactNode) => creating
    ? <div className={`jd-pane jd-card is-${key}`} role="tabpanel" aria-label={label} hidden={tab !== key}>{content}</div>
    : <div className="jd-pane" role="tabpanel" aria-label={label} hidden={section !== key}>{content}</div>

  const fields = <form id="job-details-form" className="jd-form jv-form jobs-simple" noValidate autoComplete="off" onSubmit={(event) => { event.preventDefault(); void save() }}>
        <fieldset disabled={saving || !editing} className="js-fields jd-fields">
          {!creating && pane('job', 'Job', <>
            <FormSection icon={<Briefcase size={18} />} title="Job" className="jd-sec">
              {editing
                ? <Field label="Job title" required error={errors.title} hint={titleHint}>
                  <ComboInput maxLength={160} value={form.title} onChange={setTitle} options={titles} disabled={titleLocked} invalid={!!errors.title}
                    placeholder="Enter a job title" ariaLabel="Job title" noMatchNote={(typed) => `“${typed}” will be added as a new job title.`} />
                </Field>
                : <Fact label="Job title">{designation?.title}</Fact>}
              {clientField}
              {editing
                ? <Field label="Status" error={errors.status}>
                  <Select value={form.status} onChange={(event) => set('status', event.target.value)}>
                    <option value="open">Open</option><option value="on_hold">On hold</option>
                    <option value="filled" disabled={statusBlocked('filled', counts, form.openings)}>Filled</option>
                    <option value="closed" disabled={statusBlocked('closed', counts, form.openings)}>Closed</option>
                  </Select>
                </Field>
                : <Fact label="Status">{order && <OrderStatusText order={order} today={today} />}</Fact>}
            </FormSection>
          </>)}

          {pane('skills', 'Skills', <>
            <FormSection icon={<ListChecks size={18} />} title="Responsibilities and skills" className="jd-sec">
              <p className="jd-note jd-full">{sharedTitleNote(editing ? form.title : designation?.title ?? '', editing ? sharing : store.orders.filter((item) => item.designationId === order?.designationId).length)}</p>
              {editing
                ? <Field label="Responsibilities" className="jd-full" error={errors.description}>
                  <Textarea rows={4} maxLength={20000} value={form.description} onChange={(event) => set('description', event.target.value)} placeholder="Describe the work and main duties" />
                </Field>
                : <Fact label="Responsibilities" className="jd-full">{designation?.description && <span className="jd-text">{designation.description}</span>}</Fact>}
              {editing
                ? <div className="ui-field jd-two">
                  <span className="ui-field-label">Required / additional skills</span>
                  <TagInput value={form.skills} onChange={(skills) => setForm((previous) => ({ ...previous, skills }))} suggestions={skillChoices} ariaLabel="Required / additional skills"
                    placeholder="Type a skill and press Enter" invalid={!!errors.skills} />
                  {errors.skills && <span className="ui-field-error" role="alert">{errors.skills}</span>}
                </div>
                : <Fact label="Required / additional skills" className="jd-two">{chips(designation?.requiredSkills ?? [])}</Fact>}
              {editing
                ? <Field label="Minimum experience (years)" error={errors.minExperience}>
                  <Input type="number" inputMode="numeric" min={0} max={60} step={1} value={form.minExperience} onChange={(event) => set('minExperience', event.target.value)} aria-invalid={!!errors.minExperience} />
                </Field>
                : <Fact label="Minimum experience (years)">{designation ? (designation.minExperience > 0 ? `${designation.minExperience} ${designation.minExperience === 1 ? 'year' : 'years'}` : 'No minimum') : ''}</Fact>}
            </FormSection>
          </>)}

          {pane('requirements', 'Requirements', <>
            <FormSection icon={<UserCheck size={18} />} title="Candidate requirements and salary" className="jd-sec">
              {clientField}
              {editing
                ? <Field label="Age requirement" error={errors.ageRequirement}>
                  <Input maxLength={120} value={form.ageRequirement} onChange={(event) => set('ageRequirement', event.target.value)} placeholder="Enter the agreed age range" aria-invalid={!!errors.ageRequirement} />
                </Field>
                : <Fact label="Age requirement" empty="Not specified">{order?.ageRequirement}</Fact>}
              {editing
                ? <Field label="Gender requirement" error={errors.genderRequirement}>
                  <Input maxLength={120} value={form.genderRequirement} onChange={(event) => set('genderRequirement', event.target.value)} placeholder="Enter the client's requirement" aria-invalid={!!errors.genderRequirement} />
                </Field>
                : <Fact label="Gender requirement" empty="Not specified">{order?.genderRequirement}</Fact>}
              {editing
                ? <Field label="Education requirement" className="jd-tall" error={errors.educationRequirement}>
                  <Textarea rows={4} maxLength={2000} value={form.educationRequirement} onChange={(event) => set('educationRequirement', event.target.value)} placeholder="Qualifications or education needed" aria-invalid={!!errors.educationRequirement} />
                </Field>
                : <Fact label="Education requirement" className="jd-tall" empty="Not specified">{order?.educationRequirement && <span className="jd-text">{order.educationRequirement}</span>}</Fact>}
              {editing
                ? <Field label="Salary (per month)" error={errors.salary}>
                  <Input type="number" inputMode="decimal" min={0} max={9999999999.99} step={0.01} value={form.salary} onChange={(event) => set('salary', event.target.value)} placeholder="Optional amount" aria-invalid={!!errors.salary} />
                </Field>
                : <Fact label="Salary (per month)" empty="Not set">{order && order.salary !== null && order.salary !== undefined ? <span className="tnum">{money(order.salary, order.currency)}</span> : ''}</Fact>}
              {editing
                ? <Field label="Currency" required error={errors.currency} hint={followedCountry && form.currency ? `Set from ${followedCountry}. You can change it.` : undefined}>
                  <Select value={form.currency} onChange={(event) => set('currency', event.target.value)} aria-invalid={!!errors.currency}>
                    {!form.currency && <option value="">Choose a currency</option>}
                    {currencyChoices(store.settings.currencies, order?.currency ?? form.currency).map((item) => <option key={item.code} value={item.code}>{currencyLabel(item)}</option>)}
                  </Select>
                </Field>
                : <Fact label="Currency">{currency ? currencyLabel(currency) : order?.currency}</Fact>}
            </FormSection>
          </>)}

          {pane('location', 'Location', <>
            <FormSection icon={<MapPin size={18} />} title="Location and openings" className="jd-sec">
              {editing
                ? <Field label="Country" error={errors.country} hint={creating && !form.country.trim() ? 'Blank: each client’s own place.' : undefined}>
                  <ComboInput value={form.country} onChange={(value) => set('country', value)} options={countries} ariaLabel="Country" placeholder="Start typing a country" maxLength={100}
                    prefix={<Flag country={form.country} />} renderOption={(name) => <Flag country={name} />} normalize={properCountry} noMatchNote={() => 'Any country name can be typed.'} />
                </Field>
                : <Fact label="Country" empty="Not set">{order?.country && <span className="jv-place"><Flag country={order.country} />{order.country}</span>}</Fact>}
              {editing
                ? <Field label="City" error={errors.city}><Input maxLength={100} value={form.city} onChange={(event) => set('city', event.target.value)} placeholder="Enter a city" /></Field>
                : <Fact label="City" empty="Not set">{order?.city}</Fact>}
              {editing
                ? <Field label="Openings" required error={errors.openings}>
                  <Input type="number" inputMode="numeric" min={Math.max(1, counts.deployed)} max={100000} step={1} value={form.openings} onChange={(event) => set('openings', event.target.value)} aria-invalid={!!errors.openings} />
                </Field>
                : <Fact label="Openings"><span className="tnum">{order?.openings}</span></Fact>}
              {editing
                ? <Field label="Deadline" error={errors.deadline}><DatePicker value={form.deadline} onChange={(value) => set('deadline', value)} /></Field>
                : <Fact label="Deadline" empty="No deadline">{order?.deadline && <span className={cn(isOverdue(order, today) && 'jv-late')}>{dateOnlyLabel(order.deadline)}</span>}</Fact>}
              {editing
                ? <Field label="Contract period" error={errors.contractPeriod}><Input maxLength={60} value={form.contractPeriod} onChange={(event) => set('contractPeriod', event.target.value)} placeholder="Enter the agreed period" /></Field>
                : <Fact label="Contract period" empty="Not set">{order?.contractPeriod}</Fact>}
              {editing
                ? <Field label="Benefits" hint={creating ? undefined : 'Separate them with commas.'} error={errors.benefits}>
                  <Input value={form.benefits} onChange={(event) => set('benefits', event.target.value)} placeholder={creating ? 'Separate them with commas' : 'Enter the agreed benefits'} />
                </Field>
                : <Fact label="Benefits" empty="None added">{chips(order?.benefits ?? [])}</Fact>}
            </FormSection>
          </>)}

          {pane('interview', 'Interview', <>
            <FormSection icon={<CalendarDays size={18} />} title="Interview" className="jd-sec">
              {editing
                ? <Field label="Interview date" error={errors.interviewDate}><DatePicker value={form.interviewDate} onChange={(value) => set('interviewDate', value)} /></Field>
                : <Fact label="Interview date" empty="Not set">{order?.interviewDate && dateOnlyLabel(order.interviewDate)}</Fact>}
            </FormSection>
          </>)}
        </fieldset>
      </form>

  const state = general ? <p role="alert" className="jd-error">{general}</p>
    : <span className="jd-state" aria-live="polite">{waiting ? 'Choose the client to create the job.' : creating ? 'Nothing is saved until you create the job.' : dirty ? 'You have unsaved changes.' : 'No changes yet.'}</span>
  const confirmDialog = <Dialog open={!!confirm} onClose={() => setConfirm(null)} width="sm" title={confirm?.leaveTo ? 'Leave without saving?' : 'Discard your changes?'}
      footer={<><Button variant="ghost" onClick={() => setConfirm(null)}>Keep editing</Button><Button variant="danger" onClick={discard}>Discard changes</Button></>}>
      <DialogMark />
      <p className="text-sm text-ink-600">{creating ? 'This job is not created yet. Keep editing to create it, or discard it.' : 'The changes you made to this job are not saved. Keep editing to save them, or discard them.'}</p>
    </Dialog>
  const clientDialog = addingClient && <ClientDialog onClose={() => setAddingClient(false)} onSaved={(record) => {
      setNewClients((previous) => [...previous.filter((row) => row.id !== record.id), record])
      setPicked((current) => current.includes(record.company.id) ? current : [...current, record.company.id])
      clearError('companyId')
    }} />

  // The New job popup is two separate dialogs, one after the other: the title, then every detail. Their values live here, so Change
  // (back to the title) and Continue keep everything typed.
  if (creating) {
    return <>
      {step === 'title'
        ? <JobTitleDialog key="title" value={form.title} error={errors.title} choices={savedTitles} onChange={setTitle} onCancel={cancel} onContinue={next} />
        : <Dialog key="details" open onClose={cancel} width="xl" title="New job"
          icon={<span className="cs-dlg-chip"><Briefcase size={22} strokeWidth={1.9} /></span>}
          subtitle={<>
            <b className="jd-title-name" title={cleanTitle(form.title)}>{cleanTitle(form.title)}</b>
            <span className={cn('jd-title-tag', pick.kind !== 'new' && 'is-saved')}>{pick.kind === 'new' ? 'New title' : 'Saved title'}</span>
            {madeIds.length === 0 && <button type="button" className="jd-title-change" disabled={saving} onClick={() => setStep('title')}>Change</button>}
          </>}
          strip={<Tabs className="jd-tabs jd-create-tabs" active={tab} onChange={setTab}
            tabs={CREATE_TABS.map((item) => ({ key: item.key, label: item.label, alert: item.fields.some((field) => errors[field]) || (item.key === 'requirements' && Object.keys(failed).length > 0) }))} />}
          footer={<div className="jd-foot jd-dialog-foot">
            {state}
            <div className="jd-foot-actions">
              <Button variant="ghost" disabled={saving} onClick={cancel}>Cancel</Button>
              <Button variant="primary" type="submit" form="job-details-form" disabled={saving || waiting} title={waiting ? 'Choose the client first' : undefined}>{createLabel}</Button>
            </div>
          </div>}>
          <div className="jd-create is-details" ref={body}>
            {fields}
          </div>
        </Dialog>}
      {confirmDialog}
      {clientDialog}
    </>
  }

  return <Panel flush id="job-details" className="jd-panel">
    <PanelHeader title="Job details"
      action={!editing && onEdit && store.can('manage_records') ? <Button icon={<Pencil className="h-4 w-4" />} onClick={onEdit}>Edit</Button> : undefined} />
    <Tabs tabs={DETAIL_TABS} active={section} onChange={onSectionChange} className="jd-tabs" />
    <div className="jd-body" ref={body}>{fields}</div>
    {editing && <div className="jd-foot">
      {state}
      <div className="jd-foot-actions">
        <Button variant="ghost" disabled={saving} onClick={cancel}>Cancel</Button>
        <Button variant="primary" type="submit" form="job-details-form" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</Button>
      </div>
    </div>}
    {confirmDialog}
  </Panel>
}
