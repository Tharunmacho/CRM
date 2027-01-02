/**
 * The Monthly statement's Staff report (`?view=staff-report`) of a From..To period: per employee, the clients and the candidates taken
 * through each stage, Prescreened up to Travelled (the Task report's counting: the server's services/staff_stage_report.py). Each number
 * opens its candidates; the Excel file holds the table and the candidates listed.
 * Pure: no imports, so the tests read it directly.
 */

export interface StaffStage { no: number; label: string }
export interface StaffPerson {
  userId: string; name: string; role: string
  /** Distinct clients of the candidates counted. */
  clients: number
  /** Candidates by stage number ("1" .. "13"). */
  counts: Record<string, number>
  total: number
}
/** A candidate behind a number: one stage record (its agency day, the stage, its outcome) with the Task report's cells. */
export interface StaffRow {
  id: string; userId: string; employee: string; date: string; at: string
  stage: number; stageLabel: string; outcome: string
  candidateId: string; candidate: string; passport: string; clientId: string; client: string; jobTitle: string
}
export interface StaffReportResult {
  from: string; to: string; timezone: string; asOf: string; monthComplete: boolean
  stages: StaffStage[]; people: StaffPerson[]; rows: StaffRow[]
}

/** A number clicked: whose (null = every employee listed) and which figure (a stage number, 'clients' or 'total'). */
export interface StaffPick { userId: string | null; figure: number | 'clients' | 'total' }

export function staffReportPath(range: { from: string; to: string }): string {
  return `/reports/monthly-statement/staff-report?from=${range.from}&to=${range.to}`
}
export const STAFF_EXPORT_PATH = '/reports/monthly-statement/staff-report/export.xlsx'
export function staffFileName(range: { from: string; to: string }): string {
  return `staff-report-${range.from}-to-${range.to}.xlsx`
}

/** The candidates behind a number: the rows of that employee (or of everyone listed) at that stage; Clients and Total: all their rows. */
export function pickedRows(rows: readonly StaffRow[], pick: StaffPick | null, people: readonly StaffPerson[]): StaffRow[] {
  if (!pick) return []
  const listed = new Set(people.map(person => person.userId))
  return rows.filter(row => listed.has(row.userId) && (!pick.userId || row.userId === pick.userId)
    && (typeof pick.figure !== 'number' || row.stage === pick.figure))
}

/** The figure of a cell: one employee's, or every listed employee's added up (Clients: the distinct clients of all their candidates). */
export function figureOf(pick: StaffPick, people: readonly StaffPerson[], rows: readonly StaffRow[]): number {
  const chosen = pick.userId ? people.filter(person => person.userId === pick.userId) : people
  if (pick.figure === 'clients') {
    if (pick.userId) return chosen[0]?.clients ?? 0
    const ids = new Set(chosen.map(person => person.userId))
    return new Set(rows.filter(row => ids.has(row.userId)).map(row => row.clientId)).size
  }
  if (pick.figure === 'total') return chosen.reduce((sum, person) => sum + person.total, 0)
  return chosen.reduce((sum, person) => sum + (person.counts[String(pick.figure)] ?? 0), 0)
}

/** "Yuvaraj · Offer letter received", "All employees · Clients". */
export function pickTitle(pick: StaffPick, people: readonly StaffPerson[], stages: readonly StaffStage[]): string {
  const who = pick.userId ? people.find(person => person.userId === pick.userId)?.name ?? 'Employee' : 'All employees'
  const what = pick.figure === 'clients' ? 'Clients' : pick.figure === 'total' ? 'All stages' : stages.find(stage => stage.no === pick.figure)?.label ?? 'Stage'
  return `${who} · ${what}`
}

/** The Excel request: the period, the employee and, when a number is open, its candidates as listed (their ids in the table's order). */
export function staffExportBody(range: { from: string; to: string }, userId: string, listed: readonly StaffRow[] | null) {
  return { from: range.from, to: range.to, userId: userId || null, ...(listed ? { rowIds: listed.map(row => row.id) } : {}) }
}
