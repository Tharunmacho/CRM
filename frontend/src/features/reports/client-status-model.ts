export interface ClientStatusRow {
  sNo: number
  applicationId: string | null; candidateId: string; orderId: string | null; clientId: string | null; client: string; orderRef: string
  ownerId: string | null; owner: string
  name: string; position: string; passportNo: string; passportExpiry: string; dob: string; contact: string; ref: string
  originalPassport: string; offer: string; signedOffer: string; visa: string
  doc: string; status: string; remarks: string
  activityKind: string; completion: boolean; stageNo: number; travelled: boolean; stageLabel: string; movementDay: string | null; activityId: string
}
export interface ClientStatusCounts { selected: number; offers: number; signedOffers: number; passports: number; visas: number }
export interface ClientStatusResult {
  columns: string[]; rows: ClientStatusRow[]; total: number; counts: ClientStatusCounts
  clients: { id: string; name: string }[]
  orders: { id: string; label: string; clientId: string }[]
  recruiters: { id: string; name: string }[]
}
export interface ClientStatusFilters { clientId: string; orderId: string; ownerId: string; stage?: string; travelled?: boolean; from?: string; to?: string; missing?: string }
export const EMPTY_CLIENT_STATUS_FILTERS: ClientStatusFilters = { clientId: '', orderId: '', ownerId: '' }

/** The sheet's columns after S.No (the table and the Excel file add S.No themselves), in the recruiter's order. */
export const CLIENT_STATUS_COLUMNS: readonly { key: keyof ClientStatusRow; label: string }[] = [
  { key: 'doc', label: 'DOC' }, { key: 'client', label: 'Client' }, { key: 'name', label: 'Candidate' },
  { key: 'passportNo', label: 'Passport' }, { key: 'position', label: 'Job title' }, { key: 'ref', label: 'Agency' },
  { key: 'owner', label: 'Recruiter' }, { key: 'activityKind', label: 'Activity' }, { key: 'stageLabel', label: 'Stage' }, { key: 'status', label: 'Status' }, { key: 'movementDay', label: 'Activity date' }, { key: 'remarks', label: 'Remarks' },
]
export const CLIENT_STATUS_HEADER: readonly string[] = ['S.No', ...CLIENT_STATUS_COLUMNS.map(column => column.label)]

/** A count card: its label, the row field it counts (non-blank cells) and the count's key. `selected` counts completed stages. */
export type CardKey = keyof ClientStatusCounts
export const CLIENT_STATUS_CARDS: readonly { key: CardKey; label: string; field: keyof ClientStatusRow | null }[] = [
  { key: 'selected', label: 'Selected', field: null }, { key: 'offers', label: 'Offers', field: 'offer' },
  { key: 'signedOffers', label: 'Signed offers', field: 'signedOffer' }, { key: 'passports', label: 'Passports', field: 'originalPassport' },
  { key: 'visas', label: 'Visas', field: 'visa' },
]

export function cellText(row: ClientStatusRow, key: keyof ClientStatusRow): string {
  const value = key === 'status' ? row.status || row.stageLabel || (row.travelled ? 'Travelled' : '') : row[key]
  return value === null || value === undefined ? '' : String(value)
}

/** The query string: a choice left at "all" is not sent. */
export function clientStatusPath(filters: ClientStatusFilters): string {
  const query = new URLSearchParams({ process: 'history' })
  if (filters.clientId) query.set('clientId', filters.clientId)
  if (filters.orderId) query.set('orderId', filters.orderId)
  if (filters.ownerId) query.set('ownerId', filters.ownerId)
  if (filters.travelled) query.set('travelled', 'true')
  else if (filters.stage) query.set('stage', filters.stage)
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
    const haystack = [row.name, row.position, row.passportNo, row.contact, row.ref, row.client, row.owner, row.stageLabel, row.status, row.travelled ? 'travelled traveled' : ''].join(' ').toLowerCase()
    return haystack.includes(wanted) || (number.length >= 4 && digits(row.contact).includes(number))
  })
}

/** The cards' numbers for these rows: completed stages and milestone events in the filtered rows. */
export function countRows(rows: ClientStatusRow[]): ClientStatusCounts {
  const filled = (field: keyof ClientStatusRow) => rows.filter(row => cellText(row, field) !== '').length
  return { selected: rows.filter(row => row.completion).length, offers: filled('offer'), signedOffers: filled('signedOffer'), passports: filled('originalPassport'), visas: filled('visa') }
}

/** A clicked card keeps the rows that HAVE that item; Completed stages keeps completion events. */
export function rowsForCard(rows: ClientStatusRow[], card: CardKey | null): ClientStatusRow[] {
  if (card === 'selected') return rows.filter(row => row.completion)
  const field = CLIENT_STATUS_CARDS.find(item => item.key === card)?.field
  return field ? rows.filter(row => cellText(row, field) !== '') : rows
}

/** History arrives newest first. Keep the latest matching activity for each candidate. */
export function latestCandidateRows(rows: ClientStatusRow[]): ClientStatusRow[] {
  const byCandidate = new Map<string, ClientStatusRow>()
  for (const row of rows) {
    if (!byCandidate.has(row.candidateId)) byCandidate.set(row.candidateId, row)
  }
  return [...byCandidate.values()]
}

/** Clicking the chosen card again clears it. */
export function toggleCard(current: CardKey | null, clicked: CardKey): CardKey | null {
  return current === clicked ? null : clicked
}
