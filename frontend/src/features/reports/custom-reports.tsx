import { useEffect, useState } from 'react'
import { FileText, Pencil, Plus, Trash2 } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { collectPages, excelFileName, SERIAL_HEADER } from '@/shared/lib/excel-table'
import { compareStaffOrder } from '@/shared/model/staff-order'
import { useStore } from '@/shared/state/crm-store'
import { DatePicker } from '@/shared/ui/date-picker'
import { EmptyState, Panel } from '@/shared/ui/display'
import { ExcelButton } from '@/shared/ui/excel-button'
import { Button, Field, IconButton, Input, SearchInput, Select } from '@/shared/ui/primitives'
import { DataTable, type Column } from '@/shared/ui/table'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { ColumnActions } from '@/screens/todos/todo-columns'
import { shownValue } from '@/screens/todos/sheet-model'
import { StatusToggle } from '@/screens/todos/status-toggle'
import { DeleteReportDialog, PageTitleDialog, ReportColumnsDialog, ReportEntryDialog, type ColumnEditorMode, asSheetColumn } from './custom-report-dialogs'
import { customReportsApi, type CustomEntry, type CustomPage, type EntryFilters, type EntryPage, type EntryStatus } from './custom-reports-api'

import '@/styles/job-requirement-form.css'
import '@/styles/todo-sheet.css'

const PAGE_SIZE = 25
const EXPORT_PAGE_SIZE = 100
const EMPTY_FILTERS: EntryFilters = { q: '', status: '', from: '', to: '' }
const statusName = (status: CustomEntry['status']) => status === 'completed' ? 'Completed' : 'Pending'

function ReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-ink">
    <p>{message}</p><Button size="sm" onClick={onRetry}>Try again</Button>
  </div>
}

interface RowRead {
  filters: EntryFilters
  index: number
  revision: number
  data?: EntryPage
  error?: string
}

function ReportEntries({ report, timeZone, editable, onPageSaved, onPageDeleted, onEntrySaved }: {
  report: CustomPage
  timeZone: string
  editable: boolean
  onPageSaved: (page: CustomPage) => void
  onPageDeleted: (id: string) => void
  onEntrySaved: () => void
}) {
  const [filters, setFilters] = useState<EntryFilters>(EMPTY_FILTERS)
  const [index, setIndex] = useState(0)
  const [revision, setRevision] = useState(0)
  const [read, setRead] = useState<RowRead>()
  const [pageEditor, setPageEditor] = useState<'rename' | ColumnEditorMode | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CustomEntry | 'page' | null>(null)
  const [entryEditor, setEntryEditor] = useState<CustomEntry | 'new' | null>(null)
  const [statusBusy, setStatusBusy] = useState(false)
  const [statusError, setStatusError] = useState('')
  const reportId = report.id

  async function changeStatus(row: CustomEntry, status: EntryStatus) {
    setStatusBusy(true)
    setStatusError('')
    try {
      await customReportsApi.editEntry(reportId, row.id, { status })
      reload()
      onEntrySaved()
    } catch (failure) {
      setStatusError(failure instanceof Error ? failure.message : 'Could not update the entry status.')
    } finally {
      setStatusBusy(false)
    }
  }

  const current = read?.filters === filters && read.index === index && read.revision === revision ? read : undefined
  const data = current?.data
  const reload = () => setRevision(value => value + 1)

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      customReportsApi.rows(reportId, filters, index, PAGE_SIZE, controller.signal).then(data => {
        if (controller.signal.aborted) return
        const lastPage = Math.max(0, Math.ceil(data.total / data.pageSize) - 1)
        if (index > lastPage) setIndex(lastPage)
        else setRead({ filters, index, revision, data })
      }).catch(failure => {
        if (!controller.signal.aborted) {
          setRead({ filters, index, revision, error: failure instanceof Error ? failure.message : 'Could not load entries.' })
        }
      })
    }, 180)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [filters, index, reportId, revision])

  function filter(patch: Partial<EntryFilters>) {
    setFilters(current => ({ ...current, ...patch }))
    setIndex(0)
  }

  const formatter = new Intl.DateTimeFormat('en-IN', { timeZone, dateStyle: 'medium', timeStyle: 'short' })
  const stamp = (iso: string) => formatter.format(new Date(iso))
  const columns: Column<CustomEntry>[] = [
    ...report.columns.map((column, index): Column<CustomEntry> => ({
      key: column.id, header: column.name, minWidth: '9rem', align: 'text',
      value: row => shownValue(asSheetColumn(column, index), row.cells[column.id] ?? ''),
      exportValue: row => column.kind === 'number' && row.cells[column.id] ? Number(row.cells[column.id]) : row.cells[column.id] ?? '',
    })),
  ]
  const extraColumns: Column<CustomEntry>[] = [
    { key: 'status', header: 'Status', minWidth: '7rem', value: row => statusName(row.status),
      render: row => <div className="flex justify-center"><StatusToggle status={row.status}
        subject={row.cells[report.columns[0]?.id] || 'Entry'} disabled={!editable || statusBusy}
        onChange={status => void changeStatus(row, status)} /></div> },
    { key: 'createdAt', header: 'Created', minWidth: '10rem', value: row => stamp(row.createdAt) },
    { key: 'updatedAt', header: 'Updated', minWidth: '10rem', value: row => stamp(row.updatedAt) },
  ]
  columns.push(...extraColumns.filter(column => report.displayFields?.some(field => field === column.key)))
  if (editable) columns.push({
    key: 'actions', header: 'Actions', actions: true,
    minWidth: '7rem',
    headerContent: <ColumnActions onAdd={() => setPageEditor('add')} onEdit={() => setPageEditor('edit')} onDelete={() => setPageEditor('delete')} />,
    render: row => <div className="flex items-center justify-center gap-1">
      <IconButton label="Edit entry" className="td-edit" onClick={() => setEntryEditor(row)}><Pencil size={16} aria-hidden="true" /></IconButton>
      <IconButton label="Delete entry" className="td-delete" onClick={() => setDeleteTarget(row)}><Trash2 size={16} aria-hidden="true" /></IconButton>
    </div>,
  })

  async function excel() {
    const width = 1 + report.columns.length + (report.displayFields?.length ?? 0)
    const rows = await collectPages(async page => {
      const result = await customReportsApi.rows(reportId, filters, page, EXPORT_PAGE_SIZE)
      return { rows: result.items, total: result.total }
    }, { cap: Math.floor(1_000_000 / width) - 1, keyOf: row => row.id })
    const table = dataTableExcel(excelFileName(report.title), columns, rows, report.title)
    return {
      ...table,
      columns: [SERIAL_HEADER, ...table.columns],
      rows: table.rows.map((cells, rowIndex) => [rowIndex + 1, ...cells]),
    }
  }

  return <Panel flush className="td min-w-0 self-start">
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-rule-soft p-4">
      <div className="min-w-0">
        <h2 className="break-words text-lg font-semibold text-ink">{report.title}</h2>
        <p className="mt-1 text-sm text-ink-500">{report.ownerName}</p>
        <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-500">
          <div className="flex gap-1"><dt>Created</dt><dd><time dateTime={report.createdAt}>{stamp(report.createdAt)}</time></dd></div>
          <div className="flex gap-1"><dt>Updated</dt><dd><time dateTime={report.updatedAt}>{stamp(report.updatedAt)}</time></dd></div>
        </dl>
      </div>
      <div className="flex flex-wrap gap-2">
        {editable && <>
          <Button size="sm" icon={<Pencil />} onClick={() => setPageEditor('rename')}>Rename page</Button>
        </>}
        <ExcelButton size="sm" label="Excel" disabled={!data?.total} table={excel} />
        {editable && <Button size="sm" icon={<Trash2 />} onClick={() => setDeleteTarget('page')}>Delete page</Button>}
      </div>
    </header>
    <div className="flex flex-wrap items-end gap-3 border-b border-rule-soft p-4">
      <Field label="Search entries" className="min-w-[10rem] flex-1">
        <Input type="search" value={filters.q} onChange={event => filter({ q: event.target.value })} maxLength={200} />
      </Field>
      <Field label="Status" className="min-w-[8rem]">
        <Select value={filters.status} onChange={event => filter({ status: event.target.value as EntryFilters['status'] })}>
          <option value="">All statuses</option><option value="pending">Pending</option><option value="completed">Completed</option>
        </Select>
      </Field>
      <Field label="Updated from"><DatePicker value={filters.from} max={filters.to} onChange={from => filter({ from })} /></Field>
      <Field label="Updated to"><DatePicker value={filters.to} min={filters.from} onChange={to => filter({ to })} /></Field>
      <Button onClick={() => filter(EMPTY_FILTERS)} disabled={!Object.values(filters).some(Boolean)}>Clear filters</Button>
    </div>
    {statusError && <p className="ui-field-error px-4 py-2" role="alert">{statusError}</p>}
    <div className="min-w-0 px-4 pt-4">
    {current?.error ? <ReadError message={current.error} onRetry={reload} /> : <DataTable
      rows={data?.items ?? []}
      columns={columns}
      rowKey={row => row.id}
      loading={!current}
      pageSize={data?.pageSize ?? PAGE_SIZE}
      server={{ page: data?.page ?? index, total: data?.total ?? 0, onPageChange: setIndex }}
      empty={<p className="px-4 py-4 text-center text-sm text-ink-500">{!report.columns.length && editable ? 'Add columns to start recording entries' : Object.values(filters).some(Boolean) ? 'No entries match your filters' : 'No entries yet'}</p>}
    />}
    </div>
    {editable && <div className="p-4">
      <Button className="td-add" icon={<Plus />} disabled={!report.columns.length} onClick={() => setEntryEditor('new')}>Add entry</Button>
    </div>}
    {editable && pageEditor === 'rename'  && <PageTitleDialog page={report} onSaved={onPageSaved} onClose={() => setPageEditor(null)} />}
    {editable && pageEditor && pageEditor !== 'rename' && <ReportColumnsDialog key={pageEditor} page={report} mode={pageEditor} onSaved={saved => { onPageSaved(saved); reload() }} onClose={() => setPageEditor(null)} />}
    {editable && entryEditor && <ReportEntryDialog page={report} entry={entryEditor === 'new' ? undefined : entryEditor} onSaved={() => {
      setIndex(0)
      reload()
      onEntrySaved()
    }} onClose={() => setEntryEditor(null)} />}
    {editable && deleteTarget && <DeleteReportDialog
      title={deleteTarget === 'page' ? 'Delete report page' : 'Delete entry'}
      description={deleteTarget === 'page'
        ? `Delete ?${report.title}? and all its columns and entries?`
        : `Delete this entry from ?${report.title}??`}
      onClose={() => setDeleteTarget(null)}
      onDelete={async () => {
        if (deleteTarget === 'page') {
          await customReportsApi.deletePage(report.id)
          onPageDeleted(report.id)
        } else {
          await customReportsApi.deleteEntry(report.id, deleteTarget.id)
          reload()
          onEntrySaved()
        }
      }}
    />}
  </Panel>
}

export default function CustomReports() {
  const store = useStore()
  const management = store.can('all_reports')
  const timeZone = store.agencyTimezone || 'Asia/Kolkata'
  const [pages, setPages] = useState<CustomPage[] | null>(null)
  const [owner, setOwner] = useState('')
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [creating, setCreating] = useState(false)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const reload = () => setRevision(value => value + 1)

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    customReportsApi.list(undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setPages(result)
    }).catch(failure => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not load report pages.')
    })
    return () => controller.abort()
  }, [revision])

  const owners = new Map<string, { id: string; name: string; role?: string }>(
    store.users.map(({ id, name, role }) => [id, { id, name, role }]),
  )
  for (const { ownerId, ownerName } of pages ?? []) {
    if (!owners.has(ownerId)) owners.set(ownerId, { id: ownerId, name: ownerName })
  }
  const ownerOptions = [...owners.values()].sort(compareStaffOrder)
  const searchKey = search.trim().toLocaleLowerCase()
  const visible = (pages ?? []).filter(page => (!management || !owner || page.ownerId === owner) && page.title.toLocaleLowerCase().includes(searchKey))
  const selected = visible.find(page => page.id === selectedId) ?? visible[0]
  const savePage = (saved: CustomPage) => {
    setPages(current => [saved, ...(current ?? []).filter(page => page.id !== saved.id)])
    setSelectedId(saved.id)
    reload()
  }

  return <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(14rem,18rem)_minmax(0,1fr)]">
    <Panel className="min-w-0 self-start">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-ink">Report pages</h2>
        <Button size="sm" icon={<Plus />} onClick={() => setCreating(true)}>New page</Button>
      </div>
      <div className="grid gap-3">
        {management && <Field label="Owner">
          <Select value={owner} onChange={event => { setOwner(event.target.value); setSelectedId('') }}>
            <option value="">All owners</option>
            {ownerOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </Field>}
        <SearchInput placeholder="Search report pages" value={search} onChange={setSearch} />
      </div>
      {visible.length > 0 && <nav aria-label="Report pages" className="mt-4 max-h-[24rem] overflow-y-auto">
        <ul className="grid gap-1">
          {visible.map(page => <li key={page.id}>
            <button type="button" aria-current={page.id === selected?.id ? 'page' : undefined} onClick={() => setSelectedId(page.id)}
              className={cn('flex w-full items-start gap-2 rounded-control px-3 py-2 text-left hover:bg-field', page.id === selected?.id && 'bg-field')}>
              <FileText size={16} className="mt-0.5 shrink-0 text-ink-500" aria-hidden="true" />
              <span className="min-w-0 break-words text-sm font-medium text-ink">
                {page.title}
                {management && <span className="block text-xs font-normal text-ink-500">{page.ownerName}</span>}
              </span>
            </button>
          </li>)}
        </ul>
      </nav>}
    </Panel>
    {selected ? <ReportEntries key={selected.id} report={selected} timeZone={timeZone}
      editable={selected.editable && selected.ownerId === store.me.id} onPageSaved={savePage}
      onPageDeleted={id => {
        setPages(current => (current ?? []).filter(page => page.id !== id))
        setSelectedId('')
        reload()
      }} onEntrySaved={reload} />
      : <Panel flush className="self-start">
        {error ? <ReadError message={error} onRetry={reload} /> : pages === null
          ? <p role="status" className="p-4 text-sm text-ink-500">Loading report pages…</p>
          : <EmptyState title={searchKey || owner ? 'No pages match your filters' : 'No report pages yet'} />}
      </Panel>}
    {creating && <PageTitleDialog onClose={() => setCreating(false)} onSaved={saved => {
      setOwner('')
      setSearch('')
      savePage(saved)
    }} />}
  </div>
}
