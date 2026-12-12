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
  /** Manual order inside the sheet (they move entries up and down). */
  position?: number
  createdAt: string
  updatedAt: string
  /** The entry's "Date & time": when it was made unless its owner changed it (older servers leave it out: use createdAt). */
  entryAt?: string
}

/** What a saved entry's PATCH may change: cells, status and its "Date & time" (an ISO time with offset). */
export type EntryEdit = Partial<EntryDraft> & { entryAt?: string }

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
const rowPath = (id: string, rowId: string) => rowsPath(id) + '/' + encodeURIComponent(rowId)

/** Someone whose custom report an Admin/MD can open (read-only). */
export interface SheetPerson { id: string; name: string; role?: string }

/**
 * One person's own custom report (each person has exactly one). `id` is null when that person has not started theirs yet (only an Admin/MD
 * monitoring someone sees that; the viewer's own is created on first read). `canDesign`: it is the viewer's own, so they make its columns and
 * type its rows. `people`: all staff for an Admin/MD, only the viewer otherwise.
 */
export interface PersonalSheet extends Omit<CustomPage, 'id'> {
  id: string | null
  canDesign: boolean
  people: SheetPerson[]
}

export interface PagePatch { columns?: CustomColumn[]; removedColumnIds?: string[]; displayFields?: ReportDisplayField[] }

export const customReportsApi = {
  /** A person's own custom report (the viewer's when no person is given). */
  sheet: (userId?: string, signal?: AbortSignal) => api.get<PersonalSheet>(
    BASE + '/sheet' + (userId ? '?' + new URLSearchParams({ userId }) : ''), { fresh: true, signal },
  ),
  /** The earlier pages (from before each person had one sheet): read-only, the owner may delete them. */
  list: (owner?: string, signal?: AbortSignal) => api.get<CustomPage[]>(
    owner ? BASE + '?' + new URLSearchParams({ owner }) : BASE, { fresh: true, signal },
  ),
  update: (id: string, patch: PagePatch) => api.patch<CustomPage>(pagePath(id), patch),
  deletePage: (id: string) => api.del<void>(pagePath(id)),
  deleteColumn: (id: string, columnId: string) =>
    api.del<CustomPage>(pagePath(id) + '/columns/' + encodeURIComponent(columnId)),
  deleteEntry: (id: string, rowId: string) => api.del<void>(rowPath(id, rowId)),
  rows: (id: string, filters: EntryFilters, page: number, pageSize: number, signal?: AbortSignal) => {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
    if (filters.q.trim()) params.set('q', filters.q.trim())
    if (filters.status) params.set('status', filters.status)
    if (filters.from) params.set('from', filters.from)
    if (filters.to) params.set('to', filters.to)
    return api.get<EntryPage>(rowsPath(id) + '?' + params, { fresh: true, signal })
  },
  addEntry: (id: string, draft: EntryDraft) => api.post<CustomEntry>(rowsPath(id), draft),
  editEntry: (id: string, rowId: string, draft: EntryEdit) => api.patch<CustomEntry>(rowPath(id, rowId), draft),
  /** Swaps the entry with its neighbour in the sheet's full order; returns [moved, neighbour], or only the entry when it is already at that end. */
  moveEntry: (id: string, rowId: string, direction: 'up' | 'down') =>
    api.post<{ items: CustomEntry[] }>(rowPath(id, rowId) + '/move', { direction }),
}

/** Where a sheet's rows are read and written (one report's rows endpoints), so the sheet hook does not care which report it is. */
export interface EntryStore {
  rows: (filters: EntryFilters, page: number, pageSize: number, signal?: AbortSignal) => Promise<EntryPage>
  add: (draft: EntryDraft) => Promise<CustomEntry>
  edit: (rowId: string, draft: EntryEdit) => Promise<CustomEntry>
  remove: (rowId: string) => Promise<void>
  move: (rowId: string, direction: 'up' | 'down') => Promise<{ items: CustomEntry[] }>
}

const notStarted = () => Promise.reject(new Error('This custom report has not been started yet.'))

/** The rows of report `id`; a sheet not started yet (null) reads as empty. */
export function reportEntries(id: string | null): EntryStore {
  if (id === null) return { rows: (_filters, page, pageSize) => Promise.resolve({ items: [], total: 0, page, pageSize }), add: notStarted, edit: notStarted, remove: notStarted, move: notStarted }
  return {
    rows: (filters, page, pageSize, signal) => customReportsApi.rows(id, filters, page, pageSize, signal),
    add: draft => customReportsApi.addEntry(id, draft),
    edit: (rowId, draft) => customReportsApi.editEntry(id, rowId, draft),
    remove: rowId => customReportsApi.deleteEntry(id, rowId),
    move: (rowId, direction) => customReportsApi.moveEntry(id, rowId, direction),
  }
}
