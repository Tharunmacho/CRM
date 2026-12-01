import { api } from '@/shared/api/client'
import type { SectionInfo, SectionKey, SheetLine, SheetStatus, Tally, Values } from './sheet-model'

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
  add: (body: { workDate: string; section: SectionKey; status: SheetStatus; userId?: string } & Values) =>
    api.post<SheetLine>('/todo-sheet/rows', body),
  change: (id: string, body: Partial<Values> & { status?: SheetStatus }) => api.patch<SheetLine>(`/todo-sheet/rows/${encodeURIComponent(id)}`, body),
  remove: (id: string) => api.del<void>(`/todo-sheet/rows/${encodeURIComponent(id)}`),
  report: (from: string, to: string, userId: string, rows = true, signal?: AbortSignal) =>
    api.get<Report>('/todo-sheet/report' + query({ from, to, userId: userId === 'all' ? undefined : userId, rows: rows ? undefined : 'false' }), { fresh: true, signal }),
  exportPath: (from: string, to: string, userId: string) =>
    '/todo-sheet/report/export' + query({ from, to, userId: userId === 'all' ? undefined : userId }),
}
