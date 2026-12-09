/**
 * The candidate profile as plain data: what each section shows, merged from the saved candidate
 * record and the stored Veris reading. No React, so it can be tested directly. Nothing is invented:
 * a value that neither source holds simply produces no row, and a section with no rows is empty.
 *
 * Merge rule: the saved candidate record wins when it holds a value, otherwise the Veris value is used.
 */
import type { Candidate } from '@/shared/model/types'
import type { CandidateOcr } from './components/ocr-types'
import { REVIEW_JOB_TITLE, fromResumeIntake, jobTitleNote, normalizeJobTitle } from './job-title'
import { humanDate, monthIndex, primaryDocument } from './ocr-view'

export type RowKind = 'text' | 'ident' | 'email' | 'link' | 'list'

export interface ProfileRow {
  label: string
  value: string
  kind?: RowKind
  /** Present for `list` rows: one entry per line. */
  items?: string[]
  /** A muted line under the value: where it came from. */
  note?: string
}

export interface JobView {
  title: string
  company: string
  location: string
  overseas: boolean
  period: string
  duration: string
  description: string
}

export interface EducationView {
  degree: string
  institution: string
  period: string
  grade: string
}

export interface ContactChip {
  kind: 'email' | 'phone' | 'whatsapp' | 'location'
  value: string
}

export interface ProfileModel {
  /** The headline job: the candidate's one job title (an older server without one: the jobs they prefer, else the resume's). */
  designation: string
  /** Muted line under the job title: source file, channel, nationality, date added. */
  meta: string[]
  contacts: ContactChip[]
  /** The Veris "Candidate details" card: who they are and how to reach them. */
  details: ProfileRow[]
  /** What the recruiter recorded about the job they want; empty for most email intakes. */
  job: ProfileRow[]
  summary: string
  /** Everything else Veris read about the person: personal particulars and experience splits. */
  additional: ProfileRow[]
  jobs: JobView[]
  experienceMeta: string
  skills: string[]
  education: EducationView[]
  certifications: string[]
  achievements: string[]
  projects: { name: string; description: string }[]
  passport: ProfileRow[]
  sourceFileName: string
}

export interface ProfileFormat {
  money: (amount: number) => string
  date: (value: string) => string
}

export const SOURCE_LABEL: Record<string, string> = {
  walk_in: 'Walk-in',
  referral: 'Referral',
  email: 'Email',
  whatsapp: 'WhatsApp',
  other: 'Other',
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const clean = (v?: string | null): string => (typeof v === 'string' ? v.trim() : '')
export const capitalise = (v?: string | null): string => {
  const t = clean(v)
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : ''
}

/** "2019-06" reads as "Jun 2019". A bare year, or anything else, is shown as written. */
export function monthLabel(value?: string | null): string {
  const v = clean(value)
  const m = /^(\d{4})-(\d{1,2})$/.exec(v)
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return `${MONTHS[Number(m[2]) - 1]} ${m[1]}`
  return v
}

export function periodLabel(start?: string | null, end?: string | null): string {
  const s = monthLabel(start)
  const e = monthLabel(end)
  if (s && e) return s === e ? s : `${s} – ${e}`
  if (s) return `From ${s}`
  if (e) return `Until ${e}`
  return ''
}

/**
 * A sortable "months since year 0" for the free-text dates on a resume: "2019-06", "Jun 2019",
 * "06/2019", "2019". "Present" sorts above everything; unreadable input sorts last (-1).
 */
export function dateKey(value?: string | null): number {
  const t = clean(value).toLowerCase()
  if (!t) return -1
  if (/^(present|current|currently|now|till date|to date|ongoing|today)\b/.test(t)) return Number.POSITIVE_INFINITY
  let m = /^(\d{4})-(\d{1,2})/.exec(t)
  if (m) return Number(m[1]) * 12 + Number(m[2]) - 1
  m = /^(\d{1,2})[/\-.](\d{4})$/.exec(t)
  if (m) return Number(m[2]) * 12 + Number(m[1]) - 1
  m = /([a-z]{3,9})\.?,?\s+(\d{4})/.exec(t)
  if (m && monthIndex(m[1]) >= 0) return Number(m[2]) * 12 + monthIndex(m[1])
  m = /\b(\d{4})\b/.exec(t)
  return m ? Number(m[1]) * 12 : -1
}

/** Only an experience figure Veris actually counted; zero months means it read none. */
const span = (months?: number, human?: string): string => (months && months > 0 ? clean(human) : '')

const years = (n?: number): string => (typeof n === 'number' && n > 0 ? `${n} ${n === 1 ? 'year' : 'years'}` : '')

/**
 * A database default of zero does not mean the reader or a staff member confirmed
 * that the candidate has no experience.  Only a positive number or an explicit
 * field-source may be stated as a fact.  This keeps profile summaries from
 * turning a missing extraction into the misleading phrase "No experience".
 */
export function experienceLabel(value: number | null | undefined, source?: 'extracted' | 'manual', qualifier = ''): string {
  const tail = qualifier ? ` ${qualifier}` : ''
  if (typeof value !== 'number' || value < 0) return 'Not confirmed'
  if (value > 0) return `${value} ${value === 1 ? 'year' : 'years'}${tail}`
  return source ? `0 years${tail}` : 'Not confirmed'
}

const digits = (v?: string | null) => (v ?? '').replace(/\D/g, '')

const row = (label: string, value: string | null | undefined, kind: RowKind = 'text'): ProfileRow | null => {
  const v = clean(value)
  return v ? { label, value: v, kind } : null
}

const listRow = (label: string, items: (string | null | undefined)[] | undefined, kind: RowKind = 'list'): ProfileRow | null => {
  const shown = (items ?? []).map((i) => clean(i)).filter(Boolean)
  return shown.length ? { label, value: shown.join(', '), kind, items: shown } : null
}

const present = (rows: (ProfileRow | null)[]): ProfileRow[] => rows.filter((r): r is ProfileRow => r !== null)

const unique = (items: string[]) => [...new Set(items)]

export function buildProfileModel(cand: Candidate, ocr: CandidateOcr | null | undefined, fmt: ProfileFormat): ProfileModel {
  const resumeDoc = primaryDocument(ocr, 'resume')
  const r = (resumeDoc?.payload ?? undefined) as CandidateOcr['resume']
  const contact = r?.contact
  const personal = r?.personal_info
  const sourceFileName = ['resume', 'passport', 'aadhaar']
    .map((kind) => primaryDocument(ocr, kind)?.source.fileName ?? '')
    .find(Boolean) ?? ''

  const savedHistory: JobView[] = (cand.workHistory ?? [])
    .filter((j) => clean(j.designation) || clean(j.company))
    .map((j) => {
      const location = clean(j.country)
      return {
        title: clean(j.designation),
        company: clean(j.company),
        location,
        overseas: Boolean(location && !/^india(?:n)?$/i.test(location)),
        period: clean(j.period),
        duration: '',
        description: '',
      }
    })
  const jobs: JobView[] = (savedHistory.length ? savedHistory : [...(r?.experience ?? [])]
    .filter((j) => clean(j.title) || clean(j.company))
    // Newest first; the current job ("Present") leads, an entry without a readable start sinks.
    .sort((a, b) => dateKey(b.start) - dateKey(a.start) || dateKey(b.end) - dateKey(a.end))
    .map((j) => ({
      title: clean(j.title),
      company: clean(j.company),
      location: clean(j.location) || clean(j.country),
      overseas: !!j.is_overseas,
      period: periodLabel(j.start, j.end),
      duration: span(j.duration_months, j.duration_human),
      description: clean(j.description),
    })))

  const savedEducation: EducationView[] = (cand.education ?? [])
    .filter((e) => clean(e.level) || clean(e.institute))
    .map((e) => ({
      degree: clean(e.level), institution: clean(e.institute),
      period: typeof e.passedYear === 'number' ? String(e.passedYear) : '', grade: '',
    }))
  const education: EducationView[] = savedEducation.length ? savedEducation : (r?.education ?? [])
    .filter((e) => clean(e.degree) || clean(e.institution))
    .map((e) => ({ degree: clean(e.degree), institution: clean(e.institution), period: periodLabel(e.start, e.end), grade: clean(e.grade) }))

  const total = span(r?.total_experience_months, r?.total_experience_human)
  const overseas = span(r?.overseas_experience_months, r?.overseas_experience_human)
  const experienceMeta = [total && `${total} in total`, overseas && `${overseas} overseas`].filter(Boolean).join(' · ')

  const sourceClaim = (key: keyof NonNullable<typeof cand.sourceClaims>) => clean(cand.sourceClaims?.[key])
  const preferred = sourceClaim('jobApplied') || cand.designations.map(clean).filter(Boolean).join(', ')
  const jobTitle = normalizeJobTitle(cand.jobTitle)
  const reviewTitle = cand.jobTitle === null && fromResumeIntake(cand)
  const designation = reviewTitle ? '' : jobTitle || preferred || clean(r?.designation)
  const email = clean(cand.email) || clean(contact?.emails?.[0])
  const whatsapp = clean(cand.whatsapp) || clean(contact?.whatsapp)
  const phone = clean(cand.phone)
  const city = clean(cand.currentCity)
  const address = clean(cand.currentAddress) || clean(contact?.address)

  const contacts: ContactChip[] = []
  if (email) contacts.push({ kind: 'email', value: email })
  if (phone) contacts.push({ kind: 'phone', value: phone })
  if (whatsapp && digits(whatsapp) !== digits(phone)) contacts.push({ kind: 'whatsapp', value: whatsapp })
  if (city || address) contacts.push({ kind: 'location', value: city || address })

  const channel = SOURCE_LABEL[cand.source] ?? clean(cand.source)
  const docChannel = clean(resumeDoc?.source.channel)
  const meta = [
    sourceFileName,
    channel && (cand.source === 'other' && docChannel ? capitalise(docChannel) : channel),
    cand.addedAt ? `Added ${fmt.date(cand.addedAt)}` : '',
  ].filter(Boolean)

  const languages = cand.languages.length ? cand.languages : (personal?.languages_known ?? [])
  const dob = clean(cand.dob) || clean(personal?.date_of_birth)

  const totalConfirmed = cand.totalExperience > 0 || Boolean(cand.fieldSources?.['experience.totalExperience'])
  const overseasConfirmed = cand.gulfExperience > 0 || Boolean(cand.fieldSources?.['experience.experienceAbroad'])
  const indiaConfirmed = (cand.experienceIndia ?? 0) > 0 || Boolean(cand.fieldSources?.['experience.experienceIndia'])
  // A reviewer can preserve exact wording such as "14 years 4 months" without changing
  // the typed numeric values used by filters and job matching.
  const totalExperience = sourceClaim('totalExperience') || (totalConfirmed ? experienceLabel(cand.totalExperience, cand.fieldSources?.['experience.totalExperience']) : total)
  const overseasExperience = sourceClaim('experienceAbroad') || (overseasConfirmed ? experienceLabel(cand.gulfExperience, cand.fieldSources?.['experience.experienceAbroad']) : overseas)
  const indiaExperience = sourceClaim('experienceIndia') || (indiaConfirmed ? experienceLabel(cand.experienceIndia, cand.fieldSources?.['experience.experienceIndia'])
    : span(r?.indian_experience_months, r?.indian_experience_human))
  const industry = clean(r?.industry)
  const qualification = clean(r?.highest_qualification)

  // Same order as the Veris dashboard: identity and role first, then how to reach them. The job title says where it came from;
  // the jobs they prefer keep their own line (an older server sends no title, and its Job title line already shows them).
  const titleRow = row('Job title', reviewTitle ? REVIEW_JOB_TITLE : designation)
  const titleNote = jobTitle ? jobTitleNote(cand.jobTitleSource, 'line') : ''
  const details = present([
    row('Name', cand.name),
    titleRow && titleNote ? { ...titleRow, note: titleNote } : titleRow,
    (jobTitle || reviewTitle) ? row('Job preferred', preferred) : null,
    row('Industry', industry),
    row('Highest qualification', qualification),
    row('Total experience', totalExperience),
    listRow('Languages', languages),
    row('Email', email, 'email'),
    row('Phone', phone, 'ident'),
    row('WhatsApp', whatsapp && digits(whatsapp) !== digits(phone) ? whatsapp : '', 'ident'),
    row('LinkedIn', contact?.linkedin, 'link'),
    row('GitHub', contact?.github, 'link'),
    listRow('Websites', contact?.websites, 'link'),
    row('Address', address),
    row('Current city', city && city !== address ? city : ''),
  ])

  const job = present([
    row('Expected salary', sourceClaim('expectedSalary') || (cand.expectedSalary != null ? fmt.money(cand.expectedSalary) : '')),
  ])

  const additional = present([
    row('Date of birth', humanDate(dob)),
    row('Gender', capitalise(cand.gender) || capitalise(personal?.gender)),
    row('Nationality', clean(cand.nationality) || clean(personal?.nationality)),
    row('Marital status', capitalise(cand.maritalStatus) || capitalise(personal?.marital_status)),
    row("Father's name", clean(cand.fatherName) || personal?.father_name),
    row("Mother's name", personal?.mother_name),
    row('Place of birth', personal?.place_of_birth),
    row('Religion', personal?.religion),
    row('Experience in India', indiaExperience),
    row('Overseas experience', overseasExperience),
  ])

  const pd = r?.passport_details
  const passport = present([
    row('Passport number', clean(cand.passportNo) || clean(pd?.passport_number), 'ident'),
    row('Place of issue', clean(cand.passportPlace) || clean(pd?.place_of_issue)),
    row('Issue date', humanDate(clean(cand.passportIssue) || clean(pd?.date_of_issue))),
    row('Expiry date', humanDate(clean(cand.passportExpiry) || clean(pd?.date_of_expiry))),
  ])

  const list = (items?: string[]) => unique((items ?? []).map(clean).filter(Boolean))
  return {
    designation,
    meta,
    contacts,
    details,
    job,
    summary: clean(r?.summary),
    additional,
    jobs,
    experienceMeta,
    skills: cand.skills.length ? cand.skills.map(clean).filter(Boolean) : list(r?.skills),
    education,
    certifications: list(r?.certifications),
    achievements: list(r?.achievements),
    projects: (r?.projects ?? []).filter((p) => clean(p.name)).map((p) => ({ name: clean(p.name), description: clean(p.description) })),
    passport,
    sourceFileName,
  }
}
