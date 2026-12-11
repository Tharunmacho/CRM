import type { ColumnKind } from '@/screens/todos/sheet-model'
import { api } from '@/shared/api/client'

export interface CustomColumn {
  id: string
  name: string
  kind?: ColumnKind
  options?: string[]
}

export const REPORT_DISPLAY_FIELDS = [
  { id: 'status', label: 'Status' },
  { id: 'createdAt', label: 'Created' },
  { id: 'updatedAt', label: 'Updated' },
] as const
export type ReportDisplayField = typeof REPORT_DISPLAY_FIELDS[number]['id']
/** What the sheet can add on request. Status is always shown (as in To Do) and "Date & time" always shows when the entry was made. */
export const OPTIONAL_DISPLAY_FIELDS = REPORT_DISPLAY_FIELDS.filter(field => field.id === 'updatedAt')

export interface CustomPage {
  id: string
  title: string
  ownerId: string
  ownerName: string
  columns: CustomColumn[]
  displayFields?: ReportDisplayField[]
  deletedColumns?: CustomColumn[]
  createdAt: string
  updatedAt: string
  editable: boolean
}

export type EntryStatus = 'pending' | 'completed'

export interface EntryDraft {
  cells: Record<string, string>
  status: EntryStatus
}

export interface CustomEntry extends EntryDraft {
  id: string
  /** Manual order inside the page (the owner moves entries up and down). */
  position?: number
  createdAt: string
  updatedAt: string
}

export interface EntryPage {
  items: CustomEntry[]
  total: number
  page: number
  pageSize: number
}

export interface EntryFilters {
  q: string
  status: EntryStatus | ''
  from: string
  to: string
}

export function entryPatch(entry: CustomEntry, draft: EntryDraft): Partial<EntryDraft> {
  const cells = Object.fromEntries(Object.entries(draft.cells).filter(([id, value]) => value !== (entry.cells[id] ?? '')))
  return {
    ...(Object.keys(cells).length > 0 && { cells }),
    ...(draft.status !== entry.status && { status: draft.status }),
  }
}

const BASE = '/custom-reports'
const pagePath = (id: string) => BASE + '/' + encodeURIComponent(id)
const rowsPath = (id: string) => pagePath(id) + '/rows'

export const customReportsApi = {
  list: (owner?: string, signal?: AbortSignal) => api.get<CustomPage[]>(
    owner ? BASE + '?' + new URLSearchParams({ owner }) : BASE, { fresh: true, signal },
  ),
  create: (title: string) => api.post<CustomPage>(BASE, { title }),
  update: (id: string, patch: { title?: string; columns?: CustomColumn[]; removedColumnIds?: string[]; displayFields?: ReportDisplayField[] }) => api.patch<CustomPage>(pagePath(id), patch),
  deletePage: (id: string) => api.del<void>(pagePath(id)),
  deleteColumn: (id: string, columnId: string) =>
    api.del<CustomPage>(pagePath(id) + '/columns/' + encodeURIComponent(columnId)),
  deleteEntry: (id: string, rowId: string) => api.del<void>(rowsPath(id) + '/' + encodeURIComponent(rowId)),
  rows: (id: string, filters: EntryFilters, page: number, pageSize: number, signal?: AbortSignal) => {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
    if (filters.q.trim()) params.set('q', filters.q.trim())
    if (filters.status) params.set('status', filters.status)
    if (filters.from) params.set('from', filters.from)
    if (filters.to) params.set('to', filters.to)
    return api.get<EntryPage>(rowsPath(id) + '?' + params, { fresh: true, signal })
  },
  addEntry: (id: string, draft: EntryDraft) => api.post<CustomEntry>(rowsPath(id), draft),
  editEntry: (id: string, rowId: string, draft: Partial<EntryDraft>) =>
    api.patch<CustomEntry>(rowsPath(id) + '/' + encodeURIComponent(rowId), draft),
  /** Swaps the entry with its neighbour in the page's full order; returns [moved, neighbour], or only the entry when it is already at that end. */
  moveEntry: (id: string, rowId: string, direction: 'up' | 'down') =>
    api.post<{ items: CustomEntry[] }>(rowsPath(id) + '/' + encodeURIComponent(rowId) + '/move', { direction }),
}
