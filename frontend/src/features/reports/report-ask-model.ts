/**
 * The Reports search bar ("Ask a report"): a typed question such as "list passport to be collect", "visa in progress", "Al Noor visa" or
 * "all client wise" becomes a fixed answer read from the Task report's own rows (GET /api/reports/client-status), so every number matches
 * the Task report. No AI and nothing leaves the CRM: the words are matched to the 13 stages (each row's stageNo, the same stage its Status
 * column names), to Travelled, to Current process, to Client wise, and to the client names on the rows. Spelling slips of one letter are
 * forgiven ("pasport", "vissa"). Pure (no imports), so it can be tested alone.
 */

/** The fields of a Task report row the answers use (client-status-model ClientStatusRow has them all). */
export interface AskRow {
  candidateId: string; client: string; clientId: string | null; stageNo: number; travelled: boolean
}

/** What a question asks for: the rows of some stages (or Travelled, or all of Current process), maybe for one client, or the client table. */
export interface AskAnswer {
  kind: 'list' | 'clients'
  /** Stages asked for; empty with `travelled` false = the whole Current process. */
  stages: number[]
  travelled: boolean
  /** Client asked for (its name as on the rows), or '' for every client. */
  client: string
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
    const matched = parts.filter(part => typed.some(word => sameWord(word, part))).length
    const named = joined.includes(whole) || matched === parts.length || matched >= 2
    if (named && name.length > best.length) best = name
  }
  return best
}

/** The answer to a typed question, or null when nothing in it is understood. */
export function understand(text: string, clients: readonly string[]): AskAnswer | null {
  const typed = words(text)
  if (!typed.length) return null
  const client = clientIn(text, clients)
  // the client's own words are not read as topics ("Google Systems" is a client, not Google review)
  const clientWords = new Set(client ? words(client) : [])
  const rest = typed.filter(word => !clientWords.has(word))
  const topics = TOPICS.filter(topic => has(rest, topic.words))
  // "Interview result" / "interview to be scheduled" name one stage, not both
  const narrowed = topics.some(topic => topic.stages.length === 1 && (topic.stages[0] === 3 || topic.stages[0] === 4))
    ? topics.filter(topic => topic.stages.join() !== '3,4') : topics
  const clientWise = has(rest, CLIENT_WISE) || (has(rest, CLIENT_WORDS) && !client)
  if (clientWise && !narrowed.length) return { kind: 'clients', stages: [], travelled: false, client: '', title: 'Client wise' }
  const stages = [...new Set(narrowed.flatMap(topic => topic.stages))].sort((a, b) => a - b)
  const travelled = narrowed.some(topic => topic.travelled)
  const current = has(rest, ['current', 'process', 'processing', 'pipeline', 'active', 'running']) || has(rest, ALL_WORDS) || has(rest, ['candidates', 'list'])
  if (!narrowed.length && !client && !current) return null
  const what = narrowed.length ? narrowed.map(topic => topic.title).join(' + ') : 'Current process'
  return { kind: 'list', stages, travelled, client, title: client ? `${what} · ${client}` : what }
}

/** The rows an answer lists: Travelled, the asked stages, or the whole Current process; then the client. */
export function answerRows<T extends AskRow>(answer: AskAnswer, current: readonly T[], travelled: readonly T[]): T[] {
  const stageRows = answer.stages.length ? current.filter(row => answer.stages.includes(row.stageNo)) : []
  const rows = answer.travelled || answer.stages.length
    ? [...stageRows, ...(answer.travelled ? travelled : [])]
    : [...current]
  return answer.client ? rows.filter(row => (row.client || NO_CLIENT) === answer.client) : rows
}

export const NO_CLIENT = 'No client yet'

/** "All client wise": every Current process candidate by name, grouped by client (A to Z, "No client yet" last), each client's in stage order. */
export function clientWiseRows<T extends AskRow>(current: readonly T[]): T[] {
  return [...current].sort((a, b) => Number(!a.client) - Number(!b.client) || a.client.localeCompare(b.client) || a.stageNo - b.stageNo)
}

/** The clients a list holds, for its count line ("174 candidates · 17 clients"). */
export function clientCount(rows: readonly AskRow[]): number {
  return new Set(rows.map(row => row.client || NO_CLIENT)).size
}

/** The suggestions for what is typed so far: the ready questions that start with (or contain) it, then the client names. */
export function suggestionsFor(text: string, clients: readonly string[], limit = 8): string[] {
  const wanted = text.trim().toLowerCase()
  if (!wanted) return [...SUGGESTIONS]
  const ready = SUGGESTIONS.filter(item => item.toLowerCase().includes(wanted))
  const named = clients.filter(name => name.toLowerCase().includes(wanted))
  return [...ready, ...named].slice(0, limit)
}
