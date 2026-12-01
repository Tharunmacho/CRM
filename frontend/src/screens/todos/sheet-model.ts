/**
 * Pure logic of the Daily Management Organizer (no React, no DOM, so it is unit tested): the six sections, the rows the page keeps while a
 * person types, where Enter moves to, the counts shown on every section and the wording of the stamps.
 * The rules behind "carried" and "overdue" live on the server (backend/app/services/todo_sheet.py); the page only displays them.
 */

export type SectionKey = 'recruitment' | 'admin' | 'meetings' | 'interviews' | 'receivables' | 'payables'
export type CellKey = 'client' | 'purpose' | 'contact' | 'remarks'
export type SheetStatus = 'pending' | 'completed'

export interface SectionInfo { key: SectionKey; label: string; activities: string[] }

/**
 * The client's workbook (Care_India_Daily_Organizer, sheet "6 Modules & Activities"): six modules in this order, each with its OWN
 * specific activities. The server holds the same list (backend/app/services/todo_sheet.py) and a backend test keeps the two identical.
 */
export const SECTIONS: SectionInfo[] = [
  { key: 'recruitment', label: 'Recruitment Follow-up', activities: ['Client requirements', 'Candidates', 'Offers', 'Visa', 'Travel'] },
  { key: 'admin', label: 'Admin Follow-up', activities: ['Staff', 'Documents', 'Office', 'Compliance', 'CRM'] },
  { key: 'meetings', label: 'Meetings & Appointments', activities: ['Clients', 'Associates', 'Government', 'Internal'] },
  { key: 'interviews', label: 'Interviews', activities: ['Client interviews', 'Candidates', 'Results', 'Re-interviews'] },
  { key: 'receivables', label: 'Receivables', activities: ['Invoices', 'Client payments', 'Overdue', 'Collection'] },
  { key: 'payables', label: 'Payables', activities: ['Suppliers', 'Associates', 'Medical', 'Expenses', 'Due dates'] },
]

/** What each module calls its columns and what its empty cells hint at. The canonical headings (Client / Vendor, ...) stay in every export. */
export interface ModuleWords { client: string; clientHint: string; purposeHint: string; contactHint: string; remarksHint: string }
export const WORDS: Record<SectionKey, ModuleWords> = {
  recruitment: { client: 'Client / Vendor', clientHint: 'Client or agency, country', purposeHint: 'e.g. Arrange air tickets for travelling workers', contactHint: 'Who to contact', remarksHint: 'e.g. Confirm worker names, travel dates, ticket status' },
  admin: { client: 'Client / Vendor', clientHint: 'Office, authority or vendor', purposeHint: 'e.g. Renew the trade licence', contactHint: 'Staff or authority', remarksHint: 'Documents, deadline, next step' },
  meetings: { client: 'With whom', clientHint: 'Client, associate or office', purposeHint: 'Purpose of the meeting', contactHint: 'Contact person', remarksHint: 'Time, place or link' },
  interviews: { client: 'Candidate / Client', clientHint: 'Candidate or client', purposeHint: 'e.g. Client interview for 6 electricians', contactHint: 'Coordinator', remarksHint: 'Mode, time, result' },
  receivables: { client: 'Client', clientHint: 'Client to collect from', purposeHint: 'Invoice or amount to collect', contactHint: 'Client accounts contact', remarksHint: 'Amount, due date, reminders' },
  payables: { client: 'Supplier / Vendor', clientHint: 'Supplier or vendor', purposeHint: 'What is to be paid', contactHint: 'Who to pay or inform', remarksHint: 'Amount, due date, payment status' },
}

export const COLUMNS: { key: CellKey; label: string; limit: number }[] = [
  { key: 'client', label: 'Client / Vendor', limit: 300 },
  { key: 'purpose', label: 'Purpose / Task', limit: 1000 },
  { key: 'contact', label: 'To Whom to Contact', limit: 300 },
  { key: 'remarks', label: 'Remarks', limit: 4000 },
]
export const CELL_KEYS = COLUMNS.map(column => column.key)

/** A line as the server returns it. */
export interface SheetLine {
  id: string
  ownerId: string
  ownerName: string
  workDate: string
  section: SectionKey
  /** One of the module's own activities, or an empty string. */
  activity: string
  client: string
  purpose: string
  contact: string
  remarks: string
  status: SheetStatus
  position: number
  carried: boolean
  overdue: boolean
  createdAt: string
  createdByName: string
  updatedAt: string
  updatedByName: string
  completedAt: string | null
  completedByName: string
}

export interface Tally { total: number; completed: number; pending: number; carried: number; overdue: number; rate: number }
export type Values = Record<CellKey, string>

/** One row of the page: a saved line (id set, `line` is what the server last confirmed) or a draft nobody has saved yet. */
export interface DraftRow {
  key: string
  section: SectionKey
  /** One of the module's own activities, or an empty string. */
  activity: string
  id: string | null
  values: Values
  status: SheetStatus
  line: SheetLine | null
}

export const emptyValues = (): Values => ({ client: '', purpose: '', contact: '', remarks: '' })
export const isBlank = (values: Values) => CELL_KEYS.every(key => !values[key].trim())

export const draftOf = (line: SheetLine): DraftRow => ({
  key: line.id, section: line.section, activity: line.activity ?? '', id: line.id, status: line.status, line,
  values: { client: line.client, purpose: line.purpose, contact: line.contact, remarks: line.remarks },
})

export const blankRow = (section: SectionKey, key: string): DraftRow =>
  ({ key, section, activity: '', id: null, values: emptyValues(), status: 'pending', line: null })

export type Changes = Partial<Values> & { activity?: string; section?: SectionKey }

/** What differs from the saved line (the typed fields, the activity, the module), or null when nothing does. A row that was never saved differs by everything typed. */
export function changesOf(row: DraftRow): Changes | null {
  const out: Changes = {}
  for (const key of CELL_KEYS) {
    const saved = row.line ? row.line[key] : ''
    if (row.values[key].trim() !== saved) out[key] = row.values[key].trim()
  }
  if (row.line) {
    if (row.activity !== (row.line.activity ?? '')) out.activity = row.activity
    if (row.section !== row.line.section) out.section = row.section
  }
  return Object.keys(out).length ? out : null
}

/** Rows from the server's lines; a section with nothing yet gets one empty row to start typing in. */
export function buildRows(lines: SheetLine[], newKey: () => string): DraftRow[] {
  return ensureRows(lines.map(draftOf), newKey)
}

/**
 * A section never shows an empty table: with no rows at all it gets one empty row. Nothing else is added on its own, so
 * one click on "Add row" is exactly one new row and a section never piles up empty rows.
 */
export function ensureRows(rows: DraftRow[], newKey: () => string): DraftRow[] {
  const next = [...rows]
  for (const { key: section } of SECTIONS) {
    if (!next.some(row => row.section === section)) next.push(blankRow(section, newKey()))
  }
  return sortBySection(next)
}

/** The empty unsaved row that ends a section, if there is one: "Add row" then goes to it instead of adding a second empty row. */
export function trailingBlank(rows: DraftRow[], section: SectionKey): DraftRow | null {
  const mine = rows.filter(row => row.section === section)
  const last = mine[mine.length - 1]
  return last && last.id === null && isBlank(last.values) ? last : null
}

/** Rows grouped in section order, the order inside a section untouched. */
export function sortBySection(rows: DraftRow[]): DraftRow[] {
  const order = new Map(SECTIONS.map((section, index) => [section.key, index]))
  return rows.map((row, index) => ({ row, index }))
    .sort((a, b) => (order.get(a.row.section)! - order.get(b.row.section)!) || a.index - b.index)
    .map(entry => entry.row)
}

/** True while the row holds something the server does not have yet (typing not saved, a status change, a cleared saved row). */
export function needsSave(row: DraftRow): boolean {
  if (row.id === null || !row.line) return !isBlank(row.values)
  return isBlank(row.values) || changesOf(row) !== null || row.status !== row.line.status
}

export const rowsOf = (rows: DraftRow[], section: SectionKey) => rows.filter(row => row.section === section)

/* ----------------------------------------------------------------------------------------------------------------- keyboard */

export interface CellPosition { section: SectionKey; row: number; column: number }

/**
 * Where Enter goes, like Excel: the cell below in the same column; from the last row of a section, the first row of the next section;
 * from the very last row nowhere (null: leave focus where it is). Shift+Enter inserts a line break instead, Tab keeps its natural order.
 */
export function enterTarget(from: CellPosition, counts: Record<SectionKey, number>): CellPosition | null {
  if (from.row + 1 < counts[from.section]) return { ...from, row: from.row + 1 }
  const at = SECTIONS.findIndex(section => section.key === from.section)
  for (let i = at + 1; i < SECTIONS.length; i += 1) {
    if (counts[SECTIONS[i].key] > 0) return { section: SECTIONS[i].key, row: 0, column: from.column }
  }
  return null
}

export type EnterAction = { kind: 'add'; section: SectionKey; column: number } | { kind: 'move'; target: CellPosition } | null

/**
 * Enter in the last row of a section that has something typed adds the next row (a spreadsheet's next line) and goes into it;
 * everywhere else it behaves as `enterTarget`. Pressing Enter in an empty last row just moves on, so it never adds empty rows.
 */
export function enterAction(from: CellPosition, counts: Record<SectionKey, number>, rowHasContent: boolean): EnterAction {
  if (from.row + 1 >= counts[from.section] && rowHasContent) return { kind: 'add', section: from.section, column: from.column }
  const target = enterTarget(from, counts)
  return target ? { kind: 'move', target } : null
}

export const cellId = (position: CellPosition) => `${position.section}:${position.row}:${position.column}`

/* ------------------------------------------------------------------------------------------------------------------- counts */

export function tally(rows: Pick<DraftRow, 'id' | 'status' | 'line' | 'values'>[]): Tally {
  const saved = rows.filter(row => row.id !== null)
  const completed = saved.filter(row => row.status === 'completed').length
  return {
    total: saved.length, completed, pending: saved.length - completed,
    carried: saved.filter(row => row.line?.carried).length,
    overdue: saved.filter(row => row.line?.overdue && row.status === 'pending').length,
    rate: saved.length ? Math.round((100 * completed) / saved.length) : 0,
  }
}

/** "3 pending · 2 completed", leaving out a zero part; "No entries" for an empty section. */
export function countText(counts: Pick<Tally, 'pending' | 'completed'>): string {
  const parts: string[] = []
  if (counts.pending) parts.push(`${counts.pending} pending`)
  if (counts.completed) parts.push(`${counts.completed} completed`)
  return parts.length ? parts.join(' · ') : 'No entries'
}

/* ------------------------------------------------------------------------------------------------------------------ dates */

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/

/** "2026-12-01" moved by `days` calendar days (no time zone involved: it is a calendar day, not an instant). */
export function shiftDay(day: string, days: number): string {
  const match = DAY.exec(day)
  if (!match) return day
  const moved = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3] + days))
  return moved.toISOString().slice(0, 10)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "1 Dec 2026" */
export function dayText(day: string, withYear = true): string {
  const match = DAY.exec(day)
  if (!match) return day
  return `${+match[3]} ${MONTHS[+match[2] - 1]}${withYear ? ' ' + match[1] : ''}`
}

export function dayDistance(from: string, to: string): number {
  const a = DAY.exec(from)
  const b = DAY.exec(to)
  if (!a || !b) return 0
  return Math.round((Date.UTC(+b[1], +b[2] - 1, +b[3]) - Date.UTC(+a[1], +a[2] - 1, +a[3])) / 86_400_000)
}

/** "Carried from 28 Nov" for a line of an earlier day; null for the day's own lines. */
export const carriedText = (line: SheetLine | null): string | null => (line?.carried ? `Carried from ${dayText(line.workDate, false)}` : null)

/** "Mon 1 Dec" for a heading. */
export function weekdayText(day: string): string {
  const match = DAY.exec(day)
  if (!match) return day
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  return `${names[new Date(Date.UTC(+match[1], +match[2] - 1, +match[3])).getUTCDay()]} ${dayText(day)}`
}

/** "2 Dec, 14:05" in the given time zone. */
export function stampTime(iso: string, timeZone: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date)
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? ''
  return `${get('day')} ${get('month')}, ${get('hour')}:${get('minute')}`
}

/** Who last touched a saved line and when; a completed line says who completed it. */
export function stampText(row: Pick<DraftRow, 'status' | 'line'>, timeZone: string): string {
  const line = row.line
  if (!line) return ''
  if (row.status === 'completed' && line.completedAt) return `Done by ${line.completedByName || 'someone'} · ${stampTime(line.completedAt, timeZone)}`
  return `${line.updatedByName || line.createdByName || 'Someone'} · ${stampTime(line.updatedAt, timeZone)}`
}

/* ---------------------------------------------------------------------------------------------------------------- report periods */

export type ReportPreset = 'today' | 'yesterday' | 'week' | 'month' | 'custom'
export const REPORT_PRESETS: { key: Exclude<ReportPreset, 'custom'>; label: string }[] = [
  { key: 'today', label: 'Today' }, { key: 'yesterday', label: 'Yesterday' }, { key: 'week', label: 'Last 7 days' }, { key: 'month', label: 'This month' },
]

/** The dates a quick choice stands for, from the agency's today ("Last 7 days" ends today; "This month" starts on the 1st). */
export function presetRange(preset: Exclude<ReportPreset, 'custom'>, today: string): { from: string; to: string } {
  if (preset === 'yesterday') return { from: shiftDay(today, -1), to: shiftDay(today, -1) }
  if (preset === 'week') return { from: shiftDay(today, -6), to: today }
  if (preset === 'month') return { from: today.slice(0, 8) + '01', to: today }
  return { from: today, to: today }
}

/** "1 Dec 2026" or "28 Nov to 1 Dec 2026". */
export function periodText(from: string, to: string): string {
  if (from === to) return dayText(from)
  return `${dayText(from, from.slice(0, 4) !== to.slice(0, 4))} to ${dayText(to)}`
}

/** The report's lines of one section in reading order: by day, then by person. */
export function sectionLines(rows: SheetLine[], section: SectionKey): SheetLine[] {
  return rows.filter(row => row.section === section)
    .sort((a, b) => a.workDate.localeCompare(b.workDate) || a.ownerName.localeCompare(b.ownerName) || a.position - b.position)
}
