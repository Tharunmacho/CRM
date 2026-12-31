/**
 * The Monthly statement's Work report (`?view=daily-work`, kept for old links) of a From..To period, two tables read like the Task report:
 *   Current process: the candidates each employee worked on in the period (a stage completed, a remark, the candidate added) that are in the
 *     Task report's Current process now, one row per employee and candidate, with the Task report's columns (DOC, Client, Candidate,
 *     Passport, Job title, Agency, Status, Remarks) after Employee and Last work. Declined, rejected and stopped candidates never show.
 *   Custom report: the period's Custom report entries with their own columns (Date, Employee, Status, then each page's columns).
 *   Day by day: one row per employee and day up to today, in date order, with what the day was (Tasks, Custom report, both, Off or No work):
 *     the dates someone did not work are its "No work" rows.
 * The server (GET /api/reports/monthly-statement/work-report) builds both lists; this file is the screen's side: the types, the period
 * rules, the filters (the server's `filter_current` / `filter_custom` / `shows`, the same words), the count line and the Excel request.
 * Pure: no imports, so the tests read it directly.
 */

/** A Current process candidate an employee worked on in the period: the Task report's cells (client_status rows), today's status. */
export interface CurrentRow {
  id: string
  userId: string; employee: string
  /** The agency day of the employee's latest work on the candidate in the period ("2026-12-01"), and its moment. */
  lastWork: string; lastAt: string
  candidateId: string; applicationId: string | null; clientId: string | null
  client: string; name: string; position: string; passportNo: string; contact: string; ref: string
  doc: string; status: string; remarks: string
  stageNo: number; travelled: boolean
}

/** A Custom report entry: its agency day, the employee, Completed / Pending and the entry's own columns ({ "Work": "..." }, the page's order). */
export interface CustomRow {
  id: string; at: string; date: string
  userId: string; employee: string
  status: string
  fields: Record<string, string>
}

/** The Custom report columns of these entries, in the order they first appear (each person names their own columns). */
export function customColumnNames(rows: readonly CustomRow[]): string[] {
  const names = new Set<string>()
  for (const row of rows) for (const name of Object.keys(row.fields ?? {})) names.add(name)
  return [...names]
}

export interface WorkCounts { stages: number; remarks: number; added: number; custom: number; customCompleted: number; customPending: number }
export interface WorkTotals { taskDays: number; customDays: number; bothDays: number; noWorkDays: number }
/** Day by day: an employee's day ("2026-12-05"), what it was (the server's words, NO_WORK when nothing was done) and its counts. */
export interface DayRow { id: string; userId: string; employee: string; date: string; workedOn: string; tasks: number; custom: number }
export const NO_WORK = 'No work'
const BOTH_DAY = 'Current process and Custom report'

/** The Status filter's Day by day choices and the days each keeps (the server's DAY_STATUSES). */
export const DAY_STATUSES: readonly { label: string; keeps: readonly string[] }[] = [
  { label: 'Current process days', keeps: ['Current process', BOTH_DAY] }, { label: 'Custom report days', keeps: ['Custom report', BOTH_DAY] },
  { label: 'Both', keeps: [BOTH_DAY] }, { label: 'No work', keeps: [NO_WORK] }, { label: 'Off', keeps: ['Off'] },
]

export interface WorkPerson { userId: string; name: string; role: 'Admin' | 'MD' | 'Recruiter'; totals: WorkTotals; counts: WorkCounts }
export interface WorkReportResult {
  label: string; from: string; to: string; timezone: string; asOf: string; monthComplete: boolean
  people: WorkPerson[]; current: CurrentRow[]; custom: CustomRow[]; daily?: DayRow[]
}

export interface WorkRange { from: string; to: string }

/** Before the Task report's columns (client-status-model CLIENT_STATUS_COLUMNS) in the Current process table and its Excel sheet. */
export const CURRENT_LEAD_COLUMNS: readonly { key: 'employee' | 'lastWork'; label: string }[] = [
  { key: 'employee', label: 'Employee' }, { key: 'lastWork', label: 'Last work' },
]

/** Show: both tables, or one. The values are the server's. */
export type WorkView = '' | 'days' | 'current' | 'custom'
export const WORK_VIEWS: readonly { value: WorkView; label: string }[] = [
  { value: '', label: 'All' }, { value: 'current', label: 'Current process' }, { value: 'custom', label: 'Custom report' }, { value: 'days', label: 'Day by day' },
]

/** The Custom report's statuses; any other status is a Current process candidate's. */
export const CUSTOM_STATUSES: readonly string[] = ['Completed', 'Pending']

/** The Status filter's Current process choices: the statuses of these candidates, in stage order (Travelled last). */
export function currentStatuses(rows: readonly CurrentRow[]): string[] {
  const order = new Map<string, number>()
  for (const row of rows) if (row.status && !order.has(row.status)) order.set(row.status, row.travelled ? 99 : Number(row.stageNo) || 0)
  return [...order].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([status]) => status)
}

export interface WorkFilters { userId: string; view: WorkView; status: string; q: string }
export const NO_WORK_FILTERS: WorkFilters = { userId: '', view: '', status: '', q: '' }

const words = (value: unknown) => String(value ?? '').toLowerCase().split(/\s+/).filter(Boolean).join(' ')
const isCustomStatus = (status: string) => CUSTOM_STATUSES.some(word => word.toLowerCase() === words(status))
const dayStatus = (status: string) => DAY_STATUSES.find(choice => choice.label.toLowerCase() === words(status))

/** Whether a table is listed (the server's `shows`): Show allows it, and a chosen status is one of its statuses. */
export function shows(filters: Pick<WorkFilters, 'view' | 'status'>, group: 'days' | 'current' | 'custom'): boolean {
  if (filters.view && filters.view !== group) return false
  if (group === 'days') return !words(filters.status) || !!dayStatus(filters.status)
  if (dayStatus(filters.status)) return false             // a Day by day choice lists only Day by day
  return !words(filters.status) || isCustomStatus(filters.status) === (group === 'custom')
}

const CURRENT_SEARCH: readonly (keyof CurrentRow)[] = ['employee', 'name', 'position', 'passportNo', 'contact', 'ref', 'client', 'status', 'remarks']

/** Employee, Status and Search over the Current process rows, as the server's `filter_current` reads them (so the Excel file matches). */
export function filterCurrent(rows: readonly CurrentRow[], filters: WorkFilters): CurrentRow[] {
  const status = words(filters.status), wanted = words(filters.q)
  return rows.filter(row => (!filters.userId || row.userId === filters.userId) && (!status || words(row.status) === status)
    && (!wanted || words(CURRENT_SEARCH.map(field => row[field] ?? '').join(' ')).includes(wanted)))
}

/** Employee, Status and Search over the Custom report entries (the server's `filter_custom`: the employee, the status and every cell). */
export function filterCustom(rows: readonly CustomRow[], filters: WorkFilters): CustomRow[] {
  const status = words(filters.status), wanted = words(filters.q)
  return rows.filter(row => (!filters.userId || row.userId === filters.userId) && (!status || words(row.status) === status)
    && (!wanted || words([row.employee, row.status, ...Object.values(row.fields ?? {})].join(' ')).includes(wanted)))
}

/** Employee, Status (a Day by day choice) and Search over the Day by day rows (the server's `filter_days`: the employee and what the day was). */
export function filterDays(rows: readonly DayRow[], filters: WorkFilters): DayRow[] {
  const wanted = words(filters.q), keeps = dayStatus(filters.status)?.keeps
  return rows.filter(row => (!filters.userId || row.userId === filters.userId) && (!keeps || keeps.includes(row.workedOn))
    && (!wanted || words(`${row.employee} ${row.workedOn}`).includes(wanted)))
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** "2026-12-05" as its weekday ("Sat"). */
export function weekday(date: string): string {
  const at = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(at) ? WEEKDAYS[new Date(at).getUTCDay()] : ''
}

/** The No work dates of these rows, oldest first, as "05 Dec, 22 Dec". */
export function noWorkDates(rows: readonly DayRow[]): string[] {
  return rows.filter(row => row.workedOn === NO_WORK).map(row => row.date).sort().map(date => dateText(date).slice(0, 6))
}

const n = (value: number) => value.toLocaleString('en-IN')

/** "Current process 12 candidates · Custom report 3 (completed 2, pending 1)". */
export function countLine(current: readonly CurrentRow[], custom: readonly CustomRow[]): string {
  const completed = custom.filter(row => row.status === 'Completed').length
  return `Current process ${n(current.length)} ${current.length === 1 ? 'candidate' : 'candidates'}`
    + ` · Custom report ${n(custom.length)} (completed ${n(completed)}, pending ${n(custom.length - completed)})`
}

/** A person's period totals added up (the cards when every employee is listed). */
export function addTotals(people: readonly WorkPerson[]): WorkTotals {
  const sum: WorkTotals = { taskDays: 0, customDays: 0, bothDays: 0, noWorkDays: 0 }
  for (const person of people) for (const key of Object.keys(sum) as (keyof WorkTotals)[]) sum[key] += Number(person.totals?.[key]) || 0
  return sum
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-12-01" as "01 Dec 2026" (the Date column). */
export function dateText(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  if (!year || !month || !day || !MONTHS[month - 1]) return date
  return `${String(day).padStart(2, '0')} ${MONTHS[month - 1]} ${year}`
}

/** The period in words: "01 Dec 2026 to 28 Dec 2026", or one day. */
export function rangeText(range: WorkRange): string {
  return range.from === range.to ? dateText(range.from) : `${dateText(range.from)} to ${dateText(range.to)}`
}

const pad = (value: number) => String(value).padStart(2, '0')
const lastDay = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate()

/** The period the screen opens on: the 1st of the agency's month to today. */
export function defaultWorkRange(today: string): WorkRange {
  return { from: `${today.slice(0, 7)}-01`, to: today }
}

/** A whole month ("2026-11") as a period, never past today (the current month ends today). */
export function monthWorkRange(month: string, today: string): WorkRange {
  const [year, number] = month.split('-').map(Number)
  const from = `${month}-01`
  const to = `${month}-${pad(lastDay(year, number))}`
  return { from, to: today && to > today ? (today < from ? from : today) : to }
}

/** The month a period starts in, moved by `delta` months ("2026-12" − 1 = "2026-11"). */
export function shiftWorkMonth(range: WorkRange, delta: number): string {
  const [year, month] = range.from.split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1 + delta, 1, 12))
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}`
}

/** A period the server accepts: both dates, From not after To, at most a year. */
export function isWorkRange(range: WorkRange): boolean {
  const day = /^\d{4}-\d{2}-\d{2}$/
  if (!day.test(range.from) || !day.test(range.to) || range.from > range.to) return false
  return (Date.parse(`${range.to}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86_400_000 <= 366
}

export function workReportPath(range: WorkRange): string {
  return `/reports/monthly-statement/work-report?from=${range.from}&to=${range.to}`
}

export const WORK_EXPORT_PATH = '/reports/monthly-statement/work-report/export.xlsx'

/** The Excel request: the period, the filters, and each table's rows' ids in the order it lists them (its sort and column filters). */
export function workExportBody(range: WorkRange, filters: WorkFilters, current: readonly CurrentRow[], custom: readonly CustomRow[], days?: readonly DayRow[]) {
  return {
    from: range.from, to: range.to, userId: filters.userId || null, view: filters.view, status: filters.status, q: filters.q,
    currentIds: current.map(row => row.id), customIds: custom.map(row => row.id), ...(days ? { dayIds: days.map(row => row.id) } : {}),
  }
}

export function workFileName(range: WorkRange): string {
  return `work-report-${range.from}-to-${range.to}.xlsx`
}
