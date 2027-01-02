/**
 * The Reports search bar ("Ask a report"): type anything, as in a search engine, and it becomes a fixed answer read from the Task
 * report's own rows (GET /api/reports/client-status), so every number matches the Task report. No AI and nothing leaves the CRM.
 *
 * Understood, in any order and combined freely (spelling slips of one letter forgiven, names may be half typed: "yuva"):
 * - stages: "passport", "visa", "medical", "stage 7", "stages 5 to 9", "after visa", "before medical", "travelled", "except visa"
 * - names: clients, recruiters, job titles, agencies; several at once ("yuvaraj and srivathsala"), or left out ("except gayathri")
 * - documents: "visa received", "passport recd", "no signed offer", "offer issued", "advance missing", "advance paid"
 * - periods (the travel date for the travelled, the day the current stage began for the rest): "today", "this week", "last month",
 *   "december", "nov 2026", "2026", "last 10 days", "from 01.12.2026 to 15.12.2026"
 * - "passport expired", "passport expiring" (in 6 months, or "in 3 months"), "age above 40", "age 25 to 35"
 * - "no client", "no job title", "everyone" / "including travelled"
 * - grouping with a count table: "client wise", "recruiter wise", "job wise", "stage wise", "agency wise", "month wise"
 * - any other word is searched in every column (a candidate's name, a passport or phone number, a word in the remarks).
 * Pure (no imports), so it can be tested alone.
 */

/** The fields of a Task report row the answers use (client-status-model ClientStatusRow has them all). */
export interface AskRow {
  candidateId: string; client: string; clientId: string | null; stageNo: number; travelled: boolean
  /** The recruiter and the job title; the rest of a row's text is searched for the words nothing else understood. */
  owner?: string; position?: string
  ref?: string; originalPassport?: string; offer?: string; signedOffer?: string; visa?: string; advanceMissing?: boolean
  /** The travel day (travelled) or the day the current stage began, yyyy-mm-dd. */
  movementDay?: string | null; movementMonth?: string | null
  /** dd.mm.yyyy */
  passportExpiry?: string; dob?: string
}

/** How an answer's rows are grouped (a count table, and a line above each group's first row). */
export type AskGroup = 'client' | 'recruiter' | 'job' | 'stage' | 'agency' | 'month' | ''

/** The names a question may use besides the clients: the recruiters, job titles and agencies on the rows. */
export interface AskNames { recruiters?: readonly string[]; positions?: readonly string[]; agencies?: readonly string[] }

/** true: received (or issued, paid); false: not yet. */
export interface AskDocs { passport?: boolean; offer?: boolean; signedOffer?: boolean; visa?: boolean; advance?: boolean }

/** What a question asks for. */
export interface AskAnswer {
  kind: 'list' | 'clients'
  /** Stages asked for; empty with `travelled` false = the whole Current process. */
  stages: number[]
  travelled: boolean
  /** The first client / recruiter / job title asked for (as on the rows), or ''. */
  client: string
  owner: string
  position: string
  group: AskGroup
  /** The words nothing else understood: every one must appear somewhere in a row. */
  search: string[]
  title: string
  /** Every client / recruiter / job title / agency asked for (any of them). */
  clients: string[]; owners: string[]; positions: string[]; agencies: string[]
  /** Left out ("except Gayathri", "not visa"). */
  without: { clients: string[]; owners: string[]; positions: string[]; agencies: string[]; stages: number[] }
  docs: AskDocs
  /** yyyy-mm-dd, both ends included. */
  period: { from: string; to: string; label: string } | null
  expiry: { expired: boolean; months: number } | null
  age: { min: number; max: number } | null
  noClient: boolean; noJob: boolean
  /** The Current process and the travelled together. */
  everyone: boolean
}

/** A topic the bar understands: its words, the stages (or Travelled) it lists, and the heading. */
interface Topic { words: string[]; stages: number[]; travelled?: boolean; title: string }

/** The stage words, in the Task report Status column's own wording (client_tracker STAGE_WORDS). */
export const STAGE_TITLES: Record<number, string> = {
  1: 'Prescreening', 2: 'CV to be forwarded to client', 3: 'Interview to be scheduled', 4: 'Waiting for interview result',
  5: 'Waiting for signed offer', 6: 'Waiting for advance', 7: 'Waiting for passport', 8: 'Medical in progress', 9: 'Waiting for PCC',
  10: 'Waiting for visa', 11: 'Waiting for Google review', 12: 'Waiting for stamp', 13: 'Waiting for air ticket',
}

// Order matters only for the heading; every topic a question names is listed. Words are matched whole (one slip allowed from 5 letters).
const TOPICS: readonly Topic[] = [
  { words: ['prescreening', 'prescreen', 'screening'], stages: [1], title: STAGE_TITLES[1] },
  { words: ['cv', 'resume', 'forward', 'forwarded'], stages: [2], title: STAGE_TITLES[2] },
  { words: ['schedule', 'scheduled', 'scheduling'], stages: [3], title: STAGE_TITLES[3] },
  { words: ['result', 'results'], stages: [4], title: STAGE_TITLES[4] },
  { words: ['interview', 'interviews'], stages: [3, 4], title: 'Interview (to be scheduled or waiting for result)' },
  { words: ['offer', 'offers', 'signed'], stages: [5], title: STAGE_TITLES[5] },
  { words: ['advance', 'payment', 'amount', 'fees', 'fee'], stages: [6], title: STAGE_TITLES[6] },
  { words: ['passport', 'passports', 'pp', 'collect', 'collected', 'collection'], stages: [7], title: STAGE_TITLES[7] },
  { words: ['medical', 'medicals', 'medicle', 'gamca'], stages: [8], title: STAGE_TITLES[8] },
  { words: ['pcc', 'police', 'clearance'], stages: [9], title: STAGE_TITLES[9] },
  { words: ['visa', 'visas'], stages: [10], title: STAGE_TITLES[10] },
  { words: ['google', 'review', 'reviews'], stages: [11], title: STAGE_TITLES[11] },
  { words: ['stamp', 'stamping', 'stamped'], stages: [12], title: STAGE_TITLES[12] },
  { words: ['ticket', 'tickets', 'flight', 'air'], stages: [13], title: STAGE_TITLES[13] },
  { words: ['travelled', 'traveled', 'travel', 'deployed', 'flown'], stages: [], travelled: true, title: 'Travelled' },
]
const CLIENT_WISE = ['clientwise', 'client-wise']
const CLIENT_WORDS = ['client', 'clients', 'company', 'companies']
const ALL_WORDS = ['all', 'every', 'each', 'wise', 'summary']

/** The ready questions shown under the bar (and as suggestions while typing). */
export const SUGGESTIONS: readonly string[] = [
  'Passport to be collected', 'Visa in progress', 'Medical in progress', 'Waiting for PCC', 'Waiting for advance',
  'Waiting for signed offer', 'Air ticket pending', 'Interview', 'Prescreening', 'Travelled', 'Current process', 'All client wise',
  'Recruiter wise', 'Travelled this month', 'Advance missing', 'Passport expiring', 'Stage wise',
]

/** Lower case words, without punctuation. */
export function words(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').replace(/(^|\s)-+|-+(\s|$)/g, ' ').split(/\s+/).filter(Boolean)
}

/** Edit distance where two swapped letters count as one slip ("medicle"), stopping early past `limit`. */
function distance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[a.length][b.length]
}

/** One typed word is a topic word: the same, or one letter off when both have 5 letters or more ("pasport", "vissa", "medicle"). */
export function sameWord(typed: string, word: string): boolean {
  if (typed === word) return true
  return typed.length >= 5 && word.length >= 5 && distance(typed, word, 1) <= 1
}

/** A typed word names a part of a name: the same, one slip off, or its start when 4 letters or more are typed ("yuva" → Yuvaraj). */
function namePart(typed: string, part: string): boolean {
  if (sameWord(typed, part)) return true
  if (typed.length < 4 || part.length <= typed.length) return false
  // half typed: the name's start, with one slip from 5 letters ("srivats" → Srivathsala)
  const start = part.slice(0, typed.length)
  return start === typed || (typed.length >= 5 && distance(typed, start, 1) <= 1)
}

const has = (typed: string[], list: readonly string[]) => typed.some(word => list.some(item => sameWord(word, item)))

const GROUPS: readonly { group: Exclude<AskGroup, '' | 'client'>; words: string[] }[] = [
  { group: 'recruiter', words: ['recruiter', 'recruiters', 'staff', 'employee', 'employees', 'owner', 'owners', 'recruiterwise', 'staffwise', 'employeewise'] },
  { group: 'job', words: ['job', 'jobs', 'designation', 'designations', 'position', 'positions', 'trade', 'trades', 'title', 'titles', 'jobwise', 'designationwise'] },
  { group: 'stage', words: ['stage', 'stages', 'status', 'stagewise', 'statuswise'] },
  { group: 'agency', words: ['agency', 'agencies', 'agent', 'agents', 'reference', 'referral', 'agencywise'] },
  { group: 'month', words: ['month', 'months', 'monthwise'] },
]
const WISE = ['wise', 'by', 'per', 'each', 'every', 'group', 'grouped', 'split', 'count', 'counts', 'breakup', 'breakdown']
const NOT = ['except', 'excluding', 'exclude', 'not', 'without', 'minus', 'other', 'than', 'but', 'leave', 'leaving', 'skip', 'no']
const RECEIVED = ['received', 'recd', 'rcvd', 'recieved', 'receive', 'got', 'submitted', 'issued', 'given', 'sent', 'paid', 'collected', 'completed', 'ready', 'available', 'done', 'with', 'have', 'has']
const MISSING = ['missing', 'without', 'no', 'not', 'unpaid', 'nil', 'none', 'pending']
const EVERYONE = ['everyone', 'everybody', 'everything', 'overall', 'including', 'include', 'incl', 'whole', 'entire', 'anyone', 'anybody']
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const MONTH_WORDS = new Set([...MONTHS, 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec'])
/** Words that carry no meaning of their own here ("list of …", "show me …", "how many … are pending"). */
const FILLER = new Set(['a', 'an', 'the', 'of', 'to', 'be', 'is', 'are', 'was', 'were', 'in', 'on', 'at', 'for', 'from', 'with', 'and', 'or', 'me', 'my',
  'show', 'give', 'get', 'find', 'see', 'view', 'tell', 'list', 'lists', 'please', 'pls', 'ok', 'okay', 'who', 'which', 'what', 'whose', 'how', 'many', 'much',
  'count', 'counts', 'number', 'total', 'candidates', 'candidate', 'pending', 'waiting', 'wait', 'progress', 'still', 'yet', 'done', 'need', 'needed', 'needs',
  'details', 'detail', 'report', 'reports', 'data', 'under', 'handled', 'handling', 'collected', 'collect', 'collecting', 'sourced', 'added', 'brought', 'got',
  'their', 'his', 'her', 's', 'all', 'every', 'each', 'wise', 'by', 'per', 'group', 'grouped', 'split', 'current', 'process', 'processing', 'pipeline',
  'active', 'running', 'summary', 'now', 'this', 'that', 'these', 'those', 'has', 'have', 'had', 'do', 'does', 'did', 'it', 'them', 'any', 'only',
  'letter', 'letters', 'document', 'documents', 'doc', 'docs', 'file', 'files', 'form', 'forms', 'copy', 'copies', 'stage', 'stages', 'status',
  'people', 'persons', 'person', 'profiles', 'profile', 'applicants', 'applicant', 'name', 'names', 'want', 'wanted', 'can', 'you', 'i', 'we', 'our',
  'between', 'till', 'until', 'upto', 'up', 'since', 'during', 'within', 'into', 'gone', 'went', 'where', 'when', 'there', 'here', 'so', 'far',
  'breakup', 'breakdown', 'also', 'plus', 'along', 'together', 'both', 'either', 'then', 'after', 'before', 'above', 'below', 'over', 'less', 'more',
  'month', 'months', 'week', 'weeks', 'year', 'years', 'day', 'days', 'last', 'next', 'previous', 'past'])
const NAME_NOISE = new Set(['llc', 'wll', 'co', 'company', 'est', 'the', 'and', 'group', 'trading', 'contracting', 'services', 'admin', 'md', 'staff', 'sir', 'madam',
  'pvt', 'ltd', 'private', 'limited', 'international', 'overseas', 'global', 'agency', 'manpower', 'consultancy', 'consultants'])

/** A word of the question itself rather than a name: client words, group words, filler, topic words, months. */
const plainWord = (word: string) => CLIENT_WORDS.includes(word) || CLIENT_WISE.includes(word) || WISE.includes(word) || FILLER.has(word)
  || NOT.includes(word) || RECEIVED.includes(word) || MISSING.includes(word) || EVERYONE.includes(word) || MONTH_WORDS.has(word)
  || GROUPS.some(group => group.words.includes(word)) || TOPICS.some(topic => topic.words.includes(word))

interface Found { name: string; at: number; indexes: number[] }

/**
 * The names a question uses, best first, each typed word used once (and marked in `used`): the whole name, every word of it, two of
 * a longer one, or the first word of a personal name ("sangeetha" → Sangeetha Ramesh). A question's own words ("clients", "visa")
 * match a name only when spelled exactly ("clients" is not the client Climents).
 */
function namesIn(typed: string[], names: readonly string[], company: boolean, used: Set<number>): Found[] {
  const found: Found[] = []
  for (;;) {
    let best: Found | null = null; let bestScore = 0
    for (const name of names) {
      if (found.some(item => item.name === name)) continue
      const all = words(name)
      const parts = all.filter(part => part.length >= 3 && !NAME_NOISE.has(part) && (company || !FILLER.has(part)))
      if (!parts.length) continue
      const hits: number[] = []
      for (const part of parts) {
        const at = typed.findIndex((word, index) => !used.has(index) && !hits.includes(index) && (word === part || (!plainWord(word) && namePart(word, part))))
        if (at >= 0) hits.push(at)
      }
      if (!hits.length) continue
      const firstHit = !company && parts.length >= 2 && parts[0].length >= 4 && hits.some(index => namePart(typed[index], parts[0]))
      const named = hits.length === parts.length || hits.length >= 2 || firstHit
      const score = hits.length * 1000 + name.length
      if (named && score > bestScore) { best = { name, at: Math.min(...hits), indexes: hits }; bestScore = score }
    }
    if (!best) return found
    found.push(best)
    best.indexes.forEach(index => used.add(index))
    // the name's short and common words beside it are spent too ("al" of Al Noor, "llc", "international")
    const own = new Set(words(best.name))
    for (const index of [...best.indexes]) {
      for (const step of [-1, 1]) for (let at = index + step; at >= 0 && at < typed.length && own.has(typed[at]) && !used.has(at); at += step) used.add(at)
    }
  }
}

/** The client a question names: the longest client name whose words appear in it ("al noor visa" → "Al Noor Contracting"). */
export function clientIn(text: string, clients: readonly string[]): string {
  return namesIn(words(text), clients, true, new Set())[0]?.name ?? ''
}

const pad = (n: number) => String(n).padStart(2, '0')
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const dayOf = (value: string) => { const [y, m, d] = value.split('-').map(Number); return new Date(y, m - 1, d) }
const monthEnd = (y: number, m: number) => iso(new Date(y, m + 1, 0))
const MONTH_TITLES = MONTHS.map(month => month[0].toUpperCase() + month.slice(1))
const shown = (day: string) => day.split('-').reverse().join('.')

/** A dd.mm.yyyy (or dd-mm-yy, dd/mm/yyyy, yyyy-mm-dd) date as yyyy-mm-dd, or ''. */
export function isoDay(value: string | undefined | null): string {
  const text = (value ?? '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
  const m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/.exec(text)
  if (!m) return ''
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])
  return `${year}-${pad(Number(m[2]))}-${pad(Number(m[1]))}`
}

type Period = NonNullable<AskAnswer['period']>

/** The period a question names, and the typed words it used. */
function periodIn(text: string, typed: string[], today: string): { period: Period | null; spent: string[] } {
  const now = dayOf(today); const y = now.getFullYear(); const m = now.getMonth()
  const raw = text.toLowerCase()
  const dates = [...raw.matchAll(/\b(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/g)]
  const days = dates.map(match => isoDay(match[1])).filter(Boolean)
  const dateWords = dates.flatMap(match => words(match[1].replace(/[./-]/g, ' ')))
  if (days.length >= 2) { const [a, b] = [days[0], days[1]].sort(); return { period: { from: a, to: b, label: `${shown(a)} to ${shown(b)}` }, spent: dateWords } }
  if (days.length === 1) return { period: { from: days[0], to: days[0], label: shown(days[0]) }, spent: dateWords }
  const low = ` ${typed.join(' ')} `
  const pair = (a: string, b: string) => low.includes(` ${a} ${b} `)
  const lastDays = /\s(?:last|past)\s+(\d{1,3})\s+days?\s/.exec(low)
  if (lastDays) { const from = new Date(now); from.setDate(from.getDate() - Number(lastDays[1]) + 1); return { period: { from: iso(from), to: today, label: `last ${lastDays[1]} days` }, spent: ['last', 'past', lastDays[1], 'days', 'day'] } }
  if (typed.includes('today')) return { period: { from: today, to: today, label: 'today' }, spent: ['today'] }
  if (typed.includes('yesterday')) { const d = new Date(now); d.setDate(d.getDate() - 1); return { period: { from: iso(d), to: iso(d), label: 'yesterday' }, spent: ['yesterday'] } }
  const weekStart = (d: Date) => { const s = new Date(d); s.setDate(s.getDate() - ((s.getDay() + 6) % 7)); return s }
  if (pair('this', 'week')) return { period: { from: iso(weekStart(now)), to: today, label: 'this week' }, spent: ['this', 'week'] }
  if (pair('last', 'week') || pair('previous', 'week')) {
    const s = weekStart(now); s.setDate(s.getDate() - 7); const e = new Date(s); e.setDate(e.getDate() + 6)
    return { period: { from: iso(s), to: iso(e), label: 'last week' }, spent: ['last', 'previous', 'week'] }
  }
  if (pair('this', 'month') || pair('current', 'month')) return { period: { from: `${y}-${pad(m + 1)}-01`, to: today, label: 'this month' }, spent: ['this', 'current', 'month'] }
  if (pair('last', 'month') || pair('previous', 'month')) {
    const pm = m === 0 ? 11 : m - 1; const py = m === 0 ? y - 1 : y
    return { period: { from: `${py}-${pad(pm + 1)}-01`, to: monthEnd(py, pm), label: `${MONTH_TITLES[pm]} ${py}` }, spent: ['last', 'previous', 'month'] }
  }
  if (pair('this', 'year')) return { period: { from: `${y}-01-01`, to: today, label: `${y}` }, spent: ['this', 'year'] }
  if (pair('last', 'year')) return { period: { from: `${y - 1}-01-01`, to: `${y - 1}-12-31`, label: `${y - 1}` }, spent: ['last', 'year'] }
  const year = typed.find(word => /^20\d\d$/.test(word))
  // "may" is a month only with a year or after "in"/"of" ("may I see" is not May)
  const monthAt = typed.findIndex((word, index) => MONTH_WORDS.has(word) && (word !== 'may' || /^20\d\d$/.test(typed[index + 1] ?? '') || ['in', 'of', 'during', 'for', 'month'].includes(typed[index - 1] ?? '')))
  if (monthAt >= 0) {
    const word = typed[monthAt]
    const mi = MONTHS.findIndex(month => month.startsWith(word.slice(0, 3)))
    // a month without a year: the latest one not in the future
    const my = year ? Number(year) : (mi > m ? y - 1 : y)
    return { period: { from: `${my}-${pad(mi + 1)}-01`, to: monthEnd(my, mi), label: `${MONTH_TITLES[mi]} ${my}` }, spent: [word, ...(year ? [year] : [])] }
  }
  if (year) return { period: { from: `${year}-01-01`, to: `${year}-12-31`, label: year }, spent: [year] }
  return { period: null, spent: [] }
}

/** The stage a single topic word names (visa → 10), for "after visa", "before medical". */
function stageOfWord(word: string | undefined): number | null {
  if (!word) return null
  const topic = TOPICS.find(item => item.stages.length === 1 && item.words.some(w => sameWord(word, w)))
  return topic ? topic.stages[0] : null
}

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i)

/**
 * The answer to a typed question, or null when nothing in it is understood (only filler words). `today` (yyyy-mm-dd) anchors
 * "this month", the passport expiry and the age.
 */
export function understand(text: string, clients: readonly string[], names: AskNames = {}, today = iso(new Date())): AskAnswer | null {
  const typed = words(text)
  if (!typed.length) return null
  const low = ` ${typed.join(' ')} `
  const used = new Set<number>()
  const use = (list: readonly string[]) => typed.forEach((word, index) => { if (list.includes(word)) used.add(index) })

  // periods, ages, passport expiry, stage numbers: read first, their words are spent
  const { period, spent } = periodIn(text, typed, today)
  use(spent)
  let age: AskAnswer['age'] = null
  const ageBetween = /\sage[ds]?\s+(?:between\s+|from\s+)?(\d{2})\s+(?:to|and)\s+(\d{2})\s/.exec(low) ?? /\s(\d{2})\s+to\s+(\d{2})\s+(?:age|years|yrs)\s/.exec(low)
  const ageOver = /\sage[ds]?\s+(above|over|more\s+than|greater\s+than|min|minimum)\s+(\d{2})\s/.exec(low) ?? /\s(above|over)\s+(\d{2})\s+(?:age|years|yrs)\s/.exec(low)
  const ageUnder = /\sage[ds]?\s+(below|under|less\s+than|max|maximum|upto|up\s+to|within)\s+(\d{2})\s/.exec(low) ?? /\s(below|under)\s+(\d{2})\s+(?:age|years|yrs)\s/.exec(low)
  if (ageBetween) age = { min: Math.min(+ageBetween[1], +ageBetween[2]), max: Math.max(+ageBetween[1], +ageBetween[2]) }
  else if (ageOver || ageUnder) {
    age = {
      min: ageOver ? +ageOver[2] + (/^(above|over|more|greater)/.test(ageOver[1]) ? 1 : 0) : 0,
      max: ageUnder ? +ageUnder[2] - (/^(below|under|less)/.test(ageUnder[1]) ? 1 : 0) : 200,
    }
  }
  if (age) use(words(`${ageBetween?.[0] ?? ''} ${ageOver?.[0] ?? ''} ${ageUnder?.[0] ?? ''} age ages aged years yrs`))

  let expiry: AskAnswer['expiry'] = null
  if (/\s(expired|outdated)\s/.test(low)) { expiry = { expired: true, months: 0 }; use(['expired', 'outdated', 'passport', 'passports', 'pp']) }
  else if (/\s(expir\w*|renew\w*|validity)\s/.test(low)) {
    const months = /\s(\d{1,2})\s+months?\s/.exec(low); const years = /\s(\d)\s+years?\s/.exec(low)
    expiry = { expired: false, months: months ? +months[1] : years ? +years[1] * 12 : 6 }
    use(typed.filter(word => /^(expir|renew|validity)/.test(word)))
    use(['passport', 'passports', 'pp', 'months', 'month', 'years', 'year', 'soon', 'in', 'within', ...(months ? [months[1]] : []), ...(years ? [years[1]] : [])])
  }

  let numbered: number[] = []
  const stageRange = /\sstages?\s+(?:no\s+)?(\d{1,2})\s+(?:to|till|until|upto|and|through)\s+(\d{1,2})\s/.exec(low)
  const stageOne = /\sstages?\s+(?:no\s+)?(\d{1,2})\s/.exec(low)
  if (stageRange) { numbered = range(Math.max(1, +stageRange[1]), Math.min(13, +stageRange[2])); use(['stage', 'stages', stageRange[1], stageRange[2]]) }
  else if (stageOne && +stageOne[1] >= 1 && +stageOne[1] <= 13) { numbered = [+stageOne[1]]; use(['stage', 'stages', stageOne[1]]) }

  // "after visa", "from medical", "before offer", "upto passport": a range of stages named by a topic
  for (let index = 0; index < typed.length - 1; index++) {
    const word = typed[index]
    const at = typed[index + 1] === 'the' ? index + 2 : index + 1
    const stage = stageOfWord(typed[at])
    if (!stage) continue
    if (['after', 'beyond', 'crossed'].includes(word)) numbered = [...numbered, ...range(stage + 1, 13)]
    else if (['from', 'since'].includes(word)) numbered = [...numbered, ...range(stage, 13)]
    else if (['before'].includes(word)) numbered = [...numbered, ...range(1, stage - 1)]
    else if (['upto', 'till', 'until'].includes(word)) numbered = [...numbered, ...range(1, stage)]
    else continue
    used.add(index); used.add(at)
  }

  const noClient = /\s(no|without|missing)\s+(client|clients|company)\s/.test(low)
  const noJob = /\s(no|without|missing)\s+(job|jobs|title|designation|position)\s/.test(low)
  if (noClient) use(['client', 'clients', 'company'])
  if (noJob) use(['job', 'jobs', 'title', 'designation', 'position'])
  if (noClient || noJob) use(['no', 'without', 'missing'])

  // documents received or not: "visa received", "no signed offer", "passport recd", "advance missing", "offer issued"
  const docs: AskDocs = {}
  const open = typed.map((word, index) => used.has(index) ? '' : word)
  const openLow = ` ${open.join(' ')} `
  const gotWord = open.some(word => RECEIVED.includes(word) && !['with', 'have', 'has', 'done', 'collected'].includes(word)) || /\s(passport|pp)\s+collected\s/.test(openLow)
  const notWord = open.some(word => ['missing', 'unpaid', 'nil', 'none', 'no', 'without'].includes(word)) || /\snot\s+(received|recd|collected|paid|issued|submitted|given|sent)\s/.test(openLow)
  if (gotWord || notWord) {
    const yes = !notWord
    const at = (list: string[]) => open.some(word => list.some(item => sameWord(word, item)))
    if (at(['signed'])) docs.signedOffer = yes
    else if (at(['offer', 'offers'])) docs.offer = yes
    if (at(['passport', 'passports', 'pp'])) docs.passport = yes
    if (at(['visa', 'visas'])) docs.visa = yes
    if (at(['advance', 'payment', 'fee', 'fees', 'amount'])) docs.advance = yes
    if (Object.keys(docs).length) use(['signed', 'offer', 'offers', 'passport', 'passports', 'pp', 'visa', 'visas', 'advance', 'payment', 'fee', 'fees', 'amount',
      ...RECEIVED, 'missing', 'unpaid', 'nil', 'none', 'not', 'no', 'without', 'original'])
  }

  // names: clients, recruiters, job titles, agencies; each may be several, and each may be left out ("except gayathri and yuvaraj")
  const negatedAt = (at: number) => (at > 0 && NOT.includes(typed[at - 1])) || (at > 1 && typed[at - 2] === 'other' && typed[at - 1] === 'than')
  const split = (found: Found[]) => {
    const sorted = [...found].sort((a, b) => a.at - b.at)
    const drop = new Set<string>()
    sorted.forEach((item, i) => {
      const chained = i > 0 && drop.has(sorted[i - 1].name) && ['and', 'or'].includes(typed[item.at - 1] ?? '')
      if (negatedAt(item.at) || chained) drop.add(item.name)
    })
    return { keep: found.filter(item => !drop.has(item.name)).map(item => item.name), drop: [...drop] }
  }
  const clientFound = split(namesIn(typed, clients, true, used))
  const ownerFound = split(namesIn(typed, names.recruiters ?? [], false, used))
  const positionFound = split(namesIn(typed, names.positions ?? [], false, used))
  const agencyFound = split(namesIn(typed, names.agencies ?? [], true, used))
  typed.forEach((word, index) => { if (NOT.includes(word) && used.has(index + 1)) used.add(index) })

  const rest = typed.filter((_, index) => !used.has(index))
  const owners = ownerFound.keep
  // "collected by Yuvaraj" names the recruiter, not the passport stage
  const byPerson = owners.length > 0 && /\s(collect|collected|collecting|handled|sourced|added|brought|done|got)\s+by\s/.test(low)
  const topicRest = byPerson && !has(rest, ['passport', 'passports', 'pp']) ? rest.filter(word => !['collect', 'collected', 'collecting', 'collection'].includes(word)) : rest
  // a topic after a "not" is left out ("except visa", "not travelled")
  const droppedStages: number[] = []
  let notTravelled = false
  const topics = TOPICS.filter(topic => {
    const at = typed.findIndex((word, index) => !used.has(index) && topicRest.includes(word) && topic.words.some(item => sameWord(word, item)))
    if (at < 0) return false
    if (at > 0 && NOT.includes(typed[at - 1])) { if (topic.travelled) notTravelled = true; else droppedStages.push(...topic.stages); return false }
    return true
  })
  // "Interview result" / "interview to be scheduled" name one stage, not both
  const narrowed = topics.some(topic => topic.stages.length === 1 && (topic.stages[0] === 3 || topic.stages[0] === 4))
    ? topics.filter(topic => topic.stages.join() !== '3,4') : topics
  const wise = has(rest, WISE) || rest.some(word => word.endsWith('wise'))
  const clientWise = has(rest, CLIENT_WISE) || (rest.some(word => CLIENT_WORDS.includes(word)) && !clientFound.keep.length)
  const group: AskGroup = clientWise ? 'client'
    : GROUPS.find(entry => rest.some(word => entry.words.includes(word) && (wise || word.endsWith('wise'))))?.group ?? ''
  const understood = [...CLIENT_WISE, ...CLIENT_WORDS, ...GROUPS.flatMap(entry => entry.words), ...WISE, ...EVERYONE, ...NOT, ...RECEIVED, ...MISSING]
  const topicWord = (word: string) => TOPICS.some(topic => topic.words.some(item => sameWord(word, item)))
  const search = rest.filter(word => !FILLER.has(word) && !understood.includes(word) && !topicWord(word) && !MONTH_WORDS.has(word))
  const stages = [...new Set([...narrowed.flatMap(topic => topic.stages), ...numbered])].filter(stage => !droppedStages.includes(stage)).sort((a, b) => a - b)
  const travelledAsked = narrowed.some(topic => topic.travelled) && !notTravelled
  // "including travelled", "with travelled", "everyone": the Current process and the travelled together
  const everyone = !notTravelled && !stages.length && (has(rest, EVERYONE) || /\s(with|plus)\s+travel+ed\s/.test(low))
  const travelled = travelledAsked && !everyone
  const current = has(rest, ['current', 'process', 'processing', 'pipeline', 'active', 'running']) || has(rest, ALL_WORDS) || has(rest, ['candidates', 'list'])
  const clientsKept = clientFound.keep; const positions = positionFound.keep; const agencies = agencyFound.keep
  const dropped = [...clientFound.drop, ...ownerFound.drop, ...positionFound.drop, ...agencyFound.drop]
  const hasDocs = Object.keys(docs).length > 0
  const filtered = clientsKept.length || owners.length || positions.length || agencies.length || dropped.length || search.length || period || expiry || age || noClient || noJob || hasDocs
  if (!narrowed.length && !numbered.length && !droppedStages.length && !notTravelled && !filtered && !group && !current && !everyone) return null

  const onlySearch = search.length > 0 && !narrowed.length && !numbered.length && !group && !current && filtered === search.length
  const stageTitle = numbered.length
    ? (stages.length === 1 ? `Stage ${stages[0]} · ${STAGE_TITLES[stages[0]]}` : `Stages ${stages.join(', ')}`) + (travelled ? ' + Travelled' : '')
    : narrowed.filter(topic => !(everyone && topic.travelled)).map(topic => topic.title).join(' + ')
  const what = stageTitle || (everyone ? 'Everyone' : group === 'client' && !filtered ? 'Client wise' : onlySearch ? 'Search' : 'Current process')
  const kind = group === 'client' && !narrowed.length && !numbered.length ? 'clients' : 'list'
  const docTitles = (Object.entries(docs) as [keyof AskDocs, boolean][]).map(([key, yes]) =>
    `${DOC_TITLES[key]} ${yes ? (key === 'advance' ? 'paid' : key === 'offer' ? 'issued' : 'received') : (key === 'advance' ? 'missing' : key === 'offer' ? 'not issued' : 'not received')}`)
  const parts = [what, ...clientsKept, ...owners, ...positions, ...agencies, ...dropped.map(name => `except ${name}`),
    droppedStages.length ? `except ${[...new Set(droppedStages)].map(stage => STAGE_TITLES[stage]).join(', ')}` : '',
    ...docTitles, noClient ? 'no client yet' : '', noJob ? 'no job title' : '', period ? period.label : '',
    expiry ? (expiry.expired ? 'passport expired' : `passport expiring in ${expiry.months} months`) : '',
    age ? (age.max >= 200 ? `age ${age.min}+` : age.min <= 0 ? `age up to ${age.max}` : `age ${age.min} to ${age.max}`) : '',
    search.length ? `“${search.join(' ')}”` : ''].filter(Boolean)
  const by = group && !(kind === 'clients' && what === 'Client wise') ? ` · ${GROUP_TITLES[group]}` : ''
  return {
    kind, stages, travelled, client: clientsKept[0] ?? '', owner: owners[0] ?? '', position: positions[0] ?? '', group, search,
    title: parts.join(' · ') + by,
    clients: clientsKept, owners, positions, agencies,
    without: { clients: clientFound.drop, owners: ownerFound.drop, positions: positionFound.drop, agencies: agencyFound.drop, stages: [...new Set(droppedStages)] },
    docs, period, expiry, age, noClient, noJob, everyone,
  }
}

const DOC_TITLES: Record<keyof AskDocs, string> = { passport: 'Original passport', offer: 'Offer', signedOffer: 'Signed offer', visa: 'Visa', advance: 'Advance' }
const GROUP_TITLES: Record<Exclude<AskGroup, ''>, string> = { client: 'client wise', recruiter: 'recruiter wise', job: 'job wise', stage: 'stage wise', agency: 'agency wise', month: 'month wise' }

const present = (value: string | undefined | null) => { const text = (value ?? '').trim(); return text !== '' && text !== '—' && text !== '-' }

/** The recruiters, job titles and agencies on the rows, for understand(). */
export function namesOf(rows: readonly AskRow[], recruiters: readonly string[] = []): AskNames {
  const unique = (list: (string | undefined)[]) => [...new Set(list.map(item => (item ?? '').trim()).filter(present))].sort()
  return { recruiters: unique([...recruiters, ...rows.map(row => row.owner)]), positions: unique(rows.map(row => row.position)), agencies: unique(rows.map(row => row.ref)) }
}

/** A row holds every searched word somewhere in its text (case and punctuation ignored; one slip forgiven; digits match inside numbers). */
export function rowHas(row: object, search: readonly string[]): boolean {
  if (!search.length) return true
  const text = words(Object.values(row).filter(value => typeof value === 'string' || typeof value === 'number').join(' '))
  const joined = text.join(' ')
  const digits = joined.replace(/\D/g, '')
  return search.every(word => joined.includes(word) || text.some(part => sameWord(word, part)) || (/^\d{4,}$/.test(word) && digits.includes(word)))
}

/** The candidate's age in whole years on `today`, or null. */
function ageOf(dob: string | undefined, today: string): number | null {
  const day = isoDay(dob)
  if (!day) return null
  const [y, m, d] = day.split('-').map(Number); const [ty, tm, td] = today.split('-').map(Number)
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0)
}

/** The rows an answer lists: Travelled, the asked stages, or the whole Current process (or everyone); then every filter. */
export function answerRows<T extends AskRow>(answer: AskAnswer, current: readonly T[], travelled: readonly T[], today = iso(new Date())): T[] {
  const stageRows = answer.stages.length ? current.filter(row => answer.stages.includes(row.stageNo)) : []
  // a search alone (a candidate's name, a passport number) looks at the travelled too; so does "everyone"
  const searchAlone = answer.search.length > 0 && !answer.owners.length && !answer.clients.length && !answer.positions.length && !answer.period
  const everyone = !answer.stages.length && !answer.travelled && (answer.everyone || searchAlone)
  const rows = answer.travelled || answer.stages.length
    ? [...stageRows, ...(answer.travelled ? travelled : [])]
    : everyone ? [...current, ...travelled] : [...current]
  const without = answer.without
  const soon = (() => { const d = dayOf(today); d.setMonth(d.getMonth() + (answer.expiry?.months ?? 0)); return iso(d) })()
  const docs = answer.docs
  const kept = rows.filter(row => {
    if (answer.clients.length && !answer.clients.includes(row.client || NO_CLIENT)) return false
    if (answer.owners.length && !answer.owners.includes(row.owner ?? '')) return false
    if (answer.positions.length && !answer.positions.includes(row.position ?? '')) return false
    if (answer.agencies.length && !answer.agencies.includes(row.ref ?? '')) return false
    if (without.clients.includes(row.client) || without.owners.includes(row.owner ?? '') || without.positions.includes(row.position ?? '') || without.agencies.includes(row.ref ?? '')) return false
    if (without.stages.length && !row.travelled && without.stages.includes(row.stageNo)) return false
    if (answer.noClient && row.client) return false
    if (answer.noJob && present(row.position)) return false
    if (docs.passport !== undefined && present(row.originalPassport) !== docs.passport) return false
    if (docs.offer !== undefined && present(row.offer) !== docs.offer) return false
    if (docs.signedOffer !== undefined && present(row.signedOffer) !== docs.signedOffer) return false
    if (docs.visa !== undefined && present(row.visa) !== docs.visa) return false
    // the advance is due from stage 6: before it, a candidate is neither paid nor missing
    if (docs.advance !== undefined && ((!row.travelled && row.stageNo < 6) || !row.advanceMissing !== docs.advance)) return false
    if (answer.period) { const day = row.movementDay ?? ''; if (!day || day < answer.period.from || day > answer.period.to) return false }
    if (answer.expiry) {
      const exp = isoDay(row.passportExpiry)
      if (!exp || (answer.expiry.expired ? exp >= today : exp < today || exp > soon)) return false
    }
    if (answer.age) { const years = ageOf(row.dob, today); if (years === null || years < answer.age.min || years > answer.age.max) return false }
    return rowHas(row, answer.search)
  })
  return groupRows(kept, answer.group)
}

export const NO_CLIENT = 'No client yet'

/** The key a row is grouped by (it sorts the groups: stages and months in order). */
export function groupKey(row: AskRow, group: AskGroup): string {
  switch (group) {
    case 'client': return row.client || NO_CLIENT
    case 'recruiter': return row.owner || 'No recruiter'
    case 'job': return present(row.position) ? String(row.position) : 'No job title'
    case 'agency': return present(row.ref) ? String(row.ref) : 'No agency'
    case 'month': return row.movementMonth || (row.movementDay ?? '').slice(0, 7) || 'No date'
    case 'stage': return row.travelled ? '14 Travelled' : `${pad(row.stageNo)} ${STAGE_TITLES[row.stageNo] ?? ''}`.trim()
    default: return ''
  }
}

/** A group's name as shown ("07 Waiting for passport" → "7. Waiting for passport", "2026-12" → "December 2026"). */
export function groupLabel(key: string, group: AskGroup): string {
  if (group === 'stage') { const m = /^(\d\d) (.*)$/.exec(key); return m ? (m[1] === '14' ? m[2] : `${Number(m[1])}. ${m[2]}`) : key }
  if (group === 'month') { const m = /^(\d{4})-(\d{2})$/.exec(key); return m ? `${MONTH_TITLES[Number(m[2]) - 1]} ${m[1]}` : key }
  return key
}

/** The rows grouped (A to Z, the "No …" group last; stages and months in order), each group's in stage order. */
export function groupRows<T extends AskRow>(rows: T[], group: AskGroup): T[] {
  if (!group) return rows
  const last = (key: string) => Number(key.startsWith('No '))
  return [...rows].sort((a, b) => { const x = groupKey(a, group); const y = groupKey(b, group); return last(x) - last(y) || x.localeCompare(y) || a.stageNo - b.stageNo })
}

/** The count table of a grouped answer: each group with its candidates, in the rows' order. */
export function groupCounts(rows: readonly AskRow[], group: AskGroup): { key: string; label: string; count: number }[] {
  if (!group) return []
  const counts = new Map<string, number>()
  for (const row of rows) { const key = groupKey(row, group); counts.set(key, (counts.get(key) ?? 0) + 1) }
  return [...counts].map(([key, count]) => ({ key, label: groupLabel(key, group), count }))
}

/** "All client wise": every Current process candidate by name, grouped by client (A to Z, "No client yet" last), each client's in stage order. */
export function clientWiseRows<T extends AskRow>(current: readonly T[]): T[] {
  return groupRows([...current], 'client')
}

/** The clients a list holds, for its count line ("174 candidates · 17 clients"). */
export function clientCount(rows: readonly AskRow[]): number {
  return new Set(rows.map(row => row.client || NO_CLIENT)).size
}

/** The suggestions for what is typed so far: the ready questions that contain it, then the names it starts (last word completed). */
export function suggestionsFor(text: string, clients: readonly string[], limit = 8, names: AskNames = {}): string[] {
  const wanted = text.trim().toLowerCase()
  if (!wanted) return [...SUGGESTIONS]
  const ready = SUGGESTIONS.filter(item => item.toLowerCase().includes(wanted))
  const last = wanted.split(/\s+/).pop() ?? ''
  const named = [...clients, ...(names.recruiters ?? []), ...(names.positions ?? []), ...(names.agencies ?? [])]
    .filter(name => name.toLowerCase().includes(wanted) || (last.length >= 2 && name.toLowerCase().split(/\s+/).some(part => part.startsWith(last))))
    .map(name => name.toLowerCase().includes(wanted) ? name : `${text.trim().slice(0, text.trim().length - last.length)}${name}`.trim())
  return [...new Set([...ready, ...named])].slice(0, limit)
}
