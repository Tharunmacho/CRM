/**
 * Pure logic of the Daily Management Organizer (no React, no DOM, so it is unit tested): the six sections, the rows the page keeps while a
 * person types, where Enter moves to, the counts shown on every section and the wording of the stamps.
 * The rules behind "carried" and "overdue" live on the server (backend/app/services/todo_sheet.py); the page only displays them.
 */

export type SectionKey = 'recruitment' | 'admin' | 'meetings' | 'interviews' | 'receivables' | 'payables'
export type CellKey = 'client' | 'purpose' | 'contact' | 'remarks'
export type SheetStatus = 'pending' | 'completed'

export interface SectionInfo { key: SectionKey; label: string; topics: string[] }

/** The client's template: "CARE INDIA - DAILY MANAGEMENT ORGANIZER", six cards in this order. */
export const SECTIONS: SectionInfo[] = [
  { key: 'recruitment', label: 'Recruitment Follow-up', topics: ['Client requirements', 'Candidates', 'Offers', 'Visa', 'Travel'] },
  { key: 'admin', label: 'Admin Follow-up', topics: ['Staff', 'Documents', 'Office', 'Compliance', 'CRM'] },
  { key: 'meetings', label: 'Meetings & Appointments', topics: ['Clients', 'Associates', 'Government', 'Internal'] },
  { key: 'interviews', label: 'Interviews', topics: ['Client interviews', 'Candidates', 'Results', 'Re-interviews'] },
  { key: 'receivables', label: 'Receivables', topics: ['Invoices', 'Client payments', 'Overdue', 'Collection'] },
  { key: 'payables', label: 'Payables', topics: ['Suppliers', 'Associates', 'Medical', 'Expenses', 'Due dates'] },
]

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
  id: string | null
  values: Values
  status: SheetStatus
  line: SheetLine | null
}

export const emptyValues = (): Values => ({ client: '', purpose: '', contact: '', remarks: '' })
export const isBlank = (values: Values) => CELL_KEYS.every(key => !values[key].trim())

export const draftOf = (line: SheetLine): DraftRow => ({
  key: line.id, section: line.section, id: line.id, status: line.status, line,
  values: { client: line.client, purpose: line.purpose, contact: line.contact, remarks: line.remarks },
})

export const blankRow = (section: SectionKey, key: string): DraftRow =>
  ({ key, section, id: null, values: emptyValues(), status: 'pending', line: null })

/** What differs from the saved line (only the typed fields), or null when nothing does. A row that was never saved differs by everything. */
export function changesOf(row: DraftRow): Partial<Values> | null {
  const out: Partial<Values> = {}
  for (const key of CELL_KEYS) {
    const saved = row.line ? row.line[key] : ''
    if (row.values[key].trim() !== saved) out[key] = row.values[key].trim()
  }
  return Object.keys(out).length ? out : null
}

/** Rows from the server's lines, keeping the server's order, always ending every section with one empty row to type into. */
export function buildRows(lines: SheetLine[], newKey: () => string): DraftRow[] {
  return ensureTrailingBlank(lines.map(draftOf), newKey)
}

/** Every section ends with exactly one empty, unsaved row (Excel's next empty line); extra empty rows at the end are kept as the person added them. */
export function ensureTrailingBlank(rows: DraftRow[], newKey: () => string): DraftRow[] {
  const next = [...rows]
  for (const { key: section } of SECTIONS) {
    const last = [...next].reverse().find(row => row.section === section)
    if (!last || last.id !== null || !isBlank(last.values)) {
      let at = -1
      next.forEach((row, index) => { if (row.section === section) at = index })
      next.splice(at + 1, 0, blankRow(section, newKey()))
    }
  }
  return sortBySection(next)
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
