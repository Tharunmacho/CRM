/**
 * The Monthly statement's Work report (`?view=daily-work`, kept for old links): every item of work of a From..To period, Tasks (stages
 * completed, remarks, candidates added) and the Custom report merged into ONE list, one row per item, read like the Task report table.
 * The server (GET /api/reports/monthly-statement/work-report) sends every row of the period, uncapped, read by the same statements as the
 * Daily work figures; this file is the screen's side: the types, the period rules, the filters (the server's `filter_rows`, the same words),
 * the count line and the Excel request. Pure: no React, so the tests read it directly.
 */

export type WorkKind = 'Stage completed' | 'Remark' | 'Candidate added' | 'Custom report'

export interface WorkRow {
  id: string
  at: string
  /** The agency day ("2026-12-01") and time ("10:32"). */
  date: string; time: string
  userId: string; employee: string
  work: WorkKind
  group: 'tasks' | 'custom'
  candidateId: string | null
  candidate: string; passport: string; jobTitle: string; client: string; stage: string
  /** The stage's result, "Note" for a note, the Custom report entry's Completed / Pending. */
  status: string
  remarks: string
  /** A Custom report entry's own columns ({ "Work": "...", "Client": "..." }, the page's order); empty for task rows. */
  fields?: Record<string, string>
}

/** The Custom report columns of these entries, in the order they first appear (each person names their own columns). */
export function customColumnNames(rows: readonly WorkRow[]): string[] {
  const names = new Set<string>()
  for (const row of rows) for (const name of Object.keys(row.fields ?? {})) names.add(name)
  return [...names]
}

export interface WorkCounts { stages: number; remarks: number; added: number; custom: number; customCompleted: number; customPending: number }
export interface WorkTotals { taskDays: number; customDays: number; bothDays: number; noWorkDays: number }
export interface WorkPerson { userId: string; name: string; role: 'Admin' | 'MD' | 'Recruiter'; totals: WorkTotals; counts: WorkCounts }
export interface WorkReportResult {
  label: string; from: string; to: string; timezone: string; asOf: string; monthComplete: boolean
  people: WorkPerson[]; rows: WorkRow[]
}

export interface WorkRange { from: string; to: string }

/** The table's columns (after S.No), in the Excel file's order. */
export const WORK_COLUMNS: readonly { key: keyof WorkRow; label: string }[] = [
  { key: 'date', label: 'Date' }, { key: 'time', label: 'Time' }, { key: 'employee', label: 'Employee' }, { key: 'work', label: 'Work' },
  { key: 'candidate', label: 'Candidate' }, { key: 'passport', label: 'Passport' }, { key: 'jobTitle', label: 'Job title' },
  { key: 'client', label: 'Client' }, { key: 'stage', label: 'Stage' }, { key: 'status', label: 'Status' }, { key: 'remarks', label: 'Remarks' },
]

/** The Work type filter: a group (Tasks, Custom report) or one kind; the values are the server's. */
export const WORK_TYPES: readonly { value: string; label: string }[] = [
  { value: '', label: 'All work' }, { value: 'tasks', label: 'Tasks' }, { value: 'custom', label: 'Custom report' },
  { value: 'stage', label: 'Stage completed' }, { value: 'remark', label: 'Remark' }, { value: 'added', label: 'Candidate added' },
]
const KIND_OF: Record<string, WorkKind> = { custom: 'Custom report', stage: 'Stage completed', remark: 'Remark', added: 'Candidate added' }

/** The Custom report status filter: only the Custom report entries of that status. */
export const WORK_STATUSES: readonly { value: string; label: string }[] = [
  { value: '', label: 'All statuses' }, { value: 'completed', label: 'Completed' }, { value: 'pending', label: 'Pending' },
]

export interface WorkFilters { userId: string; kind: string; status: string; q: string }
export const NO_WORK_FILTERS: WorkFilters = { userId: '', kind: '', status: '', q: '' }

const SEARCH_FIELDS: readonly (keyof WorkRow)[] = ['employee', 'candidate', 'passport', 'jobTitle', 'client', 'stage', 'status', 'remarks']

/** The filters, as the server's `filter_rows` reads them (so the Excel file holds the same rows): employee, work type, status, search. */
export function filterWorkRows(rows: readonly WorkRow[], filters: WorkFilters): WorkRow[] {
  const words = filters.q.toLowerCase().split(/\s+/).filter(Boolean).join(' ')
  const status = filters.status.trim().toLowerCase()
  return rows.filter((row) => {
    if (filters.userId && row.userId !== filters.userId) return false
    if (filters.kind === 'tasks' && row.group !== 'tasks') return false
    if (KIND_OF[filters.kind] && row.work !== KIND_OF[filters.kind]) return false
    if (status && (row.group !== 'custom' || row.status.toLowerCase() !== status)) return false
    if (words && !SEARCH_FIELDS.map((field) => String(row[field] ?? '')).join(' ').toLowerCase().includes(words)) return false
    return true
  })
}

/** The count line's figures over the rows listed. */
export function workCounts(rows: readonly WorkRow[]): WorkCounts & { items: number } {
  const counts = { items: rows.length, stages: 0, remarks: 0, added: 0, custom: 0, customCompleted: 0, customPending: 0 }
  for (const row of rows) {
    if (row.group === 'custom') {
      counts.custom += 1
      if (row.status === 'Completed') counts.customCompleted += 1
      else counts.customPending += 1
    } else if (row.work === 'Stage completed') counts.stages += 1
    else if (row.work === 'Remark') counts.remarks += 1
    else if (row.work === 'Candidate added') counts.added += 1
  }
  return counts
}

const n = (value: number) => value.toLocaleString('en-IN')

/** "12 items · Stages completed 4 · Remarks 5 · Candidates added 1 · Custom report 2 (completed 1, pending 1)". */
export function countLine(rows: readonly WorkRow[]): string {
  const c = workCounts(rows)
  return `${n(c.items)} ${c.items === 1 ? 'item' : 'items'} · Stages completed ${n(c.stages)} · Remarks ${n(c.remarks)} · Candidates added ${n(c.added)}`
    + ` · Custom report ${n(c.custom)} (completed ${n(c.customCompleted)}, pending ${n(c.customPending)})`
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

/** The Excel request: the period, the filters, and the rows' ids in the order the table lists them (its sort and column filters). */
export function workExportBody(range: WorkRange, filters: WorkFilters, shown: readonly WorkRow[]) {
  return { from: range.from, to: range.to, userId: filters.userId || null, kind: filters.kind, status: filters.status, q: filters.q, ids: shown.map((row) => row.id) }
}

export function workFileName(range: WorkRange): string {
  return `work-report-${range.from}-to-${range.to}.xlsx`
}
