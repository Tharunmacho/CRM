/**
 * The Monthly statement's Daily work view: what each person worked on, day by day, so the MD can see (apart from the attendance figures)
 * that a day went on Tasks, on the Custom report when no task was assigned, on both, or on nothing.
 * The server (GET /api/reports/monthly-statement/daily-work) lists the items of each day; this file is the screen's side: the types, the
 * "worked on" rule, its words and letters, and the addresses. Pure: no React, so the tests read it directly.
 */
export interface DailyWorkTask { at: string; kind: string; text: string }
export interface DailyWorkCustom { at: string; text: string; status: 'pending' | 'completed' }
/** A day's (or a person's period) figures, counted by the server over EVERY item, also the ones past the 50-item lists. */
export interface DailyWorkCounts {
  calls: number; stages: number; remarks: number; added: number
  custom: number; customCompleted: number; customPending: number
}
export interface DailyWorkDay {
  date: string; off: boolean
  /** True on exactly the days the No work total counts (left out by older servers). */
  noWork?: boolean
  /** The day's figures (left out by older servers: then counted from the lists). */
  counts?: DailyWorkCounts
  tasks: DailyWorkTask[]; tasksMore: number
  custom: DailyWorkCustom[]; customMore: number
}
export interface DailyWorkTotals { taskDays: number; customDays: number; bothDays: number; noWorkDays: number }
export interface DailyWorkPerson {
  userId: string; name: string; role: 'Admin' | 'MD' | 'Recruiter'; totals: DailyWorkTotals
  /** The period's figures (the days' counts summed; left out by older servers). */
  counts?: DailyWorkCounts
  days: DailyWorkDay[]
}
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
  tasks: 'Tasks', custom: 'Custom report', both: 'Both', none: 'No work', off: 'Off', future: '–',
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

/** "2026-12-01" as "01 Dec 2026" (the table's Date column). */
export function dateText(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  if (!year || !month || !day || !MONTHS[month - 1]) return date
  return `${String(day).padStart(2, '0')} ${MONTHS[month - 1]} ${year}`
}

/** "2026-12-01" as "Tue" (the table's Day column). */
export function weekdayText(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  const value = new Date(Date.UTC(year, month - 1, day, 12))
  return Number.isFinite(value.getTime()) ? WEEKDAYS[value.getUTCDay()] : ''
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

export type CountKey = keyof DailyWorkCounts

/** The server's word for each kind of Tasks work, and its column. */
export const TASK_KIND: Record<'calls' | 'stages' | 'remarks' | 'added', string> = {
  calls: 'Call', stages: 'Stage completed', remarks: 'Remark', added: 'Candidate added',
}

/** A figure column of the tables: its heading, its tooltip, and the group it sits under. */
export interface FigureColumn { key: CountKey | 'taskTotal'; label: string; title: string; group: 'tasks' | 'custom' }

/** The day table's and the overview's figure columns, in order: Tasks (four kinds and their total), then the Custom report. */
export const FIGURE_COLUMNS: readonly FigureColumn[] = [
  { key: 'calls', label: 'Calls', title: 'Initial calls that reached the candidate with an answer', group: 'tasks' },
  { key: 'stages', label: 'Stages completed', title: 'Stages the person completed', group: 'tasks' },
  { key: 'remarks', label: 'Remarks', title: 'Remarks and notes the person wrote on candidates', group: 'tasks' },
  { key: 'added', label: 'Candidates added', title: 'Candidates the person entered', group: 'tasks' },
  { key: 'taskTotal', label: 'Task total', title: 'Calls + stages completed + remarks + candidates added', group: 'tasks' },
  { key: 'custom', label: 'Entries', title: 'Custom report entries (all)', group: 'custom' },
  { key: 'customCompleted', label: 'Completed', title: 'Custom report entries marked completed', group: 'custom' },
  { key: 'customPending', label: 'Pending', title: 'Custom report entries still pending', group: 'custom' },
]

/** How many columns each group heading spans. */
export const GROUP_SPAN = {
  tasks: FIGURE_COLUMNS.filter((column) => column.group === 'tasks').length,
  custom: FIGURE_COLUMNS.filter((column) => column.group === 'custom').length,
}

export const NO_COUNTS: DailyWorkCounts = { calls: 0, stages: 0, remarks: 0, added: 0, custom: 0, customCompleted: 0, customPending: 0 }

function whole(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** A day's figures: the server's exact counts, else (an older server) counted from the lists it sent. */
export function dayCounts(day: DailyWorkDay | undefined): DailyWorkCounts {
  if (!day) return NO_COUNTS
  if (day.counts) return { ...NO_COUNTS, ...Object.fromEntries(Object.entries(day.counts).map(([key, value]) => [key, whole(value)])) }
  const counts = { ...NO_COUNTS }
  for (const task of day.tasks) {
    const key = (Object.keys(TASK_KIND) as Array<keyof typeof TASK_KIND>).find((name) => TASK_KIND[name] === task.kind)
    if (key) counts[key] += 1
  }
  counts.custom = day.custom.length
  counts.customCompleted = day.custom.filter((entry) => entry.status === 'completed').length
  counts.customPending = counts.custom - counts.customCompleted
  return counts
}

/** Calls + stages completed + remarks + candidates added. */
export function taskTotal(counts: DailyWorkCounts): number {
  return counts.calls + counts.stages + counts.remarks + counts.added
}

/** The figure of a column. */
export function figure(counts: DailyWorkCounts, key: FigureColumn['key']): number {
  return key === 'taskTotal' ? taskTotal(counts) : counts[key]
}

/** Figures added up (a person's period, or the total row). */
export function addCounts(list: readonly DailyWorkCounts[]): DailyWorkCounts {
  const sum = { ...NO_COUNTS }
  for (const counts of list) for (const key of Object.keys(sum) as CountKey[]) sum[key] += counts[key]
  return sum
}

/** A person's period figures: the server's, else the days' added up. */
export function personCounts(person: DailyWorkPerson): DailyWorkCounts {
  return person.counts ? dayCounts({ date: '', off: false, tasks: [], tasksMore: 0, custom: [], customMore: 0, counts: person.counts }) : addCounts(person.days.map(dayCounts))
}

/** The period totals of everyone (the overview's Total row). */
export function everyoneTotals(people: readonly DailyWorkPerson[]): { days: DailyWorkTotals; counts: DailyWorkCounts } {
  const days: DailyWorkTotals = { taskDays: 0, customDays: 0, bothDays: 0, noWorkDays: 0 }
  for (const person of people) for (const key of Object.keys(days) as Array<keyof DailyWorkTotals>) days[key] += whole(person.totals[key])
  return { days, counts: addCounts(people.map(personCounts)) }
}

/** One listed item of a figure: its time, its kind (Tasks) or status (Custom report) and its text. */
export interface FigureItem { at: string; tag: string; tone: 'kind' | 'completed' | 'pending'; text: string }

/**
 * What exactly is behind a figure of a day: the listed items of that column (a kind of Tasks work, all Tasks work, or the Custom report entries
 * of that status) and how many more the figure counts than the server listed (lists are capped; the figures are not).
 */
export function figureItems(day: DailyWorkDay | undefined, key: FigureColumn['key']): { items: FigureItem[]; more: number } {
  if (!day) return { items: [], more: 0 }
  const total = figure(dayCounts(day), key)
  let items: FigureItem[]
  if (key === 'custom' || key === 'customCompleted' || key === 'customPending') {
    const want = key === 'customCompleted' ? 'completed' : key === 'customPending' ? 'pending' : null
    items = day.custom.filter((entry) => !want || (want === 'completed' ? entry.status === 'completed' : entry.status !== 'completed'))
      .map((entry) => ({ at: entry.at, tag: CUSTOM_STATUS_LABEL[entry.status] ?? entry.status, tone: entry.status === 'completed' ? 'completed' : 'pending', text: entry.text }))
  } else {
    const kind = key === 'taskTotal' ? null : TASK_KIND[key]
    items = day.tasks.filter((task) => !kind || task.kind === kind).map((task) => ({ at: task.at, tag: task.kind, tone: 'kind', text: task.text }))
  }
  return { items, more: Math.max(0, total - items.length) }
}

/** The hover text of a figure: the column, then the first items ("10:32 Ravi Kumar – Initial call: Interested"). */
export function figureTooltip(day: DailyWorkDay | undefined, column: FigureColumn, zone: string, limit = 8): string {
  const count = figure(dayCounts(day), column.key)
  if (!day || !count) return ''
  const { items, more } = figureItems(day, column.key)
  const lines = [`${dayLabel(day.date)}, ${column.group === 'custom' ? 'Custom report' : 'Tasks'}: ${column.label} ${count}`]
  for (const item of items.slice(0, limit)) {
    const time = timeText(item.at, zone)
    const tag = column.key === 'taskTotal' || column.key === 'custom' ? `${item.tag}: ` : ''
    lines.push(`• ${time ? `${time} ` : ''}${tag}${item.text}`)
  }
  const left = more + Math.max(0, items.length - limit)
  if (left > 0) lines.push(`• ${moreText(left)}`)
  lines.push('Click to see the list')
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
