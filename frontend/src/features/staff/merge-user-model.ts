/**
 * "Merge into another account" on User Management: a duplicate account (for example a Recruiter login of a person who is really
 * the MD or the Admin) is removed and every record it holds moves to the real account. The server does the work
 * (POST /api/users/{source}/merge-into/{target}?dryRun=true|false); this file is the screen's side: the reply's shape, the words
 * for its table names, the preview rows and the confirmation rule. No React and no imports, so node can test it as it is.
 */
export interface MergePerson { id: string; name: string; role: string; email: string }
export interface MergeMove { table: string; column: string; rows: number }
export interface MergeDropped { table: string; rows: number; reason: string }
export interface MergeResult {
  source: MergePerson
  target: MergePerson
  moves: MergeMove[]
  dropped: MergeDropped[]
  totalRows: number
  done?: boolean
}

/** One line of the preview table: what moves, in words, and how many rows. */
export interface MergeLine { key: string; label: string; rows: number }

const EXACT: Record<string, string> = {
  crm_candidates: 'Candidates',
  candidates: 'Candidates',
  workflow_tasks: 'Tasks',
  tasks: 'Tasks',
  workflow_task_remarks: 'Remarks',
  task_remarks: 'Remarks',
  todo_sheet_rows: 'To Do lines',
  todo_sheet_columns: 'To Do columns',
  custom_report_rows: 'Custom report',
  custom_reports: 'Custom report',
  crm_applications: 'Placements',
  crm_application_stages: 'Stages',
  crm_leads: 'Leads',
  leads: 'Leads',
  audit_entries: 'History of changes',
  notifications: 'Notifications',
}

/** The words for a table name from the server; an unknown name is shown tidied ("job_requirements" → "Job requirements"). */
export function mergeTableLabel(table: string): string {
  const key = String(table ?? '').trim().toLowerCase()
  if (EXACT[key]) return EXACT[key]
  if (key.startsWith('staff_attendance')) return 'Attendance'
  if (key.startsWith('custom_report')) return 'Custom report'
  if (key.startsWith('todo_sheet')) return 'To Do lines'
  const words = key.replace(/^crm_/, '').replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Other records'
}

/** The preview table: one line per readable label (several tables or columns of one kind add up), rows with 0 left out, largest first. */
export function mergeLines(moves: readonly MergeMove[] | null | undefined): MergeLine[] {
  const byLabel = new Map<string, number>()
  for (const move of moves ?? []) {
    const rows = Number(move?.rows) || 0
    if (rows <= 0) continue
    const label = mergeTableLabel(move.table)
    byLabel.set(label, (byLabel.get(label) ?? 0) + rows)
  }
  return [...byLabel].map(([label, rows]) => ({ key: label, label, rows }))
    .sort((a, b) => b.rows - a.rows || a.label.localeCompare(b.label))
}

/** The duplicates kept on the target instead of moved (for example a day's attendance setting both accounts have), 0 rows left out. */
export function mergeDroppedLines(dropped: readonly MergeDropped[] | null | undefined): (MergeLine & { reason: string })[] {
  return (dropped ?? []).filter(item => (Number(item?.rows) || 0) > 0)
    .map((item, index) => ({ key: `${item.table}:${index}`, label: mergeTableLabel(item.table), rows: Number(item.rows) || 0, reason: String(item.reason ?? '').trim() }))
}

/** The total the preview states: the server's figure, or the sum of the lines when it sends none. */
export function mergeTotal(result: Pick<MergeResult, 'moves' | 'totalRows'> | null | undefined): number {
  if (!result) return 0
  const total = Number(result.totalRows)
  return Number.isFinite(total) && total >= 0 ? total : mergeLines(result.moves).reduce((sum, line) => sum + line.rows, 0)
}

export const recordsWord = (count: number) => `${count.toLocaleString('en-IN')} ${count === 1 ? 'record' : 'records'}`

/** The address of the merge call; the preview and the real merge differ only by `dryRun`. */
export function mergePath(sourceId: string, targetId: string, dryRun: boolean): string {
  return `/users/${encodeURIComponent(sourceId)}/merge-into/${encodeURIComponent(targetId)}?dryRun=${dryRun ? 'true' : 'false'}`
}

/** The preview's heading line: "Move 42 records from Sudhagar to MD". */
export function mergeHeadline(result: MergeResult): string {
  return `Move ${recordsWord(mergeTotal(result))} from ${result.source.name} to ${result.target.name}`
}

/** The message after the merge: "Sudhagar merged into MD: 42 records moved". */
export function mergeSuccessText(result: MergeResult): string {
  return `${result.source.name} merged into ${result.target.name}: ${recordsWord(mergeTotal(result))} moved`
}

/** The red button is enabled only once the source's name is typed exactly (spaces at the ends and letter case ignored). */
export function mergeConfirmed(typed: string, sourceName: string): boolean {
  const want = sourceName.trim().toLowerCase()
  return !!want && typed.trim().toLowerCase() === want
}

interface MergeActor { id: string; role: string }
interface MergeCandidate { id: string; role: string; active: boolean; deleted?: boolean }

/** Who may start a merge on a row: an Admin or MD, never on their own row and never on a deleted account. */
export function canMergeUser(me: MergeActor | null | undefined, user: MergeCandidate | null | undefined, adminLevel: (role: string) => boolean): boolean {
  return !!me && !!user && adminLevel(me.role) && user.id !== me.id && !user.deleted
}

/** The accounts the source can be merged into: every other active, not deleted account. */
export function mergeTargets<T extends MergeCandidate>(users: readonly T[], sourceId: string): T[] {
  return users.filter(user => user.id !== sourceId && user.active && !user.deleted)
}
