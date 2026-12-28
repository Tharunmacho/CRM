/**
 * Client status on the Reports screen (?tab=client-status): per client (and job) the candidates the client approved and where each one is
 * with their papers, in the recruiter's own sheet. The server (GET /api/reports/client-status) derives every cell from the 13 stages; this
 * file is the screen's side: the columns, the query string, the count cards and the text search. Pure (no imports), so it can be tested alone.
 */
export interface ClientStatusRow {
  sNo: number
  applicationId: string | null; candidateId: string; orderId: string | null; clientId: string | null; client: string; orderRef: string
  ownerId: string | null; owner: string
  name: string; position: string; passportNo: string; passportExpiry: string; dob: string; contact: string; ref: string
  originalPassport: string; offer: string; signedOffer: string; visa: string
  doc: string; status: string; remarks: string
  stageNo: number; travelled: boolean
  /** The Task report's stage lists only: the stage completed (or stopped) in the period, how, the agency day (06.12.2026) and the result. */
  completedStage?: number; completedStageLabel?: string; completion?: 'completed' | 'stopped'; completedOn?: string; completedOutcome?: string
}
export interface StageFigure { no: number; label: string; completed: number; stopped: number; inStage: number }
export interface StageBlock { from: string; to: string; counts: StageFigure[]; rows: ClientStatusRow[] }
export interface ClientStatusCounts { selected: number; offers: number; signedOffers: number; passports: number; visas: number }
export interface ClientStatusResult {
  columns: string[]; rows: ClientStatusRow[]; total: number; counts: ClientStatusCounts
  clients: { id: string; name: string }[]
  orders: { id: string; label: string; clientId: string }[]
  recruiters: { id: string; name: string }[]
  /** Sent when asked with `withStages=true` (the Task report). */
  stages?: StageBlock
}
export interface ClientStatusFilters { clientId: string; orderId: string; ownerId: string; stage?: string; from?: string; to?: string; missing?: string }
export const EMPTY_CLIENT_STATUS_FILTERS: ClientStatusFilters = { clientId: '', orderId: '', ownerId: '' }

/** The sheet's columns after S.No (the table and the Excel file add S.No themselves), in the recruiter's order. */
export const CLIENT_STATUS_COLUMNS: readonly { key: keyof ClientStatusRow; label: string }[] = [
  { key: 'doc', label: 'DOC' }, { key: 'client', label: 'Client' }, { key: 'name', label: 'Candidate' },
  { key: 'passportNo', label: 'Passport' }, { key: 'position', label: 'Job title' }, { key: 'ref', label: 'Agency' },
  { key: 'status', label: 'Status' }, { key: 'remarks', label: 'Remarks' },
]
export const CLIENT_STATUS_HEADER: readonly string[] = ['S.No', ...CLIENT_STATUS_COLUMNS.map(column => column.label)]

/** A count card: its label, the row field it counts (non-blank cells) and the count's key. `selected` counts every row. */
export type CardKey = keyof ClientStatusCounts
export const CLIENT_STATUS_CARDS: readonly { key: CardKey; label: string; field: keyof ClientStatusRow | null }[] = [
  { key: 'selected', label: 'Selected', field: null }, { key: 'offers', label: 'Offers', field: 'offer' },
  { key: 'signedOffers', label: 'Signed offers', field: 'signedOffer' }, { key: 'passports', label: 'Passports', field: 'originalPassport' },
  { key: 'visas', label: 'Visas', field: 'visa' },
]

export function cellText(row: ClientStatusRow, key: keyof ClientStatusRow): string {
  const value = row[key]
  return value === null || value === undefined ? '' : String(value)
}

/**
 * The Task report's "Stage status" filter, beside Stage: which candidates of the chosen stage the sheet lists.
 *   now       = In this stage now: the Current process candidates at that stage today (the sheet as it always was; the default);
 *   completed = Completed in dates: everyone who completed the stage in From..To, even if they have since moved
 *               on, stopped later or travelled (so "Prescreening + Completed" counts how many were prescreened);
 *   stopped   = Stopped in dates: whose placement ended at that stage in From..To (e.g. Failed prescreening); never in Completed.
 * The filter shows once a date is chosen. Completed and Stopped list every stage when no Stage is chosen (one row per stage done, with a
 * "Stage" column), or only the chosen stage; their rows come from GET /api/reports/client-status?withStages=true (stages.rows).
 */
export type StageStatus = 'now' | 'completed' | 'stopped'
export const STAGE_STATUSES: readonly { value: StageStatus; label: string }[] = [
  { value: 'now', label: 'In this stage now' }, { value: 'completed', label: 'Completed in dates' }, { value: 'stopped', label: 'Stopped in dates' },
]

/** The chosen stage as a number, or null (no stage, or one of the "not received" statuses). */
export function stageNumber(filters: ClientStatusFilters): number | null {
  const no = Number(filters.stage)
  return filters.stage && Number.isInteger(no) && no > 0 ? no : null
}

/** Completed / Stopped apply once a date is chosen; otherwise the sheet is the usual "in this stage now". */
export function effectiveStageStatus(filters: ClientStatusFilters, status: StageStatus): StageStatus {
  return status !== 'now' && !!(filters.from || filters.to) ? status : 'now'
}

/** The period's completions (or stops): of the chosen stage, or of every stage when none is chosen. */
export function completedRowsFor(rows: readonly ClientStatusRow[], stage: number | null, status: Exclude<StageStatus, 'now'>): ClientStatusRow[] {
  return rows.filter(row => row.completion === status && (stage === null || row.completedStage === stage))
}

/** One Completed / Stopped row: a candidate can complete several stages in the dates, so the stage and day are part of the key. */
export function completedRowKey(row: ClientStatusRow): string {
  return `${row.candidateId}:${row.completedStage ?? ''}:${row.completion ?? ''}:${row.completedOn ?? ''}`
}

/** The sheet's columns: a Completed / Stopped list adds the stage done, the day, the result and who did it, after Status. */
export function sheetColumnsFor(status: StageStatus): readonly { key: keyof ClientStatusRow; label: string }[] {
  if (status === 'now') return CLIENT_STATUS_COLUMNS
  const at = CLIENT_STATUS_COLUMNS.findIndex(column => column.key === 'status') + 1
  return [...CLIENT_STATUS_COLUMNS.slice(0, at), { key: 'completedStageLabel', label: 'Stage' }, { key: 'completedOn', label: status === 'stopped' ? 'Stopped on' : 'Completed on' },
    { key: 'completedOutcome', label: 'Result' }, { key: 'owner', label: 'Done by' }, ...CLIENT_STATUS_COLUMNS.slice(at)]
}

/** "2026-12-01" as "01 Dec 2026". */
export function shortDate(iso: string): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const [year, month, day] = iso.split('-').map(Number)
  return year && month && day ? `${String(day).padStart(2, '0')} ${months[month - 1]} ${year}` : iso
}

/** The query string: a choice left at "all" is not sent. `stages` asks for the period's stage completions and stops too (the Task report). */
export function clientStatusPath(filters: ClientStatusFilters, options: { stages?: boolean } = {}): string {
  const query = new URLSearchParams({ process: 'current' })
  if (options.stages) query.set('withStages', 'true')
  if (filters.clientId) query.set('clientId', filters.clientId)
  if (filters.orderId) query.set('orderId', filters.orderId)
  if (filters.ownerId) query.set('ownerId', filters.ownerId)
  if (filters.stage) query.set('stage', filters.stage)
  if (filters.from) query.set('from', filters.from)
  if (filters.to) query.set('to', filters.to)
  if (filters.missing) query.set('missing', filters.missing)
  const text = query.toString()
  return `/reports/client-status${text ? `?${text}` : ''}`
}

/** The jobs the Job picker offers: the chosen client's orders (every order while no client is chosen). */
export function ordersFor(orders: ClientStatusResult['orders'], clientId: string): ClientStatusResult['orders'] {
  return clientId ? orders.filter(order => order.clientId === clientId) : orders
}

const digits = (value: string) => value.replace(/\D/g, '')

/** The text search: name, position, passport, contact, ref or client; four or more digits also find a phone typed with spaces. */
export function searchRows(rows: ClientStatusRow[], query: string): ClientStatusRow[] {
  const wanted = query.replace(/\s+/g, ' ').trim().toLowerCase()
  if (!wanted) return rows
  const number = digits(wanted)
  return rows.filter(row => {
    const haystack = [row.name, row.position, row.passportNo, row.contact, row.ref, row.client].join(' ').toLowerCase()
    return haystack.includes(wanted) || (number.length >= 4 && digits(row.contact).includes(number))
  })
}

/** The cards' numbers for these rows: every row is selected, the others count the cells that are filled. */
export function countRows(rows: ClientStatusRow[]): ClientStatusCounts {
  const filled = (field: keyof ClientStatusRow) => rows.filter(row => cellText(row, field) !== '').length
  return { selected: rows.length, offers: filled('offer'), signedOffers: filled('signedOffer'), passports: filled('originalPassport'), visas: filled('visa') }
}

/** A clicked card keeps the rows that HAVE that item; Selected (or no card) keeps them all. */
export function rowsForCard(rows: ClientStatusRow[], card: CardKey | null): ClientStatusRow[] {
  const field = CLIENT_STATUS_CARDS.find(item => item.key === card)?.field
  return field ? rows.filter(row => cellText(row, field) !== '') : rows
}

/** Clicking the chosen card again clears it. */
export function toggleCard(current: CardKey | null, clicked: CardKey): CardKey | null {
  return current === clicked || clicked === 'selected' ? null : clicked
}
