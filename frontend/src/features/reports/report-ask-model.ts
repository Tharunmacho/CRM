/**
 * The Reports search bar ("Ask a report"): a typed question such as "list passport to be collect", "visa in progress", "Al Noor visa" or
 * "all client wise", "yuvaraj passport", "welder visa recruiter wise" or a candidate's name becomes a fixed answer read from the Task report's own rows (GET /api/reports/client-status), so every number matches
 * the Task report. No AI and nothing leaves the CRM: the words are matched to the 13 stages (each row's stageNo, the same stage its Status
 * column names), to Travelled, to Current process, to Client wise, and to the client names on the rows. Spelling slips of one letter are
 * forgiven ("pasport", "vissa"). Pure (no imports), so it can be tested alone.
 */

/** The fields of a Task report row the answers use (client-status-model ClientStatusRow has them all). */
export interface AskRow {
  candidateId: string; client: string; clientId: string | null; stageNo: number; travelled: boolean
  /** The recruiter and the job title; the rest of a row's text is searched for the words nothing else understood. */
  owner?: string; position?: string
}

/** How an answer's rows are grouped (a line above each group's first row): by client, recruiter, job title or stage. */
export type AskGroup = 'client' | 'recruiter' | 'job' | 'stage' | ''

/** The names a question may use besides the clients: the recruiters and the job titles on the rows. */
export interface AskNames { recruiters?: readonly string[]; positions?: readonly string[] }

/** What a question asks for: the rows of some stages (or Travelled, or all of Current process), maybe for one client, or the client table. */
export interface AskAnswer {
  kind: 'list' | 'clients'
  /** Stages asked for; empty with `travelled` false = the whole Current process. */
  stages: number[]
  travelled: boolean
  /** Client asked for (its name as on the rows), or '' for every client. */
  client: string
  /** Recruiter asked for (as on the rows' owner), or ''. */
  owner: string
  /** Job title asked for (as on the rows), or ''. */
  position: string
  /** How the rows are grouped. */
  group: AskGroup
  /** The words nothing else understood: every one must appear somewhere in a row (a candidate's name, passport, phone, remarks…). */
  search: string[]
  /** The answer's heading, e.g. "Waiting for visa · Al Noor". */
  title: string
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
]

/** Lower case words, without punctuation. */
export function words(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter(Boolean)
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

const has = (typed: string[], list: readonly string[]) => typed.some(word => list.some(item => sameWord(word, item)))

/** A word of the question itself rather than a name: client words, group words, filler, topic words. */
const plainWord = (word: string) => CLIENT_WORDS.includes(word) || CLIENT_WISE.includes(word) || WISE.includes(word) || FILLER.has(word)
  || GROUPS.some(group => group.words.includes(word)) || TOPICS.some(topic => topic.words.includes(word))

/** The client a question names: the longest client name whose words appear in it ("al noor visa" → "Al Noor Contracting"). */
export function clientIn(text: string, clients: readonly string[]): string {
  const typed = words(text)
  const joined = ` ${typed.join(' ')} `
  let best = ''
  for (const name of clients) {
    const parts = words(name).filter(part => part.length >= 3 && !['llc', 'wll', 'co', 'company', 'est', 'the', 'and', 'group', 'trading', 'contracting', 'services'].includes(part))
    if (!parts.length) continue
    const whole = ` ${words(name).join(' ')} `
    // every word of the name, or two of them ("gulf star" for Gulf Star Hospital); one word of two is not enough ("google review")
    // a question's own words ("clients", "list", "visa") name a client only when spelled exactly as in its name ("clients" is not Climents)
    const matched = parts.filter(part => typed.some(word => word === part || (!plainWord(word) && sameWord(word, part)))).length
    const named = joined.includes(whole) || matched === parts.length || matched >= 2
    if (named && name.length > best.length) best = name
  }
  return best
}

const GROUPS: readonly { group: AskGroup; words: string[] }[] = [
  { group: 'recruiter', words: ['recruiter', 'recruiters', 'staff', 'employee', 'employees', 'owner', 'owners', 'person', 'people', 'recruiterwise', 'staffwise'] },
  { group: 'job', words: ['job', 'jobs', 'designation', 'designations', 'position', 'positions', 'trade', 'trades', 'title', 'titles', 'jobwise'] },
  { group: 'stage', words: ['stage', 'stages', 'status', 'stagewise', 'statuswise'] },
]
const WISE = ['wise', 'by', 'per', 'each', 'every', 'group', 'grouped', 'split']
/** Words that carry no meaning of their own here ("list of …", "show me …", "how many … are pending"). */
const FILLER = new Set(['a', 'an', 'the', 'of', 'to', 'be', 'is', 'are', 'was', 'were', 'in', 'on', 'at', 'for', 'from', 'with', 'and', 'or', 'me', 'my',
  'show', 'give', 'get', 'find', 'see', 'view', 'tell', 'list', 'lists', 'please', 'pls', 'ok', 'okay', 'who', 'which', 'what', 'whose', 'how', 'many', 'much',
  'count', 'number', 'total', 'candidates', 'candidate', 'pending', 'waiting', 'wait', 'progress', 'still', 'not', 'yet', 'done', 'need', 'needed', 'needs',
  'details', 'detail', 'report', 'reports', 'data', 'under', 'handled', 'handling', 'collected', 'collect', 'collecting', 'sourced', 'added', 'brought', 'got',
  'their', 'his', 'her', 's', 'all', 'every', 'each', 'wise', 'by', 'per', 'group', 'grouped', 'split', 'current', 'process', 'processing', 'pipeline',
  'active', 'running', 'summary', 'now', 'today', 'this', 'that', 'these', 'those', 'has', 'have', 'had', 'do', 'does', 'did', 'it', 'them', 'any', 'only',
  'letter', 'letters', 'document', 'documents', 'doc', 'docs', 'file', 'files', 'form', 'forms', 'copy', 'copies', 'stage', 'stages', 'status',
  // the rows carry no dates, so a period is not read ("this month")
  'month', 'months', 'week', 'weeks', 'year', 'years', 'day', 'days', 'last', 'next', 'till', 'until', 'upto', 'since'])
const NAME_NOISE = new Set(['llc', 'wll', 'co', 'company', 'est', 'the', 'and', 'group', 'trading', 'contracting', 'services', 'admin', 'md', 'staff', 'sir', 'madam'])

/** The name (of a recruiter or a job title) a question names: every word of it, or two of a longer one; one word for a one-word name. */
function nameIn(typed: string[], names: readonly string[], skip: ReadonlySet<string>): string {
  let best = ''; let bestScore = 0
  for (const name of names) {
    const parts = words(name).filter(part => part.length >= 3 && !NAME_NOISE.has(part) && !FILLER.has(part))
    if (!parts.length) continue
    const matched = parts.filter(part => typed.some(word => !skip.has(word) && sameWord(word, part))).length
    const named = matched === parts.length || matched >= 2 || (matched >= 1 && parts.length >= 2 && parts[0].length >= 4 && typed.some(word => sameWord(word, parts[0])))
    const score = matched * 100 + name.length
    if (named && score > bestScore) { best = name; bestScore = score }
  }
  return best
}

const topicWord = (word: string) => TOPICS.some(topic => topic.words.some(item => sameWord(word, item)))
  || CLIENT_WISE.includes(word) || CLIENT_WORDS.some(item => sameWord(word, item)) || GROUPS.some(group => group.words.includes(word))

/**
 * The answer to a typed question, or null when nothing in it is understood. Reads, in this order: the client named, the recruiter
 * ("yuvaraj", "by Yuvraj"), the job title ("welder"), the stages or Travelled, how to group ("client wise", "recruiter wise", "job wise",
 * "stage wise"); whatever is left is searched in the rows' text (a candidate's name, a passport or phone number, a word in the remarks).
 */
export function understand(text: string, clients: readonly string[], names: AskNames = {}): AskAnswer | null {
  const typed = words(text)
  if (!typed.length) return null
  const client = clientIn(text, clients)
  // the client's own words are not read as topics ("Google Systems" is a client, not Google review)
  const clientWords = new Set(client ? words(client) : [])
  let rest = typed.filter(word => ![...clientWords].some(part => sameWord(word, part)))
  // a recruiter's or a job's words are not topics either; a topic word is never read as a name
  const topicWords = new Set(rest.filter(topicWord))
  const owner = nameIn(rest, names.recruiters ?? [], topicWords)
  if (owner) { const own = words(owner); rest = rest.filter(word => !own.some(part => sameWord(word, part))) }
  const position = nameIn(rest, names.positions ?? [], topicWords)
  if (position) { const own = words(position); rest = rest.filter(word => !own.some(part => sameWord(word, part))) }
  // "collected by Yuvaraj" names the recruiter, not the passport stage
  const byPerson = !!owner && /\b(collect|collected|collecting|handled|sourced|added|brought|done|got)\s+by\b/i.test(text)
  const topicRest = byPerson && !has(rest, ['passport', 'passports', 'pp']) ? rest.filter(word => !['collect', 'collected', 'collecting', 'collection'].includes(word)) : rest
  const topics = TOPICS.filter(topic => has(topicRest, topic.words))
  // "Interview result" / "interview to be scheduled" name one stage, not both
  const narrowed = topics.some(topic => topic.stages.length === 1 && (topic.stages[0] === 3 || topic.stages[0] === 4))
    ? topics.filter(topic => topic.stages.join() !== '3,4') : topics
  const wise = has(rest, WISE) || rest.some(word => word.endsWith('wise'))
  const clientWise = has(rest, CLIENT_WISE) || (has(rest, CLIENT_WORDS) && !client)
  const group: AskGroup = clientWise ? 'client'
    : GROUPS.find(entry => rest.some(word => entry.words.includes(word) && (wise || word.endsWith('wise'))))?.group ?? ''
  // a group word that also names a job ("job wise") is not searched for
  const understood = new Set([...narrowed.flatMap(topic => topic.words), ...CLIENT_WISE, ...CLIENT_WORDS, ...GROUPS.flatMap(entry => entry.words), ...WISE])
  const search = rest.filter(word => !FILLER.has(word) && ![...understood].some(item => sameWord(word, item)) && !topicWord(word))
  const stages = [...new Set(narrowed.flatMap(topic => topic.stages))].sort((a, b) => a - b)
  const travelled = narrowed.some(topic => topic.travelled)
  const current = has(rest, ['current', 'process', 'processing', 'pipeline', 'active', 'running']) || has(rest, ALL_WORDS) || has(rest, ['candidates', 'list'])
  if (!narrowed.length && !client && !owner && !position && !group && !search.length && !current) return null
  const onlySearch = !narrowed.length && !client && !owner && !position && !group && !current
  const what = narrowed.length ? narrowed.map(topic => topic.title).join(' + ') : group === 'client' && !client && !owner && !position && !search.length ? 'Client wise'
    : onlySearch ? 'Search' : 'Current process'
  const kind = group === 'client' && !narrowed.length ? 'clients' : 'list'
  const parts = [what, client, owner, position, search.length ? `“${search.join(' ')}”` : ''].filter(Boolean)
  const by = group && !(kind === 'clients' && what === 'Client wise') ? ` · ${GROUP_TITLES[group]}` : ''
  return { kind, stages, travelled, client, owner, position, group, search, title: parts.join(' · ') + by }
}

const GROUP_TITLES: Record<Exclude<AskGroup, ''>, string> = { client: 'client wise', recruiter: 'recruiter wise', job: 'job wise', stage: 'stage wise' }

/** The recruiters and job titles on the rows, for understand(). */
export function namesOf(rows: readonly AskRow[], recruiters: readonly string[] = []): AskNames {
  const unique = (list: (string | undefined)[]) => [...new Set(list.map(item => (item ?? '').trim()).filter(Boolean))].sort()
  return { recruiters: unique([...recruiters, ...rows.map(row => row.owner)]), positions: unique(rows.map(row => row.position)) }
}

/** A row holds every searched word somewhere in its text (case and punctuation ignored; one slip forgiven in longer words). */
export function rowHas(row: object, search: readonly string[]): boolean {
  if (!search.length) return true
  const text = words(Object.values(row).filter(value => typeof value === 'string' || typeof value === 'number').join(' '))
  const joined = text.join(' ')
  return search.every(word => joined.includes(word) || text.some(part => sameWord(word, part)))
}

/** The rows an answer lists: Travelled, the asked stages, or the whole Current process; then the client. */
export function answerRows<T extends AskRow>(answer: AskAnswer, current: readonly T[], travelled: readonly T[]): T[] {
  const stageRows = answer.stages.length ? current.filter(row => answer.stages.includes(row.stageNo)) : []
  // a search alone (a candidate's name, a passport number) looks at the travelled too
  const everyone = !answer.stages.length && !answer.travelled && answer.search.length > 0
  const rows = answer.travelled || answer.stages.length
    ? [...stageRows, ...(answer.travelled ? travelled : [])]
    : everyone ? [...current, ...travelled] : [...current]
  const kept = rows.filter(row => (!answer.client || (row.client || NO_CLIENT) === answer.client)
    && (!answer.owner || (row.owner ?? '') === answer.owner)
    && (!answer.position || (row.position ?? '') === answer.position)
    && rowHas(row, answer.search))
  return groupRows(kept, answer.group)
}

/** The key a row is grouped by. */
export function groupKey(row: AskRow, group: AskGroup): string {
  return group === 'client' ? row.client || NO_CLIENT : group === 'recruiter' ? row.owner || 'No recruiter'
    : group === 'job' ? row.position || 'No job title' : group === 'stage' ? (row.travelled ? 'Travelled' : String(row.stageNo).padStart(2, '0')) : ''
}

/** The rows grouped (A to Z, the "No …" group last; stages in order), each group's in stage order. */
export function groupRows<T extends AskRow>(rows: T[], group: AskGroup): T[] {
  if (!group) return rows
  const last = (key: string) => Number(key.startsWith('No '))
  return [...rows].sort((a, b) => { const x = groupKey(a, group); const y = groupKey(b, group); return last(x) - last(y) || x.localeCompare(y) || a.stageNo - b.stageNo })
}

export const NO_CLIENT = 'No client yet'

/** "All client wise": every Current process candidate by name, grouped by client (A to Z, "No client yet" last), each client's in stage order. */
export function clientWiseRows<T extends AskRow>(current: readonly T[]): T[] {
  return groupRows([...current], 'client')
}

/** The clients a list holds, for its count line ("174 candidates · 17 clients"). */
export function clientCount(rows: readonly AskRow[]): number {
  return new Set(rows.map(row => row.client || NO_CLIENT)).size
}

/** The suggestions for what is typed so far: the ready questions that start with (or contain) it, then the client names. */
export function suggestionsFor(text: string, clients: readonly string[], limit = 8, names: AskNames = {}): string[] {
  const wanted = text.trim().toLowerCase()
  if (!wanted) return [...SUGGESTIONS]
  const ready = SUGGESTIONS.filter(item => item.toLowerCase().includes(wanted))
  const last = wanted.split(/\s+/).pop() ?? ''
  const named = [...clients, ...(names.recruiters ?? []), ...(names.positions ?? [])]
    .filter(name => name.toLowerCase().includes(wanted) || (last.length >= 2 && name.toLowerCase().split(/\s+/).some(part => part.startsWith(last))))
    .map(name => name.toLowerCase().includes(wanted) ? name : `${text.trim().slice(0, text.trim().length - last.length)}${name}`.trim())
  return [...new Set([...ready, ...named])].slice(0, limit)
}
