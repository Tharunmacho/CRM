/**
 * The Monthly staff statement on the Reports screen: the month-end sheet per employee the MD bases salaries on.
 * The server (GET /api/reports/monthly-statement) reads the attendance policy and does all the counting and the pay-basis rule;
 * this file is the screen's side: the types, the month the screen opens on, the attendance and Custom Reports columns and the wording of a figure.
 * No salary amount exists in the CRM: the screen shows days only, the Excel file has the yellow salary cell and the formulas.
 */
export interface StatementAttendance {
  workingDays: number; presentDays: number; lateDays: number; absentDays: number; paidLeaveDays: number; unpaidLeaveDays: number
  offDays: number; missedCheckOuts: number; workedMinutes: number; unpaidMinutes: number; openDays: number
}
export interface StatementPay { calendarDays: number; shortMinutes: number; shortDays: number; daysToDeduct: number; payableDays: number }
/**
 * The person's Custom Reports work in the period: what they did besides the Task report, so pay can follow it. `daysWithEntries` is the days
 * present with at least one Custom Reports entry, `daysMissed` the present days before today with none; `entries`, `completed` and `pending`
 * count the entries in the period. An older server does not send it: the columns then show '–'.
 */
export interface StatementCustomReport { daysWithEntries: number; daysMissed: number; entries: number; completed: number; pending: number }
export interface StatementPerson {
  userId: string; name: string; role: 'MD' | 'Recruiter'; active: boolean; trackedFrom: string | null
  attendance: StatementAttendance; pay: StatementPay; notes: string[]
  customReport?: StatementCustomReport | null
}
export interface StatementResult {
  year: number; month: number; label: string; timezone: string; from: string; to: string; calendarDays: number; workMinutesPerDay: number
  monthComplete: boolean; asOf: string; people: StatementPerson[]; definitions: string[]
}

export interface StatementColumn {
  key: string
  /** The heading: short enough to wrap on two lines in its column. */
  label: string
  /** The tooltip: what the figure counts. */
  title: string
  /** The column's width in pixels (the table is fixed-layout and never scrolls sideways at laptop widths). */
  width: number
  /** The text of the cell. */
  text: (person: StatementPerson) => string
  /** A figure that deserves the eye: shown in amber when it is not good. */
  warn?: (person: StatementPerson) => boolean
  strong?: boolean
}

/** A count of days: whole numbers without decimals, a part-day with at most two (3.19, 0.5), never a trailing zero. */
export function daysText(value: number): string {
  return String(Math.round((Number.isFinite(value) ? value : 0) * 100) / 100)
}

/** Minutes as hours and minutes ("165:30"). */
export function hoursText(minutes: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(minutes) ? minutes : 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** A Custom Reports figure, or '–' when the server sent none (an older server). */
function customText(person: StatementPerson, key: keyof StatementCustomReport): string {
  const value = person.customReport?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '–'
}

export const PAY_COLUMNS: readonly StatementColumn[] = [
  { key: 'workingDays', label: 'Working days', title: 'Days that were not a weekly off or holiday, from the first day attendance was recorded to today', width: 52, text: (p) => String(p.attendance.workingDays) },
  { key: 'present', label: 'Present', title: 'Days present (a late day counts as present)', width: 52, text: (p) => String(p.attendance.presentDays) },
  { key: 'late', label: 'Late', title: 'Days the first login came after the shift start', width: 42, text: (p) => String(p.attendance.lateDays), warn: (p) => p.attendance.lateDays > 0 },
  { key: 'absent', label: 'Absent', title: 'Absent days, including a missed check-out the policy has charged as absent', width: 48, text: (p) => String(p.attendance.absentDays), warn: (p) => p.attendance.absentDays > 0 },
  { key: 'paidLeave', label: 'Paid leave', title: 'Approved paid leave days', width: 46, text: (p) => String(p.attendance.paidLeaveDays) },
  { key: 'unpaidLeave', label: 'Unpaid leave', title: 'Approved unpaid leave days', width: 52, text: (p) => String(p.attendance.unpaidLeaveDays), warn: (p) => p.attendance.unpaidLeaveDays > 0 },
  { key: 'off', label: 'Off days', title: 'Weekly offs and holidays', width: 42, text: (p) => String(p.attendance.offDays) },
  { key: 'missed', label: 'Missed check-outs', title: 'Days with a login and no logout', width: 56, text: (p) => String(p.attendance.missedCheckOuts), warn: (p) => p.attendance.missedCheckOuts > 0 },
  { key: 'hours', label: 'Hours worked', title: 'Hours worked, first login to last logout inside the shift window, less the break (h:mm)', width: 52, text: (p) => hoursText(p.attendance.workedMinutes) },
  { key: 'short', label: 'Short time', title: 'Unpaid part-day time (late arrival, early exit) after approved overtime, h:mm', width: 46, text: (p) => hoursText(p.pay.shortMinutes), warn: (p) => p.pay.shortMinutes > 0 },
  { key: 'deduct', label: 'Days to deduct', title: 'Absent days + unpaid leave days + short time in working days', width: 52, strong: true, text: (p) => daysText(p.pay.daysToDeduct), warn: (p) => p.pay.daysToDeduct > 0 },
  { key: 'payable', label: 'Payable days', title: 'Days in the month minus the days to deduct', width: 54, strong: true, text: (p) => daysText(p.pay.payableDays) },
  { key: 'customDays', label: 'Custom report days', title: 'Days present with at least one Custom Reports entry', width: 58, text: (p) => customText(p, 'daysWithEntries') },
  { key: 'customMissed', label: 'Days missed', title: 'Days present (before today) with no Custom Reports entry', width: 54, text: (p) => customText(p, 'daysMissed'), warn: (p) => (p.customReport?.daysMissed ?? 0) > 0 },
  { key: 'customDone', label: 'Entries done', title: 'Custom Reports entries completed in the period', width: 54, text: (p) => customText(p, 'completed') },
  { key: 'customPending', label: 'Entries pending', title: 'Custom Reports entries still pending in the period', width: 58, text: (p) => customText(p, 'pending'), warn: (p) => (p.customReport?.pending ?? 0) > 0 },
]

/** The month `delta` months from "2026-11" (the attendance screen's own helper, kept here so this file stands alone). */
export function shiftMonth(month: string, delta: number): string {
  const [year, number] = month.split('-').map(Number)
  const next = new Date(Date.UTC(year, number - 1 + delta, 1, 12))
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`
}

/**
 * The month the screen opens on ("2026-11"): the month that has just ended during its first five days (the statement is drawn up then), the
 * current month after that. `today` is the agency's day ("2026-12-03").
 */
export function defaultStatementMonth(today: string): string {
  const month = today.slice(0, 7)
  return Number(today.slice(8, 10)) <= 5 ? shiftMonth(month, -1) : month
}

export function isStatementMonth(value: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(value)) return false
  const number = Number(value.slice(5))
  return value >= '2000-01' && value <= '2100-12' && number >= 1 && number <= 12
}

function query(month: string): string {
  return `year=${Number(month.slice(0, 4))}&month=${Number(month.slice(5, 7))}&attendance_only=true`
}

export function statementPath(month: string): string {
  return `/reports/monthly-statement?${query(month)}`
}

export function statementExportPath(month: string): string {
  return `/reports/monthly-statement/export?${query(month)}`
}

export function statementFileName(month: string): string {
  return `monthly-statement-${month}.xlsx`
}

export interface StatementTotals { people: number; daysToDeduct: number; lateDays: number; customDaysMissed: number }

export function statementTotals(people: readonly StatementPerson[]): StatementTotals {
  return {
    people: people.length,
    daysToDeduct: Math.round(people.reduce((sum, person) => sum + person.pay.daysToDeduct, 0) * 100) / 100,
    lateDays: people.reduce((sum, person) => sum + person.attendance.lateDays, 0),
    customDaysMissed: people.reduce((sum, person) => sum + (person.customReport?.daysMissed ?? 0), 0),
  }
}
