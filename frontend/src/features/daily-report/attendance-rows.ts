/**
 * The pure part of the Reports attendance monitor: turns the day's check-ins (GET /attendance) and, when the viewer can see it, the month's
 * policy record (GET /attendance/month) into one row per person. No React and no runtime imports, so it can be tested on its own.
 */
import type { AttendanceResponse, StaffAttendance } from '../attendance/model'
import type { AttendanceCode, MonthlyAttendance, PolicyDay } from '../attendance/policy-model'

export type AttendanceKind = 'present' | 'late' | 'early' | 'absent' | 'leave' | 'off' | 'holiday' | 'pending' | 'missed' | 'duty'
export type PillTone = 'green' | 'amber' | 'red' | 'blue' | 'neutral'

export interface AttendancePair { checkedInAt: string; checkedOutAt: string | null; seconds: number; /** Never checked out and the day is over: no hours. */ unclosed: boolean }
export interface AttendanceRow {
  id: string
  name: string
  role: string
  kind: AttendanceKind
  label: string
  tone: PillTone
  /** "09:30 – 18:30", or '' when the policy record is not available (or the day is a weekly off or a holiday). */
  shift: string
  firstIn: string | null
  /** The last check-out of the day; null while the person is still logged in or never logged in. */
  lastOut: string | null
  stillIn: boolean
  /** A shift on a finished day that was never checked out (a missed check-out): no last logout and no hours are shown for it. */
  unclosed: boolean
  /** The first login on the row belongs to an earlier day (a shift that crossed midnight and is still being counted here). */
  carriedIn: boolean
  workedSeconds: number
  lateMinutes: number
  earlyMinutes: number
  tracked: boolean
  /** Right now: the person has the CRM open and in use ('online') or open but untouched ('idle'); null when no signal (or an untracked role). Not a check-in. */
  online: 'online' | 'idle' | null
  activeSeconds: number
  idleSeconds: number
  sessions: AttendancePair[]
  /** The status came from the policy record (otherwise from the sessions alone). */
  fromPolicy: boolean
}
export interface AttendanceCounts { present: number; late: number; absent: number; leave: number; stillIn: number; total: number }

/**
 * The agency's start time when a person has no shift on file (nobody's policy record is readable): the backend's default shift is 10:00 to 19:00
 * (attendance_hr._shift_value). A person's own shift start, when the policy record has it, always wins.
 */
export const DEFAULT_SHIFT_START = '10:00'

/**
 * The calendar day ("2026-11-20") a stamp falls on in a time zone; '' when it cannot be told (no zone, or not a time).
 * Used to tell a login of this day from a shift that started on an earlier one and crossed midnight.
 */
export function dayInZone(stampText: string | null | undefined, zone: string | undefined): string {
  const at = stampText ? new Date(stampText) : null
  if (!at || !zone || !Number.isFinite(at.getTime())) return ''
  try { return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: zone }).format(at) } catch { return '' }
}

/** How long after its last heartbeat a page still counts as online (the server's rule, docs/attendance.md): 90 seconds. */
export const PRESENCE_OFFLINE_AFTER_SECONDS = 90

/** "09:55" in a time zone, as minutes after midnight. null when the stamp is not a time. */
export function localMinutes(stampText: string | null | undefined, zone: string): number | null {
  const at = stampText ? new Date(stampText) : null
  if (!at || !Number.isFinite(at.getTime())) return null
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: zone }).formatToParts(at)
    const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value ?? NaN)
    const total = (part('hour') % 24) * 60 + part('minute')
    return Number.isFinite(total) ? total : null
  } catch { return null }
}

/** "10:00" or "10:00:00" as minutes after midnight (the default start when it cannot be read). */
export function shiftStartMinutes(start: string | null | undefined): number {
  const match = /^(\d{1,2}):(\d{2})/.exec(start ?? '') ?? /^(\d{1,2}):(\d{2})/.exec(DEFAULT_SHIFT_START)
  return Number(match![1]) * 60 + Number(match![2])
}

/** Whole minutes the first login came after the shift start (0 when on time or no login). Working away on duty has no arrival time. */
export function arrivalLateness(firstIn: string | null | undefined, shiftStart: string | null | undefined, zone: string | undefined, policyLate = 0): number {
  const policy = Math.max(0, Math.round(policyLate || 0))
  if (!firstIn || !zone) return policy
  const arrived = localMinutes(firstIn, zone)
  return arrived == null ? policy : Math.max(policy, arrived - shiftStartMinutes(shiftStart))
}

const PILLS: Record<AttendanceKind, { label: string; tone: PillTone }> = {
  present: { label: 'Present', tone: 'green' },
  late: { label: 'Late', tone: 'amber' },
  early: { label: 'Early exit', tone: 'amber' },
  absent: { label: 'Absent', tone: 'red' },
  leave: { label: 'On leave', tone: 'blue' },
  off: { label: 'Weekly off', tone: 'neutral' },
  holiday: { label: 'Holiday', tone: 'neutral' },
  pending: { label: 'Not clocked in yet', tone: 'neutral' },
  missed: { label: 'Missed check-out', tone: 'amber' },
  duty: { label: 'Present', tone: 'green' },
}
export function kindLabel(kind: AttendanceKind) { return PILLS[kind].label }
export function kindTone(kind: AttendanceKind) { return PILLS[kind].tone }

/** The finer policy codes keep their own words (Work from home, Official duty, Paid permission) on the pill. */
const CODE_LABEL: Partial<Record<AttendanceCode, string>> = { WFH: 'Work from home', OD: 'Official duty', PP: 'Paid permission', PL: 'Paid leave', UL: 'Unpaid leave' }

/** The pill kind for a policy code; null when the code says nothing useful (the sessions decide). */
export function kindOfCode(code: string): AttendanceKind | null {
  switch (code) {
    case 'P': return 'present'
    case 'LT': return 'late'
    case 'EE': return 'early'
    case 'A': return 'absent'
    case 'PL': case 'UL': return 'leave'
    case 'WO': return 'off'
    case 'H': return 'holiday'
    case 'MP': return 'missed'
    case 'PP': case 'OD': case 'WFH': return 'duty'
    default: return null
  }
}

/** "09:30:00" and "09:30" both become "09:30". */
function hhmm(value: string | null | undefined) {
  const match = /^(\d{1,2}):(\d{2})/.exec(value ?? '')
  return match ? match[1].padStart(2, '0') + ':' + match[2] : ''
}
export function shiftLabel(shift: { start?: string; end?: string } | null | undefined) {
  const start = hhmm(shift?.start), end = hhmm(shift?.end)
  return start && end ? `${start} – ${end}` : ''
}

const stamp = (value: string | null | undefined) => { const t = value ? new Date(value).getTime() : NaN; return Number.isFinite(t) ? t : 0 }

function policyDayOf(month: MonthlyAttendance | null | undefined, userId: string, day: string): PolicyDay | null {
  const person = month?.staff.find((entry) => entry.userId === userId)
  return person?.days.find((entry) => entry.date === day) ?? null
}

/**
 * One row for one person. `today` is the agency's current day: on it (or later) a person with no check-in is "Not clocked in yet", on a
 * past day "Absent". The policy status wins when there is one, except that an open session always means the person is here.
 */
export function buildRow(person: StaffAttendance, policy: PolicyDay | null, day: string, today: string, zone?: string, nowMs?: number): AttendanceRow {
  const sessions: AttendancePair[] = [...person.attendance.sessions]
    .sort((a, b) => stamp(a.checkedInAt) - stamp(b.checkedInAt))
    .map((session) => ({ checkedInAt: session.checkedInAt, checkedOutAt: session.checkedOutAt, seconds: session.durationSeconds, unclosed: !!session.unclosed || (!session.checkedOutAt && day < today) }))
  // Open means a shift of THIS day's list that has no check-out. The person's current clock state (attendance.status) is about right now, not about the
  // day being looked at: a login made today must not turn yesterday's row into "still logged in".
  const open = sessions.some((session) => !session.checkedOutAt)
  // On a finished day a shift that was never checked out is a missed check-out, not "still logged in", and it carries no hours (the server counts none).
  const unclosed = day < today && open
  // Logins that belong to this day. A shift that started on an earlier day and crossed midnight is on the list (its overlap is counted) but its
  // login time is not this day's arrival, so it can neither be this day's "first login" nor make the person late.
  const own = zone ? sessions.filter((session) => dayInZone(session.checkedInAt, zone) === day) : sessions
  const carriedIn = !!zone && sessions.length > 0 && own.length === 0
  const firstIn = own[0]?.checkedInAt ?? sessions[0]?.checkedInAt ?? policy?.checkIn ?? null
  const closed = sessions.map((session) => session.checkedOutAt).filter((value): value is string => !!value)
  const lastOut = open ? null : closed.sort((a, b) => stamp(a) - stamp(b)).pop() ?? person.attendance.lastCheckedOutAt ?? (sessions.length ? null : policy?.checkOut ?? null)
  const attended = sessions.length > 0
  const workedSeconds = person.attendance.totalSeconds > 0 || attended ? person.attendance.totalSeconds : Math.max(0, (policy?.workedMinutes ?? 0) * 60)

  let kind: AttendanceKind | null = policy ? kindOfCode(policy.status) : null
  // The policy calls a day "absent" before it has finished; someone logged in, or a day still open, is not absent
  if (kind === 'absent' && (open || (!attended && day >= today) || policy?.provisional)) kind = attended ? 'present' : 'pending'
  // "Missed check-out" is for someone who DID log in and never logged out on a finished day. Nobody who has not clocked in is ever
  // "missed" (a past day without any login is absent, today without one is "not clocked in yet"), and someone still logged in today has missed nothing yet.
  if (kind === 'missed') {
    if (!attended) kind = day < today ? 'absent' : 'pending'
    else if (open && day >= today) kind = 'present'
  }
  if (!kind) kind = attended ? 'present' : day >= today ? 'pending' : 'absent'
  // Without the policy record a finished day whose only shift was never checked out is a missed check-out (the policy says so when it is there)
  if (!policy && unclosed && kind === 'present') kind = 'missed'
  // A day off with no check-ins stays a day off; a check-in on it is just attendance
  if ((kind === 'off' || kind === 'holiday' || kind === 'leave') && attended && !policy) kind = 'present'

  // Late is the first login after the shift start, whatever the day's pay status: a full day inside the flexible window is "Present" for the policy
  // but still a late arrival for management. Needs the agency's time zone; without it only the policy's own late minutes are known.
  const lateFrom = carriedIn ? null : (own[0]?.checkedInAt ?? firstIn)
  const lateBy = kind === 'duty' ? 0 : arrivalLateness(lateFrom, policy?.shift?.start, attended ? zone : undefined, carriedIn ? 0 : policy?.lateMinutes)
  if (kind === 'present' && lateBy > 0) kind = 'late'

  const pill = PILLS[kind]
  const specific = policy && kind !== 'late' && kind !== 'early' ? CODE_LABEL[policy.status] : undefined
  const idleDay = kind === 'off' || kind === 'holiday'
  // Using the CRM right now (a live heartbeat) but no session today: signing in starts attendance, so this is rare (a role without attendance, or a
  // session not yet read), and the board says what is true instead of a flat "Not clocked in yet".
  // An "online" reading is only as fresh as its last heartbeat: past the server's 90-second rule it is no longer online, even if the page has not
  // asked again yet (the board is asked again every few seconds and ticks this clock in between).
  const seenAt = person.presence?.lastSeenAt ? new Date(person.presence.lastSeenAt).getTime() : NaN
  const stale = nowMs != null && Number.isFinite(seenAt) && nowMs - seenAt > PRESENCE_OFFLINE_AFTER_SECONDS * 1000
  const here = person.presence?.tracked && day >= today && !stale ? person.presence.status : 'offline'
  const online = here === 'online' || here === 'idle' ? here : null
  const waiting = kind === 'pending' && !!online
  return {
    id: person.userId,
    name: person.name,
    role: person.role,
    kind,
    label: waiting ? 'Not checked in' : specific && (kind === 'duty' || kind === 'leave') ? specific : pill.label,
    tone: waiting ? 'amber' : pill.tone,
    shift: policy && !idleDay ? shiftLabel(policy.shift) : '',
    firstIn,
    lastOut,
    stillIn: open && !unclosed,
    unclosed,
    carriedIn,
    workedSeconds: unclosed ? 0 : workedSeconds,
    lateMinutes: lateBy,
    earlyMinutes: Math.max(0, Math.round(policy?.earlyMinutes ?? 0)),
    tracked: !!person.presence?.tracked,
    online,
    activeSeconds: person.presence?.activeSeconds ?? 0,
    idleSeconds: person.presence?.idleSeconds ?? 0,
    sessions,
    fromPolicy: !!policy,
  }
}

/** Roles that have no attendance of their own (an Admin does not clock in; an MD does, like a recruiter). */
export const NO_OWN_ATTENDANCE = new Set(['admin'])

/**
 * The rows of the table: everyone the check-in response lists (or only `staff`), the policy record folded in where it is there, ordered by
 * name. Administrators are left out of an all-recruiters view (they do not clock in); a narrowed or own view is never emptied by that rule.
 */
export function buildAttendanceRows({ day, today, staff = '', attendance, month, zone, nowMs }: { day: string; today: string; staff?: string; attendance: AttendanceResponse | null | undefined; month?: MonthlyAttendance | null; /** The agency's time zone: with it a late arrival is measured against the shift start. */ zone?: string; /** The clock to judge a live reading against (an online page whose last heartbeat is older than 90 s is not online). */ nowMs?: number }): AttendanceRow[] {
  const people = (attendance?.staff ?? []).filter((person) => !staff || person.userId === staff)
  const shown = people.filter((person) => !!staff || people.length === 1 || !NO_OWN_ATTENDANCE.has(person.role))
  return shown.flatMap((person) => {
    const policy = policyDayOf(month, person.userId, day)
    if (!person.active && !person.attendance.sessions.length && !policy) return []
    return [buildRow(person, policy, day, today, zone, nowMs)]
  })
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function attendanceCounts(rows: AttendanceRow[]): AttendanceCounts {
  const counts: AttendanceCounts = { present: 0, late: 0, absent: 0, leave: 0, stillIn: 0, total: rows.length }
  for (const row of rows) {
    if (row.kind === 'present' || row.kind === 'late' || row.kind === 'early' || row.kind === 'duty' || (row.kind === 'missed' && row.sessions.length > 0)) counts.present += 1
    if (row.kind === 'late') counts.late += 1
    if (row.kind === 'absent') counts.absent += 1
    if (row.kind === 'leave') counts.leave += 1
    if (row.stillIn) counts.stillIn += 1
  }
  return counts
}

/** "Late 12m" / "Early 5m" / both, '' when on time. */
export function punctualityText(row: Pick<AttendanceRow, 'lateMinutes' | 'earlyMinutes'>) {
  const parts: string[] = []
  if (row.lateMinutes > 0) parts.push(`Late ${minutesText(row.lateMinutes)}`)
  if (row.earlyMinutes > 0) parts.push(`Early ${minutesText(row.earlyMinutes)}`)
  return parts.join(' · ')
}
/** 45 -> "45m", 75 -> "1h 15m". */
export function minutesText(minutes: number) {
  const value = Math.max(0, Math.round(minutes || 0))
  return value < 60 ? `${value}m` : `${Math.floor(value / 60)}h ${String(value % 60).padStart(2, '0')}m`
}

/** The live line under the status: where the person is right now ("Logged in now", "Logged out", "Not clocked in"). */
export function presenceLabel(row: Pick<AttendanceRow, 'stillIn' | 'sessions' | 'kind'> & { online?: AttendanceRow['online']; unclosed?: boolean }): { label: string; live: boolean } {
  if (row.stillIn) return { label: 'Logged in now', live: true }
  if (row.unclosed) return { label: 'No check-out', live: false }
  if (row.sessions.length) return { label: 'Logged out', live: false }
  if (row.kind === 'leave' || row.kind === 'off' || row.kind === 'holiday') return { label: '', live: false }
  if (row.online) return { label: row.online === 'online' ? 'Online in CRM now' : 'Idle in CRM', live: true }
  return { label: 'Not clocked in', live: false }
}

export interface BoardFigures { loggedIn: number; stillIn: number; notIn: number; leave: number; late: number; averageSeconds: number; total: number }

/**
 * What management reads at the top of the live board. Logged in: anyone with a login on the day (still in or already out). Not in: nobody
 * logged in and not on leave, a weekly off or a holiday ("absent today"; for today it means "not in yet"). Late: first login after the
 * shift start. Average hours: the mean time logged in over the people who logged in.
 */
export function boardFigures(rows: readonly AttendanceRow[]): BoardFigures {
  const here = rows.filter((row) => row.sessions.length > 0)
  const seconds = here.reduce((sum, row) => sum + Math.max(0, row.workedSeconds), 0)
  return {
    loggedIn: here.length,
    stillIn: rows.filter((row) => row.stillIn).length,
    notIn: rows.filter((row) => row.sessions.length === 0 && (row.kind === 'absent' || row.kind === 'pending')).length,
    leave: rows.filter((row) => row.kind === 'leave').length,
    late: here.filter((row) => row.lateMinutes > 0).length,
    averageSeconds: here.length ? Math.round(seconds / here.length) : 0,
    total: rows.length,
  }
}

/** The live board's filter (a summary card chosen): which rows stay. */
export type BoardFilter = 'all' | 'in' | 'out' | 'leave' | 'late'
export function boardFilter(rows: readonly AttendanceRow[], filter: BoardFilter): AttendanceRow[] {
  switch (filter) {
    case 'in': return rows.filter((row) => row.sessions.length > 0)
    case 'out': return rows.filter((row) => row.sessions.length === 0 && (row.kind === 'absent' || row.kind === 'pending'))
    case 'leave': return rows.filter((row) => row.kind === 'leave')
    case 'late': return rows.filter((row) => row.sessions.length > 0 && row.lateMinutes > 0)
    default: return [...rows]
  }
}

/** 27000 -> "7h 30m" (hours and minutes; the dash for none). */
export function hoursText(seconds: number) {
  const minutes = Math.round(Math.max(0, seconds || 0) / 60)
  return minutes > 0 ? minutesText(minutes) : '–'
}

/** 41000 -> "11.4 h": hours with one decimal for a summary card (the dash for none). */
export function hoursCardText(seconds: number) {
  const hours = Math.round((Math.max(0, seconds || 0) / 3600) * 10) / 10
  return hours > 0 ? `${hours} h` : '–'
}
