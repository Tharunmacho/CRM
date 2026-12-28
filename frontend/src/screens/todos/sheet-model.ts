/**
 * Pure logic of the Daily Management Organizer (no React, no DOM, so it is unit tested): the organizer boxes, the columns the Admin/MD defined for each,
 * the rows the page keeps while a person types, where Enter moves to and the wording of the stamps.
 * The rules behind "carried" and "overdue" live on the server (backend/app/services/todo_sheet.py); the page only displays them.
 */

export type SectionKey = 'recruitment' | 'admin' | 'passport' | 'meetings' | 'interviews' | 'receivables' | 'payables' | 'priority'
export type SheetStatus = 'pending' | 'completed'

export const protectsPendingPassport = (line: Pick<SheetLine, 'section' | 'status'> | null): boolean =>
  line?.section === 'passport' && line.status === 'pending'
export type ColumnKind = 'text' | 'longtext' | 'dropdown' | 'date' | 'number'

export interface SectionInfo { key: SectionKey; label: string }

/** The client's boxes, in the order of their template (Passport, the agency's passport register, right after Admin). The server holds the same list (backend/app/services/todo_sheet.py). */
export const SECTIONS: SectionInfo[] = [
  { key: 'recruitment', label: 'Recruitment Follow-up' },
  { key: 'admin', label: 'Admin Follow-up' },
  { key: 'passport', label: 'Passport' },
  { key: 'meetings', label: 'Meetings & Appointments' },
  { key: 'interviews', label: 'Interviews' },
  { key: 'receivables', label: 'Receivables' },
  { key: 'payables', label: 'Payables' },
]

export const PRIORITY: SectionInfo = { key: 'priority', label: 'Priority' }

export const sectionsFor = (isMD: boolean) => isMD ? SECTIONS.flatMap(section => section.key === 'admin' ? [section, PRIORITY] : [section]) : SECTIONS

/** A column of one box, defined by the Admin/MD. */
export interface SheetColumn { id: string; section: SectionKey; name: string; kind: ColumnKind; options: string[]; position: number }
export type ColumnsBySection = Record<SectionKey, SheetColumn[]>

/** The types a column can have, with the words the "add column" form shows. */
export const KINDS: { key: ColumnKind; label: string }[] = [
  { key: 'text', label: 'Text' }, { key: 'longtext', label: 'Long text' }, { key: 'dropdown', label: 'Dropdown' }, { key: 'date', label: 'Date' }, { key: 'number', label: 'Number' },
]
export const kindLabel = (kind: ColumnKind) => KINDS.find(item => item.key === kind)?.label ?? kind
/** What each type may hold (the server checks the same limits). */
export const CELL_LIMIT: Record<ColumnKind, number> = { text: 300, longtext: 4000, dropdown: 80, date: 10, number: 40 }
export const NAME_LIMIT = 80
export const OPTION_LIMIT = 80
export const OPTIONS_MAX = 60

export const emptyColumns = (): ColumnsBySection =>
  Object.fromEntries(sectionsFor(true).map(section => [section.key, []])) as unknown as ColumnsBySection

/** The fields a line was written with before columns existed; the screen lists such lines read-only. */
export interface Legacy { activity: string; client: string; purpose: string; contact: string; remarks: string }

/** A line as the server returns it. */
export interface SheetLine {
  id: string
  ownerId: string
  ownerName: string
  workDate: string
  section: SectionKey
  /** Values of the box's live columns, by column id. */
  cells: Record<string, string>
  legacy: Legacy | null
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
export type Cells = Record<string, string>

/** One row of the page: a saved line (id set, `line` is what the server last confirmed) or a draft nobody has saved yet. */
export interface DraftRow {
  key: string
  section: SectionKey
  id: string | null
  cells: Cells
  status: SheetStatus
  line: SheetLine | null
}

export const isBlank = (cells: Cells) => Object.values(cells).every(value => !value.trim())

export const draftOf = (line: SheetLine): DraftRow => ({ key: line.id, section: line.section, id: line.id, status: line.status, line, cells: { ...line.cells } })

export const blankRow = (section: SectionKey, key: string): DraftRow => ({ key, section, id: null, cells: {}, status: 'pending', line: null })

/** The cell values that differ from the saved line (trimmed; '' clears a cell), or null when none does. Only the given live columns count. */
export function changesOf(row: DraftRow, columns: SheetColumn[]): Cells | null {
  const out: Cells = {}
  for (const { id } of columns) {
    const now = (row.cells[id] ?? '').trim()
    const saved = row.line ? (row.line.cells[id] ?? '') : ''
    if (now !== saved) out[id] = now
  }
  return Object.keys(out).length ? out : null
}

/** Rows from the server's lines. A line written before columns existed (its words are in `legacy`, no column values) is not a row of the grid: see `earlierOf`. */
export function buildRows(lines: SheetLine[], newKey: () => string, columns: ColumnsBySection): DraftRow[] {
  return ensureRows(lines.filter(line => !isEarlier(line)).map(draftOf), newKey, columns)
}

export const isEarlier = (line: SheetLine) => !!line.legacy && Object.values(line.cells).every(value => !value)
export const earlierOf = (lines: SheetLine[], section: SectionKey) => lines.filter(line => line.section === section && isEarlier(line))

/**
 * A box that has columns never shows an empty table: with no rows at all it gets one empty row. A box without columns gets none (it shows its
 * empty state). Nothing else is added on its own, so one click on "Add entry" is exactly one new row.
 */
export function ensureRows(rows: DraftRow[], newKey: () => string, columns: ColumnsBySection): DraftRow[] {
  const next = [...rows]
  for (const { key: section } of sectionsFor(true)) {
    if (columns[section]?.length && !next.some(row => row.section === section)) next.push(blankRow(section, newKey()))
  }
  return sortBySection(next)
}

/** The empty unsaved row that ends a section, if there is one: "Add entry" then goes to it instead of adding a second empty row. */
export function trailingBlank(rows: DraftRow[], section: SectionKey): DraftRow | null {
  const mine = rows.filter(row => row.section === section)
  const last = mine[mine.length - 1]
  return last && last.id === null && isBlank(last.cells) ? last : null
}

/** Rows grouped in section order, the order inside a section untouched. */
export function sortBySection(rows: DraftRow[]): DraftRow[] {
  const order = new Map(sectionsFor(true).map((section, index) => [section.key, index]))
  return rows.map((row, index) => ({ row, index }))
    .sort((a, b) => (order.get(a.row.section)! - order.get(b.row.section)!) || a.index - b.index)
    .map(entry => entry.row)
}

/** True while the row holds something the server does not have yet (typing not saved, a status change, a cleared saved row). */
export function needsSave(row: DraftRow, columns: SheetColumn[]): boolean {
  const live = columns.filter(column => column.section === row.section)
  if (row.id === null || !row.line) return live.some(column => (row.cells[column.id] ?? '').trim() !== '')
  const typed = live.some(column => (row.cells[column.id] ?? '').trim() !== '')
  const had = live.some(column => (row.line!.cells[column.id] ?? '') !== '')
  return (had && !typed) || changesOf(row, live) !== null || row.status !== row.line.status
}

/** A row with nothing typed in the box's live columns: saving it deletes the line (a never-saved one is just dropped). */
export const isEmptyRow = (row: DraftRow, columns: SheetColumn[]) => columns.every(column => !(row.cells[column.id] ?? '').trim())

/** The one filter of a day: everything, only what is still Pending, or only what is Completed (the day itself is chosen with the date control). */
export type ShowFilter = 'all' | 'pending' | 'completed'
export const SHOWS: { key: ShowFilter; label: string }[] = [{ key: 'all', label: 'All' }, { key: 'pending', label: 'Pending' }, { key: 'completed', label: 'Completed' }]
export const parseShow = (value: string | null): ShowFilter => (value === 'pending' || value === 'completed' ? value : 'all')
export const passesShow = (status: SheetStatus, show: ShowFilter) => show === 'all' || status === show

export const rowsOf = (rows: DraftRow[], section: SectionKey) => rows.filter(row => row.section === section)

/** True for the Passport register's "S.No" / "S.NO." column (the server finds it the same way). */
export const isSerialColumn = (column: Pick<SheetColumn, 'name'>) => column.name.toLowerCase().replace(/[^a-z0-9]/g, '') === 'sno'

/**
 * The Passport register, highest S.No first. Rows nobody has saved yet stay on top (in their order), so a new entry is where the cursor is;
 * saved rows follow by their SAVED serial, descending (so a row does not jump while its S.No is being typed, only once it is saved); rows
 * without a numeric serial come last, in the order they had. The serial values themselves are never changed.
 */
export function passportOrder(rows: DraftRow[], serialColumnId: string): DraftRow[] {
  const serialOf = (row: DraftRow) => {
    const value = (row.line?.cells[serialColumnId] ?? '').replace(/,/g, '').trim()
    const number = value ? Number(value) : NaN
    return Number.isFinite(number) ? number : null
  }
  const rank = (row: DraftRow) => (row.id === null ? 0 : serialOf(row) === null ? 2 : 1)
  return rows.map((row, index) => ({ row, index, rank: rank(row), serial: serialOf(row) ?? 0 }))
    .sort((a, b) => (a.rank - b.rank) || (a.rank === 1 ? b.serial - a.serial : 0) || a.index - b.index)
    .map(entry => entry.row)
}

/** The first words of a row, for naming its switch and buttons to screen readers. */
export const subjectOf = (row: DraftRow, columns: SheetColumn[]) => columns.map(column => (row.cells[column.id] ?? '').trim()).find(Boolean) ?? ''

/** The value a date cell shows ("5 Dec 2026"); other kinds show as stored. */
export function shownValue(column: SheetColumn, value: string): string {
  if (column.kind === 'number') return formatNumber(value)
  return column.kind === 'date' && value ? dayText(value) : value
}

/** "12500.5" as "12,500.5" (the stored value is untouched); text that is not a number is shown as typed. */
export function formatNumber(value: string): string {
  const match = /^([+-]?)(\d+)(\.\d*)?$/.exec(value.replace(/,/g, '').trim())
  if (!match) return value
  return `${match[1] === '-' ? '-' : ''}${match[2].replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${match[3] ?? ''}`
}

/* ----------------------------------------------------------------------------------------------------------------- keyboard */

export interface CellPosition { row: number; column: number }

export type EnterAction = { kind: 'add'; column: number } | { kind: 'move'; target: CellPosition } | null

/**
 * Where Enter goes in the open module's grid, like Excel: the cell below in the same column. Enter in the last row, when something is
 * typed in it, adds the next row (a spreadsheet's next line) and goes into it; in an empty last row there is nowhere to go (null: the
 * cell just loses focus), so Enter never piles up empty rows. Shift+Enter writes a line break inside the cell, Tab keeps its natural order.
 */
export function enterAction(from: CellPosition, rowCount: number, rowHasContent: boolean): EnterAction {
  if (from.row + 1 < rowCount) return { kind: 'move', target: { row: from.row + 1, column: from.column } }
  return rowHasContent ? { kind: 'add', column: from.column } : null
}

export const cellId = (position: CellPosition) => `${position.row}:${position.column}`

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

/** "Carried from 28 Nov" for a line of an earlier day; null for the day's own lines. */
export const carriedText = (line: SheetLine | null): string | null => (line?.carried ? `Carried from ${dayText(line.workDate, false)}` : null)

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
