/**
 * The Monthly statement's Daily work view: what each person worked on, day by day, so the MD can see (apart from the attendance figures)
 * that a day went on Tasks, on the Custom report when no task was assigned, on both, or on nothing.
 * The server (GET /api/reports/monthly-statement/daily-work) lists the items of each day; this file is the screen's side: the types, the
 * "worked on" rule, its words and letters, and the addresses. Pure: no React, so the tests read it directly.
 */
export interface DailyWorkTask { at: string; kind: string; text: string }
export interface DailyWorkCustom { at: string; text: string; status: 'pending' | 'completed' }
export interface DailyWorkDay {
  date: string; off: boolean
  /** True on exactly the days the No work total counts (left out by older servers). */
  noWork?: boolean
  tasks: DailyWorkTask[]; tasksMore: number
  custom: DailyWorkCustom[]; customMore: number
}
export interface DailyWorkTotals { taskDays: number; customDays: number; bothDays: number; noWorkDays: number }
export interface DailyWorkPerson { userId: string; name: string; role: 'Admin' | 'MD' | 'Recruiter'; totals: DailyWorkTotals; days: DailyWorkDay[] }
export interface DailyWorkResult {
  label: string; from: string; to: string; timezone: string; asOf: string; monthComplete: boolean
  days: string[]; people: DailyWorkPerson[]
}

/** What a day went on. `future` is a day after today (nothing to judge yet). */
export type WorkedOn = 'tasks' | 'custom' | 'both' | 'none' | 'off' | 'future'

/**
 * The rule: work done wins (a person who worked on an off day is shown working); then an off day is Off; a day after `today` is not judged;
 * any other day with nothing is No work. `today` is the agency's day ("2026-12-28").
 */
export function workedOn(day: DailyWorkDay | undefined, today: string): WorkedOn {
  if (!day) return 'future'
  const tasks = day.tasks.length + Math.max(0, day.tasksMore || 0) > 0
  const custom = day.custom.length + Math.max(0, day.customMore || 0) > 0
  if (tasks && custom) return 'both'
  if (tasks) return 'tasks'
  if (custom) return 'custom'
  if (day.off) return 'off'
  if (today && day.date > today) return 'future'
  // The server's own "no work" flag (the rule its No work total counts): a day before attendance was recorded, or today, is not No work.
  if (day.noWork === false) return 'future'
  return 'none'
}

export const WORKED_ON_LABEL: Record<WorkedOn, string> = {
  tasks: 'Tasks', custom: 'Custom report', both: 'Tasks + Custom report', none: 'No work', off: 'Off', future: '—',
}

/** The overview's letter for a day. */
export const WORKED_ON_LETTER: Record<WorkedOn, string> = {
  tasks: 'T', custom: 'C', both: 'T+C', none: '–', off: 'off', future: '',
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-12-01" as "Mon 01 Dec". */
export function dayLabel(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  const value = new Date(Date.UTC(year, month - 1, day, 12))
  if (!Number.isFinite(value.getTime())) return date
  return `${WEEKDAYS[value.getUTCDay()]} ${String(day).padStart(2, '0')} ${MONTHS[month - 1]}`
}

/** The day of the month ("2026-12-07" is 7): the overview's column heading. */
export function dayNumber(date: string): number {
  return Number(date.slice(8, 10))
}

/**
 * The time of an item ("10:32") in the agency's zone. The server may send a full timestamp or already "HH:MM"; anything else is left out.
 */
export function timeText(at: string, timeZone: string): string {
  if (!at) return ''
  if (/^\d{1,2}:\d{2}$/.test(at)) return at.padStart(5, '0')
  const value = new Date(at)
  if (!/T\d{2}:\d{2}/.test(at) || !Number.isFinite(value.getTime())) return ''
  try {
    return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timeZone || undefined }).format(value)
  } catch {
    return ''
  }
}

export const CUSTOM_STATUS_LABEL: Record<DailyWorkCustom['status'], string> = { pending: 'Pending', completed: 'Completed' }

/** "+3 more" when the server left items out, else ''. */
export function moreText(more: number): string {
  return more > 0 ? `+${more} more` : ''
}

/** A task as one line: "Call: Followed up Ravi". */
export function taskLine(task: DailyWorkTask): string {
  return task.kind ? `${task.kind}: ${task.text}` : task.text
}

/** The overview cell's tooltip: the date, what it went on, and the items. */
export function dayTooltip(day: DailyWorkDay | undefined, date: string, today: string): string {
  const kind = workedOn(day, today)
  const lines = [`${dayLabel(date)}: ${kind === 'future' ? (today && date < today ? 'not counted (no attendance yet)' : 'not yet') : WORKED_ON_LABEL[kind]}`]
  if (day?.tasks.length || day?.tasksMore) {
    lines.push('Tasks:')
    for (const task of day.tasks) lines.push(`• ${taskLine(task)}`)
    if (day.tasksMore > 0) lines.push(`• ${moreText(day.tasksMore)}`)
  }
  if (day?.custom.length || day?.customMore) {
    lines.push('Custom report:')
    for (const entry of day.custom) lines.push(`• ${entry.text} (${CUSTOM_STATUS_LABEL[entry.status] ?? entry.status})`)
    if (day.customMore > 0) lines.push(`• ${moreText(day.customMore)}`)
  }
  return lines.join('\n')
}

/** A person's days by date, so the overview can place them under the period's day columns. */
export function daysByDate(person: DailyWorkPerson): Map<string, DailyWorkDay> {
  return new Map(person.days.map((day) => [day.date, day]))
}

/** The employee picker's value for the overview of everyone. */
export const ALL_PEOPLE = 'all'

/** The picked person, or the first one when the pick is gone (a new month without them); null for the overview or an empty list. */
export function pickedPerson(people: readonly DailyWorkPerson[], pick: string): DailyWorkPerson | null {
  if (pick === ALL_PEOPLE) return null
  return people.find((person) => person.userId === pick) ?? people[0] ?? null
}

function query(month: string, range: { from: string; to: string } | null): string {
  const base = `year=${Number(month.slice(0, 4))}&month=${Number(month.slice(5, 7))}`
  return range ? `${base}&from_date=${range.from}&to_date=${range.to}` : base
}

export function dailyWorkPath(month: string, range: { from: string; to: string } | null = null): string {
  return `/reports/monthly-statement/daily-work?${query(month, range)}`
}

export function dailyWorkExportPath(month: string, range: { from: string; to: string } | null = null): string {
  return `/reports/monthly-statement/daily-work/export?${query(month, range)}`
}

export function dailyWorkFileName(month: string, range: { from: string; to: string } | null = null): string {
  return range ? `daily-work-${range.from}-to-${range.to}.xlsx` : `daily-work-${month}.xlsx`
}
