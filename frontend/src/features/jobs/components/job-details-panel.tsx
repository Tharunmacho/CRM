import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Briefcase, CalendarDays, ListChecks, MapPin, Pencil, UserCheck } from 'lucide-react'
import { api, ApiError } from '@/shared/api/client'
import type { Order } from '@/shared/model/types'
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
import { useCountryOptions } from '@/features/clients/components/client-dialog'
import { ComboInput, TagInput } from '@/features/jobs/components/search-select'
import { ClientPicker } from '@/features/jobs/components/client-picker'
import { OrderStatusText } from '@/features/jobs/components/order-parts'
import { canonicalCountry, countryOptions } from '@/features/jobs/country-options'
import { defaultCurrencyFor } from '@/features/jobs/country-currency'
import type { OrderCounts } from '@/features/jobs/order-counts'
import { isOverdue } from '@/features/jobs/order-meta'
import {
  buildClientOptions, decideTitle, formOfJob, jobDetailsBody, jobErrorsFromApi, sameJobForm, sharedTitleNote, skillSuggestions, statusBlocked,
  validateJob, withTitle, type JobFieldErrors, type JobForm,
} from '@/features/jobs/job-form'
import '@/styles/jobs-simple.css'
import '@/styles/job-details.css'
import '@/styles/touch-targets.css'

const properCountry = (typed: string) => canonicalCountry(typed, COUNTRY_NAMES, countryCode)

const DETAIL_TABS = [
  { key: 'job', label: 'Job', fields: ['title', 'companyId', 'status'] },
  { key: 'skills', label: 'Skills', fields: ['description', 'skills', 'minExperience'] },
  { key: 'requirements', label: 'Requirements', fields: ['ageRequirement', 'genderRequirement', 'educationRequirement', 'salary', 'currency'] },
  { key: 'location', label: 'Location', fields: ['country', 'city', 'openings', 'deadline', 'contractPeriod', 'benefits'] },
  { key: 'interview', label: 'Interview', fields: ['interviewDate'] },
]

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
 * On a new job, currency follows the country until the user selects a currency. Unsaved changes are protected when leaving the page.
 */
export function JobDetailsPanel({ order, stats, today, editing, fresh, section, onSectionChange, onEdit, onDone }: {
  order: Order; stats: OrderCounts; today: string; editing: boolean; fresh: boolean; section: string; onSectionChange: (section: string) => void; onEdit: () => void; onDone: () => void
}) {
  const store = useStore()
  const navigate = useNavigate()
  const designation = store.designation(order.designationId)
  const company = store.company(order.companyId)
  const contact = company ? store.client(company.clientId) : undefined
  const used = useCountryOptions()
  const countries = useMemo(() => countryOptions(used, COUNTRY_NAMES, countryCode), [used])
  const saved = useMemo(() => formOfJob(order, designation, properCountry), [order, designation])
  const [form, setForm] = useState<JobForm>(saved)
  const [errors, setErrors] = useState<JobFieldErrors>({})
  const [general, setGeneral] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirm, setConfirm] = useState<{ leaveTo?: string } | null>(null)
  const [showErrors, setShowErrors] = useState(0)
  const [followedCountry, setFollowedCountry] = useState('')
  // Keep the values the editor actually opened, including during background workspace refreshes.
  const baseline = useRef({ order, form: saved, designations: store.designations })
  // The saved title whose requirements are showing, so choosing another title swaps them and typing a new one clears them.
  const shownFor = useRef(order.designationId)
  // The currency follows the country only while it is a default: on a job just created, until a currency is picked by hand.
  const currencyTouched = useRef(!fresh)
  const body = useRef<HTMLDivElement>(null)

  // Out of edit mode the form mirrors what is saved (and follows changes saved elsewhere); the next edit starts from it.
  useEffect(() => {
    if (editing) return
    baseline.current = { order, form: saved, designations: store.designations }
    setForm(saved); setErrors({}); setGeneral(''); setFollowedCountry('')
    shownFor.current = order.designationId
    currencyTouched.current = !fresh
  }, [editing, saved, order, store.designations, fresh])

  const counts = { deployed: stats.deployed, active: stats.matched }
  const locked = stats.profiles > 0 || stats.closed > 0
  const dirty = editing && !sameJobForm(form, baseline.current.form)
  const options = useMemo(() => buildClientOptions({ clients: store.clients, companies: store.companies, orders: store.orders, keepCompanyId: order.companyId }),
    [store.clients, store.companies, store.orders, order.companyId])
  const available = editing ? baseline.current.designations : store.designations
  const titles = useMemo(() => available.map((item) => item.title), [available])
  const skillChoices = useMemo(() => skillSuggestions(store.designations), [store.designations])
  const offeredCurrencies = useMemo(() => activeCurrencies(store.settings.currencies).map((item) => item.code), [store.settings.currencies])
  const pick = decideTitle(form.title, available, baseline.current.order.designationId)
  // Every job that would share the requirements once saved: the title's jobs, counting this one once.
  const sharing = pick.kind === 'existing' ? store.orders.filter((item) => item.designationId === pick.id && item.id !== order.id).length + 1 : 1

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

  // Show validation feedback inside the tab that contains the first invalid field.
  useEffect(() => {
    if (showErrors) body.current?.querySelector('[role="tabpanel"]:not([hidden]) .ui-field-error')?.closest('.ui-field')?.scrollIntoView({ block: 'nearest' })
  }, [showErrors])

  const revealErrors = (fields: JobFieldErrors) => {
    const first = DETAIL_TABS.find(tab => tab.fields.some(field => fields[field]))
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
    const next = withTitle(form, value, available, baseline.current.order.designationId, shownFor.current)
    shownFor.current = next.shown
    setForm(next.form)
    clearError('title')
  }

  const cancel = () => { if (saving) return; if (dirty) setConfirm({}); else onDone() }
  const discard = () => {
    const to = confirm?.leaveTo
    setConfirm(null)
    onDone()
    if (to) navigate(to)
  }

  const save = async () => {
    if (saving) return
    const typed = { ...form, country: properCountry(form.country) }
    const found = validateJob(typed, counts)
    setErrors(found); setGeneral('')
    if (Object.keys(found).length > 0) { revealErrors(found); return }
    if (typed.country !== form.country) setForm(typed)
    setSaving(true)
    try {
      const payload = jobDetailsBody(typed, available, baseline.current.order)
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

  const currency = store.settings.currencies.find((item) => item.code === order.currency)
  const titleHint = locked ? 'The job title cannot change once candidates are matched.'
    : pick.kind === 'new' ? `“${pick.title}” is new and will be added to your job titles.` : undefined

  // The client is shown and picked on the Job tab and again on the Requirements tab: one value (form.companyId), two places.
  const clientField = (
    <>
              {editing
                ? <div className="ui-field">
                  <span className="ui-field-label">Client<span className="ui-field-req" aria-hidden="true">*</span></span>
                  <ClientPicker options={options} value={form.companyId} locked={locked} invalid={!!errors.companyId} emptyText="No active clients yet. Add a client first."
                    onChange={(option) => set('companyId', option.companyId)} />
                  {errors.companyId ? <span className="ui-field-error" role="alert">{errors.companyId}</span> : locked ? <span className="ui-field-hint">The client cannot change once candidates are matched.</span> : null}
                </div>
                : <Fact label="Client" empty="Not found">{company && <span className="jd-client"><Link to={`/clients/${company.clientId}`}>{company.name}</Link>{contact && <small>{contact.name}</small>}</span>}</Fact>}
    </>
  )

  return <Panel flush id="job-details" className="jd-panel">
    <PanelHeader title="Job details"
      action={!editing && store.can('manage_records') ? <Button icon={<Pencil className="h-4 w-4" />} onClick={onEdit}>Edit</Button> : undefined} />
    <Tabs tabs={DETAIL_TABS} active={section} onChange={onSectionChange} className="jd-tabs" />
    <div className="jd-body" ref={body}>
      <form id="job-details-form" className="jd-form jv-form jobs-simple" noValidate autoComplete="off" onSubmit={(event) => { event.preventDefault(); void save() }}>
        <fieldset disabled={saving || !editing} className="js-fields jd-fields">
          <div role="tabpanel" aria-label="Job" hidden={section !== 'job'}>
            <FormSection icon={<Briefcase size={18} />} title="Job" className="jd-sec">
              {editing
                ? <Field label="Job title" required error={errors.title} hint={titleHint}>
                  <ComboInput maxLength={160} value={form.title} onChange={setTitle} options={titles} disabled={locked} invalid={!!errors.title}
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
                : <Fact label="Status"><OrderStatusText order={order} today={today} /></Fact>}
            </FormSection>
          </div>

          <div role="tabpanel" aria-label="Skills" hidden={section !== 'skills'}>
            <FormSection icon={<ListChecks size={18} />} title="Responsibilities and skills" className="jd-sec">
              <p className="jd-note jd-full">{sharedTitleNote(editing ? form.title : designation?.title ?? '', editing ? sharing : store.orders.filter((item) => item.designationId === order.designationId).length)}</p>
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
          </div>

          <div role="tabpanel" aria-label="Requirements" hidden={section !== 'requirements'}>
            <FormSection icon={<UserCheck size={18} />} title="Candidate requirements and salary" className="jd-sec">
              {clientField}
              {editing
                ? <Field label="Age requirement" error={errors.ageRequirement}>
                  <Input maxLength={120} value={form.ageRequirement} onChange={(event) => set('ageRequirement', event.target.value)} placeholder="Enter the agreed age range" aria-invalid={!!errors.ageRequirement} />
                </Field>
                : <Fact label="Age requirement" empty="Not specified">{order.ageRequirement}</Fact>}
              {editing
                ? <Field label="Gender requirement" error={errors.genderRequirement}>
                  <Input maxLength={120} value={form.genderRequirement} onChange={(event) => set('genderRequirement', event.target.value)} placeholder="Enter the client's requirement" aria-invalid={!!errors.genderRequirement} />
                </Field>
                : <Fact label="Gender requirement" empty="Not specified">{order.genderRequirement}</Fact>}
              {editing
                ? <Field label="Education requirement" className="jd-tall" error={errors.educationRequirement}>
                  <Textarea rows={4} maxLength={2000} value={form.educationRequirement} onChange={(event) => set('educationRequirement', event.target.value)} placeholder="Qualifications or education needed" aria-invalid={!!errors.educationRequirement} />
                </Field>
                : <Fact label="Education requirement" className="jd-tall" empty="Not specified">{order.educationRequirement && <span className="jd-text">{order.educationRequirement}</span>}</Fact>}
              {editing
                ? <Field label="Salary (per month)" error={errors.salary}>
                  <Input type="number" inputMode="decimal" min={0} max={9999999999.99} step={0.01} value={form.salary} onChange={(event) => set('salary', event.target.value)} placeholder="Optional amount" aria-invalid={!!errors.salary} />
                </Field>
                : <Fact label="Salary (per month)" empty="Not set">{order.salary !== null && order.salary !== undefined ? <span className="tnum">{money(order.salary, order.currency)}</span> : ''}</Fact>}
              {editing
                ? <Field label="Currency" required error={errors.currency} hint={followedCountry && form.currency ? `Set from ${followedCountry}. You can change it.` : undefined}>
                  <Select value={form.currency} onChange={(event) => set('currency', event.target.value)} aria-invalid={!!errors.currency}>
                    {!form.currency && <option value="">Choose a currency</option>}
                    {currencyChoices(store.settings.currencies, order.currency).map((item) => <option key={item.code} value={item.code}>{currencyLabel(item)}</option>)}
                  </Select>
                </Field>
                : <Fact label="Currency">{currency ? currencyLabel(currency) : order.currency}</Fact>}
            </FormSection>
          </div>

          <div role="tabpanel" aria-label="Location" hidden={section !== 'location'}>
            <FormSection icon={<MapPin size={18} />} title="Location and openings" className="jd-sec">
              {editing
                ? <Field label="Country" error={errors.country}>
                  <ComboInput value={form.country} onChange={(value) => set('country', value)} options={countries} ariaLabel="Country" placeholder="Start typing a country" maxLength={100}
                    prefix={<Flag country={form.country} />} renderOption={(name) => <Flag country={name} />} normalize={properCountry} noMatchNote={() => 'Any country name can be typed.'} />
                </Field>
                : <Fact label="Country" empty="Not set">{order.country && <span className="jv-place"><Flag country={order.country} />{order.country}</span>}</Fact>}
              {editing
                ? <Field label="City" error={errors.city}><Input maxLength={100} value={form.city} onChange={(event) => set('city', event.target.value)} placeholder="Enter a city" /></Field>
                : <Fact label="City" empty="Not set">{order.city}</Fact>}
              {editing
                ? <Field label="Openings" required error={errors.openings}>
                  <Input type="number" inputMode="numeric" min={Math.max(1, counts.deployed)} max={100000} step={1} value={form.openings} onChange={(event) => set('openings', event.target.value)} aria-invalid={!!errors.openings} />
                </Field>
                : <Fact label="Openings"><span className="tnum">{order.openings}</span></Fact>}
              {editing
                ? <Field label="Deadline" error={errors.deadline}><DatePicker value={form.deadline} onChange={(value) => set('deadline', value)} /></Field>
                : <Fact label="Deadline" empty="No deadline">{order.deadline && <span className={cn(isOverdue(order, today) && 'jv-late')}>{dateOnlyLabel(order.deadline)}</span>}</Fact>}
              {editing
                ? <Field label="Contract period" error={errors.contractPeriod}><Input maxLength={60} value={form.contractPeriod} onChange={(event) => set('contractPeriod', event.target.value)} placeholder="Enter the agreed period" /></Field>
                : <Fact label="Contract period" empty="Not set">{order.contractPeriod}</Fact>}
              {editing
                ? <Field label="Benefits" hint="Separate them with commas." error={errors.benefits}>
                  <Input value={form.benefits} onChange={(event) => set('benefits', event.target.value)} placeholder="Enter the agreed benefits" />
                </Field>
                : <Fact label="Benefits" empty="None added">{chips(order.benefits)}</Fact>}
            </FormSection>
          </div>

          <div role="tabpanel" aria-label="Interview" hidden={section !== 'interview'}>
            <FormSection icon={<CalendarDays size={18} />} title="Interview" className="jd-sec">
              {editing
                ? <Field label="Interview date" error={errors.interviewDate}><DatePicker value={form.interviewDate} onChange={(value) => set('interviewDate', value)} /></Field>
                : <Fact label="Interview date" empty="Not set">{order.interviewDate && dateOnlyLabel(order.interviewDate)}</Fact>}
            </FormSection>
          </div>
        </fieldset>
      </form>
    </div>
    {editing && <div className="jd-foot">
      {general ? <p role="alert" className="jd-error">{general}</p> : <span className="jd-state" aria-live="polite">{dirty ? 'You have unsaved changes.' : 'No changes yet.'}</span>}
      <div className="jd-foot-actions">
        <Button variant="ghost" disabled={saving} onClick={cancel}>Cancel</Button>
        <Button variant="primary" type="submit" form="job-details-form" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</Button>
      </div>
    </div>}
    <Dialog open={!!confirm} onClose={() => setConfirm(null)} width="sm" title={confirm?.leaveTo ? 'Leave without saving?' : 'Discard your changes?'}
      footer={<><Button variant="ghost" onClick={() => setConfirm(null)}>Keep editing</Button><Button variant="danger" onClick={discard}>Discard changes</Button></>}>
      <DialogMark />
      <p className="text-sm text-ink-600">The changes you made to this job are not saved. Keep editing to save them, or discard them.</p>
    </Dialog>
  </Panel>
}
