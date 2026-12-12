/**
 * Pure logic of a person's custom report (and the earlier pages) shown as a To Do-style sheet (no React, no DOM, no runtime imports, so it is unit tested):
 * how an entry becomes a sheet row, the "Date & time" stamp, moving a row up or down and what the column dialog saves.
 */
import type { DraftRow, SheetLine } from '@/screens/todos/sheet-model'
import type { CustomColumn, CustomEntry } from './custom-reports-api'

export type MoveDirection = 'up' | 'down'

/** A saved entry as the line the To Do row expects: never carried or overdue, no legacy words. */
export function entryLine(entry: CustomEntry, ownerId = '', ownerName = ''): SheetLine {
  return {
    id: entry.id, ownerId, ownerName, workDate: entry.createdAt.slice(0, 10), section: 'recruitment', cells: { ...entry.cells }, legacy: null,
    status: entry.status, position: entry.position ?? 0, carried: false, overdue: false,
    createdAt: entry.createdAt, createdByName: ownerName, updatedAt: entry.updatedAt, updatedByName: ownerName, completedAt: null, completedByName: '',
  }
}

/** The editable row of a saved entry (its key is its id, so it keeps its place and focus across saves). */
export const entryRow = (entry: CustomEntry): DraftRow =>
  ({ key: entry.id, section: 'recruitment', id: entry.id, cells: { ...entry.cells }, status: entry.status, line: entryLine(entry) })

/** "11 Dec 2026, 3:45 pm" in the agency's time zone; '' for a missing or broken time. */
export function entryStamp(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
  }).formatToParts(date)
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? ''
  return `${get('day')} ${get('month')} ${get('year')}, ${get('hour')}:${get('minute')} ${get('dayPeriod').toLowerCase()}`
}

/**
 * The rows after the server swapped `moved` with `neighbour`: the two swap places when both are on screen; null when one of them is
 * not (another page, hidden by a filter), so the page has to be read again.
 */
export function swapRows(rows: DraftRow[], moved: string, neighbour: string): DraftRow[] | null {
  const a = rows.findIndex(row => row.id === moved)
  const b = rows.findIndex(row => row.id === neighbour)
  if (a < 0 || b < 0) return null
  const next = [...rows]
  next[a] = rows[b]
  next[b] = rows[a]
  return next
}

/**
 * Whether a row's Move up / Move down can do anything. Only saved rows move. Without filters the edges of the whole report are known
 * (first row of the first page, last saved row of the last page); with a filter the neighbour may be hidden, so both stay enabled.
 */
export function moveLimits(rows: DraftRow[], index: number, page: number, lastPage: number, filtered: boolean): { up: boolean; down: boolean } {
  const row = rows[index]
  if (!row || row.id === null) return { up: false, down: false }
  if (filtered) return { up: true, down: true }
  const lastSaved = rows.reduce((last, entry, at) => (entry.id !== null ? at : last), -1)
  return { up: !(page === 0 && index === 0), down: !(page >= lastPage && index === lastSaved) }
}

/** The page of the report's last entry (0 when there are none). */
export const lastPageOf = (total: number, pageSize: number) => Math.max(0, Math.ceil(total / pageSize) - 1)

/** A column as the column dialog hands it back. */
export interface ColumnDraft { id: string; name: string; kind?: CustomColumn['kind']; options?: string[] }

/** The columns the dialog saves, in the order the person left them: "add" appends to the page's columns, "edit" is the whole new list. */
export function savedColumns(current: CustomColumn[], mode: 'add' | 'edit', drafts: ColumnDraft[]): ColumnDraft[] {
  return mode === 'add' ? [...current, ...drafts] : drafts
}

/** The columns of the sheet and of its Excel, in order (after S.No): Date & time, the person's columns, Status, (Updated). */
export function sheetLayout(columnIds: string[], showUpdated: boolean): string[] {
  return ['createdAt', ...columnIds, 'status', ...(showUpdated ? ['updatedAt'] : [])]
}
