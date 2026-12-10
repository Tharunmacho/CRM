import { useId, useState, type ReactNode } from 'react'
import { Dialog } from '@/shared/ui/overlay'
import { Button, Checkbox, Field, Input, Select } from '@/shared/ui/primitives'
import { CellEditor } from '@/screens/todos/todo-cell'
import { ColumnsManager, DeleteColumnsDialog } from '@/screens/todos/todo-columns'
import type { SectionInfo, SheetColumn } from '@/screens/todos/sheet-model'
import { customReportsApi, entryPatch, REPORT_DISPLAY_FIELDS, type ReportDisplayField, type CustomColumn, type CustomEntry, type CustomPage, type EntryDraft, type EntryStatus } from './custom-reports-api'

function SaveDialog({ title, onClose, onSave, children }: {
  title: string
  onClose: () => void
  onSave: () => Promise<void>
  children: ReactNode
}) {
  const formId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onSave()
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return <Dialog open title={title} onClose={() => { if (!busy) onClose() }} footer={<>
    <Button onClick={onClose} disabled={busy}>Cancel</Button>
    <Button variant="primary" type="submit" form={formId} disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
  </>}>
    <form id={formId} onSubmit={event => { event.preventDefault(); void save() }}>
      <fieldset className="grid min-w-0 gap-4" disabled={busy}>{children}</fieldset>
      {error && <p className="ui-field-error mt-3" role="alert">{error}</p>}
    </form>
  </Dialog>
}

export function DeleteReportDialog({ title, description, onDelete, onClose }: {
  title: string
  description: string
  onDelete: () => Promise<void>
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function remove() {
    setBusy(true)
    setError('')
    try {
      await onDelete()
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not delete. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return <Dialog open title={title} onClose={() => { if (!busy) onClose() }} footer={<>
    <Button onClick={onClose} disabled={busy} autoFocus>Cancel</Button>
    <Button variant="danger" onClick={() => void remove()} disabled={busy}>{busy ? 'Deleting?' : 'Delete'}</Button>
  </>}>
    <p className="text-sm text-ink">{description}</p>
    {error && <p className="ui-field-error mt-3" role="alert">{error}</p>}
  </Dialog>
}

export function PageTitleDialog({ page, onSaved, onClose }: {
  page?: CustomPage
  onSaved: (page: CustomPage) => void
  onClose: () => void
}) {
  const [title, setTitle] = useState(page?.title ?? '')
  return <SaveDialog title={page ? 'Rename page' : 'New report page'} onClose={onClose} onSave={async () => {
    const clean = title.trim()
    if (!clean) throw new Error('Enter a page name.')
    onSaved(page ? await customReportsApi.update(page.id, { title: clean }) : await customReportsApi.create(clean))
  }}>
    <Field label="Page name" required><Input value={title} maxLength={120} onChange={event => setTitle(event.target.value)} required autoFocus /></Field>
  </SaveDialog>
}

export type ColumnEditorMode = 'add' | 'edit' | 'delete'

export function asSheetColumn(column: CustomColumn, position: number): SheetColumn {
  return { id: column.id, name: column.name, kind: column.kind ?? 'longtext',
    options: column.options ?? [], section: 'recruitment', position }
}

export function ReportColumnsDialog({ page, mode, onSaved, onClose }: {
  page: CustomPage
  mode: ColumnEditorMode
  onSaved: (page: CustomPage) => void
  onClose: () => void
}) {
  const savedFields = page.displayFields ?? []
  const [displayFields, setDisplayFields] = useState<ReportDisplayField[]>(savedFields)
  const pickedFields = REPORT_DISPLAY_FIELDS.filter(field => displayFields.includes(field.id))
  const displayChanged = REPORT_DISPLAY_FIELDS.some(field => displayFields.includes(field.id) !== savedFields.includes(field.id))
  const info: SectionInfo = { key: 'recruitment', label: page.title }
  const columns = page.columns.map(asSheetColumn)
  if (mode === 'delete') {
    return <DeleteColumnsDialog info={info} columns={columns} onClose={onClose}
      onDelete={async column => onSaved(await customReportsApi.deleteColumn(page.id, column.id))} />
  }
  return <ColumnsManager info={info} columns={columns} mode={mode} catalog={columns.map(column => column.name)}
    deleted={(page.deletedColumns ?? []).map(asSheetColumn)}
    previewTail={[...pickedFields.map(field => field.label), 'Actions']}
    extraChanged={displayChanged}
    optionsPanel={mode === 'edit' && <fieldset className="flex flex-wrap items-center gap-4 rounded-control border border-rule-soft px-4 pb-3">
      <legend className="px-1 text-sm font-semibold">Optional columns</legend>
      {REPORT_DISPLAY_FIELDS.map(field => <Checkbox key={field.id} label={field.label}
        checked={displayFields.includes(field.id)} onChange={checked => setDisplayFields(current =>
          checked ? [...current, field.id] : current.filter(id => id !== field.id))} />)}
    </fieldset>}
    onClose={onClose} onSave={async (items, removed) => {
      const drafts = items.map(item => ({
        id: item.column?.id ?? item.restoreId ?? crypto.randomUUID(),
        name: item.name, kind: item.kind, options: item.options,
      }))
      const updated = await customReportsApi.update(page.id, {
        columns: mode === 'add' ? [...page.columns, ...drafts] : drafts,
        removedColumnIds: removed.map(column => column.id),
        displayFields: pickedFields.map(field => field.id),
      })
      onSaved(updated)
    }} />
}

export function ReportEntryDialog({ page, entry, onSaved, onClose }: {
  page: CustomPage
  entry?: CustomEntry
  onSaved: () => void
  onClose: () => void
}) {
  const [cells, setCells] = useState<Record<string, string>>(entry?.cells ?? {})
  const [status, setStatus] = useState<EntryStatus>(entry?.status ?? 'pending')
  return <SaveDialog title={entry ? 'Edit entry' : 'Add entry'} onClose={onClose} onSave={async () => {
    const draft: EntryDraft = { cells: Object.fromEntries(page.columns.map(({ id }) => [id, cells[id] ?? ''])), status }
    if (entry) {
      const patch = entryPatch(entry, draft)
      if (!patch.cells && !patch.status) return
      await customReportsApi.editEntry(page.id, entry.id, patch)
    } else {
      if (!Object.values(draft.cells).some(value => value.trim())) throw new Error('Enter work details in at least one column.')
      await customReportsApi.addEntry(page.id, draft)
    }
    onSaved()
  }}>
    {page.columns.map((column, index) => <Field key={column.id} label={column.name}>
      <CellEditor column={asSheetColumn(column, index)} label={column.name} at={`0:${index}`}
        value={cells[column.id] ?? ''} onChange={value => setCells(current => ({ ...current, [column.id]: value }))} boxed />
    </Field>)}
    <Field label="Status">
      <Select value={status} onChange={event => setStatus(event.target.value as EntryStatus)}>
        <option value="pending">Pending</option>
        <option value="completed">Completed</option>
      </Select>
    </Field>
  </SaveDialog>
}
