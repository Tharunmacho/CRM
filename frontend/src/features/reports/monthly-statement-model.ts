/**
 * The Monthly staff statement on the Reports screen: the month-end sheet per employee the MD bases salaries on.
 * The server (GET /api/reports/monthly-statement) reads the attendance policy and the work tables and does all the counting and the pay-basis rule;
 * this file is the screen's side: the types, the month the screen opens on, the two table views' columns and the wording of a figure.
 * No salary amount exists in the CRM: the screen shows days only, the Excel file has the yellow salary cell and the formulas.
 */
export interface StatementAttendance {
  workingDays: number; presentDays: number; lateDays: number; absentDays: number; paidLeaveDays: number; unpaidLeaveDays: number
  offDays: number; missedCheckOuts: number; workedMinutes: number; unpaidMinutes: number; openDays: number
}
export interface StatementPay { calendarDays: number; shortMinutes: number; shortDays: number; daysToDeduct: number; payableDays: number }
export interface StatementWork {
  candidatesAdded: number; candidatesAssigned: number; leadsContacted: number
  prescreened: number; forwarded: number; shortlisted: number; interviews: number; offers: number; visas: number; travelled: number
  stagesCompleted: number; stages: Record<string, number>
  todosDue: number; todosDone: number; todosPending: number
  dayReportsSubmitted: number; dayReportsExpected: number | null
}
export interface StatementPerson {
  userId: string; name: string; role: 'MD' | 'Recruiter'; active: boolean; trackedFrom: string | null
  attendance: StatementAttendance; pay: StatementPay; work: StatementWork; notes: string[]
}
export interface StatementResult {
  year: number; month: number; label: string; timezone: string; from: string; to: string; calendarDays: number; workMinutesPerDay: number
  monthComplete: boolean; asOf: string; people: StatementPerson[]; definitions: string[]
}

export type StatementView = 'pay' | 'work'
export const STATEMENT_VIEWS: readonly { key: StatementView; label: string }[] = [
  { key: 'pay', label: 'Attendance and pay' }, { key: 'work', label: 'Work done' },
]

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

/** "2 / 3": done out of a total; with nothing expected of the person (the MD's day report) just the done figure. */
export function ratioText(done: number, total: number | null): string {
  return total === null ? String(done) : `${done} / ${total}`
}

export const PAY_COLUMNS: readonly StatementColumn[] = [
  { key: 'workingDays', label: 'Working days', title: 'Days that were not a weekly off or holiday, from the first day attendance was recorded to today', width: 70, text: (p) => String(p.attendance.workingDays) },
  { key: 'present', label: 'Present', title: 'Days present (a late day counts as present)', width: 64, text: (p) => String(p.attendance.presentDays) },
  { key: 'late', label: 'Late', title: 'Days the first login came after the shift start', width: 52, text: (p) => String(p.attendance.lateDays), warn: (p) => p.attendance.lateDays > 0 },
  { key: 'absent', label: 'Absent', title: 'Absent days, including a missed check-out the policy has charged as absent', width: 64, text: (p) => String(p.attendance.absentDays), warn: (p) => p.attendance.absentDays > 0 },
  { key: 'paidLeave', label: 'Paid leave', title: 'Approved paid leave days', width: 62, text: (p) => String(p.attendance.paidLeaveDays) },
  { key: 'unpaidLeave', label: 'Unpaid leave', title: 'Approved unpaid leave days', width: 68, text: (p) => String(p.attendance.unpaidLeaveDays), warn: (p) => p.attendance.unpaidLeaveDays > 0 },
  { key: 'off', label: 'Off days', title: 'Weekly offs and holidays', width: 58, text: (p) => String(p.attendance.offDays) },
  { key: 'missed', label: 'Missed check-outs', title: 'Days with a login and no logout', width: 82, text: (p) => String(p.attendance.missedCheckOuts), warn: (p) => p.attendance.missedCheckOuts > 0 },
  { key: 'hours', label: 'Hours worked', title: 'Hours worked, first login to last logout inside the shift window, less the break (h:mm)', width: 72, text: (p) => hoursText(p.attendance.workedMinutes) },
  { key: 'short', label: 'Short time', title: 'Unpaid part-day time (late arrival, early exit) after approved overtime, h:mm', width: 64, text: (p) => hoursText(p.pay.shortMinutes), warn: (p) => p.pay.shortMinutes > 0 },
  { key: 'deduct', label: 'Days to deduct', title: 'Absent days + unpaid leave days + short time in working days', width: 72, strong: true, text: (p) => daysText(p.pay.daysToDeduct), warn: (p) => p.pay.daysToDeduct > 0 },
  { key: 'payable', label: 'Payable days', title: 'Days in the month minus the days to deduct', width: 72, strong: true, text: (p) => daysText(p.pay.payableDays) },
]

export const WORK_COLUMNS: readonly StatementColumn[] = [
  { key: 'added', label: 'Candidates added', title: 'Candidates the person entered in the month', width: 76, text: (p) => String(p.work.candidatesAdded) },
  { key: 'assigned', label: 'Assigned', title: 'Candidates created in the month with the person as the intake recruiter', width: 68, text: (p) => String(p.work.candidatesAssigned) },
  { key: 'leads', label: 'Leads contacted', title: 'Leads the person called or whose status they changed', width: 72, text: (p) => String(p.work.leadsContacted) },
  { key: 'prescreened', label: 'Prescreened', title: 'Prescreening stages completed, passed or failed', width: 76, text: (p) => String(p.work.prescreened) },
  { key: 'forwarded', label: 'Forwarded to client', title: 'Candidates forwarded to a client', width: 76, text: (p) => String(p.work.forwarded) },
  { key: 'interviews', label: 'Interviews', title: 'Interviews conducted (result recorded)', width: 68, text: (p) => String(p.work.interviews) },
  { key: 'offers', label: 'Offers', title: 'Offer letters received (agreed or declined)', width: 58, text: (p) => String(p.work.offers) },
  { key: 'visas', label: 'Visas', title: 'Visas received', width: 54, text: (p) => String(p.work.visas) },
  { key: 'travelled', label: 'Travelled', title: 'Workers travelled (air ticket stage completed)', width: 66, text: (p) => String(p.work.travelled) },
  { key: 'stages', label: 'Stages completed', title: 'Every stage the person completed in the month, all stages', width: 72, strong: true, text: (p) => String(p.work.stagesCompleted) },
  { key: 'todos', label: 'To-dos done / total', title: 'Completed out of all organizer lines dated this month and legacy personal to-dos due this month', width: 74, text: (p) => ratioText(p.work.todosDone, p.work.todosDue), warn: (p) => p.work.todosPending > 0 },
  { key: 'reports', label: 'Day reports', title: 'Day closes submitted out of the days present (the MD has none expected)', width: 72, text: (p) => ratioText(p.work.dayReportsSubmitted, p.work.dayReportsExpected),
    warn: (p) => p.work.dayReportsExpected !== null && p.work.dayReportsSubmitted < p.work.dayReportsExpected },
]

export function columnsFor(view: StatementView): readonly StatementColumn[] {
  return view === 'work' ? WORK_COLUMNS : PAY_COLUMNS
}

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
  return `year=${Number(month.slice(0, 4))}&month=${Number(month.slice(5, 7))}`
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

export interface StatementTotals { people: number; daysToDeduct: number; lateDays: number; stagesCompleted: number }

export function statementTotals(people: readonly StatementPerson[]): StatementTotals {
  return {
    people: people.length,
    daysToDeduct: Math.round(people.reduce((sum, person) => sum + person.pay.daysToDeduct, 0) * 100) / 100,
    lateDays: people.reduce((sum, person) => sum + person.attendance.lateDays, 0),
    stagesCompleted: people.reduce((sum, person) => sum + person.work.stagesCompleted, 0),
  }
}
