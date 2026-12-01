import { api } from '@/shared/api/client'
import type { Changes, SectionInfo, SectionKey, SheetLine, SheetStatus, Tally, Values } from './sheet-model'

export interface SheetRead {
  date: string
  today: string
  userId: string
  userName: string
  sections: SectionInfo[]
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

export interface ImportPreviewRow { row: number; section: SectionKey; module: string; client: string; purpose: string; contact: string; remarks: string; status: SheetStatus; note: string }
export interface ImportResult {
  total: number
  importable: number
  skipped: number
  unplaced: number
  imported: number
  userId: string
  userName: string
  date: string
  byModule: { key: SectionKey; label: string; count: number }[]
  rows: ImportPreviewRow[]
  skippedRows: { row: number; module: string; client: string; purpose: string; reason: string }[]
  unplacedRows: { row: number; module: string; client: string; purpose: string; reason: string }[]
  notes: string[]
}

export interface Report {
  period: { from: string; to: string; days: number }
  generatedAt: string
  scope: 'team' | 'person'
  forName: string | null
  sections: SectionInfo[]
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

export const sheetApi = {
  read: (date: string, userId?: string, signal?: AbortSignal) => api.get<SheetRead>('/todo-sheet' + query({ date, userId }), { fresh: true, signal }),
  add: (body: { workDate: string; section: SectionKey; activity?: string; status: SheetStatus; userId?: string } & Values) =>
    api.post<SheetLine>('/todo-sheet/rows', body),
  change: (id: string, body: Changes & { status?: SheetStatus }) => api.patch<SheetLine>(`/todo-sheet/rows/${encodeURIComponent(id)}`, body),
  remove: (id: string) => api.del<void>(`/todo-sheet/rows/${encodeURIComponent(id)}`),
  report: (from: string, to: string, userId: string, rows = true, signal?: AbortSignal) =>
    api.get<Report>('/todo-sheet/report' + query({ from, to, userId: userId === 'all' ? undefined : userId, rows: rows ? undefined : 'false' }), { fresh: true, signal }),
  exportPath: (from: string, to: string, userId: string) =>
    '/todo-sheet/report/export' + query({ from, to, userId: userId === 'all' ? undefined : userId }),
  /** The lines in the client's own workbook (sheets Daily Task Register and 6 Modules & Activities). */
  registerPath: (from: string, to: string, userId: string) =>
    '/todo-sheet/register/export' + query({ from, to, userId: userId === 'all' ? undefined : userId }),
  /** Reads a workbook in the client's format; `dryRun` only previews, otherwise the lines are added to that person's day. */
  importFile: (file: File, date: string, userId: string | undefined, dryRun: boolean) => {
    const form = new FormData()
    form.set('file', file)
    form.set('date', date)
    form.set('dryRun', dryRun ? 'true' : 'false')
    if (userId) form.set('userId', userId)
    return api.form<ImportResult>('/todo-sheet/import', form)
  },
}
