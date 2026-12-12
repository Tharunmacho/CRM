import { useState } from 'react'
import { Dialog } from '@/shared/ui/overlay'
import { Button, Checkbox } from '@/shared/ui/primitives'
import { ColumnsManager, DeleteColumnsDialog } from '@/screens/todos/todo-columns'
import type { SectionInfo, SheetColumn } from '@/screens/todos/sheet-model'
import { savedColumns } from './custom-report-model'
import { customReportsApi, OPTIONAL_DISPLAY_FIELDS, type CustomColumn, type CustomPage, type ReportDisplayField } from './custom-reports-api'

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
    <Button variant="danger" onClick={() => void remove()} disabled={busy}>{busy ? 'Deleting…' : 'Delete'}</Button>
  </>}>
    <p className="text-sm text-ink">{description}</p>
    {error && <p className="ui-field-error mt-3" role="alert">{error}</p>}
  </Dialog>
}

export type ColumnEditorMode = 'add' | 'edit' | 'delete'

export function asSheetColumn(column: CustomColumn, position: number): SheetColumn {
  return { id: column.id, name: column.name, kind: column.kind ?? 'longtext',
    options: column.options ?? [], section: 'recruitment', position }
}

/** The owner's column dialogs for their own sheet: add, edit (rename, retype, reorder, restore, Updated on/off) and delete. */
export function ReportColumnsDialog({ page, mode, onSaved, onClose }: {
  page: Pick<CustomPage, 'id' | 'title' | 'columns' | 'displayFields' | 'deletedColumns'>
  mode: ColumnEditorMode
  onSaved: (page: CustomPage) => void
  onClose: () => void
}) {
  const savedFields = page.displayFields ?? []
  const [displayFields, setDisplayFields] = useState<ReportDisplayField[]>(savedFields)
  const pickedFields = OPTIONAL_DISPLAY_FIELDS.filter(field => displayFields.includes(field.id))
  const displayChanged = OPTIONAL_DISPLAY_FIELDS.some(field => displayFields.includes(field.id) !== savedFields.includes(field.id))
  const info: SectionInfo = { key: 'recruitment', label: page.title }
  const columns = page.columns.map(asSheetColumn)
  if (mode === 'delete') {
    return <DeleteColumnsDialog info={info} columns={columns} onClose={onClose}
      onDelete={async column => onSaved(await customReportsApi.deleteColumn(page.id, column.id))} />
  }
  return <ColumnsManager info={info} columns={columns} mode={mode} catalog={columns.map(column => column.name)}
    deleted={(page.deletedColumns ?? []).map(asSheetColumn)}
    previewLead={['Date & time']}
    previewTail={['Status', ...pickedFields.map(field => field.label), 'Actions']}
    extraChanged={displayChanged}
    optionsPanel={mode === 'edit' && <fieldset className="flex flex-wrap items-center gap-4 rounded-control border border-rule-soft px-4 pb-3">
      <legend className="px-1 text-sm font-semibold">Optional columns</legend>
      {OPTIONAL_DISPLAY_FIELDS.map(field => <Checkbox key={field.id} label={field.label}
        checked={displayFields.includes(field.id)} onChange={checked => setDisplayFields(current =>
          checked ? [...current, field.id] : current.filter(id => id !== field.id))} />)}
    </fieldset>}
    onClose={onClose} onSave={async (items, removed) => {
      const drafts = items.map(item => ({
        id: item.column?.id ?? item.restoreId ?? crypto.randomUUID(),
        name: item.name, kind: item.kind, options: item.options,
      }))
      const updated = await customReportsApi.update(page.id, {
        columns: savedColumns(page.columns, mode, drafts),
        removedColumnIds: removed.map(column => column.id),
        displayFields: pickedFields.map(field => field.id),
      })
      onSaved(updated)
    }} />
}
