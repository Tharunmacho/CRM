/**
 * Pure helpers behind the job forms (the New job dialog and the requirements form on the job's own page): the client list,
 * the job-title decision (use a saved title or add a new one), validation, the request body and the mapping of server errors to
 * the right box. No React, so they are unit tested.
 */
import type { Order } from '@/shared/model/types'
import { clientOptionLabel } from '@/features/clients/client-label'
import { filterByText } from './job-search'

export type JobFieldErrors = Record<string, string>

/* ------------------------------------------------------------------ job title */

/** A typed title as the server should keep it: extra spaces gone. */
export const cleanTitle = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim()

/** Two titles are the same job title when they only differ by case or spacing. */
export const titleKey = (value: string | null | undefined) => cleanTitle(value).toLowerCase()

export type TitleDecision =
  | { kind: 'empty' }
  | { kind: 'existing'; id: string; title: string }
  | { kind: 'new'; title: string }

/** With duplicate saved titles, editing a job keeps the designation it already references. */
export function decideTitle(typed: string, designations: { id: string; title: string }[], preferredId?: string): TitleDecision {
  const title = cleanTitle(typed)
  if (!title) return { kind: 'empty' }
  const key = titleKey(title)
  const matches = designations.filter((item) => titleKey(item.title) === key)
  const saved = matches.find((item) => item.id === preferredId) ?? matches[0]
  if (saved) return { kind: 'existing', id: saved.id, title: saved.title }
  return { kind: 'new', title }
}

/* -------------------------------------------------------------- client options */

/** One line of the client list: a company, with the contact person of the client it belongs to. */
export interface ClientOption {
  /** The company's id: the job is placed for this company. */
  companyId: string
  clientId: string
  company: string
  contact: string
  country: string
  city: string
  /** Jobs already placed for this company. */
  jobs: number
  /** Jobs already placed for the whole client (all its companies). */
  clientJobs: number
}

interface ClientLike { id: string; name: string; status: string; country?: string | null; city?: string | null }
interface CompanyLike { id: string; clientId: string; name: string; status: string; country?: string | null; city?: string | null }
interface OrderLike { companyId: string }

/**
 * The clients a job can be placed for, one entry per company ("Company (contact person)"), so a client with several companies
 * appears several times. Inactive clients and companies are left out, except the one already chosen (editing an old job). A client
 * with jobs already stays in the list: it can take as many as it needs.
 */
export function buildClientOptions(input: { clients: ClientLike[]; companies: CompanyLike[]; orders: OrderLike[]; keepCompanyId?: string; includeInactive?: boolean }): ClientOption[] {
  const clientOf = new Map(input.clients.map((client) => [client.id, client]))
  const byCompany = new Map<string, number>()
  const byClient = new Map<string, number>()
  const owner = new Map(input.companies.map((company) => [company.id, company.clientId]))
  for (const order of input.orders) {
    byCompany.set(order.companyId, (byCompany.get(order.companyId) ?? 0) + 1)
    const clientId = owner.get(order.companyId)
    if (clientId) byClient.set(clientId, (byClient.get(clientId) ?? 0) + 1)
  }
  const options: ClientOption[] = []
  for (const company of input.companies) {
    const client = clientOf.get(company.clientId)
    if (!client) continue
    const keep = company.id === input.keepCompanyId
    if (!keep && !input.includeInactive && (company.status !== 'active' || client.status !== 'active')) continue
    options.push({
      companyId: company.id, clientId: client.id, company: company.name, contact: client.name,
      country: company.country || client.country || '', city: company.city || client.city || '',
      jobs: byCompany.get(company.id) ?? 0, clientJobs: byClient.get(client.id) ?? 0,
    })
  }
  return options.sort((a, b) => a.company.localeCompare(b.company) || a.contact.localeCompare(b.contact))
}

/** The same entry as one line of text: "Gulf Build · Khalid Rahman". */
export const optionLabel = (option: Pick<ClientOption, 'company' | 'contact'>) => clientOptionLabel(option)

/** "No jobs yet", "1 job", "2 jobs". */
export const jobsLabel = (count: number) => count <= 0 ? 'No jobs yet' : count === 1 ? '1 job' : `${count} jobs`

/** Options that match the typed words (every word, any part of the company, contact person, country or city). */
export function filterClientOptions(options: ClientOption[], query: string): ClientOption[] {
  return filterByText(options, query, (option) => [option.company, option.contact, option.country, option.city])
}

/** The clients the Jobs list can be filtered by: every company that already has at least one job (inactive ones too). */
export function clientFilterOptions(input: { clients: ClientLike[]; companies: CompanyLike[]; orders: OrderLike[] }): ClientOption[] {
  return buildClientOptions({ ...input, includeInactive: true }).filter((option) => option.jobs > 0)
}

/* ------------------------------------------------------------------- the form */

/** Everything typed in the form, as strings. */
export interface JobForm {
  companyId: string
  title: string
  /** The job title's requirements (stored on the title, shared by every job with it). */
  skills: string[]
  minExperience: string
  description: string
  /** Optional eligibility notes for this job, not the shared job title. */
  ageRequirement: string
  genderRequirement: string
  educationRequirement: string
  openings: string
  country: string
  city: string
  salary: string
  currency: string
  deadline: string
  benefits: string
  contractPeriod: string
  interviewDate: string
  status: string
}

export const emptyJobForm = (companyId: string, currency: string): JobForm => ({
  companyId, title: '', skills: [], minExperience: '0', description: '', ageRequirement: '', genderRequirement: '', educationRequirement: '', openings: '1', country: '', city: '', salary: '', currency, deadline: '', benefits: '', contractPeriod: '', interviewDate: '', status: 'open',
})

export const benefitList = (text: string) => text.split(',').map((item) => item.trim()).filter(Boolean)

export const MAX_OPENINGS = 100000
export const MAX_SALARY = 9999999999.99

/** What the server already knows about a job being edited: seats deployed and candidates still active. */
export interface JobCounts { deployed: number; active: number }

/** Field-level problems keyed by field name, in plain English. An empty object means the form can be sent. */
export function validateJob(form: JobForm, counts: JobCounts = { deployed: 0, active: 0 }): JobFieldErrors {
  const errors: JobFieldErrors = {}
  if (!form.companyId) errors.companyId = 'Choose the client this job is for.'
  const title = cleanTitle(form.title)
  if (!title) errors.title = 'Enter or choose the job title.'
  else if (title.length > 160) errors.title = 'A job title can have up to 160 characters.'
  const experience = Number(form.minExperience)
  if (form.minExperience.trim() === '' || !Number.isInteger(experience) || experience < 0 || experience > 60) errors.minExperience = 'Enter the minimum experience as whole years, from 0 to 60.'
  if (form.skills.length > 100) errors.skills = 'A job title can have up to 100 required skills.'
  if (form.description.length > 20000) errors.description = 'The description is too long.'
  if ((form.ageRequirement ?? '').trim().length > 120) errors.ageRequirement = 'Use up to 120 characters for the age requirement.'
  if ((form.genderRequirement ?? '').trim().length > 120) errors.genderRequirement = 'Use up to 120 characters for the gender requirement.'
  if ((form.educationRequirement ?? '').trim().length > 2000) errors.educationRequirement = 'Use up to 2,000 characters for the education requirement.'
  const openings = Number(form.openings)
  const floor = Math.max(1, counts.deployed)
  if (form.openings.trim() === '' || !Number.isInteger(openings) || openings < 1) errors.openings = 'Enter how many people are needed, a whole number of at least 1.'
  else if (openings > MAX_OPENINGS) errors.openings = `Openings can be at most ${MAX_OPENINGS.toLocaleString('en-US')}.`
  else if (openings < floor) errors.openings = `${counts.deployed} ${counts.deployed === 1 ? 'person is' : 'people are'} already deployed, so openings cannot be lower.`
  if (form.salary.trim() !== '') {
    const salary = Number(form.salary)
    if (!Number.isFinite(salary) || salary < 0 || salary > MAX_SALARY) errors.salary = 'Enter the monthly salary as a number, zero or more.'
  }
  if (!form.currency) errors.currency = 'Choose a currency.'
  if (form.interviewDate && form.deadline && form.interviewDate > form.deadline) errors.interviewDate = 'The interview date must be on or before the deadline.'
  if (form.status === 'filled' && !errors.openings && counts.deployed < openings) errors.status = 'Filled needs every opening to be deployed.'
  if (form.status === 'closed' && counts.active > 0) errors.status = 'Finish or remove the active candidates before closing this job.'
  return errors
}

/** The order-specific fields sent by the job details form. */
export function buildJobPayload(form: JobForm, designationId: string | undefined) {
  const salary = form.salary.trim()
  return {
    companyId: form.companyId,
    designationId,
    openings: Number(form.openings),
    country: form.country.trim(),
    city: form.city.trim(),
    salary: salary === '' ? null : Number(salary),
    currency: form.currency,
    benefits: benefitList(form.benefits),
    contractPeriod: form.contractPeriod.trim(),
    interviewDate: form.interviewDate || null,
    ageRequirement: form.ageRequirement?.trim() || null,
    genderRequirement: form.genderRequirement?.trim() || null,
    educationRequirement: form.educationRequirement?.trim() || null,
    deadline: form.deadline || null,
    status: form.status || 'open',
  }
}

/** A saved job, as much of it as the form needs. */
export interface SavedJob {
  companyId: string
  openings: number
  country: string | null
  city: string | null
  salary: number | null
  currency: string
  benefits: string[]
  contractPeriod: string | null
  interviewDate?: string | null
  deadline: string | null
  status: string
  ageRequirement?: string | null
  genderRequirement?: string | null
  educationRequirement?: string | null
}

/** The form for a saved job: its own terms and its job title's shared requirements. `properCountry` spells the country the way the list does. */
export function formOfJob(order: SavedJob, designation: DesignationLike | null | undefined, properCountry: (typed: string) => string = (typed) => typed): JobForm {
  return {
    companyId: order.companyId, title: designation?.title ?? '', ...requirementsOf(designation),
    openings: String(order.openings), country: properCountry(order.country ?? ''), city: order.city ?? '',
    salary: order.salary === undefined || order.salary === null ? '' : String(order.salary), currency: order.currency, deadline: order.deadline ?? '',
    benefits: order.benefits.join(', '), contractPeriod: order.contractPeriod ?? '', interviewDate: order.interviewDate ?? '', status: order.status,
    ageRequirement: order.ageRequirement ?? '', genderRequirement: order.genderRequirement ?? '', educationRequirement: order.educationRequirement ?? '',
  }
}

/**
 * Whether two drafts say the same thing, read the way saving reads them (spaces around a value do not count). Cancel and leaving the
 * page only ask first when they do not.
 */
export function sameJobForm(a: JobForm, b: JobForm): boolean {
  return (Object.keys(a) as (keyof JobForm)[]).every((key) => key === 'skills'
    ? cleanSkills(a.skills).join('\n') === cleanSkills(b.skills).join('\n')
    : String(a[key] ?? '').trim() === String(b[key] ?? '').trim())
}

/** A status the select shows but cannot take now: Filled needs every opening deployed, Closed needs no active candidate. */
export function statusBlocked(status: string, counts: JobCounts, openings: string): boolean {
  return status === 'filled' ? counts.deployed < Number(openings) : status === 'closed' ? counts.active > 0 : false
}

/**
 * The draft after the job title box changes: choosing another saved title shows that title's requirements, typing a title that is
 * not saved clears them (a new title starts empty), and typing on within the same title keeps what is there. `shown` is the saved
 * title whose requirements are showing ('' for none); its new value comes back with the draft.
 */
export function withTitle(form: JobForm, typed: string, designations: DesignationLike[], preferredId: string | undefined, shown: string): { form: JobForm; shown: string } {
  const pick = decideTitle(typed, designations, preferredId)
  const saved = pick.kind === 'existing' ? designations.find((item) => item.id === pick.id) : undefined
  const next = { ...form, title: typed }
  if (saved && saved.id !== shown) Object.assign(next, requirementsOf(saved))
  else if (!saved && shown) Object.assign(next, requirementsOf(null))
  return { form: next, shown: saved?.id ?? '' }
}

/** The line on the shared requirements: they belong to the job title, so every client's job with it shows (and changes with) them. */
export function sharedTitleNote(title: string, jobs: number): string {
  const name = cleanTitle(title)
  const owner = name ? `every client's “${name}” job` : 'every job with this title'
  return jobs > 1 ? `Shared by ${owner} (${jobs} jobs). A change here applies to all of them.` : `Shared by ${owner}.`
}

/** The same note in one short line, for the New job popup (the whole sentence is its tooltip). */
export function sharedTitleShort(jobs: number): string {
  return jobs > 1 ? `Shared by the ${jobs} jobs with this title` : 'Shared by every job with this title'
}

/* -------------------------------------------------------------- server errors */

const FIELD_OF: Record<string, string> = {
  companyid: 'companyId', designationid: 'title', title: 'title', requiredskills: 'skills', minexperience: 'minExperience', description: 'description', openings: 'openings', country: 'country', city: 'city', salary: 'salary',
  currency: 'currency', benefits: 'benefits', contractperiod: 'contractPeriod', interviewdate: 'interviewDate', deadline: 'deadline', status: 'status',
  agerequirement: 'ageRequirement', genderrequirement: 'genderRequirement', educationrequirement: 'educationRequirement',
}

function sentence(message: string) {
  const text = message.trim()
  return /[.!?]$/.test(text) ? text : text + '.'
}

/** Which box a plain server message (HTTP 404/409 text) is about, or '' when it is about the job as a whole. */
function fieldOfMessage(message: string): string {
  if (/interview date/i.test(message)) return 'interviewDate'
  if (/openings|deployments/i.test(message)) return 'openings'
  if (/marked filled|closing/i.test(message)) return 'status'
  if (/currency/i.test(message)) return 'currency'
  if (/company|client/i.test(message)) return 'companyId'
  if (/job title|designation/i.test(message)) return 'title'
  return ''
}

/**
 * Turns the server's error body into field errors so each message shows under its box. A 422 body is a list of
 * `{loc: ['body', 'openings'], msg}`; a 404/409 body is one sentence. Whatever belongs to no box comes back in `general`.
 */
export function jobErrorsFromApi(detail: unknown, fallback = ''): { fields: JobFieldErrors; general: string } {
  const fields: JobFieldErrors = {}
  const general: string[] = []
  if (Array.isArray(detail)) {
    for (const item of detail) {
      const message = typeof item?.msg === 'string' ? item.msg : ''
      if (!message) continue
      const loc: unknown[] = Array.isArray(item.loc) ? item.loc.filter((part: unknown) => part !== 'body' && part !== 'order' && part !== 'requirements') : []
      const key = typeof loc[0] === 'string' ? FIELD_OF[loc[0].toLowerCase()] : undefined
      if (key) { if (!fields[key]) fields[key] = sentence(message.replace(/^value error, /i, '')) }
      else general.push(sentence(message.replace(/^value error, /i, '')))
    }
    return { fields, general: general.join(' ') }
  }
  const text = typeof detail === 'string' ? detail : fallback
  if (!text) return { fields, general: '' }
  const key = fieldOfMessage(text)
  if (key) fields[key] = sentence(text)
  else general.push(sentence(text))
  return { fields, general: general.join(' ') }
}

/* ----------------------------------------------------- requirements on the job title */

/** What a job title carries for matching: the required skills, the minimum years of experience and a description. */
export interface Requirements { skills: string[]; minExperience: string; description: string }

interface DesignationLike { id: string; title: string; category?: string | null; description?: string | null; requiredSkills?: string[]; minExperience?: number }

/** The form values for a saved job title (shown when the title is chosen). A new title starts empty. */
export const requirementsOf = (designation?: DesignationLike | null): Requirements => ({
  skills: [...(designation?.requiredSkills ?? [])], minExperience: String(designation?.minExperience ?? 0), description: designation?.description ?? '',
})

/** Skills trimmed, spaces collapsed, no repeats (case blind, first spelling wins). */
export function cleanSkills(skills: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of skills) {
    const skill = raw.replace(/\s+/g, ' ').trim()
    const key = skill.toLowerCase()
    if (!skill || seen.has(key)) continue
    seen.add(key)
    out.push(skill)
  }
  return out
}

/** Whether two sets of requirements say the same thing (skills compared ignoring case, order and repeats). */
export function sameRequirements(a: Requirements, b: Requirements): boolean {
  const key = (skills: string[]) => cleanSkills(skills).map((skill) => skill.toLowerCase()).sort().join('|')
  return key(a.skills) === key(b.skills) && Number(a.minExperience) === Number(b.minExperience) && a.description.trim() === b.description.trim()
}

/** Skills already used on job titles, most used first then A to Z: what the skills box suggests. */
export function skillSuggestions(designations: { requiredSkills?: string[] }[]): string[] {
  const counts = new Map<string, { text: string; count: number }>()
  for (const designation of designations) {
    for (const skill of cleanSkills(designation.requiredSkills ?? [])) {
      const key = skill.toLowerCase()
      const entry = counts.get(key)
      if (entry) entry.count += 1; else counts.set(key, { text: skill, count: 1 })
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).map((entry) => entry.text)
}

/** Only the fields shared by jobs with this designation. */
export function requirementValues(form: Requirements) {
  return {
    description: form.description.trim(),
    requiredSkills: cleanSkills(form.skills),
    minExperience: Number(form.minExperience),
  }
}

/**
 * The title's shared requirements, sent only when they differ from the saved title's (`saved`, as the form opened it), together with
 * what they were then, so the server refuses rather than overwrites a title someone changed meanwhile.
 */
function requirementChange(form: JobForm, saved: DesignationLike | undefined) {
  if (sameRequirements(requirementsOf(saved), form)) return {}
  return {
    requirements: requirementValues(form),
    expectedRequirements: saved && {
      description: saved.description ?? '', requiredSkills: saved.requiredSkills ?? [], minExperience: saved.minExperience ?? 0,
    },
  }
}

export function jobDetailsBody(form: JobForm, designations: DesignationLike[], expectedOrder: Order) {
  const pick = decideTitle(form.title, designations, expectedOrder.designationId)
  const designationId = pick.kind === 'existing' ? pick.id : undefined
  const saved = designations.find((item) => item.id === designationId)
  return { title: cleanTitle(form.title), order: buildJobPayload(form, designationId), expectedOrder, ...requirementChange(form, saved) }
}

/**
 * Body for POST /orders/new-job from the create form, before each client's own fields are filled in (see newJobPayload). The server adds
 * a new title, or updates a saved title's requirements, in the same transaction as the job.
 */
export function newJobRequest(form: JobForm, designations: DesignationLike[]) {
  const pick = decideTitle(form.title, designations)
  const designationId = pick.kind === 'existing' ? pick.id : undefined
  const saved = designations.find((item) => item.id === designationId)
  return { title: cleanTitle(form.title), order: buildJobPayload(form, designationId), ...requirementChange(form, saved) }
}
