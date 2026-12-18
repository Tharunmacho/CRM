import { api } from '@/shared/api/client'
import type { Cells, ColumnKind, ColumnsBySection, SectionInfo, SectionKey, SheetColumn, SheetLine, SheetStatus, Tally } from './sheet-model'

export interface SheetRead {
  nextPassportSerial?: number
  date: string
  today: string
  userId: string
  userName: string
  sections: SectionInfo[]
  /** Every box's live columns (the Admin/MD's own; nothing is preset). */
  columns: ColumnsBySection
  /** Columns that were deleted (hidden), so a column added under the same name can offer its old values back (Admin/MD only). */
  deletedColumns: { id: string; section: SectionKey; name: string; kind: ColumnKind }[]
  /** Every column name used in any box, for the "add column" suggestions (Admin/MD only; empty for everybody else). */
  catalog: string[]
  rows: SheetLine[]
  summary: Tally
}

export interface ReportPerson extends Tally {
  id: string
  name: string
  role: string
  sections: Record<SectionKey, Tally>
  /** The latest change to any of the person's lines in the period, or null when they wrote nothing. */
  lastUpdate: string | null
}

export interface ImportRefusal { row: number; sheet: string; module: string; summary: string; reason: string }
export interface ImportResult {
  total: number
  importable: number
  skipped: number
  unplaced: number
  imported: number
  remarksRestored?: number
  createdColumns: number
  canCreateColumns: boolean
  userId: string
  userName: string
  date: string
  byModule: { key: SectionKey; label: string; count: number }[]
  /** Headings of the file that no column of that box has yet (they become columns when the person lets the import create them). */
  missingColumns: { section: SectionKey; label: string; name: string; rows: number }[]
  rows: { row: number; section: SectionKey; module: string; summary: string; status: SheetStatus; note: string }[]
  skippedRows: ImportRefusal[]
  unplacedRows: ImportRefusal[]
  notes: string[]
}

export interface Report {
  period: { from: string; to: string; days: number }
  generatedAt: string
  scope: 'team' | 'person'
  forName: string | null
  sections: SectionInfo[]
  columns: ColumnsBySection
  summary: {
    totals: Tally
    bySection: (Tally & { key: SectionKey; label: string })[]
    byEmployee: ReportPerson[]
  }
  rows: SheetLine[]
}

const query = (params: Record<string, string | undefined>) => {
  const entries = Object.entries(params).filter((entry): entry is [string, string] => !!entry[1])
  return entries.length ? '?' + new URLSearchParams(entries).toString() : ''
}

export interface ColumnDraft { name: string; kind: ColumnKind; options: string[] }

const todoReportPath = (from: string, to: string, userId: string, rows = true) =>
  '/todo-sheet/report' + query({ from, to, userId: userId === 'all' ? undefined : userId, rows: rows ? undefined : 'false' })

export const sheetApi = {
  read: (date: string, userId?: string, signal?: AbortSignal) => api.get<SheetRead>('/todo-sheet' + query({ date, userId }), { fresh: true, signal }),
  add: (body: { workDate: string; section: SectionKey; cells: Cells; status: SheetStatus; userId?: string }) => api.post<SheetLine>('/todo-sheet/rows', body),
  change: (id: string, body: { cells?: Cells; status?: SheetStatus }) => api.patch<SheetLine>(`/todo-sheet/rows/${encodeURIComponent(id)}`, body),
  remove: (id: string) => api.del<void>(`/todo-sheet/rows/${encodeURIComponent(id)}`),
  /** Swaps a line with its neighbour in its day and box; answers the moved line first, then the neighbour (only the line when it is already at the end). */
  move: (id: string, direction: 'up' | 'down', visibleDate?: string) => api.post<{ items: SheetLine[] }>(`/todo-sheet/rows/${encodeURIComponent(id)}/move`, { direction, visibleDate }),
  addColumn: (section: SectionKey, draft: ColumnDraft) => api.post<SheetColumn>('/todo-sheet/columns', { section, ...draft, options: draft.kind === 'dropdown' ? draft.options : [] }),
  changeColumn: (id: string, body: { name?: string; options?: string[] }) => api.patch<SheetColumn>(`/todo-sheet/columns/${encodeURIComponent(id)}`, body),
  orderColumns: (section: SectionKey, ids: string[]) => api.put<{ columns: SheetColumn[] }>('/todo-sheet/columns/order', { section, ids }),
  restoreColumn: (id: string) => api.post<SheetColumn>(`/todo-sheet/columns/${encodeURIComponent(id)}/restore`, {}),
  removeColumn: (id: string) => api.del<void>(`/todo-sheet/columns/${encodeURIComponent(id)}`),
  reportPath: todoReportPath,
  report: (from: string, to: string, userId: string, rows = true, signal?: AbortSignal) =>
    api.get<Report>(todoReportPath(from, to, userId, rows), { fresh: true, signal }),
  exportPath: (from: string, to: string, userId: string) =>
    '/todo-sheet/report/export' + query({ from, to, userId: userId === 'all' ? undefined : userId }),
  /** One sheet per box with that box's own columns (and Status). */
  sheetsPath: (from: string, to: string, userId: string, priority = false) =>
    '/todo-sheet/register/export' + query({ from, to, userId: userId === 'all' ? undefined : userId, section: priority ? 'priority' : undefined }),
  /** Reads a workbook whose sheets and headings match the boxes and their columns; `dryRun` only previews, otherwise the lines are added to that person's day. */
  importFile: (file: File, date: string, userId: string | undefined, dryRun: boolean, createColumns: boolean, priority = false) => {
    const form = new FormData()
    form.set('file', file)
    form.set('date', date)
    form.set('dryRun', dryRun ? 'true' : 'false')
    form.set('createColumns', createColumns ? 'true' : 'false')
    if (userId) form.set('userId', userId)
    if (priority) form.set('section', 'priority')
    return api.form<ImportResult>('/todo-sheet/import', form)
  },
}
